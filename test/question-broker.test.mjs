import assert from 'node:assert/strict';
import test from 'node:test';
import { currentLocale, withLocale } from '../src/host/i18n.js';
import { QuestionBroker } from '../src/host/question-broker.js';

const colleague = {
  id: 'colleague-1',
  label: '小同',
  approvals: { whitelist: ['ou_admin'] },
};

function createGateway() {
  const gateway = {
    cardReplies: [],
    cardUpdates: [],
    textReplies: [],
    async replyCard(colleagueId, replyTo, card, options) {
      gateway.cardReplies.push({ colleagueId, replyTo, card, options });
      return { providerMessageId: `feishu:om_q_${gateway.cardReplies.length}` };
    },
    async updateCard(colleagueId, messageId, card) {
      gateway.cardUpdates.push({ colleagueId, messageId, card });
      return { messageId };
    },
    async replyText(colleagueId, replyTo, text, options) {
      gateway.textReplies.push({ colleagueId, replyTo, text, options });
      return { providerMessageId: `feishu:om_text_${gateway.textReplies.length}` };
    },
  };
  return gateway;
}

function createBroker(overrides = {}) {
  const gateway = overrides.gateway ?? createGateway();
  const logs = { info: [], warn: [] };
  const logger = { info(text) { logs.info.push(text); }, warn(text) { logs.warn.push(text); } };
  const broker = new QuestionBroker({
    gateway,
    logger,
    now: () => 1_700_000_000_000,
    ...(overrides.storeFor === undefined ? {} : { storeFor: overrides.storeFor }),
  });
  return { broker, gateway, logs };
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function requestArgs(overrides = {}) {
  return {
    colleague,
    chatId: 'feishu:oc_g1',
    replyToMessageId: 'feishu:om_1',
    replyInThread: false,
    requesterName: 'Alice',
    requesterId: 'ou_alice',
    triggerers: [{ id: 'ou_alice', name: 'Alice' }],
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '继续' }, { label: '停止' }] }],
    signal: null,
    ...overrides,
  };
}

function cardText(card) {
  return card.body.elements.map((element) => element.content ?? element.text?.content ?? '').join('\n');
}

function questionCode(card) {
  return /\*\*回答码\*\*：\*\*([0-9A-F]+)\*\*/.exec(cardText(card))?.[1] ?? null;
}

function questionId(card) {
  return card.body.elements.find((element) => element.tag === 'button')?.behaviors?.[0]?.value?.questionId ?? null;
}

function cardEvent({ operator = 'ou_alice', questionId: id, action = 'answer_question', questionIndex = 0, optionIndex = 0, chatId = 'feishu:oc_g1', formValue = undefined }) {
  return {
    event: {
      operator: { open_id: operator },
      action: {
        value: { action, questionId: id, questionIndex, optionIndex },
        ...(formValue === undefined ? {} : { form_value: formValue }),
      },
      context: { open_chat_id: chatId },
    },
  };
}

function createQuestionStore() {
  const saved = new Map();
  return {
    saved,
    store: {
      savePendingQuestion(entry) { saved.set(entry.id, entry); },
      deletePendingQuestion(id) { saved.delete(id); },
      listPendingQuestions() { return [...saved.values()]; },
    },
  };
}

test('question cards can be answered by administrators or batch triggerers only', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const promise = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  const card = gateway.cardReplies[0].card;
  assert.equal(card.header.template, 'orange');
  assert.equal(card.header.subtitle.content, '需要你回答');
  const text = cardText(card);
  assert.match(text, /\*\*请求人\*\*：<at id=ou_alice><\/at>/);
  assert.match(text, /继续吗？/);
  assert.match(text, /可操作人/);
  assert.match(text, /<at id=ou_admin><\/at> 管理员/);
  assert.match(text, /<at id=ou_alice><\/at> 触发者/);
  const buttons = card.body.elements.filter((element) => element.tag === 'button');
  assert.deepEqual(buttons[0].behaviors[0].value, {
    action: 'answer_question', questionId: questionId(card), questionIndex: 0, optionIndex: 0,
  });
  const id = questionId(card);

  const denied = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_other', questionId: id }));
  assert.equal(denied.toast.type, 'error');
  assert.match(denied.toast.content, /无权限/);
  assert.match(denied.toast.content, /管理员/);
  assert.match(denied.toast.content, /Alice 触发者/);
  assert.equal(broker.pendingCount(), 1);

  const approved = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_alice', questionId: id, optionIndex: 1 }));
  assert.equal(approved.toast.type, 'success');
  assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['停止'] }] });
  assert.equal(broker.pendingCount(), 0);
  assert.equal(gateway.cardUpdates.length, 0);
  assert.equal(approved.card?.type, 'raw');
  const updated = cardText(approved.card.data);
  assert.match(updated, /已回答/);
  assert.match(updated, /操作者/);
  assert.match(updated, /<at id=ou_alice><\/at>/);
  assert.equal(approved.card.data.body.elements.some((element) => element.tag === 'button'), false);
});

function cuaApprovalQuestion() {
  return {
    id: 'cua-app-access',
    question: 'Allow computer use to launch if needed, read, capture, and control 设置?',
    detail: 'Once allowed, the agent can view and operate this app.',
    options: [
      { label: 'Allow for this session' },
      { label: 'Deny' },
      { label: 'Always allow' },
      { label: 'Always deny' },
    ],
    intent: {
      kind: 'approval',
      approve: 'Allow for this session',
      reject: 'Deny',
      remember: { approve: 'Always allow', reject: 'Always deny' },
      subject: { name: '设置' },
      display: {
        question: { en: 'Allow agent to control this application via computer use?', zh: '允许智能体自动操作此应用吗？' },
        detail: { en: 'Once allowed...', zh: '允许后，智能体将能够查看并操作此应用。' },
      },
    },
  };
}

test('CUA approval questions render localized cards and map answers back to canonical labels', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const promise = broker.request(requestArgs({ questions: [cuaApprovalQuestion()] }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const card = gateway.cardReplies[0].card;
  assert.equal(card.header.subtitle.content, '需要你审批');
  const text = cardText(card);
  assert.match(text, /需要审批（批准后才会继续执行）/);
  assert.match(text, /允许智能体自动操作此应用吗？（设置）/);
  assert.match(text, /允许后，智能体将能够查看并操作此应用。/);
  assert.match(text, /始终允许\/始终拒绝/);
  const buttons = card.body.elements.filter((element) => element.tag === 'button');
  assert.deepEqual(buttons.map((button) => button.text.content), ['本会话允许', '拒绝', '始终允许', '始终拒绝']);
  const id = questionId(card);
  const answered = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, optionIndex: 0 }));
  assert.equal(answered.toast.type, 'success');
  assert.deepEqual(await promise, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] });
  assert.equal(gateway.cardUpdates.length, 0);
  assert.equal(answered.card?.type, 'raw');
  const updated = cardText(answered.card.data);
  assert.match(updated, /已回答/);
  assert.match(updated, /本会话允许/);
  assert.equal(updated.includes('Allow for this session'), false);

  const textPromise = broker.request(requestArgs({ questions: [cuaApprovalQuestion()] }));
  await waitFor(() => gateway.cardReplies.length === 2);
  const code = questionCode(gateway.cardReplies[1].card);
  await broker.handleTextCommand(colleague, {
    messageId: 'feishu:om_alice', contentText: `回答 ${code} 本会话允许`, chatId: 'feishu:oc_g1', senderId: 'ou_alice',
  });
  assert.deepEqual(await textPromise, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] });
});

test('CUA first-use notice is localized and acknowledges with the canonical option', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const promise = broker.request(requestArgs({
    questions: [{
      id: 'cua-first-use',
      question: 'New feature: computer use',
      detail: 'DeepSeek Harness can now operate desktop apps for you. You will be asked to approve any app before the agent accesses it.',
      options: [{ label: 'Got it' }],
    }],
  }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const card = gateway.cardReplies[0].card;
  assert.equal(card.header.subtitle.content, '电脑操作说明');
  const text = cardText(card);
  assert.match(text, /自动电脑操作说明/);
  assert.match(text, /新功能：自动电脑操作/);
  assert.match(text, /智能体访问任何应用前，都会先征得你的同意/);
  const buttons = card.body.elements.filter((element) => element.tag === 'button');
  assert.deepEqual(buttons.map((button) => button.text.content), ['知道了']);
  const answered = await broker.decideFromCard('colleague-1', cardEvent({ questionId: questionId(card), optionIndex: 0 }));
  assert.equal(answered.toast.type, 'success');
  assert.deepEqual(await promise, { answers: [{ id: 'cua-first-use', selected: ['Got it'] }] });
});

test('multi-select questions use a form dropdown and submit all answers at once', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const promise = broker.request(requestArgs({
    questions: [{
      id: 'q1',
      question: '选择要执行的项目',
      multiSelect: true,
      options: [{ label: 'A' }, { label: 'B' }],
    }],
  }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const card = gateway.cardReplies[0].card;
  const form = card.body.elements.find((element) => element.tag === 'form');
  assert.ok(form);
  const field = form.elements.find((element) => element.name === 'q_0');
  assert.equal(field.tag, 'multi_select_static');
  assert.equal(field.required, true);
  assert.deepEqual(field.options.map((option) => option.value), ['0', '1']);
  const submit = form.elements.find((element) => element.tag === 'button');
  assert.equal(submit.form_action_type, 'submit');
  assert.equal(submit.behaviors[0].value.action, 'submit_question_form');
  const id = submit.behaviors[0].value.questionId;

  const ignored = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, action: 'form_field' }));
  assert.equal(ignored, null);
  assert.equal(broker.pendingCount(), 1);

  const missing = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, action: 'submit_question_form', formValue: {} }));
  assert.equal(missing.toast.type, 'warning');
  assert.match(missing.toast.content, /第 1 题/);
  assert.equal(broker.pendingCount(), 1);

  const submitted = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, action: 'submit_question_form', formValue: { q_0: ['0', '1'] } }));
  assert.equal(submitted.toast.type, 'success');
  assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['A', 'B'] }] });
  assert.equal(gateway.cardUpdates.length, 0);
  assert.match(cardText(submitted.card.data), /已回答/);
  assert.match(cardText(submitted.card.data), /A、B/);
});

test('multiple questions render as one form with single-select and multi-select fields', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const promise = broker.request(requestArgs({
    questions: [
      { id: 'q1', question: '第一题', options: [{ label: '甲' }, { label: '乙' }] },
      { id: 'q2', question: '第二题', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    ],
  }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const card = gateway.cardReplies[0].card;
  const form = card.body.elements.find((element) => element.tag === 'form');
  assert.ok(form);
  const fields = form.elements.filter((element) => element.tag === 'select_static' || element.tag === 'multi_select_static');
  assert.deepEqual(fields.map((field) => [field.name, field.tag]), [['q_0', 'select_static'], ['q_1', 'multi_select_static']]);
  const submit = form.elements.find((element) => element.tag === 'button');
  const id = submit.behaviors[0].value.questionId;
  const partial = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, action: 'submit_question_form', formValue: { q_0: '1' } }));
  assert.equal(partial.toast.type, 'warning');
  assert.match(partial.toast.content, /第 2 题/);
  assert.equal(broker.pendingCount(), 1);
  const submitted = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, action: 'submit_question_form', formValue: { q_0: '1', q_1: ['0', '1'] } }));
  assert.equal(submitted.toast.type, 'success');
  assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['乙'] }, { id: 'q2', selected: ['A', 'B'] }] });
  assert.match(cardText(submitted.card.data), /已回答/);
});

test('text fallback answers single and multiple questions and rejects unauthorized replies with notice', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const single = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  const code = questionCode(gateway.cardReplies[0].card);
  assert.ok(code);
  assert.equal(await broker.handleTextCommand(colleague, {
    messageId: 'feishu:om_other', contentText: `回答 ${code} 继续`, chatId: 'feishu:oc_g1', senderId: 'ou_other',
  }), true);
  assert.match(gateway.textReplies[0].text, /无权限/);
  assert.match(gateway.textReplies[0].text, /Alice 触发者/);
  assert.equal(broker.pendingCount(), 1);
  assert.equal(await broker.handleTextCommand(colleague, {
    messageId: 'feishu:om_alice', contentText: `回答 ${code.toLowerCase()} 2`, chatId: 'feishu:oc_g1', senderId: 'ou_alice',
  }), true);
  assert.deepEqual(await single, { answers: [{ id: 'q1', selected: ['停止'] }] });

  const multiple = broker.request(requestArgs({
    questions: [
      { id: 'q1', question: '第一题', options: [{ label: '甲' }, { label: '乙' }] },
      { id: 'q2', question: '第二题', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    ],
  }));
  await waitFor(() => gateway.cardReplies.length === 2);
  const multiCode = questionCode(gateway.cardReplies[1].card);
  assert.equal(await broker.handleTextCommand(colleague, {
    messageId: 'feishu:om_admin', contentText: `回答 ${multiCode} 1=乙 2=A,B`, chatId: 'feishu:oc_g1', senderId: 'ou_admin',
  }), true);
  assert.deepEqual(await multiple, {
    answers: [
      { id: 'q1', selected: ['乙'] },
      { id: 'q2', selected: ['A', 'B'] },
    ],
  });
});

test('question aborts, colleague cancellation and dispose update cards and reject waiters', async (t) => {
  const { broker, gateway } = createBroker();
  const controller = new AbortController();
  const aborted = broker.request(requestArgs({ signal: controller.signal }));
  await waitFor(() => gateway.cardReplies.length === 1);
  controller.abort(new Error('用户取消'));
  await assert.rejects(aborted, /用户取消/);
  assert.equal(broker.pendingCount(), 0);
  assert.match(cardText(gateway.cardUpdates.at(-1).card), /已取消/);

  const cancelled = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 2);
  await broker.cancelColleague('colleague-1');
  await assert.rejects(cancelled, /取消/);
  assert.equal(broker.pendingCount(), 0);

  const disposed = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 3);
  await broker.dispose();
  await assert.rejects(disposed, /取消/);
  await assert.rejects(broker.request(requestArgs()), /已停止/);
});

test('question requests fail closed without any authorized operator', async () => {
  const { broker, gateway } = createBroker();
  await assert.rejects(
    broker.request(requestArgs({ colleague: { ...colleague, approvals: { whitelist: [] } }, triggerers: [] })),
    /没有可回答的人/,
  );
  assert.equal(gateway.cardReplies.length, 0);
  await broker.dispose();
});

test('pending questions persist card identity and partial answers, then clear on answer', async () => {
  const saved = new Map();
  const store = {
    savePendingQuestion(entry) { saved.set(entry.id, entry); },
    deletePendingQuestion(id) { saved.delete(id); },
    listPendingQuestions() { return [...saved.values()]; },
  };
  const gateway = createGateway();
  const broker = new QuestionBroker({
    gateway, logger: { info() {}, warn() {} }, now: () => 1_700_000_000_000, storeFor: () => store,
  });
  const decision = broker.request(requestArgs({
    questions: [
      { id: 'q1', question: '选哪些？', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '确定吗？', options: [{ label: '是' }, { label: '否' }] },
    ],
  }));
  await waitFor(() => saved.size === 1);
  const entry = saved.values().next().value;
  assert.equal(entry.messageId, 'feishu:om_q_1');
  assert.equal(entry.questions.length, 2);
  assert.deepEqual([...entry.authorizedIds].sort(), ['ou_admin', 'ou_alice']);
  assert.ok(JSON.stringify(gateway.cardReplies[0].card).includes(entry.id), '提问卡携带持久化的 questionId');
  const qid = entry.id;
  const partial = await broker.decideFromCard('colleague-1', cardEvent({
    questionId: qid, action: 'answer_question', questionIndex: 0, optionIndex: 0,
  }));
  assert.equal(partial.toast.type, 'success');
  assert.deepEqual(saved.get(entry.id).answers, [['q1', { selected: ['A'], custom: '' }]]);
  const handled = await broker.handleTextCommand(colleague, {
    chatId: 'feishu:oc_g1', senderId: 'ou_alice', contentText: `回答 ${entry.code} 2=否`,
  });
  assert.equal(handled, true);
  assert.equal(saved.size, 0, '提交回答后清除持久记录');
  const answer = await decision;
  assert.deepEqual(answer.answers.find((item) => item.id === 'q1').selected, ['A']);
  assert.deepEqual(answer.answers.find((item) => item.id === 'q2').selected, ['否']);
  await broker.dispose();
});

test('startup recovery closes stale question cards and clears persisted rows', async () => {
  const gateway = createGateway();
  const stale = {
    id: 'q_stale', code: 'ABCDEF', colleagueId: 'colleague-1', colleagueLabel: '小同', chatId: 'feishu:oc_g1',
    replyToMessageId: 'feishu:om_1', replyInThread: false, requesterName: 'Alice', requesterId: 'ou_alice',
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '继续' }, { label: '停止' }] }],
    answers: [['q1', { selected: ['继续'], custom: '' }]],
    authorizedIds: ['ou_admin', 'ou_alice'], authorizedPeople: [{ id: 'ou_alice', name: 'Alice' }],
    createdAt: 1_700_000_000_000, messageId: 'feishu:om_q_stale',
  };
  let rows = [stale];
  const store = {
    listPendingQuestions() { return rows; },
    deletePendingQuestion(id) { rows = rows.filter((row) => row.id !== id); },
  };
  const broker = new QuestionBroker({
    gateway, logger: { info() {}, warn() {} }, now: () => 1_700_000_000_000, storeFor: () => store,
  });
  const recovered = await broker.recoverStale('colleague-1');
  assert.equal(recovered, 1);
  assert.equal(gateway.cardUpdates.length, 1);
  assert.equal(gateway.cardUpdates[0].messageId, 'feishu:om_q_stale');
  assert.match(cardText(gateway.cardUpdates[0].card), /已取消/);
  assert.deepEqual(rows, []);
  assert.equal(broker.pendingCount(), 0);
  await broker.dispose();
});

test('failed question card update keeps the settled record and recovery retries the final status', async () => {
  const saved = new Map();
  const store = {
    savePendingQuestion(entry) { saved.set(entry.id, entry); },
    deletePendingQuestion(id) { saved.delete(id); },
    listPendingQuestions() { return [...saved.values()]; },
  };
  const gateway = createGateway();
  let failUpdate = true;
  const originalUpdate = gateway.updateCard;
  gateway.updateCard = async (colleagueId, messageId, card) => {
    if (failUpdate) throw new Error('network down');
    return await originalUpdate(colleagueId, messageId, card);
  };
  const broker = new QuestionBroker({
    gateway, logger: { info() {}, warn() {} }, now: () => 1_700_000_000_000, storeFor: () => store,
  });
  const decision = broker.request(requestArgs());
  await waitFor(() => saved.size === 1);
  const entry = saved.values().next().value;
  const handled = await broker.handleTextCommand(colleague, {
    chatId: 'feishu:oc_g1', senderId: 'ou_alice', contentText: `回答 ${entry.code} 继续`,
  });
  assert.equal(handled, true);
  assert.equal(saved.size, 1, '卡片更新失败保留终态记录');
  const savedEntry = saved.get(entry.id);
  assert.equal(savedEntry.settled, true);
  assert.equal(savedEntry.status, 'answered');
  assert.equal(savedEntry.decidedBy, 'ou_alice');
  const answer = await decision;
  assert.equal(answer.answers[0].selected[0], '继续');
  failUpdate = false;
  assert.equal(await broker.recoverStale('colleague-1'), 1);
  assert.equal(saved.size, 0);
  assert.equal(gateway.cardUpdates.length, 1);
  assert.match(cardText(gateway.cardUpdates[0].card), /已回答/);
  await broker.dispose();
});

test('English CUA approval and first-use notices keep English copy while answering with canonical labels', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const approval = withLocale('en-US', () => broker.request(requestArgs({ questions: [cuaApprovalQuestion()] })));
  await waitFor(() => gateway.cardReplies.length === 1);
  let card = gateway.cardReplies[0].card;
  let text = cardText(card);
  assert.match(text, /Allow agent to control this application via computer use\? \(设置\)/);
  assert.match(text, /Once allowed\.\.\./);
  assert.equal(text.includes('允许智能体自动操作此应用吗'), false);
  assert.equal(text.includes('允许后，智能体将能够查看并操作此应用。'), false);
  const approvalButtons = card.body.elements.filter((element) => element.tag === 'button');
  assert.deepEqual(approvalButtons.map((button) => button.text.content), [
    'Allow for this session',
    'Deny',
    'Always allow',
    'Always deny',
  ]);
  const answered = await broker.decideFromCard('colleague-1', cardEvent({ questionId: questionId(card), optionIndex: 1 }));
  assert.equal(answered.toast.type, 'success');
  assert.equal(answered.toast.content, 'Answers submitted.');
  assert.deepEqual(await approval, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] });
  assert.equal(answered.card?.type, 'raw');
  assert.equal(cardText(answered.card.data).includes('拒绝'), false);

  const notice = withLocale('en-US', () => broker.request(requestArgs({
    questions: [{
      id: 'cua-first-use',
      question: 'New feature: computer use',
      detail: 'DeepSeek Harness can now operate desktop apps for you. You will be asked to approve any app before the agent accesses it.',
      options: [{ label: 'Got it' }],
    }],
  })));
  await waitFor(() => gateway.cardReplies.length === 2);
  card = gateway.cardReplies[1].card;
  text = cardText(card);
  assert.match(text, /New feature: computer use/);
  assert.match(text, /DeepSeek Harness can now operate desktop apps for you\./);
  assert.match(text, /You will be asked to approve any app before the agent accesses it\./);
  assert.equal(text.includes('新功能：自动电脑操作'), false);
  assert.equal(text.includes('知道了'), false);
  const noticeButtons = card.body.elements.filter((element) => element.tag === 'button');
  assert.deepEqual(noticeButtons.map((button) => button.text.content), ['Got it']);
  const acknowledged = await broker.decideFromCard('colleague-1', cardEvent({ questionId: questionId(card), optionIndex: 0 }));
  assert.equal(acknowledged.toast.content, 'Answers submitted.');
  assert.deepEqual(await notice, { answers: [{ id: 'cua-first-use', selected: ['Got it'] }] });

  const fallbackNotice = withLocale('en-US', () => broker.request(requestArgs({
    questions: [{
      id: 'cua-first-use',
      question: 'New feature: computer use',
      options: [{ label: 'Got it' }],
    }],
  })));
  await waitFor(() => gateway.cardReplies.length === 3);
  text = cardText(gateway.cardReplies[2].card);
  assert.match(text, /New feature: computer use/);
  assert.match(text, /before accessing any app/);
  assert.match(text, /mouse and keyboard/);
  assert.equal(text.includes('知道了'), false);

  const fallbackApproval = {
    ...cuaApprovalQuestion(),
    id: 'approval-fallback',
    intent: {
      ...cuaApprovalQuestion().intent,
      display: { question: { zh: '允许？' }, detail: { zh: '中文说明' } },
    },
  };
  const fallback = withLocale('en', () => broker.request(requestArgs({ questions: [fallbackApproval] })));
  await waitFor(() => gateway.cardReplies.length === 4);
  card = gateway.cardReplies[3].card;
  text = cardText(card);
  assert.match(text, /Allow computer use to launch if needed, read, capture, and control 设置\?/);
  assert.match(text, /Once allowed, the agent can view and operate this app\./);
  assert.equal(text.includes('允许？'), false);
  assert.equal(text.includes('中文说明'), false);
  const fallbackButtons = card.body.elements.filter((element) => element.tag === 'button');
  assert.deepEqual(fallbackButtons.map((button) => button.text.content), [
    'Allow for this session',
    'Deny',
    'Always allow',
    'Always deny',
  ]);
  await broker.cancelColleague('colleague-1');
  await assert.rejects(fallbackNotice, /The question was cancelled\./);
  await assert.rejects(fallback, /The question was cancelled\./);
});

test('English questions keep raw option values while cards and toasts use the captured locale', async (t) => {
  const { saved, store } = createQuestionStore();
  const { broker, gateway } = createBroker({ storeFor: () => store });
  t.after(() => broker.dispose());
  const promise = withLocale('en-US', () => broker.request(requestArgs({
    questions: [
      { id: 'q1', question: 'Which colors?', multiSelect: true, options: [{ label: 'Red' }, { label: 'Blue' }] },
      { id: 'q2', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] },
    ],
  })));
  await waitFor(() => saved.size === 1);
  const entry = [...saved.values()][0];
  assert.equal(entry.locale, 'en-US');
  assert.deepEqual(entry.questions[0].options.map((option) => option.label), ['Red', 'Blue']);
  assert.deepEqual(entry.questions[0].options.map((option) => option.displayLabel), ['Red', 'Blue']);
  const form = gateway.cardReplies[0].card.body.elements.find((element) => element.tag === 'form');
  assert.ok(form);
  const prompts = form.elements
    .filter((element) => element.tag === 'markdown')
    .map((element) => element.content)
    .join('\n');
  assert.match(prompts, /Which colors\?/);
  assert.match(prompts, /Continue\?/);
  const id = entry.id;

  const denied = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_other', questionId: id }));
  assert.equal(denied.toast.type, 'error');
  assert.equal(denied.toast.content, 'Permission denied. Authorized responders: administrator, Alice (triggerer)');
  const stale = await withLocale('en-US', () => broker.decideFromCard(
    'colleague-1',
    cardEvent({ questionId: 'missing-question' }),
  ));
  assert.equal(stale.toast.type, 'info');
  assert.equal(stale.toast.content, 'This question has expired or has already been answered.');
  const unrecognized = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, optionIndex: 99 }));
  assert.equal(unrecognized.toast.type, 'warning');
  assert.equal(unrecognized.toast.content, 'This answer action is not recognized.');
  const missing = await broker.decideFromCard('colleague-1', cardEvent({
    questionId: id, action: 'submit_question_form', formValue: {},
  }));
  assert.equal(missing.toast.type, 'warning');
  assert.equal(missing.toast.content, 'Unanswered questions: 1, 2.');
  const selection = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, optionIndex: 1 }));
  assert.equal(selection.toast.type, 'success');
  assert.equal(selection.toast.content, 'Selection updated: Blue');
  const submitted = await broker.decideFromCard('colleague-1', cardEvent({
    questionId: id, action: 'submit_question_form', formValue: { q_0: ['0', '1'], q_1: '0' },
  }));
  assert.equal(submitted.toast.type, 'success');
  assert.equal(submitted.toast.content, 'Answers submitted.');
  assert.deepEqual(await promise, {
    answers: [
      { id: 'q1', selected: ['Red', 'Blue'] },
      { id: 'q2', selected: ['Yes'] },
    ],
  });
  assert.equal(saved.size, 0);
});

test('English text answers accept answer commands and keep the entry locale during deferred updates', async (t) => {
  const { saved, store } = createQuestionStore();
  const { broker, gateway } = createBroker({ storeFor: () => store });
  const updateLocales = [];
  const originalUpdate = gateway.updateCard;
  gateway.updateCard = async (...args) => {
    updateLocales.push(currentLocale());
    return await originalUpdate(...args);
  };
  t.after(() => broker.dispose());
  const promise = withLocale('en-US', () => broker.request(requestArgs({
    questions: [
      { id: 'q1', question: 'First?', options: [{ label: 'Yes' }, { label: 'No' }] },
      { id: 'q2', question: 'Second?', options: [{ label: 'A' }, { label: 'B' }] },
    ],
  })));
  await waitFor(() => saved.size === 1);
  const entry = [...saved.values()][0];
  const code = entry.code;
  const send = (contentText, senderId = 'ou_alice', messageId = 'feishu:om_en') => broker.handleTextCommand(colleague, {
    messageId, contentText, chatId: 'feishu:oc_g1', senderId,
  });

  assert.equal(await send(`answer ${code} Yes`, 'ou_other', 'feishu:om_other'), true);
  assert.equal(gateway.textReplies.at(-1).text, 'Permission denied. Authorized responders: administrator, Alice (triggerer).');
  assert.equal(broker.pendingCount(), 1);
  assert.equal(await send(`answer ${code}`), true);
  assert.equal(gateway.textReplies.at(-1).text, `Usage: answer ${code} 1=answer 2=answer`);
  assert.equal(await send(`answer ${code} 3=maybe`), true);
  assert.equal(gateway.textReplies.at(-1).text, `Question number out of range: 3. Usage: answer ${code} 1=answer 2=answer`);
  assert.equal(await send(`Answer ${code} 1=Yes`), true);
  assert.equal(updateLocales.at(-1), 'en-US');
  assert.equal(gateway.textReplies.at(-1).text, 'Recorded. Still waiting for answers to: 2.');
  assert.equal(broker.pendingCount(), 1);
  assert.equal(await send(`answer ${code} 2=B`), true);
  assert.equal(updateLocales.at(-1), 'en-US');
  assert.deepEqual(await promise, {
    answers: [
      { id: 'q1', selected: ['Yes'] },
      { id: 'q2', selected: ['B'] },
    ],
  });
  assert.equal(saved.size, 0);

  const single = withLocale('en-US', () => broker.request(requestArgs({
    questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  })));
  await waitFor(() => gateway.cardReplies.length === 2 && saved.size === 1);
  const singleEntry = [...saved.values()][0];
  assert.notEqual(singleEntry.id, entry.id);
  assert.equal(await send(`answer ${singleEntry.code}`), true);
  assert.equal(gateway.textReplies.at(-1).text, `Usage: answer ${singleEntry.code} <answer>`);
  assert.equal(await send(`answer ${singleEntry.code} No`), true);
  assert.equal(updateLocales.at(-1), 'en-US');
  assert.deepEqual(await single, { answers: [{ id: 'q1', selected: ['No'] }] });
});

test('English question cancellation and disposal use English notices outside the request context', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const pending = withLocale('en-US', () => broker.request(requestArgs()));
  await waitFor(() => gateway.cardReplies.length === 1);
  await broker.cancelColleague('colleague-1');
  await assert.rejects(pending, /The question was cancelled\./);
  await broker.dispose();
  const stopped = await withLocale('en-US', () => broker.decideFromCard('colleague-1', cardEvent({ questionId: 'missing' })));
  assert.deepEqual(stopped, { toast: { type: 'info', content: 'Questions are no longer available.' } });
  await assert.rejects(
    withLocale('en-US', () => broker.request(requestArgs())),
    /Questions are no longer available\./,
  );
});

test('English send failures keep the localized prefix and redact bearer tokens', async () => {
  const gateway = createGateway();
  gateway.replyCard = async () => { throw new Error('Bearer sample-secret-value'); };
  const broker = new QuestionBroker({ gateway, logger: { info() {}, warn() {} } });
  await assert.rejects(
    withLocale('en-US', () => broker.request(requestArgs())),
    (error) => {
      assert.equal(error.message, 'Failed to send the question card: Bearer [redacted]');
      assert.equal(error.message.includes('sample-secret-value'), false);
      return true;
    },
  );
  assert.equal(broker.pendingCount(), 0);
  await broker.dispose();
});
