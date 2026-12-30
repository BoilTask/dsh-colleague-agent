import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 14;
const SESSION_PROVENANCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_PROVENANCE_MAX_PATHS = 200;
const SESSION_PROVENANCE_MAX_WINDOWS = 8;
const SESSION_PROVENANCE_MAX_REASONS = 6;
const OUTBOX_STATUSES = new Set(['pending', 'sending', 'sent', 'failed', 'unknown']);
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
  purged_at INTEGER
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
  updated_at INTEGER NOT NULL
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

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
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

function migrate(db, dbPath) {
  const row = db.prepare('PRAGMA user_version').get();
  const version = Number(row?.user_version ?? 0);
  if (version > SCHEMA_VERSION) {
    throw new Error(`数据库版本 ${version} 高于支持的版本 ${SCHEMA_VERSION}：${dbPath}`);
  }
  if (version === SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA_SQL);
    if (version < 3) {
      const columns = db.prepare('PRAGMA table_info(pending_groups)').all().map((row) => row.name);
      if (!columns.includes('added_by')) {
        db.exec('ALTER TABLE pending_groups ADD COLUMN added_by TEXT');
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
    if (!messageColumns.includes('purged_at')) {
      db.exec('ALTER TABLE messages ADD COLUMN purged_at INTEGER');
    }
    if (!messageColumns.includes('update_time')) {
      db.exec('ALTER TABLE messages ADD COLUMN update_time INTEGER');
    }
    if (!messageColumns.includes('mentioned_account')) {
      db.exec('ALTER TABLE messages ADD COLUMN mentioned_account INTEGER NOT NULL DEFAULT 0');
    }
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
    const messageId = requireNonEmptyString(message?.messageId, 'message.messageId');
    const chatId = requireNonEmptyString(message?.chatId, 'message.chatId');
    const senderId = requireNonEmptyString(message?.senderId, 'message.senderId');
    const msgType = requireNonEmptyString(message?.msgType, 'message.msgType');
    const chatType = requireNonEmptyString(message?.chatType, 'message.chatType');
    const senderType = requireNonEmptyString(message?.senderType, 'message.senderType');
    const createdAt = Number(message?.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= 0) throw new TypeError('message.createdAt 应为毫秒时间戳');
    const eventId = optionalString(message.eventId);
    const receivedAt = this.now();

    return this.#transaction(() => {
      if (eventId) {
        const seen = this.db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?').get(eventId);
        if (seen) return { inserted: false, reason: 'duplicate_event' };
      }
      const existing = this.db.prepare('SELECT 1 AS hit FROM messages WHERE message_id = ?').get(messageId);
      if (existing) {
        if (eventId) {
          this.db.prepare('INSERT OR IGNORE INTO seen_events(event_id, kind, message_id, received_at) VALUES (?, ?, ?, ?)')
            .run(eventId, 'message', messageId, receivedAt);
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
      this.db.prepare(`
        INSERT INTO messages(
          message_id, chat_id, chat_type, thread_id, root_id, parent_id,
          sender_id, sender_type, sender_name, msg_type, content_text, raw_content, update_time,
          mentions_json, mentioned_account, created_at, received_at, deleted, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        messageId,
        chatId,
        chatType,
        optionalString(message.threadId),
        optionalString(message.rootId),
        optionalString(message.parentId),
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
        typeof message.source === 'string' && message.source !== '' ? message.source : 'event',
      );
      if (contentText) {
        this.db.prepare('INSERT INTO messages_fts(message_id, content) VALUES (?, ?)')
          .run(messageId, contentText);
      }
      return { inserted: true };
    });
  }

  recordSimpleEvent({ eventId, kind, messageId = null }) {
    const id = requireNonEmptyString(eventId, 'eventId');
    const eventKind = requireNonEmptyString(kind, 'kind');
    return this.#transaction(() => {
      const seen = this.db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?').get(id);
      if (seen) return false;
      this.db.prepare('INSERT INTO seen_events(event_id, kind, message_id, received_at) VALUES (?, ?, ?, ?)')
        .run(id, eventKind, optionalString(messageId), this.now());
      return true;
    });
  }

  recordGateDecision(decision) {
    this.#assertOpen();
    const chatId = requireNonEmptyString(decision?.chatId, 'gateDecision.chatId');
    const messageIds = Array.isArray(decision?.messageIds)
      ? decision.messageIds.filter((id) => typeof id === 'string' && id !== '')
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
        .all(requireNonEmptyString(chatId, 'chatId'), bounded);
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
    const id = requireNonEmptyString(messageId, 'messageId');
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT 1 AS hit FROM messages WHERE message_id = ?').get(id);
      if (!existing) return false;
      this.db.prepare(`
        UPDATE messages
        SET deleted = 1, content_text = NULL, raw_content = NULL, purged_at = COALESCE(purged_at, ?)
        WHERE message_id = ?
      `).run(this.now(), id);
      this.db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(id);
      return true;
    });
  }

  getMessage(messageId) {
    this.#assertOpen();
    return mapMessage(this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId));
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
    const id = requireNonEmptyString(chatId, 'chatId');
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
    const id = requireNonEmptyString(chatId, 'chatId');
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
    const id = requireNonEmptyString(chatId, 'chatId');
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 50);
    const keys = [threadId, rootId].filter((value) => typeof value === 'string' && value !== '');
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
    const id = requireNonEmptyString(eventId, 'eventId');
    return Boolean(this.db.prepare('SELECT 1 AS hit FROM seen_events WHERE event_id = ?').get(id));
  }

  recordPendingGroup(chatId, { addedBy = null } = {}) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    const at = this.now();
    this.db.prepare(`
      INSERT INTO pending_groups(chat_id, first_seen_at, last_seen_at, added_by)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        last_seen_at = excluded.last_seen_at,
        added_by = COALESCE(excluded.added_by, pending_groups.added_by)
    `).run(id, at, at, optionalString(addedBy));
  }

  getPendingGroup(chatId) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    const row = this.db.prepare(`
      SELECT chat_id, added_by, first_seen_at, last_seen_at
      FROM pending_groups WHERE chat_id = ?
    `).get(id);
    if (!row) return null;
    return {
      chatId: row.chat_id,
      addedBy: row.added_by ?? null,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  deletePendingGroup(chatId) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    return this.db.prepare('DELETE FROM pending_groups WHERE chat_id = ?').run(id).changes > 0;
  }

  listPendingGroups(limit = 50) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 50), 1), 200);
    return this.db.prepare(`
      SELECT chat_id, added_by, first_seen_at, last_seen_at
      FROM pending_groups
      ORDER BY last_seen_at DESC
      LIMIT ?
    `).all(bounded).map((row) => ({
      chatId: row.chat_id,
      addedBy: row.added_by ?? null,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
    }));
  }

  createOutboxIntent({ dedupeKey, chatId, replyToMessageId = null, text }) {
    const key = requireNonEmptyString(dedupeKey, 'dedupeKey');
    const targetChatId = requireNonEmptyString(chatId, 'chatId');
    const body = requireNonEmptyString(text, 'text');
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(key);
      if (existing) return { created: false, entry: mapOutbox(existing) };
      const at = this.now();
      const result = this.db.prepare(`
        INSERT INTO outbox(dedupe_key, chat_id, reply_to_message_id, text, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)
      `).run(key, targetChatId, optionalString(replyToMessageId), body, at, at);
      const entry = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(Number(result.lastInsertRowid));
      return { created: true, entry: mapOutbox(entry) };
    });
  }

  getOutbox(id) {
    this.#assertOpen();
    return mapOutbox(this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id));
  }

  updateOutboxStatus(id, status, { providerMessageId = null, error = null, text = null } = {}) {
    this.#assertOpen();
    if (!OUTBOX_STATUSES.has(status)) throw new TypeError(`未知的出站状态：${status}`);
    const at = this.now();
    const attempt = status === 'sending' ? 1 : 0;
    const result = this.db.prepare(`
      UPDATE outbox
      SET status = ?, attempt = attempt + ?, provider_message_id = COALESCE(?, provider_message_id),
          text = COALESCE(?, text), last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(status, attempt, providerMessageId, text, error, at, id);
    if (result.changes === 0) throw new Error(`找不到出站记录 ${id}`);
    return this.getOutbox(id);
  }

  listOutbox(limit = 20) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
    return this.db.prepare('SELECT * FROM outbox ORDER BY id DESC LIMIT ?').all(bounded).map(mapOutbox);
  }

  listSentOutbox(chatId, limit = 50) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 50), 1), 200);
    return this.db.prepare(`
      SELECT * FROM outbox
      WHERE chat_id = ? AND status = 'sent' AND text IS NOT NULL AND TRIM(text) != ''
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `).all(id, bounded).map(mapOutbox).reverse();
  }

  createAgentOutboxIntent({ dedupeKey, chatId, msgType, content, attribution = null, origin = null }) {
    const key = requireNonEmptyString(dedupeKey, 'dedupeKey');
    const targetChatId = requireNonEmptyString(chatId, 'chatId');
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
    const result = this.db.prepare(`
      UPDATE agent_outbox
      SET status = ?, attempt = attempt + ?, provider_message_id = COALESCE(?, provider_message_id),
          last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(status, attempt, providerMessageId, error, at, id);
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
    const key = requireNonEmptyString(sessionKey, 'sessionKey');
    const row = this.db.prepare('SELECT session_id FROM agent_sessions WHERE session_key = ?').get(key);
    return typeof row?.session_id === 'string' && row.session_id !== '' ? row.session_id : null;
  }

  setAgentSession(sessionKey, sessionId) {
    this.#assertOpen();
    const key = requireNonEmptyString(sessionKey, 'sessionKey');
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
    const key = requireNonEmptyString(sessionKey, 'sessionKey');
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
    const chat = requireNonEmptyString(chatId, 'chatId');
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
    const chat = requireNonEmptyString(chatId, 'chatId');
    const base = `${colleague}:${chat}`;
    const rows = this.db.prepare(`
      SELECT session_key FROM agent_sessions WHERE session_key = ? OR session_key LIKE ? ESCAPE '\\'
    `).all(base, `${escapeLike(base)}:%`);
    const thread = typeof threadKey === 'string' ? threadKey : '';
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
    const key = requireNonEmptyString(chatKey, 'chatKey');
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
    const key = requireNonEmptyString(chatKey, 'chatKey');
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
    const key = requireNonEmptyString(chatKey, 'chatKey');
    return this.db.prepare('DELETE FROM chat_workspaces WHERE chat_key = ?').run(key).changes > 0;
  }

  clearColleagueChatWorkspaces(colleagueId) {
    this.#assertOpen();
    const prefix = requireNonEmptyString(colleagueId, 'colleagueId');
    return this.db.prepare('DELETE FROM chat_workspaces WHERE chat_key LIKE ?').run(`${prefix}:%`).changes;
  }

  recordReplySent(colleagueId, chatId, sentAt = this.now()) {
    this.#assertOpen();
    const colleague = requireNonEmptyString(colleagueId, 'colleagueId');
    const chat = requireNonEmptyString(chatId, 'chatId');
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
    const chat = requireNonEmptyString(chatId, 'chatId');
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
    const chatId = requireNonEmptyString(event?.chatId, 'guardEvent.chatId');
    const reason = requireNonEmptyString(event?.reason, 'guardEvent.reason');
    const action = requireNonEmptyString(event?.action, 'guardEvent.action');
    const messageIds = Array.isArray(event?.messageIds)
      ? event.messageIds.filter((id) => typeof id === 'string' && id !== '')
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
        .all(requireNonEmptyString(chatId, 'chatId'), bounded);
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
    const chatId = requireNonEmptyString(entry?.chatId, 'approval.chatId');
    const createdAt = Number(entry?.createdAt);
    const expiresAt = Number(entry?.expiresAt);
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) throw new TypeError('审批时间应为毫秒时间戳');
    const payload = {
      id,
      code: typeof entry.code === 'string' ? entry.code : '',
      colleagueId,
      colleagueLabel: typeof entry.colleagueLabel === 'string' ? entry.colleagueLabel : '',
      chatId,
      replyToMessageId: typeof entry.replyToMessageId === 'string' ? entry.replyToMessageId : '',
      replyInThread: entry.replyInThread === true,
      requesterName: typeof entry.requesterName === 'string' ? entry.requesterName : '',
      toolName: typeof entry.toolName === 'string' ? entry.toolName : '',
      argsSummary: typeof entry.argsSummary === 'string' ? entry.argsSummary : '',
      reason: typeof entry.reason === 'string' ? entry.reason : '',
      authorizedIds: entry.authorizedIds instanceof Set ? [...entry.authorizedIds] : (Array.isArray(entry.authorizedIds) ? entry.authorizedIds : []),
      authorizedPeople: Array.isArray(entry.authorizedPeople) ? entry.authorizedPeople : [],
      createdAt: Math.trunc(createdAt),
      expiresAt: Math.trunc(expiresAt),
      messageId: typeof entry.messageId === 'string' && entry.messageId !== '' ? entry.messageId : null,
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

  listChatMessages(chatId, { before = null, after = null, limit = 20 } = {}) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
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
      if (typeof id === 'string' && id.trim() !== '' && !unique.includes(id.trim())) unique.push(id.trim());
    }
    if (unique.length === 0) return [];
    const bounded = unique.slice(0, 100);
    const placeholders = bounded.map(() => '?').join(', ');
    const params = [...bounded];
    let chatFilter = '';
    if (typeof chatId === 'string' && chatId !== '') {
      chatFilter = ' AND chat_id = ?';
      params.push(chatId);
    }
    return this.db.prepare(`SELECT * FROM messages WHERE message_id IN (${placeholders})${chatFilter}`)
      .all(...params)
      .map(mapMessage);
  }

  updateMessageContent(messageId, { contentText = null, rawContent = null, deleted = false, updateTime = null } = {}) {
    this.#assertOpen();
    const id = requireNonEmptyString(messageId, 'messageId');
    const text = typeof contentText === 'string' && contentText !== '' ? contentText : null;
    const raw = typeof rawContent === 'string' && rawContent !== '' ? rawContent : null;
    const nextUpdateTime = Number.isFinite(Number(updateTime)) && Number(updateTime) > 0 ? Math.trunc(Number(updateTime)) : null;
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT 1 AS hit FROM messages WHERE message_id = ?').get(id);
      if (!existing) return null;
      this.db.prepare(`
        UPDATE messages
        SET content_text = ?, raw_content = ?, deleted = ?, purged_at = ?, update_time = COALESCE(?, update_time)
        WHERE message_id = ?
      `).run(text, raw, deleted ? 1 : 0, text === null && raw === null ? this.now() : null, nextUpdateTime, id);
      this.db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(id);
      if (!deleted && text !== null) {
        this.db.prepare('INSERT INTO messages_fts(message_id, content) VALUES (?, ?)').run(id, text);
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
        SELECT message_id FROM messages
        WHERE deleted = 0 AND (content_text IS NOT NULL OR raw_content IS NOT NULL) AND created_at < ?
      `).all(Math.trunc(cutoffAt));
      const at = this.now();
      const update = this.db.prepare(`
        UPDATE messages
        SET content_text = NULL, raw_content = NULL, purged_at = ?
        WHERE message_id = ?
      `);
      const deleteFts = this.db.prepare('DELETE FROM messages_fts WHERE message_id = ?');
      for (const row of rows) {
        deleteFts.run(row.message_id);
        update.run(at, row.message_id);
      }
      return rows.length;
    });
  }

  getChatSummary(chatId, threadKey = '') {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    const key = typeof threadKey === 'string' ? threadKey : '';
    return mapChatSummary(this.db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_key = ?').get(id, key));
  }

  saveChatSummary(entry) {
    this.#assertOpen();
    const chatId = requireNonEmptyString(entry?.chatId, 'summary.chatId');
    const threadKey = typeof entry?.threadKey === 'string' ? entry.threadKey : '';
    const summary = requireNonEmptyString(entry?.summary, 'summary.summary');
    if ([...summary].length > 8000) throw new TypeError('summary.summary 不能超过 8000 字');
    const status = entry?.status === undefined ? 'active' : entry.status;
    if (!SUMMARY_STATUSES.has(status)) throw new TypeError(`未知的摘要状态：${status}`);
    const coveredUntilMessageId = optionalString(entry?.coveredUntilMessageId);
    const coveredUntilCreatedAt = Number.isFinite(Number(entry?.coveredUntilCreatedAt))
      && entry?.coveredUntilCreatedAt !== null
      && entry?.coveredUntilCreatedAt !== undefined
      ? Math.trunc(Number(entry.coveredUntilCreatedAt))
      : null;
    const coveredCount = Math.max(0, Math.trunc(Number(entry?.coveredCount) || 0));
    const lastError = typeof entry?.lastError === 'string' && entry.lastError.trim() !== ''
      ? entry.lastError.replace(/\s+/g, ' ').trim().slice(0, 500)
      : null;
    return this.#transaction(() => {
      const now = this.now();
      const existing = this.db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_key = ?').get(chatId, threadKey);
      const version = existing ? existing.version + 1 : 1;
      const createdAt = existing ? existing.created_at : now;
      this.db.prepare(`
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
        chatId,
        threadKey,
        summary,
        version,
        coveredUntilMessageId,
        coveredUntilCreatedAt,
        coveredCount,
        status,
        lastError,
        createdAt,
        now,
      );
      return this.getChatSummary(chatId, threadKey);
    });
  }

  markChatSummaryStale(chatId, threadKey = null) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    const now = this.now();
    if (threadKey === null) {
      return this.db.prepare(`
        UPDATE chat_summaries SET status = 'stale', updated_at = ?
        WHERE chat_id = ? AND status IN ('active', 'pending_rebuild')
      `).run(now, id).changes;
    }
    const key = typeof threadKey === 'string' ? threadKey : '';
    return this.db.prepare(`
      UPDATE chat_summaries SET status = 'stale', updated_at = ?
      WHERE chat_id = ? AND thread_key = ? AND status IN ('active', 'pending_rebuild')
    `).run(now, id, key).changes;
  }

  deleteChatSummary(chatId, threadKey = '') {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    const key = typeof threadKey === 'string' ? threadKey : '';
    return this.db.prepare('DELETE FROM chat_summaries WHERE chat_id = ? AND thread_key = ?').run(id, key).changes > 0;
  }

  deleteChatSummaries(chatId) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    return this.db.prepare('DELETE FROM chat_summaries WHERE chat_id = ?').run(id).changes;
  }

  listChatSummaries(chatId = null, limit = 100) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 100), 1), 200);
    const rows = chatId === null
      ? this.db.prepare('SELECT * FROM chat_summaries ORDER BY updated_at DESC LIMIT ?').all(bounded)
      : this.db.prepare('SELECT * FROM chat_summaries WHERE chat_id = ? ORDER BY updated_at DESC LIMIT ?')
        .all(requireNonEmptyString(chatId, 'chatId'), bounded);
    return rows.map(mapChatSummary);
  }

  listMessagesForSummary(chatId, { threadKey = '', afterCreatedAt = null, afterMessageId = null, latest = false, limit = 200 } = {}) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 200), 1), 500);
    const conditions = [
      'chat_id = ?',
      'deleted = 0',
      'content_text IS NOT NULL',
      "TRIM(content_text) != ''",
    ];
    const params = [id];
    if (typeof threadKey === 'string' && threadKey !== '') {
      conditions.push('(message_id = ? OR root_id = ? OR thread_id = ?)');
      params.push(threadKey, threadKey, threadKey);
    }
    const afterAt = Number.isFinite(Number(afterCreatedAt)) && afterCreatedAt !== null && afterCreatedAt !== undefined
      ? Math.trunc(Number(afterCreatedAt))
      : null;
    if (afterAt !== null) {
      const afterId = optionalString(afterMessageId) ?? '';
      conditions.push('(created_at > ? OR (created_at = ? AND message_id > ?))');
      params.push(afterAt, afterAt, afterId);
    }
    const rows = this.db.prepare(`
      SELECT * FROM messages
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at ${latest ? 'DESC' : 'ASC'}, message_id ${latest ? 'DESC' : 'ASC'}
      LIMIT ?
    `).all(...params, bounded);
    return latest ? rows.map(mapMessage).reverse() : rows.map(mapMessage);
  }

  createMemory(entry) {
    this.#assertOpen();
    const chatId = requireNonEmptyString(entry?.chatId, 'memory.chatId');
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
    const sourceMessageIds = normalizeSourceMessageIds(entry?.sourceMessageIds);
    const rawId = optionalString(entry?.id);
    const id = rawId ?? `mem_${randomUUID()}`;
    const now = this.now();
    this.db.prepare(`
      INSERT INTO memories(
        id, chat_id, scope, share_status, kind, content, source_message_ids,
        created_by, status, created_at, updated_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      chatId,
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
      ? normalizeSourceMessageIds(input.sourceMessageIds)
      : parseJsonArray(existing.source_message_ids);
    this.db.prepare(`
      UPDATE memories
      SET chat_id = ?, scope = ?, share_status = ?, kind = ?, content = ?, source_message_ids = ?,
          status = ?, updated_at = ?
      WHERE id = ?
    `).run(
      typeof input.chatId === 'string' && input.chatId.trim() !== '' ? input.chatId.trim() : existing.chat_id,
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

  listMemories({ chatId = null, scope = null, status = null, shareStatus = null, limit = 100 } = {}) {
    this.#assertOpen();
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 100), 1), 200);
    const conditions = [];
    const params = [];
    if (chatId !== null) {
      conditions.push('chat_id = ?');
      params.push(requireNonEmptyString(chatId, 'chatId'));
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

  searchMemories({ chatId, terms, limit = 10, includeCrossChat = true } = {}) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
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
          scope IN ('colleague', 'shared') OR (scope = 'local' AND chat_id = ?)
        )
      `).all(id)
      : this.db.prepare(`
        SELECT * FROM memories
        WHERE status = 'active' AND chat_id = ?
      `).all(id);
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
    const id = requireNonEmptyString(messageId, 'messageId');
    return this.#transaction(() => {
      const rows = this.db.prepare(`
        SELECT * FROM memories
        WHERE status = 'active' AND source_message_ids LIKE ? ESCAPE '\\'
      `).all(`%${escapeLike(id)}%`);
      const update = this.db.prepare("UPDATE memories SET status = 'stale', updated_at = ? WHERE id = ?");
      const now = this.now();
      let changed = 0;
      for (const row of rows) {
        const sources = parseJsonArray(row.source_message_ids);
        if (!sources.includes(id)) continue;
        update.run(now, row.id);
        changed += 1;
      }
      return changed;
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
    const id = requireNonEmptyString(chatId, 'chatId');
    return this.#transaction(() => {
      const memories = this.db.prepare("DELETE FROM memories WHERE chat_id = ? AND scope IN ('local', 'colleague')").run(id).changes;
      const summaries = this.db.prepare('DELETE FROM chat_summaries WHERE chat_id = ?').run(id).changes;
      return { memories, summaries };
    });
  }

  getChatType(chatId) {
    this.#assertOpen();
    const id = requireNonEmptyString(chatId, 'chatId');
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
        .all(requireNonEmptyString(chatId, 'chatId'));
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
