import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ensureReplyMappingSchema } from './reply-mapping.js';
import { ensureReactionSchema } from './reaction-ledger.js';
import { ensureCatchupSchema } from './catchup-scanner.js';
import { ensureCredentialRetirementsSchema } from './credential-retirements.js';
import { ensureAttachmentUploadSchema } from './attachment-uploads.js';
import { ensureChatAuthSchema } from './chat-auth.js';
import { ensureConfigChangesSchema } from './config-changes.js';
import { ensureEnableIntentsSchema } from './enable-intents.js';
import {
  canonicalChatId,
  canonicalMessageId,
  canonicalThreadKey,
  platformOfId,
  rewriteFeishuTokens,
} from './channels/conversation.js';

const SCHEMA_VERSION = 35;
export const V_EMPTY_CONTENT_VERSION = 'vEmpty';
export const ANSWER_CLAIM_LEASE_MS = 120000;
export const ANSWER_DELIVERY_MAX_ATTEMPTS = 2;
const V_EMPTY = V_EMPTY_CONTENT_VERSION;
const CONFIRMED_SENDER_TYPES = new Set(['user', 'app', 'bot']);
const ANSWER_EXPOSURE_TEXT = {
  none: '[answer-claim]',
  possible: '[answer-claim:possible]',
  confirmed: '[answer-claim:exposed]',
};
const ANSWER_EXPOSURE_RANK = { none: 0, possible: 1, confirmed: 2 };
const CARD_CLOSE_OUTCOMES = new Set(['merged', 'silent', 'cancelled']);
const UPDATE_OUTCOMES = new Set([
  'readable',
  'confirmed-empty',
  'unexpandable',
  'parse-error',
  'unavailable',
  'forbidden',
  'deleted',
]);
const ID_KEY_PART = '(?:[a-z][a-z0-9_-]*:)?[^:]+';
const REPLY_BASE_RE = new RegExp(`^reply:([^:]+):(${ID_KEY_PART}):(${ID_KEY_PART}):v([0-9a-fA-F]+|vEmpty)$`);
const CARD_KEY_RE = new RegExp(`^(reply:[^:]+:${ID_KEY_PART}:${ID_KEY_PART}:v(?:[0-9a-fA-F]+|vEmpty)):card(?::i([0-9]+))?(?::a([0-9]+):cont:([0-9]+))?$`);
const SESSION_PROVENANCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_PROVENANCE_MAX_PATHS = 200;
const SESSION_PROVENANCE_MAX_WINDOWS = 8;
const SESSION_PROVENANCE_MAX_REASONS = 6;
const OUTBOX_STATUSES = new Set(['pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled', 'superseded', 'expired']);
const MEMORY_KINDS = new Set(['fact', 'preference', 'decision', 'todo', 'other']);
const MEMORY_SCOPES = new Set(['local', 'colleague', 'shared']);
const MEMORY_SHARE_STATUSES = new Set(['none', 'candidate', 'shared']);
const MEMORY_STATUSES = new Set(['active', 'stale']);
const SUMMARY_STATUSES = new Set(['active', 'stale', 'pending_rebuild']);
const MEMORY_CONTENT_MAX_CHARS = 2000;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS seen_events (
  event_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  message_id TEXT,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL DEFAULT 'feishu',
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL,
  thread_id TEXT,
  root_id TEXT,
  parent_id TEXT,
  sender_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  sender_name TEXT,
  msg_type TEXT NOT NULL,
  content_text TEXT,
  raw_content TEXT,
  update_time INTEGER,
  mentions_json TEXT,
  mentioned_account INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'event',
  purged_at INTEGER,
  source_version TEXT,
  source_readable INTEGER NOT NULL DEFAULT 1,
  reply_state TEXT NOT NULL DEFAULT 'new',
  inbound_phase TEXT NOT NULL DEFAULT 'received',
  reply_run_id TEXT
);

CREATE INDEX IF NOT EXISTS messages_chat_created_idx ON messages(chat_id, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  content,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS pending_groups (
  chat_id TEXT PRIMARY KEY,
  added_by TEXT,
  member_version INTEGER NOT NULL DEFAULT 0,
  added_by_event_id TEXT,
  recorded_at INTEGER,
  auto_enable_consumed INTEGER NOT NULL DEFAULT 0,
  auto_enable_consumed_at INTEGER,
  auto_enable_consumed_intent_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL,
  reply_to_message_id TEXT,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  provider_message_id TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'text',
  kind TEXT NOT NULL DEFAULT 'text',
  stage TEXT NOT NULL DEFAULT 'intent',
  order_index INTEGER NOT NULL DEFAULT 0,
  boot_id TEXT,
  next_attempt_at INTEGER,
  expires_at INTEGER,
  is_final INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT
);

CREATE TABLE IF NOT EXISTS agent_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL,
  msg_type TEXT NOT NULL,
  content TEXT NOT NULL,
  attribution TEXT,
  origin TEXT,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  provider_message_id TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  session_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_provenance (
  session_id TEXT PRIMARY KEY,
  suspicious_source INTEGER NOT NULL DEFAULT 0,
  suspicious_at INTEGER,
  suspicious_reasons TEXT NOT NULL DEFAULT '[]',
  written_paths TEXT NOT NULL DEFAULT '[]',
  turn_windows TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS session_provenance_updated_idx ON session_provenance(updated_at);

CREATE TABLE IF NOT EXISTS chat_workspaces (
  chat_key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  config_binding TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_model_state (
  chat_key TEXT NOT NULL,
  role TEXT NOT NULL,
  following_default INTEGER NOT NULL DEFAULT 0,
  provider TEXT,
  model TEXT,
  reasoning_effort TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_key, role)
);

CREATE TABLE IF NOT EXISTS gate_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  message_ids TEXT NOT NULL,
  reply INTEGER NOT NULL,
  confidence REAL NOT NULL,
  reason TEXT NOT NULL,
  close_bot_thread INTEGER NOT NULL DEFAULT 0,
  bot_thread_closed INTEGER NOT NULL DEFAULT 0,
  degraded INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reply_sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS reply_sends_chat_time_idx ON reply_sends(colleague_id, chat_id, sent_at DESC);

CREATE TABLE IF NOT EXISTS reply_guard_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_ids TEXT NOT NULL,
  reason TEXT NOT NULL,
  action TEXT NOT NULL,
  retry_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS reply_guard_events_chat_time_idx
  ON reply_guard_events(colleague_id, chat_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pending_approvals (
  id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS pending_approvals_colleague_idx ON pending_approvals(colleague_id);

CREATE TABLE IF NOT EXISTS question_requests (
  id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS question_requests_colleague_idx ON question_requests(colleague_id);

CREATE TABLE IF NOT EXISTS attachment_reviews (
  id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS attachment_reviews_colleague_idx ON attachment_reviews(colleague_id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS chat_summaries (
  chat_id TEXT NOT NULL,
  thread_key TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  covered_until_message_id TEXT,
  covered_until_created_at INTEGER,
  covered_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, thread_key)
);

CREATE TABLE IF NOT EXISTS summary_generations (
  chat_id TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, thread_key)
);

CREATE TABLE IF NOT EXISTS protected_messages (
  message_id TEXT PRIMARY KEY,
  deleted INTEGER NOT NULL DEFAULT 0,
  purged_at INTEGER,
  recalled INTEGER NOT NULL DEFAULT 0,
  recorded_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'feishu',
  scope TEXT NOT NULL DEFAULT 'colleague',
  share_status TEXT NOT NULL DEFAULT 'none',
  kind TEXT NOT NULL DEFAULT 'fact',
  content TEXT NOT NULL,
  source_message_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT 'agent',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  verified_at INTEGER
);

CREATE INDEX IF NOT EXISTS memories_chat_scope_status_idx ON memories(chat_id, scope, status);
CREATE INDEX IF NOT EXISTS memories_share_status_idx ON memories(share_status);
`;

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field} 不能为空`);
  }
  return value;
}

function requireModelRole(role) {
  if (role !== 'primary' && role !== 'auxiliary') throw new TypeError('role 必须为 primary 或 auxiliary');
  return role;
}

function mapChatModelState(row) {
  if (!row) return null;
  const followingDefault = row.following_default === 1;
  return {
    chatKey: row.chat_key,
    role: row.role,
    followingDefault,
    provider: followingDefault ? null : (typeof row.provider === 'string' ? row.provider : null),
    model: followingDefault ? null : (typeof row.model === 'string' ? row.model : null),
    reasoningEffort: followingDefault || typeof row.reasoning_effort !== 'string' ? null : row.reasoning_effort,
    updatedAt: row.updated_at,
  };
}

function optionalString(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function parseMessageMentions(value) {
  if (typeof value !== 'string' || value.trim() === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((mention) => mention && typeof mention === 'object' && typeof mention.id === 'string' && mention.id !== '')
    .map((mention) => ({
      id: mention.id,
      ...(typeof mention.key === 'string' && mention.key !== '' ? { key: mention.key } : {}),
      ...(typeof mention.name === 'string' && mention.name !== '' ? { name: mention.name } : {}),
    }));
}

function mapMessage(row) {
  if (!row) return null;
  return {
    messageId: row.message_id,
    platform: row.platform ?? 'feishu',
    chatId: row.chat_id,
    chatType: row.chat_type,
    threadId: row.thread_id ?? null,
    rootId: row.root_id ?? null,
    parentId: row.parent_id ?? null,
    senderId: row.sender_id,
    senderType: row.sender_type,
    senderName: row.sender_name ?? null,
    msgType: row.msg_type,
    contentText: row.content_text ?? null,
    rawContent: row.raw_content ?? null,
    mentionsJson: row.mentions_json ?? null,
    mentions: parseMessageMentions(row.mentions_json),
    mentionedAccount: row.mentioned_account === 1,
    createdAt: row.created_at,
    updateTime: row.update_time ?? null,
    receivedAt: row.received_at,
    deleted: row.deleted === 1,
    source: row.source,
    purgedAt: row.purged_at ?? null,
    purged: row.purged_at !== null && row.purged_at !== undefined,
    sourceVersion: row.source_version ?? null,
    sourceReadable: row.source_readable !== 0,
    replyState: row.reply_state ?? 'new',
    inboundPhase: row.inbound_phase ?? 'received',
    replyRunId: row.reply_run_id ?? null,
  };
}

function mapChatSummary(row) {
  if (!row) return null;
  return {
    chatId: row.chat_id,
    threadKey: row.thread_key,
    summary: row.summary,
    version: row.version,
    coveredUntilMessageId: row.covered_until_message_id ?? null,
    coveredUntilCreatedAt: row.covered_until_created_at ?? null,
    coveredCount: row.covered_count,
    status: row.status,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    chatId: row.chat_id,
    platform: row.platform ?? 'feishu',
    scope: row.scope,
    shareStatus: row.share_status,
    kind: row.kind,
    content: row.content,
    sourceMessageIds: parseJsonArray(row.source_message_ids).filter((id) => typeof id === 'string' && id !== ''),
    createdBy: row.created_by,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    verifiedAt: row.verified_at ?? null,
  };
}

function normalizeMemoryContent(value) {
  if (typeof value !== 'string') throw new TypeError('memory.content 应为字符串');
  const content = value.trim();
  if (content === '') throw new TypeError('memory.content 不能为空');
  if ([...content].length > MEMORY_CONTENT_MAX_CHARS) {
    throw new TypeError(`memory.content 不能超过 ${MEMORY_CONTENT_MAX_CHARS} 字`);
  }
  return content;
}

function normalizeSourceMessageIds(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError('memory.sourceMessageIds 应为数组');
  const ids = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id !== '' && !ids.includes(id)) ids.push(id);
  }
  return ids.slice(0, 50);
}

function normalizeMemoryKind(value) {
  const kind = value === undefined || value === null ? 'fact' : value;
  if (!MEMORY_KINDS.has(kind)) throw new TypeError(`未知的记忆类型：${kind}`);
  return kind;
}

function normalizeMemoryStatus(value) {
  const status = value === undefined || value === null ? 'active' : value;
  if (!MEMORY_STATUSES.has(status)) throw new TypeError(`未知的记忆状态：${status}`);
  return status;
}

function normalizeChatSummaryEntry(entry) {
  const chatId = canonicalChatId(requireNonEmptyString(entry?.chatId, 'summary.chatId'));
  const threadKey = canonicalThreadKey(typeof entry?.threadKey === 'string' ? entry.threadKey : '');
  const summary = requireNonEmptyString(entry?.summary, 'summary.summary');
  if ([...summary].length > 8000) throw new TypeError('summary.summary 不能超过 8000 字');
  const status = entry?.status === undefined ? 'active' : entry.status;
  if (!SUMMARY_STATUSES.has(status)) throw new TypeError(`未知的摘要状态：${status}`);
  const coveredUntilMessageId = optionalString(entry?.coveredUntilMessageId)
    ? canonicalMessageId(optionalString(entry.coveredUntilMessageId))
    : null;
  const coveredUntilCreatedAt = Number.isFinite(Number(entry?.coveredUntilCreatedAt))
    && entry?.coveredUntilCreatedAt !== null
    && entry?.coveredUntilCreatedAt !== undefined
    ? Math.trunc(Number(entry.coveredUntilCreatedAt))
    : null;
  const coveredCount = Math.max(0, Math.trunc(Number(entry?.coveredCount) || 0));
  const lastError = typeof entry?.lastError === 'string' && entry.lastError.trim() !== ''
    ? entry.lastError.replace(/\s+/g, ' ').trim().slice(0, 500)
    : null;
  return {
    chatId,
    threadKey,
    summary,
    status,
    coveredUntilMessageId,
    coveredUntilCreatedAt,
    coveredCount,
    lastError,
  };
}

function writeChatSummaryRow(db, entry, now) {
  const existing = db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_key = ?')
    .get(entry.chatId, entry.threadKey);
  const version = existing ? existing.version + 1 : 1;
  const createdAt = existing ? existing.created_at : now;
  db.prepare(`
    INSERT INTO chat_summaries(
      chat_id, thread_key, summary, version, covered_until_message_id, covered_until_created_at,
      covered_count, status, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, thread_key) DO UPDATE SET
      summary = excluded.summary,
      version = excluded.version,
      covered_until_message_id = excluded.covered_until_message_id,
      covered_until_created_at = excluded.covered_until_created_at,
      covered_count = excluded.covered_count,
      status = excluded.status,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(
    entry.chatId,
    entry.threadKey,
    entry.summary,
    version,
    entry.coveredUntilMessageId,
    entry.coveredUntilCreatedAt,
    entry.coveredCount,
    entry.status,
    entry.lastError,
    createdAt,
    now,
  );
  return db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_key = ?')
    .get(entry.chatId, entry.threadKey);
}

function memoryScore(content, terms) {
  const haystack = content.toLowerCase();
  let score = 0;
  for (const term of terms) {
    let index = haystack.indexOf(term);
    while (index !== -1) {
      score += Math.min(term.length, 8);
      index = haystack.indexOf(term, index + term.length);
    }
  }
  return score;
}

function mapOutbox(row) {
  if (!row) return null;
  let payload = null;
  if (typeof row.payload_json === 'string' && row.payload_json !== '') {
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      payload = null;
    }
  }
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    chatId: row.chat_id,
    replyToMessageId: row.reply_to_message_id ?? null,
    text: row.text,
    status: row.status,
    attempt: row.attempt,
    providerMessageId: row.provider_message_id ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    purpose: row.purpose ?? 'text',
    kind: row.kind ?? 'text',
    stage: row.stage ?? 'intent',
    orderIndex: Number(row.order_index) || 0,
    bootId: row.boot_id ?? null,
    nextAttemptAt: row.next_attempt_at ?? null,
    expiresAt: row.expires_at ?? null,
    isFinal: row.is_final === 1,
    payload,
  };
}

function mapPendingGroupRow(row) {
  if (!row) return null;
  return {
    chatId: row.chat_id,
    addedBy: row.added_by ?? null,
    memberVersion: Number(row.member_version) || 0,
    addedByEventId: row.added_by_event_id ?? null,
    recordedAt: row.recorded_at ?? null,
    autoEnableConsumed: row.auto_enable_consumed === 1,
    autoEnableConsumedAt: row.auto_enable_consumed_at ?? null,
    autoEnableConsumedIntentId: row.auto_enable_consumed_intent_id ?? null,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

function mapAgentOutbox(row) {
  if (!row) return null;
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    chatId: row.chat_id,
    msgType: row.msg_type,
    content: row.content,
    attribution: row.attribution ?? null,
    origin: row.origin ?? null,
    status: row.status,
    attempt: row.attempt,
    providerMessageId: row.provider_message_id ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseJsonArray(text) {
  if (typeof text !== 'string' || text === '') return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // 历史损坏的 JSON 按空数组处理，不影响读取判断记录。
    return [];
  }
}

function normalizeProvenancePaths(value) {
  const paths = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim();
    if (normalized === '' || normalized.length > 256 || paths.includes(normalized)) continue;
    paths.push(normalized);
    if (paths.length >= SESSION_PROVENANCE_MAX_PATHS) break;
  }
  return paths;
}

function normalizeProvenanceWindows(value) {
  const windows = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object') continue;
    const startedAt = Number(item.startedAt);
    const endedAt = Number(item.endedAt);
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) continue;
    windows.push({
      startedAt: Math.trunc(startedAt),
      endedAt: Math.trunc(endedAt),
      hasFileChangingStep: item.hasFileChangingStep === true,
    });
  }
  return windows.slice(-SESSION_PROVENANCE_MAX_WINDOWS);
}

function normalizeProvenanceReasons(value) {
  const reasons = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().slice(0, 160);
    if (normalized === '' || reasons.includes(normalized)) continue;
    reasons.push(normalized);
    if (reasons.length >= SESSION_PROVENANCE_MAX_REASONS) break;
  }
  return reasons;
}

function exactFtsPhrase(query) {
  return `"${query.replaceAll('"', '""')}"`;
}

function escapeLike(query) {
  return query.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function normalizeSearchTerms(terms, limit = 18) {
  const normalized = [];
  for (const value of Array.isArray(terms) ? terms : []) {
    if (typeof value !== 'string') continue;
    const term = value.trim().toLowerCase();
    if (term === '' || normalized.includes(term)) continue;
    normalized.push(term);
    if (normalized.length >= limit) break;
  }
  return normalized;
}

function computeContentVersion(msgType, contentText, mentionsJson) {
  const text = typeof contentText === 'string' ? contentText : '';
  const ids = [...new Set(parseMessageMentions(mentionsJson).map((mention) => mention.id))].sort();
  return createHash('sha256').update(`${msgType ?? ''}\n${text}\n${ids.join(',')}`).digest('hex').slice(0, 12);
}

function computeStoredVersionFromRow(row) {
  if (typeof row?.source_version === 'string' && row.source_version !== '') return row.source_version;
  if (row?.source_readable === 0) return V_EMPTY;
  return computeContentVersion(row?.msg_type, row?.content_text, row?.mentions_json);
}

function normalizeAnswerReason(reason) {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed.slice(0, 500);
}

function parseAnswerExposure(text) {
  if (text === ANSWER_EXPOSURE_TEXT.possible) return 'possible';
  if (text === ANSWER_EXPOSURE_TEXT.confirmed) return 'confirmed';
  return 'none';
}

function parseDeliveryState(lastError) {
  if (typeof lastError !== 'string' || lastError.trim() === '') {
    return { ok: false, deliveryAttempts: 0, reason: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(lastError);
  } catch {
    return { ok: false, deliveryAttempts: 0, reason: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, deliveryAttempts: 0, reason: null };
  }
  if (!Number.isInteger(parsed.deliveryAttempts) || parsed.deliveryAttempts < 0) {
    return { ok: false, deliveryAttempts: 0, reason: null };
  }
  if (parsed.reason !== null && parsed.reason !== undefined && typeof parsed.reason !== 'string') {
    return { ok: false, deliveryAttempts: 0, reason: null };
  }
  return {
    ok: true,
    deliveryAttempts: parsed.deliveryAttempts,
    reason: typeof parsed.reason === 'string' ? parsed.reason : null,
  };
}

function encodeDeliveryState(deliveryAttempts, reason) {
  return JSON.stringify({ deliveryAttempts, reason: normalizeAnswerReason(reason) });
}

function parseAnswerBaseKey(key, field = 'key') {
  if (typeof key !== 'string' || key === '') throw new TypeError(`${field} 不能为空`);
  const canonicalKey = rewriteFeishuTokens(key);
  const base = canonicalKey.endsWith(':answered') ? canonicalKey.slice(0, -':answered'.length) : canonicalKey;
  const match = REPLY_BASE_RE.exec(base);
  if (!match) throw new TypeError(`${field} 不是合法的版本化回答键：${key}`);
  return {
    base,
    colleagueId: match[1],
    chatId: match[2],
    messageId: match[3],
    version: match[4],
  };
}

function requireMatchingChatId(parsed, chatId) {
  if (chatId === undefined || chatId === null) return;
  const value = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
  if (value !== parsed.chatId) throw new TypeError(`chatId 与回答键不一致：${value}`);
}

function normalizeExpectedAttempt(expectedAttempt) {
  const attempt = Number(expectedAttempt);
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new TypeError('expectedAttempt 应为正整数');
  }
  return attempt;
}

function normalizeExposureInput(exposure) {
  if (exposure === 'exposed') return 'confirmed';
  if (exposure === 'none' || exposure === 'possible' || exposure === 'confirmed') return exposure;
  throw new TypeError(`未知的正文曝光状态：${exposure}`);
}

function resolveUpdateOutcome(patch) {
  if (patch?.deleted === true) return 'deleted';
  const raw = patch?.outcome ?? patch?.classification ?? patch?.subtype ?? patch?.subKind ?? patch?.result ?? null;
  if (raw === 'found') {
    const sub = patch?.foundSubtype
      ?? patch?.subtype
      ?? patch?.subKind
      ?? (patch?.classification && patch.classification !== 'found' ? patch.classification : null);
    if (sub) return sub;
    return patch?.sourceReadable === false ? 'confirmed-empty' : 'readable';
  }
  if (raw === 'recalled') return 'deleted';
  if (raw !== null && raw !== undefined) return raw;
  if (patch?.sourceReadable === false) return 'confirmed-empty';
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'contentText')) {
    return typeof patch.contentText === 'string' && patch.contentText !== '' ? 'readable' : 'confirmed-empty';
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'rawContent')) return 'confirmed-empty';
  return 'unavailable';
}

function parseCardKey(key, field = 'cardKey') {
  if (typeof key !== 'string' || key === '') throw new TypeError(`${field} 不能为空`);
  const canonicalKey = rewriteFeishuTokens(key);
  const match = CARD_KEY_RE.exec(canonicalKey);
  if (!match) throw new TypeError(`${field} 不是合法的卡片实例键：${key}`);
  const instance = match[2] === undefined ? 1 : Number(match[2]);
  if (match[2] !== undefined && instance < 2) {
    throw new TypeError(`${field} 的实例编号必须 ≥2 或省略：${key}`);
  }
  const attempt = match[3] === undefined ? null : Number(match[3]);
  const contIndex = match[4] === undefined ? null : Number(match[4]);
  if (attempt !== null && attempt < 1) throw new TypeError(`${field} 的 attempt 必须 ≥1：${key}`);
  if (contIndex !== null && contIndex < 1) throw new TypeError(`${field} 的续卡序号必须 ≥1：${key}`);
  const base = match[1];
  const baseMatch = REPLY_BASE_RE.exec(base);
  return {
    base,
    colleagueId: baseMatch[1],
    chatId: baseMatch[2],
    messageId: baseMatch[3],
    version: baseMatch[4],
    instance,
    attempt,
    contIndex,
    isContinuation: attempt !== null,
  };
}

function parseFinalCarrierRow(row) {
  if (!row) return null;
  const providerMessageId = row.provider_message_id ?? null;
  if (row.text === '[final-carrier:text]') {
    return { carrierKind: 'text', carrierKey: null, providerMessageId };
  }
  if (typeof row.text === 'string' && row.text.startsWith('[final-carrier:card:') && row.text.endsWith(']')) {
    const carrierKey = row.text.slice('[final-carrier:card:'.length, -1);
    if (carrierKey !== '') return { carrierKind: 'card', carrierKey, providerMessageId };
  }
  return null;
}

function isStructuredOutboxKey(key) {
  return typeof key === 'string' && (
    /^reply:[^:]+:(?:[a-z][a-z0-9_-]*:)?[^:]+:(?:[a-z][a-z0-9_-]*:)?[^:]+:v[^:]+:/.test(key)
    || /^attachment:[^:]+:(?:[a-z][a-z0-9_-]*:)?[^:]+:(?:[a-z][a-z0-9_-]*:)?[^:]+:v[^:]+:a[0-9]+:i[0-9]+:/.test(key)
  );
}

function isControlOutboxKey(key) {
  return typeof key === 'string' && (
    key.endsWith(':answered') || key.endsWith(':closed') || key.endsWith(':final-carrier')
  );
}

function listRegisteredSummaryScopesDb(db, chatId) {
  const rows = db.prepare(`
    SELECT thread_key FROM summary_generations WHERE chat_id = ?
    UNION
    SELECT thread_key FROM chat_summaries WHERE chat_id = ?
  `).all(chatId, chatId);
  return rows.map((row) => row.thread_key);
}

function bumpSummaryScopeDb(db, chatId, threadKey, now) {
  db.prepare(`
    INSERT INTO summary_generations(chat_id, thread_key, generation, updated_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(chat_id, thread_key) DO UPDATE SET
      generation = summary_generations.generation + 1,
      updated_at = excluded.updated_at
  `).run(chatId, threadKey, now);
  return db.prepare(`
    UPDATE chat_summaries SET status = 'stale', updated_at = ?
    WHERE chat_id = ? AND thread_key = ? AND status IN ('active', 'pending_rebuild')
  `).run(now, chatId, threadKey).changes;
}

function invalidateSummaryScopesDb(db, chatId, {
  messageId = null,
  rootId = null,
  threadId = null,
  allTopics = false,
  createMain = true,
  now = Date.now(),
} = {}) {
  const scopes = new Set();
  if (createMain) scopes.add('');
  const registered = listRegisteredSummaryScopesDb(db, chatId);
  if (registered.includes('')) scopes.add('');
  const matchKeys = [messageId, rootId, threadId]
    .filter((value) => typeof value === 'string' && value !== '');
  for (const key of registered) {
    if (key === '') continue;
    if (allTopics || matchKeys.includes(key)) scopes.add(key);
  }
  let staleChanges = 0;
  for (const key of scopes) staleChanges += bumpSummaryScopeDb(db, chatId, key, now);
  return { scopes: scopes.size, staleChanges };
}

function invalidateSummariesForMessageRowDb(db, row, now) {
  return invalidateSummaryScopesDb(db, row.chat_id, {
    messageId: row.message_id,
    rootId: row.root_id,
    threadId: row.thread_id,
    createMain: true,
    now,
  });
}

function invalidateSummariesForOutboxMessageDb(db, messageId, now) {
  const rows = db.prepare(`
    SELECT DISTINCT chat_id FROM outbox WHERE provider_message_id = ?
  `).all(messageId);
  let scopes = 0;
  for (const row of rows) {
    scopes += invalidateSummaryScopesDb(db, row.chat_id, { allTopics: true, createMain: true, now }).scopes;
  }
  return scopes;
}

function markMemoriesStaleBySourceDb(db, messageId, now) {
  const rows = db.prepare(`
    SELECT id, source_message_ids FROM memories
    WHERE status = 'active' AND source_message_ids LIKE ? ESCAPE '\\'
  `).all(`%${escapeLike(messageId)}%`);
  const update = db.prepare("UPDATE memories SET status = 'stale', updated_at = ? WHERE id = ?");
  let changed = 0;
  for (const row of rows) {
    const sources = parseJsonArray(row.source_message_ids);
    if (!sources.includes(messageId)) continue;
    update.run(now, row.id);
    changed += 1;
  }
  return changed;
}

function upsertProtectionDb(db, messageId, { deleted = null, purgedAt = null, recalled = null } = {}, now) {
  const existing = db.prepare('SELECT * FROM protected_messages WHERE message_id = ?').get(messageId);
  if (existing) {
    db.prepare(`
      UPDATE protected_messages
      SET deleted = MAX(deleted, ?), recalled = MAX(recalled, ?), purged_at = COALESCE(purged_at, ?)
      WHERE message_id = ?
    `).run(
      deleted === null ? existing.deleted : (deleted ? 1 : 0),
      recalled === null ? existing.recalled : (recalled ? 1 : 0),
      purgedAt ?? null,
      messageId,
    );
    return;
  }
  db.prepare(`
    INSERT INTO protected_messages(message_id, deleted, purged_at, recalled, recorded_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(messageId, deleted ? 1 : 0, purgedAt ?? null, recalled ? 1 : 0, now);
}

function insertTombstoneDb(db, messageId, now) {
  return db.prepare(`
    INSERT OR IGNORE INTO seen_events(event_id, kind, message_id, received_at)
    VALUES (?, 'recall_tombstone', ?, ?)
  `).run(`recall-tombstone:${messageId}`, messageId, now).changes > 0;
}

function isTombstonedDb(db, messageId) {
  return Boolean(db.prepare(`
    SELECT 1 AS hit FROM seen_events WHERE event_id = ? AND kind = 'recall_tombstone'
  `).get(`recall-tombstone:${messageId}`));
}

function deleteMessageFtsDb(db, messageId) {
  db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(messageId);
}

function rebuildMessageFtsDb(db, messageId, contentText) {
  deleteMessageFtsDb(db, messageId);
  if (typeof contentText === 'string' && contentText.trim() !== '') {
    db.prepare('INSERT INTO messages_fts(message_id, content) VALUES (?, ?)').run(messageId, contentText);
  }
}

function recallMessageDb(db, messageId, { eventId = null, now = Date.now() } = {}) {
  let eventRecorded = false;
  if (eventId) {
    const seen = db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?').get(eventId);
    if (!seen) {
      db.prepare("INSERT INTO seen_events(event_id, kind, message_id, received_at) VALUES (?, 'recall', ?, ?)")
        .run(eventId, messageId, now);
      eventRecorded = true;
    }
  }
  const tombstoneInserted = insertTombstoneDb(db, messageId, now);
  const row = db.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId);
  let messageUpdated = false;
  if (row) {
    const needsUpdate = row.deleted !== 1
      || row.content_text !== null
      || row.raw_content !== null
      || row.purged_at === null
      || row.source_readable !== 0
      || row.source_version !== V_EMPTY;
    if (needsUpdate) {
      db.prepare(`
        UPDATE messages
        SET deleted = 1, content_text = NULL, raw_content = NULL, purged_at = COALESCE(purged_at, ?),
            source_version = ?, source_readable = 0
        WHERE message_id = ?
      `).run(now, V_EMPTY, messageId);
      messageUpdated = true;
    }
  }
  deleteMessageFtsDb(db, messageId);
  upsertProtectionDb(db, messageId, { deleted: true, purgedAt: now, recalled: true }, now);
  let memoriesInvalidated = 0;
  let scopesInvalidated = 0;
  if (tombstoneInserted || messageUpdated) {
    memoriesInvalidated = markMemoriesStaleBySourceDb(db, messageId, now);
  }
  if (messageUpdated || (!row && tombstoneInserted)) {
    if (row) scopesInvalidated = invalidateSummariesForMessageRowDb(db, row, now).scopes;
    else scopesInvalidated = invalidateSummariesForOutboxMessageDb(db, messageId, now);
  }
  return { eventRecorded, tombstoneInserted, messageUpdated, memoriesInvalidated, scopesInvalidated };
}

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

function repairProtectedStateOnUpgrade(db, now) {
  const recallRows = db.prepare(`
    SELECT DISTINCT message_id FROM seen_events
    WHERE kind IN ('recall', 'recall_tombstone') AND message_id IS NOT NULL AND TRIM(message_id) != ''
  `).all();
  for (const { message_id: messageId } of recallRows) {
    const tombstoneInserted = insertTombstoneDb(db, messageId, now);
    upsertProtectionDb(db, messageId, { deleted: true, purgedAt: now, recalled: true }, now);
    const row = db.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId);
    let changed = false;
    if (row) {
      const needsUpdate = row.deleted !== 1
        || row.content_text !== null
        || row.raw_content !== null
        || row.purged_at === null
        || row.source_readable !== 0
        || row.source_version !== V_EMPTY;
      if (needsUpdate) {
        db.prepare(`
          UPDATE messages
          SET deleted = 1, content_text = NULL, raw_content = NULL, purged_at = COALESCE(purged_at, ?),
              source_version = ?, source_readable = 0
          WHERE message_id = ?
        `).run(now, V_EMPTY, messageId);
        changed = true;
      }
    }
    deleteMessageFtsDb(db, messageId);
    if (changed || (!row && tombstoneInserted)) {
      markMemoriesStaleBySourceDb(db, messageId, now);
      if (row) invalidateSummariesForMessageRowDb(db, row, now);
      else invalidateSummariesForOutboxMessageDb(db, messageId, now);
    }
  }

  const protectedRows = db.prepare('SELECT * FROM protected_messages').all();
  for (const protectedRow of protectedRows) {
    const row = db.prepare('SELECT * FROM messages WHERE message_id = ?').get(protectedRow.message_id);
    if (!row) continue;
    const recalled = protectedRow.recalled === 1
      || protectedRow.deleted === 1
      || isTombstonedDb(db, protectedRow.message_id);
    if (recalled) {
      const needsUpdate = row.deleted !== 1
        || row.content_text !== null
        || row.raw_content !== null
        || row.purged_at === null
        || row.source_readable !== 0
        || row.source_version !== V_EMPTY;
      if (needsUpdate) {
        db.prepare(`
          UPDATE messages
          SET deleted = 1, content_text = NULL, raw_content = NULL, purged_at = COALESCE(purged_at, ?),
              source_version = ?, source_readable = 0
          WHERE message_id = ?
        `).run(protectedRow.purged_at ?? now, V_EMPTY, protectedRow.message_id);
        markMemoriesStaleBySourceDb(db, protectedRow.message_id, now);
        invalidateSummariesForMessageRowDb(db, row, now);
      }
      deleteMessageFtsDb(db, protectedRow.message_id);
    } else if (protectedRow.purged_at !== null && protectedRow.purged_at !== undefined) {
      const needsUpdate = row.purged_at === null || row.content_text !== null || row.raw_content !== null;
      if (needsUpdate) {
        db.prepare(`
          UPDATE messages
          SET purged_at = COALESCE(purged_at, ?), content_text = NULL, raw_content = NULL
          WHERE message_id = ?
        `).run(protectedRow.purged_at, protectedRow.message_id);
        markMemoriesStaleBySourceDb(db, protectedRow.message_id, now);
        invalidateSummariesForMessageRowDb(db, row, now);
      }
      deleteMessageFtsDb(db, protectedRow.message_id);
    }
  }

  const currentRows = db.prepare('SELECT * FROM messages WHERE deleted = 1 OR purged_at IS NOT NULL').all();
  for (const row of currentRows) {
    upsertProtectionDb(db, row.message_id, {
      deleted: row.deleted === 1,
      purgedAt: row.purged_at ?? now,
      recalled: false,
    }, now);
    const needsClear = row.content_text !== null || row.raw_content !== null;
    const needsSource = row.deleted === 1 && (row.source_readable !== 0 || row.source_version !== V_EMPTY);
    if (needsClear) {
      db.prepare('UPDATE messages SET content_text = NULL, raw_content = NULL WHERE message_id = ?')
        .run(row.message_id);
    }
    if (row.deleted === 1) {
      db.prepare(`
        UPDATE messages SET purged_at = COALESCE(purged_at, ?), source_version = ?, source_readable = 0
        WHERE message_id = ?
      `).run(now, V_EMPTY, row.message_id);
    }
    deleteMessageFtsDb(db, row.message_id);
    if (needsClear || needsSource) {
      markMemoriesStaleBySourceDb(db, row.message_id, now);
      invalidateSummariesForMessageRowDb(db, row, now);
    }
  }

  const tombstoneRows = db.prepare(`
    SELECT message_id FROM seen_events
    WHERE kind = 'recall_tombstone' AND message_id IS NOT NULL AND TRIM(message_id) != ''
  `).all();
  for (const { message_id: messageId } of tombstoneRows) {
    upsertProtectionDb(db, messageId, { deleted: true, purgedAt: now, recalled: true }, now);
  }
}

function verifyReplyMappingV16(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('reply_runs','reply_cards')").all();
  if (tables.length !== 2) throw new Error('v16 迁移缺少 reply_runs/reply_cards 表');
  const runColumns = db.prepare('PRAGMA table_info(reply_runs)').all().map((row) => row.name);
  const cardColumns = db.prepare('PRAGMA table_info(reply_cards)').all().map((row) => row.name);
  for (const column of ['id', 'colleague_id', 'chat_id', 'trigger_message_id', 'state', 'delivery_unknown', 'planned_parts', 'retention_until']) {
    if (!runColumns.includes(column)) throw new Error(`v16 reply_runs 缺少列 ${column}`);
  }
  for (const column of ['id', 'dedupe_key', 'run_id', 'card_message_id', 'message_state', 'state', 'final_write_state',
    'final_unknown_seen', 'progress_sealed', 'answer_exposure', 'write_state', 'write_uncertain', 'write_token', 'write_kind',
    'continued_from_card_id', 'continued_from_run_id', 'interrupted_at', 'continuation_until', 'retention_until']) {
    if (!cardColumns.includes(column)) throw new Error(`v16 reply_cards 缺少列 ${column}`);
  }
  const runIndexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='reply_runs'").all().map((row) => row.name);
  if (!runIndexes.includes('reply_runs_state_updated_idx')) throw new Error('v16 reply_runs 缺少索引');
}

const BACKUP_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

function readBackupManifest(dbPath) {
  try {
    const parsed = JSON.parse(readFileSync(`${dbPath}.backups.json`, 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      return { version: 1, entries: parsed.entries.filter((entry) => entry && typeof entry.backupPath === 'string') };
    }
  } catch {
    // 清单缺失或损坏时从空清单开始，不阻塞迁移。
  }
  return { version: 1, entries: [] };
}

function writeBackupManifest(dbPath, manifest) {
  const manifestPath = `${dbPath}.backups.json`;
  const temporary = `${manifestPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(temporary, manifestPath);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1)); } catch { /* ignore */ }
    }
  }
  try { unlinkSync(temporary); } catch { /* ignore */ }
  throw lastError;
}

export function listMigrationBackups(dbPath) {
  if (!dbPath || dbPath === ':memory:') return [];
  return readBackupManifest(dbPath).entries;
}

export function pruneExpiredBackups(dbPath, { now = Date.now() } = {}) {
  if (!dbPath || dbPath === ':memory:') return 0;
  const manifest = readBackupManifest(dbPath);
  const at = Math.trunc(Number(now));
  let removed = 0;
  const kept = [];
  for (const entry of manifest.entries) {
    if (Number(entry.expiresAt) > at) {
      kept.push(entry);
      continue;
    }
    try {
      if (existsSync(entry.backupPath)) unlinkSync(entry.backupPath);
      removed += 1;
    } catch {
      kept.push(entry);
    }
  }
  if (removed > 0 || kept.length !== manifest.entries.length) {
    try {
      writeBackupManifest(dbPath, { version: 1, entries: kept });
    } catch {
      // 清单写入失败不影响已完成的清理。
    }
  }
  return removed;
}

function recordMigrationBackup(dbPath, backupPath, version) {
  try {
    const at = Date.now();
    const manifest = readBackupManifest(dbPath);
    const kept = [];
    for (const entry of manifest.entries) {
      if (entry.backupPath === backupPath) continue;
      if (Number(entry.expiresAt) <= at) {
        try {
          if (existsSync(entry.backupPath)) unlinkSync(entry.backupPath);
        } catch {
          kept.push(entry);
        }
        continue;
      }
      kept.push(entry);
    }
    kept.push({
      backupPath,
      sourceVersion: version,
      targetVersion: SCHEMA_VERSION,
      createdAt: at,
      expiresAt: at + BACKUP_RETENTION_MS,
    });
    writeBackupManifest(dbPath, { version: 1, entries: kept });
  } catch {
    // 清单记录失败不影响已校验的备份文件。
  }
}

function backupBeforeMigration(db, dbPath, version) {
  if (!dbPath || dbPath === ':memory:' || version === 0 || !existsSync(dbPath)) return null;
  const backupPath = `${dbPath}.v${version}.bak`;
  try {
    if (existsSync(backupPath)) unlinkSync(backupPath);
    db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
    const probe = new DatabaseSync(backupPath, { readOnly: true });
    try {
      const check = probe.prepare('PRAGMA quick_check').get();
      const ver = probe.prepare('PRAGMA user_version').get();
      const ok = (check?.quick_check === 'ok' || Number(check?.quick_check ?? 0) === 1)
        && Number(ver?.user_version ?? -1) === version;
      for (const table of ['messages', 'outbox']) {
        const existsInSource = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
        if (!existsInSource) continue;
        const sourceCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count ?? 0);
        const backupCount = Number(probe.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count ?? 0);
        if (sourceCount !== backupCount) throw new Error(`迁移前备份行数不一致（${table}）`);
      }
      if (!ok) throw new Error('迁移前备份完整性或版本校验失败');
    } finally {
      probe.close();
    }
    recordMigrationBackup(dbPath, backupPath, version);
    return backupPath;
  } catch (error) {
    try { if (existsSync(backupPath)) unlinkSync(backupPath); } catch { /* best-effort cleanup */ }
    throw new Error(`迁移前备份失败（${dbPath}）：${error instanceof Error ? error.message : String(error)}`);
  }
}

function rewriteStructuredKey(value, pairs = []) {
  if (typeof value !== 'string' || value === '') return value;
  let next = value;
  for (const [from, to] of pairs) {
    if (typeof from !== 'string' || from === '' || from === to) continue;
    next = next.split(from).join(to);
  }
  return rewriteFeishuTokens(next);
}

function rewriteIdArrayJson(raw, platform = 'feishu') {
  if (typeof raw !== 'string' || raw === '') return raw;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!Array.isArray(parsed)) return raw;
  return JSON.stringify(parsed.map((item) => (
    typeof item === 'string' && item !== '' ? canonicalMessageId(item, platform) : item
  )));
}

function rewriteIdFields(value, platform = 'feishu') {
  if (Array.isArray(value)) return value.map((item) => rewriteIdFields(item, platform));
  if (!value || typeof value !== 'object') return value;
  const next = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && item !== '') {
      if (key === 'chatId') next[key] = canonicalChatId(item, platform);
      else if (key === 'messageId' || key === 'replyToMessageId' || key === 'triggerMessageId') {
        next[key] = canonicalMessageId(item, platform);
      } else next[key] = item;
    } else {
      next[key] = rewriteIdFields(item, platform);
    }
  }
  return next;
}

function rewriteIdPayloadJson(raw, platform = 'feishu') {
  if (typeof raw !== 'string' || raw === '') return raw;
  try {
    return JSON.stringify(rewriteIdFields(JSON.parse(raw), platform));
  } catch {
    return raw;
  }
}

function migrateFeishuIds(db) {
  const hasTable = (name) => Boolean(db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name=?").get(name));

  const messageIdMap = new Map();
  if (hasTable('messages')) {
    const columns = db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    const optionalColumns = ['thread_id', 'root_id', 'parent_id'].filter((column) => columns.includes(column));
    const rows = db.prepare(`
      SELECT rowid AS row_key, platform, message_id, chat_id${optionalColumns.map((column) => `, ${column}`).join('')} FROM messages
    `).all();
    const update = db.prepare(`
      UPDATE messages SET message_id = ?, chat_id = ?${optionalColumns.map((column) => `, ${column} = ?`).join('')} WHERE rowid = ?
    `);
    for (const row of rows) {
      const platform = typeof row.platform === 'string' && row.platform !== '' ? row.platform : 'feishu';
      const messageId = canonicalMessageId(row.message_id, platform);
      const chatId = canonicalChatId(row.chat_id, platform);
      const nullable = (value) => (typeof value === 'string' && value !== '' ? canonicalMessageId(value, platform) : value);
      messageIdMap.set(row.message_id, messageId);
      update.run(
        messageId,
        chatId,
        ...optionalColumns.map((column) => nullable(row[column])),
        row.row_key,
      );
    }
  }
  if (hasTable('messages_fts')) {
    const rows = db.prepare('SELECT rowid AS row_key, message_id FROM messages_fts').all();
    const update = db.prepare('UPDATE messages_fts SET message_id = ? WHERE rowid = ?');
    for (const row of rows) {
      if (typeof row.message_id !== 'string' || row.message_id === '') continue;
      const next = messageIdMap.get(row.message_id) ?? canonicalMessageId(row.message_id, 'feishu');
      if (next !== row.message_id) update.run(next, row.row_key);
    }
  }

  if (hasTable('seen_events')) {
    const rows = db.prepare('SELECT rowid AS row_key, event_id, message_id FROM seen_events').all();
    const update = db.prepare('UPDATE seen_events SET event_id = ?, message_id = ? WHERE rowid = ?');
    for (const row of rows) {
      update.run(
        rewriteFeishuTokens(row.event_id),
        typeof row.message_id === 'string' && row.message_id !== '' ? canonicalMessageId(row.message_id) : row.message_id,
        row.row_key,
      );
    }
  }

  if (hasTable('pending_groups')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id, added_by_event_id FROM pending_groups').all();
    const update = db.prepare('UPDATE pending_groups SET chat_id = ?, added_by_event_id = ? WHERE rowid = ?');
    for (const row of rows) {
      update.run(canonicalChatId(row.chat_id), rewriteFeishuTokens(row.added_by_event_id), row.row_key);
    }
  }

  if (hasTable('outbox')) {
    const rows = db.prepare(`
      SELECT rowid AS row_key, chat_id, reply_to_message_id, provider_message_id, dedupe_key, text FROM outbox
    `).all();
    const update = db.prepare(`
      UPDATE outbox SET chat_id = ?, reply_to_message_id = ?, provider_message_id = ?, dedupe_key = ?, text = ?
      WHERE rowid = ?
    `);
    for (const row of rows) {
      const chatId = canonicalChatId(row.chat_id);
      const replyTo = typeof row.reply_to_message_id === 'string' && row.reply_to_message_id !== ''
        ? canonicalMessageId(row.reply_to_message_id)
        : row.reply_to_message_id;
      const provider = typeof row.provider_message_id === 'string' && row.provider_message_id !== ''
        ? canonicalMessageId(row.provider_message_id)
        : row.provider_message_id;
      const pairs = [[row.chat_id, chatId], [row.reply_to_message_id, replyTo]];
      const dedupeKey = rewriteStructuredKey(row.dedupe_key, pairs);
      const text = typeof row.text === 'string' && row.text.startsWith('[final-carrier:card:')
        ? rewriteStructuredKey(row.text, pairs)
        : row.text;
      update.run(chatId, replyTo, provider, dedupeKey, text, row.row_key);
    }
  }

  if (hasTable('agent_outbox')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id, provider_message_id FROM agent_outbox').all();
    const update = db.prepare('UPDATE agent_outbox SET chat_id = ?, provider_message_id = ? WHERE rowid = ?');
    for (const row of rows) {
      const provider = typeof row.provider_message_id === 'string' && row.provider_message_id !== ''
        ? canonicalMessageId(row.provider_message_id)
        : row.provider_message_id;
      update.run(canonicalChatId(row.chat_id), provider, row.row_key);
    }
  }

  for (const table of ['agent_sessions', 'chat_workspaces', 'chat_model_state']) {
    if (!hasTable(table)) continue;
    const keyColumn = table === 'agent_sessions' ? 'session_key' : 'chat_key';
    const rows = db.prepare(`SELECT rowid AS row_key, ${keyColumn} AS key_value FROM ${table}`).all();
    const update = db.prepare(`UPDATE ${table} SET ${keyColumn} = ? WHERE rowid = ?`);
    for (const row of rows) update.run(rewriteStructuredKey(row.key_value), row.row_key);
  }

  if (hasTable('chat_auth')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id FROM chat_auth').all();
    const update = db.prepare('UPDATE chat_auth SET chat_id = ? WHERE rowid = ?');
    for (const row of rows) update.run(canonicalChatId(row.chat_id), row.row_key);
  }

  if (hasTable('chat_watermarks')) {
    const rows = db.prepare(`
      SELECT rowid AS row_key, chat_id, last_message_id, scan_last_message_id FROM chat_watermarks
    `).all();
    const update = db.prepare(`
      UPDATE chat_watermarks SET chat_id = ?, last_message_id = ?, scan_last_message_id = ? WHERE rowid = ?
    `);
    for (const row of rows) {
      const nullable = (value) => (typeof value === 'string' && value !== '' ? canonicalMessageId(value) : value);
      update.run(canonicalChatId(row.chat_id), nullable(row.last_message_id), nullable(row.scan_last_message_id), row.row_key);
    }
  }

  for (const table of ['chat_summaries', 'summary_generations']) {
    if (!hasTable(table)) continue;
    const rows = table === 'chat_summaries'
      ? db.prepare('SELECT rowid AS row_key, chat_id, thread_key, covered_until_message_id FROM chat_summaries').all()
      : db.prepare('SELECT rowid AS row_key, chat_id, thread_key FROM summary_generations').all();
    for (const row of rows) {
      if (table === 'chat_summaries') {
        db.prepare(`
          UPDATE chat_summaries SET chat_id = ?, thread_key = ?, covered_until_message_id = ? WHERE rowid = ?
        `).run(
          canonicalChatId(row.chat_id),
          canonicalThreadKey(row.thread_key),
          typeof row.covered_until_message_id === 'string' && row.covered_until_message_id !== ''
            ? canonicalMessageId(row.covered_until_message_id)
            : row.covered_until_message_id,
          row.row_key,
        );
      } else {
        db.prepare('UPDATE summary_generations SET chat_id = ?, thread_key = ? WHERE rowid = ?')
          .run(canonicalChatId(row.chat_id), canonicalThreadKey(row.thread_key), row.row_key);
      }
    }
  }

  if (hasTable('enable_intents')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id, trigger_message_id FROM enable_intents').all();
    const update = db.prepare('UPDATE enable_intents SET chat_id = ?, trigger_message_id = ? WHERE rowid = ?');
    for (const row of rows) {
      update.run(
        canonicalChatId(row.chat_id),
        typeof row.trigger_message_id === 'string' && row.trigger_message_id !== ''
          ? canonicalMessageId(row.trigger_message_id)
          : row.trigger_message_id,
        row.row_key,
      );
    }
  }

  if (hasTable('gate_decisions')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id, message_ids FROM gate_decisions').all();
    const update = db.prepare('UPDATE gate_decisions SET chat_id = ?, message_ids = ? WHERE rowid = ?');
    for (const row of rows) {
      update.run(canonicalChatId(row.chat_id), rewriteIdArrayJson(row.message_ids), row.row_key);
    }
  }

  if (hasTable('reply_guard_events')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id, message_ids FROM reply_guard_events').all();
    const update = db.prepare('UPDATE reply_guard_events SET chat_id = ?, message_ids = ? WHERE rowid = ?');
    for (const row of rows) {
      update.run(canonicalChatId(row.chat_id), rewriteIdArrayJson(row.message_ids), row.row_key);
    }
  }

  if (hasTable('reply_runs')) {
    const rows = db.prepare(`
      SELECT rowid AS row_key, chat_id, thread_key, trigger_message_id, trigger_message_ids_json, reply_to_message_id FROM reply_runs
    `).all();
    const update = db.prepare(`
      UPDATE reply_runs SET chat_id = ?, thread_key = ?, trigger_message_id = ?, trigger_message_ids_json = ?,
        reply_to_message_id = ? WHERE rowid = ?
    `);
    for (const row of rows) {
      update.run(
        canonicalChatId(row.chat_id),
        canonicalThreadKey(row.thread_key),
        canonicalMessageId(row.trigger_message_id),
        rewriteIdArrayJson(row.trigger_message_ids_json),
        typeof row.reply_to_message_id === 'string' && row.reply_to_message_id !== ''
          ? canonicalMessageId(row.reply_to_message_id)
          : row.reply_to_message_id,
        row.row_key,
      );
    }
  }

  if (hasTable('reply_cards')) {
    const rows = db.prepare(`
      SELECT rowid AS row_key, chat_id, thread_key, trigger_message_id, reply_to_message_id, card_message_id, dedupe_key FROM reply_cards
    `).all();
    const update = db.prepare(`
      UPDATE reply_cards SET chat_id = ?, thread_key = ?, trigger_message_id = ?, reply_to_message_id = ?,
        card_message_id = ?, dedupe_key = ? WHERE rowid = ?
    `);
    for (const row of rows) {
      const chatId = canonicalChatId(row.chat_id);
      const triggerId = canonicalMessageId(row.trigger_message_id);
      const replyTo = typeof row.reply_to_message_id === 'string' && row.reply_to_message_id !== ''
        ? canonicalMessageId(row.reply_to_message_id)
        : row.reply_to_message_id;
      const cardMessageId = typeof row.card_message_id === 'string' && row.card_message_id !== ''
        ? canonicalMessageId(row.card_message_id)
        : row.card_message_id;
      update.run(
        chatId,
        canonicalThreadKey(row.thread_key),
        triggerId,
        replyTo,
        cardMessageId,
        rewriteStructuredKey(row.dedupe_key, [[row.chat_id, chatId], [row.trigger_message_id, triggerId]]),
        row.row_key,
      );
    }
  }

  for (const table of ['pending_approvals', 'question_requests', 'attachment_reviews']) {
    if (!hasTable(table)) continue;
    const rows = db.prepare(`SELECT rowid AS row_key, chat_id, message_id, payload_json FROM ${table}`).all();
    const update = db.prepare(`UPDATE ${table} SET chat_id = ?, message_id = ?, payload_json = ? WHERE rowid = ?`);
    for (const row of rows) {
      update.run(
        canonicalChatId(row.chat_id),
        typeof row.message_id === 'string' && row.message_id !== '' ? canonicalMessageId(row.message_id) : row.message_id,
        rewriteIdPayloadJson(row.payload_json),
        row.row_key,
      );
    }
  }

  if (hasTable('pending_config_change')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id, operation_json FROM pending_config_change').all();
    const update = db.prepare('UPDATE pending_config_change SET chat_id = ?, operation_json = ? WHERE rowid = ?');
    for (const row of rows) {
      update.run(canonicalChatId(row.chat_id), rewriteIdPayloadJson(row.operation_json), row.row_key);
    }
  }

  if (hasTable('reply_sends')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id FROM reply_sends').all();
    const update = db.prepare('UPDATE reply_sends SET chat_id = ? WHERE rowid = ?');
    for (const row of rows) update.run(canonicalChatId(row.chat_id), row.row_key);
  }

  if (hasTable('message_reactions')) {
    const rows = db.prepare('SELECT rowid AS row_key, message_id FROM message_reactions').all();
    const update = db.prepare('UPDATE message_reactions SET message_id = ? WHERE rowid = ?');
    for (const row of rows) update.run(canonicalMessageId(row.message_id), row.row_key);
  }

  if (hasTable('protected_messages')) {
    const rows = db.prepare('SELECT rowid AS row_key, message_id FROM protected_messages').all();
    const update = db.prepare('UPDATE protected_messages SET message_id = ? WHERE rowid = ?');
    for (const row of rows) update.run(canonicalMessageId(row.message_id), row.row_key);
  }

  if (hasTable('memories')) {
    const rows = db.prepare('SELECT rowid AS row_key, chat_id, platform, source_message_ids FROM memories').all();
    const update = db.prepare('UPDATE memories SET chat_id = ?, source_message_ids = ? WHERE rowid = ?');
    for (const row of rows) {
      const platform = typeof row.platform === 'string' && row.platform !== '' ? row.platform : 'feishu';
      const chatId = row.chat_id === 'global' ? 'global' : canonicalChatId(row.chat_id, platform);
      update.run(chatId, rewriteIdArrayJson(row.source_message_ids, platform), row.row_key);
    }
  }
}

function migrate(db, dbPath) {
  const row = db.prepare('PRAGMA user_version').get();
  const version = Number(row?.user_version ?? 0);
  if (version > SCHEMA_VERSION) {
    throw new Error(`数据库版本 ${version} 高于支持的版本 ${SCHEMA_VERSION}：${dbPath}`);
  }
  if (version === SCHEMA_VERSION) return;
  backupBeforeMigration(db, dbPath, version);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA_SQL);
    if (version < 3) {
      const columns = db.prepare('PRAGMA table_info(pending_groups)').all().map((row) => row.name);
      if (!columns.includes('added_by')) {
        db.exec('ALTER TABLE pending_groups ADD COLUMN added_by TEXT');
      }
    }
    const pendingGroupColumns = db.prepare('PRAGMA table_info(pending_groups)').all().map((row) => row.name);
    const pendingGroupAdditions = [
      ['member_version', 'INTEGER NOT NULL DEFAULT 0'],
      ['added_by_event_id', 'TEXT'],
      ['recorded_at', 'INTEGER'],
      ['auto_enable_consumed', 'INTEGER NOT NULL DEFAULT 0'],
      ['auto_enable_consumed_at', 'INTEGER'],
      ['auto_enable_consumed_intent_id', 'TEXT'],
    ];
    for (const [column, definition] of pendingGroupAdditions) {
      if (!pendingGroupColumns.includes(column)) {
        db.exec(`ALTER TABLE pending_groups ADD COLUMN ${column} ${definition}`);
      }
    }
    const outboxColumns = db.prepare('PRAGMA table_info(outbox)').all().map((row) => row.name);
    const outboxAdditions = [
      ['purpose', "TEXT NOT NULL DEFAULT 'text'"],
      ['kind', "TEXT NOT NULL DEFAULT 'text'"],
      ['stage', "TEXT NOT NULL DEFAULT 'intent'"],
      ['order_index', 'INTEGER NOT NULL DEFAULT 0'],
      ['boot_id', 'TEXT'],
      ['next_attempt_at', 'INTEGER'],
      ['expires_at', 'INTEGER'],
      ['is_final', 'INTEGER NOT NULL DEFAULT 0'],
      ['payload_json', 'TEXT'],
    ];
    for (const [column, definition] of outboxAdditions) {
      if (!outboxColumns.includes(column)) {
        db.exec(`ALTER TABLE outbox ADD COLUMN ${column} ${definition}`);
      }
    }
    if (version < 10) {
      db.exec("UPDATE memories SET scope = 'shared' WHERE scope = 'global' OR share_status = 'shared'");
      db.exec("UPDATE memories SET scope = 'colleague' WHERE scope = 'chat'");
    }
    if (version < 12) {
      const provenanceColumns = db.prepare('PRAGMA table_info(session_provenance)').all().map((row) => row.name);
      if (!provenanceColumns.includes('suspicious_reasons')) {
        db.exec("ALTER TABLE session_provenance ADD COLUMN suspicious_reasons TEXT NOT NULL DEFAULT '[]'");
      }
    }
    const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    if (!messageColumns.includes('platform')) {
      db.exec("ALTER TABLE messages ADD COLUMN platform TEXT NOT NULL DEFAULT 'feishu'");
    }
    const memoryColumns = db.prepare('PRAGMA table_info(memories)').all().map((row) => row.name);
    if (!memoryColumns.includes('platform')) {
      db.exec("ALTER TABLE memories ADD COLUMN platform TEXT NOT NULL DEFAULT 'feishu'");
    }
    if (!messageColumns.includes('purged_at')) {
      db.exec('ALTER TABLE messages ADD COLUMN purged_at INTEGER');
    }
    if (!messageColumns.includes('update_time')) {
      db.exec('ALTER TABLE messages ADD COLUMN update_time INTEGER');
    }
    if (!messageColumns.includes('mentioned_account')) {
      db.exec('ALTER TABLE messages ADD COLUMN mentioned_account INTEGER NOT NULL DEFAULT 0');
    }
    if (!messageColumns.includes('source_version')) {
      db.exec('ALTER TABLE messages ADD COLUMN source_version TEXT');
    }
    if (!messageColumns.includes('source_readable')) {
      db.exec('ALTER TABLE messages ADD COLUMN source_readable INTEGER NOT NULL DEFAULT 1');
    }
    if (!messageColumns.includes('reply_state')) {
      db.exec("ALTER TABLE messages ADD COLUMN reply_state TEXT NOT NULL DEFAULT 'new'");
    }
    if (!messageColumns.includes('inbound_phase')) {
      db.exec("ALTER TABLE messages ADD COLUMN inbound_phase TEXT NOT NULL DEFAULT 'received'");
    }
    if (!messageColumns.includes('reply_run_id')) {
      db.exec('ALTER TABLE messages ADD COLUMN reply_run_id TEXT');
    }
    const now = Date.now();
    db.prepare(`
      INSERT OR IGNORE INTO summary_generations(chat_id, thread_key, generation, updated_at)
      SELECT chat_id, thread_key, 0, ? FROM chat_summaries
    `).run(now);
    const upgradedMessageColumns = db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    const repairRequiredColumns = [
      'chat_id',
      'thread_id',
      'root_id',
      'msg_type',
      'content_text',
      'raw_content',
      'mentions_json',
      'update_time',
      'deleted',
      'source',
      'purged_at',
      'source_version',
      'source_readable',
    ];
    if (repairRequiredColumns.every((column) => upgradedMessageColumns.includes(column))) {
      repairProtectedStateOnUpgrade(db, now);
    }
    ensureReplyMappingSchema(db);
    verifyReplyMappingV16(db);
    ensureReactionSchema(db);
    ensureCatchupSchema(db);
    ensureCredentialRetirementsSchema(db);
    ensureAttachmentUploadSchema(db);
    ensureChatAuthSchema(db);
    ensureConfigChangesSchema(db);
    ensureEnableIntentsSchema(db);
    if (version < 35) migrateFeishuIds(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original migration error is more useful than a rollback failure.
    }
    throw new Error(`数据库迁移失败（${dbPath}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function openColleagueStore({ dbPath, now = Date.now }) {
  if (typeof dbPath !== 'string' || dbPath === '') throw new TypeError('dbPath 不能为空');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    // 测试入口（test/test-env.mjs）显式关闭同步落盘以缩短用例耗时；生产不设置该变量，保持 SQLite 默认的 FULL。
    if (process.env.DSH_TEST_SQLITE_SYNCHRONOUS === 'OFF') db.exec('PRAGMA synchronous = OFF;');
    migrate(db, dbPath);
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Keep the opening or migration error as the reported failure.
    }
    throw error;
  }
  return new ColleagueStore({ db, dbPath, now });
}

export class ColleagueStore {
  #closed = false;
  #appliedFetchSeq = new Map();

  constructor({ db, dbPath, now = Date.now }) {
    this.db = db;
    this.dbPath = dbPath;
    this.now = now;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.db.close();
  }

  #assertOpen() {
    if (this.#closed) throw new Error('数据库已关闭');
  }

  #transaction(operation) {
    this.#assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the operation error.
      }
      throw error;
    }
  }

  recordInboundMessage(message) {
    const rawMessageId = requireNonEmptyString(message?.messageId, 'message.messageId');
    const platform = optionalString(message?.platform) ?? platformOfId(rawMessageId) ?? 'feishu';
    const messageId = canonicalMessageId(rawMessageId, platform);
    const chatId = canonicalChatId(requireNonEmptyString(message?.chatId, 'message.chatId'), platform);
    const canonicalOptional = (value) => {
      const text = optionalString(value);
      return text ? canonicalMessageId(text, platform) : text;
    };
    const threadId = canonicalOptional(message.threadId);
    const rootId = canonicalOptional(message.rootId);
    const parentId = canonicalOptional(message.parentId);
    const senderId = requireNonEmptyString(message?.senderId, 'message.senderId');
    const msgType = requireNonEmptyString(message?.msgType, 'message.msgType');
    const chatType = requireNonEmptyString(message?.chatType, 'message.chatType');
    const senderType = requireNonEmptyString(message?.senderType, 'message.senderType');
    const createdAt = Number(message?.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= 0) throw new TypeError('message.createdAt 应为毫秒时间戳');
    const eventId = rewriteFeishuTokens(optionalString(message.eventId));
    const receivedAt = this.now();
    const source = typeof message.source === 'string' && message.source !== '' ? message.source : 'event';
    const incomingConfirmed = source === 'event' && CONFIRMED_SENDER_TYPES.has(senderType);

    return this.#transaction(() => {
      if (isTombstonedDb(this.db, messageId)) {
        if (eventId) {
          this.db.prepare('INSERT OR IGNORE INTO seen_events(event_id, kind, message_id, received_at) VALUES (?, ?, ?, ?)')
            .run(eventId, 'message', messageId, receivedAt);
        }
        return { inserted: false, reason: 'recalled' };
      }
      if (eventId) {
        const seen = this.db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?').get(eventId);
        if (seen) return { inserted: false, reason: 'duplicate_event' };
      }
      const existing = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId);
      if (existing) {
        if (eventId) {
          this.db.prepare('INSERT OR IGNORE INTO seen_events(event_id, kind, message_id, received_at) VALUES (?, ?, ?, ?)')
            .run(eventId, 'message', messageId, receivedAt);
        }
        if (existing.deleted === 0 && incomingConfirmed) {
          const existingType = existing.sender_type;
          if (existingType === 'unknown') {
            this.db.prepare(`
              UPDATE messages
              SET sender_id = ?, sender_type = ?, sender_name = COALESCE(?, sender_name)
              WHERE message_id = ?
            `).run(senderId, senderType, optionalString(message.senderName), messageId);
            invalidateSummariesForMessageRowDb(this.db, existing, receivedAt);
            return { inserted: false, reason: 'duplicate_message', identityCompleted: true };
          }
          if (CONFIRMED_SENDER_TYPES.has(existingType)
            && (existingType !== senderType || existing.sender_id !== senderId)) {
            this.db.prepare("UPDATE messages SET sender_type = 'conflict' WHERE message_id = ?").run(messageId);
            markMemoriesStaleBySourceDb(this.db, messageId, receivedAt);
            invalidateSummariesForMessageRowDb(this.db, existing, receivedAt);
            return { inserted: false, reason: 'duplicate_message', identityConflict: true };
          }
          if (existingType === 'conflict') {
            return { inserted: false, reason: 'duplicate_message', identityConflict: true };
          }
        }
        return { inserted: false, reason: 'duplicate_message' };
      }
      if (eventId) {
        this.db.prepare('INSERT INTO seen_events(event_id, kind, message_id, received_at) VALUES (?, ?, ?, ?)')
          .run(eventId, 'message', messageId, receivedAt);
      }
      const contentText = typeof message.contentText === 'string' && message.contentText !== ''
        ? message.contentText
        : null;
      const updateTime = Number.isFinite(Number(message?.updateTime)) && Number(message?.updateTime) > 0
        ? Math.trunc(Number(message.updateTime))
        : Math.trunc(createdAt);
      const sourceVersion = optionalString(message.sourceVersion)
        ?? (message.sourceReadable === false ? V_EMPTY : null);
      const sourceReadable = message.sourceReadable === false ? 0 : 1;
      this.db.prepare(`
        INSERT INTO messages(
          message_id, platform, chat_id, chat_type, thread_id, root_id, parent_id,
          sender_id, sender_type, sender_name, msg_type, content_text, raw_content, update_time,
          mentions_json, mentioned_account, created_at, received_at, deleted, source,
          source_version, source_readable
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `).run(
        messageId,
        platform,
        chatId,
        chatType,
        threadId,
        rootId,
        parentId,
        senderId,
        senderType,
        optionalString(message.senderName),
        msgType,
        contentText,
        optionalString(message.rawContent),
        updateTime,
        Array.isArray(message.mentions) ? JSON.stringify(message.mentions) : null,
        message.mentionedAccount === true ? 1 : 0,
        Math.trunc(createdAt),
        receivedAt,
        source,
        sourceVersion,
        sourceReadable,
      );
      if (contentText && contentText.trim() !== '') {
        this.db.prepare('INSERT INTO messages_fts(message_id, content) VALUES (?, ?)')
          .run(messageId, contentText);
      }
      return { inserted: true };
    });
  }

  recordSimpleEvent({ eventId, kind, messageId = null }) {
    const id = rewriteFeishuTokens(requireNonEmptyString(eventId, 'eventId'));
    const eventKind = requireNonEmptyString(kind, 'kind');
    return this.#transaction(() => {
      const seen = this.db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?').get(id);
      if (seen) return false;
      this.db.prepare('INSERT INTO seen_events(event_id, kind, message_id, received_at) VALUES (?, ?, ?, ?)')
        .run(
          id,
          eventKind,
          optionalString(messageId) ? canonicalMessageId(optionalString(messageId)) : null,
          this.now(),
        );
      return true;
    });
  }

  recordRecallTombstone(messageId) {
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    return this.#transaction(() => {
      const now = this.now();
      const inserted = insertTombstoneDb(this.db, id, now);
      upsertProtectionDb(this.db, id, { deleted: true, purgedAt: now, recalled: true }, now);
      const row = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
      if (row) {
        const needsUpdate = row.deleted !== 1
          || row.content_text !== null
          || row.raw_content !== null
          || row.purged_at === null
          || row.source_readable !== 0
          || row.source_version !== V_EMPTY;
        if (needsUpdate) {
          this.db.prepare(`
            UPDATE messages
            SET deleted = 1, content_text = NULL, raw_content = NULL, purged_at = COALESCE(purged_at, ?),
                source_version = ?, source_readable = 0
            WHERE message_id = ?
          `).run(now, V_EMPTY, id);
          deleteMessageFtsDb(this.db, id);
          markMemoriesStaleBySourceDb(this.db, id, now);
          invalidateSummariesForMessageRowDb(this.db, row, now);
        }
      }
      return inserted;
    });
  }

  isMessageTombstoned(messageId) {
    this.#assertOpen();
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    return isTombstonedDb(this.db, id);
  }

  recordMessageRecall({ eventId = null, messageId, source = null } = {}) {
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    const normalizedEventId = rewriteFeishuTokens(optionalString(eventId));
    const recallSource = optionalString(source);
    return this.#transaction(() => {
      const now = this.now();
      const result = recallMessageDb(this.db, id, { eventId: normalizedEventId, now });
      return {
        recalled: true,
        source: recallSource,
        ...result,
      };
    });
  }

  recordGateDecision(decision) {
    this.#assertOpen();
    const chatId = canonicalChatId(requireNonEmptyString(decision?.chatId, 'gateDecision.chatId'));
    const messageIds = Array.isArray(decision?.messageIds)
      ? decision.messageIds.filter((id) => typeof id === 'string' && id !== '').map((id) => canonicalMessageId(id))
      : [];
    const confidence = Number(decision?.confidence);
    this.db.prepare(`
      INSERT INTO gate_decisions(
        chat_id, message_ids, reply, confidence, reason,
        close_bot_thread, bot_thread_closed, degraded, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      chatId,
      JSON.stringify(messageIds),
      decision?.reply === true ? 1 : 0,
      Number.isFinite(confidence) ? confidence : 0,
      typeof decision?.reason === 'string' ? decision.reason : '',
      decision?.closeBotThread === true ? 1 : 0,
      decision?.botThreadClosed === true ? 1 : 0,
      decision?.degraded === true ? 1 : 0,
      this.now(),
    );
  }

  listRecentGateDecisions(chatId = null, limit = 10) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 100);
    const rows = chatId === null
      ? this.db.prepare('SELECT * FROM gate_decisions ORDER BY id DESC LIMIT ?').all(bounded)
      : this.db.prepare('SELECT * FROM gate_decisions WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
        .all(canonicalChatId(requireNonEmptyString(chatId, 'chatId')), bounded);
    return rows.map((row) => ({
      id: row.id,
      chatId: row.chat_id,
      messageIds: parseJsonArray(row.message_ids),
      reply: row.reply === 1,
      confidence: row.confidence,
      reason: row.reason,
      closeBotThread: row.close_bot_thread === 1,
      botThreadClosed: row.bot_thread_closed === 1,
      degraded: row.degraded === 1,
      createdAt: row.created_at,
    }));
  }

  markMessageDeleted(messageId) {
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
      if (!existing) return false;
      const now = this.now();
      insertTombstoneDb(this.db, id, now);
      const needsUpdate = existing.deleted !== 1
        || existing.content_text !== null
        || existing.raw_content !== null
        || existing.purged_at === null
        || existing.source_readable !== 0
        || existing.source_version !== V_EMPTY;
      if (needsUpdate) {
        this.db.prepare(`
          UPDATE messages
          SET deleted = 1, content_text = NULL, raw_content = NULL, purged_at = COALESCE(purged_at, ?),
              source_version = ?, source_readable = 0
          WHERE message_id = ?
        `).run(now, V_EMPTY, id);
        deleteMessageFtsDb(this.db, id);
        markMemoriesStaleBySourceDb(this.db, id, now);
        invalidateSummariesForMessageRowDb(this.db, existing, now);
      } else {
        deleteMessageFtsDb(this.db, id);
      }
      upsertProtectionDb(this.db, id, { deleted: true, purgedAt: now, recalled: true }, now);
      return true;
    });
  }

  getMessage(messageId) {
    this.#assertOpen();
    const id = canonicalMessageId(messageId);
    return mapMessage(this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id));
  }

  updateMessageReplyState(messageId, { replyState = null, phase = null, runId = undefined, now = this.now() } = {}) {
    this.#assertOpen();
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    const sets = [];
    const values = [];
    if (typeof replyState === 'string' && replyState !== '') {
      sets.push('reply_state = ?');
      values.push(replyState);
    }
    if (typeof phase === 'string' && phase !== '') {
      sets.push('inbound_phase = ?');
      values.push(phase);
    }
    if (runId !== undefined) {
      sets.push('reply_run_id = ?');
      values.push(optionalString(runId));
    }
    if (sets.length === 0) return false;
    values.push(id);
    return this.db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE message_id = ?`).run(...values).changes > 0;
  }

  listAcceptedMessages({ since = 0, limit = 50 } = {}) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 50), 1), 200);
    return this.db.prepare(`
      SELECT * FROM messages
      WHERE reply_state = 'accepted' AND sender_type = 'user' AND deleted = 0 AND purged_at IS NULL AND created_at >= ?
      ORDER BY created_at ASC, received_at ASC
      LIMIT ?
    `).all(Math.trunc(Number(since) || 0), bounded).map(mapMessage);
  }

  listDeferredMessages({ since = 0, limit = 100 } = {}) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 100), 1), 200);
    // 冻结期间入站按方案保存为 received + inbound_phase 冻结原因（frozen_config/frozen_membership），解冻后由服务重放。
    return this.db.prepare(`
      SELECT * FROM messages
      WHERE reply_state = 'received' AND inbound_phase IN ('frozen_config', 'frozen_membership')
        AND sender_type = 'user' AND deleted = 0 AND purged_at IS NULL AND created_at >= ?
      ORDER BY created_at ASC, received_at ASC
      LIMIT ?
    `).all(Math.trunc(Number(since) || 0), bounded).map(mapMessage);
  }

  listRecentMessages(limit = 5) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 5), 1), 50);
    return this.db.prepare(`
      SELECT * FROM messages
      WHERE deleted = 0
      ORDER BY created_at DESC, received_at DESC
      LIMIT ?
    `).all(bounded).map(mapMessage);
  }

  listRecentChatMessages(chatId, limit = 20) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
    const rows = this.db.prepare(`
      SELECT * FROM messages
      WHERE chat_id = ? AND deleted = 0
      ORDER BY created_at DESC, received_at DESC
      LIMIT ?
    `).all(id, bounded);
    return rows.map(mapMessage).reverse();
  }

  searchMessages(query, limit = 10) {
    this.#assertOpen();
    if (typeof query !== 'string') return [];
    const text = query.trim();
    if (text === '') return [];
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 50);
    const characters = [...text];
    if (characters.length >= 3) {
      return this.db.prepare(`
        SELECT m.* FROM messages_fts f
        JOIN messages m ON m.message_id = f.message_id
        WHERE f.content MATCH ? AND m.deleted = 0
        ORDER BY m.created_at DESC
        LIMIT ?
      `).all(exactFtsPhrase(text), bounded).map(mapMessage);
    }
    const pattern = `%${escapeLike(text)}%`;
    return this.db.prepare(`
      SELECT * FROM messages
      WHERE deleted = 0 AND content_text LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC
      LIMIT ?
    `).all(pattern, bounded).map(mapMessage);
  }

  searchMessagesInChat(chatId, query, limit = 5) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    if (Array.isArray(query)) {
      const terms = normalizeSearchTerms(query);
      if (terms.length === 0) return [];
      const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 5), 1), 20);
      const perTermLimit = Math.min(Math.max(bounded * 6, 30), 100);
      const scores = new Map();
      for (const term of terms) {
        const characters = Array.from(term);
        let rows;
        if (characters.length >= 3) {
          rows = this.db.prepare(`
            SELECT m.* FROM messages_fts f
            JOIN messages m ON m.message_id = f.message_id
            WHERE f.content MATCH ? AND m.chat_id = ? AND m.deleted = 0
            ORDER BY bm25(messages_fts), m.created_at DESC
            LIMIT ?
          `).all(exactFtsPhrase(term), id, perTermLimit);
        } else {
          rows = this.db.prepare(`
            SELECT * FROM messages
            WHERE chat_id = ? AND deleted = 0 AND content_text LIKE ? ESCAPE '\\'
            ORDER BY created_at DESC
            LIMIT ?
          `).all(id, `%${escapeLike(term)}%`, perTermLimit);
        }
        const weight = Math.min(characters.length, 8);
        for (const row of rows) {
          const message = mapMessage(row);
          const current = scores.get(message.messageId);
          if (current) current.score += weight;
          else scores.set(message.messageId, { message, score: weight });
        }
      }
      return [...scores.values()]
        .sort((left, right) => (
          right.score - left.score
          || (right.message.createdAt ?? 0) - (left.message.createdAt ?? 0)
          || left.message.messageId.localeCompare(right.message.messageId)
        ))
        .slice(0, bounded)
        .map((entry) => entry.message);
    }
    if (typeof query !== 'string') return [];
    const text = query.trim();
    if (text === '') return [];
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 5), 1), 20);
    const characters = [...text];
    if (characters.length >= 3) {
      return this.db.prepare(`
        SELECT m.* FROM messages_fts f
        JOIN messages m ON m.message_id = f.message_id
        WHERE f.content MATCH ? AND m.chat_id = ? AND m.deleted = 0
        ORDER BY m.created_at DESC
        LIMIT ?
      `).all(exactFtsPhrase(text), id, bounded).map(mapMessage);
    }
    const pattern = `%${escapeLike(text)}%`;
    return this.db.prepare(`
      SELECT * FROM messages
      WHERE chat_id = ? AND deleted = 0 AND content_text LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC
      LIMIT ?
    `).all(id, pattern, bounded).map(mapMessage);
  }

  listThreadMessages(chatId, { threadId = null, rootId = null, limit = 10 } = {}) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 50);
    const keys = [threadId, rootId]
      .filter((value) => typeof value === 'string' && value !== '')
      .map((value) => canonicalMessageId(value));
    if (keys.length === 0) return [];
    const conditions = keys.map(() => '(thread_id = ? OR root_id = ?)').join(' OR ');
    const params = keys.flatMap((key) => [key, key]);
    const rows = this.db.prepare(`
      SELECT * FROM messages
      WHERE chat_id = ? AND deleted = 0 AND (${conditions})
      ORDER BY created_at DESC, received_at DESC
      LIMIT ?
    `).all(id, ...params, bounded);
    return rows.map(mapMessage).reverse();
  }

  hasSimpleEvent(eventId) {
    this.#assertOpen();
    const id = rewriteFeishuTokens(requireNonEmptyString(eventId, 'eventId'));
    return Boolean(this.db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?').get(id));
  }

  recordPendingGroup(chatId, { addedBy = null, memberVersion = null, eventId = null, now = this.now() } = {}) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const at = Math.trunc(Number(now));
    const version = memberVersion === null || memberVersion === undefined ? null : Math.trunc(Number(memberVersion));
    const added = optionalString(addedBy);
    const event = rewriteFeishuTokens(optionalString(eventId));
    const existing = this.db.prepare('SELECT * FROM pending_groups WHERE chat_id = ?').get(id);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO pending_groups(chat_id, added_by, member_version, added_by_event_id, recorded_at, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, added, version ?? 0, event, at, at, at);
      return;
    }
    const cycleChanged = version !== null && version !== (Number(existing.member_version) || 0);
    this.db.prepare(`
      UPDATE pending_groups SET
        last_seen_at = ?,
        added_by = ?,
        member_version = ?,
        added_by_event_id = ?,
        recorded_at = ?,
        auto_enable_consumed = ?,
        auto_enable_consumed_at = ?,
        auto_enable_consumed_intent_id = ?
      WHERE chat_id = ?
    `).run(
      at,
      cycleChanged ? added : (added ?? existing.added_by ?? null),
      cycleChanged ? version : (version ?? (Number(existing.member_version) || 0)),
      cycleChanged ? event : (event ?? existing.added_by_event_id ?? null),
      cycleChanged ? at : (existing.recorded_at ?? at),
      cycleChanged ? 0 : (Number(existing.auto_enable_consumed) || 0),
      cycleChanged ? null : (existing.auto_enable_consumed_at ?? null),
      cycleChanged ? null : (existing.auto_enable_consumed_intent_id ?? null),
      id,
    );
  }

  getPendingGroup(chatId) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const row = this.db.prepare('SELECT * FROM pending_groups WHERE chat_id = ?').get(id);
    return row ? mapPendingGroupRow(row) : null;
  }

  markPendingGroupConsumed(chatId, { memberVersion = null, intentId = null, now = this.now() } = {}) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const at = Math.trunc(Number(now));
    if (memberVersion !== null && memberVersion !== undefined) {
      return this.db.prepare(`
        UPDATE pending_groups SET auto_enable_consumed = 1, auto_enable_consumed_at = ?, auto_enable_consumed_intent_id = ?
        WHERE chat_id = ? AND member_version = ? AND auto_enable_consumed = 0
      `).run(at, optionalString(intentId), id, Math.trunc(Number(memberVersion))).changes > 0;
    }
    return this.db.prepare(`
      UPDATE pending_groups SET auto_enable_consumed = 1, auto_enable_consumed_at = ?, auto_enable_consumed_intent_id = ?
      WHERE chat_id = ? AND auto_enable_consumed = 0
    `).run(at, optionalString(intentId), id).changes > 0;
  }

  deletePendingGroup(chatId) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    return this.db.prepare('DELETE FROM pending_groups WHERE chat_id = ?').run(id).changes > 0;
  }

  listPendingGroups(limit = 50) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 50), 1), 200);
    return this.db.prepare(`
      SELECT *
      FROM pending_groups
      ORDER BY last_seen_at DESC
      LIMIT ?
    `).all(bounded).map(mapPendingGroupRow);
  }

  createOutboxIntent({
    dedupeKey, chatId, replyToMessageId = null, text,
    purpose = 'text', kind = 'text', orderIndex = 0, isFinal = false, expiresAt = null, payload = null,
  }) {
    const key = rewriteFeishuTokens(requireNonEmptyString(dedupeKey, 'dedupeKey'));
    const targetChatId = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const body = requireNonEmptyString(text, 'text');
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(key);
      if (existing) return { created: false, entry: mapOutbox(existing) };
      const at = this.now();
      const result = this.db.prepare(`
        INSERT INTO outbox(dedupe_key, chat_id, reply_to_message_id, text, status, created_at, updated_at,
          purpose, kind, stage, order_index, expires_at, is_final, payload_json)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, 'intent', ?, ?, ?, ?)
      `).run(
        key,
        targetChatId,
        optionalString(replyToMessageId) ? canonicalMessageId(replyToMessageId) : null,
        body,
        at,
        at,
        typeof purpose === 'string' && purpose !== '' ? purpose : 'text',
        typeof kind === 'string' && kind !== '' ? kind : 'text',
        Math.max(0, Math.trunc(Number(orderIndex) || 0)),
        expiresAt === null || expiresAt === undefined ? null : Math.trunc(Number(expiresAt)),
        isFinal === true || isFinal === 1 ? 1 : 0,
        payload === null || payload === undefined ? null : JSON.stringify(payload),
      );
      const entry = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(Number(result.lastInsertRowid));
      if (isControlOutboxKey(key)) {
        invalidateSummaryScopesDb(this.db, targetChatId, { allTopics: true, createMain: true, now: at });
      }
      return { created: true, entry: mapOutbox(entry) };
    });
  }

  getOutbox(id) {
    this.#assertOpen();
    return mapOutbox(this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id));
  }

  updateOutboxStatus(id, status, {
    providerMessageId = null, error = null, text = null,
    bootId = null, nextAttemptAt = null, expiresAt = null, payload = null,
  } = {}) {
    this.#assertOpen();
    if (!OUTBOX_STATUSES.has(status)) throw new TypeError(`未知的出站状态：${status}`);
    const at = this.now();
    const attempt = status === 'sending' ? 1 : 0;
    const provider = optionalString(providerMessageId) ? canonicalMessageId(providerMessageId) : null;
    return this.#transaction(() => {
      const before = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
      if (!before) throw new Error(`找不到出站记录 ${id}`);
      this.db.prepare(`
        UPDATE outbox
        SET status = ?, stage = ?, attempt = attempt + ?, provider_message_id = COALESCE(?, provider_message_id),
            text = COALESCE(?, text), last_error = ?, boot_id = COALESCE(?, boot_id),
            next_attempt_at = COALESCE(?, next_attempt_at), expires_at = COALESCE(?, expires_at),
            payload_json = COALESCE(?, payload_json), updated_at = ?
        WHERE id = ?
      `).run(
        status, status, attempt, provider, text, error, bootId,
        nextAttemptAt === null || nextAttemptAt === undefined ? null : Math.trunc(Number(nextAttemptAt)),
        expiresAt === null || expiresAt === undefined ? null : Math.trunc(Number(expiresAt)),
        payload === null || payload === undefined ? null : JSON.stringify(payload),
        at, id,
      );
      const after = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
      const visibilityChanged = before.status !== after.status
        || before.text !== after.text
        || before.provider_message_id !== after.provider_message_id;
      if (visibilityChanged && (isStructuredOutboxKey(after.dedupe_key) || isControlOutboxKey(after.dedupe_key))) {
        invalidateSummaryScopesDb(this.db, after.chat_id, { allTopics: true, createMain: true, now: at });
      }
      return mapOutbox(after);
    });
  }

  listOutbox(limit = 20) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
    return this.db.prepare('SELECT * FROM outbox ORDER BY id DESC LIMIT ?').all(bounded).map(mapOutbox);
  }

  reconcileOutboxOnStartup({ now = Date.now() } = {}) {
    this.#assertOpen();
    const at = Math.trunc(Number(now));
    if (!Number.isFinite(at)) throw new TypeError('now 应为毫秒时间戳');
    const expired = this.db.prepare(`
      UPDATE outbox
      SET status = 'expired', stage = 'expired', last_error = COALESCE(last_error, '超过有效期未发送'), updated_at = ?
      WHERE status IN ('pending', 'sending') AND expires_at IS NOT NULL AND expires_at <= ?
    `).run(at, at).changes;
    const outbox = this.db.prepare(`
      UPDATE outbox
      SET status = 'unknown', stage = 'unknown', last_error = COALESCE(last_error, '进程重启前发送中，结果未知'), updated_at = ?
      WHERE status = 'sending'
    `).run(at).changes;
    const agentOutbox = this.db.prepare(`
      UPDATE agent_outbox
      SET status = 'unknown', last_error = COALESCE(last_error, '进程重启前发送中，结果未知'), updated_at = ?
      WHERE status = 'sending'
    `).run(at).changes;
    return { outbox, expired, agentOutbox };
  }

  listSentOutbox(chatId, limit = 50) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 50), 1), 200);
    return this.db.prepare(`
      ${OUTBOX_CLASSIFIED_CTE}
      SELECT * FROM outbox_classified o
      WHERE o.chat_id = ? AND ${visibleOutboxCondition('o')}
      ORDER BY o.updated_at DESC, o.id DESC
      LIMIT ?
    `).all(id, bounded).map(mapOutbox).reverse();
  }

  getAnswerState(key) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
    const carrierRow = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:final-carrier`);
    const delivery = row ? parseDeliveryState(row.last_error) : { ok: false, deliveryAttempts: 0, reason: null };
    return {
      exists: Boolean(row),
      status: row?.status ?? null,
      attempt: row?.attempt ?? null,
      exposure: row ? parseAnswerExposure(row.text) : null,
      deliveryAttempts: delivery.ok ? delivery.deliveryAttempts : null,
      reason: delivery.ok ? delivery.reason : null,
      deliveryStateValid: delivery.ok,
      updatedAt: row?.updated_at ?? null,
      finalCarrier: parseFinalCarrierRow(carrierRow),
    };
  }

  claimAnswer(key, chatId, leaseMs = ANSWER_CLAIM_LEASE_MS, now = null) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    requireMatchingChatId(parsed, chatId);
    const lease = leaseMs === undefined || leaseMs === null ? ANSWER_CLAIM_LEASE_MS : Number(leaseMs);
    if (!Number.isFinite(lease) || lease <= 0) throw new TypeError('leaseMs 应为正数');
    const at = now === undefined || now === null ? this.now() : Number(now);
    if (!Number.isFinite(at) || at <= 0) throw new TypeError('now 应为毫秒时间戳');
    const answeredKey = `${parsed.base}:answered`;
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(answeredKey);
      const writeClaim = (attempt) => {
        const lastError = encodeDeliveryState(0, null);
        if (!row) {
          this.db.prepare(`
            INSERT INTO outbox(
              dedupe_key, chat_id, reply_to_message_id, text, status, attempt,
              provider_message_id, last_error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'sending', ?, NULL, ?, ?, ?)
          `).run(
            answeredKey,
            parsed.chatId,
            parsed.messageId,
            ANSWER_EXPOSURE_TEXT.none,
            attempt,
            lastError,
            at,
            at,
          );
        } else {
          this.db.prepare(`
            UPDATE outbox
            SET status = 'sending', attempt = ?, text = ?, last_error = ?, updated_at = ?
            WHERE dedupe_key = ?
          `).run(attempt, ANSWER_EXPOSURE_TEXT.none, lastError, at, answeredKey);
        }
        return { claimed: true, attempt };
      };
      if (!row) return writeClaim(1);
      if (row.status === 'sent') return { claimed: false, reason: 'sent' };
      if (row.status === 'unknown') return { claimed: false, reason: 'unknown' };
      const exposure = parseAnswerExposure(row.text);
      if (row.status === 'failed') {
        if (exposure !== 'none') return { claimed: false, reason: `exposure_${exposure}` };
        return writeClaim(row.attempt + 1);
      }
      if (row.status === 'pending' || row.status === 'sending') {
        if (at < row.updated_at + lease) return { claimed: false, reason: 'lease_active' };
        if (exposure !== 'none') return { claimed: false, reason: `exposure_${exposure}` };
        return writeClaim(row.attempt + 1);
      }
      return { claimed: false, reason: `status_${row.status}` };
    });
  }

  renewAnswerLease(key, expectedAttempt) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const expected = normalizeExpectedAttempt(expectedAttempt);
    const at = this.now();
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
      if (!row) return { renewed: false, reason: 'missing' };
      if (row.status !== 'sending') return { renewed: false, reason: `status_${row.status}` };
      if (row.attempt !== expected) return { renewed: false, reason: 'attempt_mismatch' };
      this.db.prepare('UPDATE outbox SET updated_at = ? WHERE dedupe_key = ?')
        .run(at, `${parsed.base}:answered`);
      return { renewed: true, attempt: row.attempt, updatedAt: at };
    });
  }

  setAnswerExposure(key, exposure, expectedAttempt) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const target = normalizeExposureInput(exposure);
    const expected = normalizeExpectedAttempt(expectedAttempt);
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
      if (!row) return { updated: false, reason: 'missing', exposure: null, attempt: null };
      const current = parseAnswerExposure(row.text);
      if (row.status !== 'sending') {
        return { updated: false, reason: `status_${row.status}`, exposure: current, attempt: row.attempt };
      }
      if (row.attempt !== expected) {
        return { updated: false, reason: 'attempt_mismatch', exposure: current, attempt: row.attempt };
      }
      const targetRank = ANSWER_EXPOSURE_RANK[target];
      const currentRank = ANSWER_EXPOSURE_RANK[current];
      if (targetRank < currentRank) {
        return { updated: false, reason: 'no_downgrade', exposure: current, attempt: row.attempt };
      }
      if (targetRank === currentRank) {
        return { updated: false, reason: 'unchanged', exposure: current, attempt: row.attempt };
      }
      this.db.prepare('UPDATE outbox SET text = ? WHERE dedupe_key = ?')
        .run(ANSWER_EXPOSURE_TEXT[target], `${parsed.base}:answered`);
      return { updated: true, exposure: target, attempt: row.attempt };
    });
  }

  rollbackAnswerExposure(key, expectedAttempt) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const expected = normalizeExpectedAttempt(expectedAttempt);
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
      if (!row) return { updated: false, reason: 'missing', exposure: null, attempt: null };
      const current = parseAnswerExposure(row.text);
      if (row.status !== 'sending') {
        return { updated: false, reason: `status_${row.status}`, exposure: current, attempt: row.attempt };
      }
      if (row.attempt !== expected) {
        return { updated: false, reason: 'attempt_mismatch', exposure: current, attempt: row.attempt };
      }
      if (current !== 'possible') {
        return {
          updated: false,
          reason: current === 'confirmed' ? 'confirmed_no_rollback' : 'not_possible',
          exposure: current,
          attempt: row.attempt,
        };
      }
      this.db.prepare('UPDATE outbox SET text = ? WHERE dedupe_key = ?')
        .run(ANSWER_EXPOSURE_TEXT.none, `${parsed.base}:answered`);
      return { updated: true, exposure: 'none', attempt: row.attempt };
    });
  }

  incrementAnswerDeliveryAttempt(key, expectedAttempt, options = {}) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const expected = normalizeExpectedAttempt(expectedAttempt);
    let maxAttempts = ANSWER_DELIVERY_MAX_ATTEMPTS;
    if (typeof options === 'number') maxAttempts = options;
    else if (options && typeof options === 'object' && options.maxAttempts !== undefined) {
      maxAttempts = Number(options.maxAttempts);
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new TypeError('maxAttempts 应为正整数');
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
      if (!row) return { allowed: false, incremented: false, reason: 'missing' };
      if (row.status !== 'sending') {
        return { allowed: false, incremented: false, reason: `status_${row.status}`, attempt: row.attempt };
      }
      if (row.attempt !== expected) {
        return { allowed: false, incremented: false, reason: 'attempt_mismatch', attempt: row.attempt };
      }
      const delivery = parseDeliveryState(row.last_error);
      if (!delivery.ok) {
        return {
          allowed: false,
          incremented: false,
          reason: 'delivery_state_unreadable',
          attempt: row.attempt,
        };
      }
      if (delivery.deliveryAttempts >= maxAttempts) {
        return {
          allowed: false,
          incremented: false,
          reason: 'budget_exhausted',
          attempt: row.attempt,
          deliveryAttempts: delivery.deliveryAttempts,
        };
      }
      const nextAttempts = delivery.deliveryAttempts + 1;
      this.db.prepare('UPDATE outbox SET last_error = ? WHERE dedupe_key = ?')
        .run(encodeDeliveryState(nextAttempts, delivery.reason), `${parsed.base}:answered`);
      return {
        allowed: true,
        incremented: true,
        deliveryAttempts: nextAttempts,
        attempt: row.attempt,
      };
    });
  }

  markAnswerSent(key, expectedAttempt, { carrierKind, carrierKey = null, providerMessageId } = {}) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const expected = normalizeExpectedAttempt(expectedAttempt);
    if (carrierKind !== 'card' && carrierKind !== 'text') {
      throw new TypeError(`carrierKind 必须为 card 或 text：${carrierKind}`);
    }
    const providerId = canonicalMessageId(requireNonEmptyString(providerMessageId, 'providerMessageId'));
    let normalizedCarrierKey = null;
    if (carrierKind === 'card') {
      normalizedCarrierKey = requireNonEmptyString(carrierKey, 'carrierKey');
      const card = parseCardKey(normalizedCarrierKey, 'carrierKey');
      if (card.base !== parsed.base || card.isContinuation) {
        throw new TypeError(`carrierKey 不属于当前回答的主载体卡片：${normalizedCarrierKey}`);
      }
    }
    const at = this.now();
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
      if (!row) return { updated: false, reason: 'missing' };
      if (row.status !== 'sending') return { updated: false, reason: `status_${row.status}` };
      if (row.attempt !== expected) return { updated: false, reason: 'attempt_mismatch' };
      const delivery = parseDeliveryState(row.last_error);
      const nextLastError = delivery.ok
        ? encodeDeliveryState(delivery.deliveryAttempts, null)
        : row.last_error;
      this.db.prepare(`
        UPDATE outbox
        SET status = 'sent', text = ?, last_error = ?, updated_at = ?
        WHERE dedupe_key = ?
      `).run(ANSWER_EXPOSURE_TEXT.confirmed, nextLastError, at, `${parsed.base}:answered`);
      const carrierText = carrierKind === 'card'
        ? `[final-carrier:card:${normalizedCarrierKey}]`
        : '[final-carrier:text]';
      const carrierDedupeKey = `${parsed.base}:final-carrier`;
      const existingCarrier = this.db.prepare('SELECT 1 AS hit FROM outbox WHERE dedupe_key = ?')
        .get(carrierDedupeKey);
      if (existingCarrier) {
        this.db.prepare(`
          UPDATE outbox
          SET chat_id = ?, reply_to_message_id = ?, text = ?, status = 'sent', attempt = ?,
              provider_message_id = ?, last_error = NULL, updated_at = ?
          WHERE dedupe_key = ?
        `).run(
          parsed.chatId,
          parsed.messageId,
          carrierText,
          expected,
          providerId,
          at,
          carrierDedupeKey,
        );
      } else {
        this.db.prepare(`
          INSERT INTO outbox(
            dedupe_key, chat_id, reply_to_message_id, text, status, attempt,
            provider_message_id, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'sent', ?, ?, NULL, ?, ?)
        `).run(
          carrierDedupeKey,
          parsed.chatId,
          parsed.messageId,
          carrierText,
          expected,
          providerId,
          at,
          at,
        );
      }
      invalidateSummaryScopesDb(this.db, parsed.chatId, { allTopics: true, createMain: true, now: at });
      return {
        updated: true,
        status: 'sent',
        attempt: expected,
        exposure: 'confirmed',
        carrierKind,
        carrierKey: normalizedCarrierKey,
        providerMessageId: providerId,
      };
    });
  }

  markAnswerFailed(key, expectedAttempt, reason = null) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const expected = normalizeExpectedAttempt(expectedAttempt);
    const at = this.now();
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
      if (!row) return { updated: false, reason: 'missing' };
      const exposure = parseAnswerExposure(row.text);
      if (row.status !== 'sending') {
        return { updated: false, reason: `status_${row.status}`, exposure, attempt: row.attempt };
      }
      if (row.attempt !== expected) {
        return { updated: false, reason: 'attempt_mismatch', exposure, attempt: row.attempt };
      }
      if (exposure !== 'none') {
        return { updated: false, reason: `exposure_${exposure}`, exposure, attempt: row.attempt };
      }
      const delivery = parseDeliveryState(row.last_error);
      if (!delivery.ok) {
        return { updated: false, reason: 'delivery_state_unreadable', exposure, attempt: row.attempt };
      }
      const normalizedReason = normalizeAnswerReason(reason);
      this.db.prepare(`
        UPDATE outbox
        SET status = 'failed', last_error = ?, updated_at = ?
        WHERE dedupe_key = ?
      `).run(encodeDeliveryState(delivery.deliveryAttempts, normalizedReason), at, `${parsed.base}:answered`);
      return {
        updated: true,
        status: 'failed',
        attempt: expected,
        exposure,
        deliveryAttempts: delivery.deliveryAttempts,
        reason: normalizedReason,
      };
    });
  }

  markAnswerUnknown(key, expectedAttempt, reason = null) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(key);
    const expected = normalizeExpectedAttempt(expectedAttempt);
    const at = this.now();
    return this.#transaction(() => {
      const row = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(`${parsed.base}:answered`);
      if (!row) return { updated: false, reason: 'missing' };
      const exposure = parseAnswerExposure(row.text);
      if (row.status !== 'sending') {
        return { updated: false, reason: `status_${row.status}`, exposure, attempt: row.attempt };
      }
      if (row.attempt !== expected) {
        return { updated: false, reason: 'attempt_mismatch', exposure, attempt: row.attempt };
      }
      const delivery = parseDeliveryState(row.last_error);
      if (!delivery.ok) {
        return { updated: false, reason: 'delivery_state_unreadable', exposure, attempt: row.attempt };
      }
      const normalizedReason = normalizeAnswerReason(reason);
      this.db.prepare(`
        UPDATE outbox
        SET status = 'unknown', last_error = ?, updated_at = ?
        WHERE dedupe_key = ?
      `).run(encodeDeliveryState(delivery.deliveryAttempts, normalizedReason), at, `${parsed.base}:answered`);
      return {
        updated: true,
        status: 'unknown',
        attempt: expected,
        exposure,
        deliveryAttempts: delivery.deliveryAttempts,
        reason: normalizedReason,
      };
    });
  }

  #allocateCardInstanceLocked(parsed, now) {
    const base = parsed.base;
    const rows = this.db.prepare(`
      SELECT dedupe_key FROM outbox WHERE dedupe_key = ? OR dedupe_key LIKE ? ESCAPE '\\'
    `).all(`${base}:card`, `${escapeLike(base)}:card%`);
    let maxInstance = 0;
    const consider = (key) => {
      const closedKey = key.endsWith(':closed') ? key.slice(0, -':closed'.length) : key;
      if (closedKey === `${base}:card`) {
        maxInstance = Math.max(maxInstance, 1);
        return;
      }
      const suffixPrefix = `${base}:card:i`;
      if (closedKey.startsWith(suffixPrefix)) {
        const tail = closedKey.slice(suffixPrefix.length);
        if (/^[0-9]+$/.test(tail)) maxInstance = Math.max(maxInstance, Number(tail));
      }
    };
    for (const row of rows) consider(row.dedupe_key);
    const markerPrefix = `${base}:card-instance:`;
    const markers = this.db.prepare(`
      SELECT event_id FROM seen_events WHERE event_id LIKE ? ESCAPE '\\'
    `).all(`${escapeLike(markerPrefix)}%`);
    for (const marker of markers) {
      const tail = marker.event_id.slice(markerPrefix.length);
      if (/^[0-9]+$/.test(tail)) maxInstance = Math.max(maxInstance, Number(tail));
    }
    const instance = maxInstance + 1;
    const cardKey = instance === 1 ? `${base}:card` : `${base}:card:i${instance}`;
    this.db.prepare(`
      INSERT OR IGNORE INTO seen_events(event_id, kind, message_id, received_at)
      VALUES (?, 'card_instance', ?, ?)
    `).run(`${markerPrefix}${instance}`, parsed.messageId, now);
    return { instance, cardKey };
  }

  allocateCardInstance(baseKey, { chatId = null } = {}) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(baseKey);
    requireMatchingChatId(parsed, chatId);
    const at = this.now();
    return this.#transaction(() => this.#allocateCardInstanceLocked(parsed, at));
  }

  createCardOutboxIntent({
    baseKey,
    chatId = null,
    replyToMessageId = null,
    text,
    instance = null,
    purpose = 'card',
    kind = 'card',
  } = {}) {
    this.#assertOpen();
    const parsed = parseAnswerBaseKey(baseKey);
    requireMatchingChatId(parsed, chatId);
    const body = requireNonEmptyString(text, 'text');
    const at = this.now();
    return this.#transaction(() => {
      let allocation;
      if (instance !== null && instance !== undefined) {
        const number = Number(instance);
        if (!Number.isInteger(number) || number < 1) throw new TypeError('instance 应为正整数');
        allocation = {
          instance: number,
          cardKey: number === 1 ? `${parsed.base}:card` : `${parsed.base}:card:i${number}`,
        };
        this.db.prepare(`
          INSERT OR IGNORE INTO seen_events(event_id, kind, message_id, received_at)
          VALUES (?, 'card_instance', ?, ?)
        `).run(`${parsed.base}:card-instance:${number}`, parsed.messageId, at);
      } else {
        allocation = this.#allocateCardInstanceLocked(parsed, at);
      }
      const existing = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(allocation.cardKey);
      if (existing) {
        return {
          created: false,
          instance: allocation.instance,
          cardKey: allocation.cardKey,
          entry: mapOutbox(existing),
        };
      }
      const result = this.db.prepare(`
        INSERT INTO outbox(dedupe_key, chat_id, reply_to_message_id, text, status, purpose, kind, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
      `).run(
        allocation.cardKey,
        parsed.chatId,
        optionalString(replyToMessageId) ?? parsed.messageId,
        body,
        typeof purpose === 'string' && purpose !== '' ? purpose : 'card',
        typeof kind === 'string' && kind !== '' ? kind : 'card',
        at,
        at,
      );
      const entry = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(Number(result.lastInsertRowid));
      return {
        created: true,
        instance: allocation.instance,
        cardKey: allocation.cardKey,
        entry: mapOutbox(entry),
      };
    });
  }

  closeCardInstance(cardKey, { outcome = 'cancelled', providerMessageId = null } = {}) {
    this.#assertOpen();
    const canonicalCardKey = rewriteFeishuTokens(cardKey);
    const parsed = parseCardKey(canonicalCardKey);
    if (!CARD_CLOSE_OUTCOMES.has(outcome)) {
      throw new TypeError(`未知的卡片关闭结局：${outcome}`);
    }
    const at = this.now();
    const closedKey = `${canonicalCardKey}:closed`;
    return this.#transaction(() => {
      const existingClosed = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(closedKey);
      if (existingClosed) {
        return {
          closed: false,
          alreadyClosed: true,
          outcome,
          cardKey: canonicalCardKey,
          entry: mapOutbox(existingClosed),
          instanceEntry: null,
        };
      }
      const instance = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(canonicalCardKey);
      let instanceEntry = null;
      if (instance) {
        if (instance.status === 'pending' || instance.status === 'sending') {
          this.db.prepare(`
            UPDATE outbox SET status = 'failed', last_error = ?, updated_at = ? WHERE dedupe_key = ?
          `).run(`card-closed:${outcome}`, at, canonicalCardKey);
          const updated = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(canonicalCardKey);
          instanceEntry = mapOutbox(updated);
        } else {
          instanceEntry = mapOutbox(instance);
        }
      }
      const providerId = optionalString(providerMessageId)
        ? canonicalMessageId(providerMessageId)
        : (instance?.provider_message_id ?? null);
      this.db.prepare(`
        INSERT INTO outbox(
          dedupe_key, chat_id, reply_to_message_id, text, status, attempt,
          provider_message_id, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'sent', 0, ?, NULL, ?, ?)
      `).run(
        closedKey,
        parsed.chatId,
        parsed.messageId,
        `[card-closed:${outcome}]`,
        providerId,
        at,
        at,
      );
      const entry = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(closedKey);
      invalidateSummaryScopesDb(this.db, parsed.chatId, { allTopics: true, createMain: true, now: at });
      return {
        closed: true,
        alreadyClosed: false,
        outcome,
        cardKey: canonicalCardKey,
        entry: mapOutbox(entry),
        instanceEntry,
      };
    });
  }

  isCardClosed(cardKey) {
    this.#assertOpen();
    const canonicalCardKey = rewriteFeishuTokens(cardKey);
    parseCardKey(canonicalCardKey);
    return Boolean(this.db.prepare('SELECT 1 AS hit FROM outbox WHERE dedupe_key = ?').get(`${canonicalCardKey}:closed`));
  }

  createAgentOutboxIntent({ dedupeKey, chatId, msgType, content, attribution = null, origin = null }) {
    const key = requireNonEmptyString(dedupeKey, 'dedupeKey');
    const targetChatId = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const kind = requireNonEmptyString(msgType, 'msgType');
    const body = requireNonEmptyString(content, 'content');
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT * FROM agent_outbox WHERE dedupe_key = ?').get(key);
      if (existing) return { created: false, entry: mapAgentOutbox(existing) };
      const at = this.now();
      const result = this.db.prepare(`
        INSERT INTO agent_outbox(dedupe_key, chat_id, msg_type, content, attribution, origin, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        key,
        targetChatId,
        kind,
        body,
        optionalString(attribution),
        optionalString(origin),
        at,
        at,
      );
      const entry = this.db.prepare('SELECT * FROM agent_outbox WHERE id = ?').get(Number(result.lastInsertRowid));
      return { created: true, entry: mapAgentOutbox(entry) };
    });
  }

  getAgentOutbox(id) {
    this.#assertOpen();
    return mapAgentOutbox(this.db.prepare('SELECT * FROM agent_outbox WHERE id = ?').get(id));
  }

  getAgentOutboxByDedupeKey(dedupeKey) {
    this.#assertOpen();
    const key = requireNonEmptyString(dedupeKey, 'dedupeKey');
    return mapAgentOutbox(this.db.prepare('SELECT * FROM agent_outbox WHERE dedupe_key = ?').get(key));
  }

  updateAgentOutboxStatus(id, status, { providerMessageId = null, error = null } = {}) {
    this.#assertOpen();
    if (!OUTBOX_STATUSES.has(status)) throw new TypeError(`未知的出站状态：${status}`);
    const at = this.now();
    const attempt = status === 'sending' ? 1 : 0;
    const provider = optionalString(providerMessageId) ? canonicalMessageId(providerMessageId) : null;
    const result = this.db.prepare(`
      UPDATE agent_outbox
      SET status = ?, attempt = attempt + ?, provider_message_id = COALESCE(?, provider_message_id),
          last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(status, attempt, provider, error, at, id);
    if (result.changes === 0) throw new Error(`找不到 Agent 代发记录 ${id}`);
    return this.getAgentOutbox(id);
  }

  listAgentOutbox(limit = 20) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
    return this.db.prepare('SELECT * FROM agent_outbox ORDER BY id DESC LIMIT ?').all(bounded).map(mapAgentOutbox);
  }

  getAgentSession(sessionKey) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(sessionKey, 'sessionKey'));
    const row = this.db.prepare('SELECT session_id FROM agent_sessions WHERE session_key = ?').get(key);
    return typeof row?.session_id === 'string' && row.session_id !== '' ? row.session_id : null;
  }

  setAgentSession(sessionKey, sessionId) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(sessionKey, 'sessionKey'));
    const id = requireNonEmptyString(sessionId, 'sessionId');
    this.#transaction(() => {
      const existing = this.db.prepare('SELECT session_id FROM agent_sessions WHERE session_key = ?').get(key);
      this.db.prepare(`
        INSERT INTO agent_sessions(session_key, session_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          session_id = excluded.session_id,
          updated_at = excluded.updated_at
      `).run(key, id, this.now());
      if (typeof existing?.session_id === 'string' && existing.session_id !== '' && existing.session_id !== id) {
        this.db.prepare('DELETE FROM session_provenance WHERE session_id = ?').run(existing.session_id);
      }
    });
  }

  deleteAgentSession(sessionKey) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(sessionKey, 'sessionKey'));
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT session_id FROM agent_sessions WHERE session_key = ?').get(key);
      const deleted = this.db.prepare('DELETE FROM agent_sessions WHERE session_key = ?').run(key).changes > 0;
      if (typeof existing?.session_id === 'string' && existing.session_id !== '') {
        this.db.prepare('DELETE FROM session_provenance WHERE session_id = ?').run(existing.session_id);
      }
      return deleted;
    });
  }

  deleteAgentSessionsForChat(colleagueId, chatId) {
    this.#assertOpen();
    const colleague = requireNonEmptyString(colleagueId, 'colleagueId');
    const chat = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const base = `${colleague}:${chat}`;
    return this.#transaction(() => {
      const pattern = `${escapeLike(base)}:%`;
      this.db.prepare(`
        DELETE FROM session_provenance WHERE session_id IN (
          SELECT session_id FROM agent_sessions WHERE session_key = ? OR session_key LIKE ? ESCAPE '\\'
        )
      `).run(base, pattern);
      return this.db.prepare(`
        DELETE FROM agent_sessions WHERE session_key = ? OR session_key LIKE ? ESCAPE '\\'
      `).run(base, pattern).changes;
    });
  }

  hasAgentSessionForConversation(colleagueId, chatId, threadKey = '') {
    this.#assertOpen();
    const colleague = requireNonEmptyString(colleagueId, 'colleagueId');
    const chat = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const base = `${colleague}:${chat}`;
    const rows = this.db.prepare(`
      SELECT session_key FROM agent_sessions WHERE session_key = ? OR session_key LIKE ? ESCAPE '\\'
    `).all(base, `${escapeLike(base)}:%`);
    const thread = typeof threadKey === 'string' && threadKey !== '' ? canonicalThreadKey(threadKey) : '';
    if (thread !== '') {
      const suffix = `:thread:${thread}`;
      return rows.some((row) => row.session_key === `${base}${suffix}`
        || (row.session_key.startsWith(`${base}:`) && row.session_key.endsWith(suffix)));
    }
    return rows.some((row) => row.session_key === base
      || (row.session_key.startsWith(`${base}:`) && !row.session_key.includes(':thread:')));
  }

  getSessionProvenance(sessionId) {
    this.#assertOpen();
    const id = requireNonEmptyString(sessionId, 'sessionId');
    const row = this.db.prepare(`
      SELECT suspicious_source, suspicious_at, suspicious_reasons, written_paths, turn_windows, updated_at
      FROM session_provenance WHERE session_id = ?
    `).get(id);
    if (!row) return null;
    return {
      suspiciousSource: row.suspicious_source === 1,
      suspiciousAt: Number.isFinite(row.suspicious_at) ? row.suspicious_at : null,
      suspiciousReasons: normalizeProvenanceReasons(parseJsonArray(row.suspicious_reasons)),
      writtenPaths: normalizeProvenancePaths(parseJsonArray(row.written_paths)),
      turnWindows: normalizeProvenanceWindows(parseJsonArray(row.turn_windows)),
      updatedAt: row.updated_at,
    };
  }

  saveSessionProvenance(sessionId, {
    suspiciousSource = false,
    suspiciousAt = null,
    suspiciousReasons = [],
    writtenPaths = [],
    turnWindows = [],
  } = {}) {
    this.#assertOpen();
    const id = requireNonEmptyString(sessionId, 'sessionId');
    const at = this.now();
    const suspicious = suspiciousSource === true;
    const suspiciousTime = suspicious
      ? (Number.isFinite(suspiciousAt) ? Math.trunc(suspiciousAt) : at)
      : null;
    const reasons = normalizeProvenanceReasons(suspiciousReasons);
    const paths = normalizeProvenancePaths(writtenPaths);
    const windows = normalizeProvenanceWindows(turnWindows);
    this.db.prepare(`
      INSERT INTO session_provenance(
        session_id, suspicious_source, suspicious_at, suspicious_reasons, written_paths, turn_windows, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        suspicious_source = excluded.suspicious_source,
        suspicious_at = excluded.suspicious_at,
        suspicious_reasons = excluded.suspicious_reasons,
        written_paths = excluded.written_paths,
        turn_windows = excluded.turn_windows,
        updated_at = excluded.updated_at
    `).run(id, suspicious ? 1 : 0, suspiciousTime, JSON.stringify(reasons), JSON.stringify(paths), JSON.stringify(windows), at);
    this.db.prepare('DELETE FROM session_provenance WHERE updated_at < ?')
      .run(at - SESSION_PROVENANCE_RETENTION_MS);
  }

  deleteSessionProvenance(sessionId) {
    this.#assertOpen();
    const id = requireNonEmptyString(sessionId, 'sessionId');
    return this.db.prepare('DELETE FROM session_provenance WHERE session_id = ?').run(id).changes > 0;
  }

  getChatWorkspace(chatKey) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    const row = this.db.prepare('SELECT workspace_id, config_binding, updated_at FROM chat_workspaces WHERE chat_key = ?').get(key);
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      configBinding: row.config_binding,
      updatedAt: row.updated_at,
    };
  }

  setChatWorkspace(chatKey, workspaceId, configBinding) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    const workspace = requireNonEmptyString(workspaceId, 'workspaceId');
    const binding = requireNonEmptyString(configBinding, 'configBinding');
    this.db.prepare(`
      INSERT INTO chat_workspaces(chat_key, workspace_id, config_binding, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_key) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        config_binding = excluded.config_binding,
        updated_at = excluded.updated_at
    `).run(key, workspace, binding, this.now());
  }

  deleteChatWorkspace(chatKey) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    return this.db.prepare('DELETE FROM chat_workspaces WHERE chat_key = ?').run(key).changes > 0;
  }

  clearColleagueChatWorkspaces(colleagueId) {
    this.#assertOpen();
    const prefix = requireNonEmptyString(colleagueId, 'colleagueId');
    return this.db.prepare('DELETE FROM chat_workspaces WHERE chat_key LIKE ?').run(`${prefix}:%`).changes;
  }

  getChatModelState(chatKey, role) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    const modelRole = requireModelRole(role);
    const row = this.db.prepare(`
      SELECT chat_key, role, following_default, provider, model, reasoning_effort, updated_at
      FROM chat_model_state WHERE chat_key = ? AND role = ?
    `).get(key, modelRole);
    return mapChatModelState(row);
  }

  listChatModelStates(chatKey) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    return this.db.prepare(`
      SELECT chat_key, role, following_default, provider, model, reasoning_effort, updated_at
      FROM chat_model_state WHERE chat_key = ? ORDER BY role ASC
    `).all(key).map(mapChatModelState);
  }

  setChatModelOverride(chatKey, role, selection) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    const modelRole = requireModelRole(role);
    const provider = requireNonEmptyString(selection?.provider, 'selection.provider');
    const model = requireNonEmptyString(selection?.model, 'selection.model');
    const effort = selection?.reasoningEffort === undefined || selection?.reasoningEffort === null
      ? null
      : requireNonEmptyString(selection.reasoningEffort, 'selection.reasoningEffort');
    this.db.prepare(`
      INSERT INTO chat_model_state(chat_key, role, following_default, provider, model, reasoning_effort, updated_at)
      VALUES (?, ?, 0, ?, ?, ?, ?)
      ON CONFLICT(chat_key, role) DO UPDATE SET
        following_default = 0,
        provider = excluded.provider,
        model = excluded.model,
        reasoning_effort = excluded.reasoning_effort,
        updated_at = excluded.updated_at
    `).run(key, modelRole, provider, model, effort, this.now());
  }

  setChatModelFollowingDefault(chatKey, role) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    const modelRole = requireModelRole(role);
    this.db.prepare(`
      INSERT INTO chat_model_state(chat_key, role, following_default, provider, model, reasoning_effort, updated_at)
      VALUES (?, ?, 1, NULL, NULL, NULL, ?)
      ON CONFLICT(chat_key, role) DO UPDATE SET
        following_default = 1,
        provider = NULL,
        model = NULL,
        reasoning_effort = NULL,
        updated_at = excluded.updated_at
    `).run(key, modelRole, this.now());
  }

  deleteChatModelState(chatKey, role) {
    this.#assertOpen();
    const key = rewriteFeishuTokens(requireNonEmptyString(chatKey, 'chatKey'));
    const modelRole = requireModelRole(role);
    return this.db.prepare('DELETE FROM chat_model_state WHERE chat_key = ? AND role = ?').run(key, modelRole).changes > 0;
  }

  deleteChatModelStatesForChat(colleagueId, chatId) {
    this.#assertOpen();
    const colleague = requireNonEmptyString(colleagueId, 'colleagueId');
    const chat = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const base = `${colleague}:${chat}`;
    const pattern = `${escapeLike(base)}:%`;
    return this.db.prepare(`
      DELETE FROM chat_model_state WHERE chat_key = ? OR chat_key LIKE ? ESCAPE '\\'
    `).run(base, pattern).changes;
  }

  clearColleagueChatModelStates(colleagueId) {
    this.#assertOpen();
    const colleague = requireNonEmptyString(colleagueId, 'colleagueId');
    const pattern = `${escapeLike(colleague)}:%`;
    return this.db.prepare("DELETE FROM chat_model_state WHERE chat_key LIKE ? ESCAPE '\\'").run(pattern).changes;
  }

  recordReplySent(colleagueId, chatId, sentAt = this.now()) {
    this.#assertOpen();
    const colleague = requireNonEmptyString(colleagueId, 'colleagueId');
    const chat = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const at = Number(sentAt);
    if (!Number.isFinite(at) || at <= 0) throw new TypeError('sentAt 应为毫秒时间戳');
    const cutoff = at - 24 * 60 * 60 * 1000;
    return this.#transaction(() => {
      this.db.prepare('INSERT INTO reply_sends(colleague_id, chat_id, sent_at) VALUES (?, ?, ?)')
        .run(colleague, chat, Math.trunc(at));
      this.db.prepare('DELETE FROM reply_sends WHERE colleague_id = ? AND chat_id = ? AND sent_at < ?')
        .run(colleague, chat, cutoff);
      return Math.trunc(at);
    });
  }

  listReplySentTimes(colleagueId, chatId, since = 0) {
    this.#assertOpen();
    const colleague = requireNonEmptyString(colleagueId, 'colleagueId');
    const chat = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const from = Number(since);
    if (!Number.isFinite(from)) throw new TypeError('since 应为毫秒时间戳');
    return this.db.prepare(`
      SELECT sent_at FROM reply_sends
      WHERE colleague_id = ? AND chat_id = ? AND sent_at >= ?
      ORDER BY sent_at ASC, id ASC
    `).all(colleague, chat, Math.trunc(from)).map((row) => row.sent_at);
  }

  recordReplyGuardEvent(event) {
    this.#assertOpen();
    const colleagueId = requireNonEmptyString(event?.colleagueId, 'guardEvent.colleagueId');
    const chatId = canonicalChatId(requireNonEmptyString(event?.chatId, 'guardEvent.chatId'));
    const reason = requireNonEmptyString(event?.reason, 'guardEvent.reason');
    const action = requireNonEmptyString(event?.action, 'guardEvent.action');
    const messageIds = Array.isArray(event?.messageIds)
      ? event.messageIds.filter((id) => typeof id === 'string' && id !== '').map((id) => canonicalMessageId(id))
      : [];
    const rawRetryAt = event?.retryAt;
    const retryAt = typeof rawRetryAt === 'number' && Number.isFinite(rawRetryAt) ? Math.trunc(rawRetryAt) : null;
    const result = this.db.prepare(`
      INSERT INTO reply_guard_events(
        colleague_id, chat_id, message_ids, reason, action, retry_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(colleagueId, chatId, JSON.stringify(messageIds), reason, action, retryAt, this.now());
    return Number(result.lastInsertRowid);
  }

  listRecentGuardEvents(chatId = null, limit = 20) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
    const rows = chatId === null
      ? this.db.prepare('SELECT * FROM reply_guard_events ORDER BY id DESC LIMIT ?').all(bounded)
      : this.db.prepare('SELECT * FROM reply_guard_events WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
        .all(canonicalChatId(requireNonEmptyString(chatId, 'chatId')), bounded);
    return rows.map((row) => ({
      id: row.id,
      colleagueId: row.colleague_id,
      chatId: row.chat_id,
      messageIds: parseJsonArray(row.message_ids),
      reason: row.reason,
      action: row.action,
      retryAt: row.retry_at ?? null,
      createdAt: row.created_at,
    }));
  }

  savePendingApproval(entry) {
    this.#assertOpen();
    const id = requireNonEmptyString(entry?.id, 'approval.id');
    const colleagueId = requireNonEmptyString(entry?.colleagueId, 'approval.colleagueId');
    const chatId = canonicalChatId(requireNonEmptyString(entry?.chatId, 'approval.chatId'));
    const createdAt = Number(entry?.createdAt);
    const expiresAt = Number(entry?.expiresAt);
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) throw new TypeError('审批时间应为毫秒时间戳');
    const payload = {
      id,
      code: typeof entry.code === 'string' ? entry.code : '',
      colleagueId,
      colleagueLabel: typeof entry.colleagueLabel === 'string' ? entry.colleagueLabel : '',
      chatId,
      replyToMessageId: typeof entry.replyToMessageId === 'string' && entry.replyToMessageId !== ''
        ? canonicalMessageId(entry.replyToMessageId)
        : '',
      replyInThread: entry.replyInThread === true,
      requesterName: typeof entry.requesterName === 'string' ? entry.requesterName : '',
      toolName: typeof entry.toolName === 'string' ? entry.toolName : '',
      argsSummary: typeof entry.argsSummary === 'string' ? entry.argsSummary : '',
      reason: typeof entry.reason === 'string' ? entry.reason : '',
      authorizedIds: entry.authorizedIds instanceof Set ? [...entry.authorizedIds] : (Array.isArray(entry.authorizedIds) ? entry.authorizedIds : []),
      authorizedPeople: Array.isArray(entry.authorizedPeople) ? entry.authorizedPeople : [],
      createdAt: Math.trunc(createdAt),
      expiresAt: Math.trunc(expiresAt),
      messageId: typeof entry.messageId === 'string' && entry.messageId !== '' ? canonicalMessageId(entry.messageId) : null,
      status: typeof entry.status === 'string' ? entry.status : 'pending',
      decidedBy: typeof entry.decidedBy === 'string' && entry.decidedBy !== '' ? entry.decidedBy : null,
      locale: entry.locale === 'en-US' ? 'en-US' : 'zh-CN',
      settled: entry.settled === true,
    };
    this.db.prepare(`
      INSERT INTO pending_approvals(id, colleague_id, chat_id, message_id, payload_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        colleague_id = excluded.colleague_id,
        chat_id = excluded.chat_id,
        message_id = excluded.message_id,
        payload_json = excluded.payload_json,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `).run(id, colleagueId, chatId, payload.messageId, JSON.stringify(payload), payload.createdAt, payload.expiresAt);
    return payload;
  }

  deletePendingApproval(id) {
    this.#assertOpen();
    const approvalId = requireNonEmptyString(id, 'approval.id');
    return this.db.prepare('DELETE FROM pending_approvals WHERE id = ?').run(approvalId).changes > 0;
  }

  listPendingApprovals(colleagueId = null) {
    this.#assertOpen();
    const rows = colleagueId === null
      ? this.db.prepare('SELECT payload_json FROM pending_approvals ORDER BY created_at ASC, id ASC').all()
      : this.db.prepare('SELECT payload_json FROM pending_approvals WHERE colleague_id = ? ORDER BY created_at ASC, id ASC')
        .all(requireNonEmptyString(colleagueId, 'colleagueId'));
    const entries = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json);
        if (payload && typeof payload === 'object' && typeof payload.id === 'string') entries.push(payload);
      } catch {
        // 损坏的历史审批记录不再用于恢复，避免阻塞启动。
      }
    }
    return entries;
  }

  savePendingQuestion(entry) {
    this.#assertOpen();
    const id = requireNonEmptyString(entry?.id, 'question.id');
    const colleagueId = requireNonEmptyString(entry?.colleagueId, 'question.colleagueId');
    const chatId = canonicalChatId(requireNonEmptyString(entry?.chatId, 'question.chatId'));
    const createdAt = Number(entry?.createdAt);
    if (!Number.isFinite(createdAt)) throw new TypeError('提问时间应为毫秒时间戳');
    const payload = {
      id,
      code: typeof entry.code === 'string' ? entry.code : '',
      colleagueId,
      colleagueLabel: typeof entry.colleagueLabel === 'string' ? entry.colleagueLabel : '',
      chatId,
      replyToMessageId: typeof entry.replyToMessageId === 'string' && entry.replyToMessageId !== ''
        ? canonicalMessageId(entry.replyToMessageId)
        : '',
      replyInThread: entry.replyInThread === true,
      requesterName: typeof entry.requesterName === 'string' ? entry.requesterName : '',
      requesterId: typeof entry.requesterId === 'string' ? entry.requesterId : '',
      questions: Array.isArray(entry.questions) ? entry.questions : [],
      answers: Array.isArray(entry.answers) ? entry.answers : [],
      authorizedIds: entry.authorizedIds instanceof Set ? [...entry.authorizedIds] : (Array.isArray(entry.authorizedIds) ? entry.authorizedIds : []),
      authorizedPeople: Array.isArray(entry.authorizedPeople) ? entry.authorizedPeople : [],
      createdAt: Math.trunc(createdAt),
      messageId: typeof entry.messageId === 'string' && entry.messageId !== '' ? canonicalMessageId(entry.messageId) : null,
      status: typeof entry.status === 'string' ? entry.status : 'pending',
      decidedBy: typeof entry.decidedBy === 'string' && entry.decidedBy !== '' ? entry.decidedBy : null,
      locale: entry.locale === 'en-US' ? 'en-US' : 'zh-CN',
      settled: entry.settled === true,
    };
    this.db.prepare(`
      INSERT INTO question_requests(id, colleague_id, chat_id, message_id, payload_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(id) DO UPDATE SET
        colleague_id = excluded.colleague_id,
        chat_id = excluded.chat_id,
        message_id = excluded.message_id,
        payload_json = excluded.payload_json,
        created_at = excluded.created_at
    `).run(id, colleagueId, chatId, payload.messageId, JSON.stringify(payload), payload.createdAt);
    return payload;
  }

  deletePendingQuestion(id) {
    this.#assertOpen();
    const questionId = requireNonEmptyString(id, 'question.id');
    return this.db.prepare('DELETE FROM question_requests WHERE id = ?').run(questionId).changes > 0;
  }

  listPendingQuestions(colleagueId = null) {
    this.#assertOpen();
    const rows = colleagueId === null
      ? this.db.prepare('SELECT payload_json FROM question_requests ORDER BY created_at ASC, id ASC').all()
      : this.db.prepare('SELECT payload_json FROM question_requests WHERE colleague_id = ? ORDER BY created_at ASC, id ASC')
        .all(requireNonEmptyString(colleagueId, 'colleagueId'));
    const entries = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json);
        if (payload && typeof payload === 'object' && typeof payload.id === 'string') entries.push(payload);
      } catch {
        // 损坏的历史提问记录不用于恢复，避免阻塞启动。
      }
    }
    return entries;
  }

  saveAttachmentReview(entry) {
    this.#assertOpen();
    const id = requireNonEmptyString(entry?.id, 'attachmentReview.id');
    const colleagueId = requireNonEmptyString(entry?.colleagueId, 'attachmentReview.colleagueId');
    const chatId = canonicalChatId(requireNonEmptyString(entry?.chatId, 'attachmentReview.chatId'));
    const createdAt = Number(entry?.createdAt);
    const payload = {
      id,
      colleagueId,
      colleagueLabel: typeof entry.colleagueLabel === 'string' ? entry.colleagueLabel : '',
      chatId,
      messageId: typeof entry.messageId === 'string' && entry.messageId !== '' ? canonicalMessageId(entry.messageId) : null,
      fileName: typeof entry.fileName === 'string' ? entry.fileName : '',
      replyInThread: entry.replyInThread === true,
      authorizedIds: entry.authorizedIds instanceof Set ? [...entry.authorizedIds] : (Array.isArray(entry.authorizedIds) ? entry.authorizedIds : []),
      authorizedPeople: Array.isArray(entry.authorizedPeople) ? entry.authorizedPeople : [],
      settled: entry.settled === true,
      outcome: typeof entry.outcome === 'string' ? entry.outcome : null,
      decidedBy: typeof entry.decidedBy === 'string' ? entry.decidedBy : null,
      locale: entry.locale === 'en-US' ? 'en-US' : 'zh-CN',
      createdAt: Number.isFinite(createdAt) ? Math.trunc(createdAt) : Date.now(),
    };
    this.db.prepare(`
      INSERT INTO attachment_reviews(id, colleague_id, chat_id, message_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        colleague_id = excluded.colleague_id,
        chat_id = excluded.chat_id,
        message_id = excluded.message_id,
        payload_json = excluded.payload_json,
        created_at = excluded.created_at
    `).run(id, colleagueId, chatId, payload.messageId, JSON.stringify(payload), payload.createdAt);
    return payload;
  }

  deleteAttachmentReview(id) {
    this.#assertOpen();
    return this.db.prepare('DELETE FROM attachment_reviews WHERE id = ?').run(requireNonEmptyString(id, 'attachmentReview.id')).changes > 0;
  }

  listAttachmentReviews(colleagueId = null) {
    this.#assertOpen();
    const rows = colleagueId === null
      ? this.db.prepare('SELECT payload_json FROM attachment_reviews ORDER BY created_at ASC, id ASC').all()
      : this.db.prepare('SELECT payload_json FROM attachment_reviews WHERE colleague_id = ? ORDER BY created_at ASC, id ASC').all(requireNonEmptyString(colleagueId, 'colleagueId'));
    const entries = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json);
        if (payload && typeof payload === 'object' && typeof payload.id === 'string') entries.push(payload);
      } catch {
        // 损坏的附件审核记录不用于恢复，避免阻塞启动。
      }
    }
    return entries;
  }

  getMeta(key, fallback = null) {
    this.#assertOpen();
    const name = requireNonEmptyString(key, 'meta.key');
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(name);
    return row && row.value !== null && row.value !== undefined ? row.value : fallback;
  }

  setMeta(key, value) {
    this.#assertOpen();
    const name = requireNonEmptyString(key, 'meta.key');
    if (value === null || value === undefined) {
      this.db.prepare('DELETE FROM meta WHERE key = ?').run(name);
      return;
    }
    this.db.prepare(`
      INSERT INTO meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(name, String(value));
  }

  listChatMessages(chatId, { before = null, after = null, limit = 20 } = {}) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
    const conditions = ['chat_id = ?', 'deleted = 0'];
    const params = [id];
    if (typeof before === 'number' && Number.isFinite(before)) {
      conditions.push('created_at < ?');
      params.push(Math.trunc(before));
    }
    if (typeof after === 'number' && Number.isFinite(after)) {
      conditions.push('created_at > ?');
      params.push(Math.trunc(after));
    }
    const rows = this.db.prepare(`
      SELECT * FROM messages
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, received_at DESC
      LIMIT ?
    `).all(...params, bounded);
    return rows.map(mapMessage).reverse();
  }

  getMessagesByIds(ids, chatId = null) {
    this.#assertOpen();
    const unique = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id !== 'string' || id.trim() === '') continue;
      const canonical = canonicalMessageId(id.trim());
      if (!unique.includes(canonical)) unique.push(canonical);
    }
    if (unique.length === 0) return [];
    const bounded = unique.slice(0, 100);
    const placeholders = bounded.map(() => '?').join(', ');
    const params = [...bounded];
    let chatFilter = '';
    if (typeof chatId === 'string' && chatId !== '') {
      chatFilter = ' AND chat_id = ?';
      params.push(canonicalChatId(chatId));
    }
    return this.db.prepare(`SELECT * FROM messages WHERE message_id IN (${placeholders})${chatFilter}`)
      .all(...params)
      .map(mapMessage);
  }

  updateInboundMessage(messageId, patch = {}) {
    this.#assertOpen();
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    const input = patch !== null && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const outcome = resolveUpdateOutcome(input);
    if (!UPDATE_OUTCOMES.has(outcome)) throw new TypeError(`未知的回源结果分类：${outcome}`);
    const at = this.now();
    return this.#transaction(() => {
      if (outcome === 'deleted') {
        const result = recallMessageDb(this.db, id, { eventId: rewriteFeishuTokens(optionalString(input.eventId)), now: at });
        const row = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
        return {
          updated: result.messageUpdated,
          deleted: true,
          ...(row ? {} : { missing: true }),
          reason: 'deleted',
          tombstoneInserted: result.tombstoneInserted,
          message: row ? mapMessage(row) : null,
        };
      }
      const tombstoned = isTombstonedDb(this.db, id);
      const row = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
      if (!row) {
        return tombstoned
          ? { updated: false, missing: true, deleted: true, reason: 'recalled' }
          : { updated: false, missing: true, reason: 'missing' };
      }
      if (tombstoned) return { updated: false, deleted: true, reason: 'recalled', message: mapMessage(row) };
      if (row.deleted === 1) return { updated: false, deleted: true, reason: 'deleted', message: mapMessage(row) };
      if (row.purged_at !== null) return { updated: false, deleted: true, reason: 'purged', message: mapMessage(row) };

      const currentTime = Number.isFinite(Number(row.update_time)) && Number(row.update_time) > 0
        ? Math.trunc(Number(row.update_time))
        : null;
      const incomingTime = Number.isFinite(Number(input.updateTime)) && Number(input.updateTime) > 0
        ? Math.trunc(Number(input.updateTime))
        : null;
      const incomingSeq = Number.isFinite(Number(input.seq)) ? Math.trunc(Number(input.seq)) : null;
      const appliedSeq = this.#appliedFetchSeq.get(id) ?? 0;
      const isNewerTime = incomingTime !== null && (currentTime === null || incomingTime > currentTime);
      if (!isNewerTime) {
        if (currentTime !== null && incomingTime !== null && incomingTime < currentTime) {
          return { updated: false, stale: true, reason: 'stale_update_time', message: mapMessage(row) };
        }
        if (incomingSeq === null || incomingSeq <= appliedSeq) {
          return { updated: false, stale: true, reason: 'stale_seq', message: mapMessage(row) };
        }
      }
      const advanceSeq = () => {
        if (incomingSeq === null) return;
        this.#appliedFetchSeq.set(id, Math.max(appliedSeq, incomingSeq));
      };
      if (outcome === 'unexpandable' || outcome === 'parse-error' || outcome === 'unavailable' || outcome === 'forbidden') {
        advanceSeq();
        return { updated: false, reason: outcome, message: mapMessage(row) };
      }

      let effectiveOutcome = outcome;
      let newText;
      if (effectiveOutcome === 'readable') {
        const provided = Object.prototype.hasOwnProperty.call(input, 'contentText')
          ? (typeof input.contentText === 'string' && input.contentText.trim() !== '' ? input.contentText : null)
          : row.content_text;
        if (provided === null) effectiveOutcome = 'confirmed-empty';
        newText = effectiveOutcome === 'confirmed-empty' ? null : provided;
      } else {
        newText = null;
      }
      const rawProvided = Object.prototype.hasOwnProperty.call(input, 'rawContent');
      const newRaw = effectiveOutcome === 'confirmed-empty'
        ? (rawProvided ? optionalString(input.rawContent) : null)
        : (rawProvided ? optionalString(input.rawContent) : row.raw_content);
      let newMentionsJson = row.mentions_json;
      if (Array.isArray(input.mentions)) newMentionsJson = JSON.stringify(input.mentions);
      else if (typeof input.mentionsJson === 'string') newMentionsJson = input.mentionsJson;
      const newAccount = typeof input.mentionedAccount === 'boolean'
        ? (input.mentionedAccount ? 1 : 0)
        : row.mentioned_account;
      const newUpdateTime = incomingTime ?? currentTime;
      const beforeVersion = computeStoredVersionFromRow(row);
      const beforeReadable = row.source_readable !== 0;
      let newSourceVersion;
      let newSourceReadable;
      if (effectiveOutcome === 'confirmed-empty') {
        newSourceVersion = V_EMPTY;
        newSourceReadable = 0;
      } else {
        newSourceVersion = optionalString(input.sourceVersion ?? input.contentVersion)
          ?? computeContentVersion(row.msg_type, newText, newMentionsJson);
        newSourceReadable = 1;
      }
      const changed = newText !== row.content_text
        || newRaw !== row.raw_content
        || newUpdateTime !== row.update_time
        || newMentionsJson !== row.mentions_json
        || newAccount !== row.mentioned_account
        || newSourceVersion !== row.source_version
        || newSourceReadable !== row.source_readable;
      if (!changed) {
        advanceSeq();
        return { updated: false, reason: 'unchanged', invalidated: false, message: mapMessage(row) };
      }
      this.db.prepare(`
        UPDATE messages
        SET content_text = ?, raw_content = ?, update_time = ?, mentions_json = ?, mentioned_account = ?,
            source_version = ?, source_readable = ?
        WHERE message_id = ?
      `).run(newText, newRaw, newUpdateTime, newMentionsJson, newAccount, newSourceVersion, newSourceReadable, id);
      rebuildMessageFtsDb(this.db, id, newText);
      advanceSeq();
      const invalidated = beforeVersion !== newSourceVersion || beforeReadable !== (newSourceReadable !== 0);
      if (invalidated) {
        markMemoriesStaleBySourceDb(this.db, id, at);
        invalidateSummariesForMessageRowDb(this.db, row, at);
      }
      const updated = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
      return {
        updated: true,
        invalidated,
        sourceVersion: newSourceVersion,
        sourceReadable: newSourceReadable !== 0,
        message: mapMessage(updated),
      };
    });
  }

  // 网关回源 seq 状态回收后同步清空该消息的已应用序号，避免重新从 1 开始的合法回源被误判为旧响应。
  resetFetchSequence(messageId) {
    this.#assertOpen();
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    return this.#appliedFetchSeq.delete(id);
  }

  updateMessageContent(messageId, { contentText = null, rawContent = null, deleted = false, updateTime = null } = {}) {
    this.#assertOpen();
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    const text = typeof contentText === 'string' && contentText !== '' ? contentText : null;
    const raw = typeof rawContent === 'string' && rawContent !== '' ? rawContent : null;
    const nextUpdateTime = Number.isFinite(Number(updateTime)) && Number(updateTime) > 0 ? Math.trunc(Number(updateTime)) : null;
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
      if (!existing) return null;
      if (isTombstonedDb(this.db, id) || existing.deleted === 1 || existing.purged_at !== null) return null;
      const at = this.now();
      if (deleted) {
        this.db.prepare(`
          UPDATE messages
          SET content_text = NULL, raw_content = NULL, deleted = 1, purged_at = ?,
              update_time = COALESCE(?, update_time), source_version = ?, source_readable = 0
          WHERE message_id = ?
        `).run(at, nextUpdateTime, V_EMPTY, id);
        insertTombstoneDb(this.db, id, at);
        upsertProtectionDb(this.db, id, { deleted: true, purgedAt: at, recalled: true }, at);
        deleteMessageFtsDb(this.db, id);
        markMemoriesStaleBySourceDb(this.db, id, at);
        invalidateSummariesForMessageRowDb(this.db, existing, at);
        return this.getMessage(id);
      }
      const beforeVersion = computeStoredVersionFromRow(existing);
      const afterVersion = computeContentVersion(existing.msg_type, text, existing.mentions_json);
      this.db.prepare(`
        UPDATE messages
        SET content_text = ?, raw_content = ?, deleted = 0, purged_at = NULL,
            update_time = COALESCE(?, update_time), source_version = NULL, source_readable = 1
        WHERE message_id = ?
      `).run(text, raw, nextUpdateTime, id);
      rebuildMessageFtsDb(this.db, id, text);
      if (beforeVersion !== afterVersion || existing.source_readable === 0) {
        markMemoriesStaleBySourceDb(this.db, id, at);
        invalidateSummariesForMessageRowDb(this.db, existing, at);
      }
      return this.getMessage(id);
    });
  }

  purgeExpiredMessages(cutoff) {
    this.#assertOpen();
    const cutoffAt = Number(cutoff);
    if (!Number.isFinite(cutoffAt) || cutoffAt <= 0) throw new TypeError('cutoff 应为毫秒时间戳');
    return this.#transaction(() => {
      const rows = this.db.prepare(`
        SELECT * FROM messages
        WHERE deleted = 0 AND (content_text IS NOT NULL OR raw_content IS NOT NULL) AND created_at < ?
      `).all(Math.trunc(cutoffAt));
      const at = this.now();
      const update = this.db.prepare(`
        UPDATE messages
        SET content_text = NULL, raw_content = NULL, mentions_json = '[]', purged_at = ?
        WHERE message_id = ?
      `);
      for (const row of rows) {
        deleteMessageFtsDb(this.db, row.message_id);
        update.run(at, row.message_id);
        upsertProtectionDb(this.db, row.message_id, { deleted: false, purgedAt: at }, at);
        invalidateSummariesForMessageRowDb(this.db, row, at);
      }
      return rows.length;
    });
  }

  purgeAllContent({ now = this.now() } = {}) {
    this.#assertOpen();
    const at = Math.trunc(Number(now));
    if (!Number.isFinite(at)) throw new TypeError('now 应为毫秒时间戳');
    return this.#transaction(() => {
      const counts = {};
      counts.messages = this.db.prepare(`
        UPDATE messages
        SET content_text = NULL, raw_content = NULL, mentions_json = '[]', purged_at = COALESCE(purged_at, ?)
        WHERE content_text IS NOT NULL OR raw_content IS NOT NULL
      `).run(at).changes;
      counts.fts = this.db.prepare('DELETE FROM messages_fts').run().changes;
      counts.memories = this.db.prepare('DELETE FROM memories').run().changes;
      counts.summaries = this.db.prepare('DELETE FROM chat_summaries').run().changes;
      // 递增而非删除摘要输入代次：删除同事期间在途的摘要任务返回时仍会因代次不一致被条件提交拒绝，不能“复活”已清空内容。
      counts.summaryGenerations = this.db.prepare('UPDATE summary_generations SET generation = generation + 1, updated_at = ?').run(at).changes;
      counts.outbox = this.db.prepare('DELETE FROM outbox').run().changes;
      counts.agentOutbox = this.db.prepare('DELETE FROM agent_outbox').run().changes;
      counts.agentSessions = this.db.prepare('DELETE FROM agent_sessions').run().changes;
      counts.sessionProvenance = this.db.prepare('DELETE FROM session_provenance').run().changes;
      counts.chatWorkspaces = this.db.prepare('DELETE FROM chat_workspaces').run().changes;
      counts.chatModelState = this.db.prepare('DELETE FROM chat_model_state').run().changes;
      counts.gateDecisions = this.db.prepare('DELETE FROM gate_decisions').run().changes;
      counts.replySends = this.db.prepare('DELETE FROM reply_sends').run().changes;
      counts.replyGuardEvents = this.db.prepare('DELETE FROM reply_guard_events').run().changes;
      counts.pendingApprovals = this.db.prepare('DELETE FROM pending_approvals').run().changes;
      counts.questionRequests = this.db.prepare('DELETE FROM question_requests').run().changes;
      counts.pendingGroups = this.db.prepare('DELETE FROM pending_groups').run().changes;
      counts.seenEvents = this.db.prepare('DELETE FROM seen_events').run().changes;
      counts.replyRuns = this.db.prepare('DELETE FROM reply_runs').run().changes;
      counts.replyCards = this.db.prepare('DELETE FROM reply_cards').run().changes;
      counts.messageReactions = this.db.prepare('DELETE FROM message_reactions').run().changes;
      counts.chatWatermarks = this.db.prepare('DELETE FROM chat_watermarks').run().changes;
      counts.attachmentUploads = this.db.prepare('DELETE FROM attachment_uploads').run().changes;
      counts.attachmentReviews = this.db.prepare('DELETE FROM attachment_reviews').run().changes;
      counts.protectedMessages = this.db.prepare('DELETE FROM protected_messages').run().changes;
      counts.chatAuth = this.db.prepare('DELETE FROM chat_auth').run().changes;
      return counts;
    });
  }

  getChatSummary(chatId, threadKey = '') {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const key = canonicalThreadKey(typeof threadKey === 'string' ? threadKey : '');
    const row = this.db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_key = ?').get(id, key);
    if (!row || row.status !== 'active') return null;
    return mapChatSummary(row);
  }

  getChatSummaryState(chatId, threadKey = '') {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const key = canonicalThreadKey(typeof threadKey === 'string' ? threadKey : '');
    const at = this.now();
    return this.#transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO summary_generations(chat_id, thread_key, generation, updated_at)
        VALUES (?, ?, 0, ?)
      `).run(id, key, at);
      const generationRow = this.db.prepare(`
        SELECT generation FROM summary_generations WHERE chat_id = ? AND thread_key = ?
      `).get(id, key);
      const row = this.db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_key = ?').get(id, key);
      return {
        chatId: id,
        threadKey: key,
        generation: generationRow?.generation ?? 0,
        hasSummary: Boolean(row),
        rowExists: Boolean(row),
        version: row?.version ?? null,
        status: row?.status ?? null,
        summary: mapChatSummary(row),
      };
    });
  }

  saveChatSummary(entry) {
    this.#assertOpen();
    const normalized = normalizeChatSummaryEntry(entry);
    const at = this.now();
    return this.#transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO summary_generations(chat_id, thread_key, generation, updated_at)
        VALUES (?, ?, 0, ?)
      `).run(normalized.chatId, normalized.threadKey, at);
      return mapChatSummary(writeChatSummaryRow(this.db, normalized, at));
    });
  }

  saveChatSummaryIfCurrent(entry, expected = {}) {
    this.#assertOpen();
    const normalized = normalizeChatSummaryEntry(entry);
    const frozenSource = entry?.frozenState && typeof entry.frozenState === 'object' ? entry.frozenState : expected;
    const frozen = frozenSource && typeof frozenSource === 'object' ? frozenSource : {};
    const frozenGenerationRaw = frozen.generation
      ?? frozen.inputGeneration
      ?? entry?.expectedGeneration
      ?? entry?.expectedInputGeneration;
    const frozenGeneration = Number(frozenGenerationRaw);
    if (!Number.isInteger(frozenGeneration) || frozenGeneration < 0) {
      throw new TypeError('saveChatSummaryIfCurrent 缺少冻结的输入代次');
    }
    let frozenHasSummary = frozen.hasSummary ?? frozen.rowExists ?? entry?.expectedHasSummary;
    const frozenVersion = Object.prototype.hasOwnProperty.call(frozen, 'version')
      ? frozen.version
      : (entry?.expectedVersion ?? null);
    const frozenStatus = Object.prototype.hasOwnProperty.call(frozen, 'status')
      ? frozen.status
      : (entry?.expectedStatus ?? null);
    if (frozenHasSummary === undefined || frozenHasSummary === null) {
      frozenHasSummary = frozenVersion !== null || frozenStatus !== null;
    } else {
      frozenHasSummary = Boolean(frozenHasSummary);
    }
    const at = this.now();
    return this.#transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO summary_generations(chat_id, thread_key, generation, updated_at)
        VALUES (?, ?, 0, ?)
      `).run(normalized.chatId, normalized.threadKey, at);
      const generationRow = this.db.prepare(`
        SELECT generation FROM summary_generations WHERE chat_id = ? AND thread_key = ?
      `).get(normalized.chatId, normalized.threadKey);
      const currentGeneration = generationRow?.generation ?? 0;
      const row = this.db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_key = ?')
        .get(normalized.chatId, normalized.threadKey);
      if (currentGeneration !== frozenGeneration) return null;
      if (Boolean(row) !== frozenHasSummary) return null;
      if (row) {
        if (row.version !== frozenVersion || row.status !== frozenStatus) return null;
      } else if (frozenVersion !== null || frozenStatus !== null) {
        return null;
      }
      return mapChatSummary(writeChatSummaryRow(this.db, normalized, at));
    });
  }

  markChatSummaryStale(chatId, threadKey = null) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const at = this.now();
    return this.#transaction(() => {
      if (threadKey === null) {
        const scopes = listRegisteredSummaryScopesDb(this.db, id);
        const changes = this.db.prepare(`
          UPDATE chat_summaries SET status = 'stale', updated_at = ?
          WHERE chat_id = ? AND status IN ('active', 'pending_rebuild')
        `).run(at, id).changes;
        for (const key of scopes) bumpSummaryScopeDb(this.db, id, key, at);
        return changes;
      }
      const key = canonicalThreadKey(typeof threadKey === 'string' ? threadKey : '');
      const changes = this.db.prepare(`
        UPDATE chat_summaries SET status = 'stale', updated_at = ?
        WHERE chat_id = ? AND thread_key = ? AND status IN ('active', 'pending_rebuild')
      `).run(at, id, key).changes;
      bumpSummaryScopeDb(this.db, id, key, at);
      return changes;
    });
  }

  deleteChatSummary(chatId, threadKey = '') {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const key = canonicalThreadKey(typeof threadKey === 'string' ? threadKey : '');
    const at = this.now();
    return this.#transaction(() => {
      const hasGeneration = Boolean(this.db.prepare(`
        SELECT 1 AS hit FROM summary_generations WHERE chat_id = ? AND thread_key = ?
      `).get(id, key));
      const hasSummary = Boolean(this.db.prepare(`
        SELECT 1 AS hit FROM chat_summaries WHERE chat_id = ? AND thread_key = ?
      `).get(id, key));
      if (hasGeneration || hasSummary) bumpSummaryScopeDb(this.db, id, key, at);
      return this.db.prepare('DELETE FROM chat_summaries WHERE chat_id = ? AND thread_key = ?').run(id, key).changes > 0;
    });
  }

  deleteChatSummaries(chatId) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const at = this.now();
    return this.#transaction(() => {
      const scopes = listRegisteredSummaryScopesDb(this.db, id);
      for (const key of scopes) bumpSummaryScopeDb(this.db, id, key, at);
      return this.db.prepare('DELETE FROM chat_summaries WHERE chat_id = ?').run(id).changes;
    });
  }

  listChatSummaries(chatId = null, limit = 100) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 100), 1), 200);
    const rows = chatId === null
      ? this.db.prepare('SELECT * FROM chat_summaries ORDER BY updated_at DESC LIMIT ?').all(bounded)
      : this.db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? ORDER BY updated_at DESC LIMIT ?')
        .all(canonicalChatId(requireNonEmptyString(chatId, 'chatId')), bounded);
    return rows.map(mapChatSummary);
  }

  listMessagesForSummary(chatId, { threadKey = '', afterCreatedAt = null, afterMessageId = null, latest = false, limit = 200 } = {}) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 200), 1), 500);
    const conditions = [
      'm.chat_id = ?',
      'm.deleted = 0',
      'm.content_text IS NOT NULL',
      "TRIM(m.content_text) != ''",
    ];
    const params = [id];
    if (typeof threadKey === 'string' && threadKey !== '') {
      const canonicalThread = canonicalThreadKey(threadKey);
      conditions.push('(m.message_id = ? OR m.root_id = ? OR m.thread_id = ?)');
      params.push(canonicalThread, canonicalThread, canonicalThread);
    }
    const afterAt = Number.isFinite(Number(afterCreatedAt)) && afterCreatedAt !== null && afterCreatedAt !== undefined
      ? Math.trunc(Number(afterCreatedAt))
      : null;
    if (afterAt !== null) {
      const afterId = optionalString(afterMessageId) ? canonicalMessageId(afterMessageId) : '';
      conditions.push('(m.created_at > ? OR (m.created_at = ? AND m.message_id > ?))');
      params.push(afterAt, afterAt, afterId);
    }
    const rows = this.db.prepare(`
      ${OUTBOX_CLASSIFIED_CTE}
      SELECT m.* FROM messages m
      WHERE ${conditions.join(' AND ')}
        AND NOT EXISTS (
          SELECT 1 FROM seen_events ot
          WHERE ot.event_id = 'recall-tombstone:' || m.message_id AND ot.kind = 'recall_tombstone'
        )
        AND (
          NOT EXISTS (
            SELECT 1 FROM outbox_classified o WHERE o.provider_message_id = m.message_id
          )
          OR EXISTS (
            SELECT 1 FROM outbox_classified o
            WHERE o.provider_message_id = m.message_id AND ${visibleOutboxCondition('o')}
          )
        )
      ORDER BY m.created_at ${latest ? 'DESC' : 'ASC'}, m.message_id ${latest ? 'DESC' : 'ASC'}
      LIMIT ?
    `).all(...params, bounded);
    return latest ? rows.map(mapMessage).reverse() : rows.map(mapMessage);
  }

  createMemory(entry) {
    this.#assertOpen();
    const rawChatId = requireNonEmptyString(entry?.chatId, 'memory.chatId');
    const platform = optionalString(entry?.platform) ?? platformOfId(rawChatId) ?? 'feishu';
    const chatId = rawChatId === 'global' ? 'global' : canonicalChatId(rawChatId, platform);
    const content = normalizeMemoryContent(entry?.content);
    const kind = normalizeMemoryKind(entry?.kind);
    const status = normalizeMemoryStatus(entry?.status);
    let scope = entry?.scope === undefined ? 'colleague' : entry.scope;
    if (!MEMORY_SCOPES.has(scope)) throw new TypeError(`未知的记忆范围：${scope}`);
    let shareStatus = entry?.shareStatus === undefined ? 'none' : entry.shareStatus;
    if (!MEMORY_SHARE_STATUSES.has(shareStatus)) throw new TypeError(`未知的共享状态：${shareStatus}`);
    if (scope === 'shared') shareStatus = 'shared';
    if (shareStatus === 'shared') scope = 'shared';
    if (shareStatus === 'candidate' && scope !== 'colleague') {
      throw new TypeError('只有同事级记忆可以提名公开共享');
    }
    const createdBy = entry?.createdBy === 'admin' ? 'admin' : 'agent';
    const sourceMessageIds = normalizeSourceMessageIds(entry?.sourceMessageIds)
      .map((messageId) => canonicalMessageId(messageId, platform));
    const rawId = optionalString(entry?.id);
    const id = rawId ?? `mem_${randomUUID()}`;
    const now = this.now();
    this.db.prepare(`
      INSERT INTO memories(
        id, chat_id, platform, scope, share_status, kind, content, source_message_ids,
        created_by, status, created_at, updated_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      chatId,
      platform,
      scope,
      shareStatus,
      kind,
      content,
      JSON.stringify(sourceMessageIds),
      createdBy,
      status,
      now,
      now,
      null,
    );
    return this.getMemory(id);
  }

  getMemory(id) {
    this.#assertOpen();
    const memoryId = requireNonEmptyString(id, 'memory.id');
    return mapMemory(this.db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId));
  }

  updateMemory(id, patch = {}) {
    this.#assertOpen();
    const memoryId = requireNonEmptyString(id, 'memory.id');
    const existing = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId);
    if (!existing) return null;
    const input = patch !== null && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const content = 'content' in input ? normalizeMemoryContent(input.content) : existing.content;
    const kind = 'kind' in input ? normalizeMemoryKind(input.kind) : existing.kind;
    const status = 'status' in input ? normalizeMemoryStatus(input.status) : existing.status;
    let scope = 'scope' in input ? input.scope : existing.scope;
    if (!MEMORY_SCOPES.has(scope)) throw new TypeError(`未知的记忆范围：${scope}`);
    let shareStatus = 'shareStatus' in input ? input.shareStatus : existing.share_status;
    if (!MEMORY_SHARE_STATUSES.has(shareStatus)) throw new TypeError(`未知的共享状态：${shareStatus}`);
    if ('scope' in input && !('shareStatus' in input)) {
      if (scope === 'shared') shareStatus = 'shared';
      else if (existing.share_status === 'shared') shareStatus = 'none';
      else if (scope !== 'colleague' && shareStatus === 'candidate') shareStatus = 'none';
    }
    if (scope === 'shared') shareStatus = 'shared';
    if (shareStatus === 'shared') scope = 'shared';
    if (shareStatus === 'candidate' && scope !== 'colleague') {
      throw new TypeError('只有同事级记忆可以提名公开共享');
    }
    const sourceMessageIds = 'sourceMessageIds' in input
      ? normalizeSourceMessageIds(input.sourceMessageIds).map((messageId) => canonicalMessageId(messageId, existing.platform))
      : parseJsonArray(existing.source_message_ids);
    const nextChatId = typeof input.chatId === 'string' && input.chatId.trim() !== ''
      ? (input.chatId.trim() === 'global' ? 'global' : canonicalChatId(input.chatId.trim(), existing.platform))
      : existing.chat_id;
    this.db.prepare(`
      UPDATE memories
      SET chat_id = ?, scope = ?, share_status = ?, kind = ?, content = ?, source_message_ids = ?,
          status = ?, updated_at = ?
      WHERE id = ?
    `).run(
      nextChatId,
      scope,
      shareStatus,
      kind,
      content,
      JSON.stringify(sourceMessageIds),
      status,
      this.now(),
      memoryId,
    );
    return this.getMemory(memoryId);
  }

  deleteMemory(id) {
    this.#assertOpen();
    const memoryId = requireNonEmptyString(id, 'memory.id');
    return this.db.prepare('DELETE FROM memories WHERE id = ?').run(memoryId).changes > 0;
  }

  listMemories({ chatId = null, platform = null, scope = null, status = null, shareStatus = null, limit = 100 } = {}) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 100), 1), 200);
    const conditions = [];
    const params = [];
    if (chatId !== null) {
      conditions.push('chat_id = ?');
      const rawChatId = requireNonEmptyString(chatId, 'chatId');
      params.push(rawChatId === 'global' ? 'global' : canonicalChatId(rawChatId, platform ?? 'feishu'));
    }
    if (platform !== null) {
      conditions.push('platform = ?');
      params.push(requireNonEmptyString(platform, 'platform'));
    }
    if (scope !== null) {
      if (!MEMORY_SCOPES.has(scope)) throw new TypeError(`未知的记忆范围：${scope}`);
      conditions.push('scope = ?');
      params.push(scope);
    }
    if (status !== null) {
      if (!MEMORY_STATUSES.has(status)) throw new TypeError(`未知的记忆状态：${status}`);
      conditions.push('status = ?');
      params.push(status);
    }
    if (shareStatus !== null) {
      if (!MEMORY_SHARE_STATUSES.has(shareStatus)) throw new TypeError(`未知的共享状态：${shareStatus}`);
      conditions.push('share_status = ?');
      params.push(shareStatus);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db.prepare(`
      SELECT * FROM memories ${where}
      ORDER BY updated_at DESC, created_at DESC, id ASC
      LIMIT ?
    `).all(...params, bounded).map(mapMemory);
  }

  searchMemories({ chatId, platform = 'feishu', terms, limit = 10, includeCrossChat = true } = {}) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'), platform);
    const platformId = requireNonEmptyString(platform, 'platform');
    const normalized = [];
    for (const value of Array.isArray(terms) ? terms : []) {
      if (typeof value !== 'string') continue;
      const term = value.trim().toLowerCase();
      if (term !== '' && !normalized.includes(term)) normalized.push(term);
    }
    if (normalized.length === 0) return [];
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 50);
    const rows = includeCrossChat
      ? this.db.prepare(`
        SELECT * FROM memories
        WHERE status = 'active' AND (
          scope IN ('colleague', 'shared') OR (scope = 'local' AND chat_id = ? AND platform = ?)
        )
      `).all(id, platformId)
      : this.db.prepare(`
        SELECT * FROM memories
        WHERE status = 'active' AND chat_id = ? AND platform = ?
      `).all(id, platformId);
    return rows
      .map(mapMemory)
      .map((memory) => ({ memory, score: memoryScore(memory.content, normalized) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => (
        right.score - left.score
        || (right.memory.updatedAt ?? 0) - (left.memory.updatedAt ?? 0)
        || left.memory.id.localeCompare(right.memory.id)
      ))
      .slice(0, bounded)
      .map((entry) => entry.memory);
  }

  markMemoriesStaleBySource(messageId) {
    this.#assertOpen();
    const id = canonicalMessageId(requireNonEmptyString(messageId, 'messageId'));
    return this.#transaction(() => {
      return markMemoriesStaleBySourceDb(this.db, id, this.now());
    });
  }

  promoteMemory(id) {
    this.#assertOpen();
    const memoryId = requireNonEmptyString(id, 'memory.id');
    const existing = this.db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(memoryId);
    if (!existing) return null;
    this.db.prepare(`
      UPDATE memories SET scope = 'shared', share_status = 'shared', updated_at = ?
      WHERE id = ?
    `).run(this.now(), memoryId);
    return this.getMemory(memoryId);
  }

  rejectMemoryCandidate(id) {
    this.#assertOpen();
    const memoryId = requireNonEmptyString(id, 'memory.id');
    const existing = this.db.prepare("SELECT * FROM memories WHERE id = ? AND share_status = 'candidate'").get(memoryId);
    if (!existing) return null;
    this.db.prepare(`
      UPDATE memories SET share_status = 'none', updated_at = ?
      WHERE id = ?
    `).run(this.now(), memoryId);
    return this.getMemory(memoryId);
  }

  demoteMemory(id) {
    this.#assertOpen();
    const memoryId = requireNonEmptyString(id, 'memory.id');
    const existing = this.db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(memoryId);
    if (!existing) return null;
    this.db.prepare(`
      UPDATE memories SET scope = 'colleague', share_status = 'none', updated_at = ?
      WHERE id = ?
    `).run(this.now(), memoryId);
    return this.getMemory(memoryId);
  }

  clearChatMemory(chatId) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    return this.#transaction(() => {
      const at = this.now();
      const scopes = listRegisteredSummaryScopesDb(this.db, id);
      for (const key of scopes) bumpSummaryScopeDb(this.db, id, key, at);
      const memories = this.db.prepare("DELETE FROM memories WHERE chat_id = ? AND scope IN ('local', 'colleague')").run(id).changes;
      const summaries = this.db.prepare('DELETE FROM chat_summaries WHERE chat_id = ?').run(id).changes;
      return { memories, summaries };
    });
  }

  getChatType(chatId) {
    this.#assertOpen();
    const id = canonicalChatId(requireNonEmptyString(chatId, 'chatId'));
    const row = this.db.prepare(`
      SELECT chat_type FROM messages WHERE chat_id = ?
      ORDER BY created_at DESC, received_at DESC LIMIT 1
    `).get(id);
    return typeof row?.chat_type === 'string' ? row.chat_type : '';
  }

  searchChatSummaries({ terms = [], limit = 10, chatId = null } = {}) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 50);
    const rows = chatId === null
      ? this.db.prepare("SELECT * FROM chat_summaries WHERE status = 'active' ORDER BY updated_at DESC LIMIT 300").all()
      : this.db.prepare("SELECT * FROM chat_summaries WHERE status = 'active' AND chat_id = ? ORDER BY updated_at DESC LIMIT 300")
        .all(canonicalChatId(requireNonEmptyString(chatId, 'chatId')));
    const normalized = [];
    for (const value of Array.isArray(terms) ? terms : []) {
      if (typeof value !== 'string') continue;
      const term = value.trim().toLowerCase();
      if (term !== '' && !normalized.includes(term)) normalized.push(term);
    }
    const mapped = rows.map((row) => ({
      ...mapChatSummary(row),
      chatType: this.getChatType(row.chat_id),
    }));
    if (normalized.length === 0) return mapped.slice(0, bounded);
    return mapped
      .map((summary) => ({ summary, score: memoryScore(summary.summary, normalized) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => (
        right.score - left.score
        || (right.summary.updatedAt ?? 0) - (left.summary.updatedAt ?? 0)
      ))
      .slice(0, bounded)
      .map((entry) => entry.summary);
  }
}
