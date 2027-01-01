import test from 'node:test';
import {
  assert,
  baseKeyFor,
  baseColleague,
  createActions,
  createCardGateway,
  createGate,
  createRealStore,
  message,
  recordRows,
  setup,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';
import { installCardMappingObserver } from '../src/host/card-mapping-observer.js';
import { ChatAuthStore } from '../src/host/chat-auth.js';
import { EnableIntentLedger } from '../src/host/enable-intents.js';
import { ConfigChangeLedger } from '../src/host/config-changes.js';
import { AGENT_INTERRUPTED_TEXT } from '../src/host/cards.js';

const NOW = 1_700_000_000_000;

function colleagueFast() {
  return {
    ...baseColleague, id: 'colleague-test', feishu: { appId: 'cli_test', appSecretRef: 'secret' },
    groups: { allow: ['feishu:oc_g1'] }, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 20 },
  };
}

function humanMessage(overrides = {}) {
  return message({
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_g1',
    contentText: '@_user_1 帮我看下部署',
    mentionedAccount: true,
    createdAt: NOW,
    updateTime: NOW,
    ...overrides,
  });
}

function addOutbound(gateway) {
  const wrap = (operation, fn) => async (...args) => {
    try {
      const value = await fn(...args);
      return { status: 'sent', reasonKind: null, operation, value, error: null };
    } catch (error) {
      return {
        status: error?.outcome === 'failed' ? 'rejected' : 'unknown',
        reasonKind: null, operation, value: null, error,
      };
    }
  };
  gateway.outbound = {
    replyCard: wrap('replyCard', (...args) => gateway.replyCard(...args)),
    updateCard: wrap('updateCard', (...args) => gateway.updateCard(...args)),
    replyText: wrap('replyText', (...args) => gateway.replyText(...args)),
  };
  return gateway;
}

test('real pipeline reply is mapped to a final card and run', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_map_1' });
  recordRows(store, [first]);
  const gateway = addOutbound(createCardGateway());
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '可以，部署正常。', sessionId: 'session-map-1' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  const observer = installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const mapping = observer.mappingFor(store);
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  await waitFor(() => store.getAnswerState(baseKeyFor(first, 'colleague-test')).status === 'sent');
  const runId = 'reply:colleague-test:feishu:om_map_1';
  await waitFor(() => mapping.getRun(runId)?.state === 'replied');
  const run = mapping.getRun(runId);
  assert.ok(run);
  assert.equal(run.sessionId, 'session-map-1');
  assert.match(run.answerExcerpt, /可以，部署正常/);
  assert.equal(store.getMessage('feishu:om_map_1').replyState, 'replied');
  assert.equal(store.getMessage('feishu:om_map_1').replyRunId, runId);
  const cards = mapping.listCardsForRun(runId);
  const primary = cards.find((card) => card.kind === 'progress');
  assert.ok(primary);
  assert.equal(primary.cardMessageId, gateway.cardCalls[0] ? `feishu:om_card_1` : primary.cardMessageId);
  assert.equal(primary.messageState, 'confirmed');
  assert.equal(primary.finalWriteState, 'confirmed');
  assert.equal(primary.state, 'final');
});

test('real pipeline continue creates a new linked card and injects old task context', async (t) => {
  const store = await createRealStore(t);
  const gateway = addOutbound(createCardGateway());
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '我接着把发布清单整理完了。', sessionId: 'session-continue-1' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  const observer = installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const mapping = observer.mappingFor(store);
  const oldRun = mapping.startRun({
    id: 'reply:colleague-test:feishu:om_old', colleagueId: 'colleague-test', chatId: 'feishu:oc_g1', chatType: 'group',
    threadKey: '', triggerMessageId: 'feishu:om_old', requestExcerpt: '整理发布清单', state: 'interrupted', now: NOW - 2000,
  }).run;
  const oldCard = mapping.createCard({
    dedupeKey: 'old-progress', runId: oldRun.id, colleagueId: 'colleague-test', chatId: 'feishu:oc_g1', chatType: 'group',
    threadKey: '', triggerMessageId: 'feishu:om_old', mode: 'patch', kind: 'progress', messageState: 'confirmed',
    cardMessageId: 'feishu:om_old_card', state: 'interrupted', interruptedAt: NOW - 1000,
    continuationUntil: NOW + 60_000, requestExcerpt: '整理发布清单', answerExcerpt: '已完成一半', now: NOW - 1000,
  }).card;

  const next = humanMessage({ messageId: 'feishu:om_continue', contentText: '@_user_1 继续', createdAt: NOW + 1, updateTime: NOW + 1 });
  recordRows(store, [next]);
  ctx.pipeline.accept(ctx.state.colleague, next, store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const input = actions.calls[0];
  const injected = input.injectedContext.find((entry) => entry.summary === '接续任务与卡片上下文');
  assert.ok(injected, 'continuation context should be injected');
  assert.match(injected.text, /整理发布清单/);
  assert.match(injected.text, /已完成一半/);
  await waitFor(() => store.getAnswerState(baseKeyFor(next, 'colleague-test')).status === 'sent');
  const newRunId = 'reply:colleague-test:feishu:om_continue';
  await waitFor(() => mapping.getRun(newRunId)?.state === 'replied');
  const newRun = mapping.getRun(newRunId);
  assert.equal(newRun.continuedFromRunId, oldRun.id);
  assert.equal(newRun.sessionId, 'session-continue-1');
  const oldAfter = mapping.getRun(oldRun.id);
  assert.equal(oldAfter.continuationClaimedBy, newRunId);
  const oldCardAfter = mapping.getCard(oldCard.id);
  assert.equal(oldCardAfter.state, 'interrupted');
  assert.equal(oldCardAfter.cardMessageId, 'feishu:om_old_card');
  const newCard = mapping.listCardsForRun(newRunId).find((card) => card.kind === 'progress');
  assert.ok(newCard);
  assert.equal(newCard.continuedFromCardId, oldCard.id);
  assert.equal(newCard.continuedFromRunId, oldRun.id);
  assert.equal(newCard.state, 'final');
  // Old card is not rewritten as final; a new card message was sent instead.
  assert.equal(gateway.cardCalls.length >= 1, true);
  assert.equal(gateway.updates.some((entry) => entry.messageId === 'feishu:om_old_card'), false);
});

test('real outbound unknown final update marks run delivery unknown and blocks regeneration', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_unknown_outbound' });
  recordRows(store, [first]);
  const gateway = addOutbound(createCardGateway());
  let updateCalls = 0;
  gateway.outbound.updateCard = async (...args) => {
    updateCalls += 1;
    if (updateCalls === 1) {
      return { status: 'unknown', reasonKind: 'timeout', operation: 'updateCard', value: null, error: new Error('timeout') };
    }
    return { status: 'sent', reasonKind: null, operation: 'updateCard', value: { messageId: args[1] }, error: null };
  };
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '这是最终回答', sessionId: 'session-unknown' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  const observer = installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const mapping = observer.mappingFor(store);
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  const runId = 'reply:colleague-test:feishu:om_unknown_outbound';
  await waitFor(() => mapping.getRun(runId)?.deliveryUnknown === true);
  const run = mapping.getRun(runId);
  assert.equal(run.deliveryUnknown, true);
  assert.equal(run.state, 'failed');
  const card = mapping.listCardsForRun(runId).find((item) => item.kind === 'progress');
  assert.equal(card.state, 'delivery_unknown');
  assert.equal(card.finalWriteState, 'uncertain');
  assert.equal(card.finalUnknownSeen, true);
  // Quoting the unknown card with 继续 must send one fixed notice, not call Agent again.
  const next = humanMessage({ messageId: 'feishu:om_unknown_continue', contentText: '@_user_1 继续', parentId: card.cardMessageId, createdAt: NOW + 1, updateTime: NOW + 1 });
  recordRows(store, [next]);
  ctx.pipeline.accept(ctx.state.colleague, next, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(actions.calls.length, 1);
  assert.equal(gateway.calls.length, 1);
  assert.match(gateway.calls[0].text, /结果尚未确认/);
});

test('real pipeline failure card is not recorded as a completed final answer', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_empty_result' });
  recordRows(store, [first]);
  const gateway = addOutbound(createCardGateway());
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '', sessionId: null });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  const observer = installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const mapping = observer.mappingFor(store);
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  const runId = 'reply:colleague-test:feishu:om_empty_result';
  await waitFor(() => ['failed', 'interrupted', 'cancelled'].includes(mapping.getRun(runId)?.state));
  const run = mapping.getRun(runId);
  assert.notEqual(run.state, 'replied');
  const card = mapping.listCardsForRun(runId).find((item) => item.kind === 'progress');
  assert.notEqual(card.finalWriteState, 'confirmed');
  assert.notEqual(card.state, 'final');
});

test('agent disposed interruption persists the session id and finishes with an interrupted card', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_disposed_1' });
  recordRows(store, [first]);
  const gateway = addOutbound(createCardGateway());
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions((request) => {
    request.onSession?.('session-disposed-1');
    const error = new Error('Agent 回合被中止');
    error.name = 'AbortError';
    error.interruptKind = 'agent_disposed';
    throw error;
  });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  const observer = installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const mapping = observer.mappingFor(store);
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  const runId = 'reply:colleague-test:feishu:om_disposed_1';
  await waitFor(() => mapping.getRun(runId)?.state === 'interrupted');
  const run = mapping.getRun(runId);
  assert.equal(run.sessionId, 'session-disposed-1');
  assert.equal(run.interruptReason, 'pipeline_interrupted');
  const card = mapping.listCardsForRun(runId).find((item) => item.kind === 'progress');
  assert.equal(card.state, 'interrupted');
  assert.equal(card.finalWriteState, 'none');
  assert.ok(card.continuationUntil > NOW);
  const updates = gateway.updates.filter((entry) => entry.messageId === card.cardMessageId);
  assert.ok(updates.some((entry) => JSON.stringify(entry.card).includes(AGENT_INTERRUPTED_TEXT)));
});

test('group messages outside chat authorization or eligibility window are dropped before pipeline', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'feishu:om_auth_1' });
  recordRows(store, [first]);
  const gateway = addOutbound(createCardGateway());
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '可以，部署正常。', sessionId: 'session-auth-1' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const auth = new ChatAuthStore({ db: store.db, colleagueId: 'colleague-test', now: () => ctx.state.now });
  auth.setAllowedConfig({ chatId: 'feishu:oc_g1', allowed: false, now: NOW });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  assert.equal(actions.calls.length, 0);
  assert.equal(gateway.calls.length, 0);
  assert.equal(store.getMessage('feishu:om_auth_1').replyState, 'skipped');

  auth.setAllowedConfig({ chatId: 'feishu:oc_g1', allowed: true, now: NOW + 10_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  assert.equal(actions.calls.length, 0, '重新允许前创建的消息不处理');

  const fresh = humanMessage({ messageId: 'feishu:om_auth_2', createdAt: NOW + 10_000, updateTime: NOW + 10_000 });
  recordRows(store, [fresh]);
  ctx.pipeline.accept(ctx.state.colleague, fresh, store);
  await ctx.scheduler.runPending();
  await waitFor(() => store.getAnswerState(baseKeyFor(fresh, 'colleague-test')).status === 'sent');
  assert.equal(actions.calls.length, 1);
  assert.ok(gateway.cardCalls.length >= 1);

  store.setMeta('identity_eligible_from', String(NOW + 20_000));
  const oldIdentity = humanMessage({ messageId: 'feishu:om_auth_3', createdAt: NOW + 15_000, updateTime: NOW + 15_000 });
  recordRows(store, [oldIdentity]);
  ctx.pipeline.accept(ctx.state.colleague, oldIdentity, store);
  await ctx.scheduler.runPending();
  assert.equal(actions.calls.length, 1, '身份变更前创建的旧消息不处理');
  const newIdentity = humanMessage({ messageId: 'feishu:om_auth_4', createdAt: NOW + 20_000, updateTime: NOW + 20_000 });
  recordRows(store, [newIdentity]);
  ctx.pipeline.accept(ctx.state.colleague, newIdentity, store);
  await ctx.scheduler.runPending();
  await waitFor(() => store.getAnswerState(baseKeyFor(newIdentity, 'colleague-test')).status === 'sent');
  assert.equal(actions.calls.length, 2);

  const ledger = new ConfigChangeLedger({ db: store.db, colleagueId: 'colleague-test', now: () => ctx.state.now });
  ledger.begin({ scope: 'group', chatId: 'feishu:oc_g1', oldFingerprint: 'a', newFingerprint: 'b', now: ctx.state.now });
  const frozen = humanMessage({ messageId: 'feishu:om_auth_5', createdAt: NOW + 30_000, updateTime: NOW + 30_000 });
  recordRows(store, [frozen]);
  ctx.pipeline.accept(ctx.state.colleague, frozen, store);
  await ctx.scheduler.runPending();
  assert.equal(actions.calls.length, 2, '存在待恢复配置变更时冻结消息');
});

test('self-enabled group accepts only the trigger message that crossed its own enable window', async (t) => {
  const store = await createRealStore(t);
  const gateway = addOutbound(createCardGateway());
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '你好，我在。', sessionId: 'session-enable-trigger-1' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const auth = new ChatAuthStore({ db: store.db, colleagueId: 'colleague-test', now: () => ctx.state.now });
  const intents = new EnableIntentLedger({ db: store.db, colleagueId: 'colleague-test', now: () => ctx.state.now });
  const enabledAt = NOW + 2000;
  const enabled = auth.setAllowedConfig({ chatId: 'feishu:oc_g1', allowed: true, now: enabledAt }).chat;
  const begun = intents.begin({
    chatId: 'feishu:oc_g1', policy: 'self', addedBy: 'ou_adder', triggerMessageId: 'feishu:om_trigger', now: enabledAt,
  });
  intents.complete({ intentId: begun.intent.intentId, boundAuthEpoch: enabled.authEpoch, now: enabledAt });

  const older = humanMessage({ messageId: 'feishu:om_older', createdAt: NOW - 1000, updateTime: NOW - 1000 });
  const trigger = humanMessage({ messageId: 'feishu:om_trigger', createdAt: NOW + 1000, updateTime: NOW + 1000 });
  recordRows(store, [older, trigger]);
  ctx.pipeline.accept(ctx.state.colleague, older, store);
  assert.equal(store.getMessage('feishu:om_older').replyState, 'skipped');
  assert.equal(store.getMessage('feishu:om_older').inboundPhase, 'before_eligible');
  assert.equal(actions.calls.length, 0);

  ctx.pipeline.accept(ctx.state.colleague, trigger, store);
  await ctx.scheduler.runPending();
  await waitFor(() => store.getMessage('feishu:om_trigger').replyState === 'replied');
  assert.equal(actions.calls.length, 1);
  assert.equal(store.getMessage('feishu:om_older').replyState, 'skipped', '群级资格窗口不回拨');
});
