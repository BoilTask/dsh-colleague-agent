import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ChatAuthStore } from '../src/host/chat-auth.js';
import { EnableIntentLedger } from '../src/host/enable-intents.js';

const NOW = 1_800_000_000_000;

test('chat auth tracks allow changes, eligibility windows and trusted member events', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_untracked', createdAt: NOW }).allowed, true);
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_untracked', createdAt: NOW }).reason, 'untracked');

  let result = auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW });
  assert.equal(result.changed, true);
  assert.equal(result.chat.authorized, true);
  assert.equal(result.chat.eligibleFrom, NOW, '首次允许只处理允许之后创建的消息');
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_g', createdAt: NOW - 1000 }).reason, 'before_eligible');
  assert.equal(auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW }).changed, false);

  result = auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: false, now: NOW + 10 });
  assert.equal(result.changed, true);
  assert.equal(result.chat.authorized, false);
  assert.equal(result.chat.authEpoch, 2);
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_g', createdAt: NOW + 20 }).reason, 'unauthorized');

  result = auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW + 20 });
  assert.equal(result.changed, true);
  assert.equal(result.chat.authEpoch, 3);
  assert.equal(result.chat.authorized, true);
  assert.equal(result.chat.eligibleFrom, NOW + 20);
  assert.equal(result.chat.enableEligibleFrom, NOW + 20);
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_g', createdAt: NOW + 19 }).reason, 'before_eligible');
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_g', createdAt: NOW + 20 }).allowed, true);

  result = auth.applyMemberEvent({ chatId: 'feishu:oc_g', kind: 'bot_removed', eventTime: NOW + 100, now: NOW + 100 });
  assert.equal(result.applied, true);
  assert.equal(result.chat.inGroup, false);
  assert.equal(result.chat.authorized, false);
  assert.equal(result.chat.authEpoch, 4);
  assert.equal(result.chat.memberVersion, 2);
  assert.equal(result.chat.memberOrderBoundaryAt, NOW + 100);
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_g', createdAt: NOW + 200 }).reason, 'unauthorized');

  result = auth.applyMemberEvent({ chatId: 'feishu:oc_g', kind: 'bot_added', eventTime: NOW + 100, now: NOW + 150 });
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'out_of_order');
  assert.equal(result.chat.membershipVerificationPending, true);
  assert.equal(result.chat.membershipRequiresNewCycle, true);
  assert.equal(result.chat.membershipVerifyReason, 'event');
  assert.equal(result.chat.membershipVerifyGeneration, 1);
  assert.equal(result.chat.authorized, false);
  assert.ok(result.chat.memberOrderBoundaryAt >= NOW + 150);

  const missing = auth.applyMemberEvent({ chatId: 'feishu:oc_other', kind: 'bot_added', eventTime: null, now: NOW });
  assert.equal(missing.applied, false);
  assert.equal(missing.reason, 'missing_time');
  assert.equal(auth.getChat('feishu:oc_other').authorized, false);

  const audit = auth.completeMembershipAudit({ chatId: 'feishu:oc_g', inGroup: true, now: NOW + 500 });
  assert.equal(audit.changed, true);
  assert.equal(audit.chat.membershipVerificationPending, false);
  assert.equal(audit.chat.membershipRequiresNewCycle, false);
  assert.equal(audit.chat.inGroup, true);
  assert.equal(audit.chat.authorized, true);
  assert.equal(audit.chat.eligibleFrom, NOW + 500);
  assert.equal(audit.chat.membershipLastAuditedAt, NOW + 500);
  assert.equal(audit.chat.membershipAuditNextAt, NOW + 500 + 5 * 60 * 1000);

  const removedAudit = auth.completeMembershipAudit({ chatId: 'feishu:oc_g', inGroup: false, now: NOW + 1000 });
  assert.equal(removedAudit.chat.inGroup, false);
  assert.equal(removedAudit.chat.authorized, false);
  assert.equal(removedAudit.chat.eligibleFrom, 0);
});

test('routine audit keeps authorization while event-triggered verification stays fail-closed', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW });
  const audited = auth.beginMembershipAudit({ chatId: 'feishu:oc_g', now: NOW });
  assert.equal(audited.membershipVerificationPending, false);
  assert.equal(audited.membershipVerifyReason, null);
  assert.equal(audited.authorized, true, '例行审计不临时撤权');

  auth.applyMemberEvent({ chatId: 'feishu:oc_g', kind: 'bot_removed', eventTime: NOW + 100, now: NOW + 100 });
  const outOfOrder = auth.applyMemberEvent({ chatId: 'feishu:oc_g', kind: 'bot_added', eventTime: NOW + 50, now: NOW + 200 });
  assert.equal(outOfOrder.applied, false);
  assert.equal(outOfOrder.chat.membershipVerificationPending, true);
  assert.equal(outOfOrder.chat.membershipRequiresNewCycle, true);
  assert.equal(outOfOrder.chat.membershipVerifyReason, 'event');
  assert.equal(outOfOrder.chat.authorized, false);

  const added = auth.applyMemberEvent({ chatId: 'feishu:oc_g', kind: 'bot_added', eventTime: NOW + 300, now: NOW + 300 });
  assert.equal(added.applied, true);
  assert.equal(added.chat.membershipVerificationPending, true);
  assert.equal(added.chat.authorized, false, '待事件核验期间不恢复授权');
  auth.beginMembershipAudit({ chatId: 'feishu:oc_g', now: NOW + 301 });
  assert.equal(auth.getChat('feishu:oc_g').authorized, false);
});

test('membership audit candidates schedule by next audit time and failures back off', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW });
  assert.deepEqual(auth.listMembershipCandidates({ now: NOW }).map((chat) => chat.chatId), ['feishu:oc_g']);
  const began = auth.beginMembershipAudit({ chatId: 'feishu:oc_g', now: NOW });
  assert.equal(began.membershipVerificationPending, false);
  assert.equal(began.authorized, true);
  assert.equal(began.membershipVerifyReason, null);
  assert.equal(auth.listMembershipCandidates({ now: NOW + 1 }).length, 1);

  const failed = auth.failMembershipAudit({ chatId: 'feishu:oc_g', now: NOW + 10 });
  assert.equal(failed.failures, 1);
  assert.equal(failed.backoff, 30_000);
  assert.equal(failed.chat.authorized, true, '核验失败保留原有授权');
  assert.equal(failed.chat.membershipVerificationPending, false);
  assert.equal(failed.chat.membershipAuditNextAt, NOW + 10 + 30_000);
  assert.equal(failed.chat.membershipVerifyGeneration, began.membershipVerifyGeneration);
  assert.deepEqual(auth.listMembershipCandidates({ now: NOW + 10 + 29_999 }), []);
  assert.equal(auth.listMembershipCandidates({ now: NOW + 10 + 30_000 }).length, 1);
  assert.equal(auth.failMembershipAudit({ chatId: 'feishu:oc_g', now: NOW + 40_000 }).backoff, 120_000);
  assert.equal(auth.failMembershipAudit({ chatId: 'feishu:oc_g', now: NOW + 200_000 }).backoff, 600_000);

  const completed = auth.completeMembershipAudit({ chatId: 'feishu:oc_g', inGroup: true, now: NOW + 900_000 });
  assert.equal(completed.chat.membershipAuditFailures, 0);
  assert.equal(completed.chat.membershipAuditNextAt, NOW + 900_000 + 5 * 60 * 1000);
  assert.equal(completed.chat.authorized, true);
  assert.equal(auth.listMembershipCandidates({ now: NOW + 900_000 + 5 * 60 * 1000 - 1 }).length, 0);
  assert.equal(auth.listMembershipCandidates({ now: NOW + 900_000 + 5 * 60 * 1000 }).length, 1);
});

test('failed routine audit keeps authorization while a definitive negative result revokes it', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW });
  for (let i = 0; i < 3; i += 1) {
    auth.beginMembershipAudit({ chatId: 'feishu:oc_g', now: NOW + i });
    const failed = auth.failMembershipAudit({ chatId: 'feishu:oc_g', now: NOW + i });
    assert.equal(failed.chat.authorized, true);
    assert.equal(failed.chat.membershipVerificationPending, false);
  }
  assert.equal(auth.getChat('feishu:oc_g').membershipAuditFailures, 3);

  const removed = auth.completeMembershipAudit({ chatId: 'feishu:oc_g', inGroup: false, now: NOW + 1000 });
  assert.equal(removed.chat.inGroup, false);
  assert.equal(removed.chat.authorized, false);
  assert.equal(removed.chat.eligibleFrom, 0);
  assert.equal(removed.chat.membershipAuditFailures, 0);
});

test('legacy routine audit pending rows recover authorization without a successful verification', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW });
  const markLegacy = () => db.prepare(`
    UPDATE chat_auth
    SET membership_verification_pending = 1, membership_verify_reason = 'audit',
        membership_requires_new_cycle = 0, authorized = 0, in_group = 1
    WHERE chat_id = 'feishu:oc_g'
  `).run();

  markLegacy();
  assert.equal(auth.recoverRoutineAudits({ now: NOW + 10 }), 1);
  let row = auth.getChat('feishu:oc_g');
  assert.equal(row.membershipVerificationPending, false);
  assert.equal(row.membershipVerifyReason, null);
  assert.equal(row.authorized, true);

  markLegacy();
  const failed = auth.failMembershipAudit({ chatId: 'feishu:oc_g', now: NOW + 20 });
  assert.equal(failed.chat.membershipVerificationPending, false);
  assert.equal(failed.chat.authorized, true);
  assert.equal(failed.chat.membershipAuditFailures, 1);
});

test('member event without trusted time fails closed and requires a new cycle', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW });
  const result = auth.applyMemberEvent({ chatId: 'feishu:oc_g', kind: 'bot_added', eventTime: null, now: NOW + 10 });
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'missing_time');
  assert.equal(result.chat.membershipVerificationPending, true);
  assert.equal(result.chat.membershipRequiresNewCycle, true);
  assert.equal(result.chat.membershipVerifyReason, 'event');
  assert.equal(result.chat.authorized, false);
  assert.equal(result.chat.membershipVerifyGeneration, 1);
  assert.equal(result.chat.membershipAuditNextAt, null);
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_g', createdAt: NOW + 20 }).reason, 'membership_pending');
  const audit = auth.completeMembershipAudit({ chatId: 'feishu:oc_g', inGroup: true, now: NOW + 30 });
  assert.equal(audit.chat.authorized, true);
  assert.equal(audit.chat.membershipVerificationPending, false);
});

test('only the completed enable trigger message may cross the eligible window of its own enable cycle', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  const intents = new EnableIntentLedger({ db, colleagueId: 'c1', now: () => NOW });
  const chatId = 'feishu:oc_new';
  const enabled = auth.setAllowedConfig({ chatId, allowed: true, now: NOW }).chat;
  const begun = intents.begin({ chatId, policy: 'self', addedBy: 'ou_adder', triggerMessageId: 'feishu:om_trigger', now: NOW + 50 });
  intents.complete({ intentId: begun.intent.intentId, boundAuthEpoch: enabled.authEpoch, now: NOW + 50 });

  const createdBeforeEnable = NOW - 1000;
  assert.equal(auth.checkEligibility({ chatId, createdAt: createdBeforeEnable, messageId: 'feishu:om_trigger' }).reason, 'enable_trigger');
  assert.equal(auth.checkEligibility({ chatId, createdAt: createdBeforeEnable }).reason, 'before_eligible');
  assert.equal(auth.checkEligibility({ chatId, createdAt: createdBeforeEnable, messageId: 'feishu:om_other' }).reason, 'before_eligible');

  const otherChat = 'feishu:oc_other';
  auth.setAllowedConfig({ chatId: otherChat, allowed: true, now: NOW });
  assert.equal(auth.checkEligibility({ chatId: otherChat, createdAt: createdBeforeEnable, messageId: 'feishu:om_trigger' }).reason, 'before_eligible');

  const cancelledChat = 'feishu:oc_cancelled';
  auth.setAllowedConfig({ chatId: cancelledChat, allowed: true, now: NOW });
  const cancelled = intents.begin({ chatId: cancelledChat, policy: 'self', addedBy: 'ou_adder', triggerMessageId: 'feishu:om_cancel', now: NOW + 50 });
  intents.cancel({ intentId: cancelled.intent.intentId, reason: 'expired', now: NOW + 60 });
  assert.equal(auth.checkEligibility({ chatId: cancelledChat, createdAt: createdBeforeEnable, messageId: 'feishu:om_cancel' }).reason, 'before_eligible');

  const staleChat = 'feishu:oc_stale';
  const staleEnabled = auth.setAllowedConfig({ chatId: staleChat, allowed: true, now: NOW }).chat;
  const stale = intents.begin({ chatId: staleChat, policy: 'self', addedBy: 'ou_adder', triggerMessageId: 'feishu:om_stale', now: NOW + 50 });
  intents.complete({ intentId: stale.intent.intentId, boundAuthEpoch: staleEnabled.authEpoch - 1, now: NOW + 50 });
  assert.equal(auth.checkEligibility({ chatId: staleChat, createdAt: createdBeforeEnable, messageId: 'feishu:om_stale' }).reason, 'before_eligible');

  auth.setAllowedConfig({ chatId, allowed: false, now: NOW + 100 });
  auth.setAllowedConfig({ chatId, allowed: true, now: NOW + 200 });
  assert.equal(auth.checkEligibility({ chatId, createdAt: createdBeforeEnable, messageId: 'feishu:om_trigger' }).reason, 'before_eligible', '重新允许后旧启用周期的触发消息不再放行');
});

test('missing enable intent table keeps the eligibility window closed', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  auth.setAllowedConfig({ chatId: 'feishu:oc_g', allowed: true, now: NOW });
  assert.equal(auth.checkEligibility({ chatId: 'feishu:oc_g', createdAt: NOW - 1, messageId: 'feishu:om_trigger' }).reason, 'before_eligible');
});
