import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fetchMessageFromSource } from '../src/host/message-source.js';
import { openColleagueStore } from '../src/host/sqlite.js';

function item(overrides = {}) {
  return {
    message_id: 'feishu:om_parent',
    chat_id: 'feishu:oc_g1',
    msg_type: 'text',
    create_time: '1000',
    parent_id: '',
    body: { content: JSON.stringify({ text: '父消息内容' }) },
    sender: { id: { open_id: 'ou_bob' }, sender_type: 'user' },
    ...overrides,
  };
}

function fakeStore() {
  const messages = new Map();
  return {
    messages,
    getMessage: (messageId) => messages.get(messageId) ?? null,
    recordInboundMessage: (message) => {
      messages.set(message.messageId, message);
      return { inserted: true };
    },
  };
}

test('fetchMessageFromSource fetches, normalizes, chat-bounds and persists a message', async () => {
  const store = fakeStore();
  const calls = [];
  const gateway = {
    async getMessage(colleagueId, messageId) {
      calls.push([colleagueId, messageId]);
      return { found: true, deleted: false, item: item() };
    },
  };
  const result = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    chatType: 'p2p',
    messageId: ' feishu:om_parent ',
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.message.contentText, '父消息内容');
  assert.equal(result.message.chatType, 'p2p');
  assert.equal(result.message.source, 'history');
  assert.equal(store.messages.get('feishu:om_parent').eventId, 'source-message:feishu:om_parent');
  assert.deepEqual(calls, [['c1', 'feishu:om_parent']]);
});

test('fetchMessageFromSource rejects foreign chats and degrades on missing or failed fetch', async () => {
  const store = fakeStore();
  const foreign = await fetchMessageFromSource({
    gateway: { async getMessage() { return { found: true, deleted: false, item: item({ chat_id: 'feishu:oc_other' }) }; } },
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_parent',
  });
  assert.equal(foreign.status, 'foreign');
  assert.equal(foreign.message, null);
  assert.equal(store.messages.size, 0);

  const deleted = await fetchMessageFromSource({
    gateway: { async getMessage() { return { found: false, deleted: true, item: null }; } },
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_parent',
  });
  assert.equal(deleted.status, 'deleted');
  assert.equal(store.messages.size, 0);

  const warnings = [];
  const unavailable = await fetchMessageFromSource({
    gateway: { async getMessage() { throw new Error('denied'); } },
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_parent',
    logger: { warn: (line) => warnings.push(line) },
    purpose: '读取被回复',
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.match(warnings[0], /读取被回复消息失败.*denied/);

  const noGateway = await fetchMessageFromSource({
    gateway: {},
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_parent',
  });
  assert.equal(noGateway.status, 'unavailable');
});

test('fetchMessageFromSource computes mentionedAccount against the colleague bot identity', async () => {
  const store = fakeStore();
  const gateway = {
    getStatus: () => ({ botOpenId: 'ou_bot', appId: 'cli_bot' }),
    async getMessage() {
      return {
        found: true,
        deleted: false,
        item: item({
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_other' }, name: '其他人' },
            { key: '@_user_2', id: { open_id: 'ou_bot' }, name: '小同' },
          ],
        }),
      };
    },
  };
  const result = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_parent',
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.message.mentionedAccount, true);
  assert.deepEqual(result.message.mentions.map((mention) => mention.id), ['ou_other', 'ou_bot']);
  assert.equal(store.messages.get('feishu:om_parent').mentionedAccount, true);
});

function inbound(overrides = {}) {
  return {
    eventId: 'evt_1',
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_g1',
    chatType: 'group',
    senderId: 'ou_alice',
    senderType: 'user',
    senderName: 'Alice',
    msgType: 'text',
    contentText: '旧内容',
    rawContent: JSON.stringify({ text: '旧内容' }),
    mentions: [],
    createdAt: 1_000,
    updateTime: 1_000,
    ...overrides,
  };
}

async function withStore(t, now = () => 10_000) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-message-source-test-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite'), now });
  t.after(async () => {
    try {
      store.close();
    } catch {
      // Already closed by the test.
    }
    await rm(dir, { recursive: true, force: true });
  });
  return store;
}

function resultItem({ messageId = 'feishu:om_1', chatId = 'feishu:oc_g1', text = '新内容', updateTime = 2_000, msgType = 'text', body = null } = {}) {
  return {
    message_id: messageId,
    chat_id: chatId,
    msg_type: msgType,
    create_time: '1000',
    update_time: String(updateTime),
    body: { content: body ?? JSON.stringify({ text }) },
    sender: { id: { open_id: 'ou_alice' }, sender_type: 'user' },
  };
}

test('fetchMessageFromSource writes readable/confirmed-empty and degrades unexpandable/parse-error without changing content', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_1', eventId: 'e1', contentText: '旧内容' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_2', eventId: 'e2', contentText: '卡片正文' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_3', eventId: 'e3', contentText: '损坏前正文' }));
  const gateway = {
    calls: [],
    async getMessage(colleagueId, messageId, options) {
      gateway.calls.push({ colleagueId, messageId, options });
      if (messageId === 'feishu:om_1') {
        return {
          status: 'found',
          found: true,
          deleted: false,
          subtype: 'readable',
          item: resultItem({ messageId: 'feishu:om_1', text: '新内容', updateTime: 2_000 }),
          seq: 1,
        };
      }
      if (messageId === 'feishu:om_2') {
        return {
          status: 'found',
          found: true,
          deleted: false,
          subtype: 'unexpandable',
          item: resultItem({
            messageId: 'feishu:om_2',
            msgType: 'interactive',
            body: JSON.stringify({ type: 'card', data: { card_id: 'card_1' } }),
            updateTime: 2_000,
          }),
          seq: 1,
        };
      }
      return {
        status: 'found',
        found: true,
        deleted: false,
        subtype: 'parse-error',
        item: resultItem({ messageId: 'feishu:om_3', body: '{broken', updateTime: 2_000 }),
        seq: 1,
      };
    },
  };
  const readable = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_1',
  });
  assert.equal(readable.status, 'ok');
  assert.equal(readable.subtype, 'readable');
  assert.equal(readable.message.contentText, '新内容');
  assert.match(readable.message.sourceVersion, /^[0-9a-f]{12}$/);
  assert.equal(readable.message.sourceVersion, store.getMessage('feishu:om_1').sourceVersion);
  assert.equal(store.getMessage('feishu:om_1').contentText, '新内容');
  assert.equal(store.getMessage('feishu:om_1').updateTime, 2_000_000);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '新内容', 5).map((entry) => entry.messageId), ['feishu:om_1']);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '旧内容', 5), []);

  const unexpandable = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_2',
  });
  assert.equal(unexpandable.status, 'ok');
  assert.equal(unexpandable.degraded, true);
  assert.equal(unexpandable.subtype, 'unexpandable');
  assert.equal(unexpandable.message.contentText, '卡片正文');
  assert.equal(store.getMessage('feishu:om_2').contentText, '卡片正文');
  assert.equal(store.getMessage('feishu:om_2').sourceReadable, true);
  assert.equal(store.getMessage('feishu:om_2').deleted, false);
  assert.equal(store.getMessage('feishu:om_2').sourceVersion, null);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '卡片正文', 5).map((entry) => entry.messageId), ['feishu:om_2']);

  const parseError = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_3',
  });
  assert.equal(parseError.status, 'ok');
  assert.equal(parseError.degraded, true);
  assert.equal(parseError.subtype, 'parse-error');
  assert.equal(store.getMessage('feishu:om_3').contentText, '损坏前正文');
  assert.equal(store.getMessage('feishu:om_3').deleted, false);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '损坏前正文', 5).map((entry) => entry.messageId), ['feishu:om_3']);

  // 已存在可读行回源为 confirmed-empty：清正文/FTS，记录空版本。
  const gatewayEmpty = {
    async getMessage() {
      return {
        status: 'found',
        found: true,
        deleted: false,
        subtype: 'confirmed-empty',
        item: resultItem({ messageId: 'feishu:om_1', text: '   ', updateTime: 3_000 }),
        seq: 2,
      };
    },
  };
  const empty = await fetchMessageFromSource({
    gateway: gatewayEmpty,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_1',
  });
  assert.equal(empty.status, 'ok');
  assert.equal(empty.subtype, 'confirmed-empty');
  assert.equal(empty.message.contentText, null);
  assert.equal(empty.message.sourceReadable, false);
  assert.equal(empty.message.sourceVersion, 'vEmpty');
  assert.equal(store.getMessage('feishu:om_1').contentText, null);
  assert.equal(store.getMessage('feishu:om_1').rawContent, JSON.stringify({ text: '   ' }));
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '新内容', 5), []);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '旧内容', 5), []);
});

test('fetchMessageFromSource only marks confirmed deleted via recordMessageRecall and degrades unavailable/forbidden', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_del', eventId: 'e1', contentText: '将撤回内容' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_u', eventId: 'e2', contentText: '不可用前正文' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_f', eventId: 'e3', contentText: '无权限前正文' }));
  const gateway = {
    async getMessage(_colleagueId, messageId) {
      if (messageId === 'feishu:om_del') {
        return { status: 'deleted', found: false, deleted: true, item: null, subtype: null, reason: 'item-deleted', seq: 1 };
      }
      if (messageId === 'feishu:om_u') {
        return { status: 'unavailable', found: false, deleted: false, item: null, subtype: null, reason: 'no-item', seq: 1 };
      }
      return { status: 'forbidden', found: false, deleted: false, item: null, subtype: null, reason: 'forbidden', code: 230002, seq: 1 };
    },
  };
  const deleted = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_del',
  });
  assert.equal(deleted.status, 'deleted');
  assert.equal(store.getMessage('feishu:om_del').deleted, true);
  assert.equal(store.getMessage('feishu:om_del').contentText, null);
  assert.equal(store.getMessage('feishu:om_del').rawContent, null);
  assert.equal(store.isMessageTombstoned('feishu:om_del'), true);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '将撤回内容', 5), []);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM seen_events WHERE event_id = 'source-recall:feishu:om_del' AND kind = 'recall'").get().n, 1);

  const unavailable = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_u',
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(store.getMessage('feishu:om_u').deleted, false);
  assert.equal(store.getMessage('feishu:om_u').contentText, '不可用前正文');
  assert.equal(store.getMessage('feishu:om_u').sourceReadable, true);
  assert.equal(store.isMessageTombstoned('feishu:om_u'), false);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '不可用前正文', 5).map((entry) => entry.messageId), ['feishu:om_u']);

  const forbidden = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_f',
  });
  assert.equal(forbidden.status, 'forbidden');
  assert.equal(store.getMessage('feishu:om_f').deleted, false);
  assert.equal(store.getMessage('feishu:om_f').contentText, '无权限前正文');
  assert.equal(store.isMessageTombstoned('feishu:om_f'), false);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '无权限前正文', 5).map((entry) => entry.messageId), ['feishu:om_f']);
});

test('fetchMessageFromSource skips tombstoned ids, never revives purged/deleted rows and passes caller signal', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_t', eventId: 'e1', contentText: '已撤回正文' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_p', eventId: 'e2', contentText: '已清理正文' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_d', eventId: 'e3', contentText: '已删除正文' }));
  store.recordMessageRecall({ eventId: 'evt_recall_t', messageId: 'feishu:om_t', source: 'ws' });
  store.purgeExpiredMessages(5_000);
  store.markMessageDeleted('feishu:om_d');
  store.recordRecallTombstone('feishu:om_missing_tomb');
  assert.equal(store.getMessage('feishu:om_p').contentText, null);
  assert.equal(store.getMessage('feishu:om_p').purgedAt !== null, true);
  const calls = [];
  const gateway = {
    async getMessage(colleagueId, messageId, options) {
      calls.push({ colleagueId, messageId, options });
      return {
        status: 'found',
        found: true,
        deleted: false,
        subtype: 'readable',
        item: resultItem({ messageId, text: '回源正文', updateTime: 9_000 }),
        seq: 5,
      };
    },
  };
  const controller = new AbortController();
  for (const id of ['feishu:om_t', 'feishu:om_d', 'feishu:om_missing_tomb']) {
    const result = await fetchMessageFromSource({
      gateway,
      store,
      colleagueId: 'c1',
      chatId: 'feishu:oc_g1',
      messageId: id,
      signal: controller.signal,
    });
    assert.equal(result.status, 'deleted');
  }
  assert.equal(calls.length, 0);
  assert.equal(store.getMessage('feishu:om_t').contentText, null);
  assert.equal(store.getMessage('feishu:om_t').deleted, true);
  assert.equal(store.getMessage('feishu:om_d').contentText, null);
  assert.equal(store.getMessage('feishu:om_d').deleted, true);
  assert.equal(store.isMessageTombstoned('feishu:om_missing_tomb'), true);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '已撤回正文', 5), []);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '已删除正文', 5), []);

  const purged = await fetchMessageFromSource({
    gateway,
    store,
    colleagueId: 'c1',
    chatId: 'feishu:oc_g1',
    messageId: 'feishu:om_p',
    signal: controller.signal,
  });
  assert.equal(purged.status, 'ok');
  assert.equal(purged.message.purgedAt !== null, true);
  assert.equal(purged.message.contentText, null);
  assert.equal(store.getMessage('feishu:om_p').contentText, null);
  assert.equal(store.getMessage('feishu:om_p').purgedAt !== null, true);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_g1', '已清理正文', 5), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.signal, controller.signal);
});
