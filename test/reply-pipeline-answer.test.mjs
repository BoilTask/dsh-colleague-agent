import test from 'node:test';
import {
  assert,
  baseColleague,
  baseKeyFor,
  cardText,
  createActions,
  createCardGateway,
  createGateway,
  createGate,
  createLlm,
  createRealStore,
  FakeStore,
  FeishuGatewayError,
  message,
  recordRows,
  setup,
  settle,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';

function colleagueFast() {
  return { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
}

function humanMessage(overrides = {}) {
  return message({
    messageId: 'feishu:om_1',
    contentText: '@_user_1 帮我看下部署',
    mentionedAccount: true,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  });
}

test('explicit main card rejection falls back to direct text, marks the answer sent and keeps self context to the real text', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_1' });
  recordRows(store, [first]);
  const gateway = createCardGateway({
    onUpdateCard: () => { throw new FeishuGatewayError('卡片更新明确被拒绝', { outcome: 'failed' }); },
  });
  gateway.replyText = async (colleagueId, replyTo, text) => {
    gateway.calls.push({ colleagueId, replyTo, text, options: {} });
    return { providerMessageId: 'feishu:om_text_1' };
  };
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '可以，部署正常。' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  const base = baseKeyFor(first);
  await waitFor(() => store.getAnswerState(base).status === 'sent');
  const state = store.getAnswerState(base);
  assert.equal(state.exposure, 'confirmed');
  assert.equal(state.deliveryAttempts, 2);
  assert.deepEqual(state.finalCarrier, { carrierKind: 'text', carrierKey: null, providerMessageId: 'feishu:om_text_1' });
  assert.equal(gateway.calls[0].text, '可以，部署正常。');
  const entries = store.listOutbox(50);
  const cardEntry = entries.find((entry) => entry.dedupeKey === `${base}:card`);
  const textEntry = entries.find((entry) => entry.dedupeKey === `${base}:a1:text:0`);
  assert.equal(cardEntry.status, 'failed');
  assert.equal(textEntry.status, 'sent');
  assert.equal(textEntry.providerMessageId, 'feishu:om_text_1');
  // 自身上下文只包含最终文本载体，不包含失败/未最终化的展示卡。
  const visible = store.listSentOutbox('feishu:oc_g1', 10);
  assert.equal(visible.some((entry) => entry.providerMessageId === 'feishu:om_text_1'), true);
  assert.equal(visible.some((entry) => entry.providerMessageId === 'feishu:om_card_1'), false);
  const second = humanMessage({ messageId: 'feishu:om_2', contentText: '那回滚呢', createdAt: 1_700_000_001_000, updateTime: 1_700_000_001_000 });
  recordRows(store, [second]);
  ctx.pipeline.accept(ctx.state.colleague, second, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  const contextIds = gate.calls[1].contextMessages.map((entry) => entry.messageId);
  assert.equal(contextIds.includes('feishu:om_text_1'), true);
  assert.equal(contextIds.includes('feishu:om_card_1'), false);
  const self = gate.calls[1].contextMessages.find((entry) => entry.messageId === 'feishu:om_text_1');
  assert.equal(self.senderType, 'self');
  assert.equal(self.contentText, '可以，部署正常。');
});

test('repeated explicit rejections exhaust the delivery budget as failed with exposure none', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_budget' });
  recordRows(store, [first]);
  const gateway = createCardGateway({
    onUpdateCard: () => { throw new FeishuGatewayError('卡片拒绝', { outcome: 'failed' }); },
  });
  gateway.replyText = async () => { throw new FeishuGatewayError('文本拒绝', { outcome: 'failed' }); };
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '无法送达的答复' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  const base = baseKeyFor(first);
  await waitFor(() => store.getAnswerState(base).status === 'failed');
  await settle();
  const state = store.getAnswerState(base);
  assert.equal(state.exposure, 'none');
  assert.equal(state.deliveryAttempts, 2);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.cardCalls.length, 1);
});

test('streaming exposure followed by a rejected final card marks the answer unknown without text fallback', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_stream' });
  recordRows(store, [first]);
  let updateCalls = 0;
  const gateway = createCardGateway({
    onUpdateCard: () => {
      updateCalls += 1;
      if (updateCalls === 1) return { messageId: 'feishu:om_card_1' };
      throw new FeishuGatewayError('最终整卡拒绝', { outcome: 'failed' });
    },
  });
  let releaseAction = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions(({ onProgress }) => new Promise((resolve) => {
    markStarted();
    onProgress({ type: 'text-delta', delta: '流式已展示的正文' });
    releaseAction = () => resolve({ text: '流式已展示的正文' });
  }));
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await started;
  ctx.state.now += 1000;
  await ctx.scheduler.runIntervals();
  await waitFor(() => gateway.updates.length === 1);
  releaseAction();
  const base = baseKeyFor(first);
  await waitFor(() => store.getAnswerState(base).status === 'unknown');
  await settle();
  const state = store.getAnswerState(base);
  assert.equal(state.exposure, 'confirmed');
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.updates.length, 2);
});

test('cancel before exposure marks the answer failed(cancelled); cancel after streaming exposure marks it unknown', async (t) => {
  // 未曝光取消
  const storeA = await createRealStore(t);
  const msgA = humanMessage({ messageId: 'feishu:om_cancel_a' });
  recordRows(storeA, [msgA]);
  let markStartedA;
  const startedA = new Promise((resolve) => { markStartedA = resolve; });
  const actionsA = createActions(({ signal }) => new Promise((resolve, reject) => {
    markStartedA();
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  }));
  const ctxA = setup(t, {
    store: storeA,
    gateway: createCardGateway(),
    gate: createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false }),
    actions: actionsA,
    colleague: colleagueFast(),
    now: 1_700_000_000_000,
  });
  ctxA.pipeline.accept(ctxA.state.colleague, msgA, storeA);
  await ctxA.scheduler.runPending();
  await startedA;
  await ctxA.pipeline.stopColleague('colleague-1');
  const stateA = storeA.getAnswerState(baseKeyFor(msgA));
  assert.equal(stateA.status, 'failed');
  assert.equal(stateA.exposure, 'none');
  assert.match(stateA.reason, /^cancelled:/);

  // 流式曝光后取消
  const storeB = await createRealStore(t);
  const msgB = humanMessage({ messageId: 'feishu:om_cancel_b' });
  recordRows(storeB, [msgB]);
  const gatewayB = createCardGateway();
  let markStartedB;
  const startedB = new Promise((resolve) => { markStartedB = resolve; });
  const actionsB = createActions(({ onProgress, signal }) => new Promise((resolve, reject) => {
    markStartedB();
    onProgress({ type: 'text-delta', delta: '已展示的正文' });
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  }));
  const ctxB = setup(t, {
    store: storeB,
    gateway: gatewayB,
    gate: createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false }),
    actions: actionsB,
    colleague: colleagueFast(),
    now: 1_700_000_000_000,
  });
  ctxB.pipeline.accept(ctxB.state.colleague, msgB, storeB);
  await ctxB.scheduler.runPending();
  await startedB;
  ctxB.state.now += 1000;
  await ctxB.scheduler.runIntervals();
  await waitFor(() => gatewayB.updates.length === 1);
  storeB.recordMessageRecall({ messageId: 'feishu:om_cancel_b', source: 'event' });
  await ctxB.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_cancel_b');
  const stateB = storeB.getAnswerState(baseKeyFor(msgB));
  assert.equal(stateB.status, 'unknown');
  assert.equal(stateB.exposure, 'confirmed');
  assert.equal(gatewayB.calls.length, 0);
});

test('in-flight final text result arbitration: platform success after cancel wins as sent; explicit rejection after cancel ends failed(cancelled)', async (t) => {
  // 取消后在途成功 → sent
  const storeA = await createRealStore(t);
  const msgA = humanMessage({ messageId: 'feishu:om_inflight_ok' });
  recordRows(storeA, [msgA]);
  let resolveTextA = null;
  const gatewayA = createGateway();
  gatewayA.replyText = async () => await new Promise((resolve) => { resolveTextA = resolve; });
  const ctxA = setup(t, {
    store: storeA,
    gateway: gatewayA,
    gate: createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false }),
    actions: createActions({ text: '在途成功的答复' }),
    colleague: colleagueFast(),
    now: 1_700_000_000_000,
  });
  ctxA.pipeline.accept(ctxA.state.colleague, msgA, storeA);
  await ctxA.scheduler.runPending();
  await waitFor(() => typeof resolveTextA === 'function');
  storeA.recordMessageRecall({ messageId: 'feishu:om_inflight_ok', source: 'event' });
  await ctxA.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_inflight_ok');
  resolveTextA({ providerMessageId: 'feishu:om_inflight_text' });
  await waitFor(() => storeA.getAnswerState(baseKeyFor(msgA)).status === 'sent');
  const stateA = storeA.getAnswerState(baseKeyFor(msgA));
  assert.equal(stateA.exposure, 'confirmed');
  assert.equal(stateA.finalCarrier.providerMessageId, 'feishu:om_inflight_text');

  // 取消后在途明确拒绝 → failed(cancelled)，不重试
  const storeB = await createRealStore(t);
  const msgB = humanMessage({ messageId: 'feishu:om_inflight_reject' });
  recordRows(storeB, [msgB]);
  let rejectTextB = null;
  let textCallsB = 0;
  const gatewayB = createGateway();
  gatewayB.replyText = async () => {
    textCallsB += 1;
    return await new Promise((resolve, reject) => { rejectTextB = reject; });
  };
  const ctxB = setup(t, {
    store: storeB,
    gateway: gatewayB,
    gate: createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false }),
    actions: createActions({ text: '在途拒绝的答复' }),
    colleague: colleagueFast(),
    now: 1_700_000_000_000,
  });
  ctxB.pipeline.accept(ctxB.state.colleague, msgB, storeB);
  await ctxB.scheduler.runPending();
  await waitFor(() => typeof rejectTextB === 'function');
  storeB.recordMessageRecall({ messageId: 'feishu:om_inflight_reject', source: 'event' });
  await ctxB.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_inflight_reject');
  rejectTextB(new FeishuGatewayError('明确拒绝', { outcome: 'failed' }));
  await waitFor(() => storeB.getAnswerState(baseKeyFor(msgB)).status === 'failed');
  await settle();
  const stateB = storeB.getAnswerState(baseKeyFor(msgB));
  assert.equal(stateB.exposure, 'none');
  assert.equal(stateB.reason, 'cancelled:input_changed');
  assert.equal(textCallsB, 1);
});

test('action-time target recall with unexposed failure requeues the surviving group once and replies to the survivor', async (t) => {
  const store = await createRealStore(t);
  const a = humanMessage({ messageId: 'feishu:om_req_a', contentText: '先看 A', mentionedAccount: false });
  const b = humanMessage({ messageId: 'feishu:om_req_b', contentText: '再看 B', mentionedAccount: false });
  recordRows(store, [a, b]);
  let gateCalls = 0;
  const gate = createGate((request) => {
    gateCalls += 1;
    return {
      reply: true,
      confidence: 0.9,
      reason: '回复',
      replyToMessageId: request.batch[0].messageId,
      closeBotThread: false,
      waitForMore: false,
    };
  });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '给 B 的回复' };
  });
  const gateway = createGateway();
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, a, store);
  ctx.pipeline.accept(ctx.state.colleague, b, store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(gateCalls, 1);
  assert.equal(actions.calls[0].approvalContext.replyToMessageId, 'feishu:om_req_a');
  store.recordMessageRecall({ messageId: 'feishu:om_req_a', source: 'event' });
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_req_a');
  await waitFor(() => actions.calls.length === 2);
  assert.equal(gate.calls.length, 2);
  assert.deepEqual(gate.calls[1].batch.map((item) => item.messageId), ['feishu:om_req_b']);
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gateway.calls[0].replyTo, 'feishu:om_req_b');
  assert.equal(gateway.calls[0].text, '给 B 的回复');
  assert.equal(store.getAnswerState(baseKeyFor(a)).status, 'failed');
  assert.equal(store.getAnswerState(baseKeyFor(b)).status, 'sent');
});

test('target version change during Action requeues the whole group with the new target version', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_ver' });
  recordRows(store, [first]);
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '新版回复' };
  });
  const gateway = createGateway();
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  store.updateInboundMessage('feishu:om_ver', {
    outcome: 'readable',
    contentText: '更新后的问题',
    updateTime: 1_700_000_005_000,
    seq: 1,
  });
  ctx.pipeline.notifyMessageChanged('colleague-1', 'feishu:om_ver', { reason: 'version' });
  await waitFor(() => actions.calls.length === 2);
  assert.equal(gate.calls.length, 2);
  assert.equal(gate.calls[1].batch[0].contentText, '更新后的问题');
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gateway.calls[0].text, '新版回复');
  const updated = { ...first, contentText: '更新后的问题' };
  assert.equal(store.getAnswerState(baseKeyFor(first)).status, 'failed');
  assert.equal(store.getAnswerState(baseKeyFor(updated)).status, 'sent');
});

test('after a sent answer, target recall plus non-target edit only redelivers the changed non-target message', async (t) => {
  const store = await createRealStore(t);
  const a = humanMessage({ messageId: 'feishu:om_sent_a', contentText: '目标 A', mentionedAccount: false });
  const b = humanMessage({ messageId: 'feishu:om_sent_b', contentText: '非目标 B 旧', mentionedAccount: false });
  recordRows(store, [a, b]);
  const gate = createGate((request) => ({
    reply: true,
    confidence: 0.9,
    reason: '回复',
    replyToMessageId: request.batch[0].messageId,
    closeBotThread: false,
    waitForMore: false,
  }));
  let resolveFirstText = null;
  const gateway = createGateway();
  gateway.replyText = async (colleagueId, replyTo, text) => {
    gateway.calls.push({ colleagueId, replyTo, text, options: {} });
    if (gateway.calls.length === 1) return await new Promise((resolve) => { resolveFirstText = resolve; });
    return { providerMessageId: `feishu:om_reply_${gateway.calls.length}` };
  };
  const actions = createActions((request) => {
    if (actions.calls.length === 1) return { text: '给 A 的回复' };
    return { text: '给 B 的新回复' };
  });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, a, store);
  ctx.pipeline.accept(ctx.state.colleague, b, store);
  await ctx.scheduler.runPending();
  await waitFor(() => typeof resolveFirstText === 'function');
  // 在途：撤回目标 A，同时把非目标 B 编辑为新版本。
  store.recordMessageRecall({ messageId: 'feishu:om_sent_a', source: 'event' });
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_sent_a');
  store.updateInboundMessage('feishu:om_sent_b', {
    outcome: 'readable',
    contentText: '非目标 B 新',
    updateTime: 1_700_000_006_000,
    seq: 1,
  });
  ctx.pipeline.notifyMessageChanged('colleague-1', 'feishu:om_sent_b', { reason: 'version' });
  resolveFirstText({ providerMessageId: 'feishu:om_reply_a' });
  await waitFor(() => actions.calls.length === 2);
  assert.equal(gate.calls.length, 2);
  assert.deepEqual(gate.calls[1].batch.map((item) => item.messageId), ['feishu:om_sent_b']);
  assert.equal(gate.calls[1].batch[0].contentText, '非目标 B 新');
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gateway.calls[1].replyTo, 'feishu:om_sent_b');
  assert.equal(gateway.calls[1].text, '给 B 的新回复');
  assert.equal(store.getAnswerState(baseKeyFor(a)).status, 'sent');
  const updatedB = { ...b, contentText: '非目标 B 新' };
  assert.equal(store.getAnswerState(baseKeyFor(updatedB)).status, 'sent');
});

test('ordinary model failure does not trigger an automatic requeue', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_fail' });
  recordRows(store, [first]);
  const actions = createActions(() => { throw new Error('model down'); });
  const gateway = createGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => store.getAnswerState(baseKeyFor(first)).status === 'failed');
  await settle();
  assert.equal(actions.calls.length, 1);
  assert.equal(gate.calls.length, 1);
  assert.equal(gateway.calls.length, 0);
  assert.equal(store.getAnswerState(baseKeyFor(first)).exposure, 'none');
});

test('real answers that start with control markers still enter self context', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_marker' });
  recordRows(store, [first]);
  const gateway = createGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '[answer-claim] 这是真实回答' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  const second = humanMessage({ messageId: 'feishu:om_marker_2', contentText: '继续', createdAt: 1_700_000_001_000, updateTime: 1_700_000_001_000 });
  recordRows(store, [second]);
  ctx.pipeline.accept(ctx.state.colleague, second, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  const self = gate.calls[1].contextMessages.find((entry) => entry.senderType === 'self');
  assert.ok(self);
  assert.equal(self.contentText, '[answer-claim] 这是真实回答');
});

test('recalling an outbox provider message vetoes self context and a quote lookup does not refetch the card', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_recall' });
  recordRows(store, [first]);
  const gateway = createGateway();
  let fetchCalls = 0;
  gateway.getMessage = async () => {
    fetchCalls += 1;
    return { status: 'unavailable', found: false, deleted: false, subtype: null, seq: 1, item: null };
  };
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '将被撤回的最终回答' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  const providerId = 'feishu:om_reply_1';
  assert.equal(store.getAnswerState(baseKeyFor(first)).finalCarrier.providerMessageId, providerId);
  store.recordMessageRecall({ messageId: providerId, source: 'event' });
  assert.equal(store.listSentOutbox('feishu:oc_g1', 10).some((entry) => entry.providerMessageId === providerId), false);
  const quoted = humanMessage({
    messageId: 'feishu:om_quote',
    contentText: '引用一下你刚才的回答',
    mentionedAccount: false,
    parentId: providerId,
    createdAt: 1_700_000_001_000,
    updateTime: 1_700_000_001_000,
  });
  recordRows(store, [quoted]);
  ctx.pipeline.accept(ctx.state.colleague, quoted, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  assert.equal(gate.calls[1].contextMessages.some((entry) => entry.messageId === providerId), false);
  const injected = JSON.stringify({
    prompt: actions.calls.at(-1)?.prompt ?? '',
    context: gate.calls[1].replyContext,
  });
  assert.equal(injected.includes('将被撤回的最终回答'), false);
  assert.equal(fetchCalls, 0);
});

test('action notice controller opens, updates and cleans up notices with independent keys and idempotent fail', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_notice' });
  recordRows(store, [first]);
  const gateway = createCardGateway();
  let noticeOpenResult = null;
  const actions = createActions(async (request) => {
    const notice = request.approvalContext.notice;
    assert.ok(notice && typeof notice.open === 'function');
    noticeOpenResult = await notice.open({ index: 0, fileName: 'report.pdf', card: { schema: '2.0', body: { elements: [] } }, reviewId: 'rev1' });
    assert.ok(noticeOpenResult);
    assert.equal(await notice.update({
      noticeKey: noticeOpenResult.noticeKey,
      index: 0,
      fileName: 'report.pdf',
      status: 'passed',
      card: { schema: '2.0', body: { elements: [{ tag: 'markdown', content: '附件已通过检查' }] } },
    }), true);
    return { text: '答复正文' };
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  const base = baseKeyFor(first);
  await waitFor(() => store.getAnswerState(base).status === 'sent');
  await settle();
  assert.equal(noticeOpenResult.noticeKey, `${base}:a1:i1:notice:0`);
  assert.equal(noticeOpenResult.providerMessageId, 'feishu:om_card_2');
  const noticeUpdates = gateway.updates.filter((item) => item.messageId === 'feishu:om_card_2');
  assert.equal(noticeUpdates.some((item) => JSON.stringify(item.card).includes('附件已通过检查')), true);
  assert.equal(gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && JSON.stringify(item.card).includes('附件未发送')), false);
});

test('approval context reports trusted-human and bot flags, and an identity conflict invalidates the active run', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_admin' });
  recordRows(store, [first]);
  let capturedContext = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => {
    if (!capturedContext) capturedContext = request.approvalContext;
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        markStarted();
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '冲突后的重判回复' };
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { store, gateway: createGateway(), gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await started;
  assert.equal(capturedContext.allTrustedHuman, true);
  assert.equal(capturedContext.hasBotInput, false);
  assert.deepEqual(capturedContext.triggerers, [{ id: 'ou_alice', name: 'Alice' }]);
  const before = capturedContext.recheckAdminBypass();
  assert.equal(before.valid, true);
  assert.equal(before.allTrustedHuman, true);
  assert.equal(before.hasBotInput, false);
  assert.deepEqual(before.triggerers, [{ id: 'ou_alice', name: 'Alice' }]);
  // 已获授权后出现身份冲突：持久化为不可信并失效当前 run。
  const conflict = store.recordInboundMessage({
    ...first,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '其他机器人',
    eventId: 'conflict-event-1',
    source: 'event',
  });
  assert.equal(conflict.identityConflict, true);
  ctx.pipeline.notifyMessageChanged('colleague-1', 'feishu:om_admin', { reason: 'identity-conflict' });
  const after = capturedContext.recheckAdminBypass();
  assert.equal(after.valid, false);
  assert.equal(after.allTrustedHuman, false);
  await waitFor(() => actions.calls.length >= 2);
  assert.equal(actions.calls[1].approvalContext.allTrustedHuman, false);
  assert.equal(actions.calls[1].approvalContext.recheckAdminBypass().allTrustedHuman, false);
  assert.equal(store.getMessage('feishu:om_admin').senderType, 'conflict');
  await waitFor(() => store.getAnswerState(baseKeyFor(first)).status === 'sent');
});

test('mixed human and bot batches are never marked allTrustedHuman and expose hasBotInput', async (t) => {
  const store = await createRealStore(t);
  const human = humanMessage({ messageId: 'feishu:om_mix_h', contentText: '真人提问', mentionedAccount: false });
  const bot = message({
    messageId: 'feishu:om_mix_b',
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '机器人补充',
    mentionedAccount: false,
    createdAt: 1_700_000_000_100,
    updateTime: 1_700_000_000_100,
  });
  recordRows(store, [human, bot]);
  let capturedContext = null;
  const actions = createActions((request) => {
    capturedContext = request.approvalContext;
    return { text: '混合回复' };
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const gateway = createGateway();
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, human, store);
  ctx.pipeline.admitBotMessage(ctx.state.colleague, bot, store);
  await ctx.scheduler.runPending();
  await waitFor(() => capturedContext !== null);
  assert.equal(capturedContext.allTrustedHuman, false);
  assert.equal(capturedContext.hasBotInput, true);
  assert.deepEqual(capturedContext.triggerers, [{ id: 'ou_alice', name: 'Alice' }]);
  const recheck = capturedContext.recheckAdminBypass();
  assert.equal(recheck.allTrustedHuman, false);
  assert.equal(recheck.hasBotInput, true);
  assert.deepEqual(recheck.triggerers, [{ id: 'ou_alice', name: 'Alice' }]);
});

test('draining still handles recall immediately, blocks new admissions and settles the in-flight answer', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_drain' });
  recordRows(store, [first]);
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => new Promise((resolve, reject) => {
    markStarted();
    request.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  }));
  const gateway = createGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, {
    store,
    gateway,
    gate,
    actions,
    colleague: colleagueFast(),
    now: 1_700_000_000_000,
    shutdownGraceMs: 1000,
  });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await started;
  const disposing = ctx.pipeline.dispose();
  await settle();
  const second = humanMessage({ messageId: 'feishu:om_drain_2', contentText: '宽限期新消息', createdAt: 1_700_000_001_000, updateTime: 1_700_000_001_000 });
  recordRows(store, [second]);
  ctx.pipeline.accept(ctx.state.colleague, second, store);
  await ctx.scheduler.runPending();
  await settle();
  assert.equal(gate.calls.length, 1);
  // 宽限期内撤回仍然立即失效。
  store.recordMessageRecall({ messageId: 'feishu:om_drain', source: 'event' });
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_drain');
  await disposing;
  const state = store.getAnswerState(baseKeyFor(first));
  assert.equal(state.status, 'failed');
  assert.equal(state.exposure, 'none');
  assert.match(state.reason, /^cancelled:/);
  assert.equal(gateway.calls.length, 0);
});

test('multiple rejected continuation cards fall back to text with independent per-card keys', async (t) => {
  const lineA = '甲'.repeat(4000);
  const lineB = '乙'.repeat(4000);
  const lineC = '丙'.repeat(4000);
  const longText = [lineA, lineB, lineC].join('\n');
  const gateway = createCardGateway();
  let replyCardCalls = 0;
  gateway.replyCard = async (colleagueId, replyTo, card, options) => {
    gateway.cardCalls.push({ colleagueId, replyTo, card, options });
    replyCardCalls += 1;
    if (replyCardCalls === 1) return { providerMessageId: 'feishu:om_card_1' };
    throw new FeishuGatewayError('续卡明确拒绝', { outcome: 'failed' });
  };
  gateway.replyText = async (colleagueId, replyTo, text) => {
    gateway.calls.push({ colleagueId, replyTo, text, options: {} });
    return { providerMessageId: `feishu:om_text_${gateway.calls.length}` };
  };
  const llm = createLlm(JSON.stringify({ cards: [lineA, lineB, lineC] }));
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: longText });
  const ctx = setup(t, { gateway, gate, actions, llm, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, humanMessage({ messageId: 'feishu:om_multi' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.calls.length === 4);
  const base = baseKeyFor(humanMessage({ messageId: 'feishu:om_multi' }));
  const cont1 = `${base}:card:a1:cont:1`;
  const cont2 = `${base}:card:a1:cont:2`;
  const entries = ctx.store.entries();
  const keys = entries.map((entry) => entry.dedupeKey);
  assert.equal(keys.includes(`${base}:card`), true);
  assert.equal(keys.includes(cont1), true);
  assert.equal(keys.includes(`${cont1}:a1:text:0`), true);
  assert.equal(keys.includes(`${cont1}:a1:text:1`), true);
  assert.equal(keys.includes(cont2), true);
  assert.equal(keys.includes(`${cont2}:a1:text:0`), true);
  assert.equal(keys.includes(`${cont2}:a1:text:1`), true);
  assert.equal(entries.find((entry) => entry.dedupeKey === cont1).status, 'failed');
  assert.equal(entries.find((entry) => entry.dedupeKey === `${cont1}:a1:text:0`).status, 'sent');
  assert.equal(entries.find((entry) => entry.dedupeKey === `${cont1}:a1:text:1`).status, 'sent');
  assert.equal(entries.find((entry) => entry.dedupeKey === cont2).status, 'failed');
  assert.equal(entries.find((entry) => entry.dedupeKey === `${cont2}:a1:text:0`).status, 'sent');
  assert.equal(entries.find((entry) => entry.dedupeKey === `${cont2}:a1:text:1`).status, 'sent');
  assert.equal(gateway.calls.slice(0, 2).map((call) => call.text).join(''), lineB);
  assert.equal(gateway.calls.slice(2, 4).map((call) => call.text).join(''), lineC);
});

test('a continuation card with unknown result is not retried or text-fallback and stops later cards', async (t) => {
  const line = '乙'.repeat(4000);
  const longText = [line, line, line].join('\n');
  const gateway = createCardGateway();
  let replyCardCalls = 0;
  gateway.replyCard = async (colleagueId, replyTo, card, options) => {
    gateway.cardCalls.push({ colleagueId, replyTo, card, options });
    replyCardCalls += 1;
    if (replyCardCalls === 1) return { providerMessageId: 'feishu:om_card_1' };
    throw new FeishuGatewayError('续卡结果未知', { outcome: 'unknown' });
  };
  const llm = createLlm(JSON.stringify({ cards: [line, line, line] }));
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: longText });
  const ctx = setup(t, { gateway, gate, actions, llm, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, humanMessage({ messageId: 'feishu:om_unknown_cont' }), ctx.store);
  await ctx.scheduler.runPending();
  const base = baseKeyFor(humanMessage({ messageId: 'feishu:om_unknown_cont' }));
  const cont1 = `${base}:card:a1:cont:1`;
  await waitFor(() => ctx.store.entries().some((entry) => entry.dedupeKey === cont1 && entry.status === 'unknown'));
  await settle();
  assert.equal(gateway.calls.length, 0);
  assert.equal(ctx.store.entries().some((entry) => entry.dedupeKey.startsWith(`${cont1}:a1:text:`)), false);
  assert.equal(ctx.store.entries().some((entry) => entry.dedupeKey === `${base}:card:a1:cont:2`), false);
});
