import assert from 'node:assert/strict';
import test from 'node:test';
import { isTopicChat, messageThreadKey } from '../src/host/topic.js';

test('plain group messages and quote replies are not topics', () => {
  assert.equal(messageThreadKey({ messageId: 'feishu:om_1', chatMode: 'group' }), '');
  assert.equal(messageThreadKey({
    messageId: 'feishu:om_2', chatMode: 'group', rootId: 'feishu:om_1', parentId: 'feishu:om_1',
  }), '');
  assert.equal(messageThreadKey({ messageId: 'feishu:om_3', chatMode: 'p2p', rootId: 'feishu:om_1' }), '');
});

test('a real thread message uses its root message id as the topic key', () => {
  assert.equal(messageThreadKey({
    messageId: 'feishu:om_2', chatMode: 'group', rootId: 'feishu:om_root', threadId: 'feishu:omt_1',
  }), 'feishu:om_root');
  assert.equal(messageThreadKey({
    messageId: 'feishu:om_3', chatMode: 'group', threadId: 'feishu:omt_1',
  }), 'feishu:om_3');
  assert.equal(messageThreadKey({ messageId: 'feishu:om_4', threadId: 'feishu:omt_1' }), 'feishu:om_4');
});

test('topic groups treat each root message and its replies as one topic', () => {
  assert.equal(messageThreadKey({ messageId: 'feishu:om_root', chatMode: 'topic' }), 'feishu:om_root');
  assert.equal(messageThreadKey({
    messageId: 'feishu:om_root', chatMode: 'topic', threadId: 'feishu:omt_1',
  }), 'feishu:om_root');
  assert.equal(messageThreadKey({
    messageId: 'feishu:om_reply', chatMode: 'topic', rootId: 'feishu:om_root', threadId: 'feishu:omt_1',
  }), 'feishu:om_root');
});

test('topic-format groups treat messages as topics even when the event omits thread ids', () => {
  const chat = { chatMode: 'group', groupMessageType: 'thread' };
  assert.equal(isTopicChat(chat), true);
  assert.equal(messageThreadKey({ messageId: 'feishu:om_root', ...chat }), 'feishu:om_root');
  assert.equal(messageThreadKey({ messageId: 'feishu:om_reply', rootId: 'feishu:om_root', ...chat }), 'feishu:om_root');
});

test('isTopicChat only recognizes real topic chat modes and trims values', () => {
  assert.equal(isTopicChat({ chatMode: 'topic' }), true);
  assert.equal(isTopicChat({ chatMode: 'group', groupMessageType: 'thread' }), true);
  assert.equal(isTopicChat({ chatMode: 'group', groupMessageType: 'chat' }), false);
  assert.equal(isTopicChat({ chatMode: 'p2p' }), false);
  assert.equal(isTopicChat({}), false);
  assert.equal(messageThreadKey({ messageId: ' feishu:om_1 ', chatMode: ' topic ' }), 'feishu:om_1');
  assert.equal(messageThreadKey({ messageId: 'feishu:om_1', threadId: '  ', chatMode: 'group' }), '');
});
