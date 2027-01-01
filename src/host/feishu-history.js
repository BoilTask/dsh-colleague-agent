import { canonicalizeInboundMessage, normalizeMention } from './feishu-content.js';
import { normalizeSenderType } from './event-normalizer.js';
import { canonicalChatId, canonicalMessageId } from './channels/conversation.js';

function timestampMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number < 1e11 ? Math.trunc(number * 1000) : Math.trunc(number);
}

function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function pickSenderId(sender) {
  const id = sender?.id;
  if (typeof id === 'string') return trimmedString(id);
  if (id && typeof id === 'object') {
    return trimmedString(id.open_id) || trimmedString(id.user_id) || trimmedString(id.union_id);
  }
  return '';
}

export function normalizeHistoryMessage(item, chatId, { botOpenId = null, appId = null } = {}) {
  if (!item || typeof item !== 'object') return null;
  const messageId = canonicalMessageId(trimmedString(item.message_id), 'feishu');
  if (!messageId) return null;
  const msgType = typeof item.msg_type === 'string' && item.msg_type !== '' ? item.msg_type : 'unknown';
  const rawContent = typeof item.body?.content === 'string'
    ? item.body.content
    : (item.body?.content && typeof item.body.content === 'object' ? JSON.stringify(item.body.content) : null);
  const senderId = pickSenderId(item.sender) || 'unknown';
  const senderType = normalizeSenderType(item.sender?.sender_type) || 'unknown';
  const senderName = trimmedString(item.sender?.sender_name) || null;
  const createTime = timestampMs(item.create_time);
  const createdAt = createTime ?? Date.now();
  const updateTime = timestampMs(item.update_time) ?? createdAt;
  const mentions = Array.isArray(item.mentions)
    ? item.mentions.map((mention) => normalizeMention(mention)).filter(Boolean)
    : [];
  const historyMessage = {
    kind: 'message',
    platform: 'feishu',
    eventId: `history:${messageId}`,
    eventType: 'history',
    appId: null,
    messageId,
    chatId: canonicalChatId(trimmedString(item.chat_id) || chatId, 'feishu'),
    chatType: 'group',
    threadId: typeof item.thread_id === 'string' ? canonicalMessageId(item.thread_id, 'feishu') : null,
    rootId: typeof item.root_id === 'string' ? canonicalMessageId(item.root_id, 'feishu') : null,
    parentId: typeof item.parent_id === 'string' ? canonicalMessageId(item.parent_id, 'feishu') : null,
    senderId,
    senderType,
    senderName,
    msgType,
    contentText: null,
    rawContent,
    mentions,
    mentionedAccount: false,
    createdAt,
    updateTime,
    timeTrusted: createTime !== null,
  };
  return canonicalizeInboundMessage(historyMessage, { botOpenId, appId });
}
