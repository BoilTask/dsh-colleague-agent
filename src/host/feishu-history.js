function timestampMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number < 1e11 ? Math.trunc(number * 1000) : Math.trunc(number);
}

export function normalizeHistoryMessage(item, chatId, { botOpenId = null, appId = null } = {}) {
  if (!item || typeof item !== 'object') return null;
  const messageId = typeof item.message_id === 'string' && item.message_id.trim() !== '' ? item.message_id.trim() : null;
  if (!messageId) return null;
  const msgType = typeof item.msg_type === 'string' && item.msg_type !== '' ? item.msg_type : 'unknown';
  const rawContent = typeof item.body?.content === 'string' ? item.body.content : null;
  let contentText = null;
  if (msgType === 'text' && rawContent) {
    try {
      const parsed = JSON.parse(rawContent);
      if (typeof parsed?.text === 'string' && parsed.text.trim() !== '') contentText = parsed.text;
    } catch {
      // 历史里损坏的文本内容按非文本占位处理。
    }
  }
  const senderId = item.sender?.id?.open_id ?? item.sender?.id?.user_id ?? item.sender?.id?.union_id ?? item.sender?.id ?? null;
  const createdAt = timestampMs(item.create_time) ?? Date.now();
  const updateTime = timestampMs(item.update_time) ?? createdAt;
  const mentions = Array.isArray(item.mentions)
    ? item.mentions.map((mention) => ({
      id: mention?.id?.open_id ?? mention?.id?.user_id ?? mention?.id?.union_id ?? null,
      key: typeof mention?.key === 'string' ? mention.key : null,
      ...(typeof mention?.name === 'string' ? { name: mention.name } : {}),
    })).filter((mention) => typeof mention.id === 'string' && mention.id !== '')
    : [];
  const mentionedAccount = mentions.some((mention) => mention.id === botOpenId || mention.id === appId);
  return {
    kind: 'message',
    eventId: `history:${messageId}`,
    eventType: 'history',
    appId: null,
    messageId,
    chatId: typeof item.chat_id === 'string' && item.chat_id !== '' ? item.chat_id : chatId,
    chatType: 'group',
    threadId: typeof item.thread_id === 'string' ? item.thread_id : null,
    rootId: typeof item.root_id === 'string' ? item.root_id : null,
    parentId: typeof item.parent_id === 'string' ? item.parent_id : null,
    senderId: typeof senderId === 'string' && senderId !== '' ? senderId : 'unknown',
    senderType: typeof item.sender?.sender_type === 'string' && item.sender.sender_type !== '' ? item.sender.sender_type : 'user',
    senderName: null,
    msgType,
    contentText,
    rawContent,
    mentions,
    mentionedAccount,
    createdAt,
    updateTime,
  };
}
