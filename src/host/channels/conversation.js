export function platformChatId(platform, chatId) {
  const normalized = typeof platform === 'string' && platform.trim() !== '' ? platform.trim() : 'feishu';
  if (normalized === 'feishu') return chatId;
  return `${normalized}:${chatId}`;
}

export function platformMessageId(platform, messageId) {
  const normalized = typeof platform === 'string' && platform.trim() !== '' ? platform.trim() : 'feishu';
  if (normalized === 'feishu') return messageId;
  return `${normalized}:${messageId}`;
}
