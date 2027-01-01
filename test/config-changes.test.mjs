import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ConfigChangeLedger } from '../src/host/config-changes.js';

test('config change ledger keeps a single pending change and refuses overwrite', () => {
  const db = new DatabaseSync(':memory:');
  const ledger = new ConfigChangeLedger({ db, colleagueId: 'c1', now: () => 1000 });
  assert.equal(ledger.getPending(), null);
  const pending = ledger.begin({
    scope: 'group',
    chatId: 'feishu:oc_g',
    oldFingerprint: 'old',
    newFingerprint: 'new',
    operation: { chatId: 'feishu:oc_g', oldAllowed: false },
    targetAuthEpoch: 3,
    eligibleFrom: 1000,
  });
  assert.equal(pending.changeId.length > 0, true);
  assert.equal(pending.operation.oldAllowed, false);
  assert.equal(pending.targetAuthEpoch, 3);
  assert.equal(ledger.getPending().changeId, pending.changeId);
  assert.throws(() => ledger.begin({ scope: 'group', oldFingerprint: 'x', newFingerprint: 'y' }), /已存在未解析/);
  assert.equal(ledger.confirm(pending.changeId), true);
  assert.equal(ledger.getPending(), null);
  const second = ledger.begin({ scope: 'group', oldFingerprint: 'a', newFingerprint: 'b' });
  assert.equal(ledger.cancel(second.changeId), true);
  assert.equal(ledger.getPending(), null);
});
