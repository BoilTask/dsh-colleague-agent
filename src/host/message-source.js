import { normalizeHistoryMessage } from './feishu-history.js';

function safeMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误');
  return message.replace(/\s+/g, ' ').trim().slice(0, 300) || '未知错误';
}

export async function fetchMessageFromSource({
  gateway,
  store = null,
  colleagueId,
  chatId,
  chatType = '',
  messageId,
  logger = null,
  purpose = '回源',
}) {
  const id = typeof messageId === 'string' ? messageId.trim() : '';
  const targetChat = typeof chatId === 'string' ? chatId.trim() : '';
  if (id === '' || targetChat === '' || !gateway || typeof gateway.getMessage !== 'function') {
    return { status: 'unavailable', message: null };
  }
  let fetched;
  try {
    fetched = await gateway.getMessage(colleagueId, id);
  } catch (error) {
    logger?.warn?.(`[colleague-agent] ${purpose}消息失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
    return { status: 'unavailable', message: null };
  }
  const item = fetched?.item && typeof fetched.item === 'object' ? fetched.item : null;
  if (fetched?.found === false || fetched?.deleted === true || !item) {
    return { status: 'deleted', message: null };
  }
  const status = typeof gateway.getStatus === 'function' ? gateway.getStatus(colleagueId) : null;
  const normalized = normalizeHistoryMessage(item, targetChat, {
    botOpenId: status?.botOpenId ?? null,
    appId: status?.appId ?? null,
  });
  if (!normalized) return { status: 'unavailable', message: null };
  if (normalized.chatId !== targetChat) {
    logger?.warn?.(`[colleague-agent] ${purpose}消息不在当前聊天，已忽略：${colleagueId} / ${id}`);
    return { status: 'foreign', message: null };
  }
  const record = {
    ...normalized,
    ...(typeof chatType === 'string' && chatType !== '' ? { chatType } : {}),
    eventId: `source-message:${id}`,
    source: 'history',
  };
  let stored = record;
  if (store && typeof store.recordInboundMessage === 'function') {
    try {
      const result = store.recordInboundMessage(record);
      if (result.inserted !== true && typeof store.getMessage === 'function') {
        const existing = store.getMessage(id);
        if (existing && existing.chatId === targetChat) stored = existing;
      }
    } catch (error) {
      logger?.warn?.(`[colleague-agent] 保存${purpose}消息失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
    }
  }
  return { status: 'ok', message: stored };
}
