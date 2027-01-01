import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ReplyMapping, replyRunIdFor } from '../src/host/reply-mapping.js';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function setup({ now = NOW } = {}) {
  const db = new DatabaseSync(':memory:');
  const mapping = new ReplyMapping({ db, now: () => now, logger: { warn() {} } });
  return { db, mapping };
}

function start(mapping, overrides = {}) {
  return mapping.startRun({
    colleagueId: 'col1', chatId: 'feishu:oc_1', chatType: 'group', threadKey: '',
    triggerMessageId: 'feishu:om_1', requestExcerpt: '整理发布清单', now: NOW, ...overrides,
  });
}

function createProgress(mapping, run, overrides = {}) {
  return mapping.createCard({
    dedupeKey: `outbox:${run.run.id}:card`, runId: run.run.id, colleagueId: 'col1', chatId: 'feishu:oc_1',
    chatType: 'group', threadKey: '', triggerMessageId: run.run.triggerMessageId, mode: 'patch', kind: 'progress',
    messageState: 'sending', state: 'active', writeState: 'idle', requestExcerpt: '整理发布清单', now: NOW, ...overrides,
  }).card;
}

test('runs and cards map, dedupe by key, and candidate query enforces eligibility', () => {
  const { mapping } = setup();
  const run = start(mapping);
  assert.equal(run.created, true);
  assert.equal(run.run.id, replyRunIdFor('col1', 'feishu:om_1'));
  const again = start(mapping);
  assert.equal(again.run.id, run.run.id);

  const card = createProgress(mapping, run);
  assert.equal(card.messageState, 'sending');
  const duplicate = mapping.createCard({
    dedupeKey: card.dedupeKey, runId: run.run.id, colleagueId: 'col1', chatId: 'feishu:oc_1',
    chatType: 'group', threadKey: '', triggerMessageId: 'feishu:om_1', kind: 'progress', now: NOW,
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.card.id, card.id);

  assert.equal(mapping.listContinuationCandidates({ colleagueId: 'col1', chatId: 'feishu:oc_1', threadKey: '', now: NOW }).length, 0);
  mapping.markCardSent(card.id, { messageId: 'feishu:om_card_1', now: NOW });
  mapping.updateCard(card.id, { state: 'interrupted', interruptedAt: NOW, continuationUntil: NOW + DAY }, NOW);
  const candidates = mapping.listContinuationCandidates({ colleagueId: 'col1', chatId: 'feishu:oc_1', threadKey: '', now: NOW });
  assert.deepEqual(candidates.map((item) => item.id), [card.id]);
  assert.equal(candidates[0].run.deliveryUnknown, false);

  mapping.updateCard(card.id, { writeUncertain: true }, NOW);
  assert.equal(mapping.listContinuationCandidates({ colleagueId: 'col1', chatId: 'feishu:oc_1', threadKey: '', now: NOW }).length, 0);
  assert.equal(mapping.listRecentCards({ colleagueId: 'col1', chatId: 'feishu:oc_1', threadKey: '', limit: 5 }).length, 1);
});

test('continuation claim is exclusive and refuses unknown delivery', () => {
  const { mapping } = setup();
  const oldRun = start(mapping, { triggerMessageId: 'feishu:om_old' });
  mapping.updateRun(oldRun.run.id, { state: 'interrupted' }, NOW);
  const newRunA = start(mapping, { triggerMessageId: 'feishu:om_new_a', state: 'preparing' });
  const newRunB = start(mapping, { triggerMessageId: 'feishu:om_new_b', state: 'preparing' });
  assert.equal(mapping.claimContinuation(oldRun.run.id, newRunA.run.id, 'natural', NOW).claimed, true);
  assert.equal(mapping.claimContinuation(oldRun.run.id, newRunB.run.id, 'natural', NOW).claimed, false);
  assert.equal(mapping.getRun(oldRun.run.id).continuationClaimedBy, newRunA.run.id);
  assert.equal(mapping.getRun(newRunA.run.id).continuedFromRunId, oldRun.run.id);

  const unknownRun = start(mapping, { triggerMessageId: 'feishu:om_unknown' });
  mapping.updateRun(unknownRun.run.id, { state: 'interrupted', deliveryUnknown: true }, NOW);
  const newRunC = start(mapping, { triggerMessageId: 'feishu:om_new_c', state: 'preparing' });
  const result = mapping.claimContinuation(unknownRun.run.id, newRunC.run.id, 'natural', NOW);
  assert.equal(result.claimed, false);
  assert.equal(result.reason, 'delivery_unknown');
});

test('session continuation claims the interrupted run and chains later resumed turns', () => {
  const { mapping } = setup();
  const oldRun = start(mapping, { triggerMessageId: 'feishu:om_old' });
  mapping.updateRun(oldRun.run.id, { state: 'failed', sessionId: 'sess-1', interruptReason: 'agent_disposed' }, NOW);
  const card = createProgress(mapping, oldRun);
  mapping.markCardSent(card.id, { messageId: 'feishu:om_card_old', now: NOW });
  mapping.updateCard(card.id, {
    state: 'failed', answerExposure: 'possible', interruptedAt: NOW, continuationUntil: NOW + DAY,
  }, NOW);
  assert.deepEqual(
    mapping.listContinuationCandidates({ colleagueId: 'col1', chatId: 'feishu:oc_1', threadKey: '', now: NOW }).map((item) => item.id),
    [card.id],
  );

  const anchor = mapping.findSessionContinuationAnchor('sess-1', { now: NOW });
  assert.equal(anchor.id, oldRun.run.id);
  const first = mapping.claimSessionContinuation(oldRun.run.id, 'reply:col1:feishu:om_old:resume:1', { sessionId: 'sess-1', now: NOW });
  assert.equal(first.claimed, true);
  assert.equal(first.newRun.sessionId, 'sess-1');
  assert.equal(first.newRun.continuedFromRunId, oldRun.run.id);
  assert.equal(first.newRun.continuationKind, 'session_resume');
  assert.equal(mapping.getRun(oldRun.run.id).continuationClaimedBy, first.newRun.id);
  assert.equal(mapping.findSessionContinuationAnchor('sess-1', { now: NOW }), null);
  assert.equal(
    mapping.claimSessionContinuation(oldRun.run.id, 'reply:col1:feishu:om_old:resume:duplicate', { sessionId: 'sess-1', now: NOW }).claimed,
    false,
  );

  mapping.updateRun(first.newRun.id, { state: 'replied', finishedAt: NOW + 10 }, NOW + 10);
  const nextAnchor = mapping.findSessionContinuationAnchor('sess-1', { now: NOW + 10 });
  assert.equal(nextAnchor.id, first.newRun.id);
  const second = mapping.claimSessionContinuation(first.newRun.id, 'reply:col1:feishu:om_old:resume:2', { sessionId: 'sess-1', now: NOW + 10 });
  assert.equal(second.claimed, true);
  assert.equal(second.newRun.continuedFromRunId, first.newRun.id);

  const normalRun = start(mapping, { triggerMessageId: 'feishu:om_normal' });
  mapping.updateRun(normalRun.run.id, { state: 'replied', sessionId: 'sess-normal', finishedAt: NOW }, NOW);
  assert.equal(mapping.findSessionContinuationAnchor('sess-normal', { now: NOW }), null);
});

test('write barrier persists inflight, classifies unknown progress vs answer, and seals final', () => {
  const { mapping } = setup();
  const run = start(mapping);
  const card = createProgress(mapping, run);
  mapping.markCardSent(card.id, { messageId: 'feishu:om_card_1', now: NOW });

  // Pure progress unknown: sealed write barrier, old card interrupted, run not unknown.
  const p1 = mapping.beginCardWrite(card.id, { token: 't1', kind: 'progress', now: NOW });
  assert.equal(p1.started, true);
  assert.equal(mapping.beginCardWrite(card.id, { token: 't2', kind: 'progress', now: NOW }).started, false);
  mapping.settleCardWrite(card.id, { token: 't1', outcome: 'unknown', error: 'timeout', now: NOW + 1 });
  let row = mapping.getCard(card.id);
  assert.equal(row.writeUncertain, true);
  assert.equal(row.writeState, 'uncertain');
  assert.equal(row.state, 'interrupted');
  assert.equal(mapping.getRun(run.run.id).deliveryUnknown, false);
  assert.equal(mapping.settleCardWrite(card.id, { token: 't1', outcome: 'sent', now: NOW + 2 }).settled, false);
  assert.equal(mapping.beginCardWrite(card.id, { token: 't3', kind: 'progress', now: NOW + 3 }).started, false);

  // Answer exposure unknown: run becomes delivery_unknown and card is frozen.
  const run2 = start(mapping, { triggerMessageId: 'feishu:om_2' });
  const card2 = createProgress(mapping, run2);
  mapping.markCardSent(card2.id, { messageId: 'feishu:om_card_2', now: NOW });
  assert.equal(mapping.beginCardWrite(card2.id, { token: 'a1', kind: 'answer', now: NOW }).started, true);
  assert.equal(mapping.getCard(card2.id).answerExposure, 'possible');
  mapping.settleCardWrite(card2.id, { token: 'a1', outcome: 'unknown', now: NOW + 1 });
  row = mapping.getCard(card2.id);
  assert.equal(row.state, 'delivery_unknown');
  assert.equal(row.answerExposure, 'possible');
  assert.equal(mapping.getRun(run2.run.id).deliveryUnknown, true);

  // Final write: inflight -> confirmed, then progress writes refused; stream close is separate.
  const run3 = start(mapping, { triggerMessageId: 'feishu:om_3' });
  const card3 = createProgress(mapping, run3);
  mapping.markCardSent(card3.id, { messageId: 'feishu:om_card_3', now: NOW });
  const finalBegin = mapping.beginFinalWrite(card3.id, { token: 'f1', contentHash: 'hash', now: NOW });
  assert.equal(finalBegin.started, true);
  assert.equal(mapping.getCard(card3.id).progressSealed, true);
  assert.equal(mapping.beginCardWrite(card3.id, { token: 'p-blocked', kind: 'progress', now: NOW }).started, false);
  const settled = mapping.settleFinalWrite(card3.id, { token: 'f1', outcome: 'sent', now: NOW + 1 });
  assert.equal(settled.card.finalWriteState, 'confirmed');
  assert.equal(settled.card.state, 'final');
  assert.equal(mapping.beginCardWrite(card3.id, { token: 'stream-1', kind: 'stream', now: NOW + 2 }).started, true);
  mapping.settleCardWrite(card3.id, { token: 'stream-1', outcome: 'unknown', now: NOW + 3 });
  row = mapping.getCard(card3.id);
  assert.equal(row.finalWriteState, 'confirmed');
  assert.equal(row.state, 'final');
  assert.equal(row.writeUncertain, true);
});

test('final write exhaustion, send outcomes, and run-level unknown propagation', () => {
  const { mapping } = setup();
  const run = start(mapping);
  const card = createProgress(mapping, run);
  mapping.markCardSent(card.id, { messageId: 'feishu:om_card_1', now: NOW });
  assert.equal(mapping.beginFinalWrite(card.id, { token: 'f', now: NOW }).started, true);
  mapping.settleFinalWrite(card.id, { token: 'f', outcome: 'unknown', error: 'timeout', now: NOW + 1 });
  const row = mapping.getCard(card.id);
  assert.equal(row.finalWriteState, 'uncertain');
  assert.equal(row.finalUnknownSeen, true);
  assert.equal(row.state, 'delivery_unknown');
  assert.equal(mapping.getRun(run.run.id).deliveryUnknown, true);
  assert.equal(mapping.beginFinalWrite(card.id, { token: 'f2', now: NOW + 2 }).started, false);

  const runText = start(mapping, { triggerMessageId: 'feishu:om_text' });
  const textCard = mapping.createCard({
    dedupeKey: 'outbox:text', runId: runText.run.id, colleagueId: 'col1', chatId: 'feishu:oc_1', triggerMessageId: 'feishu:om_text', kind: 'text',
    mode: 'text', messageState: 'sending', finalWriteState: 'inflight', now: NOW,
  }).card;
  mapping.markCardSendUnknown(textCard.id, { error: 'timeout', now: NOW + 1 });
  assert.equal(mapping.getCard(textCard.id).state, 'delivery_unknown');
  assert.equal(mapping.getRun(runText.run.id).deliveryUnknown, true);

  const runFollow = start(mapping, { triggerMessageId: 'feishu:om_follow' });
  const follow = mapping.createCard({
    dedupeKey: 'outbox:follow', runId: runFollow.run.id, colleagueId: 'col1', chatId: 'feishu:oc_1', triggerMessageId: 'feishu:om_follow', kind: 'followup',
    mode: 'patch', messageState: 'sending', finalWriteState: 'inflight', now: NOW,
  }).card;
  mapping.markCardSendFailed(follow.id, { error: 'bad request', now: NOW + 1 });
  assert.equal(mapping.getCard(follow.id).state, 'failed');
  assert.equal(mapping.getCard(follow.id).finalWriteState, 'none');
  assert.equal(mapping.getRun(runFollow.run.id).deliveryUnknown, false);
});

test('startup recovery keeps confirmed final, aggregates unknown to run, preserves planned parts', () => {
  const { mapping } = setup();
  // Confirmed final stays untouched even if a stream close write was in flight.
  const runDone = start(mapping, { triggerMessageId: 'feishu:om_done', state: 'finalizing' });
  const doneCard = createProgress(mapping, runDone);
  mapping.markCardSent(doneCard.id, { messageId: 'feishu:om_done_card', now: NOW });
  mapping.beginFinalWrite(doneCard.id, { token: 'f', now: NOW });
  mapping.settleFinalWrite(doneCard.id, { token: 'f', outcome: 'sent', now: NOW });
  mapping.beginCardWrite(doneCard.id, { token: 's', kind: 'stream', now: NOW });
  mapping.updateRun(runDone.run.id, { plannedParts: 1 }, NOW);
  mapping.recoverInterrupted({ colleagueId: 'col1', now: NOW + 10 });
  assert.equal(mapping.getCard(doneCard.id).state, 'final');
  assert.equal(mapping.getCard(doneCard.id).finalWriteState, 'confirmed');
  assert.equal(mapping.getRun(runDone.run.id).state, 'replied');

  // Progress write in flight: card interrupted + write uncertain, not candidate.
  const runProgress = start(mapping, { triggerMessageId: 'feishu:om_progress', state: 'running' });
  const progress = createProgress(mapping, runProgress);
  mapping.markCardSent(progress.id, { messageId: 'feishu:om_progress_card', now: NOW });
  mapping.beginCardWrite(progress.id, { token: 'p', kind: 'progress', now: NOW });
  // Final in flight: card delivery_unknown, run delivery_unknown.
  const runFinal = start(mapping, { triggerMessageId: 'feishu:om_final', state: 'finalizing' });
  const finalCard = createProgress(mapping, runFinal);
  mapping.markCardSent(finalCard.id, { messageId: 'feishu:om_final_card', now: NOW });
  mapping.beginFinalWrite(finalCard.id, { token: 'f2', now: NOW });
  // Sending follow-up: delivery_unknown, run unknown.
  const runFollow = start(mapping, { triggerMessageId: 'feishu:om_send', state: 'finalizing' });
  const follow = mapping.createCard({
    dedupeKey: 'outbox:send', runId: runFollow.run.id, colleagueId: 'col1', chatId: 'feishu:oc_1', triggerMessageId: 'feishu:om_send', kind: 'followup',
    mode: 'patch', messageState: 'sending', finalWriteState: 'inflight', now: NOW,
  }).card;
  mapping.recoverInterrupted({ colleagueId: 'col1', now: NOW + 20 });
  assert.equal(mapping.getCard(progress.id).state, 'interrupted');
  assert.equal(mapping.getCard(progress.id).writeUncertain, true);
  assert.equal(mapping.getRun(runProgress.run.id).state, 'interrupted');
  assert.equal(mapping.getRun(runProgress.run.id).deliveryUnknown, false);
  assert.equal(mapping.getCard(finalCard.id).state, 'delivery_unknown');
  assert.equal(mapping.getRun(runFinal.run.id).deliveryUnknown, true);
  assert.equal(mapping.getRun(runFollow.run.id).deliveryUnknown, true);
  assert.equal(mapping.getCard(follow.id).state, 'delivery_unknown');
  assert.equal(mapping.getCard(follow.id).messageState, 'unknown');
});

test('purge scrubs content then releases unknown mapping only after retention, never active runs', () => {
  const { mapping } = setup();
  const run = start(mapping, { triggerMessageId: 'feishu:om_purge', state: 'finalizing' });
  const card = createProgress(mapping, run);
  mapping.markCardSent(card.id, { messageId: 'feishu:om_purge_card', now: NOW });
  mapping.beginFinalWrite(card.id, { token: 'f', now: NOW });
  mapping.settleFinalWrite(card.id, { token: 'f', outcome: 'unknown', now: NOW + 1 });
  mapping.updateRun(run.run.id, { state: 'failed', answerExcerpt: '一段答案摘要', finishedAt: NOW + 1 }, NOW + 1);

  const cutoff = NOW + 7 * DAY;
  const first = mapping.purge(cutoff, NOW + 8 * DAY);
  assert.equal(first.scrubbedCards, 1);
  assert.equal(first.scrubbedRuns, 1);
  assert.equal(first.deletedCards, 0, 'unknown card protection row must survive cutoff');
  const scrubbed = mapping.getCard(card.id);
  assert.equal(scrubbed.requestExcerpt, null);
  assert.equal(scrubbed.answerExcerpt, null);
  assert.equal(mapping.getRun(run.run.id).requestExcerpt, null);

  const second = mapping.purge(cutoff, NOW + 31 * DAY);
  assert.equal(second.deletedCards, 1);
  assert.equal(mapping.getCard(card.id), null);

  // Active run/card is never scrubbed or deleted.
  const activeRun = start(mapping, { triggerMessageId: 'feishu:om_active', state: 'running' });
  const activeCard = createProgress(mapping, activeRun);
  mapping.markCardSent(activeCard.id, { messageId: 'feishu:om_active_card', now: NOW });
  mapping.purge(NOW + 7 * DAY, NOW + 60 * DAY);
  assert.ok(mapping.getCard(activeCard.id));
  assert.equal(mapping.getCard(activeCard.id).requestExcerpt !== null, true);
});

test('cardkit cards persist monotonic sequence and streaming close state', () => {
  const { mapping } = setup();
  const run = start(mapping);
  const card = createProgress(mapping, run, { mode: 'cardkit', kind: 'progress', cardkitCardId: 'cardkit_1' });
  assert.equal(card.cardkitSequence, 0);
  assert.equal(card.streamingClosed, false);
  mapping.updateCard(card.id, { cardkitSequence: 3 }, NOW);
  mapping.updateCard(card.id, { cardkitSequence: 2 }, NOW);
  assert.equal(mapping.getCard(card.id).cardkitSequence, 3, 'sequence 单调递增');
  assert.equal(mapping.listOpenCardkitCards('col1').length, 1);
  mapping.updateCard(card.id, { streamingClosed: true, cardkitSequence: 4 }, NOW);
  assert.equal(mapping.getCard(card.id).streamingClosed, true);
  assert.equal(mapping.getCard(card.id).cardkitSequence, 4);
  mapping.updateCard(card.id, { streamingClosed: false }, NOW);
  assert.equal(mapping.getCard(card.id).streamingClosed, true, '关闭标记不回退');
  assert.equal(mapping.listOpenCardkitCards('col1').length, 0);
});

test('cardkit sequence allocation increments atomically across mapping instances', () => {
  const { db, mapping } = setup();
  const run = start(mapping);
  const card = createProgress(mapping, run, { mode: 'cardkit', kind: 'progress', cardkitCardId: 'cardkit_atomic' });
  const other = new ReplyMapping({ db, now: () => NOW, logger: { warn() {} } });
  assert.equal(mapping.allocateCardkitSequence(card.id, NOW), 1);
  assert.equal(other.allocateCardkitSequence(card.id, NOW), 2);
  mapping.updateCard(card.id, { cardkitSequence: 1 }, NOW);
  assert.equal(mapping.getCard(card.id).cardkitSequence, 2, '旧序号不能回退已分配的值');
  assert.equal(mapping.allocateCardkitSequence(card.id, NOW), 3);
  const patchCard = createProgress(mapping, start(mapping, { triggerMessageId: 'feishu:om_patch' }), { mode: 'patch' });
  assert.equal(mapping.allocateCardkitSequence(patchCard.id, NOW), null);
});

test('run claims are exclusive until lease expiry and startup recovery clears them', () => {
  const { mapping } = setup();
  const run = start(mapping, { state: 'preparing' });
  const first = mapping.claimRun(run.run.id, { ownerId: 'owner-1', leaseMs: 10_000, now: NOW });
  assert.equal(first.claimed, true);
  assert.equal(mapping.getRun(run.run.id).ownerId, 'owner-1');
  assert.equal(mapping.getRun(run.run.id).claimToken, first.token);
  assert.equal(mapping.getRun(run.run.id).leaseUntil, NOW + 10_000);
  const second = mapping.claimRun(run.run.id, { ownerId: 'owner-2', leaseMs: 10_000, now: NOW + 1000 });
  assert.equal(second.claimed, false);
  assert.equal(mapping.renewRunLease(run.run.id, 'wrong-token', { leaseMs: 10_000, now: NOW + 1000 }), false);
  assert.equal(mapping.renewRunLease(run.run.id, first.token, { leaseMs: 10_000, now: NOW + 5000 }), true);
  assert.equal(mapping.getRun(run.run.id).leaseUntil, NOW + 15_000);
  const afterExpiry = mapping.claimRun(run.run.id, { ownerId: 'owner-2', leaseMs: 10_000, now: NOW + 15_000 });
  assert.equal(afterExpiry.claimed, true);
  assert.equal(mapping.releaseRunClaim(run.run.id, first.token), false, '旧 token 不能释放新占用');
  assert.equal(mapping.releaseRunClaim(run.run.id, afterExpiry.token, { now: NOW + 16_000 }), true);
  assert.equal(mapping.getRun(run.run.id).claimToken, null);

  const claimed = mapping.claimRun(run.run.id, { ownerId: 'owner-3', leaseMs: 10_000, now: NOW + 20_000 });
  assert.equal(claimed.claimed, true);
  mapping.recoverInterrupted({ now: NOW + 21_000 });
  const recovered = mapping.getRun(run.run.id);
  assert.equal(recovered.state, 'interrupted');
  assert.equal(recovered.claimToken, null);
  assert.equal(recovered.leaseUntil, null);
});

test('runs with a persisted stop request recover as cancelled', () => {
  const { mapping } = setup();
  const run = start(mapping, { state: 'running' });
  assert.equal(mapping.requestRunStop(run.run.id, { reason: 'user_interrupt', now: NOW + 1000 }), true);
  const stopped = mapping.getRun(run.run.id);
  assert.equal(stopped.stopRequestedAt, NOW + 1000);
  assert.equal(stopped.stopReason, 'user_interrupt');
  mapping.recoverInterrupted({ now: NOW + 2000 });
  const recovered = mapping.getRun(run.run.id);
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.interruptReason, 'user_interrupt');
  assert.equal(recovered.finishedAt, NOW + 2000);
});
