import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EventNormalizationError,
  isBotMentionTrigger,
  isBotSenderType,
  normalizeBotMembershipEvent,
  normalizeChatUpdatedEvent,
  normalizeMessageEvent,
  normalizeRecallEvent,
} from '../src/host/event-normalizer.js';

function flatMessage(overrides = {}) {
  return {
    event_id: 'evt_1',
    app_id: 'cli_abc123',
    sender: {
      sender_id: { open_id: 'ou_alice' },
      sender_type: 'user',
      sender_name: 'Alice',
    },
    message: {
      message_id: 'om_1',
      chat_id: 'oc_group1',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 部署窗口定了吗？' }),
      create_time: '1700000000000',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '小同' }],
      ...overrides.message,
    },
    ...overrides.root,
  };
}

test('normalizeMessageEvent handles flattened Feishu WS payloads and marks mentions', () => {
  const message = normalizeMessageEvent(flatMessage(), { botOpenId: 'ou_bot' });
  assert.deepEqual(message, {
    kind: 'message',
    eventId: 'evt_1',
    eventType: 'im.message.receive_v1',
    appId: 'cli_abc123',
    messageId: 'om_1',
    chatId: 'oc_group1',
    chatType: 'group',
    threadId: null,
    rootId: null,
    parentId: null,
    senderId: 'ou_alice',
    senderType: 'user',
    senderName: 'Alice',
    msgType: 'text',
    contentText: '@_user_1 部署窗口定了吗？',
    rawContent: JSON.stringify({ text: '@_user_1 部署窗口定了吗？' }),
    mentions: [{ id: 'ou_bot', key: '@_user_1', name: '小同' }],
    mentionedAccount: true,
    createdAt: 1_700_000_000_000,
  });
  const selfMention = normalizeMessageEvent(flatMessage(), { botOpenId: 'ou_other' });
  assert.equal(selfMention.mentionedAccount, false);
});

test('bot senders are recognized and a bot mention can match the app id', () => {
  const payload = flatMessage({
    root: {
      sender: { sender_id: { open_id: 'cli_other_bot' }, sender_type: 'app', sender_name: '另一个机器人' },
    },
    message: {
      mentions: [{ key: '@_user_1', id: { open_id: 'cli_abc123' }, name: '小同' }],
    },
  });
  const message = normalizeMessageEvent(payload, { botOpenId: 'ou_bot' });
  assert.equal(message.senderType, 'app');
  assert.equal(message.mentionedAccount, true);
  assert.equal(isBotSenderType(message.senderType), true);
  assert.equal(isBotSenderType('bot'), true);
  assert.equal(isBotSenderType('user'), false);
  assert.equal(isBotMentionTrigger(message), true);
  assert.equal(isBotMentionTrigger({ ...message, contentText: '@_user_1   ' }), false);
  assert.equal(isBotMentionTrigger({ ...message, mentionedAccount: false }), false);
  assert.equal(isBotMentionTrigger({ ...message, msgType: 'post', contentText: null }), false);
  assert.equal(isBotMentionTrigger({ ...message, senderType: 'user' }), false);
});

test('normalizeMessageEvent accepts an event envelope and handles non-text messages', () => {
  const base = flatMessage();
  const envelope = {
    schema: '2.0',
    header: { event_id: 'evt_envelope', event_type: 'im.message.receive_v1', app_id: 'cli_abc123' },
    event: { sender: base.sender, message: base.message },
  };
  const normalized = normalizeMessageEvent(envelope);
  assert.equal(normalized.eventId, 'evt_envelope');
  assert.equal(normalized.messageId, 'om_1');
  assert.equal(normalized.mentionedAccount, false);

  const image = normalizeMessageEvent({
    event_id: 'evt_image',
    sender: base.sender,
    message: {
      ...base.message,
      message_id: 'om_image',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_abc' }),
      mentions: undefined,
    },
  });
  assert.equal(image.msgType, 'image');
  assert.equal(image.contentText, '[图片]');
  assert.equal(image.rawContent, JSON.stringify({ image_key: 'img_abc' }));
  assert.deepEqual(image.mentions, []);
});

test('normalizeMessageEvent describes file, media and rich-text messages for prompts', () => {
  const base = flatMessage();
  const normalize = (message) => normalizeMessageEvent({
    event_id: `evt_${message.message_id}`,
    sender: base.sender,
    message: { ...base.message, mentions: undefined, ...message },
  });
  const file = normalize({
    message_id: 'om_file',
    message_type: 'file',
    content: JSON.stringify({ file_key: 'file_html', file_name: '报告.html' }),
  });
  assert.equal(file.contentText, '[文件：报告.html]');
  const media = normalize({
    message_id: 'om_media',
    message_type: 'media',
    content: JSON.stringify({ file_key: 'file_video', image_key: 'img_cover', file_name: '演示.mp4', duration: 8000 }),
  });
  assert.equal(media.contentText, '[视频：演示.mp4]');
  const post = normalize({
    message_id: 'om_post',
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: {
        title: '发布说明',
        content: [[
          { tag: 'text', text: '看下 ' },
          { tag: 'a', text: '文档', href: 'https://example.com/doc' },
          { tag: 'img', image_key: 'img_inline' },
        ]],
      },
    }),
  });
  assert.equal(post.contentText, '发布说明\n看下 文档 (https://example.com/doc)[图片]');
});

test('normalizeMessageEvent rejects malformed payloads without echoing secrets', () => {
  assert.throws(() => normalizeMessageEvent(null), EventNormalizationError);
  assert.throws(() => normalizeMessageEvent({ event_id: 'evt', message: { message_id: 'om_1' } }), /sender/);
  assert.throws(() => normalizeMessageEvent(flatMessage({ message: { content: '{broken' } })), /content/);
  assert.throws(() => normalizeMessageEvent(flatMessage({ message: { chat_id: '' } })), /chat_id/);
  assert.throws(() => normalizeMessageEvent(flatMessage({ message: { mentions: 'not-an-array' } })), /mentions/);
  assert.throws(() => normalizeMessageEvent(flatMessage({ message: { create_time: 'not-a-number' } })), /create_time/);
  assert.throws(() => normalizeMessageEvent({
    header: { event_id: 'e', event_type: 'im.chat.updated_v1' },
    event: {},
  }), /不是接收消息事件/);
});

test('normalizeRecallEvent accepts flat and envelope payloads and derives a fallback event id', () => {
  const flat = normalizeRecallEvent({
    event_id: 'evt_recall',
    message_id: 'om_1',
    chat_id: 'oc_group1',
    operator_id: { open_id: 'ou_alice' },
    recall_time: '1700000005000',
  });
  assert.deepEqual(flat, {
    kind: 'recall',
    eventId: 'evt_recall',
    eventType: 'im.message.recalled_v1',
    messageId: 'om_1',
    chatId: 'oc_group1',
    operatorId: 'ou_alice',
    recallTime: 1_700_000_005_000,
  });
  const envelope = normalizeRecallEvent({
    header: { event_id: 'evt_recall_2', event_type: 'im.message.recalled_v1' },
    event: { message_id: 'om_2' },
  });
  assert.equal(envelope.chatId, null);
  assert.equal(envelope.recallTime, null);
  const fallback = normalizeRecallEvent({ message_id: 'om_3' });
  assert.equal(fallback.eventId, 'recall:om_3');
  assert.throws(() => normalizeRecallEvent({ chat_id: 'oc_group1' }), /message_id/);
  assert.throws(() => normalizeRecallEvent({
    header: { event_type: 'im.message.receive_v1', event_id: 'evt_x' },
    event: { message_id: 'om_1' },
  }), /不是撤回消息事件/);
});

test('normalizeChatUpdatedEvent extracts the renamed chat and accepts envelopes', () => {
  const flat = normalizeChatUpdatedEvent({
    event_id: 'evt_chat',
    chat_id: 'oc_group1',
    after_change: { name: '  新群名  ' },
    before_change: { name: '旧群名' },
  });
  assert.deepEqual(flat, {
    kind: 'chat_updated',
    eventId: 'evt_chat',
    eventType: 'im.chat.updated_v1',
    chatId: 'oc_group1',
    name: '新群名',
  });
  const envelope = normalizeChatUpdatedEvent({
    header: { event_id: 'evt_chat_2', event_type: 'im.chat.updated_v1' },
    event: { chat_id: 'oc_group2', after_change: { name: '另一个群' } },
  });
  assert.equal(envelope.chatId, 'oc_group2');
  assert.equal(envelope.name, '另一个群');
  assert.throws(() => normalizeChatUpdatedEvent({ event_id: 'e', event_type: 'im.message.receive_v1', chat_id: 'oc_1' }), /不是预期的群信息更新事件/);
  assert.throws(() => normalizeChatUpdatedEvent({ event_id: 'e', event_type: 'im.chat.updated_v1' }), /缺少 chat_id/);
});

test('normalizeBotMembershipEvent normalizes added and removed events', () => {
  const added = normalizeBotMembershipEvent({
    event_id: 'evt_added',
    chat_id: 'oc_group9',
    operator_id: { open_id: 'ou_alice' },
  }, { kind: 'bot_added' });
  assert.deepEqual(added, {
    kind: 'bot_added',
    eventId: 'evt_added',
    eventType: 'im.chat.member.bot.added_v1',
    chatId: 'oc_group9',
    operatorId: 'ou_alice',
  });
  const removed = normalizeBotMembershipEvent({
    header: { event_type: 'im.chat.member.bot.deleted_v1', event_id: 'evt_removed' },
    event: { chat_id: 'oc_group9' },
  }, { kind: 'bot_removed' });
  assert.equal(removed.kind, 'bot_removed');
  assert.equal(removed.operatorId, null);
  assert.equal(normalizeBotMembershipEvent({ chat_id: 'oc_group9' }, { kind: 'bot_added' }).eventId,
    'im.chat.member.bot.added_v1:oc_group9');
  assert.throws(() => normalizeBotMembershipEvent({
    header: { event_type: 'im.chat.member.bot.added_v1', event_id: 'evt_wrong' },
    event: { chat_id: 'oc_group9' },
  }, { kind: 'bot_removed' }), /不是预期的机器人成员事件/);
  assert.throws(() => normalizeBotMembershipEvent({ event_id: 'evt' }, { kind: 'bot_added' }), /chat_id/);
});
