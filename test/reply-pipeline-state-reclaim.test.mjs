import test from 'node:test';
import {
  assert,
  baseColleague,
  createCardGateway,
  createGate,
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
    contentText: '执行进度播报',
    mentionedAccount: false,
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  });
}

function fetchedTextItem({ messageId, content, updateTime, seq }) {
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
      chat_id: 'feishu:oc_g1',
      msg_type: 'text',
      body: { content: JSON.stringify({ text: content }) },
      sender: { id: 'cli_other_bot', sender_type: 'app', sender_name: '小蓝' },
      create_time: 1_700_000_000_000,
      update_time: updateTime,
      mentions: [],
    },
  };
}

test('message state is retained while rechecks remain and recycled after the horizon, releasing gateway seq state', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_bot_reclaim' });
  recordRows(store, [first]);
  let fetches = 0;
  const releases = [];
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId) => {
    fetches += 1;
    return fetchedTextItem({ messageId, content: first.contentText, updateTime: first.updateTime, seq: fetches });
  };
  gateway.releaseMessageState = (colleagueId, messageId) => {
    releases.push({ colleagueId, messageId });
    return true;
  };
  const gate = createGate({ reply: false, confidence: 0.95, reason: '过程播报', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);
  // 初始重查 + 8s 机器人分段 flush → Gate 沉默。
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  let stats = ctx.pipeline.getStateStats();
  assert.equal(stats.botRechecks, 1);
  assert.equal(stats.submittedVersions >= 1, true, '未完成重查期间保留版本状态');
  assert.equal(releases.length, 0);

  ctx.state.now = first.createdAt + 45_000;
  await ctx.scheduler.runPending();
  await settle();
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.botRechecks, 1);
  assert.equal(stats.submittedVersions >= 1, true);

  ctx.state.now = first.createdAt + 121_000;
  await ctx.scheduler.runPending();
  await waitFor(() => ctx.pipeline.getStateStats().botRechecks === 0);
  await waitFor(() => ctx.pipeline.getStateStats().submittedVersions === 0);
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.deferredVersions, 0);
  assert.equal(stats.changeGen, 0);
  assert.equal(releases.some((entry) => entry.messageId === 'feishu:om_bot_reclaim'), true);
  // 网关状态与 SQLite 已应用序号一并回收：下一次回源 seq 从 1 重新开始时，合法更新仍被接受。
  const updated = store.updateInboundMessage('feishu:om_bot_reclaim', {
    outcome: 'readable',
    contentText: '新的过程播报',
    updateTime: first.updateTime + 5000,
    seq: 1,
  });
  assert.equal(updated.updated, true);
});

test('human epoch is kept while a pending/queue reference exists and reclaimed after the conversation is idle', async (t) => {
  const store = new FakeStore();
  const gate = createGate({ reply: false, confidence: 0.95, reason: '无需回复', closeBotThread: false, waitForMore: false });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const ctx = setup(t, { gate, colleague, store, now: 1_700_000_000_000 });
  const first = message({ messageId: 'feishu:om_epoch_human', contentText: '普通讨论', threadId: null });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  let stats = ctx.pipeline.getStateStats();
  assert.equal(stats.humanEpoch, 1);
  assert.equal(stats.botWaitEpochs, 1);
  // pending 引用存在：清扫不得回收代次（否则旧快照可与重置后的代次误匹配）。
  const sweptBusy = ctx.pipeline.sweepIdleState(ctx.state.now);
  assert.equal(sweptBusy.conversations, 0);
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.humanEpoch, 1);
  assert.equal(stats.botWaitEpochs, 1);

  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.runs, 0);
  assert.equal(stats.humanEpoch, 1, '运行结束但尚未清扫时保留代次');
  ctx.pipeline.sweepIdleState(ctx.state.now);
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.humanEpoch, 0);
  assert.equal(stats.botWaitEpochs, 0);
  assert.equal(stats.submittedVersions, 0);
  assert.equal(stats.changeGen, 0);
});

test('waitForMore entries expire by TTL sweep and only reclaim their own conversation epochs', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_wait_fragment', contentText: '第一段还没说完' });
  recordRows(store, [first]);
  let fetches = 0;
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId) => {
    fetches += 1;
    return fetchedTextItem({ messageId, content: first.contentText, updateTime: first.updateTime, seq: fetches });
  };
  const gate = createGate({ reply: false, confidence: 0.9, reason: '片段未完成', closeBotThread: false, waitForMore: true });
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  let stats = ctx.pipeline.getStateStats();
  assert.equal(stats.botWaitForMore, 1);
  assert.equal(stats.botWaitEpochs >= 1, true);

  // TTL 内清扫：等待条目与代次保留。
  assert.equal(ctx.pipeline.sweepIdleState(ctx.state.now).waitEntries, 0);
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.botWaitForMore, 1);
  assert.equal(stats.botWaitEpochs >= 1, true);

  // 超过 120s TTL：等待条目被清除，该会话无其他引用后代次回收。
  const swept = ctx.pipeline.sweepIdleState(ctx.state.now + 130_000);
  assert.equal(swept.waitEntries, 1);
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.botWaitForMore, 0);
  assert.equal(stats.botWaitEpochs, 0);
  assert.equal(stats.humanEpoch, 0);
  await settle();
});

test('processing many conversations leaves no per-message or per-conversation state behind after sweep', async (t) => {
  const store = new FakeStore();
  const total = 30;
  const allow = Array.from({ length: total }, (_, index) => `feishu:oc_perf_${index}`);
  const colleague = {
    ...baseColleague,
    groups: { ...baseColleague.groups, allow },
    replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 },
  };
  const gate = createGate({ reply: false, confidence: 0.95, reason: '无需回复', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { gate, colleague, store, now: 1_700_000_000_000 });
  for (let index = 0; index < total; index += 1) {
    ctx.pipeline.accept(ctx.state.colleague, message({
      messageId: `feishu:om_perf_${index}`,
      chatId: `feishu:oc_perf_${index}`,
      contentText: `会话 ${index} 的消息`,
      threadId: null,
    }), store);
    await ctx.scheduler.runPending();
    await waitFor(() => gate.calls.length === index + 1);
    await settle();
  }
  let stats = ctx.pipeline.getStateStats();
  assert.equal(stats.runs, 0);
  assert.equal(stats.queues, 0);
  assert.equal(stats.pending, 0);
  assert.equal(stats.submittedVersions, 0, '运行结束即回收消息级版本状态');
  assert.equal(stats.changeGen, 0);
  assert.equal(stats.humanEpoch, total, '会话级代次等待清扫回收');
  ctx.pipeline.sweepIdleState(ctx.state.now);
  stats = ctx.pipeline.getStateStats();
  assert.equal(stats.humanEpoch, 0);
  assert.equal(stats.botWaitEpochs, 0);
  assert.equal(stats.botWaitForMore, 0);
  assert.equal(stats.botRounds, 0, '零值聊天轮次计数一并回收');
  assert.equal(stats.submittedVersions, 0);
});
