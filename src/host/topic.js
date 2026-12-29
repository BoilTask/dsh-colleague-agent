function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function isTopicChat(chat) {
  return trimmed(chat?.chatMode) === 'topic' || trimmed(chat?.groupMessageType) === 'thread';
}

export function messageThreadKey(message) {
  const threadId = trimmed(message?.threadId);
  const rootId = trimmed(message?.rootId);
  const messageId = trimmed(message?.messageId);
  if (threadId === '' && !isTopicChat(message)) return '';
  return rootId || messageId || threadId;
}
