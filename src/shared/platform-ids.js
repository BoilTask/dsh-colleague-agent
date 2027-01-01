const NAMESPACE_RE = /^([a-z][a-z0-9_-]*):(.*)$/;
const PLATFORM_RE = /^[a-z][a-z0-9_-]*$/;
const FEISHU_TOKEN_RE = /(?<!feishu:)(?<![A-Za-z0-9_-])((?:oc|om|omt)_[A-Za-z0-9_-]+)/g;

export function normalizePlatform(platform) {
  const value = typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  return PLATFORM_RE.test(value) ? value : 'feishu';
}

export function platformChatId(platform, chatId) {
  if (typeof chatId !== 'string') return chatId;
  const value = chatId.trim();
  if (value === '') return value;
  if (NAMESPACE_RE.test(value)) return value;
  return `${normalizePlatform(platform)}:${value}`;
}

export function platformMessageId(platform, messageId) {
  return platformChatId(platform, messageId);
}

export function canonicalChatId(chatId, platform = 'feishu') {
  return platformChatId(platform, chatId);
}

export function canonicalMessageId(messageId, platform = 'feishu') {
  return platformChatId(platform, messageId);
}

export function canonicalThreadKey(threadKey, platform = 'feishu') {
  return platformChatId(platform, threadKey);
}

export function nativeId(platform, value) {
  if (typeof value !== 'string') return value;
  const normalized = normalizePlatform(platform);
  return value.startsWith(`${normalized}:`) ? value.slice(normalized.length + 1) : value;
}

export function toNativeChatId(platform, chatId) {
  return nativeId(platform, chatId);
}

export function toNativeMessageId(platform, messageId) {
  return nativeId(platform, messageId);
}

export function platformOfId(value) {
  if (typeof value !== 'string') return null;
  const match = NAMESPACE_RE.exec(value);
  return match ? match[1] : null;
}

// 只用于迁移与内部拼接键：把未带命名空间的飞书 chat/message/thread ID 补成 feishu: 前缀。
export function rewriteFeishuTokens(text) {
  if (typeof text !== 'string' || text === '') return text;
  return text.replace(FEISHU_TOKEN_RE, 'feishu:$1');
}

export function canonicalizeFeishuMessage(message, platform = 'feishu') {
  if (!message || typeof message !== 'object') return message;
  const canonicalizeNullable = (value) => (typeof value === 'string' && value !== ''
    ? canonicalMessageId(value, platform)
    : value);
  return {
    ...message,
    platform: message.platform ?? normalizePlatform(platform),
    messageId: canonicalMessageId(message.messageId, platform),
    chatId: canonicalChatId(message.chatId, platform),
    threadId: canonicalizeNullable(message.threadId),
    rootId: canonicalizeNullable(message.rootId),
    parentId: canonicalizeNullable(message.parentId),
  };
}
