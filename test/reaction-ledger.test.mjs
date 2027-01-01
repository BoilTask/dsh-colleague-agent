import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ReactionLedger } from '../src/host/reaction-ledger.js';

const NOW = 1_800_000_000_000;

function setup() {
  const db = new DatabaseSync(':memory:');
  const ledger = new ReactionLedger({ db, now: () => NOW, logger: { warn() {} } });
  return { db, ledger };
}

test('reaction ledger records add/active/remove lifecycle', () => {
  const { ledger } = setup();
  const begin = ledger.beginAdd({ colleagueId: 'col1', messageId: 'feishu:om_1', emojiType: 'OnIt', now: NOW });
  assert.equal(begin.add, true);
  assert.equal(begin.row.state, 'add_pending');
  const again = ledger.beginAdd({ colleagueId: 'col1', messageId: 'feishu:om_1', emojiType: 'OnIt', now: NOW });
  assert.equal(again.add, false, '添加中/结果未知的记录不重复添加');
  const active = ledger.markAddSuccess(begin.row.id, { reactionId: 're_1', now: NOW + 1 });
  assert.equal(active.state, 'active');
  assert.equal(active.reactionId, 're_1');
  assert.equal(ledger.beginAdd({ colleagueId: 'col1', messageId: 'feishu:om_1', emojiType: 'OnIt' }).add, false);
  const removing = ledger.beginRemove({ colleagueId: 'col1', reactionId: 're_1', now: NOW + 2 });
  assert.equal(removing.state, 'remove_pending');
  ledger.markRemoved(begin.row.id, { now: NOW + 3 });
  assert.equal(ledger.getByReactionId('col1', 're_1').state, 'removed');
  assert.equal(ledger.listPending('col1').length, 0);
});

test('reaction ledger unknown add is frozen and startup reconcile removes active legacy reactions', async () => {
  const { ledger } = setup();
  const unknown = ledger.beginAdd({ colleagueId: 'col1', messageId: 'feishu:om_u', emojiType: 'OnIt' });
  ledger.markAddFailed(unknown.row.id, { error: 'timeout', unknown: true });
  assert.equal(ledger.getByMessageEmoji('col1', 'feishu:om_u', 'OnIt').state, 'unknown');
  assert.equal(ledger.beginAdd({ colleagueId: 'col1', messageId: 'feishu:om_u', emojiType: 'OnIt' }).add, false, '结果未知后不重新添加');
  assert.equal(ledger.getByMessageEmoji('col1', 'feishu:om_u', 'OnIt').state, 'unknown');

  const active = ledger.beginAdd({ colleagueId: 'col1', messageId: 'feishu:om_a', emojiType: 'OnIt' });
  ledger.markAddSuccess(active.row.id, { reactionId: 're_a' });
  const calls = [];
  const summary = await ledger.reconcile({
    colleagueId: 'col1',
    now: NOW + 10,
    remove: async (colleagueId, messageId, reactionId) => { calls.push([colleagueId, messageId, reactionId]); return { removed: true }; },
  });
  assert.deepEqual(calls, [['col1', 'feishu:om_a', 're_a']]);
  assert.equal(summary.removed, 1);
  assert.equal(summary.lost, 1);
  assert.equal(ledger.getByReactionId('col1', 're_a').state, 'removed');
  assert.equal(ledger.getByMessageEmoji('col1', 'feishu:om_u', 'OnIt').state, 'lost');

  // Removal unknown is retried up to budget and then lost.
  const active2 = ledger.beginAdd({ colleagueId: 'col2', messageId: 'feishu:om_b', emojiType: 'OnIt' });
  ledger.markAddSuccess(active2.row.id, { reactionId: 're_b' });
  for (let i = 0; i < 3; i += 1) {
    await ledger.reconcile({
      colleagueId: 'col2', now: NOW + 20 + i,
      remove: async () => { const error = new Error('timeout'); error.outcome = 'unknown'; throw error; },
    });
  }
  assert.equal(ledger.getByReactionId('col2', 're_b').state, 'lost');
});
