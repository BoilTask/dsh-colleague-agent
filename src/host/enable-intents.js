import { randomUUID } from 'node:crypto';

export const ENABLE_INTENT_TTL_MS = 2 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS enable_intents (
  intent_id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  policy TEXT NOT NULL DEFAULT 'self',
  added_by TEXT,
  app_id TEXT,
  trigger_message_id TEXT,
  bound_auth_epoch INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  verify_deadline INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS enable_intents_colleague_idx ON enable_intents(colleague_id, status);
CREATE INDEX IF NOT EXISTS enable_intents_chat_idx ON enable_intents(chat_id, status);
`;

export function ensureEnableIntentsSchema(db) {
  db.exec(SCHEMA);
}

function mapRow(row) {
  if (!row) return null;
  return {
    intentId: row.intent_id,
    colleagueId: row.colleague_id,
    chatId: row.chat_id,
    policy: row.policy,
    addedBy: row.added_by ?? null,
    appId: row.app_id ?? null,
    triggerMessageId: row.trigger_message_id ?? null,
    boundAuthEpoch: row.bound_auth_epoch ?? null,
    status: row.status,
    reason: row.reason ?? null,
    verifyDeadline: row.verify_deadline,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class EnableIntentLedger {
  constructor({ db, colleagueId, now = Date.now } = {}) {
    if (!db) throw new TypeError('EnableIntentLedger 需要 SQLite 数据库');
    if (typeof colleagueId !== 'string' || colleagueId === '') throw new TypeError('EnableIntentLedger 需要 colleagueId');
    this.db = db;
    this.colleagueId = colleagueId;
    this.now = typeof now === 'function' ? now : () => Date.now();
    ensureEnableIntentsSchema(db);
  }

  get(intentId) {
    return mapRow(this.db.prepare('SELECT * FROM enable_intents WHERE intent_id = ? AND colleague_id = ?')
      .get(intentId, this.colleagueId));
  }

  listActive(chatId = null) {
    const rows = chatId === null
      ? this.db.prepare(`SELECT * FROM enable_intents WHERE colleague_id = ? AND status IN ('pending', 'compensation_pending') ORDER BY created_at ASC, intent_id ASC`).all(this.colleagueId)
      : this.db.prepare(`SELECT * FROM enable_intents WHERE colleague_id = ? AND chat_id = ? AND status IN ('pending', 'compensation_pending') ORDER BY created_at ASC, intent_id ASC`).all(this.colleagueId, chatId);
    return rows.map(mapRow);
  }

  listRecent(limit = 20) {
    const bounded = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
    return this.db.prepare('SELECT * FROM enable_intents WHERE colleague_id = ? ORDER BY created_at DESC, intent_id DESC LIMIT ?')
      .all(this.colleagueId, bounded).map(mapRow);
  }

  begin({
    chatId, policy = 'self', addedBy = null, appId = null, triggerMessageId = null,
    verifyDeadline = null, now = this.now(), intentId = randomUUID(),
  }) {
    const existing = this.listActive(chatId)[0] ?? null;
    if (existing) return { created: false, intent: existing };
    const at = Math.trunc(now);
    const deadline = verifyDeadline === null || verifyDeadline === undefined
      ? at + ENABLE_INTENT_TTL_MS
      : Math.trunc(Number(verifyDeadline));
    this.db.prepare(`
      INSERT INTO enable_intents(intent_id, colleague_id, chat_id, policy, added_by, app_id, trigger_message_id,
        status, verify_deadline, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(intentId, this.colleagueId, chatId, policy, addedBy, appId, triggerMessageId, deadline, at, at);
    return { created: true, intent: this.get(intentId) };
  }

  complete({ intentId, boundAuthEpoch = null, now = this.now() }) {
    return this.db.prepare(`
      UPDATE enable_intents SET status = 'completed', bound_auth_epoch = ?, updated_at = ?
      WHERE intent_id = ? AND colleague_id = ? AND status IN ('pending', 'compensation_pending')
    `).run(boundAuthEpoch, Math.trunc(now), intentId, this.colleagueId).changes > 0;
  }

  markCompensation({ intentId, reason = null, now = this.now() }) {
    return this.db.prepare(`
      UPDATE enable_intents SET status = 'compensation_pending', reason = ?, updated_at = ?
      WHERE intent_id = ? AND colleague_id = ? AND status IN ('pending', 'compensation_pending')
    `).run(typeof reason === 'string' ? reason.slice(0, 200) : null, Math.trunc(now), intentId, this.colleagueId).changes > 0;
  }

  cancel({ intentId, reason = null, now = this.now() }) {
    return this.db.prepare(`
      UPDATE enable_intents SET status = 'cancelled', reason = ?, updated_at = ?
      WHERE intent_id = ? AND colleague_id = ? AND status IN ('pending', 'compensation_pending')
    `).run(typeof reason === 'string' ? reason.slice(0, 200) : null, Math.trunc(now), intentId, this.colleagueId).changes > 0;
  }
}
