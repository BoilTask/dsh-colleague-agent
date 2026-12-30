import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalBroker, APPROVAL_TIMEOUT_MS } from '../src/host/approval-broker.js';

const colleague = {
  id: 'colleague-1',
  label: '小同',
  approvals: { whitelist: ['ou_approver'] },
};

function createGateway() {
  const gateway = {
    cardReplies: [],
    cardUpdates: [],
    textReplies: [],
    failReply: null,
    failUpdate: null,
    async replyText(colleagueId, replyTo, text, options) {
      gateway.textReplies.push({ colleagueId, replyTo, text, options });
      return { providerMessageId: `om_text_${gateway.textReplies.length}` };
    },
    async replyCard(colleagueId, replyTo, card, options) {
      if (gateway.failReply) throw gateway.failReply;
      gateway.cardReplies.push({ colleagueId, replyTo, card, options });
      return { providerMessageId: `om_appr_${gateway.cardReplies.length}` };
    },
    async updateCard(colleagueId, messageId, card) {
      if (gateway.failUpdate) throw gateway.failUpdate;
      gateway.cardUpdates.push({ colleagueId, messageId, card });
      return { messageId };
    },
  };
  return gateway;
}

function createTimers() {
  const timers = [];
  return {
    timers,
    setTimeoutFn: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => {
      timer.cleared = true;
    },
  };
}

function createBroker(overrides = {}) {
  const gateway = overrides.gateway ?? createGateway();
  const timers = overrides.timers ?? createTimers();
  const logs = { info: [], warn: [] };
  const logger = { info(text) { logs.info.push(text); }, warn(text) { logs.warn.push(text); } };
  const broker = new ApprovalBroker({
    gateway,
    logger,
    now: overrides.now ?? (() => 1_700_000_000_000),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    timeoutMs: overrides.timeoutMs ?? APPROVAL_TIMEOUT_MS,
    ...(overrides.storeFor ? { storeFor: overrides.storeFor } : {}),
  });
  return { broker, gateway, timers, logs };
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
    requesterId: 'ou_alice',
    toolName: 'pwsh',
    argsSummary: '命令：npm test',
    reason: '运行命令',
    signal: null,
    ...overrides,
  };
}

function approvalInfo(card) {
  const text = card.body.elements.map((element) => element.content ?? '').join('\n');
  const code = /\*\*审批码\*\*：\*\*([0-9A-F]+)\*\*/.exec(text)?.[1] ?? null;
  const button = card.body.elements.find((element) => element.tag === 'button');
  const approvalId = button?.behaviors?.[0]?.value?.approvalId ?? null;
  return { code, approvalId };
}

function cardEvent({ operator = 'ou_approver', approvalId, decision, chatId = 'oc_g1', envelope = true }) {
  const event = {
    operator: { open_id: operator },
    action: { value: { action: decision === 'allow' ? 'approve_tool' : 'deny_tool', approvalId, decision } },
    context: { open_chat_id: chatId, open_message_id: 'om_appr_1' },
  };
  return envelope ? { schema: '2.0', event } : event;
}

function createApprovalStore() {
  const rows = new Map();
  const reviews = new Map();
  return {
    rows,
    reviews,
    savePendingApproval(entry) {
      rows.set(entry.id, {
        ...entry,
        authorizedIds: [...entry.authorizedIds],
        authorizedPeople: [...entry.authorizedPeople],
      });
    },
    deletePendingApproval(id) {
      return rows.delete(id);
    },
    listPendingApprovals(colleagueId = null) {
      return [...rows.values()].filter((entry) => colleagueId === null || entry.colleagueId === colleagueId);
    },
    saveAttachmentReview(entry) {
      reviews.set(entry.id, { ...entry, authorizedIds: [...entry.authorizedIds] });
    },
    deleteAttachmentReview(id) {
      return reviews.delete(id);
    },
    listAttachmentReviews(colleagueId = null) {
      return [...reviews.values()].filter((entry) => colleagueId === null || entry.colleagueId === colleagueId);
    },
  };
}

test('request sends an approval card and only a whitelisted card click grants one-shot approval', async (t) => {
  const { broker, gateway, timers } = createBroker();
  t.after(() => broker.dispose());
  const controller = new AbortController();
  const promise = broker.request(requestArgs({ signal: controller.signal }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const card = gateway.cardReplies[0].card;
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.header.template, 'orange');
  const text = card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(text, /小同/);
  assert.match(text, /\*\*请求人\*\*：<at id=ou_alice><\/at>/);
  assert.match(text, /npm test/);
  const buttons = card.body.elements.filter((element) => element.tag === 'button');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].text.content, '批准一次');
  assert.equal(buttons[0].behaviors[0].value.decision, 'allow');
  assert.equal(buttons[1].behaviors[0].value.decision, 'deny');
  const { code, approvalId } = approvalInfo(card);
  assert.ok(code && approvalId);
  assert.equal(timers.timers.length, 1);
  assert.equal(APPROVAL_TIMEOUT_MS, 600000);
  assert.equal(timers.timers[0].ms, 600000);
  assert.equal(broker.pendingCount('colleague-1'), 1);

  const denied = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_other', approvalId, decision: 'allow' }));
  assert.equal(denied.toast.type, 'error');
  assert.match(denied.toast.content, /无权限/);
  assert.match(denied.toast.content, /管理员/);
  assert.equal(broker.pendingCount(), 1);
  assert.equal(gateway.cardUpdates.length, 0);

  const wrongChat = await broker.decideFromCard('colleague-1', cardEvent({ approvalId, decision: 'allow', chatId: 'oc_other' }));
  assert.equal(wrongChat.toast.type, 'info');
  assert.equal(broker.pendingCount(), 1);

  const approved = await broker.decideFromCard('colleague-1', cardEvent({ approvalId, decision: 'allow', envelope: false }));
  assert.equal(approved.toast.type, 'success');
  assert.equal(await promise, 'allowed-once');
  assert.equal(broker.pendingCount(), 0);
  assert.equal(timers.timers[0].cleared, true);
  assert.equal(gateway.cardUpdates.length, 0);
  assert.equal(approved.card?.type, 'raw');
  const updatedText = approved.card.data.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(updatedText, /已批准（仅本次有效）/);
  assert.match(updatedText, /<at id=ou_approver><\/at>/);
  assert.equal(approved.card.data.body.elements.some((element) => element.tag === 'button'), false);

  const late = await broker.decideFromCard('colleague-1', cardEvent({ approvalId, decision: 'deny' }));
  assert.equal(late.toast.type, 'info');
});

test('attachment review override lets only admins confirm during review and cancels with the colleague', async (t) => {
  const { broker } = createBroker();
  t.after(() => broker.dispose());
  const reviewEvent = ({ operator = 'ou_approver', reviewId, chatId = 'oc_g1' } = {}) => ({
    schema: '2.0',
    event: {
      operator: { open_id: operator },
      action: { value: { action: 'approve_attachment_review', reviewId } },
      context: { open_chat_id: chatId, open_message_id: 'om_review_1' },
    },
  });
  const first = broker.beginReviewOverride({ colleague, chatId: 'oc_g1', fileName: 'report.md' });
  assert.ok(first?.id);
  first.attachMessage('om_review_1');
  const denied = await broker.decideFromCard('colleague-1', reviewEvent({ operator: 'ou_other', reviewId: first.id }));
  assert.equal(denied.toast.type, 'error');
  assert.match(denied.toast.content, /无权限/);
  assert.match(denied.toast.content, /仅管理员可操作/);
  assert.equal(first.cancel(), 'cancelled');
  assert.equal(await first.decision, 'cancelled');

  const second = broker.beginReviewOverride({ colleague, chatId: 'oc_g1', fileName: 'report.md' });
  const wrongChat = await broker.decideFromCard('colleague-1', reviewEvent({ reviewId: second.id, chatId: 'oc_other' }));
  assert.equal(wrongChat.toast.type, 'info');
  const allowed = await broker.decideFromCard('colleague-1', reviewEvent({ reviewId: second.id }));
  assert.equal(allowed.toast.type, 'success');
  assert.match(allowed.toast.content, /已确认可以发送/);
  assert.equal(await second.decision, 'allowed');
  assert.equal(second.cancel(), 'allowed');
  const late = await broker.decideFromCard('colleague-1', reviewEvent({ reviewId: second.id }));
  assert.equal(late.toast.type, 'info');
  assert.match(late.toast.content, /已结束|已失效/);

  const third = broker.beginReviewOverride({ colleague, chatId: 'oc_g1', fileName: 'chart.png' });
  await broker.cancelColleague('colleague-1');
  assert.equal(await third.decision, 'cancelled');
  assert.equal(broker.beginReviewOverride({ colleague: { ...colleague, approvals: { whitelist: [] } }, chatId: 'oc_g1' }), null);
  assert.equal(broker.beginReviewOverride({ colleague, chatId: '' }), null);
});

test('text fallback commands approve or reject only from whitelisted members in the same chat', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const first = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  const { code } = approvalInfo(gateway.cardReplies[0].card);
  assert.equal(await broker.handleTextCommand(colleague, { messageId: 'om_cmd_other', contentText: `批准 ${code}`, chatId: 'oc_g1', senderId: 'ou_other' }), true);
  assert.equal(gateway.textReplies.length, 1);
  assert.equal(gateway.textReplies[0].replyTo, 'om_cmd_other');
  assert.match(gateway.textReplies[0].text, /无权限/);
  assert.match(gateway.textReplies[0].text, /管理员/);
  assert.equal(await broker.handleTextCommand(colleague, { contentText: `批准 ${code}`, chatId: 'oc_other', senderId: 'ou_approver' }), false);
  assert.equal(await broker.handleTextCommand(colleague, { contentText: '批准 FFFFFF', chatId: 'oc_g1', senderId: 'ou_approver' }), false);
  assert.equal(await broker.handleTextCommand(colleague, { contentText: '你好', chatId: 'oc_g1', senderId: 'ou_approver' }), false);
  assert.equal(broker.pendingCount(), 1);
  assert.equal(await broker.handleTextCommand(colleague, { contentText: `@_user_1 批准 ${code.toLowerCase()}`, chatId: 'oc_g1', senderId: 'ou_approver' }), true);
  assert.equal(await first, 'allowed-once');

  const second = broker.request(requestArgs({ toolName: 'read', argsSummary: '路径：../secret.txt' }));
  await waitFor(() => gateway.cardReplies.length === 2);
  const secondCode = approvalInfo(gateway.cardReplies[1].card).code;
  assert.equal(await broker.handleTextCommand(colleague, { contentText: `拒绝 ${secondCode}`, chatId: 'oc_g1', senderId: 'ou_approver' }), true);
  assert.equal(await second, 'rejected');
});

test('triggerers in the current batch can approve alongside administrators', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const first = broker.request(requestArgs({ triggerers: [{ id: 'ou_alice', name: 'Alice' }] }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const text = gateway.cardReplies[0].card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(text, /可操作人/);
  assert.match(text, /<at id=ou_approver><\/at> 管理员/);
  assert.match(text, /<at id=ou_alice><\/at> 触发者/);
  const { approvalId } = approvalInfo(gateway.cardReplies[0].card);
  const denied = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_other', approvalId, decision: 'allow' }));
  assert.equal(denied.toast.type, 'error');
  assert.match(denied.toast.content, /Alice 触发者/);
  assert.match(denied.toast.content, /管理员/);
  const approved = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_alice', approvalId, decision: 'allow' }));
  assert.equal(approved.toast.type, 'success');
  assert.equal(await first, 'allowed-once');

  const noAdmin = { ...colleague, approvals: { whitelist: [] } };
  const second = broker.request(requestArgs({ colleague: noAdmin, triggerers: [{ id: 'ou_alice', name: 'Alice' }] }));
  await waitFor(() => gateway.cardReplies.length === 2);
  const secondCode = approvalInfo(gateway.cardReplies[1].card).code;
  assert.equal(await broker.handleTextCommand(noAdmin, { messageId: 'om_cmd_alice', contentText: `批准 ${secondCode}`, chatId: 'oc_g1', senderId: 'ou_alice' }), true);
  assert.equal(await second, 'allowed-once');
});

test('requests fail closed without a whitelist or when the card cannot be sent', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  assert.equal(await broker.request(requestArgs({ colleague: { ...colleague, approvals: { whitelist: [] } } })), 'rejected');
  assert.equal(gateway.cardReplies.length, 0);
  gateway.failReply = new Error('card send failed');
  assert.equal(await broker.request(requestArgs()), 'unavailable');
  assert.equal(broker.pendingCount(), 0);
});

test('pending approvals persist while waiting and are removed on settle', async (t) => {
  const store = createApprovalStore();
  const { broker, gateway } = createBroker({ storeFor: () => store });
  t.after(() => broker.dispose());
  const first = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  assert.equal(store.rows.size, 1);
  const { approvalId } = approvalInfo(gateway.cardReplies[0].card);
  await broker.decideFromCard('colleague-1', cardEvent({ approvalId, decision: 'allow' }));
  assert.equal(await first, 'allowed-once');
  assert.equal(store.rows.size, 0);
});

test('recoverStale closes leftover approval cards as expired or cancelled after a restart', async (t) => {
  const store = createApprovalStore();
  const now = 1_700_000_200_000;
  store.savePendingApproval({
    id: 'approval-expired',
    code: 'AAAAAA',
    colleagueId: 'colleague-1',
    colleagueLabel: '小同',
    chatId: 'oc_g1',
    replyToMessageId: 'om_1',
    replyInThread: false,
    requesterName: 'Alice',
    toolName: 'pwsh',
    argsSummary: '命令：npm test',
    reason: '运行命令',
    authorizedIds: new Set(['ou_approver']),
    authorizedPeople: [{ id: 'ou_approver', name: '管理员' }],
    createdAt: now - 200_000,
    expiresAt: now - 80_000,
    messageId: 'om_card_expired',
  });
  store.savePendingApproval({
    id: 'approval-cancelled',
    code: 'BBBBBB',
    colleagueId: 'colleague-1',
    colleagueLabel: '小同',
    chatId: 'oc_g1',
    replyToMessageId: 'om_2',
    replyInThread: false,
    requesterName: 'Alice',
    toolName: 'pwsh',
    argsSummary: '命令：npm run build',
    reason: '运行命令',
    authorizedIds: new Set(['ou_approver']),
    authorizedPeople: [{ id: 'ou_approver', name: '管理员' }],
    createdAt: now - 10_000,
    expiresAt: now + 110_000,
    messageId: 'om_card_cancelled',
  });
  const { broker, gateway } = createBroker({ now: () => now, storeFor: () => store });
  t.after(() => broker.dispose());
  assert.equal(await broker.recoverStale('colleague-1'), 2);
  assert.equal(store.rows.size, 0);
  assert.equal(gateway.cardUpdates.length, 2);
  const byMessage = new Map(gateway.cardUpdates.map((entry) => [entry.messageId, entry.card]));
  const expiredText = byMessage.get('om_card_expired').body.elements.map((element) => element.content ?? '').join('\n');
  const cancelledText = byMessage.get('om_card_cancelled').body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(expiredText, /已过期，未执行/);
  assert.match(cancelledText, /已取消/);
  assert.equal(byMessage.get('om_card_expired').body.elements.some((element) => element.tag === 'button'), false);
  assert.equal(byMessage.get('om_card_cancelled').body.elements.some((element) => element.tag === 'button'), false);
  assert.equal(await broker.recoverStale('colleague-1'), 0);
});

test('approval times out after two minutes and aborts as cancelled', async (t) => {
  const { broker, gateway, timers } = createBroker();
  t.after(() => broker.dispose());
  const timed = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  await timers.timers[0].fn();
  assert.equal(await timed, 'rejected');
  assert.equal(broker.pendingCount(), 0);
  assert.match(gateway.cardUpdates[0].card.body.elements.map((element) => element.content ?? '').join('\n'), /已过期，未执行/);

  const controller = new AbortController();
  const aborted = broker.request(requestArgs({ signal: controller.signal }));
  await waitFor(() => gateway.cardReplies.length === 2);
  controller.abort();
  assert.equal(await aborted, 'cancelled');
  assert.equal(broker.pendingCount(), 0);
  assert.match(gateway.cardUpdates[1].card.body.elements.map((element) => element.content ?? '').join('\n'), /已取消/);
  assert.equal(timers.timers[1].cleared, true);
});

test('cancelColleague and dispose cancel pending approvals and update their cards', async (t) => {
  const { broker, gateway } = createBroker();
  const first = broker.request(requestArgs());
  const second = broker.request(requestArgs({ chatId: 'oc_g2', replyToMessageId: 'om_2' }));
  await waitFor(() => gateway.cardReplies.length === 2);
  assert.equal(broker.pendingCount('colleague-1'), 2);
  await broker.cancelColleague('colleague-1');
  assert.equal(await first, 'cancelled');
  assert.equal(await second, 'cancelled');
  assert.equal(broker.pendingCount(), 0);
  assert.equal(gateway.cardUpdates.length, 2);
  assert.match(gateway.cardUpdates[0].card.body.elements.map((element) => element.content ?? '').join('\n'), /已取消/);

  const third = broker.request(requestArgs({ chatId: 'oc_g3', replyToMessageId: 'om_3' }));
  await waitFor(() => gateway.cardReplies.length === 3);
  await broker.dispose();
  assert.equal(await third, 'cancelled');
  assert.equal(await broker.request(requestArgs()), 'unavailable');
});

test('a card update failure still resolves the approval outcome', async (t) => {
  const { broker, gateway, logs } = createBroker();
  t.after(() => broker.dispose());
  gateway.failUpdate = new Error('update failed');
  const promise = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  const { code } = approvalInfo(gateway.cardReplies[0].card);
  assert.equal(await broker.handleTextCommand(colleague, { contentText: `批准 ${code}`, chatId: 'oc_g1', senderId: 'ou_approver' }), true);
  assert.equal(await promise, 'allowed-once');
  assert.match(logs.warn.join('\n'), /更新审批卡片失败/);
});

test('adminsOnly approvals exclude triggerers and only whitelisted admins can approve', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const promise = broker.request(requestArgs({
    triggerers: [{ id: 'ou_trigger', name: '普通成员' }],
    adminsOnly: true,
    toolName: 'colleague_send_attachment',
    argsSummary: '发送文件「report.md」',
    reason: '自动审核判定可能敏感',
  }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const card = gateway.cardReplies[0].card;
  const text = card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(text, /仅管理员可审批/);
  assert.match(text, /仅管理员可操作/);
  assert.doesNotMatch(text, /触发消息的发送者/);
  assert.doesNotMatch(text, /ou_trigger/);
  const { code, approvalId } = approvalInfo(card);

  assert.equal(await broker.handleTextCommand(colleague, {
    contentText: `批准 ${code}`,
    chatId: 'oc_g1',
    senderId: 'ou_trigger',
  }), true);
  assert.match(gateway.textReplies.at(-1).text, /无权限/);
  const denied = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_trigger', approvalId, decision: 'allow' }));
  assert.equal(denied.toast.type, 'error');
  let settled = false;
  promise.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  const approved = await broker.decideFromCard('colleague-1', cardEvent({ operator: 'ou_approver', approvalId, decision: 'allow' }));
  assert.equal(approved.toast.type, 'success');
  assert.equal(await promise, 'allowed-once');
});

test('adminsOnly request is rejected without a whitelist admin and shows the strict card type on updates', async (t) => {
  const { broker, gateway } = createBroker();
  t.after(() => broker.dispose());
  const noAdmin = await broker.request(requestArgs({
    colleague: { ...colleague, approvals: { whitelist: [] } },
    triggerers: [{ id: 'ou_trigger' }],
    adminsOnly: true,
  }));
  assert.equal(noAdmin, 'rejected');
  assert.equal(gateway.cardReplies.length, 0);

  const promise = broker.request(requestArgs({ triggerers: [{ id: 'ou_trigger' }], adminsOnly: true }));
  await waitFor(() => gateway.cardReplies.length === 1);
  const { code } = approvalInfo(gateway.cardReplies[0].card);
  await broker.handleTextCommand(colleague, { contentText: `拒绝 ${code}`, chatId: 'oc_g1', senderId: 'ou_approver' });
  assert.equal(await promise, 'rejected');
  const updated = gateway.cardUpdates[0].card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(updated, /仅管理员可审批/);
  assert.doesNotMatch(updated, /批准 \w+ 或/);
});

test('failed approval card update keeps the settled record and recovery retries the final status', async (t) => {
  const store = createApprovalStore();
  const gateway = createGateway();
  const { broker } = createBroker({ gateway, storeFor: () => store });
  t.after(() => broker.dispose());
  const promise = broker.request(requestArgs());
  await waitFor(() => gateway.cardReplies.length === 1);
  assert.equal(store.rows.size, 1);
  const { code } = approvalInfo(gateway.cardReplies[0].card);
  gateway.failUpdate = new Error('network down');
  const handled = await broker.handleTextCommand(colleague, {
    chatId: 'oc_g1', senderId: 'ou_approver', contentText: `批准 ${code}`,
  });
  assert.equal(handled, true);
  assert.equal(await promise, 'allowed-once');
  assert.equal(store.rows.size, 1, '卡片更新失败保留终态记录');
  const saved = [...store.rows.values()][0];
  assert.equal(saved.settled, true);
  assert.equal(saved.status, 'approved');
  assert.equal(saved.decidedBy, 'ou_approver');
  assert.equal(saved.messageId, 'om_appr_1');
  gateway.failUpdate = null;
  assert.equal(await broker.recoverStale('colleague-1'), 1);
  assert.equal(store.rows.size, 0);
  assert.equal(gateway.cardUpdates.length, 1);
  assert.equal(gateway.cardUpdates[0].messageId, 'om_appr_1');
  const text = gateway.cardUpdates[0].card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(text, /批准/);
  assert.equal(gateway.cardUpdates[0].card.body.elements.some((element) => element.tag === 'button'), false);
});

test('attachment review overrides persist until settled and stale review cards are closed on recovery', async (t) => {
  const store = createApprovalStore();
  const gateway = createGateway();
  const { broker } = createBroker({ gateway, storeFor: () => store });
  t.after(() => broker.dispose());
  const override = broker.beginReviewOverride({ colleague, chatId: 'oc_g1', fileName: 'report.md' });
  assert.ok(override);
  assert.equal(store.reviews.size, 1);
  override.attachMessage('om_review_1');
  assert.equal([...store.reviews.values()][0].messageId, 'om_review_1');
  const reviewEvent = ({ operator = 'ou_approver', reviewId, chatId = 'oc_g1' } = {}) => ({
    schema: '2.0',
    event: {
      operator: { open_id: operator },
      action: { value: { action: 'approve_attachment_review', reviewId } },
      context: { open_chat_id: chatId, open_message_id: 'om_review_1' },
    },
  });
  const decided = await broker.decideFromCard('colleague-1', reviewEvent({ reviewId: override.id }));
  assert.equal(decided.toast.type, 'success');
  assert.equal(await override.decision, 'allowed');
  assert.equal(store.reviews.size, 0, '结算后清理持久记录');

  const stale = broker.beginReviewOverride({ colleague, chatId: 'oc_g1', fileName: 'chart.png' });
  stale.attachMessage('om_review_2');
  assert.equal(store.reviews.size, 1);
  const restarted = createBroker({ gateway, storeFor: () => store });
  const recovered = await restarted.broker.recoverStale('colleague-1');
  assert.equal(recovered, 1);
  assert.equal(store.reviews.size, 0);
  const update = gateway.cardUpdates.at(-1);
  assert.equal(update.messageId, 'om_review_2');
  const text = update.card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(text, /附件未发送/);
  assert.match(text, /chart\.png/);
  await restarted.broker.dispose();
});
