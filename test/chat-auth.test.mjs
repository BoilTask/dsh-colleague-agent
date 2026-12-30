import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ChatAuthStore } from '../src/host/chat-auth.js';

const NOW = 1_800_000_000_000;

test('chat auth tracks allow changes, eligibility windows and trusted member events', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  assert.equal(auth.checkEligibility({ chatId: 'oc_untracked', createdAt: NOW }).allowed, true);
  assert.equal(auth.checkEligibility({ chatId: 'oc_untracked', createdAt: NOW }).reason, 'untracked');

  let result = auth.setAllowedConfig({ chatId: 'oc_g', allowed: true, now: NOW });
  assert.equal(result.changed, true);
  assert.equal(result.chat.authorized, true);
  assert.equal(result.chat.eligibleFrom, 0, '首次允许保留历史补读资格');
  assert.equal(auth.checkEligibility({ chatId: 'oc_g', createdAt: NOW - 1000 }).allowed, true);
  assert.equal(auth.setAllowedConfig({ chatId: 'oc_g', allowed: true, now: NOW }).changed, false);

  result = auth.setAllowedConfig({ chatId: 'oc_g', allowed: false, now: NOW + 10 });
  assert.equal(result.changed, true);
  assert.equal(result.chat.authorized, false);
  assert.equal(result.chat.authEpoch, 2);
  assert.equal(auth.checkEligibility({ chatId: 'oc_g', createdAt: NOW + 20 }).reason, 'unauthorized');

  result = auth.setAllowedConfig({ chatId: 'oc_g', allowed: true, now: NOW + 20 });
  assert.equal(result.changed, true);
  assert.equal(result.chat.authEpoch, 3);
  assert.equal(result.chat.authorized, true);
  assert.equal(result.chat.eligibleFrom, NOW + 20);
  assert.equal(result.chat.enableEligibleFrom, NOW + 20);
  assert.equal(auth.checkEligibility({ chatId: 'oc_g', createdAt: NOW + 19 }).reason, 'before_eligible');
  assert.equal(auth.checkEligibility({ chatId: 'oc_g', createdAt: NOW + 20 }).allowed, true);

  result = auth.applyMemberEvent({ chatId: 'oc_g', kind: 'bot_removed', eventTime: NOW + 100, now: NOW + 100 });
  assert.equal(result.applied, true);
  assert.equal(result.chat.inGroup, false);
  assert.equal(result.chat.authorized, false);
  assert.equal(result.chat.authEpoch, 4);
  assert.equal(result.chat.memberVersion, 2);
  assert.equal(result.chat.memberOrderBoundaryAt, NOW + 100);
  assert.equal(auth.checkEligibility({ chatId: 'oc_g', createdAt: NOW + 200 }).reason, 'unauthorized');

  result = auth.applyMemberEvent({ chatId: 'oc_g', kind: 'bot_added', eventTime: NOW + 100, now: NOW + 150 });
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'out_of_order');
  assert.equal(result.chat.membershipVerificationPending, true);
  assert.equal(result.chat.membershipRequiresNewCycle, true);
  assert.equal(result.chat.membershipVerifyReason, 'event');
  assert.equal(result.chat.membershipVerifyGeneration, 1);
  assert.equal(result.chat.authorized, false);
  assert.ok(result.chat.memberOrderBoundaryAt >= NOW + 150);

  const missing = auth.applyMemberEvent({ chatId: 'oc_other', kind: 'bot_added', eventTime: null, now: NOW });
  assert.equal(missing.applied, false);
  assert.equal(missing.reason, 'missing_time');
  assert.equal(auth.getChat('oc_other').authorized, false);

  const audit = auth.completeMembershipAudit({ chatId: 'oc_g', inGroup: true, now: NOW + 500 });
  assert.equal(audit.changed, true);
  assert.equal(audit.chat.membershipVerificationPending, false);
  assert.equal(audit.chat.membershipRequiresNewCycle, false);
  assert.equal(audit.chat.inGroup, true);
  assert.equal(audit.chat.authorized, true);
  assert.equal(audit.chat.eligibleFrom, NOW + 500);
  assert.equal(audit.chat.membershipLastAuditedAt, NOW + 500);
  assert.equal(audit.chat.membershipAuditNextAt, NOW + 500 + 5 * 60 * 1000);

  const removedAudit = auth.completeMembershipAudit({ chatId: 'oc_g', inGroup: false, now: NOW + 1000 });
  assert.equal(removedAudit.chat.inGroup, false);
  assert.equal(removedAudit.chat.authorized, false);
  assert.equal(removedAudit.chat.eligibleFrom, 0);
});

test('chat auth keeps pending verification across direct member events until audit completes', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new ChatAuthStore({ db, colleagueId: 'c1', now: () => NOW });
  auth.setAllowedConfig({ chatId: 'oc_g', allowed: true, now: NOW });
  auth.beginMembershipAudit({ chatId: 'oc_g', now: NOW });
  const pending = auth.getChat('oc_g');
  assert.equal(pending.membershipVerificationPending, true);
  assert.equal(pending.authorized, false);
  assert.equal(pending.membershipVerifyReason, 'audit');
  assert.equal(pending.membershipRequiresNewCycle, false);

  const added = auth.applyMemberEvent({ chatId: 'oc_g', kind: 'bot_added', eventTime: NOW + 10, now: NOW + 10 });
  assert.equal(added.applied, true);
  assert.equal(added.chat.inGroup, true);
  assert.equal(added.chat.membershipVerificationPending, true);
  assert.equal(added.chat.authorized, false, '待核验期间不恢复授权');
});
