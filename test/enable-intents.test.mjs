import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { EnableIntentLedger, ENABLE_INTENT_TTL_MS } from '../src/host/enable-intents.js';

test('enable intents dedupe active intents per chat and track completion, compensation and cancel', () => {
  const db = new DatabaseSync(':memory:');
  const ledger = new EnableIntentLedger({ db, colleagueId: 'c1', now: () => 1000 });
  const first = ledger.begin({
    chatId: 'feishu:oc_g', policy: 'self', addedBy: 'ou_a', appId: 'cli_x', triggerMessageId: 'feishu:om_1', now: 1000,
  });
  assert.equal(first.created, true);
  assert.equal(first.intent.status, 'pending');
  assert.equal(first.intent.verifyDeadline, 1000 + ENABLE_INTENT_TTL_MS);
  const duplicate = ledger.begin({ chatId: 'feishu:oc_g', policy: 'auto', now: 1100 });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.intent.intentId, first.intent.intentId);
  const other = ledger.begin({ chatId: 'feishu:oc_other', policy: 'auto', now: 1100 });
  assert.equal(other.created, true);
  assert.equal(ledger.listActive('feishu:oc_g').length, 1);
  assert.equal(ledger.listActive().length, 2);
  assert.equal(ledger.complete({ intentId: first.intent.intentId, boundAuthEpoch: 4, now: 1200 }), true);
  assert.equal(ledger.get(first.intent.intentId).status, 'completed');
  assert.equal(ledger.get(first.intent.intentId).boundAuthEpoch, 4);
  assert.equal(ledger.complete({ intentId: first.intent.intentId, boundAuthEpoch: 5, now: 1300 }), false);
  assert.equal(ledger.markCompensation({ intentId: other.intent.intentId, reason: 'disk full', now: 1400 }), true);
  assert.equal(ledger.get(other.intent.intentId).status, 'compensation_pending');
  assert.equal(ledger.listActive('feishu:oc_other').length, 1);
  assert.equal(ledger.cancel({ intentId: other.intent.intentId, reason: 'compensation_resolved', now: 1500 }), true);
  assert.equal(ledger.get(other.intent.intentId).status, 'cancelled');
  assert.equal(ledger.listActive().length, 0);
  assert.equal(ledger.listRecent(10).length, 2);
});
