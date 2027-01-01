import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { copyFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listMigrationBackups, openColleagueStore, pruneExpiredBackups } from '../src/host/sqlite.js';

function inbound(overrides = {}) {
  return {
    eventId: 'evt_message_1',
    messageId: 'feishu:om_message_1',
    chatId: 'feishu:oc_group1',
    chatType: 'group',
    senderId: 'ou_alice',
    senderType: 'user',
    senderName: 'Alice',
    msgType: 'text',
    contentText: '部署窗口定在周四下午，发布负责人是小王。',
    rawContent: JSON.stringify({ text: '部署窗口定在周四下午，发布负责人是小王。' }),
    mentions: [],
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

async function withStore(t, { now = () => 1_700_000_000_500 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-test-'));
  const dbPath = path.join(dir, 'colleague', 'state.sqlite');
  const store = openColleagueStore({ dbPath, now });
  t.after(async () => {
    try {
      store.close();
    } catch {
      // Already closed by the test.
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { store, dir, dbPath };
}

test('SQLite 同步落盘仅由测试入口关闭，未设置环境变量时保持默认 FULL', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'state.sqlite');
  const previous = process.env.DSH_TEST_SQLITE_SYNCHRONOUS;
  try {
    process.env.DSH_TEST_SQLITE_SYNCHRONOUS = 'OFF';
    const testStore = openColleagueStore({ dbPath });
    assert.equal(testStore.db.prepare('PRAGMA synchronous').get().synchronous, 0);
    testStore.close();
    delete process.env.DSH_TEST_SQLITE_SYNCHRONOUS;
    const defaultStore = openColleagueStore({ dbPath });
    assert.equal(defaultStore.db.prepare('PRAGMA synchronous').get().synchronous, 2);
    defaultStore.close();
  } finally {
    if (previous === undefined) delete process.env.DSH_TEST_SQLITE_SYNCHRONOUS;
    else process.env.DSH_TEST_SQLITE_SYNCHRONOUS = previous;
  }
});

test('recordInboundMessage deduplicates by event and message id and keeps recency ordering', async (t) => {
  const { store } = await withStore(t);
  assert.deepEqual(store.recordInboundMessage(inbound()), { inserted: true });
  assert.deepEqual(store.recordInboundMessage(inbound()), { inserted: false, reason: 'duplicate_event' });
  assert.deepEqual(store.recordInboundMessage(inbound({ eventId: 'evt_another' })), {
    inserted: false,
    reason: 'duplicate_message',
  });
  assert.equal(store.recordInboundMessage(inbound({
    eventId: 'evt_message_2',
    messageId: 'feishu:om_message_2',
    contentText: '第二条消息：周五复盘。',
    createdAt: 1_700_000_010_000,
    senderName: null,
  })).inserted, true);
  const recent = store.listRecentMessages(5);
  assert.deepEqual(recent.map((entry) => entry.messageId), ['feishu:om_message_2', 'feishu:om_message_1']);
  assert.equal(recent[1].contentText, '部署窗口定在周四下午，发布负责人是小王。');
  assert.equal(recent[1].mentionsJson, '[]');
  assert.equal(recent[1].deleted, false);
  assert.throws(() => store.recordInboundMessage(inbound({ messageId: '', eventId: 'evt_bad' })), /messageId/);
});

test('recordInboundMessage persists parsed mentions and mentionedAccount', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_mention_1',
    contentText: '@_user_1 这个怎么处理',
    mentions: [
      { id: 'ou_bob', key: '@_user_1', name: 'Bob' },
      { id: 'ou_bot', key: '@_user_2', name: '小同' },
    ],
    mentionedAccount: true,
  }));
  const stored = store.getMessage('feishu:om_mention_1');
  assert.deepEqual(stored.mentions, [
    { id: 'ou_bob', key: '@_user_1', name: 'Bob' },
    { id: 'ou_bot', key: '@_user_2', name: '小同' },
  ]);
  assert.equal(stored.mentionedAccount, true);
  const plain = inbound({ eventId: 'evt_message_2', messageId: 'feishu:om_plain_2', mentionedAccount: false });
  store.recordInboundMessage(plain);
  assert.deepEqual(store.getMessage('feishu:om_plain_2').mentions, []);
  assert.equal(store.getMessage('feishu:om_plain_2').mentionedAccount, false);
});

test('FTS5 trigram search finds Chinese substrings and short queries fall back safely', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound());
  store.recordInboundMessage(inbound({
    eventId: 'evt_message_2',
    messageId: 'feishu:om_message_2',
    contentText: '发布清单包含回滚步骤和联系人。',
    createdAt: 1_700_000_001_000,
  }));
  assert.deepEqual(store.searchMessages('部署窗口').map((entry) => entry.messageId), ['feishu:om_message_1']);
  assert.deepEqual(store.searchMessages('部署').map((entry) => entry.messageId), ['feishu:om_message_1']);
  assert.deepEqual(store.searchMessages('回滚步骤').map((entry) => entry.messageId), ['feishu:om_message_2']);
  assert.deepEqual(store.searchMessages('"不存在" OR *'), []);
  assert.deepEqual(store.searchMessages('   '), []);
  assert.deepEqual(store.searchMessages('%'), []);
});

test('markMessageDeleted hides messages from listings and full-text search', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound());
  assert.equal(store.markMessageDeleted('feishu:om_message_1'), true);
  assert.equal(store.markMessageDeleted('feishu:om_missing'), false);
  assert.equal(store.getMessage('feishu:om_message_1').deleted, true);
  assert.deepEqual(store.listRecentMessages(5), []);
  assert.deepEqual(store.searchMessages('部署窗口'), []);
  assert.equal(store.markMessageDeleted('feishu:om_message_1'), true);
});

test('pending groups, simple event dedupe and outbox state machine work', async (t) => {
  const { store } = await withStore(t);
  assert.equal(store.recordSimpleEvent({ eventId: 'evt_recall_1', kind: 'recall', messageId: 'feishu:om_message_1' }), true);
  assert.equal(store.recordSimpleEvent({ eventId: 'evt_recall_1', kind: 'recall', messageId: 'feishu:om_message_1' }), false);

  store.recordPendingGroup('feishu:oc_group1');
  store.recordPendingGroup('feishu:oc_group1');
  store.recordPendingGroup('feishu:oc_group2');
  assert.deepEqual(store.listPendingGroups().map((group) => group.chatId).sort(), ['feishu:oc_group1', 'feishu:oc_group2']);
  store.recordPendingGroup('feishu:oc_group1', { addedBy: 'ou_adder' });
  assert.equal(store.getPendingGroup('feishu:oc_group1').addedBy, 'ou_adder');
  store.recordPendingGroup('feishu:oc_group1');
  assert.equal(store.getPendingGroup('feishu:oc_group1').addedBy, 'ou_adder');
  store.recordPendingGroup('feishu:oc_group1', { addedBy: 'ou_new_adder' });
  assert.equal(store.getPendingGroup('feishu:oc_group1').addedBy, 'ou_new_adder');
  assert.equal(store.listPendingGroups().find((group) => group.chatId === 'feishu:oc_group1').addedBy, 'ou_new_adder');
  assert.equal(store.getPendingGroup('feishu:oc_missing'), null);
  assert.equal(store.deletePendingGroup('feishu:oc_group1'), true);
  assert.equal(store.deletePendingGroup('feishu:oc_group1'), false);
  assert.deepEqual(store.listPendingGroups().map((group) => group.chatId), ['feishu:oc_group2']);

  const first = store.createOutboxIntent({
    dedupeKey: 'diagnostic-echo:feishu:om_message_1',
    chatId: 'feishu:oc_group1',
    replyToMessageId: 'feishu:om_message_1',
    text: '回声',
  });
  assert.equal(first.created, true);
  assert.equal(first.entry.status, 'pending');
  const duplicate = store.createOutboxIntent({
    dedupeKey: 'diagnostic-echo:feishu:om_message_1',
    chatId: 'feishu:oc_group1',
    replyToMessageId: 'feishu:om_message_1',
    text: '另一条不应覆盖',
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.entry.id, first.entry.id);
  assert.equal(duplicate.entry.text, '回声');

  const sending = store.updateOutboxStatus(first.entry.id, 'sending');
  assert.equal(sending.status, 'sending');
  assert.equal(sending.attempt, 1);
  const sent = store.updateOutboxStatus(first.entry.id, 'sent', { providerMessageId: 'feishu:om_reply_1' });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.providerMessageId, 'feishu:om_reply_1');
  assert.equal(sent.attempt, 1);
  const finalized = store.updateOutboxStatus(first.entry.id, 'sent', { text: '最终回答' });
  assert.equal(finalized.text, '最终回答');
  assert.equal(finalized.providerMessageId, 'feishu:om_reply_1');

  const second = store.createOutboxIntent({ dedupeKey: 'second', chatId: 'feishu:oc_group1', text: '第二条' });
  const unknown = store.updateOutboxStatus(second.entry.id, 'unknown', { error: '网络超时' });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.lastError, '网络超时');
  assert.equal(store.listOutbox().length, 2);
  assert.throws(() => store.updateOutboxStatus(second.entry.id, 'invented'), /未知的出站状态/);
  assert.throws(() => store.updateOutboxStatus(999999, 'sent'), /找不到出站记录/);
});

test('agent outbox records dedupe, status transitions and lookup', async (t) => {
  const { store } = await withStore(t);
  const first = store.createAgentOutboxIntent({
    dedupeKey: 'agent:job-1',
    chatId: 'feishu:oc_group1',
    msgType: 'card',
    content: '{"schema":"2.0"}',
    attribution: 'Lead Agent',
    origin: 'agent:lead-1',
  });
  assert.equal(first.created, true);
  assert.equal(first.entry.status, 'pending');
  assert.equal(first.entry.msgType, 'card');
  assert.equal(first.entry.attribution, 'Lead Agent');
  assert.equal(first.entry.origin, 'agent:lead-1');

  const duplicate = store.createAgentOutboxIntent({
    dedupeKey: 'agent:job-1',
    chatId: 'feishu:oc_group1',
    msgType: 'text',
    content: '另一条不应覆盖',
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.entry.id, first.entry.id);
  assert.equal(duplicate.entry.content, '{"schema":"2.0"}');

  const sending = store.updateAgentOutboxStatus(first.entry.id, 'sending');
  assert.equal(sending.status, 'sending');
  assert.equal(sending.attempt, 1);
  const sent = store.updateAgentOutboxStatus(first.entry.id, 'sent', { providerMessageId: 'feishu:om_card_1' });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.providerMessageId, 'feishu:om_card_1');
  assert.equal(store.getAgentOutboxByDedupeKey('agent:job-1').providerMessageId, 'feishu:om_card_1');
  assert.equal(store.listAgentOutbox().length, 1);

  assert.throws(
    () => store.createAgentOutboxIntent({ dedupeKey: '', chatId: 'feishu:oc_group1', msgType: 'text', content: 'x' }),
    /dedupeKey/,
  );
  assert.throws(() => store.updateAgentOutboxStatus(first.entry.id, 'invented'), /未知的出站状态/);
  assert.throws(() => store.updateAgentOutboxStatus(999999, 'sent'), /找不到 Agent 代发记录/);
});

test('database survives reopen and rejects use after close', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-reopen-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const first = openColleagueStore({ dbPath });
  first.recordInboundMessage(inbound());
  first.close();
  first.close();
  assert.throws(() => first.listRecentMessages(1), /数据库已关闭/);

  const second = openColleagueStore({ dbPath });
  try {
    assert.equal(second.getMessage('feishu:om_message_1').deleted, false);
    assert.deepEqual(second.searchMessages('部署窗口').map((entry) => entry.messageId), ['feishu:om_message_1']);
  } finally {
    second.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('listRecentChatMessages scopes to one chat, excludes deleted and returns oldest first', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({ eventId: 'evt_1', messageId: 'feishu:om_1', chatId: 'feishu:oc_a', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({ eventId: 'evt_2', messageId: 'feishu:om_2', chatId: 'feishu:oc_b', createdAt: 2_000 }));
  store.recordInboundMessage(inbound({ eventId: 'evt_3', messageId: 'feishu:om_3', chatId: 'feishu:oc_a', createdAt: 3_000 }));
  store.recordInboundMessage(inbound({ eventId: 'evt_4', messageId: 'feishu:om_4', chatId: 'feishu:oc_a', createdAt: 4_000 }));
  assert.deepEqual(store.listRecentChatMessages('feishu:oc_a', 20).map((entry) => entry.messageId), ['feishu:om_1', 'feishu:om_3', 'feishu:om_4']);
  assert.deepEqual(store.listRecentChatMessages('feishu:oc_a', 2).map((entry) => entry.messageId), ['feishu:om_3', 'feishu:om_4']);
  store.markMessageDeleted('feishu:om_3');
  assert.deepEqual(store.listRecentChatMessages('feishu:oc_a', 20).map((entry) => entry.messageId), ['feishu:om_1', 'feishu:om_4']);
  assert.deepEqual(store.listRecentChatMessages('feishu:oc_none', 20), []);
  assert.throws(() => store.listRecentChatMessages('', 20), /chatId/);
});

test('listSentOutbox returns only sent non-empty replies for one chat in oldest-first order', async (t) => {
  const { store } = await withStore(t);
  const first = store.createOutboxIntent({ dedupeKey: 'reply:1', chatId: 'feishu:oc_a', text: '早先的回复' }).entry;
  store.updateOutboxStatus(first.id, 'sending');
  store.updateOutboxStatus(first.id, 'sent', { providerMessageId: 'feishu:om_reply_1' });
  store.createOutboxIntent({ dedupeKey: 'pending:1', chatId: 'feishu:oc_a', text: '还在排队' });
  const otherChat = store.createOutboxIntent({ dedupeKey: 'reply:2', chatId: 'feishu:oc_b', text: '另一个群' }).entry;
  store.updateOutboxStatus(otherChat.id, 'sending');
  store.updateOutboxStatus(otherChat.id, 'sent', { providerMessageId: 'feishu:om_reply_2' });
  const later = store.createOutboxIntent({ dedupeKey: 'reply:4', chatId: 'feishu:oc_a', text: '后面的回复' }).entry;
  store.updateOutboxStatus(later.id, 'sending');
  store.updateOutboxStatus(later.id, 'sent', { providerMessageId: 'feishu:om_reply_4' });
  assert.deepEqual(store.listSentOutbox('feishu:oc_a', 10).map((entry) => entry.text), ['早先的回复', '后面的回复']);
  assert.deepEqual(store.listSentOutbox('feishu:oc_a', 1).map((entry) => entry.text), ['后面的回复']);
  assert.deepEqual(store.listSentOutbox('feishu:oc_none', 10), []);
  assert.throws(() => store.listSentOutbox('', 10), /chatId/);
});

test('agent session mappings upsert, delete and survive reopen', async (t) => {
  const { store, dbPath } = await withStore(t);
  assert.equal(store.getAgentSession('colleague-1:feishu:oc_g1'), null);
  store.setAgentSession('colleague-1:feishu:oc_g1', 'session-a');
  assert.equal(store.getAgentSession('colleague-1:feishu:oc_g1'), 'session-a');
  store.setAgentSession('colleague-1:feishu:oc_g1', 'session-b');
  assert.equal(store.getAgentSession('colleague-1:feishu:oc_g1'), 'session-b');
  assert.equal(store.deleteAgentSession('colleague-1:feishu:oc_g1'), true);
  assert.equal(store.deleteAgentSession('colleague-1:feishu:oc_g1'), false);
  assert.equal(store.getAgentSession('colleague-1:feishu:oc_g1'), null);
  assert.throws(() => store.setAgentSession('', 'x'), /sessionKey/);
  assert.throws(() => store.setAgentSession('k', ''), /sessionId/);
  store.setAgentSession('colleague-1:feishu:oc_g2', 'session-c');
  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.getAgentSession('colleague-1:feishu:oc_g2'), 'session-c');
  } finally {
    reopened.close();
  }
});

test('conversation session lookup matches across workspaces and isolates topics', async (t) => {
  const { store } = await withStore(t);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_g1'), false);
  store.setAgentSession('colleague-1:feishu:oc_g1:ws-ss', 'session-1');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_g1'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_g2'), false);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_g1', 'thread-a'), false);
  store.setAgentSession('colleague-1:feishu:oc_g1:ws-ss:thread:feishu:thread-a', 'session-2');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_g1', 'thread-a'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_g1', 'thread-b'), false);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_g1'), true);
  store.setAgentSession('colleague-1:feishu:oc_other:thread:feishu:thread-a', 'session-3');
  store.setAgentSession('colleague-1:feishu:oc_other', 'session-4');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_other'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_other', 'thread-a'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_other', 'thread-b'), false);
  store.setAgentSession('colleague-1:feishu:oc_legacy', 'session-5');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_legacy'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_legacy', 'thread-z'), false);
  store.setAgentSession('colleague-1:feishu:oc_legacy:thread:feishu:thread-z', 'session-6');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'feishu:oc_legacy', 'thread-z'), true);
  assert.throws(() => store.hasAgentSessionForConversation('', 'feishu:oc_g1'), /colleagueId/);
  assert.throws(() => store.hasAgentSessionForConversation('colleague-1', ''), /chatId/);
});

test('a version 1 database migrates in place and gains agent_sessions', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY)');
  raw.exec('PRAGMA user_version = 1');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.getAgentSession('colleague-1:feishu:oc_g1'), null);
    store.setAgentSession('colleague-1:feishu:oc_g1', 'session-migrated');
    assert.equal(store.getAgentSession('colleague-1:feishu:oc_g1'), 'session-migrated');
    assert.deepEqual(store.listRecentChatMessages('feishu:oc_g1'), []);
  } finally {
    store.close();
  }
});

test('migration backups are recorded in a manifest and pruned after retention', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-backup-manifest-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY)');
  raw.exec('PRAGMA user_version = 1');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  store.close();
  const backupPath = `${dbPath}.v1.bak`;
  assert.equal(existsSync(backupPath), true);
  const backups = listMigrationBackups(dbPath);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].backupPath, backupPath);
  assert.equal(backups[0].sourceVersion, 1);
  assert.ok(backups[0].targetVersion >= 31);
  assert.equal(backups[0].expiresAt - backups[0].createdAt, 14 * 24 * 60 * 60 * 1000);
  assert.equal(pruneExpiredBackups(dbPath, { now: backups[0].expiresAt - 1 }), 0);
  assert.equal(existsSync(backupPath), true);
  assert.equal(pruneExpiredBackups(dbPath, { now: backups[0].expiresAt }), 1);
  assert.equal(existsSync(backupPath), false);
  assert.deepEqual(listMigrationBackups(dbPath), []);
});

test('rollback drill restores the pre-migration backup to a usable old-version database', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-rollback-drill-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY, note TEXT)');
  raw.exec("INSERT INTO legacy_marker(id, note) VALUES (1, 'before')");
  raw.exec('PRAGMA user_version = 1');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  store.close();
  const backupPath = `${dbPath}.v1.bak`;
  assert.equal(existsSync(backupPath), true);
  const drillPath = path.join(dir, 'rollback-drill.sqlite');
  copyFileSync(backupPath, drillPath);
  const restored = new DatabaseSync(drillPath, { readOnly: true });
  try {
    assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(restored.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.deepEqual(restored.prepare('SELECT id, note FROM legacy_marker').all().map((row) => ({ ...row })), [{ id: 1, note: 'before' }]);
  } finally {
    restored.close();
  }
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.ok(reopened.db.prepare('PRAGMA user_version').get().user_version >= 31);
  } finally {
    reopened.close();
  }
});

test('startup outbox reconciliation marks in-flight sends unknown without resending', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-outbox-reconcile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'state.sqlite');
  let store = openColleagueStore({ dbPath });
  const pending = store.createOutboxIntent({ dedupeKey: 'k1', chatId: 'feishu:oc_g1', text: 'a' });
  store.updateOutboxStatus(pending.entry.id, 'sending');
  const sent = store.createOutboxIntent({ dedupeKey: 'k2', chatId: 'feishu:oc_g1', text: 'b' });
  store.updateOutboxStatus(sent.entry.id, 'sending');
  store.updateOutboxStatus(sent.entry.id, 'sent', { providerMessageId: 'feishu:om_1' });
  const agent = store.createAgentOutboxIntent({ dedupeKey: 'a1', chatId: 'feishu:oc_g1', msgType: 'text', content: 'x' });
  store.updateAgentOutboxStatus(agent.entry.id, 'sending');
  const key = 'reply:colleague-1:feishu:oc_g1:feishu:om_9:v1';
  assert.equal(store.claimAnswer(key, 'feishu:oc_g1').claimed, true);
  store.close();

  store = openColleagueStore({ dbPath });
  try {
    const result = store.reconcileOutboxOnStartup({ now: 5000 });
    assert.equal(result.outbox, 2, 'sending 普通出站与回答认领行转未知');
    assert.equal(result.agentOutbox, 1);
    const rows = store.listOutbox(100);
    assert.equal(rows.find((row) => row.dedupeKey === 'k1').status, 'unknown');
    assert.equal(rows.find((row) => row.dedupeKey === 'k2').status, 'sent');
    assert.equal(rows.find((row) => row.dedupeKey === `${key}:answered`).status, 'unknown');
    assert.equal(store.getAnswerState(key).status, 'unknown');
    assert.equal(store.getAnswerState(key).deliveryStateValid, true);
    assert.equal(store.claimAnswer(key, 'feishu:oc_g1').claimed, false);
    assert.equal(store.claimAnswer(key, 'feishu:oc_g1').reason, 'unknown');
    assert.equal(store.listAgentOutbox(10)[0].status, 'unknown');
    assert.equal(store.reconcileOutboxOnStartup({ now: 6000 }).outbox, 0);
  } finally {
    store.close();
  }
});

test('a version 2 database migrates pending_groups to store the operator who added the bot', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v2-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE pending_groups (chat_id TEXT PRIMARY KEY, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL)');
  raw.exec('PRAGMA user_version = 2');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    store.recordPendingGroup('feishu:oc_migrated', { addedBy: 'ou_adder' });
    const pending = store.getPendingGroup('feishu:oc_migrated');
    assert.equal(pending.addedBy, 'ou_adder');
    assert.equal(store.listPendingGroups()[0].addedBy, 'ou_adder');
  } finally {
    store.close();
  }
});

test('gate decisions are recorded with bot thread state and queryable per chat', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_000_700 });
  store.recordGateDecision({
    chatId: 'feishu:oc_g1',
    messageIds: ['feishu:om_1'],
    reply: false,
    confidence: 0.2,
    reason: '没在问它',
    closeBotThread: false,
    botThreadClosed: false,
    degraded: true,
  });
  store.recordGateDecision({
    chatId: 'feishu:oc_g1',
    messageIds: ['feishu:om_2'],
    reply: true,
    confidence: 0.9,
    reason: '新话题',
    closeBotThread: true,
    botThreadClosed: true,
  });
  store.recordGateDecision({
    chatId: 'feishu:oc_g2',
    messageIds: ['feishu:om_3'],
    reply: false,
    confidence: 0.8,
    reason: '旧话题',
    closeBotThread: true,
    botThreadClosed: true,
  });
  const recent = store.listRecentGateDecisions('feishu:oc_g1', 5);
  assert.equal(recent.length, 2);
  assert.deepEqual(recent[0], {
    id: 2,
    chatId: 'feishu:oc_g1',
    messageIds: ['feishu:om_2'],
    reply: true,
    confidence: 0.9,
    reason: '新话题',
    closeBotThread: true,
    botThreadClosed: true,
    degraded: false,
    createdAt: 1_700_000_000_700,
  });
  assert.equal(recent[1].degraded, true);
  assert.equal(store.listRecentGateDecisions('feishu:oc_g2')[0].reason, '旧话题');
  assert.equal(store.listRecentGateDecisions(null, 10).length, 3);
});

test('searchMessagesInChat and listThreadMessages stay within one chat and skip deleted messages', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({ eventId: 'e1', messageId: 'feishu:om_a1', chatId: 'feishu:oc_a', contentText: '部署窗口定在周四下午', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e2', messageId: 'feishu:om_b1', chatId: 'feishu:oc_b', contentText: '部署窗口定在周四下午', createdAt: 1_100 }));
  store.recordInboundMessage(inbound({ eventId: 'e3', messageId: 'feishu:om_a2', chatId: 'feishu:oc_a', contentText: '回滚步骤见文档', createdAt: 1_200, threadId: 'feishu:omt_1', rootId: 'feishu:om_root' }));
  store.recordInboundMessage(inbound({ eventId: 'e4', messageId: 'feishu:om_a3', chatId: 'feishu:oc_a', contentText: '部署窗口改到周五', createdAt: 1_300 }));
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', '部署窗口').map((entry) => entry.messageId).sort(), ['feishu:om_a1', 'feishu:om_a3']);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_b', '部署窗口').map((entry) => entry.messageId), ['feishu:om_b1']);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', '回滚').map((entry) => entry.messageId), ['feishu:om_a2']);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', '不存在'), []);
  store.markMessageDeleted('feishu:om_a1');
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', '部署窗口').map((entry) => entry.messageId), ['feishu:om_a3']);
  assert.deepEqual(store.listThreadMessages('feishu:oc_a', { threadId: 'feishu:omt_1', limit: 10 }).map((entry) => entry.messageId), ['feishu:om_a2']);
  assert.deepEqual(store.listThreadMessages('feishu:oc_b', { rootId: 'feishu:om_root' }), []);
  assert.deepEqual(store.listThreadMessages('feishu:oc_a', {}), []);
  store.markMessageDeleted('feishu:om_a2');
  assert.deepEqual(store.listThreadMessages('feishu:oc_a', { rootId: 'feishu:om_root' }), []);
});

test('searchMessagesInChat accepts recall terms and ranks by matched keywords then recency', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({ eventId: 'e1', messageId: 'feishu:om_exact', chatId: 'feishu:oc_a', contentText: '部署窗口定在周四下午', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e2', messageId: 'feishu:om_one', chatId: 'feishu:oc_a', contentText: '部署脚本已经更新', createdAt: 2_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e3', messageId: 'feishu:om_newer', chatId: 'feishu:oc_a', contentText: '部署相关说明', createdAt: 3_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e4', messageId: 'feishu:om_other_chat', chatId: 'feishu:oc_b', contentText: '部署窗口定在周四下午', createdAt: 4_000 }));
  assert.deepEqual(
    store.searchMessagesInChat('feishu:oc_a', ['部署', '窗口', '周四'], 5).map((entry) => entry.messageId),
    ['feishu:om_exact', 'feishu:om_newer', 'feishu:om_one'],
  );
  assert.deepEqual(
    store.searchMessagesInChat('feishu:oc_a', ['部署'], 2).map((entry) => entry.messageId),
    ['feishu:om_newer', 'feishu:om_one'],
  );
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', ['   ', ''], 5), []);
});

test('chat workspace state persists, can be deleted and is scoped per colleague', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_900 });
  assert.equal(store.getChatWorkspace('colleague-1:feishu:oc_g1'), null);
  store.setChatWorkspace('colleague-1:feishu:oc_g1', 'ws-a', 'ws-a');
  store.setChatWorkspace('colleague-1:feishu:oc_g2', 'ws-b', 'ws-a');
  store.setChatWorkspace('colleague-2:feishu:oc_g1', 'ws-c', 'ws-c');
  assert.deepEqual(store.getChatWorkspace('colleague-1:feishu:oc_g1'), {
    workspaceId: 'ws-a',
    configBinding: 'ws-a',
    updatedAt: 1_700_000_000_900,
  });
  store.setChatWorkspace('colleague-1:feishu:oc_g1', 'ws-b', 'ws-a');
  assert.equal(store.getChatWorkspace('colleague-1:feishu:oc_g1').workspaceId, 'ws-b');
  assert.equal(store.deleteChatWorkspace('colleague-1:feishu:oc_g2'), true);
  assert.equal(store.deleteChatWorkspace('colleague-1:feishu:oc_g2'), false);
  assert.equal(store.clearColleagueChatWorkspaces('colleague-1'), 1);
  assert.equal(store.getChatWorkspace('colleague-1:feishu:oc_g1'), null);
  assert.equal(store.getChatWorkspace('colleague-2:feishu:oc_g1').workspaceId, 'ws-c');
  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.getChatWorkspace('colleague-2:feishu:oc_g1').workspaceId, 'ws-c');
  } finally {
    reopened.close();
  }
});

test('reply send counters and pending approvals persist across reopen', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_000 });
  store.recordReplySent('colleague-1', 'feishu:oc_g1', 1_700_000_000_000);
  store.recordReplySent('colleague-1', 'feishu:oc_g1', 1_700_000_010_000);
  store.recordReplySent('colleague-2', 'feishu:oc_g1', 1_700_000_020_000);
  assert.deepEqual(store.listReplySentTimes('colleague-1', 'feishu:oc_g1', 1_700_000_005_000), [1_700_000_010_000]);
  assert.deepEqual(store.listReplySentTimes('colleague-1', 'feishu:oc_g1', 0), [1_700_000_000_000, 1_700_000_010_000]);

  const approval = {
    id: 'approval-1',
    code: 'ABCDEF',
    colleagueId: 'colleague-1',
    colleagueLabel: '小同',
    chatId: 'feishu:oc_g1',
    replyToMessageId: 'feishu:om_1',
    replyInThread: true,
    requesterName: 'Alice',
    toolName: 'pwsh',
    argsSummary: '命令：npm test',
    reason: '运行命令',
    authorizedIds: new Set(['ou_alice']),
    authorizedPeople: [{ id: 'ou_alice', name: 'Alice' }],
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_120_000,
    messageId: 'feishu:om_card_1',
  };
  store.savePendingApproval(approval);
  assert.equal(store.listPendingApprovals('colleague-1').length, 1);
  assert.equal(store.listPendingApprovals('colleague-1')[0].authorizedIds[0], 'ou_alice');
  assert.equal(store.listPendingApprovals('colleague-2').length, 0);
  store.close();

  const reopened = openColleagueStore({ dbPath });
  try {
    assert.deepEqual(reopened.listReplySentTimes('colleague-1', 'feishu:oc_g1', 0), [1_700_000_000_000, 1_700_000_010_000]);
    assert.equal(reopened.listPendingApprovals('colleague-1')[0].id, 'approval-1');
    assert.equal(reopened.deletePendingApproval('approval-1'), true);
    assert.equal(reopened.deletePendingApproval('approval-1'), false);
    assert.deepEqual(reopened.listPendingApprovals('colleague-1'), []);
    reopened.recordReplySent('colleague-1', 'feishu:oc_g1', 1_700_100_000_000);
    assert.deepEqual(reopened.listReplySentTimes('colleague-1', 'feishu:oc_g1', 0), [1_700_100_000_000]);
  } finally {
    reopened.close();
  }
});

test('reply guard events persist deferrals and suppressions per chat', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_000 });
  const firstId = store.recordReplyGuardEvent({
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_g1',
    messageIds: ['feishu:om_1', 'feishu:om_2'],
    reason: 'min_interval',
    action: 'deferred',
    retryAt: 1_700_000_030_000,
  });
  store.recordReplyGuardEvent({
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_g2',
    messageIds: ['feishu:om_3'],
    reason: 'hourly_limit',
    action: 'suppressed',
  });
  assert.equal(firstId, 1);
  assert.deepEqual(store.listRecentGuardEvents('feishu:oc_g1', 10), [{
    id: 1,
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_g1',
    messageIds: ['feishu:om_1', 'feishu:om_2'],
    reason: 'min_interval',
    action: 'deferred',
    retryAt: 1_700_000_030_000,
    createdAt: 1_700_000_000_000,
  }]);
  assert.equal(store.listRecentGuardEvents('feishu:oc_g2')[0].retryAt, null);
  assert.equal(store.listRecentGuardEvents(null, 10).length, 2);
  assert.throws(() => store.recordReplyGuardEvent({
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_g1',
    messageIds: [],
    reason: 'min_interval',
    action: '',
  }), /guardEvent.action/);
  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.listRecentGuardEvents(null, 10).length, 2);
  } finally {
    reopened.close();
  }
});

test('a version 6 database migrates in place and gains reply_guard_events', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v6-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY)');
  raw.exec('PRAGMA user_version = 6');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    store.recordReplyGuardEvent({
      colleagueId: 'colleague-1',
      chatId: 'feishu:oc_g1',
      messageIds: ['feishu:om_1'],
      reason: 'min_interval',
      action: 'deferred',
      retryAt: 1_700_000_030_000,
    });
    assert.equal(store.listRecentGuardEvents('feishu:oc_g1')[0].action, 'deferred');
  } finally {
    store.close();
  }
});

test('colleague memories are shared across chats while local memories stay in their source chat', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_100_000 });
  const colleagueMemory = store.createMemory({
    chatId: 'feishu:oc_a',
    content: '项目发布窗口是周四下午',
    kind: 'decision',
    sourceMessageIds: ['feishu:om_a1', 'feishu:om_a1', ''],
  });
  assert.match(colleagueMemory.id, /^mem_/);
  assert.equal(colleagueMemory.scope, 'colleague');
  assert.equal(colleagueMemory.shareStatus, 'none');
  assert.deepEqual(colleagueMemory.sourceMessageIds, ['feishu:om_a1']);
  const localOnly = store.createMemory({ id: 'mem_local', chatId: 'feishu:oc_a', content: '只在本群的发布窗口备注', scope: 'local' });
  assert.equal(localOnly.scope, 'local');
  assert.deepEqual(store.searchMemories({ chatId: 'feishu:oc_b', terms: ['发布窗口'] }).map((entry) => entry.id), [colleagueMemory.id]);
  assert.deepEqual(
    store.searchMemories({ chatId: 'feishu:oc_a', terms: ['发布窗口'] }).map((entry) => entry.id).sort(),
    [colleagueMemory.id, 'mem_local'].sort(),
  );
  const candidate = store.createMemory({
    id: 'mem_candidate',
    chatId: 'feishu:oc_a',
    content: '团队周会定在周一上午',
    shareStatus: 'candidate',
  });
  assert.equal(candidate.shareStatus, 'candidate');
  assert.equal(candidate.scope, 'colleague');
  assert.deepEqual(store.searchMemories({ chatId: 'feishu:oc_a', terms: ['团队周会'] }).map((entry) => entry.id), ['mem_candidate']);
  assert.deepEqual(store.searchMemories({ chatId: 'feishu:oc_b', terms: ['团队周会'] }).map((entry) => entry.id), ['mem_candidate']);
  assert.equal(store.promoteMemory('mem_candidate').scope, 'shared');
  assert.equal(store.getMemory('mem_candidate').shareStatus, 'shared');
  assert.deepEqual(store.searchMemories({ chatId: 'feishu:oc_b', terms: ['团队周会'] }).map((entry) => entry.id), ['mem_candidate']);
  assert.throws(
    () => store.createMemory({ chatId: 'feishu:oc_a', content: '不能公开', scope: 'local', shareStatus: 'candidate' }),
    /只有同事级记忆可以提名公开共享/,
  );
  assert.equal(store.markMemoriesStaleBySource('feishu:om_a1'), 1);
  assert.equal(store.getMemory(colleagueMemory.id).status, 'stale');
  assert.deepEqual(store.searchMemories({ chatId: 'feishu:oc_b', terms: ['发布窗口'] }), []);
  store.createMemory({ id: 'mem_c2', chatId: 'feishu:oc_a', content: '可共享的偏好', shareStatus: 'candidate' });
  const rejected = store.rejectMemoryCandidate('mem_c2');
  assert.equal(rejected.shareStatus, 'none');
  assert.equal(rejected.scope, 'colleague');
  assert.equal(store.rejectMemoryCandidate('mem_c2'), null);
  const updated = store.updateMemory(colleagueMemory.id, { content: '项目发布窗口改到周五上午', status: 'active' });
  assert.equal(updated.content, '项目发布窗口改到周五上午');
  assert.equal(updated.status, 'active');
  assert.equal(updated.kind, 'decision');
  assert.equal(store.demoteMemory('mem_candidate').scope, 'colleague');
  assert.equal(store.listMemories({ chatId: 'feishu:oc_a', scope: 'local' }).length, 1);
  assert.equal(store.listMemories({ chatId: 'feishu:oc_a', scope: 'colleague' }).length, 3);
  assert.equal(store.updateMemory('mem_local', { scope: 'colleague' }).scope, 'colleague');
  assert.equal(store.updateMemory('mem_local', { scope: 'shared' }).scope, 'shared');
  assert.equal(store.updateMemory('mem_local', { scope: 'local' }).scope, 'local');
  assert.equal(store.updateMemory('mem_local', { scope: 'local' }).shareStatus, 'none');
  store.saveChatSummary({ chatId: 'feishu:oc_a', summary: '本群讨论过发布窗口与周会' });
  store.saveChatSummary({ chatId: 'feishu:oc_b', summary: '另一个群讨论过发布窗口排期' });
  const summaries = store.searchChatSummaries({ terms: ['发布窗口'] });
  assert.equal(summaries.length, 2);
  assert.equal(summaries.every((summary) => summary.status === 'active'), true);
  store.promoteMemory('mem_candidate');
  const cleared = store.clearChatMemory('feishu:oc_a');
  assert.deepEqual(cleared, { memories: 3, summaries: 1 });
  assert.equal(store.getMemory('mem_local'), null);
  assert.equal(store.getMemory(colleagueMemory.id), null);
  assert.equal(store.getMemory('mem_c2'), null);
  assert.equal(store.getMemory('mem_candidate').scope, 'shared');
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.getChatSummary('feishu:oc_b').summary, '另一个群讨论过发布窗口排期');
  assert.equal(store.deleteMemory('mem_candidate'), true);
  assert.equal(store.getMemory('mem_candidate'), null);
});

test('chat summaries are versioned per chat and conversation stream and can be invalidated', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_200_000 });
  const first = store.saveChatSummary({
    chatId: 'feishu:oc_a',
    summary: '第一版摘要',
    coveredUntilMessageId: 'feishu:om_2',
    coveredUntilCreatedAt: 2000,
    coveredCount: 2,
  });
  assert.equal(first.version, 1);
  const second = store.saveChatSummary({
    chatId: 'feishu:oc_a',
    summary: '第二版摘要',
    coveredUntilMessageId: 'feishu:om_4',
    coveredUntilCreatedAt: 4000,
    coveredCount: 4,
  });
  assert.equal(second.version, 2);
  assert.equal(second.createdAt, first.createdAt);
  const topic = store.saveChatSummary({
    chatId: 'feishu:oc_a',
    threadKey: 'feishu:om_root',
    summary: '话题摘要',
    coveredUntilMessageId: 'feishu:om_t1',
    coveredUntilCreatedAt: 3100,
    coveredCount: 1,
  });
  assert.equal(topic.version, 1);
  assert.equal(store.listChatSummaries('feishu:oc_a').length, 2);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_1', eventId: 'e1', chatId: 'feishu:oc_a', contentText: '第一条', createdAt: 1000 }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_2', eventId: 'e2', chatId: 'feishu:oc_a', contentText: '第二条', createdAt: 2000 }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_3', eventId: 'e3', chatId: 'feishu:oc_a', contentText: '第三条', createdAt: 3000 }));
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_t1',
    eventId: 'e4',
    chatId: 'feishu:oc_a',
    contentText: '话题内消息',
    createdAt: 3100,
    threadId: 'feishu:om_root',
    rootId: 'feishu:om_root',
  }));
  assert.deepEqual(
    store.listMessagesForSummary('feishu:oc_a', { afterCreatedAt: 2000, afterMessageId: 'feishu:om_2' }).map((entry) => entry.messageId),
    ['feishu:om_3', 'feishu:om_t1'],
  );
  assert.deepEqual(
    store.listMessagesForSummary('feishu:oc_a', { threadKey: 'feishu:om_root' }).map((entry) => entry.messageId),
    ['feishu:om_t1'],
  );
  assert.equal(store.markChatSummaryStale('feishu:oc_a'), 2);
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.getChatSummaryState('feishu:oc_a').status, 'stale');
  assert.equal(store.markChatSummaryStale('feishu:oc_a'), 0);
  assert.equal(store.deleteChatSummary('feishu:oc_a'), true);
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.listChatSummaries('feishu:oc_a').length, 1);
});

test('expired message bodies and indexes are purged while metadata stays', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_300_000 });
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_old', eventId: 'e_old', contentText: '旧消息正文', createdAt: 1000 }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_new', eventId: 'e_new', contentText: '新消息正文', createdAt: 9000 }));
  assert.equal(store.purgeExpiredMessages(5000), 1);
  assert.equal(store.purgeExpiredMessages(5000), 0);
  const old = store.getMessage('feishu:om_old');
  assert.equal(old.contentText, null);
  assert.equal(old.rawContent, null);
  assert.equal(old.mentionsJson, '[]', '过期清理同时清空提及名单');
  assert.equal(old.purgedAt, 1_700_000_300_000);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_group1', '旧消息正文'), []);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_group1', '新消息正文').map((entry) => entry.messageId), ['feishu:om_new']);
  assert.deepEqual(store.listChatMessages('feishu:oc_group1').map((entry) => entry.messageId), ['feishu:om_old', 'feishu:om_new']);
  assert.deepEqual(store.getMessagesByIds(['feishu:om_old', 'feishu:om_missing']).map((entry) => entry.messageId), ['feishu:om_old']);
  const refused = store.updateMessageContent('feishu:om_old', { contentText: '回源后的新正文', rawContent: '{}' });
  assert.equal(refused, null);
  assert.equal(store.getMessage('feishu:om_old').contentText, null);
  assert.equal(store.getMessage('feishu:om_old').purgedAt, 1_700_000_300_000);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_group1', '回源后的新正文'), []);
  store.markMessageDeleted('feishu:om_new');
  assert.equal(store.getMessage('feishu:om_new').contentText, null);
  assert.equal(store.getMessage('feishu:om_new').deleted, true);
});

test('a version 7 database migrates in place and gains memory tables and purged_at', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v7-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE messages (message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, created_at INTEGER NOT NULL)');
  raw.exec('PRAGMA user_version = 7');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    const columns = store.db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    assert.ok(columns.includes('purged_at'));
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    const updatedColumns = store.db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    assert.ok(updatedColumns.includes('update_time'));
    assert.ok(updatedColumns.includes('mentioned_account'));
    store.createMemory({ chatId: 'feishu:oc_migrated', content: '迁移后可以写入记忆' });
    store.saveChatSummary({ chatId: 'feishu:oc_migrated', summary: '迁移后可以写入摘要' });
    assert.equal(store.listMemories({ chatId: 'feishu:oc_migrated' }).length, 1);
    assert.equal(store.getChatSummary('feishu:oc_migrated').summary, '迁移后可以写入摘要');
  } finally {
    store.close();
  }
});

test('a version 9 database migrates old memory scopes to colleague and shared', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v9-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const first = openColleagueStore({ dbPath });
  first.createMemory({ id: 'mem_chat', chatId: 'feishu:oc_a', content: '旧本群记忆' });
  first.createMemory({ id: 'mem_global', chatId: 'feishu:oc_a', content: '旧全局记忆', scope: 'shared' });
  first.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec("UPDATE memories SET scope = 'chat', share_status = 'none' WHERE id = 'mem_chat'");
  raw.exec("UPDATE memories SET scope = 'global', share_status = 'shared' WHERE id = 'mem_global'");
  raw.exec('PRAGMA user_version = 9');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    assert.equal(store.getMemory('mem_chat').scope, 'colleague');
    assert.equal(store.getMemory('mem_global').scope, 'shared');
  } finally {
    store.close();
  }
});

test('a version 10 database migrates to session provenance storage', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v10-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE agent_sessions (session_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  raw.exec('PRAGMA user_version = 10');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    assert.equal(store.getSessionProvenance('session-1'), null);
    store.saveSessionProvenance('session-1', { suspiciousSource: true, writtenPaths: ['a'.repeat(64)] });
    assert.equal(store.getSessionProvenance('session-1').suspiciousSource, true);
  } finally {
    store.close();
  }
});

test('session provenance persists across reopen, bounds stored fields, and expires old sessions', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-provenance-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  let store = openColleagueStore({ dbPath, now: () => clock });
  try {
    assert.equal(store.getSessionProvenance('session-1'), null);
    const startedAt = clock - 5000;
    store.saveSessionProvenance('session-1', {
      suspiciousSource: true,
      suspiciousAt: clock - 4000,
      suspiciousReasons: ['pwsh 命令涉及敏感路径或凭据', 'pwsh 命令涉及敏感路径或凭据', '', 42, 'x'.repeat(300)],
      writtenPaths: ['a'.repeat(64), 'a'.repeat(64), '', 42],
      turnWindows: [
        { startedAt, endedAt: startedAt + 1000, hasFileChangingStep: true },
        { startedAt, endedAt: startedAt + 2000, hasFileChangingStep: false },
        { startedAt: 'bad', endedAt: 1 },
      ],
    });
    const saved = store.getSessionProvenance('session-1');
    assert.equal(saved.suspiciousSource, true);
    assert.equal(saved.suspiciousAt, clock - 4000);
    assert.deepEqual(saved.suspiciousReasons, ['pwsh 命令涉及敏感路径或凭据', 'x'.repeat(160)]);
    assert.deepEqual(saved.writtenPaths, ['a'.repeat(64)]);
    assert.deepEqual(saved.turnWindows, [
      { startedAt, endedAt: startedAt + 1000, hasFileChangingStep: true },
      { startedAt, endedAt: startedAt + 2000, hasFileChangingStep: false },
    ]);
    store.close();
    store = openColleagueStore({ dbPath, now: () => clock });
    assert.equal(store.getSessionProvenance('session-1').suspiciousSource, true);

    clock += 30 * 24 * 60 * 60 * 1000 + 1;
    store.saveSessionProvenance('session-2', { suspiciousSource: false });
    assert.equal(store.getSessionProvenance('session-1'), null);
    assert.equal(store.getSessionProvenance('session-2').suspiciousSource, false);
    assert.equal(store.getSessionProvenance('session-2').suspiciousAt, null);
  } finally {
    store.close();
  }
});

test('a version 11 database migrates in place to store suspicious reasons', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v11-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE session_provenance (
    session_id TEXT PRIMARY KEY,
    suspicious_source INTEGER NOT NULL DEFAULT 0,
    suspicious_at INTEGER,
    written_paths TEXT NOT NULL DEFAULT '[]',
    turn_windows TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  )`);
  raw.exec('PRAGMA user_version = 11');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    const columns = store.db.prepare('PRAGMA table_info(session_provenance)').all().map((row) => row.name);
    assert.ok(columns.includes('suspicious_reasons'));
    store.saveSessionProvenance('session-1', {
      suspiciousSource: true,
      suspiciousReasons: ['pwsh 命令涉及敏感路径或凭据'],
    });
    assert.deepEqual(store.getSessionProvenance('session-1').suspiciousReasons, ['pwsh 命令涉及敏感路径或凭据']);
  } finally {
    store.close();
  }
});

test('session provenance is removed when sessions are deleted, replaced or reset', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-provenance-delete-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
    store.setAgentSession('colleague-1:feishu:oc_g1', 'session-1');
    store.saveSessionProvenance('session-1', { suspiciousSource: true });
    store.deleteAgentSession('colleague-1:feishu:oc_g1');
    assert.equal(store.getSessionProvenance('session-1'), null);

    store.setAgentSession('colleague-1:feishu:oc_g1', 'session-2');
    store.saveSessionProvenance('session-2', { suspiciousSource: true });
    store.setAgentSession('colleague-1:feishu:oc_g1', 'session-3');
    assert.equal(store.getSessionProvenance('session-2'), null);
    store.saveSessionProvenance('session-3', { suspiciousSource: true });

    store.setAgentSession('colleague-1:feishu:oc_g1:thread-a', 'session-4');
    store.saveSessionProvenance('session-4', { suspiciousSource: true });
    store.setAgentSession('colleague-1:feishu:oc_g10', 'session-5');
    store.saveSessionProvenance('session-5', { suspiciousSource: true });
    assert.equal(store.deleteAgentSessionsForChat('colleague-1', 'feishu:oc_g1'), 2);
    assert.equal(store.getSessionProvenance('session-3'), null);
    assert.equal(store.getSessionProvenance('session-4'), null);
    assert.equal(store.getSessionProvenance('session-5').suspiciousSource, true);
    assert.equal(store.deleteSessionProvenance('session-5'), true);
    assert.equal(store.deleteSessionProvenance('session-5'), false);
  } finally {
    store.close();
  }
});

const V14_SCHEMA_SQL = `
CREATE TABLE seen_events (
  event_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  message_id TEXT,
  received_at INTEGER NOT NULL
);
CREATE TABLE messages (
  message_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL,
  thread_id TEXT,
  root_id TEXT,
  parent_id TEXT,
  sender_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  sender_name TEXT,
  msg_type TEXT NOT NULL,
  content_text TEXT,
  raw_content TEXT,
  update_time INTEGER,
  mentions_json TEXT,
  mentioned_account INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'event',
  purged_at INTEGER
);
CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize = 'trigram');
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL,
  reply_to_message_id TEXT,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  provider_message_id TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE chat_summaries (
  chat_id TEXT NOT NULL,
  thread_key TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  covered_until_message_id TEXT,
  covered_until_created_at INTEGER,
  covered_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, thread_key)
);
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'colleague',
  share_status TEXT NOT NULL DEFAULT 'none',
  kind TEXT NOT NULL DEFAULT 'fact',
  content TEXT NOT NULL,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT 'agent',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  verified_at INTEGER
);
PRAGMA user_version = 14;
`;

async function createV14Database(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec(V14_SCHEMA_SQL);
  return raw;
}

function insertV14Message(raw, {
  messageId,
  chatId = 'feishu:oc_g1',
  contentText = '旧正文',
  deleted = 0,
  purgedAt = null,
  createdAt = 1_700_000_000_000,
  threadId = null,
  rootId = null,
}) {
  raw.prepare(`
    INSERT INTO messages(
      message_id, chat_id, chat_type, thread_id, root_id, parent_id,
      sender_id, sender_type, sender_name, msg_type, content_text, raw_content, update_time,
      mentions_json, mentioned_account, created_at, received_at, deleted, source, purged_at
    ) VALUES (?, ?, 'group', ?, ?, NULL, 'ou_alice', 'user', 'Alice', 'text', ?, ?, ?, '[]', 0, ?, ?, ?, 'event', ?)
  `).run(
    messageId,
    chatId,
    threadId,
    rootId,
    contentText,
    contentText === null ? null : JSON.stringify({ text: contentText }),
    createdAt,
    createdAt,
    createdAt,
    deleted,
    purgedAt,
  );
  if (contentText !== null && deleted === 0) {
    raw.prepare('INSERT INTO messages_fts(message_id, content) VALUES (?, ?)').run(messageId, contentText);
  }
}

function sendOutbox(store, dedupeKey, chatId, text, providerMessageId = null) {
  const created = store.createOutboxIntent({ dedupeKey, chatId, text });
  assert.equal(created.created, true, `duplicate outbox key in test: ${dedupeKey}`);
  return store.updateOutboxStatus(created.entry.id, 'sent', { providerMessageId, text });
}

test('v14 databases migrate to v15, repair stored recalls and refuse revival', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v14-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = await createV14Database(dbPath);
  raw.exec('PRAGMA user_version = 14');
  raw.prepare("INSERT INTO seen_events(event_id, kind, message_id, received_at) VALUES ('evt_recall_1', 'recall', 'feishu:om_recalled', 1000)").run();
  raw.prepare("INSERT INTO seen_events(event_id, kind, message_id, received_at) VALUES ('evt_recall_2', 'recall', 'feishu:om_missing', 1000)").run();
  insertV14Message(raw, { messageId: 'feishu:om_recalled', contentText: '已撤回但仍存留的正文', createdAt: 1000 });
  insertV14Message(raw, { messageId: 'feishu:om_normal', contentText: '正常旧消息', createdAt: 2000 });
  raw.prepare(`
    INSERT INTO memories(id, chat_id, scope, share_status, kind, content, source_message_ids, created_by, status, created_at, updated_at)
    VALUES ('mem_recalled', 'feishu:oc_g1', 'colleague', 'none', 'fact', '基于已撤回消息的记忆', '["feishu:om_recalled"]', 'agent', 'active', 1000, 1000)
  `).run();
  raw.prepare(`
    INSERT INTO chat_summaries(chat_id, thread_key, summary, version, covered_count, status, created_at, updated_at)
    VALUES ('feishu:oc_g1', '', '包含撤回内容的摘要', 1, 1, 'active', 1000, 1000)
  `).run();
  raw.close();

  const store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    const columns = store.db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    assert.ok(columns.includes('source_version'));
    assert.ok(columns.includes('source_readable'));
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    assert.ok(tables.includes('summary_generations'));
    assert.ok(tables.includes('protected_messages'));

    assert.equal(store.isMessageTombstoned('feishu:om_recalled'), true);
    assert.equal(store.isMessageTombstoned('feishu:om_missing'), true);
    assert.equal(store.isMessageTombstoned('feishu:om_normal'), false);
    const recalled = store.getMessage('feishu:om_recalled');
    assert.equal(recalled.deleted, true);
    assert.equal(recalled.contentText, null);
    assert.equal(recalled.rawContent, null);
    assert.equal(recalled.sourceReadable, false);
    assert.equal(recalled.sourceVersion, 'vEmpty');
    assert.deepEqual(store.searchMessages('已撤回但仍存留'), []);
    assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '已撤回但仍存留'), []);
    assert.equal(store.getMemory('mem_recalled').status, 'stale');
    assert.equal(store.getChatSummary('feishu:oc_g1'), null);
    assert.equal(store.getChatSummaryState('feishu:oc_g1').status, 'stale');
    assert.ok(store.getChatSummaryState('feishu:oc_g1').generation >= 1);
    assert.equal(store.getMessage('feishu:om_normal').contentText, '正常旧消息');
    assert.equal(store.getMessage('feishu:om_normal').sourceReadable, true);

    assert.deepEqual(store.recordInboundMessage(inbound({
      messageId: 'feishu:om_recalled',
      eventId: 'late_ws_1',
      chatId: 'feishu:oc_g1',
      contentText: '迟到的撤回消息正文',
    })), { inserted: false, reason: 'recalled' });
    assert.deepEqual(store.recordInboundMessage(inbound({
      messageId: 'feishu:om_missing',
      eventId: 'late_history_1',
      chatId: 'feishu:oc_g1',
      contentText: '历史补读的撤回消息',
      source: 'history',
    })), { inserted: false, reason: 'recalled' });
    assert.equal(store.getMessage('feishu:om_recalled').contentText, null);
    assert.equal(store.getMessage('feishu:om_missing'), null);
    assert.deepEqual(store.searchMessages('迟到的撤回消息正文'), []);
    assert.deepEqual(store.searchMessages('历史补读的撤回消息'), []);
    const rejected = store.updateInboundMessage('feishu:om_recalled', {
      outcome: 'readable',
      contentText: '回源恢复正文',
      updateTime: 9_999_999,
      seq: 99,
    });
    assert.equal(rejected.updated, false);
    assert.equal(rejected.deleted, true);
    assert.equal(store.getMessage('feishu:om_recalled').contentText, null);
    assert.deepEqual(store.searchMessages('回源恢复正文'), []);
  } finally {
    store.close();
  }

  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.isMessageTombstoned('feishu:om_recalled'), true);
    assert.equal(reopened.getMessage('feishu:om_recalled').deleted, true);
    assert.deepEqual(reopened.recordInboundMessage(inbound({
      messageId: 'feishu:om_recalled',
      eventId: 'late_ws_2',
      chatId: 'feishu:oc_g1',
      contentText: '重开后的迟到正文',
    })), { inserted: false, reason: 'recalled' });
    assert.equal(reopened.getMessage('feishu:om_recalled').contentText, null);
  } finally {
    reopened.close();
  }
});

test('downgrade keeps v15 protection and re-upgrade restores irreversible deleted/purged state', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-downgrade-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = await createV14Database(dbPath);
  raw.prepare("INSERT INTO seen_events(event_id, kind, message_id, received_at) VALUES ('evt_recall_d', 'recall', 'feishu:om_recalled', 1000)").run();
  insertV14Message(raw, { messageId: 'feishu:om_recalled', contentText: '撤回正文', createdAt: 1000 });
  insertV14Message(raw, { messageId: 'feishu:om_purged', contentText: null, createdAt: 1000, purgedAt: 2000 });
  insertV14Message(raw, { messageId: 'feishu:om_deleted', contentText: null, createdAt: 1000, deleted: 1, purgedAt: 2000 });
  raw.prepare(`
    INSERT INTO chat_summaries(chat_id, thread_key, summary, version, covered_count, status, created_at, updated_at)
    VALUES ('feishu:oc_g1', '', '旧摘要', 1, 1, 'active', 1000, 1000)
  `).run();
  raw.close();

  let store = openColleagueStore({ dbPath });
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
  assert.equal(store.getMessage('feishu:om_recalled').deleted, true);
  assert.equal(store.getMessage('feishu:om_purged').purgedAt, 2000);
  const generationAfterUpgrade = store.getChatSummaryState('feishu:oc_g1').generation;
  store.close();

  const { DatabaseSync } = await import('node:sqlite');
  const downgraded = new DatabaseSync(dbPath);
  downgraded.exec('PRAGMA user_version = 14');
  downgraded.exec(`
    UPDATE messages
    SET content_text = '旧版本恢复的正文', raw_content = '{"text":"旧版本恢复的正文"}', deleted = 0, purged_at = NULL
    WHERE message_id IN ('feishu:om_recalled', 'feishu:om_purged', 'feishu:om_deleted')
  `);
  downgraded.exec("INSERT INTO messages_fts(message_id, content) VALUES ('feishu:om_recalled', '旧版本恢复的正文')");
  downgraded.exec("INSERT INTO messages_fts(message_id, content) VALUES ('feishu:om_purged', '旧版本恢复的正文')");
  downgraded.exec("INSERT INTO messages_fts(message_id, content) VALUES ('feishu:om_deleted', '旧版本恢复的正文')");
  downgraded.close();

  store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    const recalled = store.getMessage('feishu:om_recalled');
    assert.equal(recalled.deleted, true);
    assert.equal(recalled.contentText, null);
    assert.equal(recalled.rawContent, null);
    assert.equal(recalled.sourceVersion, 'vEmpty');
    const purged = store.getMessage('feishu:om_purged');
    assert.equal(purged.deleted, false);
    assert.equal(purged.contentText, null);
    assert.equal(purged.rawContent, null);
    assert.notEqual(purged.purgedAt, null);
    const deleted = store.getMessage('feishu:om_deleted');
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.contentText, null);
    assert.equal(deleted.purgedAt, 2000);
    assert.deepEqual(store.searchMessages('旧版本恢复的正文'), []);
    assert.equal(store.getChatSummary('feishu:oc_g1'), null);
    assert.equal(store.listChatSummaries('feishu:oc_g1')[0].status, 'stale');
    assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, generationAfterUpgrade + 3);
  } finally {
    store.close();
  }

  const readOnlyDowngrade = new DatabaseSync(dbPath);
  readOnlyDowngrade.exec('PRAGMA user_version = 14');
  readOnlyDowngrade.close();
  store = openColleagueStore({ dbPath });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    assert.equal(store.getMessage('feishu:om_recalled').deleted, true);
    assert.equal(store.getMessage('feishu:om_purged').contentText, null);
    assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, generationAfterUpgrade + 3);
  } finally {
    store.close();
  }

  const futureDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-future-'));
  t.after(() => rm(futureDir, { recursive: true, force: true }));
  const futurePath = path.join(futureDir, 'state.sqlite');
  const futureRaw = new DatabaseSync(futurePath);
  futureRaw.exec('PRAGMA user_version = 36');
  futureRaw.close();
  assert.throws(() => openColleagueStore({ dbPath: futurePath }), /高于支持的版本 35/);
});

test('recall tombstones and recordMessageRecall transactions are durable and idempotent', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_000 });
  assert.equal(store.recordRecallTombstone('feishu:om_tomb'), true);
  assert.equal(store.recordRecallTombstone('feishu:om_tomb'), false);
  assert.equal(store.isMessageTombstoned('feishu:om_tomb'), true);
  assert.equal(store.isMessageTombstoned('feishu:om_none'), false);
  assert.deepEqual(store.recordInboundMessage(inbound({
    messageId: 'feishu:om_tomb',
    eventId: 'evt_tomb_1',
    contentText: '撤回后到达的正文',
  })), { inserted: false, reason: 'recalled' });
  assert.equal(store.getMessage('feishu:om_tomb'), null);
  assert.deepEqual(store.searchMessages('撤回后到达'), []);

  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_root',
    eventId: 'evt_root',
    chatId: 'feishu:oc_g1',
    contentText: '话题根消息',
    createdAt: 1000,
  }));
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_reply',
    eventId: 'evt_reply',
    chatId: 'feishu:oc_g1',
    contentText: '将被撤回的回复',
    createdAt: 1100,
    threadId: 'feishu:om_root',
    rootId: 'feishu:om_root',
  }));
  store.saveChatSummary({ chatId: 'feishu:oc_g1', summary: '主摘要' });
  store.saveChatSummary({ chatId: 'feishu:oc_g1', threadKey: 'feishu:om_root', summary: '话题摘要' });
  store.createMemory({ chatId: 'feishu:oc_g1', content: '基于回复的记忆', sourceMessageIds: ['feishu:om_reply'] });
  const mainBefore = store.getChatSummaryState('feishu:oc_g1').generation;
  const topicBefore = store.getChatSummaryState('feishu:oc_g1', 'feishu:om_root').generation;

  const first = store.recordMessageRecall({ eventId: 'evt_recall_reply', messageId: 'feishu:om_reply', source: 'ws' });
  assert.equal(first.recalled, true);
  assert.equal(first.eventRecorded, true);
  assert.equal(first.tombstoneInserted, true);
  assert.equal(first.messageUpdated, true);
  assert.equal(first.memoriesInvalidated, 1);
  assert.equal(first.scopesInvalidated, 2);
  assert.equal(store.getMessage('feishu:om_reply').deleted, true);
  assert.equal(store.getMessage('feishu:om_reply').contentText, null);
  assert.equal(store.getMessage('feishu:om_reply').rawContent, null);
  assert.deepEqual(store.searchMessages('将被撤回的回复'), []);
  assert.equal(store.getMemory(store.listMemories({ chatId: 'feishu:oc_g1' })[0].id).status, 'stale');
  assert.equal(store.getChatSummary('feishu:oc_g1'), null);
  assert.equal(store.getChatSummary('feishu:oc_g1', 'feishu:om_root'), null);
  assert.equal(store.listChatSummaries('feishu:oc_g1').every((summary) => summary.status === 'stale'), true);
  assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, mainBefore + 1);
  assert.equal(store.getChatSummaryState('feishu:oc_g1', 'feishu:om_root').generation, topicBefore + 1);

  const repeated = store.recordMessageRecall({ eventId: 'evt_recall_reply', messageId: 'feishu:om_reply', source: 'ws' });
  assert.equal(repeated.eventRecorded, false);
  assert.equal(repeated.tombstoneInserted, false);
  assert.equal(repeated.messageUpdated, false);
  assert.equal(repeated.memoriesInvalidated, 0);
  assert.equal(repeated.scopesInvalidated, 0);
  assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, mainBefore + 1);

  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_repair',
    eventId: 'evt_repair_msg',
    chatId: 'feishu:oc_g1',
    contentText: '旧普通撤回事件对应的正文',
    createdAt: 1200,
  }));
  store.recordSimpleEvent({ eventId: 'evt_old_recall', kind: 'recall', messageId: 'feishu:om_repair' });
  const repaired = store.recordMessageRecall({ eventId: 'evt_old_recall', messageId: 'feishu:om_repair', source: 'history' });
  assert.equal(repaired.eventRecorded, false);
  assert.equal(repaired.tombstoneInserted, true);
  assert.equal(repaired.messageUpdated, true);
  assert.equal(store.isMessageTombstoned('feishu:om_repair'), true);
  assert.equal(store.getMessage('feishu:om_repair').contentText, null);
  assert.deepEqual(store.searchMessages('旧普通撤回事件对应的正文'), []);

  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.isMessageTombstoned('feishu:om_tomb'), true);
    assert.equal(reopened.isMessageTombstoned('feishu:om_reply'), true);
    assert.equal(reopened.getMessage('feishu:om_reply').deleted, true);
    assert.deepEqual(reopened.recordInboundMessage(inbound({
      messageId: 'feishu:om_tomb',
      eventId: 'evt_tomb_after_reopen',
      contentText: '重开后仍被拒绝',
    })), { inserted: false, reason: 'recalled' });
  } finally {
    reopened.close();
  }
});

test('duplicate inbound messages complete unknown identity once and persist conflicts as untrusted', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_000_000 });
  assert.deepEqual(store.recordInboundMessage(inbound({
    messageId: 'feishu:om_identity',
    eventId: 'evt_history_1',
    senderType: 'unknown',
    senderId: 'ou_alice',
    senderName: null,
    source: 'history',
  })), { inserted: true });
  assert.equal(store.getMessage('feishu:om_identity').senderType, 'unknown');
  assert.deepEqual(store.recordInboundMessage(inbound({
    messageId: 'feishu:om_identity',
    eventId: 'evt_history_2',
    senderType: 'user',
    senderId: 'ou_alice',
    senderName: '历史名字',
    source: 'history',
  })), { inserted: false, reason: 'duplicate_message' });
  assert.equal(store.getMessage('feishu:om_identity').senderType, 'unknown');

  store.saveChatSummary({ chatId: 'feishu:oc_group1', summary: '身份变化前的摘要' });
  const generationBefore = store.getChatSummaryState('feishu:oc_group1').generation;
  const completed = store.recordInboundMessage(inbound({
    messageId: 'feishu:om_identity',
    eventId: 'evt_ws_1',
    senderType: 'user',
    senderId: 'ou_alice',
    senderName: 'Alice',
  }));
  assert.deepEqual(completed, { inserted: false, reason: 'duplicate_message', identityCompleted: true });
  const completedRow = store.getMessage('feishu:om_identity');
  assert.equal(completedRow.senderType, 'user');
  assert.equal(completedRow.senderName, 'Alice');
  assert.equal(completedRow.contentText, '部署窗口定在周四下午，发布负责人是小王。');
  assert.equal(store.getChatSummaryState('feishu:oc_group1').generation, generationBefore + 1);
  assert.equal(store.getChatSummary('feishu:oc_group1'), null);

  const repeatConfirmed = store.recordInboundMessage(inbound({
    messageId: 'feishu:om_identity',
    eventId: 'evt_ws_2',
    senderType: 'user',
    senderId: 'ou_alice',
    senderName: 'Alice',
  }));
  assert.deepEqual(repeatConfirmed, { inserted: false, reason: 'duplicate_message' });

  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_conflict',
    eventId: 'evt_conflict_insert',
    senderType: 'user',
    senderId: 'ou_alice',
    senderName: 'Alice',
  }));
  store.createMemory({ chatId: 'feishu:oc_group1', content: '基于冲突消息的记忆', sourceMessageIds: ['feishu:om_conflict'] });
  store.saveChatSummary({ chatId: 'feishu:oc_group1', summary: '冲突前摘要' });
  const conflictGenBefore = store.getChatSummaryState('feishu:oc_group1').generation;
  const conflict = store.recordInboundMessage(inbound({
    messageId: 'feishu:om_conflict',
    eventId: 'evt_conflict_ws',
    senderType: 'bot',
    senderId: 'ou_other',
    senderName: '冒充者',
  }));
  assert.deepEqual(conflict, { inserted: false, reason: 'duplicate_message', identityConflict: true });
  const conflictedRow = store.getMessage('feishu:om_conflict');
  assert.equal(conflictedRow.senderType, 'conflict');
  assert.equal(conflictedRow.senderId, 'ou_alice');
  assert.equal(conflictedRow.senderName, 'Alice');
  assert.equal(store.getMemory(store.listMemories({ chatId: 'feishu:oc_group1' })[0].id).status, 'stale');
  assert.equal(store.getChatSummaryState('feishu:oc_group1').generation, conflictGenBefore + 1);
  assert.equal(store.getChatSummary('feishu:oc_group1'), null);

  const repeatedConflict = store.recordInboundMessage(inbound({
    messageId: 'feishu:om_conflict',
    eventId: 'evt_conflict_ws_2',
    senderType: 'user',
    senderId: 'ou_alice',
  }));
  assert.deepEqual(repeatedConflict, { inserted: false, reason: 'duplicate_message', identityConflict: true });
  assert.equal(store.getChatSummaryState('feishu:oc_group1').generation, conflictGenBefore + 1);
});

test('updateInboundMessage enforces monotonic source updates, classifications and derived invalidation', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_000_000 });
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_root',
    eventId: 'e_root',
    chatId: 'feishu:oc_g1',
    contentText: '话题根消息',
    createdAt: 1000,
    updateTime: 1000,
  }));
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_reply',
    eventId: 'e_reply',
    chatId: 'feishu:oc_g1',
    contentText: '旧回复内容',
    rawContent: JSON.stringify({ text: '旧回复内容' }),
    createdAt: 1100,
    updateTime: 1000,
    threadId: 'feishu:om_root',
    rootId: 'feishu:om_root',
  }));
  store.saveChatSummary({ chatId: 'feishu:oc_g1', summary: '主摘要' });
  store.saveChatSummary({ chatId: 'feishu:oc_g1', threadKey: 'feishu:om_root', summary: '根话题摘要' });
  store.saveChatSummary({ chatId: 'feishu:oc_g1', threadKey: 'feishu:om_other', summary: '无关话题摘要' });
  store.createMemory({ chatId: 'feishu:oc_g1', content: '基于旧回复的记忆', sourceMessageIds: ['feishu:om_reply'] });
  const mainBefore = store.getChatSummaryState('feishu:oc_g1').generation;
  const topicBefore = store.getChatSummaryState('feishu:oc_g1', 'feishu:om_root').generation;
  const otherBefore = store.getChatSummaryState('feishu:oc_g1', 'feishu:om_other').generation;

  assert.deepEqual(store.updateInboundMessage('feishu:om_missing', { outcome: 'readable', contentText: 'x', updateTime: 5000, seq: 1 }), {
    updated: false,
    missing: true,
    reason: 'missing',
  });

  const readable = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '新回复内容',
    rawContent: JSON.stringify({ text: '新回复内容', style: 'bold' }),
    updateTime: 2000,
    seq: 1,
    mentions: [{ id: 'ou_bob', key: '@_user_1', name: 'Bob' }],
    mentionedAccount: true,
    sourceVersion: 'v2',
  });
  assert.equal(readable.updated, true);
  assert.equal(readable.invalidated, true);
  assert.equal(readable.sourceVersion, 'v2');
  assert.equal(readable.sourceReadable, true);
  const updatedRow = store.getMessage('feishu:om_reply');
  assert.equal(updatedRow.contentText, '新回复内容');
  assert.equal(updatedRow.rawContent, JSON.stringify({ text: '新回复内容', style: 'bold' }));
  assert.equal(updatedRow.updateTime, 2000);
  assert.equal(updatedRow.mentionedAccount, true);
  assert.deepEqual(updatedRow.mentions, [{ id: 'ou_bob', key: '@_user_1', name: 'Bob' }]);
  assert.equal(updatedRow.senderId, 'ou_alice');
  assert.equal(updatedRow.senderType, 'user');
  assert.equal(updatedRow.msgType, 'text');
  assert.equal(updatedRow.createdAt, 1100);
  assert.deepEqual(store.searchMessages('旧回复内容'), []);
  assert.deepEqual(store.searchMessages('新回复内容').map((entry) => entry.messageId), ['feishu:om_reply']);
  assert.equal(store.getMemory(store.listMemories({ chatId: 'feishu:oc_g1' })[0].id).status, 'stale');
  assert.equal(store.getChatSummary('feishu:oc_g1'), null);
  assert.equal(store.getChatSummary('feishu:oc_g1', 'feishu:om_root'), null);
  assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, mainBefore + 1);
  assert.equal(store.getChatSummaryState('feishu:oc_g1', 'feishu:om_root').generation, topicBefore + 1);
  assert.equal(store.getChatSummaryState('feishu:oc_g1', 'feishu:om_other').generation, otherBefore);
  assert.equal(store.getChatSummary('feishu:oc_g1', 'feishu:om_other').summary, '无关话题摘要');

  const styleOnly = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '新回复内容',
    rawContent: JSON.stringify({ text: '新回复内容', style: 'italic' }),
    updateTime: 3000,
    seq: 2,
    mentions: [{ id: 'ou_bob', key: '@_user_1', name: 'Bob' }],
    mentionedAccount: true,
    sourceVersion: 'v2',
  });
  assert.equal(styleOnly.updated, true);
  assert.equal(styleOnly.invalidated, false);
  assert.equal(store.getMessage('feishu:om_reply').rawContent.includes('italic'), true);
  assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, mainBefore + 1);
  assert.equal(store.getChatSummaryState('feishu:oc_g1', 'feishu:om_root').generation, topicBefore + 1);

  const unchanged = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '新回复内容',
    rawContent: JSON.stringify({ text: '新回复内容', style: 'italic' }),
    updateTime: 3000,
    seq: 3,
    mentions: [{ id: 'ou_bob', key: '@_user_1', name: 'Bob' }],
    mentionedAccount: true,
    sourceVersion: 'v2',
  });
  assert.equal(unchanged.updated, false);
  assert.equal(unchanged.reason, 'unchanged');
  assert.equal(unchanged.invalidated, false);

  const olderTime = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '旧响应内容',
    updateTime: 1500,
    seq: 99,
    sourceVersion: 'v_old',
  });
  assert.equal(olderTime.updated, false);
  assert.equal(olderTime.stale, true);
  assert.equal(olderTime.reason, 'stale_update_time');
  assert.equal(store.getMessage('feishu:om_reply').contentText, '新回复内容');

  const equalOldSeq = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '相同时间的旧序号',
    updateTime: 3000,
    seq: 3,
    sourceVersion: 'v_seq_old',
  });
  assert.equal(equalOldSeq.updated, false);
  assert.equal(equalOldSeq.reason, 'stale_seq');
  const missingTimeOldSeq = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '缺少时间的旧序号',
    seq: 3,
    sourceVersion: 'v_missing_old',
  });
  assert.equal(missingTimeOldSeq.updated, false);
  assert.equal(missingTimeOldSeq.reason, 'stale_seq');
  assert.equal(store.getMessage('feishu:om_reply').contentText, '新回复内容');

  const equalNewSeq = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '相同时间的新序号内容',
    updateTime: 3000,
    seq: 4,
    sourceVersion: 'v3',
  });
  assert.equal(equalNewSeq.updated, true);
  assert.equal(equalNewSeq.invalidated, true);
  assert.equal(store.getMessage('feishu:om_reply').updateTime, 3000);
  assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, mainBefore + 2);

  store.createMemory({ chatId: 'feishu:oc_g1', content: '基于新回复的记忆', sourceMessageIds: ['feishu:om_reply'] });
  const empty = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'confirmed-empty',
    rawContent: JSON.stringify({ elements: [] }),
    updateTime: 5000,
    seq: 5,
    sourceVersion: 'ignored-version',
  });
  assert.equal(empty.updated, true);
  assert.equal(empty.invalidated, true);
  assert.equal(empty.sourceVersion, 'vEmpty');
  assert.equal(empty.sourceReadable, false);
  const emptyRow = store.getMessage('feishu:om_reply');
  assert.equal(emptyRow.contentText, null);
  assert.equal(emptyRow.rawContent, JSON.stringify({ elements: [] }));
  assert.equal(emptyRow.sourceVersion, 'vEmpty');
  assert.equal(emptyRow.sourceReadable, false);
  assert.deepEqual(store.searchMessages('相同时间的新序号内容'), []);
  assert.equal(store.getMemory(store.listMemories({ chatId: 'feishu:oc_g1', status: 'stale' })[0].id).status, 'stale');
  assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, mainBefore + 3);

  const genBeforeDegraded = store.getChatSummaryState('feishu:oc_g1').generation;
  const topicGenBeforeDegraded = store.getChatSummaryState('feishu:oc_g1', 'feishu:om_root').generation;
  let seq = 6;
  for (const outcome of ['unexpandable', 'parse-error', 'unavailable', 'forbidden']) {
    const degraded = store.updateInboundMessage('feishu:om_reply', {
      outcome,
      contentText: '不应写入的内容',
      rawContent: '{"bad":true}',
      updateTime: 9000,
      seq,
      sourceVersion: 'v_bad',
    });
    assert.equal(degraded.updated, false);
    assert.equal(degraded.reason, outcome);
    const row = store.getMessage('feishu:om_reply');
    assert.equal(row.contentText, null);
    assert.equal(row.rawContent, JSON.stringify({ elements: [] }));
    assert.equal(row.sourceVersion, 'vEmpty');
    assert.equal(row.sourceReadable, false);
    assert.equal(row.updateTime, 5000);
    seq += 1;
  }
  assert.equal(store.getChatSummaryState('feishu:oc_g1').generation, genBeforeDegraded);
  assert.equal(store.getChatSummaryState('feishu:oc_g1', 'feishu:om_root').generation, topicGenBeforeDegraded);

  const confirmedDeleted = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'deleted',
    updateTime: 10_000,
    seq: 20,
  });
  assert.equal(confirmedDeleted.deleted, true);
  assert.equal(confirmedDeleted.updated, true);
  assert.equal(store.getMessage('feishu:om_reply').deleted, true);
  assert.equal(store.getMessage('feishu:om_reply').contentText, null);
  assert.equal(store.isMessageTombstoned('feishu:om_reply'), true);
  const afterDelete = store.updateInboundMessage('feishu:om_reply', {
    outcome: 'readable',
    contentText: '删除后复活',
    updateTime: 20_000,
    seq: 21,
    sourceVersion: 'v_resurrect',
  });
  assert.equal(afterDelete.updated, false);
  assert.equal(afterDelete.deleted, true);
  assert.equal(store.getMessage('feishu:om_reply').contentText, null);

  store.recordInboundMessage(inbound({ messageId: 'feishu:om_deleted_local', eventId: 'e_del', chatId: 'feishu:oc_g1', contentText: '本地删除正文', createdAt: 1200 }));
  store.markMessageDeleted('feishu:om_deleted_local');
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_purged_local', eventId: 'e_purge', chatId: 'feishu:oc_g1', contentText: '本地清理正文', createdAt: 1300 }));
  store.purgeExpiredMessages(1_700_000_000_000);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_tomb_local', eventId: 'e_tomb', chatId: 'feishu:oc_g1', contentText: '永久撤回正文', createdAt: 1400 }));
  store.recordRecallTombstone('feishu:om_tomb_local');
  for (const messageId of ['feishu:om_deleted_local', 'feishu:om_purged_local', 'feishu:om_tomb_local']) {
    const result = store.updateInboundMessage(messageId, {
      outcome: 'readable',
      contentText: '受保护消息不应复活',
      updateTime: 30_000,
      seq: 30,
      sourceVersion: 'v_protected',
    });
    assert.equal(result.updated, false);
    assert.equal(result.deleted, true);
    assert.equal(store.getMessage(messageId).contentText, null);
    assert.deepEqual(store.searchMessages('受保护消息不应复活'), []);
  }
});

test('summary generations persist across restarts and gate conditional summary commits', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_000 });
  const initial = store.getChatSummaryState('feishu:oc_s', '');
  assert.equal(initial.generation, 0);
  assert.equal(initial.hasSummary, false);
  assert.equal(initial.version, null);
  assert.equal(initial.status, null);
  assert.equal(store.db.prepare("SELECT generation FROM summary_generations WHERE chat_id = 'feishu:oc_s' AND thread_key = ''").get().generation, 0);

  const first = store.saveChatSummaryIfCurrent({
    chatId: 'feishu:oc_s',
    summary: '第一版摘要',
    coveredUntilMessageId: 'feishu:om_1',
    coveredUntilCreatedAt: 1000,
    coveredCount: 1,
  }, initial);
  assert.equal(first.version, 1);
  assert.equal(first.status, 'active');
  assert.equal(store.getChatSummary('feishu:oc_s').summary, '第一版摘要');
  assert.equal(store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '并发迟到结果' }, initial), null);
  assert.equal(store.getChatSummary('feishu:oc_s').summary, '第一版摘要');

  const activeState = store.getChatSummaryState('feishu:oc_s');
  assert.equal(activeState.hasSummary, true);
  assert.equal(activeState.version, 1);
  assert.equal(activeState.status, 'active');
  const second = store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '第二版摘要', coveredCount: 2 }, activeState);
  assert.equal(second.version, 2);
  assert.equal(second.summary, '第二版摘要');

  assert.equal(store.markChatSummaryStale('feishu:oc_s'), 1);
  assert.equal(store.getChatSummary('feishu:oc_s'), null);
  const staleState = store.getChatSummaryState('feishu:oc_s');
  assert.equal(staleState.status, 'stale');
  assert.equal(staleState.generation, 1);
  const rebuilt = store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '重建后的摘要', coveredCount: 3 }, staleState);
  assert.equal(rebuilt.version, 3);
  assert.equal(rebuilt.status, 'active');
  assert.equal(store.getChatSummary('feishu:oc_s').summary, '重建后的摘要');

  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_s1',
    eventId: 'e_s1',
    chatId: 'feishu:oc_s',
    contentText: '摘要聊天消息',
    createdAt: 2000,
    updateTime: 2000,
  }));
  const frozen = store.getChatSummaryState('feishu:oc_s');
  const changed = store.updateInboundMessage('feishu:om_s1', {
    outcome: 'readable',
    contentText: '摘要聊天消息已编辑',
    updateTime: 3000,
    seq: 1,
    sourceVersion: 'v2',
  });
  assert.equal(changed.invalidated, true);
  assert.equal(store.getChatSummaryState('feishu:oc_s').generation, frozen.generation + 1);
  assert.equal(store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '编辑期间旧结果', coveredCount: 3 }, frozen), null);
  assert.equal(store.getChatSummary('feishu:oc_s'), null);
  assert.equal(store.listChatSummaries('feishu:oc_s')[0].status, 'stale');

  store.saveChatSummary({ chatId: 'feishu:oc_s', threadKey: 'topic_a', summary: '话题 A 摘要' });
  store.saveChatSummary({ chatId: 'feishu:oc_s', threadKey: 'topic_b', summary: '话题 B 摘要' });
  const mainGenBeforeDelete = store.getChatSummaryState('feishu:oc_s').generation;
  const frozenDelete = store.getChatSummaryState('feishu:oc_s');
  assert.equal(store.deleteChatSummary('feishu:oc_s'), true);
  assert.equal(store.getChatSummary('feishu:oc_s'), null);
  assert.equal(store.db.prepare("SELECT generation FROM summary_generations WHERE chat_id = 'feishu:oc_s' AND thread_key = ''").get().generation, mainGenBeforeDelete + 1);
  assert.equal(store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '删除前任务的迟到结果' }, frozenDelete), null);
  assert.equal(store.listChatSummaries('feishu:oc_s').some((summary) => summary.threadKey === ''), false);

  const topicA = store.getChatSummaryState('feishu:oc_s', 'topic_a');
  const topicB = store.getChatSummaryState('feishu:oc_s', 'topic_b');
  const frozenAll = {
    chatId: 'feishu:oc_s',
    threadKey: 'topic_a',
    generation: topicA.generation,
    hasSummary: topicA.hasSummary,
    version: topicA.version,
    status: topicA.status,
  };
  assert.equal(store.deleteChatSummaries('feishu:oc_s'), 2);
  assert.deepEqual(store.listChatSummaries('feishu:oc_s'), []);
  assert.equal(store.db.prepare("SELECT generation FROM summary_generations WHERE chat_id = 'feishu:oc_s' AND thread_key = 'feishu:topic_a'").get().generation, topicA.generation + 1);
  assert.equal(store.db.prepare("SELECT generation FROM summary_generations WHERE chat_id = 'feishu:oc_s' AND thread_key = 'feishu:topic_b'").get().generation, topicB.generation + 1);
  assert.equal(store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', threadKey: 'topic_a', summary: '批量删除前迟到结果' }, frozenAll), null);

  store.createMemory({ chatId: 'feishu:oc_s', content: '将被清空的记忆' });
  store.saveChatSummary({ chatId: 'feishu:oc_s', summary: '清空前的摘要' });
  store.saveChatSummary({ chatId: 'feishu:oc_s', threadKey: 'topic_a', summary: '清空前的话题摘要' });
  const beforeClearMain = store.getChatSummaryState('feishu:oc_s').generation;
  const beforeClearTopic = store.getChatSummaryState('feishu:oc_s', 'topic_a').generation;
  const frozenClear = store.getChatSummaryState('feishu:oc_s');
  const cleared = store.clearChatMemory('feishu:oc_s');
  assert.deepEqual(cleared, { memories: 1, summaries: 2 });
  assert.equal(store.getChatSummary('feishu:oc_s'), null);
  assert.equal(store.db.prepare("SELECT generation FROM summary_generations WHERE chat_id = 'feishu:oc_s' AND thread_key = ''").get().generation, beforeClearMain + 1);
  assert.equal(store.db.prepare("SELECT generation FROM summary_generations WHERE chat_id = 'feishu:oc_s' AND thread_key = 'feishu:topic_a'").get().generation, beforeClearTopic + 1);
  assert.equal(store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '清空前迟到结果' }, frozenClear), null);
  assert.equal(store.getChatSummary('feishu:oc_s'), null);
  const afterClear = store.getChatSummaryState('feishu:oc_s');
  const fresh = store.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '清空后新摘要' }, afterClear);
  assert.equal(fresh.version, 1);
  assert.equal(store.getChatSummary('feishu:oc_s').summary, '清空后新摘要');

  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    const frozenAcrossRestart = reopened.getChatSummaryState('feishu:oc_s');
    assert.equal(frozenAcrossRestart.generation, afterClear.generation);
    assert.equal(frozenAcrossRestart.hasSummary, true);
    reopened.deleteChatSummary('feishu:oc_s');
    assert.equal(reopened.saveChatSummaryIfCurrent({ chatId: 'feishu:oc_s', summary: '重开后的迟到结果' }, frozenAcrossRestart), null);
    assert.equal(reopened.getChatSummary('feishu:oc_s'), null);
  } finally {
    reopened.close();
  }
});

test('answer claim, lease, exposure, delivery budget and final carrier follow ownership rules', async (t) => {
  let clock = 1_700_000_000_000;
  const { store } = await withStore(t, { now: () => clock });
  const base = 'reply:colleague-1:feishu:oc_g1:feishu:om_1:v1';
  const lease = 120000;
  assert.throws(() => store.claimAnswer('reply:bad', 'feishu:oc_g1'), /不是合法的版本化回答键/);
  assert.throws(() => store.claimAnswer(`${base}:closed`, 'feishu:oc_g1'), /不是合法的版本化回答键/);
  assert.throws(() => store.claimAnswer(base, 'feishu:oc_other'), /chatId 与回答键不一致/);
  assert.equal(store.getAnswerState(base).exists, false);

  const first = store.claimAnswer(base, 'feishu:oc_g1', lease, clock);
  assert.deepEqual(first, { claimed: true, attempt: 1 });
  let answered = store.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${base}:answered`);
  assert.equal(answered.status, 'sending');
  assert.equal(answered.attempt, 1);
  assert.equal(answered.text, '[answer-claim]');
  assert.equal(answered.last_error, '{"deliveryAttempts":0,"reason":null}');
  let state = store.getAnswerState(base);
  assert.equal(state.status, 'sending');
  assert.equal(state.attempt, 1);
  assert.equal(state.exposure, 'none');
  assert.equal(state.deliveryAttempts, 0);
  assert.equal(state.deliveryStateValid, true);
  assert.equal(state.finalCarrier, null);
  assert.deepEqual(store.claimAnswer(base, 'feishu:oc_g1', lease, clock + lease - 1), { claimed: false, reason: 'lease_active' });
  const second = store.claimAnswer(base, 'feishu:oc_g1', lease, clock + lease);
  assert.deepEqual(second, { claimed: true, attempt: 2 });
  assert.equal(store.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${base}:answered`).attempt, 2);
  assert.deepEqual(store.renewAnswerLease(base, 1), { renewed: false, reason: 'attempt_mismatch' });
  const renewed = store.renewAnswerLease(base, 2);
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.attempt, 2);
  assert.equal(renewed.updatedAt, clock);
  assert.equal(store.setAnswerExposure(base, 'possible', 1).reason, 'attempt_mismatch');
  assert.equal(store.markAnswerFailed(base, 1, 'old attempt').reason, 'attempt_mismatch');

  const exposureBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_2:v1';
  store.claimAnswer(exposureBase, 'feishu:oc_g1', lease, clock);
  assert.equal(store.setAnswerExposure(exposureBase, 'possible', 1).updated, true);
  assert.equal(store.getAnswerState(exposureBase).exposure, 'possible');
  assert.equal(store.setAnswerExposure(exposureBase, 'confirmed', 1).updated, true);
  assert.equal(store.getAnswerState(exposureBase).exposure, 'confirmed');
  const downgrade = store.setAnswerExposure(exposureBase, 'possible', 1);
  assert.equal(downgrade.updated, false);
  assert.equal(downgrade.reason, 'no_downgrade');
  assert.equal(downgrade.exposure, 'confirmed');
  assert.equal(store.setAnswerExposure(exposureBase, 'none', 1).exposure, 'confirmed');
  assert.equal(store.rollbackAnswerExposure(exposureBase, 1).reason, 'confirmed_no_rollback');
  assert.equal(store.getAnswerState(exposureBase).exposure, 'confirmed');
  clock += lease;
  assert.deepEqual(store.claimAnswer(exposureBase, 'feishu:oc_g1', lease, clock), { claimed: false, reason: 'exposure_confirmed' });

  const rollbackBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_3:v1';
  store.claimAnswer(rollbackBase, 'feishu:oc_g1', lease, clock);
  assert.equal(store.rollbackAnswerExposure(rollbackBase, 1).reason, 'not_possible');
  store.setAnswerExposure(rollbackBase, 'possible', 1);
  assert.equal(store.rollbackAnswerExposure(rollbackBase, 1).updated, true);
  assert.equal(store.getAnswerState(rollbackBase).exposure, 'none');
  assert.equal(store.getAnswerState(rollbackBase).deliveryAttempts, 0);

  const budgetBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_4:v1';
  store.claimAnswer(budgetBase, 'feishu:oc_g1', lease, clock);
  assert.equal(store.setAnswerExposure(budgetBase, 'possible', 1).updated, true);
  assert.equal(store.renewAnswerLease(budgetBase, 1).renewed, true);
  assert.equal(store.getAnswerState(budgetBase).deliveryAttempts, 0);
  const attempt1 = store.incrementAnswerDeliveryAttempt(budgetBase, 1);
  assert.equal(attempt1.allowed, true);
  assert.equal(attempt1.deliveryAttempts, 1);
  const attempt2 = store.incrementAnswerDeliveryAttempt(budgetBase, 1);
  assert.equal(attempt2.allowed, true);
  assert.equal(attempt2.deliveryAttempts, 2);
  const exhausted = store.incrementAnswerDeliveryAttempt(budgetBase, 1);
  assert.equal(exhausted.allowed, false);
  assert.equal(exhausted.reason, 'budget_exhausted');
  assert.equal(exhausted.deliveryAttempts, 2);
  assert.equal(store.getAnswerState(budgetBase).deliveryAttempts, 2);
  assert.equal(store.setAnswerExposure(budgetBase, 'confirmed', 1).updated, true);
  assert.equal(store.getAnswerState(budgetBase).deliveryAttempts, 2);
  const unknown = store.markAnswerUnknown(budgetBase, 1, 'timeout');
  assert.equal(unknown.updated, true);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.exposure, 'confirmed');
  assert.equal(unknown.deliveryAttempts, 2);
  assert.equal(unknown.reason, 'timeout');
  state = store.getAnswerState(budgetBase);
  assert.equal(state.status, 'unknown');
  assert.equal(state.exposure, 'confirmed');
  assert.equal(state.deliveryAttempts, 2);
  assert.equal(state.reason, 'timeout');
  assert.deepEqual(store.claimAnswer(budgetBase, 'feishu:oc_g1', lease, clock + lease * 2), { claimed: false, reason: 'unknown' });

  const corruptBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_5:v1';
  store.claimAnswer(corruptBase, 'feishu:oc_g1', lease, clock);
  store.db.prepare('UPDATE outbox SET last_error = ? WHERE dedupe_key = ?').run('not-json', `${corruptBase}:answered`);
  assert.equal(store.incrementAnswerDeliveryAttempt(corruptBase, 1).reason, 'delivery_state_unreadable');
  assert.equal(store.markAnswerFailed(corruptBase, 1, 'x').reason, 'delivery_state_unreadable');
  assert.equal(store.getAnswerState(corruptBase).deliveryStateValid, false);

  const failedBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_6:v1';
  store.claimAnswer(failedBase, 'feishu:oc_g1', lease, clock);
  store.setAnswerExposure(failedBase, 'possible', 1);
  const failedWhileExposed = store.markAnswerFailed(failedBase, 1, 'rejected');
  assert.equal(failedWhileExposed.updated, false);
  assert.equal(failedWhileExposed.reason, 'exposure_possible');
  store.rollbackAnswerExposure(failedBase, 1);
  store.incrementAnswerDeliveryAttempt(failedBase, 1);
  const failed = store.markAnswerFailed(failedBase, 1, 'cancelled:target_recalled');
  assert.equal(failed.updated, true);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.deliveryAttempts, 1);
  assert.equal(failed.reason, 'cancelled:target_recalled');
  state = store.getAnswerState(failedBase);
  assert.equal(state.status, 'failed');
  assert.equal(state.exposure, 'none');
  assert.equal(state.deliveryAttempts, 1);
  const reclaimed = store.claimAnswer(failedBase, 'feishu:oc_g1', lease, clock);
  assert.deepEqual(reclaimed, { claimed: true, attempt: 2 });
  assert.equal(store.getAnswerState(failedBase).deliveryAttempts, 0);
  assert.equal(store.getAnswerState(failedBase).reason, null);
  assert.equal(store.db.prepare('SELECT text FROM outbox WHERE dedupe_key = ?').get(`${failedBase}:answered`).text, '[answer-claim]');

  const cardBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_7:v1';
  const cardKey = `${cardBase}:card`;
  store.claimAnswer(cardBase, 'feishu:oc_g1', lease, clock);
  store.incrementAnswerDeliveryAttempt(cardBase, 1);
  store.setAnswerExposure(cardBase, 'possible', 1);
  const sentCard = store.markAnswerSent(cardBase, 1, {
    carrierKind: 'card',
    carrierKey: cardKey,
    providerMessageId: 'feishu:om_card_main',
  });
  assert.equal(sentCard.updated, true);
  assert.equal(sentCard.status, 'sent');
  assert.equal(sentCard.exposure, 'confirmed');
  const answeredCard = store.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${cardBase}:answered`);
  assert.equal(answeredCard.status, 'sent');
  assert.equal(answeredCard.text, '[answer-claim:exposed]');
  assert.equal(answeredCard.last_error, '{"deliveryAttempts":1,"reason":null}');
  const carrier = store.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${cardBase}:final-carrier`);
  assert.equal(carrier.text, `[final-carrier:card:${cardKey}]`);
  assert.equal(carrier.provider_message_id, 'feishu:om_card_main');
  assert.equal(carrier.status, 'sent');
  assert.deepEqual(store.getAnswerState(cardBase).finalCarrier, {
    carrierKind: 'card',
    carrierKey: cardKey,
    providerMessageId: 'feishu:om_card_main',
  });
  assert.deepEqual(store.claimAnswer(cardBase, 'feishu:oc_g1', lease, clock + lease * 3), { claimed: false, reason: 'sent' });
  assert.equal(store.markAnswerFailed(cardBase, 1, 'late').updated, false);
  assert.equal(store.markAnswerUnknown(cardBase, 1, 'late').updated, false);
  assert.equal(store.getAnswerState(cardBase).status, 'sent');
  assert.throws(() => store.markAnswerSent(cardBase, 1, {
    carrierKind: 'card',
    carrierKey: `${cardBase}:card:a1:cont:1`,
    providerMessageId: 'feishu:om_bad',
  }), /不属于当前回答的主载体卡片/);

  const textBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_8:v1';
  store.claimAnswer(textBase, 'feishu:oc_g1', lease, clock);
  const sentText = store.markAnswerSent(textBase, 1, { carrierKind: 'text', providerMessageId: 'feishu:om_text_main' });
  assert.equal(sentText.updated, true);
  assert.deepEqual(store.getAnswerState(textBase).finalCarrier, {
    carrierKind: 'text',
    carrierKey: null,
    providerMessageId: 'feishu:om_text_main',
  });
  assert.equal(store.db.prepare('SELECT text FROM outbox WHERE dedupe_key = ?').get(`${textBase}:final-carrier`).text, '[final-carrier:text]');

  const lateBase = 'reply:colleague-1:feishu:oc_g1:feishu:om_9:v1';
  store.claimAnswer(lateBase, 'feishu:oc_g1', lease, clock);
  clock += lease;
  store.claimAnswer(lateBase, 'feishu:oc_g1', lease, clock);
  store.markAnswerSent(lateBase, 2, { carrierKind: 'text', providerMessageId: 'feishu:om_late_text' });
  assert.equal(store.markAnswerFailed(lateBase, 1, 'late failure').updated, false);
  assert.equal(store.markAnswerSent(lateBase, 1, { carrierKind: 'text', providerMessageId: 'feishu:om_late_old' }).updated, false);
  state = store.getAnswerState(lateBase);
  assert.equal(state.status, 'sent');
  assert.equal(state.attempt, 2);
  assert.equal(state.finalCarrier.providerMessageId, 'feishu:om_late_text');
});

test('card instances allocate independently, create intents and close with control rows', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_000_000 });
  const base = 'reply:colleague-1:feishu:oc_card:feishu:om_1:v1';
  const first = store.allocateCardInstance(base, { chatId: 'feishu:oc_card' });
  assert.deepEqual(first, { instance: 1, cardKey: `${base}:card` });
  const second = store.allocateCardInstance(base, { chatId: 'feishu:oc_card' });
  assert.deepEqual(second, { instance: 2, cardKey: `${base}:card:i2` });
  const created = store.createCardOutboxIntent({
    baseKey: base,
    chatId: 'feishu:oc_card',
    replyToMessageId: 'feishu:om_1',
    text: '排队中',
  });
  assert.equal(created.created, true);
  assert.equal(created.instance, 3);
  assert.equal(created.cardKey, `${base}:card:i3`);
  assert.equal(created.entry.status, 'pending');
  assert.equal(created.entry.text, '排队中');
  const duplicate = store.createCardOutboxIntent({
    baseKey: base,
    chatId: 'feishu:oc_card',
    text: '不应覆盖',
    instance: 3,
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.entry.text, '排队中');
  assert.throws(() => store.allocateCardInstance(base, { chatId: 'feishu:oc_other' }), /chatId 与回答键不一致/);

  store.saveChatSummary({ chatId: 'feishu:oc_card', summary: '关闭前摘要' });
  const generationBefore = store.getChatSummaryState('feishu:oc_card').generation;
  const closed = store.closeCardInstance(`${base}:card:i2`, {
    outcome: 'merged',
    providerMessageId: 'feishu:om_gray_card',
  });
  assert.equal(closed.closed, true);
  assert.equal(closed.alreadyClosed, false);
  assert.equal(closed.outcome, 'merged');
  assert.equal(closed.entry.dedupeKey, `${base}:card:i2:closed`);
  assert.equal(closed.entry.text, '[card-closed:merged]');
  assert.equal(closed.entry.providerMessageId, 'feishu:om_gray_card');
  assert.equal(closed.entry.status, 'sent');
  assert.equal(store.isCardClosed(`${base}:card:i2`), true);
  assert.equal(store.isCardClosed(`${base}:card:i3`), false);
  assert.equal(store.getChatSummaryState('feishu:oc_card').generation, generationBefore + 1);
  assert.equal(store.getChatSummary('feishu:oc_card'), null);
  const repeatClose = store.closeCardInstance(`${base}:card:i2`, { outcome: 'silent' });
  assert.equal(repeatClose.closed, false);
  assert.equal(repeatClose.alreadyClosed, true);
  assert.equal(store.db.prepare('SELECT text FROM outbox WHERE dedupe_key = ?').get(`${base}:card:i2:closed`).text, '[card-closed:merged]');
  assert.throws(() => store.closeCardInstance(`${base}:card:i2`, { outcome: 'invented' }), /未知的卡片关闭结局/);
  assert.throws(() => store.closeCardInstance('bad-key'), /不是合法的卡片实例键/);

  const pendingClose = store.closeCardInstance(`${base}:card:i3`, { outcome: 'cancelled' });
  assert.equal(pendingClose.instanceEntry.status, 'failed');
  assert.equal(pendingClose.instanceEntry.lastError, 'card-closed:cancelled');
  assert.equal(store.getOutbox(created.entry.id).status, 'failed');

  const contKey = `${base}:card:a1:cont:1`;
  const contCreated = store.createCardOutboxIntent({
    baseKey: base,
    chatId: 'feishu:oc_card',
    text: '续卡',
    instance: 4,
  });
  assert.equal(contCreated.cardKey, `${base}:card:i4`);
  sendOutbox(store, contKey, 'feishu:oc_card', '续卡内容', 'feishu:om_cont_1');
  const contClosed = store.closeCardInstance(contKey, { outcome: 'cancelled', providerMessageId: 'feishu:om_cont_1' });
  assert.equal(contClosed.closed, true);
  assert.equal(contClosed.entry.dedupeKey, `${contKey}:closed`);
  assert.equal(store.isCardClosed(contKey), true);
});

test('listSentOutbox filters control rows and non-final carriers before LIMIT and applies recall veto', async (t) => {
  let clock = 1_700_000_000_000;
  const { store, dbPath } = await withStore(t, { now: () => clock });
  const chat = 'feishu:oc_vis';
  const base = `reply:colleague-1:${chat}:feishu:om_1:v1`;
  const mainCardKey = `${base}:card`;
  store.claimAnswer(base, chat, 120000, clock);
  sendOutbox(store, mainCardKey, chat, '最终回答正文', 'feishu:om_card_main');
  store.markAnswerSent(base, 1, { carrierKind: 'card', carrierKey: mainCardKey, providerMessageId: 'feishu:om_card_main' });

  clock += 10;
  sendOutbox(store, `${base}:card:i2`, chat, '非最终思考卡', 'feishu:om_thinking_card');
  clock += 10;
  sendOutbox(store, `${base}:card:i3`, chat, '灰卡内容', 'feishu:om_gray_card');
  store.closeCardInstance(`${base}:card:i3`, { outcome: 'cancelled', providerMessageId: 'feishu:om_gray_card' });
  clock += 10;
  sendOutbox(store, `${mainCardKey}:a1:cont:1`, chat, '续卡内容', 'feishu:om_cont_1');
  clock += 10;
  sendOutbox(store, `${base}:card:a1:cont:2`, chat, '已关闭续卡', 'feishu:om_cont_2');
  store.closeCardInstance(`${base}:card:a1:cont:2`, { outcome: 'cancelled', providerMessageId: 'feishu:om_cont_2' });
  clock += 10;
  sendOutbox(store, `${base}:a1:text:1`, chat, '直接文本续段一', 'feishu:om_text_1');
  clock += 10;
  sendOutbox(store, `${base}:a1:text:2`, chat, '直接文本续段二', 'feishu:om_text_2');
  clock += 10;
  sendOutbox(store, `${mainCardKey}:a1:cont:1:a1:text:0`, chat, '续卡回退文本', 'feishu:om_fallback_text');
  clock += 10;
  sendOutbox(store, `${mainCardKey}:a1:text:0`, chat, '卡内文本', 'feishu:om_card_main');
  clock += 10;
  sendOutbox(store, `attachment:colleague-1:${chat}:feishu:om_1:v1:a1:i1:0:报告.pdf`, chat, '附件说明', 'feishu:om_attachment');
  clock += 10;
  sendOutbox(store, `${base}:a1:i1:notice:0`, chat, '附件通知', 'feishu:om_notice');
  clock += 10;
  store.createOutboxIntent({ dedupeKey: `${base}:card:i4`, chatId: chat, text: '活动排队卡' });
  clock += 10;
  sendOutbox(store, `${base}:a1:text:3`, chat, '[answer-claim] 真实回答文本', 'feishu:om_real_control_like');
  clock += 10;
  sendOutbox(store, 'legacy:thinking', chat, '正在处理…', 'feishu:om_legacy_thinking');
  sendOutbox(store, 'legacy:queued', chat, '已排队', 'feishu:om_legacy_queued');
  sendOutbox(store, 'legacy:answer', chat, '旧版真实回答', 'feishu:om_legacy_answer');

  const all = store.listSentOutbox(chat, 100);
  const texts = all.map((entry) => entry.text);
  assert.deepEqual(texts.sort(), [
    '[answer-claim] 真实回答文本',
    '续卡内容',
    '续卡回退文本',
    '旧版真实回答',
    '最终回答正文',
    '直接文本续段一',
    '直接文本续段二',
    '附件说明',
    '附件通知',
  ].sort());
  assert.equal(texts.includes('最终回答正文'), true);
  assert.equal(texts.includes('非最终思考卡'), false);
  assert.equal(texts.includes('灰卡内容'), false);
  assert.equal(texts.includes('已关闭续卡'), false);
  assert.equal(texts.includes('卡内文本'), false);
  assert.equal(texts.includes('活动排队卡'), false);
  assert.equal(texts.includes('正在处理…'), false);
  assert.equal(texts.includes('已排队'), false);
  assert.equal(texts.includes('[card-closed:cancelled]'), false);
  assert.equal(texts.includes('[final-carrier:card:' + mainCardKey + ']'), false);
  assert.equal(all.some((entry) => entry.dedupeKey.endsWith(':answered')), false);
  assert.equal(all.some((entry) => entry.dedupeKey.endsWith(':closed')), false);
  assert.equal(all.some((entry) => entry.dedupeKey.endsWith(':final-carrier')), false);

  const limited = store.listSentOutbox(chat, 9);
  assert.deepEqual(limited.map((entry) => entry.text).sort(), texts.sort());
  const limitedTwo = store.listSentOutbox(chat, 2);
  assert.deepEqual(limitedTwo.map((entry) => entry.text), ['[answer-claim] 真实回答文本', '旧版真实回答']);

  store.recordRecallTombstone('feishu:om_cont_1');
  const afterContRecall = store.listSentOutbox(chat, 100);
  assert.equal(afterContRecall.some((entry) => entry.text === '续卡内容'), false);
  assert.equal(afterContRecall.some((entry) => entry.text === '续卡回退文本'), true);
  assert.equal(afterContRecall.some((entry) => entry.text === '最终回答正文'), true);
  assert.deepEqual(store.claimAnswer(base, chat, 120000, clock + 200000), { claimed: false, reason: 'sent' });
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_text_2', eventId: 'e_vis_1', chatId: chat, contentText: '直接文本续段二', createdAt: 5000 }));
  store.db.prepare('UPDATE messages SET deleted = 1 WHERE message_id = ?').run('feishu:om_text_2');
  const afterDeletedComponent = store.listSentOutbox(chat, 100);
  assert.equal(afterDeletedComponent.some((entry) => entry.text === '直接文本续段二'), false);
  assert.equal(afterDeletedComponent.some((entry) => entry.text === '直接文本续段一'), true);

  store.recordRecallTombstone('feishu:om_card_main');
  const afterMainRecall = store.listSentOutbox(chat, 100);
  assert.equal(afterMainRecall.some((entry) => entry.text === '最终回答正文'), false);
  assert.equal(afterMainRecall.some((entry) => entry.text === '卡内文本'), false);
  assert.deepEqual(store.claimAnswer(base, chat, 120000, clock + 400000), { claimed: false, reason: 'sent' });

  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.listSentOutbox(chat, 100).some((entry) => entry.text === '最终回答正文'), false);
    assert.equal(reopened.listSentOutbox(chat, 100).some((entry) => entry.text === '续卡内容'), false);
    assert.equal(reopened.listSentOutbox(chat, 100).some((entry) => entry.text === '续卡回退文本'), true);
  } finally {
    reopened.close();
  }
});

test('listMessagesForSummary hides non-final colleague carriers before LIMIT and honors recall veto', async (t) => {
  let clock = 1_700_000_000_000;
  const { store } = await withStore(t, { now: () => clock });
  const chat = 'feishu:oc_sum';
  const base = `reply:colleague-1:${chat}:feishu:om_1:v1`;
  const mainCardKey = `${base}:card`;
  store.claimAnswer(base, chat, 120000, clock);
  sendOutbox(store, mainCardKey, chat, '最终卡内容', 'feishu:om_sum_card');
  store.markAnswerSent(base, 1, { carrierKind: 'card', carrierKey: mainCardKey, providerMessageId: 'feishu:om_sum_card' });

  const recordSummaryMessage = (messageId, contentText, createdAt) => {
    store.recordInboundMessage(inbound({
      messageId,
      eventId: `evt_${messageId}`,
      chatId: chat,
      senderType: 'app',
      senderId: 'cli_bot',
      senderName: '小同',
      contentText,
      createdAt,
      updateTime: createdAt,
    }));
  };
  recordSummaryMessage('feishu:om_sum_card', '最终卡内容', 100);
  sendOutbox(store, `${base}:card:i2`, chat, '非最终思考卡', 'feishu:om_sum_thinking');
  recordSummaryMessage('feishu:om_sum_thinking', '非最终思考卡', 200);
  sendOutbox(store, `${base}:card:i3`, chat, '灰卡内容', 'feishu:om_sum_closed');
  store.closeCardInstance(`${base}:card:i3`, { outcome: 'cancelled', providerMessageId: 'feishu:om_sum_closed' });
  recordSummaryMessage('feishu:om_sum_closed', '灰卡内容', 300);
  sendOutbox(store, `${mainCardKey}:a1:cont:1`, chat, '续卡内容', 'feishu:om_sum_cont');
  recordSummaryMessage('feishu:om_sum_cont', '续卡内容', 400);
  sendOutbox(store, `${mainCardKey}:a1:text:0`, chat, '卡内文本', 'feishu:om_sum_inner');
  recordSummaryMessage('feishu:om_sum_inner', '卡内文本', 450);
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_sum_human',
    eventId: 'evt_human',
    chatId: chat,
    contentText: '真人消息',
    createdAt: 500,
    updateTime: 500,
  }));
  sendOutbox(store, `${base}:card:i4`, chat, '迟到非最终卡', 'feishu:om_sum_hidden_late');
  recordSummaryMessage('feishu:om_sum_hidden_late', '迟到非最终卡', 600);
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_sum_human2',
    eventId: 'evt_human2',
    chatId: chat,
    contentText: '第二条真人消息',
    createdAt: 550,
    updateTime: 550,
  }));

  const all = store.listMessagesForSummary(chat, { limit: 100 }).map((entry) => entry.messageId);
  assert.deepEqual(all, ['feishu:om_sum_card', 'feishu:om_sum_cont', 'feishu:om_sum_human', 'feishu:om_sum_human2']);
  const latestTwo = store.listMessagesForSummary(chat, { latest: true, limit: 2 }).map((entry) => entry.messageId);
  assert.deepEqual(latestTwo, ['feishu:om_sum_human', 'feishu:om_sum_human2']);
  const latestThree = store.listMessagesForSummary(chat, { latest: true, limit: 3 }).map((entry) => entry.messageId);
  assert.deepEqual(latestThree, ['feishu:om_sum_cont', 'feishu:om_sum_human', 'feishu:om_sum_human2']);

  store.recordRecallTombstone('feishu:om_sum_cont');
  const afterRecall = store.listMessagesForSummary(chat, { limit: 100 }).map((entry) => entry.messageId);
  assert.equal(afterRecall.includes('feishu:om_sum_cont'), false);
  assert.equal(afterRecall.includes('feishu:om_sum_card'), true);
  assert.equal(afterRecall.includes('feishu:om_sum_human'), true);

  const threadMessages = store.listMessagesForSummary(chat, { threadKey: 'feishu:om_sum_human', limit: 100 });
  assert.deepEqual(threadMessages.map((entry) => entry.messageId), ['feishu:om_sum_human']);
});

test('versioned answer keys accept contentVersion hex and vEmpty versions', async (t) => {
  const { store } = await withStore(t);
  const hexBase = 'reply:colleague-1:feishu:oc_hex:feishu:om_hex:v3f9a1c2b4d5e';
  const claim = store.claimAnswer(hexBase, 'feishu:oc_hex');
  assert.deepEqual(claim, { claimed: true, attempt: 1 });
  assert.equal(store.setAnswerExposure(hexBase, 'possible', claim.attempt).updated, true);
  const card = store.allocateCardInstance(hexBase, { chatId: 'feishu:oc_hex' });
  assert.equal(card.cardKey, `${hexBase}:card`);
  const intent = store.createCardOutboxIntent({ baseKey: hexBase, chatId: 'feishu:oc_hex', replyToMessageId: 'feishu:om_hex', text: '最终回答', instance: card.instance });
  assert.equal(intent.created, true);
  const sent = store.markAnswerSent(hexBase, claim.attempt, { carrierKind: 'card', carrierKey: card.cardKey, providerMessageId: 'feishu:om_final_hex' });
  assert.equal(sent.updated, true);
  assert.equal(store.getAnswerState(hexBase).status, 'sent');

  const emptyBase = 'reply:colleague-1:feishu:oc_hex:feishu:om_empty:vvEmpty';
  assert.equal(store.claimAnswer(emptyBase, 'feishu:oc_hex').claimed, true);
  store.close();
});

test('pending question requests persist, update partial answers and list per colleague', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-question-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath: path.join(dir, 'colleague.db') });
  try {
    const base = {
      id: 'q_1',
      code: 'ABCDEF',
      colleagueId: 'colleague-1',
      colleagueLabel: '小同',
      chatId: 'feishu:oc_g1',
      replyToMessageId: 'feishu:om_1',
      replyInThread: false,
      requesterName: 'Alice',
      requesterId: 'ou_alice',
      questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '继续' }] }],
      answers: [],
      authorizedIds: ['ou_admin', 'ou_alice'],
      authorizedPeople: [{ id: 'ou_alice', name: 'Alice' }],
      createdAt: 1_700_000_000_000,
      messageId: 'feishu:om_card_1',
    };
    store.savePendingQuestion(base);
    store.savePendingQuestion({ ...base, answers: [['q1', { selected: ['继续'], custom: '' }]] });
    const rows = store.listPendingQuestions('colleague-1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, 'feishu:om_card_1');
    assert.deepEqual(rows[0].authorizedIds, ['ou_admin', 'ou_alice']);
    assert.deepEqual(rows[0].answers, [['q1', { selected: ['继续'], custom: '' }]]);
    assert.deepEqual(store.listPendingQuestions('colleague-2'), []);
    assert.equal(store.listPendingQuestions().length, 1);
    store.db.prepare('INSERT INTO question_requests(id, colleague_id, chat_id, message_id, payload_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run('q_bad', 'colleague-1', 'feishu:oc_g1', 'feishu:om_bad', 'not-json', 1);
    assert.equal(store.listPendingQuestions('colleague-1').length, 1, '损坏记录不参与恢复');
    assert.equal(store.deletePendingQuestion('q_1'), true);
    assert.equal(store.deletePendingQuestion('q_1'), false);
    assert.deepEqual(store.listPendingQuestions('colleague-1'), []);
  } finally {
    store.close();
  }
});

test('purgeAllContent clears message bodies, indexes, memories, summaries and outbox but keeps lifecycle metadata', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-purge-all-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  try {
    store.recordInboundMessage({
      eventId: 'evt_p1', messageId: 'feishu:om_p1', chatId: 'feishu:oc_g1', chatType: 'group',
      senderId: 'ou_a', senderType: 'user', senderName: 'A', msgType: 'text',
      contentText: '需要清理的正文', rawContent: '{"text":"需要清理的正文"}', mentions: [],
      mentionedAccount: false, createdAt: 1000,
    });
    store.createMemory({ id: 'mem_p1', chatId: 'feishu:oc_g1', content: '需要清理的记忆' });
    store.saveChatSummary({ chatId: 'feishu:oc_g1', summary: '需要清理的摘要' });
    store.createOutboxIntent({ dedupeKey: 'purge:k1', chatId: 'feishu:oc_g1', text: '出站正文' });
    store.createAgentOutboxIntent({ dedupeKey: 'purge:a1', chatId: 'feishu:oc_g1', msgType: 'text', content: '代发正文' });
    store.setMeta('identity_epoch', '3');
    store.setMeta('lifecycle_state', 'deleting');
    const counts = store.purgeAllContent({ now: 5000 });
    assert.equal(counts.messages, 1);
    assert.ok(counts.fts >= 1);
    assert.equal(counts.memories, 1);
    assert.equal(counts.summaries, 1);
    assert.equal(counts.outbox, 1);
    assert.equal(counts.agentOutbox, 1);
    const message = store.getMessage('feishu:om_p1');
    assert.equal(message.contentText, null);
    assert.equal(message.rawContent, null);
    assert.equal(store.searchMessagesInChat('feishu:oc_g1', '需要清理的正文').length, 0);
    assert.equal(store.getMemory('mem_p1'), null);
    assert.equal(store.listOutbox(10).length, 0);
    assert.equal(store.listAgentOutbox(10).length, 0);
    assert.equal(store.getMeta('identity_epoch'), '3');
    assert.equal(store.getMeta('lifecycle_state'), 'deleting');
  } finally {
    store.close();
  }
});

test('attachment reviews persist, update the card message id and list per colleague', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-attachment-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  try {
    store.saveAttachmentReview({
      id: 'rev_1', colleagueId: 'c1', colleagueLabel: '小同', chatId: 'feishu:oc_g1', messageId: 'feishu:om_r1',
      fileName: 'report.md', authorizedIds: ['ou_a'], authorizedPeople: [{ id: 'ou_a', name: '管理员' }], createdAt: 1000,
    });
    store.saveAttachmentReview({
      id: 'rev_1', colleagueId: 'c1', colleagueLabel: '小同', chatId: 'feishu:oc_g1', messageId: 'feishu:om_r2',
      fileName: 'report.md', authorizedIds: ['ou_a'], authorizedPeople: [{ id: 'ou_a', name: '管理员' }], createdAt: 1000,
    });
    const rows = store.listAttachmentReviews('c1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, 'feishu:om_r2');
    assert.equal(rows[0].colleagueLabel, '小同');
    assert.deepEqual(rows[0].authorizedIds, ['ou_a']);
    assert.deepEqual(store.listAttachmentReviews('c2'), []);
    assert.equal(store.deleteAttachmentReview('rev_1'), true);
    assert.equal(store.deleteAttachmentReview('rev_1'), false);
    assert.deepEqual(store.listAttachmentReviews('c1'), []);
  } finally {
    store.close();
  }
});

test('pending groups track member cycle evidence and auto-enable consumption', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-pending-cycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  try {
    store.recordPendingGroup('feishu:oc_g1', { addedBy: 'ou_a', memberVersion: 2, eventId: 'evt_1', now: 1000 });
    let row = store.getPendingGroup('feishu:oc_g1');
    assert.equal(row.addedBy, 'ou_a');
    assert.equal(row.memberVersion, 2);
    assert.equal(row.addedByEventId, 'evt_1');
    assert.equal(row.autoEnableConsumed, false);
    assert.equal(store.markPendingGroupConsumed('feishu:oc_g1', { memberVersion: 2, intentId: 'intent_1', now: 2000 }), true);
    row = store.getPendingGroup('feishu:oc_g1');
    assert.equal(row.autoEnableConsumed, true);
    assert.equal(row.autoEnableConsumedIntentId, 'intent_1');
    assert.equal(store.markPendingGroupConsumed('feishu:oc_g1', { memberVersion: 2, intentId: 'intent_2', now: 3000 }), false);

    store.recordPendingGroup('feishu:oc_g1', { addedBy: null, memberVersion: 3, eventId: 'evt_2', now: 4000 });
    row = store.getPendingGroup('feishu:oc_g1');
    assert.equal(row.memberVersion, 3);
    assert.equal(row.addedBy, null, '新周期不继承旧添加人');
    assert.equal(row.addedByEventId, 'evt_2');
    assert.equal(row.autoEnableConsumed, false);
    assert.equal(row.autoEnableConsumedAt, null);
    assert.equal(row.autoEnableConsumedIntentId, null);

    store.recordPendingGroup('feishu:oc_g1', { addedBy: null, now: 5000 });
    row = store.getPendingGroup('feishu:oc_g1');
    assert.equal(row.memberVersion, 3);
    assert.equal(row.addedBy, null);
    assert.equal(row.addedByEventId, 'evt_2');
    store.recordPendingGroup('feishu:oc_g1', { addedBy: 'ou_b', memberVersion: 3, eventId: 'evt_3', now: 6000 });
    row = store.getPendingGroup('feishu:oc_g1');
    assert.equal(row.addedBy, 'ou_b');
    assert.equal(row.addedByEventId, 'evt_3');
    assert.equal(store.listPendingGroups().length, 1);
  } finally {
    store.close();
  }
});

test('outbox intents persist staging metadata and accept expanded terminal statuses', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-outbox-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  try {
    const created = store.createOutboxIntent({
      dedupeKey: 'meta:1', chatId: 'feishu:oc_g1', replyToMessageId: 'feishu:om_1', text: '[附件] a.png',
      purpose: 'attachment', kind: 'image', orderIndex: 2, isFinal: true, expiresAt: 5000, payload: { name: 'a.png' },
    });
    assert.equal(created.created, true);
    const entry = created.entry;
    assert.equal(entry.purpose, 'attachment');
    assert.equal(entry.kind, 'image');
    assert.equal(entry.stage, 'intent');
    assert.equal(entry.orderIndex, 2);
    assert.equal(entry.isFinal, true);
    assert.equal(entry.expiresAt, 5000);
    assert.deepEqual(entry.payload, { name: 'a.png' });
    assert.equal(entry.bootId, null);
    const sending = store.updateOutboxStatus(entry.id, 'sending', { bootId: 'boot-1' });
    assert.equal(sending.stage, 'sending');
    assert.equal(sending.bootId, 'boot-1');
    const failed = store.updateOutboxStatus(entry.id, 'failed', { error: 'rate limited', nextAttemptAt: 9000 });
    assert.equal(failed.stage, 'failed');
    assert.equal(failed.nextAttemptAt, 9000);
    assert.equal(failed.bootId, 'boot-1');
    const cancelled = store.updateOutboxStatus(entry.id, 'cancelled', { error: 'user cancelled' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.stage, 'cancelled');
    for (const status of ['superseded', 'expired']) {
      const other = store.createOutboxIntent({ dedupeKey: `meta:${status}`, chatId: 'feishu:oc_g1', text: 'x' });
      assert.equal(store.updateOutboxStatus(other.entry.id, status).status, status);
    }
    const defaultEntry = store.createOutboxIntent({ dedupeKey: 'meta:default', chatId: 'feishu:oc_g1', text: 'y' }).entry;
    assert.equal(defaultEntry.purpose, 'text');
    assert.equal(defaultEntry.stage, 'intent');
    assert.equal(defaultEntry.isFinal, false);
  } finally {
    store.close();
  }
});

test('message reply state updates and accepted-message recovery query filters by sender, deletion and age', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-reply-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  try {
    const base = {
      eventId: 'evt_rs1', messageId: 'feishu:om_rs1', chatId: 'feishu:oc_g1', chatType: 'group', senderId: 'ou_a',
      senderType: 'user', senderName: 'A', msgType: 'text', contentText: 'hi', rawContent: '{"text":"hi"}',
      mentions: [], mentionedAccount: false, createdAt: 1000,
    };
    store.recordInboundMessage(base);
    assert.equal(store.getMessage('feishu:om_rs1').replyState, 'new');
    assert.equal(store.updateMessageReplyState('feishu:om_rs1', { replyState: 'accepted', phase: 'accepted', runId: 'run_1' }), true);
    const message = store.getMessage('feishu:om_rs1');
    assert.equal(message.replyState, 'accepted');
    assert.equal(message.inboundPhase, 'accepted');
    assert.equal(message.replyRunId, 'run_1');
    assert.deepEqual(store.listAcceptedMessages({ since: 0 }).map((item) => item.messageId), ['feishu:om_rs1']);
    assert.deepEqual(store.listAcceptedMessages({ since: 2000 }), []);
    store.recordInboundMessage({ ...base, eventId: 'evt_rs2', messageId: 'feishu:om_rs2', senderType: 'bot' });
    store.updateMessageReplyState('feishu:om_rs2', { replyState: 'accepted', phase: 'accepted' });
    assert.deepEqual(store.listAcceptedMessages({ since: 0 }).map((item) => item.messageId), ['feishu:om_rs1']);
    store.markMessageDeleted('feishu:om_rs1');
    assert.deepEqual(store.listAcceptedMessages({ since: 0 }), []);
    assert.equal(store.updateMessageReplyState('feishu:om_rs1', {}), false);
  } finally {
    store.close();
  }
});

test('startup outbox reconciliation expires rows past their expiry instead of marking unknown', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-outbox-expire-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  try {
    const expired = store.createOutboxIntent({ dedupeKey: 'exp:1', chatId: 'feishu:oc_g1', text: 'x', expiresAt: 4000 });
    store.updateOutboxStatus(expired.entry.id, 'sending', { bootId: 'boot-1' });
    const pendingExpired = store.createOutboxIntent({ dedupeKey: 'exp:2', chatId: 'feishu:oc_g1', text: 'y', expiresAt: 4000 });
    assert.equal(pendingExpired.created, true);
    const stillValid = store.createOutboxIntent({ dedupeKey: 'exp:3', chatId: 'feishu:oc_g1', text: 'z', expiresAt: 9000 });
    store.updateOutboxStatus(stillValid.entry.id, 'sending');
    const result = store.reconcileOutboxOnStartup({ now: 5000 });
    assert.equal(result.expired, 2);
    assert.equal(result.outbox, 1);
    const rows = store.listOutbox(20);
    assert.equal(rows.find((row) => row.dedupeKey === 'exp:1').status, 'expired');
    assert.equal(rows.find((row) => row.dedupeKey === 'exp:1').stage, 'expired');
    assert.equal(rows.find((row) => row.dedupeKey === 'exp:2').status, 'expired');
    assert.equal(rows.find((row) => row.dedupeKey === 'exp:3').status, 'unknown');
    assert.equal(store.reconcileOutboxOnStartup({ now: 6000 }).expired, 0);
  } finally {
    store.close();
  }
});

test('chat model state persists overrides and following defaults per role and chat scope', async (t) => {
  let now = 1000;
  const { store, dbPath } = await withStore(t, { now: () => now });
  const key = 'colleague-1:feishu:oc_g1';
  const threadKey = `${key}:thread-1`;
  store.setChatModelOverride(key, 'primary', { provider: 'p1', model: 'm1', reasoningEffort: 'high' });
  store.setChatModelOverride(key, 'auxiliary', { provider: 'p2', model: 'm2' });
  store.setChatModelOverride(threadKey, 'primary', { provider: 'p3', model: 'm3' });
  store.setChatModelOverride('colleague-1:feishu:oc_g2', 'primary', { provider: 'p4', model: 'm4' });
  store.setChatModelOverride('colleague-2:feishu:oc_g1', 'primary', { provider: 'p5', model: 'm5' });

  assert.deepEqual(store.getChatModelState(key, 'primary'), {
    chatKey: key,
    role: 'primary',
    followingDefault: false,
    provider: 'p1',
    model: 'm1',
    reasoningEffort: 'high',
    updatedAt: 1000,
  });
  assert.deepEqual(store.getChatModelState(key, 'auxiliary'), {
    chatKey: key,
    role: 'auxiliary',
    followingDefault: false,
    provider: 'p2',
    model: 'm2',
    reasoningEffort: null,
    updatedAt: 1000,
  });
  assert.deepEqual(store.listChatModelStates(key).map((row) => row.role), ['auxiliary', 'primary']);
  assert.equal(store.getChatModelState('colleague-1:feishu:oc_unknown', 'primary'), null);
  assert.throws(() => store.getChatModelState(key, 'other'), /role/);
  assert.throws(() => store.setChatModelOverride(key, 'primary', { provider: '', model: 'm1' }), /provider/);
  assert.throws(() => store.setChatModelOverride(key, 'primary', { provider: 'p1', model: 'm1', reasoningEffort: '' }), /reasoningEffort/);

  store.close();
  const reopened = openColleagueStore({ dbPath, now: () => 2000 });
  assert.deepEqual(reopened.getChatModelState(key, 'primary'), {
    chatKey: key,
    role: 'primary',
    followingDefault: false,
    provider: 'p1',
    model: 'm1',
    reasoningEffort: 'high',
    updatedAt: 1000,
  });

  now = 2000;
  reopened.setChatModelFollowingDefault(key, 'primary');
  assert.deepEqual(reopened.getChatModelState(key, 'primary'), {
    chatKey: key,
    role: 'primary',
    followingDefault: true,
    provider: null,
    model: null,
    reasoningEffort: null,
    updatedAt: 2000,
  });
  assert.equal(reopened.deleteChatModelState(key, 'primary'), true);
  assert.equal(reopened.deleteChatModelState(key, 'primary'), false);
  assert.equal(reopened.getChatModelState(key, 'primary'), null);

  assert.equal(reopened.deleteChatModelStatesForChat('colleague-1', 'feishu:oc_g1'), 2);
  assert.equal(reopened.getChatModelState(key, 'auxiliary'), null);
  assert.equal(reopened.getChatModelState(threadKey, 'primary'), null);
  assert.ok(reopened.getChatModelState('colleague-1:feishu:oc_g2', 'primary'));
  assert.ok(reopened.getChatModelState('colleague-2:feishu:oc_g1', 'primary'));
  assert.equal(reopened.clearColleagueChatModelStates('colleague-1'), 1);
  assert.equal(reopened.getChatModelState('colleague-1:feishu:oc_g2', 'primary'), null);
  assert.ok(reopened.getChatModelState('colleague-2:feishu:oc_g1', 'primary'));
  reopened.close();
});
