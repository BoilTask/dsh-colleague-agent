import {
  canonicalizeInboundMessage,
  describeFeishuMessage,
  normalizeMention,
  normalizeMentions,
  parseFeishuContent,
  stripMentionAndPlaceholderText,
} from './feishu-content.js';

export { normalizeMention, normalizeMentions };

export class EventNormalizationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EventNormalizationError';
  }
}

function identifier(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

const BOT_SENDER_TYPES = new Set(['app', 'bot']);
const BOT_TRIGGER_TYPES = new Set(['text', 'post', 'interactive']);

export function normalizeSenderType(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isBotSenderType(senderType) {
  return BOT_SENDER_TYPES.has(normalizeSenderType(senderType));
}

export function isBotMessageTrigger(message) {
  if (!message || typeof message !== 'object') return false;
  if (!isBotSenderType(message.senderType)) return false;
  if (!BOT_TRIGGER_TYPES.has(message.msgType)) return false;
  const text = describeFeishuMessage(message);
  if (text.trim() === '') return false;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  return stripMentionAndPlaceholderText(text, mentions).trim() !== '';
}

// 旧导出保留旧语义，待 index/reply-pipeline 全部迁移到 isBotMessageTrigger 后移除。
export function isBotMentionTrigger(message) {
  if (!isBotSenderType(message?.senderType)) return false;
  if (message.mentionedAccount !== true) return false;
  if (message.msgType !== 'text') return false;
  const text = describeFeishuMessage(message);
  if (text.trim() === '') return false;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  return stripMentionAndPlaceholderText(text, mentions).trim() !== '';
}

function unwrap(payload) {
  if (payload === null || typeof payload !== 'object') {
    throw new EventNormalizationError('飞书事件为空或不是对象');
  }
  const header = payload.header !== null && typeof payload.header === 'object'
    ? payload.header
    : null;
  const body = header && payload.event !== null && typeof payload.event === 'object'
    ? payload.event
    : payload;
  const eventType = identifier(header?.event_type) ?? identifier(payload.event_type) ?? identifier(payload.type);
  const eventId = identifier(header?.event_id) ?? identifier(payload.event_id) ?? identifier(payload.uuid);
  return { body, header, eventType, eventId };
}

function parseMentions(rawMentions) {
  if (rawMentions === undefined || rawMentions === null) return [];
  if (!Array.isArray(rawMentions)) throw new EventNormalizationError('message.mentions 应为数组');
  return normalizeMentions(rawMentions);
}

function parseTextContent(messageType, rawContent) {
  if (typeof rawContent !== 'string' || rawContent === '') return null;
  if (messageType === 'text') {
    let parsed;
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      throw new EventNormalizationError('text 消息的 content 不是合法 JSON');
    }
    return typeof parsed?.text === 'string' && parsed.text.trim() !== '' ? parsed.text : null;
  }
  const parsed = parseFeishuContent(messageType, rawContent);
  return parsed.text.trim() !== '' ? parsed.text : null;
}

export function normalizeMessageEvent(payload, { botOpenId = null } = {}) {
  const { body, header, eventType, eventId } = unwrap(payload);
  if (eventType && eventType !== 'im.message.receive_v1') {
    throw new EventNormalizationError(`不是接收消息事件：${eventType}`);
  }
  const message = body.message;
  const sender = body.sender;
  if (message === null || typeof message !== 'object' || sender === null || typeof sender !== 'object') {
    throw new EventNormalizationError('消息事件缺少 message 或 sender');
  }
  const messageId = identifier(message.message_id);
  const chatId = identifier(message.chat_id);
  const chatType = identifier(message.chat_type);
  const messageType = identifier(message.message_type);
  const senderType = normalizeSenderType(sender.sender_type);
  const senderId = identifier(sender.sender_id?.open_id)
    ?? identifier(sender.sender_id?.user_id)
    ?? identifier(sender.sender_id?.union_id)
    ?? identifier(sender.sender_id);
  if (!messageId || !chatId || !chatType || !messageType || !senderType || !senderId) {
    throw new EventNormalizationError('消息事件缺少 message_id、chat_id、chat_type、message_type 或发送者');
  }
  const createdAt = Number(message.create_time);
  if (!Number.isFinite(createdAt) || createdAt <= 0) {
    throw new EventNormalizationError('消息事件缺少有效的 create_time');
  }
  const rawContent = typeof message.content === 'string'
    ? message.content
    : (message.content === undefined || message.content === null ? null : JSON.stringify(message.content));
  const contentText = parseTextContent(messageType, rawContent);
  const mentions = parseMentions(message.mentions);
  const appId = identifier(header?.app_id) ?? identifier(body.app_id);
  const messageEvent = {
    kind: 'message',
    platform: 'feishu',
    eventId,
    eventType: eventType ?? 'im.message.receive_v1',
    appId,
    messageId,
    chatId,
    chatType,
    threadId: identifier(message.thread_id),
    rootId: identifier(message.root_id),
    parentId: identifier(message.parent_id),
    senderId,
    senderType,
    senderName: identifier(sender.sender_name),
    msgType: messageType,
    contentText,
    rawContent,
    mentions,
    mentionedAccount: false,
    createdAt: Math.trunc(createdAt),
  };
  return canonicalizeInboundMessage(messageEvent, { botOpenId, appId });
}

export function normalizeRecallEvent(payload) {
  const { body, header, eventType, eventId } = unwrap(payload);
  if (eventType && eventType !== 'im.message.recalled_v1') {
    throw new EventNormalizationError(`不是撤回消息事件：${eventType}`);
  }
  const messageId = identifier(body.message_id) ?? identifier(body.message?.message_id);
  if (!messageId) throw new EventNormalizationError('撤回事件缺少 message_id');
  const recallTime = Number(body.recall_time);
  return {
    kind: 'recall',
    eventId: eventId ?? `recall:${messageId}`,
    eventType: eventType ?? 'im.message.recalled_v1',
    messageId,
    chatId: identifier(body.chat_id),
    operatorId: identifier(body.operator_id?.open_id) ?? identifier(body.operator_id),
    recallTime: Number.isFinite(recallTime) && recallTime > 0 ? Math.trunc(recallTime) : null,
  };
}

export function normalizeBotMembershipEvent(payload, { kind }) {
  const expectedType = kind === 'bot_removed'
    ? 'im.chat.member.bot.deleted_v1'
    : 'im.chat.member.bot.added_v1';
  const { body, header, eventType, eventId } = unwrap(payload);
  if (eventType && eventType !== expectedType) {
    throw new EventNormalizationError(`不是预期的机器人成员事件：${eventType}`);
  }
  const chatId = identifier(body.chat_id);
  if (!chatId) throw new EventNormalizationError('机器人成员事件缺少 chat_id');
  const rawTime = Number(body.create_time ?? header?.create_time);
  const eventTime = Number.isFinite(rawTime) && rawTime > 0
    ? (rawTime < 1e11 ? Math.trunc(rawTime * 1000) : Math.trunc(rawTime))
    : null;
  return {
    kind: kind === 'bot_removed' ? 'bot_removed' : 'bot_added',
    eventId: eventId ?? `${expectedType}:${chatId}`,
    eventType: eventType ?? expectedType,
    chatId,
    operatorId: identifier(body.operator_id?.open_id) ?? identifier(body.operator_id),
    ...(eventTime !== null ? { eventTime } : {}),
  };
}

export function normalizeChatUpdatedEvent(payload) {
  const { body, eventType, eventId } = unwrap(payload);
  if (eventType && eventType !== 'im.chat.updated_v1') {
    throw new EventNormalizationError(`不是预期的群信息更新事件：${eventType}`);
  }
  const chatId = identifier(body.chat_id);
  if (!chatId) throw new EventNormalizationError('群信息更新事件缺少 chat_id');
  const after = body.after_change !== null && typeof body.after_change === 'object' ? body.after_change : {};
  return {
    kind: 'chat_updated',
    eventId: eventId ?? null,
    eventType: eventType ?? 'im.chat.updated_v1',
    chatId,
    name: identifier(after.name) ?? '',
  };
}
