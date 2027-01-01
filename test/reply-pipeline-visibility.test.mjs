import test from 'node:test';
import {
  assert,
  baseColleague,
  createActions,
  createCardGateway,
  createGate,
  createRealStore,
  message,
  recordRows,
  setup,
  settle,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';

function colleagueFast() {
  return { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
}

function humanQuestion(overrides = {}) {
  return message({
    messageId: 'feishu:om_mem_question',
    contentText: '季度复盘会议安排在什么时候？',
    mentionedAccount: true,
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  });
}

function actionText(call) {
  return [
    call.prompt,
    ...(Array.isArray(call.injectedContext) ? call.injectedContext : []).map((item) => item.text ?? ''),
    call.runtimeContext?.chat ?? '',
  ].join('\n');
}

test('auto-injected memories referencing revoked sources or hidden outbox carriers are filtered before the injection quota', async (t) => {
  const store = await createRealStore(t);
  const first = humanQuestion();
  recordRows(store, [first]);
  // 隐藏出站载体：结构化的非最终展示卡（无 answered/final-carrier 归属）。
  const hiddenKey = 'reply:colleague-1:feishu:oc_g1:feishu:om_hidden_origin:v3f9a1c2b4d5e:card';
  const hiddenIntent = store.createOutboxIntent({ dedupeKey: hiddenKey, chatId: 'feishu:oc_g1', text: '思考中卡片正文' });
  assert.equal(hiddenIntent.created, true);
  store.updateOutboxStatus(hiddenIntent.entry.id, 'sending');
  store.updateOutboxStatus(hiddenIntent.entry.id, 'sent', { providerMessageId: 'feishu:om_hidden_card_provider' });
  // 被撤回的来源消息 ID。
  store.recordRecallTombstone('feishu:om_recalled_source');
  // 6 条隐藏来源记忆 + 1 条合法来源记忆；若先截断 8 再过滤，合法记忆会被挤掉。
  for (let index = 0; index < 3; index += 1) {
    store.createMemory({
      chatId: 'feishu:oc_g1',
      scope: 'colleague',
      kind: 'fact',
      content: `季度复盘会议安排：已撤回方案 ${index}`,
      sourceMessageIds: ['feishu:om_recalled_source'],
      createdBy: 'agent',
    });
  }
  for (let index = 0; index < 3; index += 1) {
    store.createMemory({
      chatId: 'feishu:oc_g1',
      scope: 'colleague',
      kind: 'fact',
      content: `季度复盘会议安排：隐藏卡片方案 ${index}`,
      sourceMessageIds: ['feishu:om_hidden_card_provider'],
      createdBy: 'agent',
    });
  }
  const visible = store.createMemory({
    chatId: 'feishu:oc_g1',
    scope: 'colleague',
    kind: 'fact',
    content: '季度复盘会议安排：周四上午十点，合法有效来源',
    sourceMessageIds: ['feishu:om_live_source'],
    createdBy: 'agent',
  });
  assert.ok(visible?.id);

  const actions = createActions({ text: '会议安排在周四上午十点。' });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确提问', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway: createCardGateway(), gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const text = actionText(actions.calls[0]);
  assert.match(text, /长期记忆/);
  assert.match(text, /周四上午十点，合法有效来源/);
  assert.equal(text.includes('已撤回方案'), false);
  assert.equal(text.includes('隐藏卡片方案'), false);
  await settle();
});

test('hidden outbox card rows do not enter Gate recent context while a normal history message stays', async (t) => {
  const store = await createRealStore(t);
  const hiddenId = 'feishu:om_hidden_context_card';
  const hiddenKey = 'reply:colleague-1:feishu:oc_g1:feishu:om_context_origin:v7c1d2e3f4a5b:card';
  const intent = store.createOutboxIntent({ dedupeKey: hiddenKey, chatId: 'feishu:oc_g1', text: '隐藏进度卡正文' });
  store.updateOutboxStatus(intent.entry.id, 'sending');
  store.updateOutboxStatus(intent.entry.id, 'sent', { providerMessageId: hiddenId });
  const history = message({
    messageId: 'feishu:om_visible_history',
    contentText: '之前的普通讨论内容',
    mentionedAccount: false,
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
  });
  recordRows(store, [
    history,
    message({
      messageId: hiddenId,
      senderId: 'self',
      senderType: 'self',
      contentText: '隐藏进度卡正文',
      threadId: null,
      createdAt: 1_700_000_001_000,
      updateTime: 1_700_000_001_000,
    }),
  ]);
  const first = humanQuestion({ messageId: 'feishu:om_context_question', createdAt: 1_700_000_002_000, updateTime: 1_700_000_002_000 });
  recordRows(store, [first]);
  const actions = createActions({ text: '好的。' });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确提问', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway: createCardGateway(), gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length >= 1);
  await waitFor(() => actions.calls.length === 1);
  const gateContextIds = gate.calls[0].contextMessages.map((item) => item.messageId);
  assert.equal(gateContextIds.includes('feishu:om_visible_history'), true);
  assert.equal(gateContextIds.includes(hiddenId), false);
  const text = actionText(actions.calls[0]);
  assert.equal(text.includes('隐藏进度卡正文'), false);
  await settle();
});
