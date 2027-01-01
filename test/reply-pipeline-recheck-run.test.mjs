import test from 'node:test';
import {
  assert,
  baseColleague,
  baseKeyFor,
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

function botMessage(overrides = {}) {
  return message({
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '请按新版从 0/3 重新独立复审',
    mentionedAccount: false,
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  });
}

function fetchedTextItem({ messageId, content, rawContent = null, updateTime, seq }) {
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
      body: { content: rawContent ?? JSON.stringify({ text: content }) },
      sender: { id: 'cli_other_bot', sender_type: 'app', sender_name: '小蓝' },
      create_time: 1_700_000_000_000,
      update_time: updateTime,
      mentions: [],
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('background recheck without effective change does not cancel an active reply or re-run Gate', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_bot_recheck_same' });
  recordRows(store, [first]);
  let fetches = 0;
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId) => {
    fetches += 1;
    return fetchedTextItem({ messageId, content: first.contentText, updateTime: first.updateTime, seq: fetches });
  };
  const started = deferred();
  const finishAction = deferred();
  const actions = createActions(async () => {
    started.resolve();
    await finishAction.promise;
    return { text: '新版复审已开始，结论稍后给出。' };
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '机器人明确请求复审', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);
  // 先跑初始重查与 8s 机器人分段 flush，进入 Action。
  await ctx.scheduler.runPending();
  await started.promise;
  const base = baseKeyFor(first);
  const gateCallsAtStart = gate.calls.length;
  assert.equal(gateCallsAtStart, 1);
  assert.equal(store.getAnswerState(base).status, 'sending');
  const fetchesAtStart = fetches;

  // 时间推进到下一次定时重查（15/45/120s 计划内的 45s 一档），重查返回完全相同的消息。
  ctx.state.now = 1_700_000_045_000;
  await ctx.scheduler.runPending();
  await settle();
  assert.equal(fetches > fetchesAtStart, true, '重查应实际调用 getMessage');
  assert.equal(store.getAnswerState(base).status, 'sending', '无有效变化的重查不得取消在途回答');
  assert.equal(gate.calls.length, gateCallsAtStart, '无有效变化的重查不得触发重判');
  assert.equal(gateway.updates.some((entry) => JSON.stringify(entry.card).includes('已取消这次回复')), false);

  finishAction.resolve();
  await waitFor(() => store.getAnswerState(base).status === 'sent');
  await settle();
  assert.equal(gate.calls.length, 1);
  assert.equal(store.getAnswerState(base).failureReason ?? null, null);
  assert.equal(store.getAnswerState(base).exposure, 'confirmed');
});

test('style-only card recheck (rawContent changed, canonical version same) does not invalidate the active run', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_bot_recheck_style' });
  recordRows(store, [first]);
  let fetches = 0;
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId) => {
    fetches += 1;
    // 同一 update_time、同一可见文本，仅原始 JSON 多出样式字段：canonical/sourceVersion 不变。
    return fetchedTextItem({
      messageId,
      content: first.contentText,
      rawContent: JSON.stringify({ text: first.contentText, style: { color: 'blue', revision: fetches } }),
      updateTime: first.updateTime,
      seq: fetches,
    });
  };
  const started = deferred();
  const finishAction = deferred();
  const actions = createActions(async () => {
    started.resolve();
    await finishAction.promise;
    return { text: '样式更新不影响本次回答。' };
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '机器人明确请求复审', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await started.promise;
  const base = baseKeyFor(first);
  assert.equal(store.getAnswerState(base).status, 'sending');
  const fetchesAtStart = fetches;
  ctx.state.now = 1_700_000_045_000;
  await ctx.scheduler.runPending();
  await settle();
  assert.equal(fetches > fetchesAtStart, true);
  assert.equal(store.getAnswerState(base).status, 'sending', '样式变化不应失效在途 run');
  assert.equal(gate.calls.length, 1);
  // 原始内容确实已写回最新样式（updated=true 但未失效运行态）。
  assert.equal(store.getMessage('feishu:om_bot_recheck_style').rawContent.includes('style'), true);

  finishAction.resolve();
  await waitFor(() => store.getAnswerState(base).status === 'sent');
  await settle();
  assert.equal(gate.calls.length, 1);
});

test('effective bot message edit during Action still invalidates and re-judges once (control)', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_bot_recheck_edit' });
  recordRows(store, [first]);
  let fetches = 0;
  let edited = false;
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId) => {
    fetches += 1;
    if (!edited) return fetchedTextItem({ messageId, content: first.contentText, updateTime: first.updateTime, seq: fetches });
    return fetchedTextItem({
      messageId,
      content: `${first.contentText}（补充了新的复审范围）`,
      updateTime: first.updateTime + 60_000,
      seq: fetches,
    });
  };
  const firstStarted = deferred();
  const actions = createActions(async (request) => {
    firstStarted.resolve();
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (request.signal?.aborted) onAbort();
      else request.signal?.addEventListener?.('abort', onAbort, { once: true });
      // 仅当被有效编辑中止时才退出；否则等测试结束由调用方中止。
      request.signal?.addEventListener?.('abort', () => resolve({ text: '不应送达' }), { once: true });
      setTimeout(() => resolve({ text: '未被中止' }), 50);
    });
  });
  const gate = createGate((request) => ({
    reply: true,
    confidence: 0.9,
    reason: '机器人明确请求复审',
    closeBotThread: false,
    waitForMore: false,
    replyToMessageId: request.batch[0]?.messageId ?? null,
  }));
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await firstStarted.promise;
  edited = true;
  ctx.state.now = 1_700_000_045_000;
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length >= 2);
  await waitFor(() => gate.calls.some((call) => call.batch.some((item) => item.contentText.includes('补充了新的复审范围'))));
  const latest = gate.calls.find((call) => call.batch.some((item) => item.contentText.includes('补充了新的复审范围')));
  assert.ok(latest, '有效编辑后应以新内容重判');
});

test('external DB edit to v2 is delivered once even when the recheck write reports unchanged (submittedVersion compare)', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_bot_external_v2', contentText: '旧内容' });
  recordRows(store, [first]);
  let fetches = 0;
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId) => {
    fetches += 1;
    return fetchedTextItem({ messageId, content: '旧内容', updateTime: first.updateTime, seq: fetches });
  };
  const gate = createGate({ reply: false, confidence: 0.92, reason: '过程播报', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gate.calls[0].batch[0].contentText, '旧内容');

  // 外部工具直接把 DB 改为 v2，不通知管线；随后重查返回同一 v2，updateInboundMessage 返回 updated=false（unchanged）。
  const newer = '外部工具写入的新内容';
  const written = store.updateInboundMessage('feishu:om_bot_external_v2', {
    outcome: 'readable',
    contentText: newer,
    updateTime: first.updateTime + 3000,
    seq: fetches + 1,
  });
  assert.equal(written.updated, true);
  const v2Fetches = fetches + 2;
  gateway.getMessage = async (colleagueId, messageId) => fetchedTextItem({
    messageId,
    content: newer,
    updateTime: first.updateTime + 3000,
    seq: v2Fetches,
  });
  ctx.state.now = first.createdAt + 45_000;
  await ctx.scheduler.runPending();
  await waitFor(() => ctx.scheduler.pending.length > 0);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.some((call) => call.batch.some((item) => item.contentText === newer)));
  const delivered = gate.calls.filter((call) => call.batch.some((item) => item.contentText === newer));
  assert.equal(delivered.length, 1);
});

test('external v2 judged after a failed refresh advances submittedVersion so the next same-version recheck does not cancel or re-gate', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_bot_v2_refresh_fail', contentText: '旧内容' });
  recordRows(store, [first]);
  let failFetches = 0;
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId, options) => {
    failFetches += 1;
    return { status: 'unavailable', found: false, deleted: false, subtype: null, reason: 'timeout', seq: failFetches, messageId, colleagueId };
  };
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确请求', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '已按新版本处理。' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);

  // 外部工具在 pending 期间把 DB 改为 v2（不通知管线）；随后前台刷新失败（unavailable/timeout），
  // processBatch 用 DB 最终记录 v2 调 Gate 并回复，此时 submittedVersion 必须前移到 v2。
  const newer = '外部新版本内容';
  const written = store.updateInboundMessage('feishu:om_bot_v2_refresh_fail', {
    outcome: 'readable',
    contentText: newer,
    updateTime: first.updateTime + 3000,
    seq: 999,
  });
  assert.equal(written.updated, true);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await waitFor(() => store.getAnswerState(baseKeyFor({ ...first, contentText: newer })).status === 'sent');
  await settle();
  assert.equal(gate.calls[0].batch.some((entry) => entry.contentText === newer), true);
  assert.equal(ctx.pipeline.getStateStats().pending, 0);

  // 15/45s 重查返回与 DB 相同的 v2（updateInboundMessage 返回 updated=false/unchanged）：
  // 不应再次失效、重新入队或二次调用 Gate。
  const fetchBase = failFetches + 2000;
  gateway.getMessage = async (colleagueId, messageId) => fetchedTextItem({
    messageId,
    content: newer,
    updateTime: first.updateTime + 3000,
    seq: fetchBase + 1,
  });
  ctx.state.now = first.createdAt + 45_000;
  await ctx.scheduler.runPending();
  await settle();
  await settle();
  assert.equal(gate.calls.length, 1, '同版本重查不得再次调用 Gate');
  assert.equal(ctx.pipeline.getStateStats().pending, 0, '同版本重查不得重新入队');
  assert.equal(ctx.pipeline.getStateStats().changeGen, 0, '无有效变化的重查不得递增变更代次');
});
