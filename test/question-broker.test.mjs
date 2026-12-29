import assert from 'node:assert/strict';
import test from 'node:test';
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
      return { providerMessageId: `om_q_${gateway.cardReplies.length}` };
    },
    async updateCard(colleagueId, messageId, card) {
      gateway.cardUpdates.push({ colleagueId, messageId, card });
      return { messageId };
    },
    async replyText(colleagueId, replyTo, text, options) {
      gateway.textReplies.push({ colleagueId, replyTo, text, options });
      return { providerMessageId: `om_text_${gateway.textReplies.length}` };
    },
  };
  return gateway;
}

function createBroker(overrides = {}) {
  const gateway = overrides.gateway ?? createGateway();
  const logs = { info: [], warn: [] };
  const logger = { info(text) { logs.info.push(text); }, warn(text) { logs.warn.push(text); } };
  const broker = new QuestionBroker({ gateway, logger, now: () => 1_700_000_000_000 });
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
    chatId: 'oc_g1',
    replyToMessageId: 'om_1',
    replyInThread: false,
    requesterName: 'Alice',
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

function cardEvent({ operator = 'ou_alice', questionId: id, action = 'answer_question', questionIndex = 0, optionIndex = 0, chatId = 'oc_g1' }) {
  return {
    event: {
      operator: { open_id: operator },
      action: { value: { action, questionId: id, questionIndex, optionIndex } },
      context: { open_chat_id: chatId },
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
  assert.match(text, /继续吗？/);
  assert.match(text, /可操作人/);
  assert.match(text, /ou_admin/);
  assert.match(text, /Alice（ou_alice）/);
  const buttons = card.body.elements.filter((element) => element.tag === 'button');
  assert.deepEqual(buttons[0].behaviors[0].value, {
    action: 'answer_question', questionId: questionId(card), questionIndex: 0, optionIndex: 0,
  });
  const id = questionId(card);

  const denied = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_other', questionId: id }));
  assert.equal(denied.toast.type, 'error');
  assert.match(denied.toast.content, /无权限/);
  assert.match(denied.toast.content, /ou_admin/);
  assert.match(denied.toast.content, /Alice（ou_alice）/);
  assert.equal(broker.pendingCount(), 1);

  const approved = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_alice', questionId: id, optionIndex: 1 }));
  assert.equal(approved.toast.type, 'success');
  assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['停止'] }] });
  assert.equal(broker.pendingCount(), 0);
  const updated = cardText(gateway.cardUpdates.at(-1).card);
  assert.match(updated, /已回答/);
  assert.match(updated, /操作者/);
  assert.match(updated, /ou_alice/);
  assert.equal(gateway.cardUpdates.at(-1).card.body.elements.some((element) => element.tag === 'button'), false);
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
  const updated = cardText(gateway.cardUpdates.at(-1).card);
  assert.match(updated, /已回答/);
  assert.match(updated, /本会话允许/);
  assert.equal(updated.includes('Allow for this session'), false);

  const textPromise = broker.request(requestArgs({ questions: [cuaApprovalQuestion()] }));
  await waitFor(() => gateway.cardReplies.length === 2);
  const code = questionCode(gateway.cardReplies[1].card);
  await broker.handleTextCommand(colleague, {
    messageId: 'om_alice', contentText: `回答 ${code} 本会话允许`, chatId: 'oc_g1', senderId: 'ou_alice',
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

test('multi-select questions toggle options and require submit', async (t) => {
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
  const id = questionId(gateway.cardReplies[0].card);
  const first = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, optionIndex: 0 }));
  assert.equal(first.toast.type, 'success');
  const second = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, optionIndex: 1 }));
  assert.equal(second.toast.type, 'success');
  assert.equal(broker.pendingCount(), 1);
  const submit = await broker.decideFromCard('colleague-1', cardEvent({ questionId: id, action: 'submit_question' }));
  assert.equal(submit.toast.type, 'success');
  assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['A', 'B'] }] });
  assert.match(cardText(gateway.cardUpdates.at(-1).card), /已回答/);
});

test('text fallback answers single and multiple questions and rejects unauthorized replies with notice', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const single = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  const code = questionCode(gateway.cardReplies[0].card);
  assert.ok(code);
  assert.equal(await broker.handleTextCommand(colleague, {
    messageId: 'om_other', contentText: `回答 ${code} 继续`, chatId: 'oc_g1', senderId: 'ou_other',
  }), true);
  assert.match(gateway.textReplies[0].text, /无权限/);
  assert.match(gateway.textReplies[0].text, /Alice（ou_alice）/);
  assert.equal(broker.pendingCount(), 1);
  assert.equal(await broker.handleTextCommand(colleague, {
    messageId: 'om_alice', contentText: `回答 ${code.toLowerCase()} 2`, chatId: 'oc_g1', senderId: 'ou_alice',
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
    messageId: 'om_admin', contentText: `回答 ${multiCode} 1=乙 2=A,B`, chatId: 'oc_g1', senderId: 'ou_admin',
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
