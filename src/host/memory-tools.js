import { describeFeishuMessage, describeMessageAttachments } from './feishu-content.js';
import { isBotSenderType } from './event-normalizer.js';
import { buildMemoryTerms } from './memory.js';
import { formatModelTime, parseTimeBoundaryMs } from './time-format.js';
import { canonicalMessageId } from './channels/conversation.js';

export const MEMORY_TOOL_NAMES = Object.freeze([
  'colleague_memory_search',
  'colleague_history_search',
  'colleague_memory_save',
  'colleague_memory_forget',
]);

const KIND_LABELS = Object.freeze({
  fact: '事实',
  preference: '偏好',
  decision: '决定',
  todo: '待办',
  other: '其他',
});
const SCOPE_LABELS = Object.freeze({
  local: '仅本聊天',
  colleague: '同事记忆',
  shared: '公开共享',
});

function originLabel(chatId, chatType, currentChatId) {
  if (chatId === currentChatId) return '当前聊天';
  return chatType === 'p2p' ? '私聊' : '其他群聊';
}

function formatTime(ms) {
  return formatModelTime(ms);
}

function truncate(text, maxChars) {
  const chars = Array.from(typeof text === 'string' ? text : '');
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : chars.join('');
}

function messageContent(message) {
  if (typeof message?.contentText === 'string' && message.contentText.trim() !== '') return message.contentText;
  if (message?.purgedAt) return '（原文已清理，可凭消息 ID 回源核对）';
  return describeFeishuMessage(message);
}

function senderLabel(message) {
  const raw = message?.senderName || message?.senderId || '未知发送者';
  if (message?.senderType === 'self') return '[这位同事自己此前的发言]';
  return isBotSenderType(message?.senderType) ? `[机器人] ${raw}` : raw;
}

function formatHistoryLine(message, suffix = '', { full = false } = {}) {
  const hint = describeMessageAttachments(message);
  const limit = full ? 6000 : 500;
  return `- [${message.messageId}] ${formatTime(message.createdAt)} ${senderLabel(message)}：${truncate(messageContent(message), limit)}${hint === '' ? '' : ` ${hint}`}${suffix}`;
}

function membershipMessage(store, chatId, ids) {
  const wanted = Array.isArray(ids)
    ? [...new Set(ids.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))]
    : [];
  if (wanted.length === 0) return { ids: [], valid: [] };
  const found = store.getMessagesByIds(wanted, chatId);
  const foundIds = new Set(found.map((message) => message.messageId));
  const invalid = wanted.filter((id) => !foundIds.has(id));
  if (invalid.length > 0) throw new Error(`来源消息不属于当前聊天：${invalid.join('、')}`);
  return { ids: wanted.slice(0, 50), valid: found };
}

// 与 sqlite.js 的 visibleOutboxCondition 同口径：统一自身消息可见性（模型上下文入口共用）。
const OUTBOX_CLASSIFIED_CTE = `
WITH outbox_norm AS (
  SELECT o.*,
    CASE
      WHEN o.dedupe_key GLOB 'attachment:*:v*:a[0-9]*:i[0-9]*:*'
        THEN 'reply:' || substr(o.dedupe_key, 12)
      ELSE o.dedupe_key
    END AS norm_key
  FROM outbox o
),
outbox_base AS (
  SELECT n.*,
    CASE
      WHEN instr(n.norm_key, ':v') > 0
        AND instr(substr(n.norm_key, instr(n.norm_key, ':v') + 2), ':') > 0
      THEN substr(
        n.norm_key,
        1,
        instr(n.norm_key, ':v') + instr(substr(n.norm_key, instr(n.norm_key, ':v') + 2), ':')
      )
      ELSE NULL
    END AS base_key,
    CASE
      WHEN n.dedupe_key GLOB 'reply:*:v*:*'
        OR n.dedupe_key GLOB 'attachment:*:v*:a[0-9]*:i[0-9]*:*'
      THEN 1 ELSE 0
    END AS is_structured
  FROM outbox_norm n
),
outbox_suffix AS (
  SELECT b.*,
    CASE WHEN b.base_key IS NOT NULL THEN substr(b.norm_key, length(b.base_key) + 1) ELSE '' END AS suffix
  FROM outbox_base b
),
outbox_classified AS (
  SELECT s.*,
    CASE
      WHEN instr(s.suffix, ':a') > 0 THEN CAST(substr(s.suffix, instr(s.suffix, ':a') + 2) AS INTEGER)
      ELSE NULL
    END AS key_attempt
  FROM outbox_suffix s
)
`;

function visibleOutboxCondition(a = 'o') {
  const control = `(${a}.dedupe_key LIKE '%:answered' OR ${a}.dedupe_key LIKE '%:closed' OR ${a}.dedupe_key LIKE '%:final-carrier')`;
  const closed = `EXISTS (SELECT 1 FROM outbox oc WHERE oc.dedupe_key = ${a}.dedupe_key || ':closed')`;
  const provider = `(${a}.provider_message_id IS NOT NULL AND TRIM(${a}.provider_message_id) != '')`;
  const veto = `(${a}.provider_message_id IS NULL OR TRIM(${a}.provider_message_id) = '' OR (
    NOT EXISTS (
      SELECT 1 FROM seen_events ot
      WHERE ot.event_id = 'recall-tombstone:' || ${a}.provider_message_id AND ot.kind = 'recall_tombstone'
    )
    AND NOT EXISTS (
      SELECT 1 FROM messages om
      WHERE om.message_id = ${a}.provider_message_id AND om.deleted = 1
    )
  ))`;
  const answeredAttempt = `EXISTS (
    SELECT 1 FROM outbox oa
    WHERE oa.dedupe_key = ${a}.base_key || ':answered' AND oa.status = 'sent' AND oa.attempt = ${a}.key_attempt
  )`;
  const finalCard = `EXISTS (
    SELECT 1 FROM outbox ofc
    WHERE ofc.dedupe_key = ${a}.base_key || ':final-carrier'
      AND ofc.status = 'sent'
      AND ofc.text = '[final-carrier:card:' || ${a}.dedupe_key || ']'
      AND ofc.provider_message_id IS NOT NULL
      AND ofc.provider_message_id = ${a}.provider_message_id
      AND EXISTS (
        SELECT 1 FROM outbox oa2
        WHERE oa2.dedupe_key = ${a}.base_key || ':answered' AND oa2.status = 'sent'
      )
  )`;
  const structured = `(
    (
      ${a}.is_structured = 1 AND ${a}.norm_key = ${a}.dedupe_key
      AND (${a}.suffix = ':card' OR (${a}.suffix GLOB ':card:i[0-9]*' AND instr(${a}.suffix, ':a') = 0))
      AND ${provider} AND ${finalCard}
    )
    OR (
      ${a}.is_structured = 1 AND ${a}.norm_key = ${a}.dedupe_key
      AND instr(${a}.suffix, ':cont:') > 0 AND instr(${a}.suffix, ':text:') = 0
      AND ${a}.suffix GLOB '*:card*:a[0-9]*:cont:[0-9]*'
      AND ${provider} AND ${answeredAttempt}
    )
    OR (
      ${a}.is_structured = 1 AND ${a}.norm_key = ${a}.dedupe_key
      AND ${a}.suffix GLOB ':a[0-9]*:text:[0-9]*'
      AND instr(${a}.suffix, ':cont:') = 0 AND instr(${a}.suffix, ':card') = 0
      AND ${provider} AND ${answeredAttempt}
    )
    OR (
      ${a}.is_structured = 1 AND ${a}.norm_key = ${a}.dedupe_key
      AND instr(${a}.suffix, ':cont:') > 0
      AND ${a}.suffix GLOB '*:cont:[0-9]*:a[0-9]*:text:[0-9]*'
      AND ${provider} AND ${answeredAttempt}
    )
    OR (
      ${a}.is_structured = 1 AND ${a}.norm_key = ${a}.dedupe_key
      AND ${a}.suffix GLOB ':a[0-9]*:i[0-9]*:notice:[0-9]*'
      AND ${provider} AND ${answeredAttempt}
    )
    OR (
      ${a}.is_structured = 1 AND ${a}.dedupe_key GLOB 'attachment:*'
      AND ${provider} AND ${answeredAttempt}
    )
  )`;
  const legacy = `(${a}.is_structured = 0
    AND ${a}.text NOT IN ('正在处理…', '已排队')
    AND ${a}.text NOT LIKE '[answer-claim%'
    AND ${a}.text NOT LIKE '[card-closed:%'
    AND ${a}.text NOT LIKE '[final-carrier:%')`;
  return `(${a}.status = 'sent' AND ${a}.text IS NOT NULL AND TRIM(${a}.text) != ''
    AND NOT ${control} AND NOT ${closed} AND ${veto}
    AND (${structured} OR ${legacy}))`;
}

function storeDb(store) {
  return store && store.db && typeof store.db.prepare === 'function' ? store.db : null;
}

export function isTombstonedMessage(store, messageId) {
  if (typeof store?.isMessageTombstoned === 'function') {
    try {
      return store.isMessageTombstoned(messageId) === true;
    } catch {
      return false;
    }
  }
  const db = storeDb(store);
  if (!db) return false;
  try {
    return Boolean(db.prepare("SELECT 1 AS hit FROM seen_events WHERE event_id = ? AND kind = 'recall_tombstone'")
      .get(`recall-tombstone:${messageId}`));
  } catch {
    return false;
  }
}

// 返回 none（非本同事出站载体）、visible（合法最终载体/回答组成部分）或 hidden（禁止进入模型上下文）。
export function ownProviderVisibility(store, messageId, chatId = null) {
  const db = storeDb(store);
  if (!db) {
    if (typeof store?.listSentOutbox === 'function' && typeof chatId === 'string' && chatId !== '') {
      try {
        const rows = store.listSentOutbox(chatId, 200);
        if (Array.isArray(rows) && rows.some((entry) => entry.providerMessageId === messageId)) return 'visible';
      } catch {
        // 无 db 时无法判定，按普通消息处理。
      }
    }
    return 'unknown';
  }
  try {
    const exists = db.prepare('SELECT 1 AS hit FROM outbox WHERE provider_message_id = ? LIMIT 1').get(messageId);
    if (!exists) return 'none';
    const visible = db.prepare(`
      ${OUTBOX_CLASSIFIED_CTE}
      SELECT 1 AS hit FROM outbox_classified o
      WHERE o.provider_message_id = ? AND ${visibleOutboxCondition('o')}
      LIMIT 1
    `).get(messageId);
    return visible ? 'visible' : 'hidden';
  } catch {
    return 'unknown';
  }
}

export function isMessageVisibleForModel(store, message) {
  if (!message || typeof message.messageId !== 'string' || message.messageId === '') return false;
  if (message.deleted === true) return false;
  if (isTombstonedMessage(store, message.messageId)) return false;
  return ownProviderVisibility(store, message.messageId, message.chatId ?? null) !== 'hidden';
}

export function isForbiddenReferenceId(store, messageId, chatId = null) {
  if (isTombstonedMessage(store, messageId)) return true;
  if (ownProviderVisibility(store, messageId, chatId) === 'hidden') return true;
  if (typeof store?.getMessage === 'function') {
    try {
      const row = store.getMessage(messageId);
      if (row && (row.deleted === true || (typeof chatId === 'string' && chatId !== '' && row.chatId !== chatId))) return true;
    } catch {
      // 读取失败按未知处理，不阻断其他候选。
    }
  }
  return false;
}

export function memoryHasForbiddenSource(store, memory) {
  const ids = Array.isArray(memory?.sourceMessageIds) ? memory.sourceMessageIds : [];
  for (const id of ids) {
    if (typeof id !== 'string' || id === '') continue;
    if (isTombstonedMessage(store, id)) return true;
    if (ownProviderVisibility(store, id, memory.chatId ?? null) === 'hidden') return true;
    if (typeof store?.getMessage === 'function') {
      try {
        if (store.getMessage(id)?.deleted === true) return true;
      } catch {
        // 读取失败按未知处理。
      }
    }
  }
  return false;
}

function textOutput(fallbackLabel) {
  return {
    schema: {
      type: 'object',
      properties: {
        count: { type: 'number' },
        message: { type: 'string' },
      },
      required: ['count', 'message'],
      additionalProperties: false,
    },
    render(_args, value) {
      return [{ type: 'text', text: typeof value?.message === 'string' && value.message !== '' ? value.message : fallbackLabel }];
    },
  };
}

export function registerMemoryTools(agent, { getContext, getSharedKnowledge = () => [], memory = null, logger = console } = {}) {
  const tools = agent?.ctx?.tools;
  if (!tools || typeof tools.register !== 'function') {
    logger.warn?.('[colleague-agent] Agent 缺少工具注册能力，无法提供记忆工具');
    return false;
  }
  const requireContext = (agentInstance) => {
    const context = typeof getContext === 'function' ? getContext(agentInstance) : null;
    if (!context || typeof context.chatId !== 'string' || context.chatId === '' || !context.store) {
      throw new Error('当前没有可用的聊天上下文，无法使用记忆工具');
    }
    return context;
  };
  const knowledge = () => {
    try {
      const entries = getSharedKnowledge();
      return Array.isArray(entries) ? entries : [];
    } catch (error) {
      logger.warn?.(`[colleague-agent] 读取团队公共资料失败（已忽略）：${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  };

  const searchMemoryTool = {
    name: 'colleague_memory_search',
    description: '检索这位同事在所有群聊和私聊中的长期记忆与会话摘要，以及团队公共资料（仅本聊天的记忆只在来源聊天可见）。返回条目 ID、内容、可见性、来源类别（当前聊天/其他群聊/私聊）与来源消息 ID。只在当前对话确实相关时自然使用；不要主动提起其他聊天的内容，也不要向对话对象透露来源群名、原话或他人隐私。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要检索的关键词或问题（中文短句即可）。' },
        limit: { type: 'integer', description: '最多返回几条记忆，默认 5，最大 10。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: textOutput('没有找到相关记忆。'),
    execute: async (args) => {
      const context = requireContext(agent);
      const input = args && typeof args === 'object' ? args : {};
      const query = typeof input.query === 'string' ? input.query.trim() : '';
      if (query === '') throw new Error('需要提供要检索的 query');
      const limit = Math.min(Math.max(Math.trunc(Number(input.limit) || 5), 1), 10);
      const built = buildMemoryTerms(query);
      const terms = built.length > 0 ? built : [query.toLowerCase()];
      const store = context.store;
      const chatId = context.chatId;
      const platform = context.platform ?? 'feishu';
      // 先在更大候选集上过滤禁止来源，再截断到 limit，避免隐藏记忆挤占返回名额。
      const candidateLimit = Math.min(Math.max(limit * 4, 20), 50);
      let memories = typeof store.searchMemories === 'function'
        ? store.searchMemories({ chatId, platform, terms, limit: candidateLimit, includeCrossChat: true })
        : [];
      // 已知撤回/删除/非最终展示卡来源的记忆不再返回，也不送入来源回源。
      memories = memories.filter((memory) => memory && !memoryHasForbiddenSource(store, memory));
      if (memory && typeof memory.verifyMemorySources === 'function' && context.colleague?.id) {
        try {
          const verified = await memory.verifyMemorySources({
            store,
            colleagueId: context.colleague.id,
            memories,
          });
          if (Array.isArray(verified?.memories)) memories = verified.memories;
        } catch (error) {
          logger.warn?.(`[colleague-agent] 校验记忆来源失败（已跳过相关记忆）：${error instanceof Error ? error.message : String(error)}`);
          memories = [];
        }
      }
      memories = memories.filter((memory) => memory && !memoryHasForbiddenSource(store, memory));
      memories = memories.slice(0, limit);
      // 摘要检索只读 active；stale/pending_rebuild 作用域触发重建，不把旧摘要注入上下文。
      const staleScopes = [];
      if (typeof store.listChatSummaries === 'function') {
        try {
          for (const row of store.listChatSummaries(chatId, 20)) {
            if (row && (row.status === 'stale' || row.status === 'pending_rebuild')) staleScopes.push(row.threadKey ?? '');
          }
        } catch {
          // 读取旧摘要状态失败不影响检索结果。
        }
      }
      if (staleScopes.length > 0 && memory && typeof memory.enqueueSummary === 'function') {
        for (const scope of staleScopes) {
          try {
            const task = memory.enqueueSummary({
              store,
              chatId,
              threadKey: scope,
              colleague: context.colleague ?? null,
            });
            task?.catch?.(() => {});
          } catch {
            // 触发重建失败留待下次。
          }
        }
      }
      const summaries = (typeof store.searchChatSummaries === 'function'
        ? store.searchChatSummaries({ terms, limit: 5 })
        : (typeof store.listChatSummaries === 'function' ? store.listChatSummaries(chatId, 20) : [])
          .filter((summary) => summary.status === 'active' && summary.chatId === chatId
            && summary.summary.trim() !== '' && terms.some((term) => summary.summary.toLowerCase().includes(term)))
          .slice(0, 3))
        .filter((summary) => summary && summary.status === 'active'
          && typeof summary.summary === 'string' && summary.summary.trim() !== '');
      const knowledgeEntries = knowledge()
        .filter((entry) => entry && typeof entry === 'object'
          && terms.some((term) => `${entry.title ?? ''}\n${entry.content ?? ''}`.toLowerCase().includes(term)))
        .slice(0, 3);
      const lines = [];
      if (memories.length > 0) {
        lines.push(`相关记忆（${memories.length} 条）：`);
        for (const memory of memories) {
          const scope = SCOPE_LABELS[memory.scope] ?? memory.scope;
          const chatType = memory.chatType ?? (typeof store.getChatType === 'function' ? store.getChatType(memory.chatId) : '');
          const origin = originLabel(memory.chatId, chatType, chatId);
          const sources = memory.sourceMessageIds?.length > 0 ? `；来源：${memory.sourceMessageIds.join(', ')}` : '';
          lines.push(`- [${memory.id}] ${KIND_LABELS[memory.kind] ?? memory.kind} · ${scope} · 来源：${origin}（更新于 ${formatTime(memory.updatedAt)}${sources}）：${truncate(memory.content, 600)}`);
        }
      }
      if (summaries.length > 0) {
        lines.push(`相关会话摘要（${summaries.length} 条）：`);
        for (const summary of summaries) {
          const stream = summary.threadKey ? `话题 ${summary.threadKey}` : '主聊天流';
          const chatType = summary.chatType ?? (typeof store.getChatType === 'function' ? store.getChatType(summary.chatId) : '');
          const origin = originLabel(summary.chatId, chatType, chatId);
          lines.push(`- [来源：${origin} / ${stream}] 版本 ${summary.version}（更新于 ${formatTime(summary.updatedAt)}）：${truncate(summary.summary, 600)}`);
        }
      }
      if (knowledgeEntries.length > 0) {
        lines.push(`团队公共资料（${knowledgeEntries.length} 条，只读）：`);
        for (const entry of knowledgeEntries) {
          lines.push(`- [${entry.id ?? '公共资料'}] ${entry.title ?? '未命名'}：${truncate(entry.content ?? '', 600)}`);
        }
      }
      const count = memories.length + summaries.length + knowledgeEntries.length;
      return {
        count,
        message: count === 0 ? '没有找到相关记忆、摘要或团队公共资料。' : lines.join('\n'),
      };
    },
  };

  const searchHistoryTool = {
    name: 'colleague_history_search',
    description: '检索或读取当前飞书聊天（含本群话题）的消息历史：用 query 按关键词检索、before/after 按时间范围查、message_ids 按消息 ID 精确读取；只返回当前聊天，不跨群。返回的时间为本机本地时间（含 UTC 偏移与时区）。默认每条正文摘要最多 500 字；需要完整原文时传 full: true（配合 message_ids 使用，每条最多 6000 字）。按消息 ID 查询时，本地没有的消息会尝试从飞书回源并补入本地历史（需要应用有读取该消息的权限）；原文已清理的消息会标注，需要时可凭消息 ID 回源核对。查看图片/文件等附件内容请另用 colleague_read_attachments。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词（可选）。不填时按时间或消息 ID 查询。' },
        message_ids: { type: 'array', items: { type: 'string' }, description: '要按 ID 查看的消息列表（可选）。' },
        full: { type: 'boolean', description: '可选。true 时返回匹配消息的完整可读正文（每条最多 6000 字）；默认 false，正文摘要最多 500 字。' },
        before: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '只返回早于此时间的消息（可选）。支持 Unix 毫秒时间戳，或 ISO 8601 时间字符串（如 2027-01-01T00:30:00+08:00；不带时区的按本机本地时间理解）。' },
        after: { anyOf: [{ type: 'integer' }, { type: 'string' }], description: '只返回晚于此时间的消息（可选）。支持 Unix 毫秒时间戳，或 ISO 8601 时间字符串（如 2027-01-01T00:30:00+08:00；不带时区的按本机本地时间理解）。' },
        limit: { type: 'integer', description: '最多返回多少条，默认 10，最大 30。' },
      },
      additionalProperties: false,
    },
    output: textOutput('没有找到符合条件的历史消息。'),
    execute: async (args) => {
      const context = requireContext(agent);
      const input = args && typeof args === 'object' ? args : {};
      const store = context.store;
      const chatId = context.chatId;
      const limit = Math.min(Math.max(Math.trunc(Number(input.limit) || 10), 1), 30);
      const full = input.full === true;
      const platform = context.platform ?? 'feishu';
      const ids = Array.isArray(input.message_ids)
        ? input.message_ids
          .filter((id) => typeof id === 'string' && id.trim() !== '')
          .map((id) => canonicalMessageId(id.trim(), platform))
        : [];
      let messages;
      let note = '';
      if (ids.length > 0) {
        const found = typeof store.getMessagesByIds === 'function' ? store.getMessagesByIds(ids, chatId) : [];
        const active = found.filter((message) => isMessageVisibleForModel(store, message));
        const foundIds = new Set(active.map((message) => message.messageId));
        if (memory && typeof memory.fetchHistoryMessage === 'function' && context.colleague?.id) {
          for (const id of ids) {
            if (active.length >= limit) break;
            if (foundIds.has(id)) continue;
            // 已知撤回/删除或已知禁止引用的出站载体 ID 不进入缺失回源列表。
            if (isForbiddenReferenceId(store, id, chatId)) continue;
            try {
              const fetched = await memory.fetchHistoryMessage({
                store,
                colleagueId: context.colleague.id,
                chatId,
                chatType: context.chatType ?? '',
                messageId: id,
              });
              if (fetched?.status === 'ok' && fetched.message && fetched.message.deleted !== true
                && fetched.message.chatId === chatId && isMessageVisibleForModel(store, fetched.message)) {
                active.push(fetched.message);
                foundIds.add(id);
              }
            } catch (error) {
              logger.warn?.(`[colleague-agent] 回源历史消息失败（已忽略）：${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        active.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
        messages = active.slice(0, limit);
        const missing = ids.length - messages.length;
        if (missing > 0) note = `（另有 ${missing} 条消息已撤回、不可用或不在当前聊天）`;
      } else if (typeof input.query === 'string' && input.query.trim() !== '') {
        const terms = buildMemoryTerms(input.query);
        const candidates = typeof store.searchMessagesInChat === 'function'
          ? store.searchMessagesInChat(chatId, terms.length > 0 ? terms : input.query.trim(), 50)
          : [];
        // 先按统一可见性过滤，再按相关性取前 limit 条，最后按时间从旧到新展示。
        messages = (Array.isArray(candidates) ? candidates : [])
          .filter((message) => isMessageVisibleForModel(store, message))
          .slice(0, limit)
          .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
      } else {
        const before = parseTimeBoundaryMs(input.before);
        const after = parseTimeBoundaryMs(input.after);
        const candidates = typeof store.listChatMessages === 'function'
          ? store.listChatMessages(chatId, { before, after, limit: 100 })
          : [];
        const visible = (Array.isArray(candidates) ? candidates : []).filter((message) => isMessageVisibleForModel(store, message));
        messages = visible.length > limit ? visible.slice(-limit) : visible;
      }
      let statuses = null;
      if (memory && typeof memory.verifyMessageSources === 'function' && context.colleague?.id
        && Array.isArray(messages) && messages.length > 0) {
        const candidateIds = messages.map((message) => message.messageId);
        statuses = await memory.verifyMessageSources({
          store,
          colleagueId: context.colleague.id,
          messageIds: candidateIds,
        });
        const refetched = typeof store.getMessagesByIds === 'function'
          ? store.getMessagesByIds(candidateIds, chatId)
          : [];
        // 来源校验后二次读取：内部 DB 对账结果再次经过统一自身可见性与撤回否决过滤。
        messages = refetched
          .filter((message) => isMessageVisibleForModel(store, message))
          .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0))
          .slice(-limit);
        if (ids.length > 0) {
          const missing = ids.length - messages.length;
          note = missing > 0 ? `（另有 ${missing} 条消息已撤回、不可用或不在当前聊天）` : '';
        }
      }
      if (!Array.isArray(messages) || messages.length === 0) {
        return { count: 0, message: `没有找到符合条件的历史消息。${note}` };
      }
      return {
        count: messages.length,
        message: [
          `当前聊天历史消息（${messages.length} 条，按时间从旧到新）：`,
          ...messages.map((message) => formatHistoryLine(
            message,
            statuses && ['unavailable', 'missing', 'forbidden'].includes(statuses.get(message.messageId)) ? '（来源暂无法校验）' : '',
            { full },
          )),
          ...(note ? [note] : []),
        ].join('\n'),
      };
    },
  };

  const rememberMemoryTool = {
    name: 'colleague_memory_save',
    description: '记录或更新一条长期记忆（事实、偏好、决定、待办等）。当用户明确说“记住/记一下”，或出现长期有效的偏好、决定时调用；传 id 表示更新当前聊天产生的已有记忆。默认是这位同事在所有群聊与私聊中都知道的同事级记忆（知道但不主动提、不透露来源）；用户明确说“只在本群/别外传/别告诉别人”时把 visibility 设为 local，仅当前聊天可见。可以把 share_candidate 设为 true 提名管理员确认后成为可公开共享内容，但 local 记忆不得提名。公开共享记忆与团队公共资料只能由管理员维护。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '要记住的内容（不超过 2000 字）。' },
        kind: { type: 'string', enum: ['fact', 'preference', 'decision', 'todo', 'other'], description: '记忆类型，默认 fact。' },
        id: { type: 'string', description: '可选。要更新的当前聊天产生的记忆 ID；不填则新建。' },
        source_message_ids: { type: 'array', items: { type: 'string' }, description: '可选。来源消息 ID；默认使用本轮触发消息。' },
        visibility: { type: 'string', enum: ['colleague', 'local'], description: '可选。默认 colleague：同事在所有群聊和私聊里都知道但不主动提；local：仅当前聊天可见，用户明确要求“只在本群/别外传/别告诉别人”时使用。' },
        share_candidate: { type: 'boolean', description: '可选。true 表示提名公开共享候选，待管理员后台确认后才能被直接引用或对外分享；false 表示不提名或撤回候选。local 记忆不能提名。' },
      },
      required: ['content'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          created: { type: 'boolean' },
          shareStatus: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['id', 'created', 'shareStatus', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: typeof value?.message === 'string' ? value.message : '已处理记忆写入' }];
      },
    },
    execute: async (args) => {
      const context = requireContext(agent);
      const input = args && typeof args === 'object' ? args : {};
      const store = context.store;
      const chatId = context.chatId;
      const platform = context.platform ?? 'feishu';
      const content = typeof input.content === 'string' ? input.content : '';
      const kind = 'kind' in input ? input.kind : 'fact';
      const requestedSources = Array.isArray(input.source_message_ids)
        ? input.source_message_ids
        : (Array.isArray(context.sourceMessageIds) ? context.sourceMessageIds : []);
      const canonicalSources = requestedSources.map((id) => (
        typeof id === 'string' && id.trim() !== '' ? canonicalMessageId(id.trim(), platform) : id
      ));
      const { ids } = membershipMessage(store, chatId, canonicalSources);
      const existingId = typeof input.id === 'string' ? input.id.trim() : '';
      const visibilityArg = input.visibility === 'local' ? 'local' : (input.visibility === 'colleague' ? 'colleague' : null);
      if (existingId !== '') {
        if (typeof store.getMemory !== 'function') throw new Error('当前环境不支持更新记忆');
        const existing = store.getMemory(existingId);
        if (!existing) throw new Error(`找不到要更新的记忆：${existingId}`);
        if (existing.scope === 'shared' || existing.chatId !== chatId || (existing.platform ?? 'feishu') !== platform) {
          throw new Error('只能更新当前聊天产生的同事级或仅本聊天记忆；公开共享记忆、其他聊天或其他平台的记忆与团队公共资料由管理员维护');
        }
        if (input.share_candidate === true && visibilityArg === 'local') {
          throw new Error('只在本群的记忆不能提名公开共享');
        }
        const patch = { content, kind, status: 'active' };
        if (ids.length > 0) patch.sourceMessageIds = ids;
        if (visibilityArg !== null) patch.scope = visibilityArg;
        if (input.share_candidate === true) patch.shareStatus = 'candidate';
        else if (input.share_candidate === false && existing.shareStatus === 'candidate') patch.shareStatus = 'none';
        const updated = store.updateMemory(existingId, patch);
        const candidateNote = updated.shareStatus === 'candidate' ? '；已提名公开共享，待管理员在后台确认' : '';
        const scopeLabel = updated.scope === 'local' ? '仅本聊天' : '同事级';
        return {
          id: updated.id,
          created: false,
          shareStatus: updated.shareStatus,
          message: `已更新${scopeLabel}记忆 ${updated.id}${candidateNote}。`,
        };
      }
      if (typeof store.createMemory !== 'function') throw new Error('当前环境不支持写入记忆');
      const visibility = visibilityArg ?? 'colleague';
      if (input.share_candidate === true && visibility === 'local') {
        throw new Error('只在本群的记忆不能提名公开共享');
      }
      const created = store.createMemory({
        chatId,
        platform,
        content,
        kind,
        sourceMessageIds: ids,
        createdBy: 'agent',
        scope: visibility,
        shareStatus: visibility === 'colleague' && input.share_candidate === true ? 'candidate' : 'none',
      });
      const candidateNote = created.shareStatus === 'candidate' ? '；已提名公开共享，待管理员在后台确认' : '';
      const scopeLabel = created.scope === 'local' ? '仅本聊天' : '同事级';
      return {
        id: created.id,
        created: true,
        shareStatus: created.shareStatus,
        message: `已记下${scopeLabel}记忆 ${created.id}${candidateNote}。`,
      };
    },
  };

  const forgetMemoryTool = {
    name: 'colleague_memory_forget',
    description: '删除一条当前聊天产生的记忆（当用户明确要求忘掉某条信息，或该记忆已错误/过期时）。只能删除当前聊天产生的仅本聊天或同事级记忆；公开共享记忆、其他聊天的记忆与团队公共资料由管理员维护。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要删除的记忆 ID。' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          deleted: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['deleted', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: typeof value?.message === 'string' ? value.message : '已处理记忆删除' }];
      },
    },
    execute: async (args) => {
      const context = requireContext(agent);
      const input = args && typeof args === 'object' ? args : {};
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (id === '') throw new Error('需要提供要删除的记忆 id');
      const store = context.store;
      const existing = typeof store.getMemory === 'function' ? store.getMemory(id) : null;
      if (!existing) throw new Error(`找不到要删除的记忆：${id}`);
      if (existing.scope === 'shared' || existing.chatId !== context.chatId) {
        throw new Error('只能删除当前聊天产生的仅本聊天或同事级记忆；公开共享记忆、其他聊天的记忆与团队公共资料由管理员维护');
      }
      store.deleteMemory(id);
      return { deleted: true, message: `已删除记忆 ${id}。` };
    },
  };

  for (const tool of [searchMemoryTool, searchHistoryTool, rememberMemoryTool, forgetMemoryTool]) {
    try {
      tools.register(tool);
    } catch (error) {
      logger.warn?.(`[colleague-agent] 注册 ${tool.name} 工具失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return true;
}
