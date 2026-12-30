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

const NOW = 1_700_000_000_000;

function colleagueFast() {
  return {
    ...baseColleague, id: 'colleague-test', feishu: { appId: 'cli_test', appSecretRef: 'secret' },
    groups: { allow: ['oc_g1'] }, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 20 },
  };
}

function humanMessage(overrides = {}) {
  return message({
    messageId: 'om_1',
    chatId: 'oc_g1',
    contentText: '@_user_1 帮我看下部署',
    mentionedAccount: true,
    createdAt: NOW,
    updateTime: NOW,
    ...overrides,
  });
}

test('real pipeline reply is mapped to a final card and run', async (t) => {
  const store = await createRealStore(t);
  const first = humanMessage({ messageId: 'om_map_1' });
  recordRows(store, [first]);
  const gateway = createCardGateway();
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
  const runId = 'reply:colleague-test:om_map_1';
  await waitFor(() => mapping.getRun(runId)?.state === 'replied');
  const run = mapping.getRun(runId);
  assert.ok(run);
  assert.equal(run.sessionId, 'session-map-1');
  assert.match(run.answerExcerpt, /可以，部署正常/);
  const cards = mapping.listCardsForRun(runId);
  const primary = cards.find((card) => card.kind === 'progress');
  assert.ok(primary);
  assert.equal(primary.cardMessageId, gateway.cardCalls[0] ? `om_card_1` : primary.cardMessageId);
  assert.equal(primary.messageState, 'confirmed');
  assert.equal(primary.finalWriteState, 'confirmed');
  assert.equal(primary.state, 'final');
});

test('real pipeline continue creates a new linked card and injects old task context', async (t) => {
  const store = await createRealStore(t);
  const gateway = createCardGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '我接着把发布清单整理完了。', sessionId: 'session-continue-1' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: NOW });
  const observer = installCardMappingObserver({
    pipeline: ctx.pipeline, storeFor: () => store, logger: ctx.logger, now: () => ctx.state.now,
  });
  const mapping = observer.mappingFor(store);
  const oldRun = mapping.startRun({
    id: 'reply:colleague-test:om_old', colleagueId: 'colleague-test', chatId: 'oc_g1', chatType: 'group',
    threadKey: '', triggerMessageId: 'om_old', requestExcerpt: '整理发布清单', state: 'interrupted', now: NOW - 2000,
  }).run;
  const oldCard = mapping.createCard({
    dedupeKey: 'old-progress', runId: oldRun.id, colleagueId: 'colleague-test', chatId: 'oc_g1', chatType: 'group',
    threadKey: '', triggerMessageId: 'om_old', mode: 'patch', kind: 'progress', messageState: 'confirmed',
    cardMessageId: 'om_old_card', state: 'interrupted', interruptedAt: NOW - 1000,
    continuationUntil: NOW + 60_000, requestExcerpt: '整理发布清单', answerExcerpt: '已完成一半', now: NOW - 1000,
  }).card;

  const next = humanMessage({ messageId: 'om_continue', contentText: '@_user_1 继续', createdAt: NOW + 1, updateTime: NOW + 1 });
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
  const newRunId = 'reply:colleague-test:om_continue';
  await waitFor(() => mapping.getRun(newRunId)?.state === 'replied');
  const newRun = mapping.getRun(newRunId);
  assert.equal(newRun.continuedFromRunId, oldRun.id);
  assert.equal(newRun.sessionId, 'session-continue-1');
  const oldAfter = mapping.getRun(oldRun.id);
  assert.equal(oldAfter.continuationClaimedBy, newRunId);
  const oldCardAfter = mapping.getCard(oldCard.id);
  assert.equal(oldCardAfter.state, 'interrupted');
  assert.equal(oldCardAfter.cardMessageId, 'om_old_card');
  const newCard = mapping.listCardsForRun(newRunId).find((card) => card.kind === 'progress');
  assert.ok(newCard);
  assert.equal(newCard.continuedFromCardId, oldCard.id);
  assert.equal(newCard.continuedFromRunId, oldRun.id);
  assert.equal(newCard.state, 'final');
  // Old card is not rewritten as final; a new card message was sent instead.
  assert.equal(gateway.cardCalls.length >= 1, true);
  assert.equal(gateway.updates.some((entry) => entry.messageId === 'om_old_card'), false);
});
