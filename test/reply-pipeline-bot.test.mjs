import test from 'node:test';
import {
  assert,
  baseColleague,
  createActions,
  createGateway,
  createGate,
  createLogger,
  createRealStore,
  FakeStore,
  message,
  recordRows,
  setup,
  settle,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';

function colleagueFast(overrides = {}) {
  return { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 }, ...overrides };
}

function botMessage(overrides = {}) {
  return message({
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '发布完成',
    mentionedAccount: false,
    ...overrides,
  });
}

function fetchedTextItem({ messageId, chatId = 'feishu:oc_g1', content, updateTime, createTime = 1_700_000_000_000, seq = 1 }) {
  return {
    status: 'found',
    found: true,
    deleted: false,
    subtype: 'readable',
    seq,
    messageId,
    colleagueId: 'colleague-1',
    item: {
      message_id: messageId,
      chat_id: chatId,
      msg_type: 'text',
      body: { content: JSON.stringify({ text: content }) },
      sender: { id: 'cli_other_bot', sender_type: 'app', sender_name: '小蓝' },
      create_time: createTime,
      update_time: updateTime,
      mentions: [],
    },
  };
}

test('admitBotMessage applies readability, chat, self, echo and disabled filters', (t) => {
  const gateway = createGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  const { pipeline, scheduler, state } = setup(t, { gateway, colleague: colleagueFast() });
  assert.equal(pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_empty', contentText: '@_user_1   ' }), null), false);
  assert.equal(pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_placeholder', contentText: '[图片]' }), null), false);
  assert.equal(pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_p2p', chatType: 'p2p', chatId: 'feishu:oc_dm' }), null), false);
  assert.equal(pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_self', senderId: 'cli_self' }), null), false);
  assert.equal(pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_disallowed', chatId: 'feishu:oc_other' }), null), false);
  assert.equal(pipeline.admitBotMessage({ ...state.colleague, diagnosticEcho: true }, botMessage({ messageId: 'feishu:om_echo' }), null), false);
  assert.equal(pipeline.admitBotMessage({ ...state.colleague, enabled: false }, botMessage({ messageId: 'feishu:om_disabled' }), null), false);
  assert.equal(scheduler.pending.length, 0);
  assert.equal(pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_ok', contentText: '发布完成' }), null), true);
  assert.equal(scheduler.pending.length, 1);
  assert.equal(scheduler.pending[0].delay, 8000);
});

test('bot-only pending uses an 8s settle window with a 20s hard cap, edits refresh lastBotAt without resetting firstBotAt', (t) => {
  const { pipeline, scheduler, state } = setup(t, { colleague: colleagueFast() });
  state.now = 1_000;
  pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_b1', contentText: '第一段' }), null);
  assert.equal(scheduler.pending[0].delay, 8000);
  state.now = 5_000;
  pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_b2', contentText: '第二段' }), null);
  assert.equal(scheduler.pending[0].delay, 8000);
  state.now = 15_000;
  pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_b3', contentText: '第三段' }), null);
  assert.equal(scheduler.pending[0].delay, 6_000);
  state.now = 16_000;
  assert.equal(pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_b1', contentText: '第一段（已编辑）' }), null), true);
  assert.equal(scheduler.pending[0].delay, 5_000);
  assert.equal(scheduler.pending.length, 1);
});

test('human pending windows are not extended by later bot fragments', (t) => {
  const { pipeline, scheduler, state } = setup(t, { colleague: { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 0 } } });
  state.now = 10_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_h1', contentText: '@_user_1 帮我看下', mentionedAccount: true }), null);
  assert.equal(scheduler.pending[0].delay, 250);
  state.now = 10_001;
  pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_b1' }), null);
  assert.equal(scheduler.pending[0].delay, 249);
});

test('human non-@ pending windows are controlled by the latest human message, not bot fragments', (t) => {
  const { pipeline, scheduler, state } = setup(t, { colleague: { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 0 } } });
  state.now = 20_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_h2', contentText: '补充一句' }), null);
  assert.equal(scheduler.pending[0].delay, 5000);
  state.now = 20_001;
  pipeline.admitBotMessage(state.colleague, botMessage({ messageId: 'feishu:om_b2' }), null);
  assert.equal(scheduler.pending[0].delay, 4999);
});

test('single bot batches count Gate rounds, stop at six, and human input resets the round count', async (t) => {
  let replyOn = false;
  const gate = createGate(() => ({ reply: replyOn, confidence: 0.9, reason: '判断', closeBotThread: false, waitForMore: false }));
  const colleague = colleagueFast();
  const ctx = setup(t, { gate, colleague });
  for (let index = 1; index <= 7; index += 1) {
    ctx.pipeline.accept(ctx.state.colleague, botMessage({ messageId: `feishu:om_b${index}`, contentText: `广播 ${index}` }), ctx.store);
    await ctx.scheduler.runPending();
    await settle();
  }
  await waitFor(() => ctx.store.gateDecisions.length === 7);
  assert.equal(gate.calls.length, 6);
  assert.equal(ctx.store.gateDecisions[6].reason, '连续机器人轮次达到上限，强制沉默');
  assert.equal(ctx.store.gateDecisions[6].reply, false);
  assert.equal(ctx.store.gateDecisions[6].confidence, 0);
  // 真人消息清零轮次后，机器人消息重新可判断。
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_human', contentText: '真人消息' }), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  await waitFor(() => gate.calls.length === 7);
  ctx.pipeline.accept(ctx.state.colleague, botMessage({ messageId: 'feishu:om_after_human', contentText: '机器人新消息' }), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  await waitFor(() => gate.calls.length === 8);
});

test('real SQLite recheck updates an edited bot message and delivers the new version exactly once', async (t) => {
  const store = await createRealStore(t);
  const initial = botMessage({ messageId: 'feishu:om_bot_edit', contentText: '旧内容', createdAt: 1_700_000_000_000, updateTime: 1_700_000_000_000 });
  recordRows(store, [initial]);
  let fetchResult = fetchedTextItem({ messageId: 'feishu:om_bot_edit', content: '旧内容', updateTime: 1_700_000_000_000, seq: 1 });
  const gateway = createGateway();
  gateway.getMessage = async () => fetchResult;
  const gate = createGate((request) => ({
    reply: request.batch.some((item) => item.contentText.includes('新内容')),
    confidence: 0.9,
    reason: '判断',
    closeBotThread: false,
    waitForMore: false,
  }));
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  assert.equal(ctx.pipeline.admitBotMessage(ctx.state.colleague, initial, store), true);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gate.calls[0].batch[0].contentText, '旧内容');
  assert.equal(store.getMessage('feishu:om_bot_edit').contentText, '旧内容');

  fetchResult = fetchedTextItem({ messageId: 'feishu:om_bot_edit', content: '新内容', updateTime: 1_700_000_002_000, seq: 2 });
  ctx.state.now = 1_700_000_020_000;
  await ctx.scheduler.runPending();
  await waitFor(() => store.getMessage('feishu:om_bot_edit').contentText === '新内容');
  await waitFor(() => ctx.scheduler.pending.length > 0);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  await settle();
  assert.equal(gate.calls[1].batch[0].contentText, '新内容');
  assert.equal(store.getMessage('feishu:om_bot_edit').contentText, '新内容');
  // 没有更多重查交付：再跑一轮不会产生第三次判断。
  await ctx.scheduler.runPending();
  await settle();
  assert.equal(gate.calls.length, 2);
});

test('real SQLite recheck delivers once even when updateInboundMessage reports updated=false for a row already at v2', async (t) => {
  const store = await createRealStore(t);
  const initial = botMessage({ messageId: 'feishu:om_bot_ext', contentText: '旧内容', createdAt: 1_700_000_000_000, updateTime: 1_700_000_000_000 });
  recordRows(store, [initial]);
  const gateway = createGateway();
  gateway.getMessage = async () => fetchedTextItem({
    messageId: 'feishu:om_bot_ext',
    content: '外部新内容',
    updateTime: 1_700_000_003_000,
    seq: 5,
  });
  const gate = createGate({ reply: false, confidence: 0.9, reason: '判断', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, initial, store);
  // 外部工具先写入 v2（不通知管线），随后重查返回同一版本，updated=false。
  store.updateInboundMessage('feishu:om_bot_ext', {
    outcome: 'readable',
    contentText: '外部新内容',
    updateTime: 1_700_000_003_000,
    seq: 4,
  });
  assert.equal(store.getMessage('feishu:om_bot_ext').contentText, '外部新内容');
  ctx.state.now = 1_700_000_020_000;
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length >= 1);
  await waitFor(() => ctx.scheduler.pending.length > 0);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.some((call) => call.batch.some((item) => item.contentText === '外部新内容')));
  const delivered = gate.calls.filter((call) => call.batch.some((item) => item.contentText === '外部新内容'));
  assert.equal(delivered.length, 1);
});

test('confirmed-empty clears source content and later readable recovery is delivered once', async (t) => {
  const store = await createRealStore(t);
  const initial = botMessage({ messageId: 'feishu:om_bot_empty', contentText: '可读原文', createdAt: 1_700_000_000_000, updateTime: 1_700_000_000_000 });
  recordRows(store, [initial]);
  let fetchResult = fetchedTextItem({ messageId: 'feishu:om_bot_empty', content: '可读原文', updateTime: 1_700_000_000_000, seq: 1 });
  const gateway = createGateway();
  gateway.getMessage = async () => fetchResult;
  const gate = createGate({ reply: false, confidence: 0.9, reason: '判断', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, initial, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(store.getMessage('feishu:om_bot_empty').contentText, '可读原文');

  // 第一次重查：确认空卡片
  fetchResult = {
    status: 'found',
    found: true,
    deleted: false,
    subtype: 'confirmed-empty',
    seq: 2,
    messageId: 'feishu:om_bot_empty',
    colleagueId: 'colleague-1',
    item: {
      message_id: 'feishu:om_bot_empty',
      chat_id: 'feishu:oc_g1',
      msg_type: 'interactive',
      body: { content: JSON.stringify({ title: ' ', elements: [[{ tag: 'text', text: ' ' }]] }) },
      sender: { id: 'cli_other_bot', sender_type: 'app', sender_name: '小蓝' },
      create_time: 1_700_000_000_000,
      update_time: 1_700_000_002_000,
      mentions: [],
    },
  };
  ctx.state.now = 1_700_000_020_000;
  await ctx.scheduler.runPending();
  await waitFor(() => store.getMessage('feishu:om_bot_empty').contentText === null);
  const emptied = store.getMessage('feishu:om_bot_empty');
  assert.equal(emptied.sourceReadable, false);
  assert.equal(emptied.sourceVersion, 'vEmpty');
  assert.equal(store.searchMessages('可读原文', 10).some((item) => item.messageId === 'feishu:om_bot_empty'), false);
  await settle();
  assert.equal(gate.calls.length, 1);

  // 第二次重查：恢复可读
  fetchResult = fetchedTextItem({ messageId: 'feishu:om_bot_empty', content: '恢复可读', updateTime: 1_700_000_004_000, seq: 3 });
  ctx.state.now = 1_700_000_060_000;
  await ctx.scheduler.runPending();
  await waitFor(() => store.getMessage('feishu:om_bot_empty').contentText === '恢复可读');
  await waitFor(() => ctx.scheduler.pending.length > 0);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  assert.equal(gate.calls[1].batch[0].contentText, '恢复可读');
});

test('unexpandable and parse-error results keep local content and source state', async (t) => {
  const store = await createRealStore(t);
  const initial = botMessage({ messageId: 'feishu:om_bot_card', contentText: '卡片原文', createdAt: 1_700_000_000_000, updateTime: 1_700_000_000_000 });
  recordRows(store, [initial]);
  let fetchResult = fetchedTextItem({ messageId: 'feishu:om_bot_card', content: '卡片原文', updateTime: 1_700_000_000_000, seq: 1 });
  const gateway = createGateway();
  gateway.getMessage = async () => fetchResult;
  const gate = createGate({ reply: false, confidence: 0.9, reason: '判断', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, initial, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  fetchResult = { status: 'found', found: true, deleted: false, subtype: 'unexpandable', seq: 2, messageId: 'feishu:om_bot_card', colleagueId: 'colleague-1', item: { message_id: 'feishu:om_bot_card', chat_id: 'feishu:oc_g1', msg_type: 'interactive', body: { content: JSON.stringify({ type: 'card', data: { card_id: 'card_x' } }) } } };
  ctx.state.now = 1_700_000_020_000;
  await ctx.scheduler.runPending();
  await settle();
  const row = store.getMessage('feishu:om_bot_card');
  assert.equal(row.contentText, '卡片原文');
  assert.equal(row.sourceReadable, true);
  fetchResult = { status: 'found', found: true, deleted: false, subtype: 'parse-error', seq: 3, messageId: 'feishu:om_bot_card', colleagueId: 'colleague-1', item: { message_id: 'feishu:om_bot_card', chat_id: 'feishu:oc_g1', msg_type: 'interactive', body: { content: '{bad json' } } };
  ctx.state.now = 1_700_000_060_000;
  await ctx.scheduler.runPending();
  await settle();
  assert.equal(store.getMessage('feishu:om_bot_card').contentText, '卡片原文');
  assert.equal(gate.calls.length, 1);
});

test('recalling a pending bot message removes it and recomputes the window immediately', async (t) => {
  const store = new FakeStore();
  const first = botMessage({ messageId: 'feishu:om_bot_r1', contentText: '第一段', createdAt: 1_700_000_000_000 });
  const second = botMessage({ messageId: 'feishu:om_bot_r2', contentText: '第二段', createdAt: 1_700_000_000_100 });
  const gateway = createGateway();
  gateway.getMessage = async () => ({ status: 'unavailable', found: false, deleted: false, subtype: null, seq: 1, item: null });
  const gate = createGate({ reply: false, confidence: 0.9, reason: '判断', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);
  ctx.state.now = 1_700_000_000_100;
  ctx.pipeline.admitBotMessage(ctx.state.colleague, second, store);
  assert.equal(ctx.scheduler.pending.length, 1);
  store.markMessageDeleted('feishu:om_bot_r2');
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_bot_r2');
  await ctx.scheduler.runPending();
  await settle();
  await waitFor(() => gate.calls.length === 1);
  assert.deepEqual(gate.calls[0].batch.map((item) => item.messageId), ['feishu:om_bot_r1']);
});
