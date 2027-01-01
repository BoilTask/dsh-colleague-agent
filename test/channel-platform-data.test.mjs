import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openColleagueStore } from '../src/host/sqlite.js';

function message(overrides = {}) {
  return {
    messageId: 'feishu:om_f1',
    platform: 'feishu',
    chatId: 'feishu:chat-1',
    chatType: 'group',
    senderId: 'ou_user1',
    senderType: 'user',
    msgType: 'text',
    contentText: 'hello',
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('messages and memories keep platform metadata and local memory is platform-scoped', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-platform-data-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const store = openColleagueStore({ dbPath });
  t.after(async () => {
    try { store.close(); } catch { /* already closed */ }
    await rm(dir, { recursive: true, force: true });
  });

  store.recordInboundMessage(message());
  store.recordInboundMessage(message({ messageId: 'qq:om_1', platform: 'qq', chatId: 'qq:chat-1', contentText: 'qq hello' }));
  assert.equal(store.getMessage('feishu:om_f1').platform, 'feishu');
  assert.equal(store.getMessage('qq:om_1').platform, 'qq');
  assert.equal(store.getMessage('qq:om_1').chatId, 'qq:chat-1');

  const feishuLocal = store.createMemory({
    chatId: 'feishu:chat-1',
    platform: 'feishu',
    scope: 'local',
    content: 'alpha 偏好',
  });
  const qqLocal = store.createMemory({
    chatId: 'qq:chat-1',
    platform: 'qq',
    scope: 'local',
    content: 'beta 偏好',
  });
  const qqColleague = store.createMemory({
    chatId: 'qq:chat-1',
    platform: 'qq',
    scope: 'colleague',
    content: 'gamma 决定',
  });
  assert.equal(feishuLocal.platform, 'feishu');
  assert.equal(qqLocal.platform, 'qq');
  assert.equal(qqColleague.platform, 'qq');

  const terms = ['偏好', '决定'];
  const feishuIds = store.searchMemories({
    chatId: 'feishu:chat-1',
    platform: 'feishu',
    terms,
    includeCrossChat: true,
  }).map((entry) => entry.id);
  assert.ok(feishuIds.includes(feishuLocal.id));
  assert.equal(feishuIds.includes(qqLocal.id), false);
  assert.ok(feishuIds.includes(qqColleague.id));

  const qqIds = store.searchMemories({
    chatId: 'qq:chat-1',
    platform: 'qq',
    terms,
    includeCrossChat: true,
  }).map((entry) => entry.id);
  assert.ok(qqIds.includes(qqLocal.id));
  assert.equal(qqIds.includes(feishuLocal.id), false);
  assert.ok(qqIds.includes(qqColleague.id));
});

test('databases without platform columns migrate to schema 35 and default old rows to feishu', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-platform-migration-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let store = openColleagueStore({ dbPath });
  store.recordInboundMessage(message({ messageId: 'feishu:om_old', contentText: 'old message' }));
  const oldMemory = store.createMemory({
    chatId: 'feishu:chat-old',
    scope: 'local',
    content: 'old memory',
  });
  store.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec('ALTER TABLE messages DROP COLUMN platform');
  raw.exec('ALTER TABLE memories DROP COLUMN platform');
  raw.exec('PRAGMA user_version = 33');
  raw.close();

  store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    const messageColumns = store.db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    const memoryColumns = store.db.prepare('PRAGMA table_info(memories)').all().map((row) => row.name);
    assert.ok(messageColumns.includes('platform'));
    assert.ok(memoryColumns.includes('platform'));
    assert.equal(store.getMessage('feishu:om_old').platform, 'feishu');
    assert.equal(store.getMemory(oldMemory.id).platform, 'feishu');
    assert.deepEqual(
      store.searchMemories({ chatId: 'feishu:chat-old', terms: ['old'], includeCrossChat: false }).map((entry) => entry.id),
      [oldMemory.id],
    );
  } finally {
    store.close();
  }
});
