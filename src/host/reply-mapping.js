import { randomUUID } from 'node:crypto';

export const CARD_CONTINUATION_TTL_MS = 24 * 60 * 60 * 1000;
export const REPLY_MAPPING_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const RUN_ACTIVE_STATES = ['queued', 'preparing', 'running', 'finalizing'];
const RUN_COLUMNS = [
  'id', 'colleague_id', 'chat_id', 'chat_type', 'thread_key', 'trigger_message_id', 'trigger_message_ids_json',
  'reply_to_message_id', 'state', 'session_id', 'request_excerpt', 'answer_excerpt', 'card_row_id', 'attempt', 'retry_of',
  'continued_from_run_id', 'continuation_claimed_by', 'continuation_claimed_at', 'continuation_kind', 'delivery_unknown',
  'planned_parts', 'heartbeat_at', 'started_at', 'updated_at', 'finished_at', 'interrupt_reason', 'last_error', 'retention_until',
  'owner_id', 'claim_token', 'lease_until',
  'stop_requested_at', 'stop_reason',
];
const CARD_COLUMNS = [
  'id', 'dedupe_key', 'run_id', 'colleague_id', 'chat_id', 'chat_type', 'thread_key', 'trigger_message_id',
  'reply_to_message_id', 'session_id', 'mode', 'kind', 'part_index', 'sub_index', 'card_message_id', 'cardkit_card_id',
  'cardkit_sequence', 'streaming_closed',
  'message_state', 'state', 'final_write_state', 'final_unknown_seen', 'progress_sealed', 'answer_exposure',
  'write_state', 'write_uncertain', 'write_token', 'write_kind', 'continued_from_card_id', 'continued_from_run_id',
  'request_excerpt', 'answer_excerpt', 'last_error', 'interrupted_at', 'continuation_until', 'retention_until',
  'created_at', 'updated_at', 'finished_at',
];

const RUN_PATCH_COLUMNS = {
  state: 'state',
  sessionId: 'session_id',
  answerExcerpt: 'answer_excerpt',
  cardRowId: 'card_row_id',
  continuedFromRunId: 'continued_from_run_id',
  continuationKind: 'continuation_kind',
  deliveryUnknown: 'delivery_unknown',
  plannedParts: 'planned_parts',
  heartbeatAt: 'heartbeat_at',
  finishedAt: 'finished_at',
  interruptReason: 'interrupt_reason',
  lastError: 'last_error',
  retentionUntil: 'retention_until',
  stopRequestedAt: 'stop_requested_at',
  stopReason: 'stop_reason',
};

const CARD_PATCH_COLUMNS = {
  cardMessageId: 'card_message_id',
  cardkitCardId: 'cardkit_card_id',
  cardkitSequence: 'cardkit_sequence',
  streamingClosed: 'streaming_closed',
  messageState: 'message_state',
  state: 'state',
  finalWriteState: 'final_write_state',
  finalUnknownSeen: 'final_unknown_seen',
  progressSealed: 'progress_sealed',
  answerExposure: 'answer_exposure',
  writeState: 'write_state',
  writeUncertain: 'write_uncertain',
  writeToken: 'write_token',
  writeKind: 'write_kind',
  continuedFromCardId: 'continued_from_card_id',
  continuedFromRunId: 'continued_from_run_id',
  threadKey: 'thread_key',
  sessionId: 'session_id',
  answerExcerpt: 'answer_excerpt',
  lastError: 'last_error',
  interruptedAt: 'interrupted_at',
  continuationUntil: 'continuation_until',
  retentionUntil: 'retention_until',
  finishedAt: 'finished_at',
};

function clip(value, max = 500) {
  if (typeof value !== 'string') return value ?? null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  return [...text].slice(0, max).join('');
}

function boolInt(value) {
  return value === true || value === 1 ? 1 : 0;
}

function mapRun(row) {
  if (!row) return null;
  let triggerMessageIds = [];
  try {
    const parsed = JSON.parse(row.trigger_message_ids_json ?? '[]');
    if (Array.isArray(parsed)) triggerMessageIds = parsed.filter((item) => typeof item === 'string');
  } catch {
    triggerMessageIds = [];
  }
  return {
    id: row.id,
    colleagueId: row.colleague_id,
    chatId: row.chat_id,
    chatType: row.chat_type,
    threadKey: row.thread_key,
    triggerMessageId: row.trigger_message_id,
    triggerMessageIds,
    replyToMessageId: row.reply_to_message_id ?? null,
    state: row.state,
    sessionId: row.session_id ?? null,
    requestExcerpt: row.request_excerpt ?? null,
    answerExcerpt: row.answer_excerpt ?? null,
    cardRowId: row.card_row_id ?? null,
    attempt: row.attempt,
    retryOf: row.retry_of ?? null,
    continuedFromRunId: row.continued_from_run_id ?? null,
    continuationClaimedBy: row.continuation_claimed_by ?? null,
    continuationClaimedAt: row.continuation_claimed_at ?? null,
    continuationKind: row.continuation_kind ?? null,
    deliveryUnknown: row.delivery_unknown === 1,
    plannedParts: row.planned_parts ?? 0,
    heartbeatAt: row.heartbeat_at ?? null,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at ?? null,
    interruptReason: row.interrupt_reason ?? null,
    lastError: row.last_error ?? null,
    retentionUntil: row.retention_until ?? null,
    ownerId: row.owner_id ?? null,
    claimToken: row.claim_token ?? null,
    leaseUntil: row.lease_until ?? null,
    stopRequestedAt: row.stop_requested_at ?? null,
    stopReason: row.stop_reason ?? null,
  };
}

function mapCard(row) {
  if (!row) return null;
  const card = {
    id: row.id,
    dedupeKey: row.dedupe_key,
    runId: row.run_id,
    colleagueId: row.colleague_id,
    chatId: row.chat_id,
    chatType: row.chat_type,
    threadKey: row.thread_key,
    triggerMessageId: row.trigger_message_id,
    replyToMessageId: row.reply_to_message_id ?? null,
    sessionId: row.session_id ?? null,
    mode: row.mode,
    kind: row.kind,
    partIndex: row.part_index,
    subIndex: row.sub_index,
    cardMessageId: row.card_message_id ?? null,
    cardkitCardId: row.cardkit_card_id ?? null,
    cardkitSequence: row.cardkit_sequence ?? 0,
    streamingClosed: row.streaming_closed === 1,
    messageState: row.message_state,
    state: row.state,
    finalWriteState: row.final_write_state,
    finalUnknownSeen: row.final_unknown_seen === 1,
    progressSealed: row.progress_sealed === 1,
    answerExposure: row.answer_exposure ?? 'none',
    writeState: row.write_state,
    writeUncertain: row.write_uncertain === 1,
    writeToken: row.write_token ?? null,
    writeKind: row.write_kind ?? null,
    continuedFromCardId: row.continued_from_card_id ?? null,
    continuedFromRunId: row.continued_from_run_id ?? null,
    requestExcerpt: row.request_excerpt ?? null,
    answerExcerpt: row.answer_excerpt ?? null,
    lastError: row.last_error ?? null,
    interruptedAt: row.interrupted_at ?? null,
    continuationUntil: row.continuation_until ?? null,
    retentionUntil: row.retention_until ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at ?? null,
  };
  if (Object.prototype.hasOwnProperty.call(row, 'run_delivery_unknown')) {
    card.run = {
      id: row.run_id,
      state: row.run_state ?? null,
      deliveryUnknown: row.run_delivery_unknown === 1,
      continuationClaimedBy: row.run_continuation_claimed_by ?? null,
      continuedFromRunId: row.run_continued_from_run_id ?? null,
      interruptReason: row.run_interrupt_reason ?? null,
      requestExcerpt: row.run_request_excerpt ?? null,
      answerExcerpt: row.run_answer_excerpt ?? null,
      finishedAt: row.run_finished_at ?? null,
    };
  }
  return card;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS reply_runs (
  id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'group',
  thread_key TEXT NOT NULL DEFAULT '',
  trigger_message_id TEXT NOT NULL,
  trigger_message_ids_json TEXT NOT NULL DEFAULT '[]',
  reply_to_message_id TEXT,
  state TEXT NOT NULL,
  session_id TEXT,
  request_excerpt TEXT,
  answer_excerpt TEXT,
  card_row_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  retry_of TEXT,
  continued_from_run_id TEXT,
  continuation_claimed_by TEXT,
  continuation_claimed_at INTEGER,
  continuation_kind TEXT,
  delivery_unknown INTEGER NOT NULL DEFAULT 0,
  planned_parts INTEGER NOT NULL DEFAULT 0,
  heartbeat_at INTEGER,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  interrupt_reason TEXT,
  last_error TEXT,
  retention_until INTEGER,
  owner_id TEXT,
  claim_token TEXT,
  lease_until INTEGER,
  stop_requested_at INTEGER,
  stop_reason TEXT,
  UNIQUE(colleague_id, trigger_message_id, attempt)
);
CREATE INDEX IF NOT EXISTS reply_runs_state_updated_idx ON reply_runs(state, updated_at);
CREATE INDEX IF NOT EXISTS reply_runs_conversation_idx ON reply_runs(colleague_id, chat_id, thread_key, updated_at DESC);
CREATE TABLE IF NOT EXISTS reply_cards (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'group',
  thread_key TEXT NOT NULL DEFAULT '',
  trigger_message_id TEXT NOT NULL,
  reply_to_message_id TEXT,
  session_id TEXT,
  mode TEXT NOT NULL DEFAULT 'patch',
  kind TEXT NOT NULL DEFAULT 'progress',
  part_index INTEGER NOT NULL DEFAULT 0,
  sub_index INTEGER NOT NULL DEFAULT 0,
  card_message_id TEXT,
  cardkit_card_id TEXT,
  cardkit_sequence INTEGER NOT NULL DEFAULT 0,
  streaming_closed INTEGER NOT NULL DEFAULT 0,
  message_state TEXT NOT NULL DEFAULT 'pending',
  state TEXT NOT NULL DEFAULT 'active',
  final_write_state TEXT NOT NULL DEFAULT 'none',
  final_unknown_seen INTEGER NOT NULL DEFAULT 0,
  progress_sealed INTEGER NOT NULL DEFAULT 0,
  answer_exposure TEXT NOT NULL DEFAULT 'none',
  write_state TEXT NOT NULL DEFAULT 'idle',
  write_uncertain INTEGER NOT NULL DEFAULT 0,
  write_token TEXT,
  write_kind TEXT,
  continued_from_card_id TEXT,
  continued_from_run_id TEXT,
  request_excerpt TEXT,
  answer_excerpt TEXT,
  last_error TEXT,
  interrupted_at INTEGER,
  continuation_until INTEGER,
  retention_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS reply_cards_message_id_unique
  ON reply_cards(card_message_id) WHERE card_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS reply_cards_conversation_idx
  ON reply_cards(colleague_id, chat_id, thread_key, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS reply_cards_run_idx ON reply_cards(run_id);
CREATE INDEX IF NOT EXISTS reply_cards_continued_idx ON reply_cards(continued_from_card_id);
CREATE INDEX IF NOT EXISTS reply_cards_continuation_idx ON reply_cards(state, continuation_until);
`;

export function replyRunIdFor(colleagueId, triggerMessageId, attempt = 1) {
  return attempt === 1 ? `reply:${colleagueId}:${triggerMessageId}` : randomUUID();
}

export function ensureReplyMappingSchema(db) {
  db.exec(SCHEMA_SQL);
  const columns = db.prepare('PRAGMA table_info(reply_cards)').all().map((row) => row.name);
  if (!columns.includes('cardkit_sequence')) {
    db.exec('ALTER TABLE reply_cards ADD COLUMN cardkit_sequence INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.includes('streaming_closed')) {
    db.exec('ALTER TABLE reply_cards ADD COLUMN streaming_closed INTEGER NOT NULL DEFAULT 0');
  }
  const runColumns = db.prepare('PRAGMA table_info(reply_runs)').all().map((row) => row.name);
  if (!runColumns.includes('owner_id')) db.exec('ALTER TABLE reply_runs ADD COLUMN owner_id TEXT');
  if (!runColumns.includes('claim_token')) db.exec('ALTER TABLE reply_runs ADD COLUMN claim_token TEXT');
  if (!runColumns.includes('lease_until')) db.exec('ALTER TABLE reply_runs ADD COLUMN lease_until INTEGER');
  if (!runColumns.includes('stop_requested_at')) db.exec('ALTER TABLE reply_runs ADD COLUMN stop_requested_at INTEGER');
  if (!runColumns.includes('stop_reason')) db.exec('ALTER TABLE reply_runs ADD COLUMN stop_reason TEXT');
}

export class ReplyMapping {
  constructor({ db, now = Date.now, logger = console } = {}) {
    if (!db) throw new TypeError('ReplyMapping 需要 SQLite 数据库');
    this.db = db;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.logger = logger;
    ensureReplyMappingSchema(db);
  }

  #tx(operation) {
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

  #run(id) {
    return mapRun(this.db.prepare('SELECT * FROM reply_runs WHERE id = ?').get(id));
  }

  #card(id) {
    return mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(id));
  }

  getRun(id) {
    return this.#run(id);
  }

  claimRun(id, { ownerId = '', leaseMs = 60_000, now = this.now() } = {}) {
    const at = Math.trunc(now);
    const leaseUntil = at + Math.max(1000, Math.trunc(Number(leaseMs) || 60_000));
    const token = randomUUID();
    const result = this.db.prepare(`
      UPDATE reply_runs
      SET owner_id = ?, claim_token = ?, lease_until = ?, heartbeat_at = ?, updated_at = ?
      WHERE id = ? AND (claim_token IS NULL OR lease_until IS NULL OR lease_until <= ?)
    `).run(ownerId, token, leaseUntil, at, at, id, at);
    if (result.changes === 0) return { claimed: false, run: this.#run(id) };
    return { claimed: true, token, run: this.#run(id) };
  }

  renewRunLease(id, token, { leaseMs = 60_000, now = this.now() } = {}) {
    const at = Math.trunc(now);
    const leaseUntil = at + Math.max(1000, Math.trunc(Number(leaseMs) || 60_000));
    return this.db.prepare(`
      UPDATE reply_runs SET lease_until = ?, heartbeat_at = ?, updated_at = ?
      WHERE id = ? AND claim_token = ?
    `).run(leaseUntil, at, at, id, token).changes > 0;
  }

  releaseRunClaim(id, token, { now = this.now() } = {}) {
    const at = Math.trunc(now);
    return this.db.prepare(`
      UPDATE reply_runs SET owner_id = NULL, claim_token = NULL, lease_until = NULL, updated_at = ?
      WHERE id = ? AND claim_token = ?
    `).run(at, id, token).changes > 0;
  }

  requestRunStop(id, { reason = 'stop_requested', now = this.now() } = {}) {
    const at = Math.trunc(now);
    return this.db.prepare(`
      UPDATE reply_runs
      SET stop_requested_at = COALESCE(stop_requested_at, ?), stop_reason = COALESCE(stop_reason, ?), updated_at = ?
      WHERE id = ?
    `).run(at, typeof reason === 'string' && reason !== '' ? reason.slice(0, 120) : 'stop_requested', at, id).changes > 0;
  }

  getRunByTrigger(colleagueId, triggerMessageId, attempt = 1) {
    return mapRun(this.db.prepare(
      'SELECT * FROM reply_runs WHERE colleague_id = ? AND trigger_message_id = ? AND attempt = ?',
    ).get(colleagueId, triggerMessageId, attempt));
  }

  startRun({
    id = null, colleagueId, chatId, chatType = 'group', threadKey = '', triggerMessageId,
    triggerMessageIds = null, replyToMessageId = null, requestExcerpt = '', state = 'queued', attempt = 1,
    retryOf = null, now = this.now(), retentionUntil = null,
  } = {}) {
    const at = Math.trunc(now);
    const runId = id || replyRunIdFor(colleagueId, triggerMessageId, attempt);
    const ids = Array.isArray(triggerMessageIds) && triggerMessageIds.length > 0
      ? [...new Set(triggerMessageIds.filter((item) => typeof item === 'string' && item !== ''))]
      : [triggerMessageId];
    this.db.prepare(`
      INSERT OR IGNORE INTO reply_runs (
        id, colleague_id, chat_id, chat_type, thread_key, trigger_message_id, trigger_message_ids_json,
        reply_to_message_id, state, request_excerpt, attempt, retry_of, started_at, updated_at, retention_until
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId, colleagueId, chatId, chatType, threadKey, triggerMessageId, JSON.stringify(ids),
      replyToMessageId, state, clip(requestExcerpt, 500), attempt, retryOf, at, at,
      retentionUntil ?? at + REPLY_MAPPING_RETENTION_MS,
    );
    return { created: true, run: this.#run(runId) };
  }

  updateRun(id, patch = {}, now = this.now()) {
    const safePatch = { ...patch };
    if (safePatch.deliveryUnknown === false) {
      const current = this.#run(id);
      if (current?.deliveryUnknown) delete safePatch.deliveryUnknown;
    }
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(safePatch)) {
      const column = RUN_PATCH_COLUMNS[key];
      if (!column) continue;
      sets.push(`${column} = ?`);
      if (key === 'deliveryUnknown') values.push(boolInt(value));
      else if (key === 'answerExcerpt' || key === 'lastError') values.push(clip(value, 500));
      else if (key === 'interruptReason') values.push(clip(value, 200));
      else if (key === 'finishedAt' || key === 'heartbeatAt' || key === 'retentionUntil') values.push(value == null ? null : Math.trunc(Number(value)));
      else if (key === 'plannedParts') values.push(Math.max(0, Math.trunc(Number(value) || 0)));
      else values.push(value);
    }
    if (sets.length === 0) return this.#run(id);
    sets.push('updated_at = ?');
    values.push(Math.trunc(now), id);
    this.db.prepare(`UPDATE reply_runs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.#run(id);
  }

  appendRunTriggerMessage(id, messageId, now = this.now()) {
    if (typeof messageId !== 'string' || messageId === '') return this.#run(id);
    const run = this.#run(id);
    if (!run || run.triggerMessageIds.includes(messageId)) return run;
    const ids = [...run.triggerMessageIds, messageId].slice(-50);
    this.db.prepare('UPDATE reply_runs SET trigger_message_ids_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(ids), Math.trunc(now), id);
    return this.#run(id);
  }

  claimContinuation(oldRunId, newRunId, kind = 'natural', now = this.now(), targetCardId = null) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const oldRun = this.#run(oldRunId);
      if (!oldRun) return { claimed: false, reason: 'missing' };
      if (oldRun.deliveryUnknown) return { claimed: false, reason: 'delivery_unknown' };
      const result = this.db.prepare(`
        UPDATE reply_runs
        SET continuation_claimed_by = ?, continuation_claimed_at = ?, continuation_kind = ?, updated_at = ?
        WHERE id = ? AND continuation_claimed_by IS NULL AND delivery_unknown = 0
          AND state IN ('interrupted','failed','cancelled','expired')
      `).run(newRunId, at, kind, at, oldRunId);
      if (result.changes !== 1) {
        const latest = this.#run(oldRunId);
        return {
          claimed: false,
          reason: latest?.deliveryUnknown ? 'delivery_unknown' : (latest?.continuationClaimedBy ? 'claimed' : 'ineligible'),
          run: latest,
        };
      }
      this.db.prepare('UPDATE reply_runs SET continued_from_run_id = ?, updated_at = ? WHERE id = ?')
        .run(oldRunId, at, newRunId);
      if (targetCardId) {
        this.db.prepare(`
          UPDATE reply_cards SET continued_from_run_id = ?, continued_from_card_id = ?, updated_at = ?
          WHERE run_id = ?
        `).run(oldRunId, targetCardId, at, newRunId);
      }
      return { claimed: true, oldRun: this.#run(oldRunId), newRun: this.#run(newRunId) };
    });
  }

  listActiveRunsBySession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return [];
    return this.db.prepare(`
      SELECT * FROM reply_runs
      WHERE session_id = ? AND state IN ('queued','preparing','running','finalizing')
      ORDER BY updated_at DESC
    `).all(sessionId).map(mapRun);
  }

  findSessionContinuationAnchor(sessionId, { now = this.now() } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const at = Math.trunc(now);
    return mapRun(this.db.prepare(`
      SELECT * FROM reply_runs
      WHERE session_id = ? AND delivery_unknown = 0 AND continuation_claimed_by IS NULL
        AND state IN ('interrupted','failed','cancelled','expired','replied')
        AND (state IN ('interrupted','failed','cancelled','expired') OR continuation_kind = 'session_resume')
        AND (retention_until IS NULL OR retention_until > ?)
      ORDER BY updated_at DESC, id DESC LIMIT 1
    `).get(sessionId, at));
  }

  claimSessionContinuation(oldRunId, newRunId, { sessionId = '', now = this.now(), requestExcerpt = '' } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const oldRun = this.#run(oldRunId);
      if (!oldRun) return { claimed: false, reason: 'missing' };
      if (oldRun.deliveryUnknown) return { claimed: false, reason: 'delivery_unknown' };
      if (oldRun.continuationClaimedBy) return { claimed: false, reason: 'claimed' };
      const terminalState = ['interrupted', 'failed', 'cancelled', 'expired'].includes(oldRun.state);
      if (!terminalState && !(oldRun.state === 'replied' && oldRun.continuationKind === 'session_resume')) {
        return { claimed: false, reason: 'ineligible' };
      }
      if (!sessionId || typeof sessionId !== 'string') return { claimed: false, reason: 'missing_session' };
      const active = this.db.prepare(`
        SELECT 1 FROM reply_runs
        WHERE session_id = ? AND state IN ('queued','preparing','running','finalizing') LIMIT 1
      `).get(sessionId);
      if (active) return { claimed: false, reason: 'active' };
      const attempt = Number(this.db.prepare(`
        SELECT COALESCE(MAX(attempt), 0) AS attempt FROM reply_runs
        WHERE colleague_id = ? AND trigger_message_id = ?
      `).get(oldRun.colleagueId, oldRun.triggerMessageId)?.attempt ?? 0) + 1;
      const inserted = this.db.prepare(`
        INSERT OR IGNORE INTO reply_runs (
          id, colleague_id, chat_id, chat_type, thread_key, trigger_message_id, trigger_message_ids_json,
          reply_to_message_id, state, session_id, request_excerpt, attempt, continued_from_run_id,
          continuation_kind, started_at, updated_at, retention_until
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, 'session_resume', ?, ?, ?)
      `).run(
        newRunId, oldRun.colleagueId, oldRun.chatId, oldRun.chatType, oldRun.threadKey,
        oldRun.triggerMessageId, JSON.stringify(oldRun.triggerMessageIds.length > 0 ? oldRun.triggerMessageIds : [oldRun.triggerMessageId]),
        oldRun.replyToMessageId || oldRun.triggerMessageId, sessionId,
        clip(requestExcerpt || oldRun.requestExcerpt || '', 500), attempt, oldRunId,
        at, at, at + REPLY_MAPPING_RETENTION_MS,
      );
      if (inserted.changes !== 1) return { claimed: false, reason: 'insert_failed' };
      const updated = this.db.prepare(`
        UPDATE reply_runs
        SET continuation_claimed_by = ?, continuation_claimed_at = ?, continuation_kind = 'session_resume', updated_at = ?
        WHERE id = ? AND continuation_claimed_by IS NULL AND delivery_unknown = 0
      `).run(newRunId, at, at, oldRunId);
      if (updated.changes !== 1) throw new Error(`回复任务已被占用：${oldRunId}`);
      return { claimed: true, oldRun: this.#run(oldRunId), newRun: this.#run(newRunId) };
    });
  }

  getCard(id) {
    return this.#card(id);
  }

  getCardByMessageId(colleagueId, messageId) {
    return mapCard(this.db.prepare(
      'SELECT * FROM reply_cards WHERE colleague_id = ? AND card_message_id = ?',
    ).get(colleagueId, messageId));
  }

  getCardByDedupeKey(dedupeKey) {
    return mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE dedupe_key = ?').get(dedupeKey));
  }

  getCardByCardkitId(colleagueId, cardkitCardId) {
    return mapCard(this.db.prepare(
      'SELECT * FROM reply_cards WHERE colleague_id = ? AND cardkit_card_id = ? ORDER BY updated_at DESC LIMIT 1',
    ).get(colleagueId, cardkitCardId));
  }

  createCard({
    id = null, dedupeKey, runId, colleagueId, chatId, chatType = 'group', threadKey = '', triggerMessageId,
    replyToMessageId = null, sessionId = null, mode = 'patch', kind = 'progress', partIndex = 0, subIndex = 0,
    cardMessageId = null, cardkitCardId = null, messageState = 'pending', state = 'active',
    finalWriteState = 'none', finalUnknownSeen = 0, progressSealed = 0, answerExposure = 'none',
    writeState = 'idle', writeUncertain = 0, writeToken = null, writeKind = null,
    continuedFromCardId = null, continuedFromRunId = null, requestExcerpt = '', answerExcerpt = null,
    interruptedAt = null, continuationUntil = null, retentionUntil = null, now = this.now(),
  } = {}) {
    const at = Math.trunc(now);
    const cardId = id || `card:${randomUUID()}`;
    this.db.prepare(`
      INSERT OR IGNORE INTO reply_cards (
        id, dedupe_key, run_id, colleague_id, chat_id, chat_type, thread_key, trigger_message_id,
        reply_to_message_id, session_id, mode, kind, part_index, sub_index, card_message_id, cardkit_card_id,
        message_state, state, final_write_state, final_unknown_seen, progress_sealed, answer_exposure,
        write_state, write_uncertain, write_token, write_kind, continued_from_card_id, continued_from_run_id,
        request_excerpt, answer_excerpt, interrupted_at, continuation_until, retention_until, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cardId, dedupeKey, runId, colleagueId, chatId, chatType, threadKey, triggerMessageId,
      replyToMessageId, sessionId, mode, kind, partIndex, subIndex, cardMessageId, cardkitCardId,
      messageState, state, finalWriteState, boolInt(finalUnknownSeen), boolInt(progressSealed), answerExposure,
      writeState, boolInt(writeUncertain), writeToken, writeKind, continuedFromCardId, continuedFromRunId,
      clip(requestExcerpt, 500), clip(answerExcerpt, 500), interruptedAt, continuationUntil,
      retentionUntil ?? at + REPLY_MAPPING_RETENTION_MS, at, at,
    );
    const card = this.getCardByDedupeKey(dedupeKey) ?? this.#card(cardId);
    return { created: card?.id === cardId, card };
  }

  updateCard(id, patch = {}, now = this.now()) {
    const safePatch = { ...patch };
    const current = this.#card(id);
    if (current) {
      if (safePatch.finalUnknownSeen === false || safePatch.finalUnknownSeen === 0) delete safePatch.finalUnknownSeen;
      if (safePatch.streamingClosed === false || safePatch.streamingClosed === 0) delete safePatch.streamingClosed;
      if (safePatch.cardkitSequence !== undefined) {
        const currentSequence = Number(current.cardkitSequence) || 0;
        const nextSequence = Math.max(currentSequence, Math.trunc(Number(safePatch.cardkitSequence) || 0));
        if (nextSequence === currentSequence) delete safePatch.cardkitSequence;
        else safePatch.cardkitSequence = nextSequence;
      }
      if (safePatch.answerExposure && safePatch.answerExposure !== 'confirmed') {
        if (current.answerExposure === 'confirmed') delete safePatch.answerExposure;
        else if (safePatch.answerExposure === 'none' && current.answerExposure === 'possible') delete safePatch.answerExposure;
      }
    }
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(safePatch)) {
      const column = CARD_PATCH_COLUMNS[key];
      if (!column) continue;
      sets.push(`${column} = ?`);
      if (['finalUnknownSeen', 'progressSealed', 'writeUncertain', 'streamingClosed'].includes(key)) values.push(boolInt(value));
      else if (key === 'cardkitSequence') values.push(Math.max(0, Math.trunc(Number(value) || 0)));
      else if (key === 'answerExcerpt' || key === 'lastError') values.push(clip(value, 500));
      else if (['interruptedAt', 'continuationUntil', 'retentionUntil', 'finishedAt'].includes(key)) values.push(value == null ? null : Math.trunc(Number(value)));
      else values.push(value);
    }
    if (sets.length === 0) return this.#card(id);
    sets.push('updated_at = ?');
    values.push(Math.trunc(now), id);
    this.db.prepare(`UPDATE reply_cards SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.#card(id);
  }

  allocateCardkitSequence(id, now = this.now()) {
    const row = this.db.prepare(`
      UPDATE reply_cards
      SET cardkit_sequence = cardkit_sequence + 1, updated_at = ?
      WHERE id = ? AND mode = 'cardkit' AND cardkit_card_id IS NOT NULL
      RETURNING cardkit_sequence
    `).get(Math.trunc(now), id);
    return row ? Number(row.cardkit_sequence) : null;
  }

  listCardsForRun(runId) {
    return this.db.prepare('SELECT * FROM reply_cards WHERE run_id = ? ORDER BY part_index ASC, created_at ASC')
      .all(runId).map(mapCard);
  }

  listOpenCardkitCards(colleagueId) {
    return this.db.prepare(`
      SELECT * FROM reply_cards
      WHERE colleague_id = ? AND mode = 'cardkit' AND cardkit_card_id IS NOT NULL AND streaming_closed = 0
        AND state IN ('active', 'interrupted', 'delivery_unknown', 'lost')
      ORDER BY updated_at ASC
    `).all(colleagueId).map(mapCard);
  }

  listRecentCards({ colleagueId, chatId, threadKey = '', anyThread = false, limit = 10, includeNotice = false } = {}) {
    const noticeFilter = includeNotice ? '' : "AND c.kind != 'notice'";
    const threadFilter = anyThread ? '' : 'AND c.thread_key = ?';
    const threadParams = anyThread ? [] : [threadKey];
    return this.db.prepare(`
      SELECT c.*, r.state AS run_state, r.delivery_unknown AS run_delivery_unknown,
             r.continuation_claimed_by AS run_continuation_claimed_by,
             r.continued_from_run_id AS run_continued_from_run_id,
             r.interrupt_reason AS run_interrupt_reason,
             r.request_excerpt AS run_request_excerpt, r.answer_excerpt AS run_answer_excerpt,
             r.finished_at AS run_finished_at
      FROM reply_cards c JOIN reply_runs r ON r.id = c.run_id
      WHERE c.colleague_id = ? AND c.chat_id = ? ${threadFilter} ${noticeFilter}
      ORDER BY c.updated_at DESC, c.id DESC LIMIT ?
    `).all(colleagueId, chatId, ...threadParams, Math.max(1, Math.min(50, Math.trunc(limit)))).map(mapCard);
  }

  listContinuationCandidates({ colleagueId, chatId, threadKey = '', anyThread = false, now = this.now(), limit = 5 } = {}) {
    const at = Math.trunc(now);
    const threadFilter = anyThread ? '' : 'AND c.thread_key = ?';
    const threadParams = anyThread ? [] : [threadKey];
    return this.db.prepare(`
      SELECT c.*, r.state AS run_state, r.delivery_unknown AS run_delivery_unknown,
             r.continuation_claimed_by AS run_continuation_claimed_by,
             r.continued_from_run_id AS run_continued_from_run_id,
             r.interrupt_reason AS run_interrupt_reason,
             r.request_excerpt AS run_request_excerpt, r.answer_excerpt AS run_answer_excerpt,
             r.finished_at AS run_finished_at
      FROM reply_cards c JOIN reply_runs r ON r.id = c.run_id
      WHERE c.colleague_id = ? AND c.chat_id = ? ${threadFilter}
        AND c.kind != 'notice'
        AND c.state IN ('interrupted','failed','cancelled','expired')
        AND c.message_state = 'confirmed' AND c.card_message_id IS NOT NULL
        AND c.final_write_state = 'none' AND c.final_unknown_seen = 0
        AND c.progress_sealed = 0 AND c.answer_exposure IN ('none','possible')
        AND c.write_uncertain = 0 AND c.write_state = 'idle'
        AND c.interrupted_at IS NOT NULL AND c.continuation_until > ? AND c.retention_until > ?
        AND r.delivery_unknown = 0 AND r.continuation_claimed_by IS NULL
      ORDER BY c.interrupted_at DESC, c.id DESC LIMIT ?
    `).all(colleagueId, chatId, ...threadParams, at, at, Math.max(1, Math.min(10, Math.trunc(limit)))).map(mapCard);
  }

  beginCardWrite(cardId, { token, kind = 'progress', answerCarried = false, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const row = this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId);
      if (!row) return { started: false, reason: 'missing' };
      if (row.write_state !== 'idle' || row.write_uncertain === 1) return { started: false, reason: 'write_blocked' };
      if (kind === 'stream') {
        if (row.final_write_state !== 'confirmed' || row.state !== 'final') return { started: false, reason: 'stream_not_allowed' };
        const result = this.db.prepare(`
          UPDATE reply_cards SET write_state = 'inflight', write_token = ?, write_kind = 'stream', updated_at = ?
          WHERE id = ? AND write_state = 'idle' AND write_uncertain = 0 AND final_write_state = 'confirmed' AND state = 'final'
        `).run(token, at, cardId);
        return result.changes === 1 ? { started: true, card: mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId)) } : { started: false, reason: 'cas_failed' };
      }
      if (row.state !== 'active' || row.progress_sealed === 1 || row.final_write_state !== 'none') return { started: false, reason: 'not_active_progress' };
      const isAnswer = kind === 'answer' || answerCarried;
      const result = this.db.prepare(`
        UPDATE reply_cards
        SET write_state = 'inflight', write_token = ?, write_kind = ?, updated_at = ?,
            answer_exposure = CASE WHEN ? = 1 AND answer_exposure = 'none' THEN 'possible' ELSE answer_exposure END
        WHERE id = ? AND state = 'active' AND progress_sealed = 0 AND final_write_state = 'none'
          AND write_state = 'idle' AND write_uncertain = 0
      `).run(token, isAnswer ? 'answer' : kind, at, isAnswer ? 1 : 0, cardId);
      return result.changes === 1 ? { started: true, card: mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId)) } : { started: false, reason: 'cas_failed' };
    });
  }

  settleCardWrite(cardId, { token, outcome, error = null, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const row = this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId);
      if (!row) return { settled: false, reason: 'missing' };
      if (row.write_token !== token) return { settled: false, reason: 'token_mismatch' };
      const wasAnswerKind = row.write_kind === 'answer';
      if (outcome === 'sent' || outcome === 'failed') {
        const exposure = outcome === 'sent' && wasAnswerKind && row.answer_exposure !== 'none' ? 'confirmed' : row.answer_exposure;
        this.db.prepare(`
          UPDATE reply_cards SET write_state = 'idle', write_token = NULL, write_kind = NULL,
            last_error = ?, answer_exposure = ?, updated_at = ? WHERE id = ? AND write_token = ?
        `).run(outcome === 'sent' ? null : clip(error, 500), exposure, at, cardId, token);
        return { settled: true, card: mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId)) };
      }
      if (outcome !== 'unknown') return { settled: false, reason: 'bad_outcome' };
      if (row.write_kind === 'stream' || row.final_write_state === 'confirmed') {
        this.db.prepare(`
          UPDATE reply_cards SET write_state = 'uncertain', write_uncertain = 1, write_token = NULL, write_kind = NULL,
            last_error = ?, updated_at = ? WHERE id = ? AND write_token = ?
        `).run(clip(error, 500), at, cardId, token);
        return { settled: true, card: mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId)) };
      }
      const answerExposed = wasAnswerKind || row.answer_exposure !== 'none';
      if (answerExposed) {
        this.db.prepare(`
          UPDATE reply_cards SET write_state = 'uncertain', write_uncertain = 1, write_token = NULL, write_kind = NULL,
            state = 'delivery_unknown', progress_sealed = 1, answer_exposure = CASE WHEN answer_exposure = 'none' THEN 'possible' ELSE answer_exposure END,
            last_error = ?, updated_at = ? WHERE id = ? AND write_token = ?
        `).run(clip(error, 500), at, cardId, token);
        this.db.prepare('UPDATE reply_runs SET delivery_unknown = 1, updated_at = ? WHERE id = ?').run(at, row.run_id);
      } else {
        this.db.prepare(`
          UPDATE reply_cards SET write_state = 'uncertain', write_uncertain = 1, write_token = NULL, write_kind = NULL,
            state = 'interrupted', interrupted_at = ?, continuation_until = ?, last_error = ?, updated_at = ?
          WHERE id = ? AND write_token = ?
        `).run(at, at + CARD_CONTINUATION_TTL_MS, clip(error, 500), at, cardId, token);
      }
      return { settled: true, card: mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId)) };
    });
  }

  beginFinalWrite(cardId, { token, contentHash = null, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const result = this.db.prepare(`
        UPDATE reply_cards
        SET progress_sealed = 1, final_write_state = 'inflight', write_state = 'inflight',
            write_token = ?, write_kind = 'final', updated_at = ?
        WHERE id = ? AND state = 'active' AND progress_sealed = 0 AND final_write_state = 'none'
          AND final_unknown_seen = 0 AND write_state = 'idle' AND write_uncertain = 0
      `).run(token, at, cardId);
      return result.changes === 1
        ? { started: true, card: mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId)) }
        : { started: false, reason: 'final_not_allowed' };
    });
  }

  settleFinalWrite(cardId, { token, outcome, error = null, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const row = this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId);
      if (!row) return { settled: false, reason: 'missing' };
      if (row.write_token !== token) return { settled: false, reason: 'token_mismatch' };
      if (outcome === 'sent') {
        this.db.prepare(`
          UPDATE reply_cards SET final_write_state = 'confirmed', state = 'final', write_state = 'idle',
            write_token = NULL, write_kind = NULL, answer_exposure = 'confirmed', last_error = NULL,
            finished_at = ?, updated_at = ? WHERE id = ? AND write_token = ?
        `).run(at, at, cardId, token);
      } else if (outcome === 'failed') {
        this.db.prepare(`
          UPDATE reply_cards SET final_write_state = 'none', state = 'failed', write_state = 'idle',
            write_token = NULL, write_kind = NULL, last_error = ?, updated_at = ? WHERE id = ? AND write_token = ?
        `).run(clip(error, 500), at, cardId, token);
      } else if (outcome === 'unknown') {
        this.db.prepare(`
          UPDATE reply_cards SET final_write_state = 'uncertain', final_unknown_seen = 1, state = 'delivery_unknown',
            write_state = 'uncertain', write_uncertain = 1, write_token = NULL, write_kind = NULL,
            progress_sealed = 1, last_error = ?, updated_at = ? WHERE id = ? AND write_token = ?
        `).run(clip(error, 500), at, cardId, token);
        this.db.prepare('UPDATE reply_runs SET delivery_unknown = 1, updated_at = ? WHERE id = ?').run(at, row.run_id);
      } else {
        return { settled: false, reason: 'bad_outcome' };
      }
      return { settled: true, card: mapCard(this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId)) };
    });
  }

  markCardSent(cardId, { messageId, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const row = this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId);
      if (!row) return null;
      if (row.kind === 'progress') {
        this.db.prepare(`
          UPDATE reply_cards SET card_message_id = ?, message_state = 'confirmed', state = 'active',
            write_state = 'idle', write_token = NULL, write_kind = NULL, last_error = NULL, updated_at = ?
          WHERE id = ?
        `).run(messageId ?? row.card_message_id, at, cardId);
      } else {
        const finalLike = row.kind === 'final' || row.kind === 'followup' || row.kind === 'text';
        this.db.prepare(`
          UPDATE reply_cards SET card_message_id = ?, message_state = 'confirmed', state = 'final',
            final_write_state = ?, answer_exposure = ?, write_state = 'idle', write_token = NULL, write_kind = NULL,
            last_error = NULL, finished_at = ?, updated_at = ? WHERE id = ?
        `).run(
          messageId ?? row.card_message_id,
          finalLike || row.kind === 'notice' ? 'confirmed' : row.final_write_state,
          finalLike ? 'confirmed' : row.answer_exposure,
          at, at, cardId,
        );
      }
      return this.#card(cardId);
    });
  }

  markCardSendFailed(cardId, { error = null, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const row = this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId);
      if (!row) return null;
      if (row.kind === 'progress') {
        this.db.prepare(`
          UPDATE reply_cards SET message_state = 'failed', state = 'failed', write_state = 'idle',
            write_token = NULL, write_kind = NULL, last_error = ?, updated_at = ? WHERE id = ?
        `).run(clip(error, 500), at, cardId);
      } else {
        const finalUnknown = row.final_unknown_seen === 1;
        this.db.prepare(`
          UPDATE reply_cards SET message_state = 'failed', state = 'failed',
            final_write_state = CASE WHEN ? = 1 THEN 'uncertain' ELSE 'none' END,
            write_state = 'idle', write_token = NULL, write_kind = NULL, last_error = ?, updated_at = ? WHERE id = ?
        `).run(finalUnknown ? 1 : 0, clip(error, 500), at, cardId);
      }
      return this.#card(cardId);
    });
  }

  markCardSendUnknown(cardId, { error = null, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const row = this.db.prepare('SELECT * FROM reply_cards WHERE id = ?').get(cardId);
      if (!row) return null;
      if (row.kind === 'progress') {
        this.db.prepare(`
          UPDATE reply_cards SET message_state = 'unknown', state = 'lost', write_state = 'idle',
            write_token = NULL, write_kind = NULL, last_error = ?, updated_at = ? WHERE id = ?
        `).run(clip(error, 500), at, cardId);
      } else {
        this.db.prepare(`
          UPDATE reply_cards SET message_state = 'unknown', state = 'delivery_unknown', final_write_state = 'uncertain',
            final_unknown_seen = 1, write_state = 'uncertain', write_uncertain = 1, progress_sealed = 1,
            write_token = NULL, write_kind = NULL, last_error = ?, updated_at = ? WHERE id = ?
        `).run(clip(error, 500), at, cardId);
        if (row.kind !== 'notice') {
          this.db.prepare('UPDATE reply_runs SET delivery_unknown = 1, updated_at = ? WHERE id = ?').run(at, row.run_id);
        }
      }
      return this.#card(cardId);
    });
  }

  recoverInterrupted({ colleagueId = null, now = this.now() } = {}) {
    return this.#tx(() => {
      const at = Math.trunc(now);
      const params = colleagueId ? [colleagueId] : [];
      const whereColleague = colleagueId ? 'WHERE colleague_id = ?' : '';
      const cards = this.db.prepare(`SELECT * FROM reply_cards ${whereColleague}`).all(...params);
      const touchedRuns = new Set();
      const markRunUnknown = (runId) => {
        if (!runId) return;
        this.db.prepare('UPDATE reply_runs SET delivery_unknown = 1, updated_at = ? WHERE id = ?').run(at, runId);
        touchedRuns.add(runId);
      };
      for (const row of cards) {
        const cardId = row.id;
        const set = (sql, ...values) => this.db.prepare(sql).run(...values);
        if (row.state === 'final' && row.final_write_state === 'confirmed') {
          if (row.write_state !== 'idle' || row.write_token !== null) {
            set(`UPDATE reply_cards SET write_state = 'uncertain', write_uncertain = 1, write_token = NULL, write_kind = NULL, updated_at = ? WHERE id = ?`, at, cardId);
          }
          continue;
        }
        if (row.message_state === 'sending') {
          if (row.kind === 'progress') {
            set(`UPDATE reply_cards SET message_state = 'unknown', state = 'lost', write_state = 'idle', write_token = NULL, write_kind = NULL, updated_at = ? WHERE id = ?`, at, cardId);
          } else {
            set(`UPDATE reply_cards SET message_state = 'unknown', state = 'delivery_unknown', final_write_state = 'uncertain', final_unknown_seen = 1, write_state = 'uncertain', write_uncertain = 1, progress_sealed = 1, write_token = NULL, write_kind = NULL, updated_at = ? WHERE id = ?`, at, cardId);
            if (row.kind !== 'notice') markRunUnknown(row.run_id);
          }
          continue;
        }
        if (['inflight', 'uncertain'].includes(row.final_write_state) || (row.final_unknown_seen === 1 && row.final_write_state !== 'confirmed')) {
          set(`UPDATE reply_cards SET state = 'delivery_unknown', final_write_state = 'uncertain', final_unknown_seen = 1, write_state = 'uncertain', write_uncertain = 1, write_token = NULL, write_kind = NULL, updated_at = ? WHERE id = ?`, at, cardId);
          markRunUnknown(row.run_id);
          continue;
        }
        if (['inflight', 'uncertain'].includes(row.write_state)) {
          if (row.final_write_state === 'confirmed') {
            set(`UPDATE reply_cards SET write_state = 'uncertain', write_uncertain = 1, write_token = NULL, write_kind = NULL, updated_at = ? WHERE id = ?`, at, cardId);
            continue;
          }
          if (row.write_kind === 'answer' || row.answer_exposure !== 'none') {
            set(`UPDATE reply_cards SET write_uncertain = 1, write_state = 'uncertain', write_token = NULL, write_kind = NULL, state = 'delivery_unknown', progress_sealed = 1, updated_at = ? WHERE id = ?`, at, cardId);
            markRunUnknown(row.run_id);
          } else {
            set(`UPDATE reply_cards SET write_uncertain = 1, write_state = 'uncertain', write_token = NULL, write_kind = NULL, state = 'interrupted', interrupted_at = ?, continuation_until = ?, updated_at = ? WHERE id = ?`, at, at + CARD_CONTINUATION_TTL_MS, at, cardId);
          }
          continue;
        }
        if (row.state === 'active') {
          if (row.message_state === 'confirmed' && row.final_write_state === 'none') {
            set(`UPDATE reply_cards SET state = 'interrupted', interrupted_at = COALESCE(interrupted_at, ?), continuation_until = COALESCE(continuation_until, ?), updated_at = ? WHERE id = ?`, at, at + CARD_CONTINUATION_TTL_MS, at, cardId);
          } else if (row.message_state === 'unknown') {
            set(`UPDATE reply_cards SET state = 'lost', updated_at = ? WHERE id = ?`, at, cardId);
          } else if (row.message_state === 'failed') {
            set(`UPDATE reply_cards SET state = 'failed', updated_at = ? WHERE id = ?`, at, cardId);
          }
        }
      }
      const runs = this.db.prepare(`SELECT * FROM reply_runs ${whereColleague}`).all(...params);
      let updatedRuns = 0;
      for (const run of runs) {
        if (!RUN_ACTIVE_STATES.includes(run.state)) continue;
        updatedRuns += 1;
        if (run.delivery_unknown === 1) {
          this.db.prepare(`UPDATE reply_runs SET state = 'failed', finished_at = ?, interrupt_reason = 'startup_recovery', owner_id = NULL, claim_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(at, at, run.id);
          continue;
        }
        if (run.stop_requested_at !== null && run.stop_requested_at !== undefined) {
          this.db.prepare(`UPDATE reply_runs SET state = 'cancelled', finished_at = ?, interrupt_reason = ?, owner_id = NULL, claim_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(at, run.stop_reason || 'stop_requested', at, run.id);
          continue;
        }
        const runCards = this.db.prepare('SELECT * FROM reply_cards WHERE run_id = ?').all(run.id);
        const unknown = runCards.some((card) => card.state === 'delivery_unknown' || card.final_unknown_seen === 1 || ['sending', 'unknown'].includes(card.message_state));
        const planned = Number(run.planned_parts ?? 0);
        const deliveredByPart = new Set(
          runCards
            .filter((card) => card.state === 'final' && card.final_write_state === 'confirmed'
              && ['progress', 'final', 'followup', 'text'].includes(card.kind))
            .map((card) => card.part_index),
        );
        if (planned > 0 && !unknown && deliveredByPart.size >= planned) {
          this.db.prepare(`UPDATE reply_runs SET state = 'replied', finished_at = ?, owner_id = NULL, claim_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(at, at, run.id);
        } else {
          this.db.prepare(`UPDATE reply_runs SET state = 'interrupted', finished_at = ?, interrupt_reason = 'startup_recovery', owner_id = NULL, claim_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(at, at, run.id);
        }
      }
      return { cards: cards.length, runs: updatedRuns };
    });
  }

  listStartupInterruptedRuns(colleagueId) {
    return this.db.prepare(`
      SELECT * FROM reply_runs
      WHERE colleague_id = ? AND (
        (interrupt_reason = 'startup_recovery' AND state IN ('interrupted', 'failed'))
        OR (state = 'cancelled' AND stop_requested_at IS NOT NULL)
      )
      ORDER BY updated_at DESC
    `).all(colleagueId).map(mapRun);
  }

  purge(cutoff, now = this.now()) {
    const cutoffAt = Math.trunc(Number(cutoff));
    if (!Number.isFinite(cutoffAt) || cutoffAt <= 0) throw new TypeError('cutoff 应为毫秒时间戳');
    const at = Math.trunc(now);
    return this.#tx(() => {
      const scrubbedCards = this.db.prepare(`
        UPDATE reply_cards SET request_excerpt = NULL, answer_excerpt = NULL, last_error = NULL
        WHERE state != 'active' AND updated_at < ?
      `).run(cutoffAt).changes;
      const scrubbedRuns = this.db.prepare(`
        UPDATE reply_runs SET request_excerpt = NULL, answer_excerpt = NULL, last_error = NULL
        WHERE state NOT IN ('queued','preparing','running','finalizing') AND updated_at < ?
      `).run(cutoffAt).changes;
      const deletedCards = this.db.prepare(`
        DELETE FROM reply_cards
        WHERE state != 'active' AND message_state != 'sending'
          AND (
            write_state = 'idle'
            OR (state = 'delivery_unknown' AND retention_until IS NOT NULL AND retention_until < ?)
          )
          AND (
            final_write_state NOT IN ('inflight','uncertain')
            OR (state = 'delivery_unknown' AND retention_until IS NOT NULL AND retention_until < ?)
          )
          AND NOT EXISTS (
            SELECT 1 FROM reply_runs r WHERE r.id = reply_cards.run_id
              AND r.state IN ('queued','preparing','running','finalizing')
          )
          AND (
            (state != 'delivery_unknown' AND updated_at < ?)
            OR (state = 'delivery_unknown' AND retention_until IS NOT NULL AND retention_until < ?)
          )
      `).run(at, at, cutoffAt, at).changes;
      const deletedRuns = this.db.prepare(`
        DELETE FROM reply_runs
        WHERE state NOT IN ('queued','preparing','running','finalizing')
          AND NOT EXISTS (SELECT 1 FROM reply_cards c WHERE c.run_id = reply_runs.id)
          AND (
            continuation_claimed_by IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM reply_runs n WHERE n.id = reply_runs.continuation_claimed_by
                AND n.state IN ('queued','preparing','running','finalizing')
            )
          )
          AND (updated_at < ? OR (retention_until IS NOT NULL AND retention_until < ?))
      `).run(cutoffAt, at).changes;
      return { scrubbedCards, scrubbedRuns, deletedCards, deletedRuns };
    });
  }
}

export function mapReplyRunRow(row) {
  return mapRun(row);
}

export function mapReplyCardRow(row) {
  return mapCard(row);
}
