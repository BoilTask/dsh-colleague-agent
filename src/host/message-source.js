import { normalizeHistoryMessage } from './feishu-history.js';
import { vEmpty } from './feishu-content.js';

const FOUND_SUBTYPES = new Set(['readable', 'confirmed-empty', 'unexpandable', 'parse-error']);

function safeMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误');
  return message.replace(/\s+/g, ' ').trim().slice(0, 300) || '未知错误';
}

function classifyGatewayResult(fetched) {
  const status = typeof fetched?.status === 'string' ? fetched.status : null;
  if (status === 'found' || status === 'deleted' || status === 'unavailable' || status === 'forbidden') return status;
  if (fetched?.deleted === true || fetched?.found === false) return 'deleted';
  if (fetched?.found === true || (fetched?.item && typeof fetched.item === 'object')) return 'found';
  return 'unavailable';
}

function isTombstoned(store, messageId) {
  if (typeof store?.isMessageTombstoned !== 'function') return false;
  try {
    return store.isMessageTombstoned(messageId) === true;
  } catch {
    return false;
  }
}

function fetchSeq(fetched) {
  return Number.isInteger(fetched?.seq) ? fetched.seq : undefined;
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
  signal = null,
  timeoutMs = null,
  priority = 'foreground',
  deadline = null,
  recheck = null,
}) {
  const id = typeof messageId === 'string' ? messageId.trim() : '';
  const targetChat = typeof chatId === 'string' ? chatId.trim() : '';
  if (id === '' || targetChat === '' || !gateway || typeof gateway.getMessage !== 'function') {
    return { status: 'unavailable', message: null };
  }
  // 已知撤回/删除的缺失 ID 不再回源，避免绕过 tombstone 保护。
  if (isTombstoned(store, id)) return { status: 'deleted', message: null, tombstoned: true };
  let fetched;
  try {
    const options = { priority };
    if (signal) options.signal = signal;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) options.timeoutMs = Math.trunc(timeoutMs);
    if (deadline !== null && deadline !== undefined) options.deadline = deadline;
    if (typeof recheck === 'function') options.recheck = recheck;
    fetched = await gateway.getMessage(colleagueId, id, options);
  } catch (error) {
    logger?.warn?.(`[colleague-agent] ${purpose}消息失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
    return { status: 'unavailable', message: null, error: safeMessage(error) };
  }
  const resultStatus = classifyGatewayResult(fetched);
  if (resultStatus === 'deleted') {
    // 只有确认 deleted 才建立不可逆撤回；统一走单事务 recordMessageRecall。
    if (store && typeof store.recordMessageRecall === 'function') {
      try {
        store.recordMessageRecall({ eventId: `source-recall:${id}`, messageId: id, source: 'source-message' });
      } catch (error) {
        logger?.warn?.(`[colleague-agent] 记录${purpose}消息撤回失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
      }
    } else if (store && typeof store.markMessageDeleted === 'function') {
      try {
        store.markMessageDeleted(id);
      } catch (error) {
        logger?.warn?.(`[colleague-agent] 标记${purpose}消息删除失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
      }
    }
    return { status: 'deleted', message: null };
  }
  if (resultStatus === 'unavailable') {
    logger?.warn?.(`[colleague-agent] ${purpose}消息不可用（${colleagueId} / ${id}）：${fetched?.reason ?? 'unavailable'}`);
    return { status: 'unavailable', message: null, reason: fetched?.reason ?? null };
  }
  if (resultStatus === 'forbidden') {
    logger?.warn?.(`[colleague-agent] ${purpose}消息无权限（${colleagueId} / ${id}）：${fetched?.reason ?? 'forbidden'}`);
    return { status: 'forbidden', message: null, reason: fetched?.reason ?? null };
  }
  const item = fetched?.item && typeof fetched.item === 'object' ? fetched.item : null;
  if (!item) return { status: 'unavailable', message: null };
  const explicitSubtype = FOUND_SUBTYPES.has(fetched?.subtype) ? fetched.subtype : null;
  if (explicitSubtype === 'unexpandable' || explicitSubtype === 'parse-error') {
    // 无法展开/解析失败只降级本地已存内容：不更新 source 状态、不清正文/FTS、不标删除。
    let latest = null;
    if (store && typeof store.getMessage === 'function') {
      try {
        if (typeof store.updateInboundMessage === 'function') {
          const advanced = store.updateInboundMessage(id, { outcome: explicitSubtype, seq: fetchSeq(fetched) });
          latest = advanced?.message ?? store.getMessage(id);
        } else {
          latest = store.getMessage(id);
        }
      } catch (error) {
        logger?.warn?.(`[colleague-agent] 更新${purpose}消息降级状态失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
        try {
          latest = store.getMessage(id);
        } catch {
          latest = null;
        }
      }
    }
    if (latest && latest.chatId === targetChat && latest.deleted !== true) {
      return { status: 'ok', message: latest, subtype: explicitSubtype, degraded: true };
    }
    return { status: 'unavailable', message: null, subtype: explicitSubtype };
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
  const subtype = explicitSubtype ?? (normalized.contentText === null ? 'confirmed-empty' : 'readable');
  const seq = fetchSeq(fetched);
  const patchFor = () => (subtype === 'confirmed-empty'
    ? {
      outcome: 'confirmed-empty',
      rawContent: normalized.rawContent,
      mentions: normalized.mentions,
      mentionedAccount: normalized.mentionedAccount === true,
      updateTime: normalized.updateTime,
      seq,
    }
    : {
      outcome: 'readable',
      contentText: normalized.contentText,
      rawContent: normalized.rawContent,
      mentions: normalized.mentions,
      mentionedAccount: normalized.mentionedAccount === true,
      updateTime: normalized.updateTime,
      seq,
      sourceVersion: normalized.sourceVersion ?? normalized.contentVersion,
    });
  let latest = null;
  if (store && typeof store.recordInboundMessage === 'function') {
    let existing = null;
    if (typeof store.getMessage === 'function') {
      try {
        existing = store.getMessage(id);
      } catch (error) {
        logger?.warn?.(`[colleague-agent] 读取${purpose}本地消息失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
      }
    }
    if (existing && existing.chatId !== targetChat) return { status: 'foreign', message: null };
    if (existing) {
      if (typeof store.updateInboundMessage === 'function') {
        try {
          const updated = store.updateInboundMessage(id, patchFor());
          latest = updated?.message ?? (typeof store.getMessage === 'function' ? store.getMessage(id) : existing);
        } catch (error) {
          logger?.warn?.(`[colleague-agent] 更新${purpose}消息失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
          latest = existing;
        }
      } else {
        // 旧存储不支持受保护写回时只返回现有记录，不覆盖可能已撤回/清理的正文。
        latest = existing;
      }
    } else {
      const record = {
        ...normalized,
        ...(typeof chatType === 'string' && chatType !== '' ? { chatType } : {}),
        eventId: `source-message:${id}`,
        source: 'history',
        ...(subtype === 'confirmed-empty'
          ? { contentText: null, sourceReadable: false, sourceVersion: vEmpty }
          : {}),
      };
      try {
        const inserted = store.recordInboundMessage(record);
        if (inserted?.inserted !== true && inserted?.reason === 'recalled') {
          return { status: 'deleted', message: null };
        }
        latest = typeof store.getMessage === 'function' ? store.getMessage(id) : null;
        // 并发/重复事件分支：仍经受保护 updateInboundMessage 写回并返回最新 DB 记录。
        if (inserted?.inserted !== true && latest && typeof store.updateInboundMessage === 'function') {
          try {
            const updated = store.updateInboundMessage(id, patchFor());
            latest = updated?.message ?? latest;
          } catch (error) {
            logger?.warn?.(`[colleague-agent] 更新${purpose}消息失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
          }
        }
        if (!latest && inserted?.inserted === true) latest = record;
      } catch (error) {
        logger?.warn?.(`[colleague-agent] 保存${purpose}消息失败（${colleagueId} / ${id}）：${safeMessage(error)}`);
        latest = record;
      }
    }
  } else {
    latest = {
      ...normalized,
      ...(typeof chatType === 'string' && chatType !== '' ? { chatType } : {}),
      eventId: `source-message:${id}`,
      source: 'history',
      ...(subtype === 'confirmed-empty'
        ? { contentText: null, sourceReadable: false, sourceVersion: vEmpty }
        : {}),
    };
  }
  if (!latest) return { status: 'unavailable', message: null };
  if (latest.chatId !== targetChat) return { status: 'foreign', message: null };
  return {
    status: 'ok',
    message: latest,
    subtype,
    ...(latest.deleted === true ? { deleted: true } : {}),
  };
}
