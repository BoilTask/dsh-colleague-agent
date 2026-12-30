import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openColleagueStore } from '../src/host/sqlite.js';

function inbound(overrides = {}) {
  return {
    eventId: 'evt_message_1',
    messageId: 'om_message_1',
    chatId: 'oc_group1',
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
    messageId: 'om_message_2',
    contentText: '第二条消息：周五复盘。',
    createdAt: 1_700_000_010_000,
    senderName: null,
  })).inserted, true);
  const recent = store.listRecentMessages(5);
  assert.deepEqual(recent.map((entry) => entry.messageId), ['om_message_2', 'om_message_1']);
  assert.equal(recent[1].contentText, '部署窗口定在周四下午，发布负责人是小王。');
  assert.equal(recent[1].mentionsJson, '[]');
  assert.equal(recent[1].deleted, false);
  assert.throws(() => store.recordInboundMessage(inbound({ messageId: '', eventId: 'evt_bad' })), /messageId/);
});

test('recordInboundMessage persists parsed mentions and mentionedAccount', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({
    messageId: 'om_mention_1',
    contentText: '@_user_1 这个怎么处理',
    mentions: [
      { id: 'ou_bob', key: '@_user_1', name: 'Bob' },
      { id: 'ou_bot', key: '@_user_2', name: '小同' },
    ],
    mentionedAccount: true,
  }));
  const stored = store.getMessage('om_mention_1');
  assert.deepEqual(stored.mentions, [
    { id: 'ou_bob', key: '@_user_1', name: 'Bob' },
    { id: 'ou_bot', key: '@_user_2', name: '小同' },
  ]);
  assert.equal(stored.mentionedAccount, true);
  const plain = inbound({ eventId: 'evt_message_2', messageId: 'om_plain_2', mentionedAccount: false });
  store.recordInboundMessage(plain);
  assert.deepEqual(store.getMessage('om_plain_2').mentions, []);
  assert.equal(store.getMessage('om_plain_2').mentionedAccount, false);
});

test('FTS5 trigram search finds Chinese substrings and short queries fall back safely', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound());
  store.recordInboundMessage(inbound({
    eventId: 'evt_message_2',
    messageId: 'om_message_2',
    contentText: '发布清单包含回滚步骤和联系人。',
    createdAt: 1_700_000_001_000,
  }));
  assert.deepEqual(store.searchMessages('部署窗口').map((entry) => entry.messageId), ['om_message_1']);
  assert.deepEqual(store.searchMessages('部署').map((entry) => entry.messageId), ['om_message_1']);
  assert.deepEqual(store.searchMessages('回滚步骤').map((entry) => entry.messageId), ['om_message_2']);
  assert.deepEqual(store.searchMessages('"不存在" OR *'), []);
  assert.deepEqual(store.searchMessages('   '), []);
  assert.deepEqual(store.searchMessages('%'), []);
});

test('markMessageDeleted hides messages from listings and full-text search', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound());
  assert.equal(store.markMessageDeleted('om_message_1'), true);
  assert.equal(store.markMessageDeleted('om_missing'), false);
  assert.equal(store.getMessage('om_message_1').deleted, true);
  assert.deepEqual(store.listRecentMessages(5), []);
  assert.deepEqual(store.searchMessages('部署窗口'), []);
  assert.equal(store.markMessageDeleted('om_message_1'), true);
});

test('pending groups, simple event dedupe and outbox state machine work', async (t) => {
  const { store } = await withStore(t);
  assert.equal(store.recordSimpleEvent({ eventId: 'evt_recall_1', kind: 'recall', messageId: 'om_message_1' }), true);
  assert.equal(store.recordSimpleEvent({ eventId: 'evt_recall_1', kind: 'recall', messageId: 'om_message_1' }), false);

  store.recordPendingGroup('oc_group1');
  store.recordPendingGroup('oc_group1');
  store.recordPendingGroup('oc_group2');
  assert.deepEqual(store.listPendingGroups().map((group) => group.chatId).sort(), ['oc_group1', 'oc_group2']);
  store.recordPendingGroup('oc_group1', { addedBy: 'ou_adder' });
  assert.equal(store.getPendingGroup('oc_group1').addedBy, 'ou_adder');
  store.recordPendingGroup('oc_group1');
  assert.equal(store.getPendingGroup('oc_group1').addedBy, 'ou_adder');
  store.recordPendingGroup('oc_group1', { addedBy: 'ou_new_adder' });
  assert.equal(store.getPendingGroup('oc_group1').addedBy, 'ou_new_adder');
  assert.equal(store.listPendingGroups().find((group) => group.chatId === 'oc_group1').addedBy, 'ou_new_adder');
  assert.equal(store.getPendingGroup('oc_missing'), null);
  assert.equal(store.deletePendingGroup('oc_group1'), true);
  assert.equal(store.deletePendingGroup('oc_group1'), false);
  assert.deepEqual(store.listPendingGroups().map((group) => group.chatId), ['oc_group2']);

  const first = store.createOutboxIntent({
    dedupeKey: 'diagnostic-echo:om_message_1',
    chatId: 'oc_group1',
    replyToMessageId: 'om_message_1',
    text: '回声',
  });
  assert.equal(first.created, true);
  assert.equal(first.entry.status, 'pending');
  const duplicate = store.createOutboxIntent({
    dedupeKey: 'diagnostic-echo:om_message_1',
    chatId: 'oc_group1',
    replyToMessageId: 'om_message_1',
    text: '另一条不应覆盖',
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.entry.id, first.entry.id);
  assert.equal(duplicate.entry.text, '回声');

  const sending = store.updateOutboxStatus(first.entry.id, 'sending');
  assert.equal(sending.status, 'sending');
  assert.equal(sending.attempt, 1);
  const sent = store.updateOutboxStatus(first.entry.id, 'sent', { providerMessageId: 'om_reply_1' });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.providerMessageId, 'om_reply_1');
  assert.equal(sent.attempt, 1);
  const finalized = store.updateOutboxStatus(first.entry.id, 'sent', { text: '最终回答' });
  assert.equal(finalized.text, '最终回答');
  assert.equal(finalized.providerMessageId, 'om_reply_1');

  const second = store.createOutboxIntent({ dedupeKey: 'second', chatId: 'oc_group1', text: '第二条' });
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
    chatId: 'oc_group1',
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
    chatId: 'oc_group1',
    msgType: 'text',
    content: '另一条不应覆盖',
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.entry.id, first.entry.id);
  assert.equal(duplicate.entry.content, '{"schema":"2.0"}');

  const sending = store.updateAgentOutboxStatus(first.entry.id, 'sending');
  assert.equal(sending.status, 'sending');
  assert.equal(sending.attempt, 1);
  const sent = store.updateAgentOutboxStatus(first.entry.id, 'sent', { providerMessageId: 'om_card_1' });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.providerMessageId, 'om_card_1');
  assert.equal(store.getAgentOutboxByDedupeKey('agent:job-1').providerMessageId, 'om_card_1');
  assert.equal(store.listAgentOutbox().length, 1);

  assert.throws(
    () => store.createAgentOutboxIntent({ dedupeKey: '', chatId: 'oc_group1', msgType: 'text', content: 'x' }),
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
    assert.equal(second.getMessage('om_message_1').deleted, false);
    assert.deepEqual(second.searchMessages('部署窗口').map((entry) => entry.messageId), ['om_message_1']);
  } finally {
    second.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('listRecentChatMessages scopes to one chat, excludes deleted and returns oldest first', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({ eventId: 'evt_1', messageId: 'om_1', chatId: 'oc_a', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({ eventId: 'evt_2', messageId: 'om_2', chatId: 'oc_b', createdAt: 2_000 }));
  store.recordInboundMessage(inbound({ eventId: 'evt_3', messageId: 'om_3', chatId: 'oc_a', createdAt: 3_000 }));
  store.recordInboundMessage(inbound({ eventId: 'evt_4', messageId: 'om_4', chatId: 'oc_a', createdAt: 4_000 }));
  assert.deepEqual(store.listRecentChatMessages('oc_a', 20).map((entry) => entry.messageId), ['om_1', 'om_3', 'om_4']);
  assert.deepEqual(store.listRecentChatMessages('oc_a', 2).map((entry) => entry.messageId), ['om_3', 'om_4']);
  store.markMessageDeleted('om_3');
  assert.deepEqual(store.listRecentChatMessages('oc_a', 20).map((entry) => entry.messageId), ['om_1', 'om_4']);
  assert.deepEqual(store.listRecentChatMessages('oc_none', 20), []);
  assert.throws(() => store.listRecentChatMessages('', 20), /chatId/);
});

test('listSentOutbox returns only sent non-empty replies for one chat in oldest-first order', async (t) => {
  const { store } = await withStore(t);
  const first = store.createOutboxIntent({ dedupeKey: 'reply:1', chatId: 'oc_a', text: '早先的回复' }).entry;
  store.updateOutboxStatus(first.id, 'sending');
  store.updateOutboxStatus(first.id, 'sent', { providerMessageId: 'om_reply_1' });
  store.createOutboxIntent({ dedupeKey: 'pending:1', chatId: 'oc_a', text: '还在排队' });
  const otherChat = store.createOutboxIntent({ dedupeKey: 'reply:2', chatId: 'oc_b', text: '另一个群' }).entry;
  store.updateOutboxStatus(otherChat.id, 'sending');
  store.updateOutboxStatus(otherChat.id, 'sent', { providerMessageId: 'om_reply_2' });
  const later = store.createOutboxIntent({ dedupeKey: 'reply:4', chatId: 'oc_a', text: '后面的回复' }).entry;
  store.updateOutboxStatus(later.id, 'sending');
  store.updateOutboxStatus(later.id, 'sent', { providerMessageId: 'om_reply_4' });
  assert.deepEqual(store.listSentOutbox('oc_a', 10).map((entry) => entry.text), ['早先的回复', '后面的回复']);
  assert.deepEqual(store.listSentOutbox('oc_a', 1).map((entry) => entry.text), ['后面的回复']);
  assert.deepEqual(store.listSentOutbox('oc_none', 10), []);
  assert.throws(() => store.listSentOutbox('', 10), /chatId/);
});

test('agent session mappings upsert, delete and survive reopen', async (t) => {
  const { store, dbPath } = await withStore(t);
  assert.equal(store.getAgentSession('colleague-1:oc_g1'), null);
  store.setAgentSession('colleague-1:oc_g1', 'session-a');
  assert.equal(store.getAgentSession('colleague-1:oc_g1'), 'session-a');
  store.setAgentSession('colleague-1:oc_g1', 'session-b');
  assert.equal(store.getAgentSession('colleague-1:oc_g1'), 'session-b');
  assert.equal(store.deleteAgentSession('colleague-1:oc_g1'), true);
  assert.equal(store.deleteAgentSession('colleague-1:oc_g1'), false);
  assert.equal(store.getAgentSession('colleague-1:oc_g1'), null);
  assert.throws(() => store.setAgentSession('', 'x'), /sessionKey/);
  assert.throws(() => store.setAgentSession('k', ''), /sessionId/);
  store.setAgentSession('colleague-1:oc_g2', 'session-c');
  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.getAgentSession('colleague-1:oc_g2'), 'session-c');
  } finally {
    reopened.close();
  }
});

test('conversation session lookup matches across workspaces and isolates topics', async (t) => {
  const { store } = await withStore(t);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_g1'), false);
  store.setAgentSession('colleague-1:oc_g1:ws-ss', 'session-1');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_g1'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_g2'), false);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_g1', 'thread-a'), false);
  store.setAgentSession('colleague-1:oc_g1:ws-ss:thread:thread-a', 'session-2');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_g1', 'thread-a'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_g1', 'thread-b'), false);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_g1'), true);
  store.setAgentSession('colleague-1:oc_other:thread:thread-a', 'session-3');
  store.setAgentSession('colleague-1:oc_other', 'session-4');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_other'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_other', 'thread-a'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_other', 'thread-b'), false);
  store.setAgentSession('colleague-1:oc_legacy', 'session-5');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_legacy'), true);
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_legacy', 'thread-z'), false);
  store.setAgentSession('colleague-1:oc_legacy:thread:thread-z', 'session-6');
  assert.equal(store.hasAgentSessionForConversation('colleague-1', 'oc_legacy', 'thread-z'), true);
  assert.throws(() => store.hasAgentSessionForConversation('', 'oc_g1'), /colleagueId/);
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
    assert.equal(store.getAgentSession('colleague-1:oc_g1'), null);
    store.setAgentSession('colleague-1:oc_g1', 'session-migrated');
    assert.equal(store.getAgentSession('colleague-1:oc_g1'), 'session-migrated');
    assert.deepEqual(store.listRecentChatMessages('oc_g1'), []);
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
    store.recordPendingGroup('oc_migrated', { addedBy: 'ou_adder' });
    const pending = store.getPendingGroup('oc_migrated');
    assert.equal(pending.addedBy, 'ou_adder');
    assert.equal(store.listPendingGroups()[0].addedBy, 'ou_adder');
  } finally {
    store.close();
  }
});

test('gate decisions are recorded with bot thread state and queryable per chat', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_000_700 });
  store.recordGateDecision({
    chatId: 'oc_g1',
    messageIds: ['om_1'],
    reply: false,
    confidence: 0.2,
    reason: '没在问它',
    closeBotThread: false,
    botThreadClosed: false,
    degraded: true,
  });
  store.recordGateDecision({
    chatId: 'oc_g1',
    messageIds: ['om_2'],
    reply: true,
    confidence: 0.9,
    reason: '新话题',
    closeBotThread: true,
    botThreadClosed: true,
  });
  store.recordGateDecision({
    chatId: 'oc_g2',
    messageIds: ['om_3'],
    reply: false,
    confidence: 0.8,
    reason: '旧话题',
    closeBotThread: true,
    botThreadClosed: true,
  });
  const recent = store.listRecentGateDecisions('oc_g1', 5);
  assert.equal(recent.length, 2);
  assert.deepEqual(recent[0], {
    id: 2,
    chatId: 'oc_g1',
    messageIds: ['om_2'],
    reply: true,
    confidence: 0.9,
    reason: '新话题',
    closeBotThread: true,
    botThreadClosed: true,
    degraded: false,
    createdAt: 1_700_000_000_700,
  });
  assert.equal(recent[1].degraded, true);
  assert.equal(store.listRecentGateDecisions('oc_g2')[0].reason, '旧话题');
  assert.equal(store.listRecentGateDecisions(null, 10).length, 3);
});

test('searchMessagesInChat and listThreadMessages stay within one chat and skip deleted messages', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({ eventId: 'e1', messageId: 'om_a1', chatId: 'oc_a', contentText: '部署窗口定在周四下午', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e2', messageId: 'om_b1', chatId: 'oc_b', contentText: '部署窗口定在周四下午', createdAt: 1_100 }));
  store.recordInboundMessage(inbound({ eventId: 'e3', messageId: 'om_a2', chatId: 'oc_a', contentText: '回滚步骤见文档', createdAt: 1_200, threadId: 'omt_1', rootId: 'om_root' }));
  store.recordInboundMessage(inbound({ eventId: 'e4', messageId: 'om_a3', chatId: 'oc_a', contentText: '部署窗口改到周五', createdAt: 1_300 }));
  assert.deepEqual(store.searchMessagesInChat('oc_a', '部署窗口').map((entry) => entry.messageId).sort(), ['om_a1', 'om_a3']);
  assert.deepEqual(store.searchMessagesInChat('oc_b', '部署窗口').map((entry) => entry.messageId), ['om_b1']);
  assert.deepEqual(store.searchMessagesInChat('oc_a', '回滚').map((entry) => entry.messageId), ['om_a2']);
  assert.deepEqual(store.searchMessagesInChat('oc_a', '不存在'), []);
  store.markMessageDeleted('om_a1');
  assert.deepEqual(store.searchMessagesInChat('oc_a', '部署窗口').map((entry) => entry.messageId), ['om_a3']);
  assert.deepEqual(store.listThreadMessages('oc_a', { threadId: 'omt_1', limit: 10 }).map((entry) => entry.messageId), ['om_a2']);
  assert.deepEqual(store.listThreadMessages('oc_b', { rootId: 'om_root' }), []);
  assert.deepEqual(store.listThreadMessages('oc_a', {}), []);
  store.markMessageDeleted('om_a2');
  assert.deepEqual(store.listThreadMessages('oc_a', { rootId: 'om_root' }), []);
});

test('searchMessagesInChat accepts recall terms and ranks by matched keywords then recency', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage(inbound({ eventId: 'e1', messageId: 'om_exact', chatId: 'oc_a', contentText: '部署窗口定在周四下午', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e2', messageId: 'om_one', chatId: 'oc_a', contentText: '部署脚本已经更新', createdAt: 2_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e3', messageId: 'om_newer', chatId: 'oc_a', contentText: '部署相关说明', createdAt: 3_000 }));
  store.recordInboundMessage(inbound({ eventId: 'e4', messageId: 'om_other_chat', chatId: 'oc_b', contentText: '部署窗口定在周四下午', createdAt: 4_000 }));
  assert.deepEqual(
    store.searchMessagesInChat('oc_a', ['部署', '窗口', '周四'], 5).map((entry) => entry.messageId),
    ['om_exact', 'om_newer', 'om_one'],
  );
  assert.deepEqual(
    store.searchMessagesInChat('oc_a', ['部署'], 2).map((entry) => entry.messageId),
    ['om_newer', 'om_one'],
  );
  assert.deepEqual(store.searchMessagesInChat('oc_a', ['   ', ''], 5), []);
});

test('chat workspace state persists, can be deleted and is scoped per colleague', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_900 });
  assert.equal(store.getChatWorkspace('colleague-1:oc_g1'), null);
  store.setChatWorkspace('colleague-1:oc_g1', 'ws-a', 'ws-a');
  store.setChatWorkspace('colleague-1:oc_g2', 'ws-b', 'ws-a');
  store.setChatWorkspace('colleague-2:oc_g1', 'ws-c', 'ws-c');
  assert.deepEqual(store.getChatWorkspace('colleague-1:oc_g1'), {
    workspaceId: 'ws-a',
    configBinding: 'ws-a',
    updatedAt: 1_700_000_000_900,
  });
  store.setChatWorkspace('colleague-1:oc_g1', 'ws-b', 'ws-a');
  assert.equal(store.getChatWorkspace('colleague-1:oc_g1').workspaceId, 'ws-b');
  assert.equal(store.deleteChatWorkspace('colleague-1:oc_g2'), true);
  assert.equal(store.deleteChatWorkspace('colleague-1:oc_g2'), false);
  assert.equal(store.clearColleagueChatWorkspaces('colleague-1'), 1);
  assert.equal(store.getChatWorkspace('colleague-1:oc_g1'), null);
  assert.equal(store.getChatWorkspace('colleague-2:oc_g1').workspaceId, 'ws-c');
  store.close();
  const reopened = openColleagueStore({ dbPath });
  try {
    assert.equal(reopened.getChatWorkspace('colleague-2:oc_g1').workspaceId, 'ws-c');
  } finally {
    reopened.close();
  }
});

test('reply send counters and pending approvals persist across reopen', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_000 });
  store.recordReplySent('colleague-1', 'oc_g1', 1_700_000_000_000);
  store.recordReplySent('colleague-1', 'oc_g1', 1_700_000_010_000);
  store.recordReplySent('colleague-2', 'oc_g1', 1_700_000_020_000);
  assert.deepEqual(store.listReplySentTimes('colleague-1', 'oc_g1', 1_700_000_005_000), [1_700_000_010_000]);
  assert.deepEqual(store.listReplySentTimes('colleague-1', 'oc_g1', 0), [1_700_000_000_000, 1_700_000_010_000]);

  const approval = {
    id: 'approval-1',
    code: 'ABCDEF',
    colleagueId: 'colleague-1',
    colleagueLabel: '小同',
    chatId: 'oc_g1',
    replyToMessageId: 'om_1',
    replyInThread: true,
    requesterName: 'Alice',
    toolName: 'pwsh',
    argsSummary: '命令：npm test',
    reason: '运行命令',
    authorizedIds: new Set(['ou_alice']),
    authorizedPeople: [{ id: 'ou_alice', name: 'Alice' }],
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_120_000,
    messageId: 'om_card_1',
  };
  store.savePendingApproval(approval);
  assert.equal(store.listPendingApprovals('colleague-1').length, 1);
  assert.equal(store.listPendingApprovals('colleague-1')[0].authorizedIds[0], 'ou_alice');
  assert.equal(store.listPendingApprovals('colleague-2').length, 0);
  store.close();

  const reopened = openColleagueStore({ dbPath });
  try {
    assert.deepEqual(reopened.listReplySentTimes('colleague-1', 'oc_g1', 0), [1_700_000_000_000, 1_700_000_010_000]);
    assert.equal(reopened.listPendingApprovals('colleague-1')[0].id, 'approval-1');
    assert.equal(reopened.deletePendingApproval('approval-1'), true);
    assert.equal(reopened.deletePendingApproval('approval-1'), false);
    assert.deepEqual(reopened.listPendingApprovals('colleague-1'), []);
    reopened.recordReplySent('colleague-1', 'oc_g1', 1_700_100_000_000);
    assert.deepEqual(reopened.listReplySentTimes('colleague-1', 'oc_g1', 0), [1_700_100_000_000]);
  } finally {
    reopened.close();
  }
});

test('reply guard events persist deferrals and suppressions per chat', async (t) => {
  const { store, dbPath } = await withStore(t, { now: () => 1_700_000_000_000 });
  const firstId = store.recordReplyGuardEvent({
    colleagueId: 'colleague-1',
    chatId: 'oc_g1',
    messageIds: ['om_1', 'om_2'],
    reason: 'min_interval',
    action: 'deferred',
    retryAt: 1_700_000_030_000,
  });
  store.recordReplyGuardEvent({
    colleagueId: 'colleague-1',
    chatId: 'oc_g2',
    messageIds: ['om_3'],
    reason: 'hourly_limit',
    action: 'suppressed',
  });
  assert.equal(firstId, 1);
  assert.deepEqual(store.listRecentGuardEvents('oc_g1', 10), [{
    id: 1,
    colleagueId: 'colleague-1',
    chatId: 'oc_g1',
    messageIds: ['om_1', 'om_2'],
    reason: 'min_interval',
    action: 'deferred',
    retryAt: 1_700_000_030_000,
    createdAt: 1_700_000_000_000,
  }]);
  assert.equal(store.listRecentGuardEvents('oc_g2')[0].retryAt, null);
  assert.equal(store.listRecentGuardEvents(null, 10).length, 2);
  assert.throws(() => store.recordReplyGuardEvent({
    colleagueId: 'colleague-1',
    chatId: 'oc_g1',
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
      chatId: 'oc_g1',
      messageIds: ['om_1'],
      reason: 'min_interval',
      action: 'deferred',
      retryAt: 1_700_000_030_000,
    });
    assert.equal(store.listRecentGuardEvents('oc_g1')[0].action, 'deferred');
  } finally {
    store.close();
  }
});

test('colleague memories are shared across chats while local memories stay in their source chat', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_100_000 });
  const colleagueMemory = store.createMemory({
    chatId: 'oc_a',
    content: '项目发布窗口是周四下午',
    kind: 'decision',
    sourceMessageIds: ['om_a1', 'om_a1', ''],
  });
  assert.match(colleagueMemory.id, /^mem_/);
  assert.equal(colleagueMemory.scope, 'colleague');
  assert.equal(colleagueMemory.shareStatus, 'none');
  assert.deepEqual(colleagueMemory.sourceMessageIds, ['om_a1']);
  const localOnly = store.createMemory({ id: 'mem_local', chatId: 'oc_a', content: '只在本群的发布窗口备注', scope: 'local' });
  assert.equal(localOnly.scope, 'local');
  assert.deepEqual(store.searchMemories({ chatId: 'oc_b', terms: ['发布窗口'] }).map((entry) => entry.id), [colleagueMemory.id]);
  assert.deepEqual(
    store.searchMemories({ chatId: 'oc_a', terms: ['发布窗口'] }).map((entry) => entry.id).sort(),
    [colleagueMemory.id, 'mem_local'].sort(),
  );
  const candidate = store.createMemory({
    id: 'mem_candidate',
    chatId: 'oc_a',
    content: '团队周会定在周一上午',
    shareStatus: 'candidate',
  });
  assert.equal(candidate.shareStatus, 'candidate');
  assert.equal(candidate.scope, 'colleague');
  assert.deepEqual(store.searchMemories({ chatId: 'oc_a', terms: ['团队周会'] }).map((entry) => entry.id), ['mem_candidate']);
  assert.deepEqual(store.searchMemories({ chatId: 'oc_b', terms: ['团队周会'] }).map((entry) => entry.id), ['mem_candidate']);
  assert.equal(store.promoteMemory('mem_candidate').scope, 'shared');
  assert.equal(store.getMemory('mem_candidate').shareStatus, 'shared');
  assert.deepEqual(store.searchMemories({ chatId: 'oc_b', terms: ['团队周会'] }).map((entry) => entry.id), ['mem_candidate']);
  assert.throws(
    () => store.createMemory({ chatId: 'oc_a', content: '不能公开', scope: 'local', shareStatus: 'candidate' }),
    /只有同事级记忆可以提名公开共享/,
  );
  assert.equal(store.markMemoriesStaleBySource('om_a1'), 1);
  assert.equal(store.getMemory(colleagueMemory.id).status, 'stale');
  assert.deepEqual(store.searchMemories({ chatId: 'oc_b', terms: ['发布窗口'] }), []);
  store.createMemory({ id: 'mem_c2', chatId: 'oc_a', content: '可共享的偏好', shareStatus: 'candidate' });
  const rejected = store.rejectMemoryCandidate('mem_c2');
  assert.equal(rejected.shareStatus, 'none');
  assert.equal(rejected.scope, 'colleague');
  assert.equal(store.rejectMemoryCandidate('mem_c2'), null);
  const updated = store.updateMemory(colleagueMemory.id, { content: '项目发布窗口改到周五上午', status: 'active' });
  assert.equal(updated.content, '项目发布窗口改到周五上午');
  assert.equal(updated.status, 'active');
  assert.equal(updated.kind, 'decision');
  assert.equal(store.demoteMemory('mem_candidate').scope, 'colleague');
  assert.equal(store.listMemories({ chatId: 'oc_a', scope: 'local' }).length, 1);
  assert.equal(store.listMemories({ chatId: 'oc_a', scope: 'colleague' }).length, 3);
  assert.equal(store.updateMemory('mem_local', { scope: 'colleague' }).scope, 'colleague');
  assert.equal(store.updateMemory('mem_local', { scope: 'shared' }).scope, 'shared');
  assert.equal(store.updateMemory('mem_local', { scope: 'local' }).scope, 'local');
  assert.equal(store.updateMemory('mem_local', { scope: 'local' }).shareStatus, 'none');
  store.saveChatSummary({ chatId: 'oc_a', summary: '本群讨论过发布窗口与周会' });
  store.saveChatSummary({ chatId: 'oc_b', summary: '另一个群讨论过发布窗口排期' });
  const summaries = store.searchChatSummaries({ terms: ['发布窗口'] });
  assert.equal(summaries.length, 2);
  assert.equal(summaries.every((summary) => summary.status === 'active'), true);
  store.promoteMemory('mem_candidate');
  const cleared = store.clearChatMemory('oc_a');
  assert.deepEqual(cleared, { memories: 3, summaries: 1 });
  assert.equal(store.getMemory('mem_local'), null);
  assert.equal(store.getMemory(colleagueMemory.id), null);
  assert.equal(store.getMemory('mem_c2'), null);
  assert.equal(store.getMemory('mem_candidate').scope, 'shared');
  assert.equal(store.getChatSummary('oc_a'), null);
  assert.equal(store.getChatSummary('oc_b').summary, '另一个群讨论过发布窗口排期');
  assert.equal(store.deleteMemory('mem_candidate'), true);
  assert.equal(store.getMemory('mem_candidate'), null);
});

test('chat summaries are versioned per chat and conversation stream and can be invalidated', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_200_000 });
  const first = store.saveChatSummary({
    chatId: 'oc_a',
    summary: '第一版摘要',
    coveredUntilMessageId: 'om_2',
    coveredUntilCreatedAt: 2000,
    coveredCount: 2,
  });
  assert.equal(first.version, 1);
  const second = store.saveChatSummary({
    chatId: 'oc_a',
    summary: '第二版摘要',
    coveredUntilMessageId: 'om_4',
    coveredUntilCreatedAt: 4000,
    coveredCount: 4,
  });
  assert.equal(second.version, 2);
  assert.equal(second.createdAt, first.createdAt);
  const topic = store.saveChatSummary({
    chatId: 'oc_a',
    threadKey: 'om_root',
    summary: '话题摘要',
    coveredUntilMessageId: 'om_t1',
    coveredUntilCreatedAt: 3100,
    coveredCount: 1,
  });
  assert.equal(topic.version, 1);
  assert.equal(store.listChatSummaries('oc_a').length, 2);
  store.recordInboundMessage(inbound({ messageId: 'om_1', eventId: 'e1', chatId: 'oc_a', contentText: '第一条', createdAt: 1000 }));
  store.recordInboundMessage(inbound({ messageId: 'om_2', eventId: 'e2', chatId: 'oc_a', contentText: '第二条', createdAt: 2000 }));
  store.recordInboundMessage(inbound({ messageId: 'om_3', eventId: 'e3', chatId: 'oc_a', contentText: '第三条', createdAt: 3000 }));
  store.recordInboundMessage(inbound({
    messageId: 'om_t1',
    eventId: 'e4',
    chatId: 'oc_a',
    contentText: '话题内消息',
    createdAt: 3100,
    threadId: 'om_root',
    rootId: 'om_root',
  }));
  assert.deepEqual(
    store.listMessagesForSummary('oc_a', { afterCreatedAt: 2000, afterMessageId: 'om_2' }).map((entry) => entry.messageId),
    ['om_3', 'om_t1'],
  );
  assert.deepEqual(
    store.listMessagesForSummary('oc_a', { threadKey: 'om_root' }).map((entry) => entry.messageId),
    ['om_t1'],
  );
  assert.equal(store.markChatSummaryStale('oc_a'), 2);
  assert.equal(store.getChatSummary('oc_a').status, 'stale');
  assert.equal(store.markChatSummaryStale('oc_a'), 0);
  assert.equal(store.deleteChatSummary('oc_a'), true);
  assert.equal(store.getChatSummary('oc_a'), null);
  assert.equal(store.listChatSummaries('oc_a').length, 1);
});

test('expired message bodies and indexes are purged while metadata stays', async (t) => {
  const { store } = await withStore(t, { now: () => 1_700_000_300_000 });
  store.recordInboundMessage(inbound({ messageId: 'om_old', eventId: 'e_old', contentText: '旧消息正文', createdAt: 1000 }));
  store.recordInboundMessage(inbound({ messageId: 'om_new', eventId: 'e_new', contentText: '新消息正文', createdAt: 9000 }));
  assert.equal(store.purgeExpiredMessages(5000), 1);
  assert.equal(store.purgeExpiredMessages(5000), 0);
  const old = store.getMessage('om_old');
  assert.equal(old.contentText, null);
  assert.equal(old.rawContent, null);
  assert.equal(old.purgedAt, 1_700_000_300_000);
  assert.deepEqual(store.searchMessagesInChat('oc_group1', '旧消息正文'), []);
  assert.deepEqual(store.searchMessagesInChat('oc_group1', '新消息正文').map((entry) => entry.messageId), ['om_new']);
  assert.deepEqual(store.listChatMessages('oc_group1').map((entry) => entry.messageId), ['om_old', 'om_new']);
  assert.deepEqual(store.getMessagesByIds(['om_old', 'om_missing']).map((entry) => entry.messageId), ['om_old']);
  const refreshed = store.updateMessageContent('om_old', { contentText: '回源后的新正文', rawContent: '{}' });
  assert.equal(refreshed.contentText, '回源后的新正文');
  assert.equal(refreshed.purgedAt, null);
  assert.deepEqual(store.searchMessagesInChat('oc_group1', '回源后的新正文').map((entry) => entry.messageId), ['om_old']);
  store.markMessageDeleted('om_new');
  assert.equal(store.getMessage('om_new').contentText, null);
  assert.equal(store.getMessage('om_new').deleted, true);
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
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 14);
    const updatedColumns = store.db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    assert.ok(updatedColumns.includes('update_time'));
    assert.ok(updatedColumns.includes('mentioned_account'));
    store.createMemory({ chatId: 'oc_migrated', content: '迁移后可以写入记忆' });
    store.saveChatSummary({ chatId: 'oc_migrated', summary: '迁移后可以写入摘要' });
    assert.equal(store.listMemories({ chatId: 'oc_migrated' }).length, 1);
    assert.equal(store.getChatSummary('oc_migrated').summary, '迁移后可以写入摘要');
  } finally {
    store.close();
  }
});

test('a version 9 database migrates old memory scopes to colleague and shared', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-migrate-v9-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const first = openColleagueStore({ dbPath });
  first.createMemory({ id: 'mem_chat', chatId: 'oc_a', content: '旧本群记忆' });
  first.createMemory({ id: 'mem_global', chatId: 'oc_a', content: '旧全局记忆', scope: 'shared' });
  first.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec("UPDATE memories SET scope = 'chat', share_status = 'none' WHERE id = 'mem_chat'");
  raw.exec("UPDATE memories SET scope = 'global', share_status = 'shared' WHERE id = 'mem_global'");
  raw.exec('PRAGMA user_version = 9');
  raw.close();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath });
  try {
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 14);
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
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 14);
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
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 14);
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
    store.setAgentSession('colleague-1:oc_g1', 'session-1');
    store.saveSessionProvenance('session-1', { suspiciousSource: true });
    store.deleteAgentSession('colleague-1:oc_g1');
    assert.equal(store.getSessionProvenance('session-1'), null);

    store.setAgentSession('colleague-1:oc_g1', 'session-2');
    store.saveSessionProvenance('session-2', { suspiciousSource: true });
    store.setAgentSession('colleague-1:oc_g1', 'session-3');
    assert.equal(store.getSessionProvenance('session-2'), null);
    store.saveSessionProvenance('session-3', { suspiciousSource: true });

    store.setAgentSession('colleague-1:oc_g1:thread-a', 'session-4');
    store.saveSessionProvenance('session-4', { suspiciousSource: true });
    store.setAgentSession('colleague-1:oc_g10', 'session-5');
    store.saveSessionProvenance('session-5', { suspiciousSource: true });
    assert.equal(store.deleteAgentSessionsForChat('colleague-1', 'oc_g1'), 2);
    assert.equal(store.getSessionProvenance('session-3'), null);
    assert.equal(store.getSessionProvenance('session-4'), null);
    assert.equal(store.getSessionProvenance('session-5').suspiciousSource, true);
    assert.equal(store.deleteSessionProvenance('session-5'), true);
    assert.equal(store.deleteSessionProvenance('session-5'), false);
  } finally {
    store.close();
  }
});
