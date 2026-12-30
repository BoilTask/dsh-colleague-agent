import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CredentialRetirementLedger } from '../src/host/credential-retirements.js';

test('credential retirement ledger keeps the earliest deadline and backs off after failures', () => {
  const db = new DatabaseSync(':memory:');
  const ledger = new CredentialRetirementLedger({ db, now: () => 1000 });
  ledger.record({ colleagueId: 'c1', ref: 'R1', reason: 'old', retireAfter: 5000, now: 1000 });
  ledger.record({ colleagueId: 'c1', ref: 'R1', reason: 'unactivated_new', retireAfter: 9000, now: 1100 });
  ledger.record({ colleagueId: 'c1', ref: '', retireAfter: 100, now: 1000 });
  const pending = ledger.listPending('c1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].retire_after, 5000, '保留较早的退役期限');
  assert.equal(pending[0].reason, 'unactivated_new');
  assert.deepEqual(ledger.listDue({ colleagueId: 'c1', now: 4999 }), []);
  assert.equal(ledger.listDue({ colleagueId: 'c1', now: 5000 }).length, 1);
  assert.equal(ledger.listDue({ now: 5000 }).length, 1);

  ledger.markFailed({ colleagueId: 'c1', ref: 'R1', error: 'boom', now: 5000 });
  const failed = ledger.listPending('c1')[0];
  assert.equal(failed.attempts, 1);
  assert.equal(failed.last_error, 'boom');
  assert.equal(failed.retire_after, 5000 + 60 * 60 * 1000);
  assert.deepEqual(ledger.listDue({ colleagueId: 'c1', now: 5000 + 60 * 60 * 1000 - 1 }), []);

  ledger.markRetired({ colleagueId: 'c1', ref: 'R1' });
  assert.deepEqual(ledger.listPending('c1'), []);
  assert.deepEqual(ledger.listDue({ now: 10_000_000 }), []);
});
