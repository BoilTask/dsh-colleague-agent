import { canonicalizeInboundMessage } from './feishu-content.js';
import {
  canonicalChatId,
  canonicalMessageId,
  canonicalizeFeishuMessage,
} from './channels/conversation.js';

const QQ_MENTION_TOKEN = /<@!?([^<>\s]+)>/gu;
const DEFAULT_MAX_TEXT_CHARS = 1500;
const CARD_TEXT_KEYS = new Set(['content', 'text', 'title', 'subtitle', 'description', 'placeholder', 'label', 'alt', 'fallback']);

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeTimestamp(value, fallback) {
  const numeric = (n) => {
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.trunc(n < 1e12 ? n * 1000 : n);
  };
  if (typeof value === 'number') return numeric(value);
  const text = trimmed(value);
  if (text === '') return fallback;
  if (/^\d+$/.test(text)) return numeric(Number(text));
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function attachmentLabel(attachment) {
  const type = trimmed(attachment?.content_type).toLowerCase();
  if (type.startsWith('image')) return '[图片]';
  if (type.startsWith('video')) return '[视频]';
  if (type.startsWith('audio') || type.includes('voice')) return '[语音]';
  return '[文件]';
}

function mentionIdOf(item) {
  return trimmed(item?.user_openid) || trimmed(item?.member_openid) || trimmed(item?.id);
}

/**
 * 把 QQ SDK 入站消息转换为内部消息结构（字段对齐飞书归一化结果）。
 * 只处理 C2C 与群聊；Guild / DM 交由上层忽略。
 */
export function normalizeQqInboundMessage(raw, { appId = null, now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind === 'group' ? 'group' : (raw.kind === 'c2c' ? 'c2c' : '');
  if (kind === '') return null;
  const messageId = trimmed(raw.messageId);
  const senderId = trimmed(raw.senderId) || trimmed(raw.author?.id);
  const groupOpenid = trimmed(raw.groupOpenid);
  const chatId = kind === 'group' ? groupOpenid : senderId;
  if (messageId === '' || senderId === '' || chatId === '') return null;

  const mentions = [];
  const selfIds = new Set();
  const nameById = new Map();
  if (Array.isArray(raw.mentions)) {
    for (const item of raw.mentions) {
      if (!item || typeof item !== 'object') continue;
      const id = mentionIdOf(item);
      if (id === '') continue;
      const name = trimmed(item.nickname) || trimmed(item.username);
      if (!nameById.has(id)) nameById.set(id, name);
      const existing = mentions.find((entry) => entry.id === id);
      if (!existing) mentions.push({ id, ...(name !== '' ? { name } : {}) });
      if (item.is_you === true) selfIds.add(id);
    }
  }

  const addressed = kind === 'group' && (
    raw.rawEventType === 'GROUP_AT_MESSAGE_CREATE'
    || selfIds.size > 0
  );
  const rawContent = typeof raw.content === 'string' ? raw.content : '';
  const stripMention = (match, id) => {
    if (selfIds.size === 0 || selfIds.has(id)) return '';
    const name = nameById.get(id) || '';
    return name === '' ? `@${id}` : `@${name}`;
  };
  let content = rawContent.replace(QQ_MENTION_TOKEN, stripMention).trim();
  if (content === '' && Array.isArray(raw.attachments) && raw.attachments.length > 0) {
    const labels = [...new Set(raw.attachments.map(attachmentLabel))];
    content = labels.join(' ');
  }
  const senderIsBot = raw.senderIsBot === true || raw.author?.isBot === true;
  const createdAt = normalizeTimestamp(raw.timestamp, typeof now === 'function' ? now() : Date.now());

  const base = {
    kind: 'message',
    platform: 'qq',
    eventId: `qq:message:${messageId}`,
    eventType: 'qq.message',
    appId: trimmed(appId) || null,
    messageId,
    chatId,
    chatType: kind === 'group' ? 'group' : 'p2p',
    threadId: null,
    rootId: null,
    parentId: null,
    senderId,
    senderType: senderIsBot ? 'bot' : 'user',
    senderName: trimmed(raw.senderName) || trimmed(raw.author?.name) || null,
    msgType: 'text',
    contentText: content === '' ? null : content,
    rawContent: rawContent === '' ? null : rawContent,
    mentions,
    mentionedAccount: addressed,
    createdAt,
  };
  const canonical = canonicalizeInboundMessage(base, {
    selfIds: { ids: [...selfIds] },
    botOpenId: null,
    appId: trimmed(appId) || null,
  });
  return canonicalizeFeishuMessage(canonical, 'qq');
}

/** 把飞书卡片结构（回复、审批、提问、附件审核）降级为 QQ 可发送的纯文本。 */
export function cardToPlainText(card) {
  if (typeof card === 'string') return card.trim();
  if (!card || typeof card !== 'object') return '';
  const parts = [];
  const seen = new Set();
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text === '' || seen.has(text)) return;
    seen.add(text);
    parts.push(text);
  };
  const visit = (value, depth) => {
    if (depth > 12 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string') {
        if (CARD_TEXT_KEYS.has(key)) push(child);
      } else if (child && typeof child === 'object') {
        visit(child, depth + 1);
      }
    }
  };
  visit(card, 0);
  // QQ 以纯文本发送，去掉飞书卡片里常见的富文本标记，避免把 **、反引号或 <font> 直接暴露给用户。
  return parts.join('\n')
    .replace(/<\/?font[^>]*>/gi, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1');
}

/** 按字符上限切分 QQ 文本，优先在换行处断开，且不拆开代理对。 */
export function splitQqText(text, maxChars = DEFAULT_MAX_TEXT_CHARS) {
  const value = typeof text === 'string' ? text : '';
  if (value.trim() === '') return [];
  const limit = Number.isInteger(maxChars) && maxChars >= 1 ? maxChars : DEFAULT_MAX_TEXT_CHARS;
  const chars = Array.from(value);
  if (chars.length <= limit) return [value];
  const chunks = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + limit, chars.length);
    if (end < chars.length) {
      let splitAt = -1;
      for (let index = end - 1; index > start + Math.floor(limit / 2); index -= 1) {
        if (chars[index] === '\n') {
          splitAt = index + 1;
          break;
        }
      }
      if (splitAt > start) end = splitAt;
    }
    chunks.push(chars.slice(start, end).join(''));
    start = end;
  }
  return chunks;
}

export { canonicalChatId, canonicalMessageId };
