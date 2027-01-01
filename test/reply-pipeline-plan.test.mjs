import test from 'node:test';
import {
  assert,
  baseColleague,
  baseKeyFor,
  cardText,
  createActions,
  createCardGateway,
  createGate,
  createGateway,
  message,
  setup,
  settle,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';

function colleagueFast() {
  return { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
}

async function startBusyFirst(t, { extra = {} } = {}) {
  const gateway = extra.gateway ?? createCardGateway();
  let releaseFirst = null;
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        releaseFirst = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '后续答复' };
  });
  const gate = extra.gate ?? createGate({ reply: true, confidence: 0.9, reason: '明确在问我' });
  const ctx = setup(t, { gateway, actions, gate, colleague: colleagueFast() });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题', mentionedAccount: true }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  return { ...ctx, gateway, actions, gate, releaseFirst: () => releaseFirst() };
}

async function enqueueQueued(ctx, overrides) {
  for (const item of overrides) {
    ctx.pipeline.accept(ctx.state.colleague, message(item), ctx.store);
    await ctx.scheduler.runPending();
    await settle();
  }
}

test('plan groups queued items into reply and silent groups with one Gate.plan call and per-group cards', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我' });
  gate.planCalls = [];
  gate.plan = async (request) => {
    gate.planCalls.push(request);
    return {
      ok: true,
      failed: false,
      degraded: false,
      groups: [
        { messageIds: ['feishu:om_a', 'feishu:om_b'], reply: true, confidence: 0.9, reason: '合并回复', replyToMessageId: 'feishu:om_b', closeBotThread: false, waitForMore: false },
        { messageIds: ['feishu:om_c'], reply: false, confidence: 0.9, reason: '无需回复', replyToMessageId: null, closeBotThread: false, waitForMore: false },
      ],
    };
  };
  const ctx = await startBusyFirst(t, { extra: { gate } });
  await enqueueQueued(ctx, [
    { messageId: 'feishu:om_a', contentText: '@_user_1 追问甲', mentionedAccount: true },
    { messageId: 'feishu:om_b', contentText: '@_user_1 追问乙', mentionedAccount: true },
    { messageId: 'feishu:om_c', contentText: '@_user_1 追问丙', mentionedAccount: true },
  ]);
  await waitFor(() => ctx.gateway.cardCalls.length === 4);
  ctx.releaseFirst();
  await waitFor(() => ctx.gate.planCalls.length === 1);
  assert.deepEqual(ctx.gate.planCalls[0].batch.map((item) => item.messageId), ['feishu:om_a', 'feishu:om_b', 'feishu:om_c']);
  assert.equal(ctx.gate.planCalls[0].itemCount, 3);
  assert.equal(ctx.gate.planCalls[0].isTopic, false);
  assert.equal(ctx.gate.planCalls[0].candidateThreadStates['feishu:om_b'].targetConversationKey, 'colleague-1:feishu:oc_g1:thread:feishu:om_b');
  await waitFor(() => ctx.actions.calls.length === 2);
  assert.match(ctx.actions.calls[1].prompt, /追问甲/);
  assert.match(ctx.actions.calls[1].prompt, /追问乙/);
  assert.equal(ctx.actions.calls[1].prompt.includes('追问丙'), false);
  // 目标按共享目标函数取组内最后一条可操作真人直接 @（feishu:om_b）；feishu:om_b 卡复用，feishu:om_a/feishu:om_c 旧卡收尾。
  await waitFor(() => ctx.gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('已并入这条回复')));
  await waitFor(() => ctx.gateway.updates.some((item) => item.messageId === 'feishu:om_card_4' && cardText(item.card).includes('本轮未回复')));
  await waitFor(() => ctx.gateway.updates.some((item) => item.messageId === 'feishu:om_card_3' && cardText(item.card).includes('后续答复')));
  assert.equal(ctx.gate.calls.length, 1);
  assert.equal(ctx.gate.planCalls.length, 1);
  assert.equal(ctx.gateway.cardCalls.length, 4);
  const silentDecision = ctx.store.gateDecisions.find((entry) => entry.messageIds.includes('feishu:om_c'));
  assert.equal(silentDecision.reply, false);
});

test('a planned group whose non-target message is recalled before execution is re-judged with the live set', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '重判回复' });
  let resolvePlan = null;
  gate.planCalls = [];
  gate.plan = async (request) => {
    gate.planCalls.push(request);
    return await new Promise((resolve) => { resolvePlan = resolve; });
  };
  const ctx = await startBusyFirst(t, { extra: { gate } });
  await enqueueQueued(ctx, [
    { messageId: 'feishu:om_a', contentText: '@_user_1 追问甲', mentionedAccount: true },
    { messageId: 'feishu:om_b', contentText: '@_user_1 追问乙', mentionedAccount: true },
  ]);
  ctx.releaseFirst();
  await waitFor(() => gate.planCalls.length === 1);
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_a');
  resolvePlan({
    ok: true,
    failed: false,
    degraded: false,
    groups: [{ messageIds: ['feishu:om_a', 'feishu:om_b'], reply: true, confidence: 0.9, reason: '合并回复', replyToMessageId: 'feishu:om_b', closeBotThread: false, waitForMore: false }],
  });
  await waitFor(() => gate.calls.length === 2);
  assert.deepEqual(gate.calls[1].batch.map((item) => item.messageId), ['feishu:om_b']);
  await waitFor(() => ctx.actions.calls.length === 2);
  assert.equal(ctx.actions.calls[1].prompt.includes('追问甲'), false);
  assert.match(ctx.actions.calls[1].prompt, /追问乙/);
});

test('a planned target recall falls back to another live direct mention', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '重判回复' });
  let resolvePlan = null;
  gate.planCalls = [];
  gate.plan = async (request) => {
    gate.planCalls.push(request);
    return await new Promise((resolve) => { resolvePlan = resolve; });
  };
  const ctx = await startBusyFirst(t, { extra: { gate } });
  await enqueueQueued(ctx, [
    { messageId: 'feishu:om_a', contentText: '@_user_1 追问甲', mentionedAccount: true },
    { messageId: 'feishu:om_b', contentText: '@_user_1 追问乙', mentionedAccount: true },
  ]);
  ctx.releaseFirst();
  await waitFor(() => gate.planCalls.length === 1);
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_b');
  resolvePlan({
    ok: true,
    failed: false,
    degraded: false,
    groups: [{ messageIds: ['feishu:om_a', 'feishu:om_b'], reply: true, confidence: 0.9, reason: '合并回复', replyToMessageId: 'feishu:om_b', closeBotThread: false, waitForMore: false }],
  });
  await waitFor(() => gate.calls.length === 2);
  assert.deepEqual(gate.calls[1].batch.map((item) => item.messageId), ['feishu:om_a']);
  await waitFor(() => ctx.actions.calls.length === 2);
  assert.equal(ctx.actions.calls[1].approvalContext.replyToMessageId, 'feishu:om_a');
  await waitFor(() => ctx.gateway.updates.some((item) => cardText(item.card).includes('后续答复')));
});

test('plan failure marks planSkipped and falls back to per-batch Gate rounds', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '逐批回复' });
  gate.planCalls = [];
  gate.plan = async (request) => {
    gate.planCalls.push(request);
    return { ok: false, failed: true, degraded: true, failure: 'model_error', reason: 'model_error', groups: [] };
  };
  const ctx = await startBusyFirst(t, { extra: { gate } });
  await enqueueQueued(ctx, [
    { messageId: 'feishu:om_a', contentText: '@_user_1 追问甲', mentionedAccount: true },
    { messageId: 'feishu:om_b', contentText: '@_user_1 追问乙', mentionedAccount: true },
  ]);
  ctx.releaseFirst();
  await waitFor(() => gate.planCalls.length === 1);
  await waitFor(() => ctx.actions.calls.length === 3);
  assert.equal(gate.calls.length, 3);
  assert.deepEqual(gate.calls[1].batch.map((item) => item.messageId), ['feishu:om_a']);
  assert.deepEqual(gate.calls[2].batch.map((item) => item.messageId), ['feishu:om_b']);
});

test('stopColleague during a pending plan aborts it without sending or leaving planning state', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '逐批回复' });
  let planSignal = null;
  gate.plan = async (request) => {
    planSignal = request.signal;
    return await new Promise((resolve, reject) => {
      request.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    });
  };
  const ctx = await startBusyFirst(t, { extra: { gate } });
  await enqueueQueued(ctx, [
    { messageId: 'feishu:om_a', contentText: '@_user_1 追问甲', mentionedAccount: true },
    { messageId: 'feishu:om_b', contentText: '@_user_1 追问乙', mentionedAccount: true },
  ]);
  ctx.releaseFirst();
  await waitFor(() => planSignal !== null);
  await waitFor(() => ctx.pipeline.getActivity().planningBatches === 1);
  assert.equal(ctx.pipeline.getActivity().idle, false);
  await ctx.pipeline.stopColleague('colleague-1');
  assert.equal(planSignal.aborted, true);
  await settle();
  assert.equal(ctx.pipeline.getActivity().planningBatches, 0);
  assert.equal(ctx.actions.calls.length, 1);
});

test('all-bot queued prefix over six Gate rounds is silenced with irreversible botCapExceeded records', async (t) => {
  const gateway = createCardGateway();
  let releaseAction = null;
  let judgeCalls = 0;
  const gate = createGate((request) => {
    judgeCalls += 1;
    if (judgeCalls < 6) return { reply: false, confidence: 0.9, reason: '机器人广播', closeBotThread: false, waitForMore: false };
    return { reply: true, confidence: 0.95, reason: '明确请求', closeBotThread: false, waitForMore: false };
  });
  gate.planCalls = [];
  gate.plan = async (request) => {
    gate.planCalls.push(request);
    return { ok: true, groups: [{ messageIds: request.batch.map((m) => m.messageId), reply: true, confidence: 0.9, reason: 'x', replyToMessageId: request.batch.at(-1).messageId, closeBotThread: false, waitForMore: false }] };
  };
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        releaseAction = () => resolve({ text: '收到' });
      });
    }
    return { text: '不应再次回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const ctx = setup(t, { gateway, actions, gate, colleague });
  const botMessage = (id, text) => message({
    messageId: id,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: text,
    mentionedAccount: false,
  });
  for (let index = 1; index <= 5; index += 1) {
    ctx.pipeline.accept(ctx.state.colleague, botMessage(`feishu:om_bot_${index}`, `发布状态广播 ${index}`), ctx.store);
    await ctx.scheduler.runPending();
    await waitFor(() => gate.calls.length === index);
    await settle();
  }
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_bot_6', '请明确确认发布状态'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_bot_7', '补充一'), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_bot_8', '补充二'), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  releaseAction();
  await waitFor(() => ctx.store.gateDecisions.filter((entry) => entry.reason === '连续机器人轮次达到上限，强制沉默').length === 2);
  assert.equal(gate.calls.length, 6);
  assert.equal(gate.planCalls.length, 0);
  assert.equal(actions.calls.length, 1);
  const forced = ctx.store.gateDecisions.filter((entry) => entry.reason === '连续机器人轮次达到上限，强制沉默');
  assert.deepEqual(forced.map((entry) => entry.messageIds), [['feishu:om_bot_7'], ['feishu:om_bot_8']]);
  assert.equal(forced.every((entry) => entry.reply === false && entry.confidence === 0 && entry.degraded === false), true);
});

test('bot waitForMore hint is injected on the next fragment, consumed, and re-recorded for a further fragment', async (t) => {
  const gate = createGate((request) => {
    if (request.batch.some((item) => item.contentText.includes('完整'))) {
      return { reply: false, confidence: 0.9, reason: '完整但无需回复', closeBotThread: false, waitForMore: false };
    }
    return { reply: false, confidence: 0.9, reason: '明显不完整片段', closeBotThread: false, waitForMore: true };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const ctx = setup(t, { gate, colleague });
  const botMessage = (id, text) => message({
    messageId: id,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: text,
    mentionedAccount: false,
  });
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_f1', '第一段 1/2'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gate.calls[0].waitForMoreHints.size, 0);
  ctx.state.now += 1000;
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_f2', '第二段 2/2'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  await settle();
  assert.equal(gate.calls[1].waitForMoreHints.has('cli_other_bot'), true);
  ctx.state.now += 1000;
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_f3', '完整表达'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 3);
  await settle();
  assert.equal(gate.calls[2].waitForMoreHints.has('cli_other_bot'), true);
  ctx.state.now += 1000;
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_f4', '另一话题'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 4);
  await settle();
  assert.equal(gate.calls[3].waitForMoreHints.has('cli_other_bot'), false);
});

test('a failed Gate call does not consume the previous waitForMore entry', async (t) => {
  let calls = 0;
  const gate = createGate((request) => {
    calls += 1;
    if (calls === 2) throw new Error('gate down');
    if (calls === 1) return { reply: false, confidence: 0.9, reason: '片段', closeBotThread: false, waitForMore: true };
    return { reply: false, confidence: 0.9, reason: '完整', closeBotThread: false, waitForMore: false };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const ctx = setup(t, { gate, colleague });
  const botMessage = (id, text) => message({
    messageId: id,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: text,
    mentionedAccount: false,
  });
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_f1', '第一段'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  ctx.state.now += 1000;
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_f2', '第二段'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  await settle();
  ctx.state.now += 1000;
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_f3', '第三段'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 3);
  await settle();
  assert.equal(gate.calls[2].waitForMoreHints.has('cli_other_bot'), true);
});

test('a human message in another chat does not invalidate a frozen plan in this chat', async (t) => {
  const gate = createGate((request) => {
    if (request.chatId === 'feishu:oc_g2') return { reply: false, confidence: 0.9, reason: '其他群', closeBotThread: false, waitForMore: false };
    return { reply: true, confidence: 0.9, reason: '明确在问我' };
  });
  let resolvePlan = null;
  gate.plan = async () => await new Promise((resolve) => { resolvePlan = resolve; });
  const ctx = await startBusyFirst(t, { extra: { gate } });
  await enqueueQueued(ctx, [
    { messageId: 'feishu:om_a', contentText: '@_user_1 追问甲', mentionedAccount: true },
    { messageId: 'feishu:om_b', contentText: '@_user_1 追问乙', mentionedAccount: true },
  ]);
  ctx.releaseFirst();
  await waitFor(() => typeof resolvePlan === 'function');
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_other_chat', chatId: 'feishu:oc_g2', contentText: '另一个群真人消息' }), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  resolvePlan({
    ok: true,
    failed: false,
    degraded: false,
    groups: [{ messageIds: ['feishu:om_a', 'feishu:om_b'], reply: true, confidence: 0.9, reason: '合并回复', replyToMessageId: 'feishu:om_b', closeBotThread: false, waitForMore: false }],
  });
  await waitFor(() => ctx.actions.calls.length === 2);
  assert.equal(gate.calls.filter((call) => call.chatId === 'feishu:oc_g1').length, 1);
});

test('a human message in the same conversation invalidates a frozen plan and triggers re-judgement', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '重判回复' });
  let resolvePlan = null;
  gate.plan = async () => await new Promise((resolve) => { resolvePlan = resolve; });
  const ctx = await startBusyFirst(t, { extra: { gate } });
  await enqueueQueued(ctx, [
    { messageId: 'feishu:om_a', contentText: '@_user_1 追问甲', mentionedAccount: true },
    { messageId: 'feishu:om_b', contentText: '@_user_1 追问乙', mentionedAccount: true },
  ]);
  ctx.releaseFirst();
  await waitFor(() => typeof resolvePlan === 'function');
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_same_chat', contentText: '同一群新真人消息' }), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  resolvePlan({
    ok: true,
    failed: false,
    degraded: false,
    groups: [{ messageIds: ['feishu:om_a', 'feishu:om_b'], reply: true, confidence: 0.9, reason: '合并回复', replyToMessageId: 'feishu:om_b', closeBotThread: false, waitForMore: false }],
  });
  await waitFor(() => gate.calls.length >= 2);
  assert.deepEqual(gate.calls[1].batch.map((item) => item.messageId), ['feishu:om_a', 'feishu:om_b']);
  await waitFor(() => ctx.actions.calls.length >= 2);
});

test('editing a queued message during a pending plan keeps the frozen snapshot and forces re-judgement on execution', async (t) => {
  const gateway = createCardGateway();
  let releaseAction = null;
  const gate = createGate((request) => ({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false }));
  let resolvePlan = null;
  gate.planCalls = [];
  gate.plan = async (request) => {
    gate.planCalls.push(request);
    return await new Promise((resolve) => { resolvePlan = resolve; });
  };
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        releaseAction = () => resolve({ text: '首条' });
      });
    }
    return { text: '重判后答复' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const ctx = setup(t, { gateway, actions, gate, colleague });
  const botMessage = (id, text) => message({
    messageId: id,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: text,
    mentionedAccount: false,
  });
  ctx.pipeline.accept(ctx.state.colleague, botMessage('feishu:om_first_bot', '首条机器人请求'), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  ctx.pipeline.admitBotMessage(ctx.state.colleague, botMessage('feishu:om_q1', '机器人追问一'), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  ctx.pipeline.admitBotMessage(ctx.state.colleague, botMessage('feishu:om_q2', '机器人追问二'), ctx.store);
  await ctx.scheduler.runPending();
  await settle();
  releaseAction();
  await waitFor(() => gate.planCalls.length === 1);
  assert.deepEqual(gate.planCalls[0].batch.map((item) => item.contentText), ['机器人追问一', '机器人追问二']);
  ctx.pipeline.admitBotMessage(ctx.state.colleague, botMessage('feishu:om_q2', '机器人追问二（已编辑）'), ctx.store);
  resolvePlan({
    ok: true,
    failed: false,
    degraded: false,
    groups: [{ messageIds: ['feishu:om_q1', 'feishu:om_q2'], reply: true, confidence: 0.9, reason: '合并回复', replyToMessageId: 'feishu:om_q2', closeBotThread: false, waitForMore: false }],
  });
  await waitFor(() => gate.calls.length === 2);
  const rejudged = gate.calls[1].batch.find((item) => item.messageId === 'feishu:om_q2');
  assert.equal(rejudged.contentText, '机器人追问二（已编辑）');
  await waitFor(() => ctx.actions.calls.length === 2);
  assert.match(ctx.actions.calls[1].prompt, /已编辑/);
});

test('an early Gate decision is not reused or re-reacted after a non-target pending message is recalled', async (t) => {
  const gateway = createCardGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { gateway, gate, colleague: colleagueFast() });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_e1', contentText: '第一条消息' }), ctx.store);
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_e2', contentText: '第二条消息' }), ctx.store);
  await waitFor(() => gate.calls.length === 1);
  await waitFor(() => gateway.reactionsAdded.length === 2);
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_e2');
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  assert.deepEqual(gate.calls[1].batch.map((item) => item.messageId), ['feishu:om_e1']);
  assert.equal(gateway.reactionsRemoved.length >= 2, true);
  await waitFor(() => ctx.actions.calls.length === 1);
  assert.equal(ctx.actions.calls[0].approvalContext.sourceMessageIds.includes('feishu:om_e2'), false);
});
