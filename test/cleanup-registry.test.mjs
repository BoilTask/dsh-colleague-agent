import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CleanupRegistry, CleanupRegistryError, configFingerprint } from '../src/host/cleanup-registry.js';

const NOW = 1_800_000_000_000;

test('cleanup registry records delete lifecycle and commit markers atomically', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-cleanup-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new CleanupRegistry({ dataDir, now: () => NOW });
  await registry.load();
  assert.deepEqual(registry.list(), []);
  const entry = await registry.beginDelete({
    colleagueId: 'colleague-1', appId: 'cli_x', brand: 'feishu', credentialRef: 'REF',
    identityEpoch: 3, configFingerprintBefore: 'before', dbInstanceId: 'db-1', deletingLifecycleEpoch: 2, retentionDays: 7,
  });
  assert.equal(entry.status, 'preparing');
  assert.equal(entry.identity_epoch_at_delete, 3);
  assert.equal(entry.retain_until, NOW + 7 * 24 * 60 * 60 * 1000);
  assert.equal(registry.get(entry.changeId).db_instance_id, 'db-1');
  await registry.markCommitted(entry.changeId, { configFingerprintAfter: 'absent' });
  await registry.markCleaning(entry.changeId);
  assert.equal(registry.get(entry.changeId).status, 'cleaning');
  await registry.markFinished(entry.changeId);
  const finished = registry.get(entry.changeId);
  assert.equal(finished.status, 'finished');
  assert.equal(finished.config_fingerprint_after, 'absent');
  assert.ok(finished.finishedAt >= NOW);

  const marker = await registry.writeCommitMarker({
    changeId: entry.changeId, colleagueId: 'colleague-1', dbInstanceId: 'db-1',
    configFingerprintBefore: 'before', configFingerprintAfter: 'absent', deletedAt: NOW,
  });
  assert.equal(marker.changeId, entry.changeId);
  assert.deepEqual(await registry.readCommitMarker(entry.changeId), marker);
  assert.equal(await registry.readCommitMarker('missing'), null);

  const reloaded = new CleanupRegistry({ dataDir, now: () => NOW });
  await reloaded.load();
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.list()[0].status, 'finished');
  await reloaded.remove(entry.changeId);
  assert.deepEqual(reloaded.list(), []);
  const persisted = JSON.parse(await readFile(path.join(dataDir, 'cleanup-registry.json'), 'utf8'));
  assert.deepEqual(persisted.entries, []);
});

test('cleanup registry rejects corrupt registry or commit markers instead of guessing', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-cleanup-bad-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const registry = new CleanupRegistry({ dataDir, now: () => NOW });
  await registry.load();
  const entry = await registry.beginDelete({ colleagueId: 'c1', retentionDays: 30 });
  await writeFile(path.join(dataDir, 'cleanup-registry.json'), '{broken', 'utf8');
  const broken = new CleanupRegistry({ dataDir, now: () => NOW });
  await assert.rejects(() => broken.load(), CleanupRegistryError);
  await writeFile(path.join(dataDir, 'cleanup-registry.json'), JSON.stringify({ version: 99, entries: [] }), 'utf8');
  const unsupported = new CleanupRegistry({ dataDir, now: () => NOW });
  await assert.rejects(() => unsupported.load(), /结构非法/);

  await registry.writeCommitMarker({ changeId: entry.changeId, colleagueId: 'c1' });
  await writeFile(path.join(dataDir, 'cleanup-commits', `${entry.changeId}.json`), '{broken', 'utf8');
  await assert.rejects(() => registry.readCommitMarker(entry.changeId), CleanupRegistryError);
  await writeFile(path.join(dataDir, 'cleanup-commits', `${entry.changeId}.json`), JSON.stringify({ changeId: 'other' }), 'utf8');
  await assert.rejects(() => registry.readCommitMarker(entry.changeId), /结构非法/);
});

test('configFingerprint is stable across key order', () => {
  assert.equal(configFingerprint({ a: 1, b: { c: 2, d: [1, 2] } }), configFingerprint({ b: { d: [1, 2], c: 2 }, a: 1 }));
  assert.notEqual(configFingerprint({ a: 1 }), configFingerprint({ a: 2 }));
});
