import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchMessageFromSource } from '../src/host/message-source.js';

function item(overrides = {}) {
  return {
    message_id: 'om_parent',
    chat_id: 'oc_g1',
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
    chatId: 'oc_g1',
    chatType: 'p2p',
    messageId: ' om_parent ',
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.message.contentText, '父消息内容');
  assert.equal(result.message.chatType, 'p2p');
  assert.equal(result.message.source, 'history');
  assert.equal(store.messages.get('om_parent').eventId, 'source-message:om_parent');
  assert.deepEqual(calls, [['c1', 'om_parent']]);
});

test('fetchMessageFromSource rejects foreign chats and degrades on missing or failed fetch', async () => {
  const store = fakeStore();
  const foreign = await fetchMessageFromSource({
    gateway: { async getMessage() { return { found: true, deleted: false, item: item({ chat_id: 'oc_other' }) }; } },
    store,
    colleagueId: 'c1',
    chatId: 'oc_g1',
    messageId: 'om_parent',
  });
  assert.equal(foreign.status, 'foreign');
  assert.equal(foreign.message, null);
  assert.equal(store.messages.size, 0);

  const deleted = await fetchMessageFromSource({
    gateway: { async getMessage() { return { found: false, deleted: true, item: null }; } },
    store,
    colleagueId: 'c1',
    chatId: 'oc_g1',
    messageId: 'om_parent',
  });
  assert.equal(deleted.status, 'deleted');
  assert.equal(store.messages.size, 0);

  const warnings = [];
  const unavailable = await fetchMessageFromSource({
    gateway: { async getMessage() { throw new Error('denied'); } },
    store,
    colleagueId: 'c1',
    chatId: 'oc_g1',
    messageId: 'om_parent',
    logger: { warn: (line) => warnings.push(line) },
    purpose: '读取被回复',
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.match(warnings[0], /读取被回复消息失败.*denied/);

  const noGateway = await fetchMessageFromSource({
    gateway: {},
    store,
    colleagueId: 'c1',
    chatId: 'oc_g1',
    messageId: 'om_parent',
  });
  assert.equal(noGateway.status, 'unavailable');
});
