import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AttachmentUploadLedger } from '../src/host/attachment-uploads.js';

test('attachment upload ledger reuses keys per content, colleague and file type', () => {
  const db = new DatabaseSync(':memory:');
  const ledger = new AttachmentUploadLedger({ db, now: () => 1000 });
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream' }), null);
  ledger.record({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', uploadKey: 'file_1', name: 'a.txt' });
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream' }).uploadKey, 'file_1');
  assert.equal(ledger.find({ colleagueId: 'c2', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream' }), null);
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 11, fileType: 'stream' }), null);
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'mp4' }), null);
  ledger.record({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', uploadKey: 'file_2', name: 'a.txt' });
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream' }).uploadKey, 'file_2');
  ledger.touch({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', now: 5000 });
  assert.equal(ledger.purgeOlderThan(4000), 0);
  assert.equal(ledger.purgeOlderThan(6000), 1);
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream' }), null);
  assert.equal(ledger.record({ colleagueId: 'c1', kind: 'file', sha256: 'x', size: 1, uploadKey: '' }), null);
});

test('attachment upload ledger expires stale keys, rejects filename mismatch and supports invalidation', () => {
  const db = new DatabaseSync(':memory:');
  const ledger = new AttachmentUploadLedger({ db, now: () => 1000 });
  ledger.record({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', uploadKey: 'file_1', name: 'a.txt', now: 1000 });
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', name: 'a.txt', now: 1000 }).uploadKey, 'file_1');
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', name: 'b.txt', now: 1000 }), null, '文件名不同不复用');
  const ttl = 7 * 24 * 60 * 60 * 1000;
  assert.ok(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', name: 'a.txt', now: 1000 + ttl - 1 }));
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', name: 'a.txt', now: 1000 + ttl }), null, '过期缓存不复用');
  assert.equal(ledger.remove({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream' }), true);
  assert.equal(ledger.find({ colleagueId: 'c1', kind: 'file', sha256: 'abc', size: 10, fileType: 'stream', name: 'a.txt', now: 1000 }), null);
});
