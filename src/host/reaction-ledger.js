const REACTION_RETRY_MS = 30_000;
const REACTION_MAX_ATTEMPTS = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS message_reactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  colleague_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  emoji_type TEXT NOT NULL,
  reaction_id TEXT,
  desired TEXT NOT NULL DEFAULT 'present',
  state TEXT NOT NULL DEFAULT 'add_pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(colleague_id, message_id, emoji_type)
);
CREATE INDEX IF NOT EXISTS message_reactions_state_idx ON message_reactions(state, next_attempt_at);
CREATE INDEX IF NOT EXISTS message_reactions_message_idx ON message_reactions(message_id);
`;

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    colleagueId: row.colleague_id,
    messageId: row.message_id,
    emojiType: row.emoji_type,
    reactionId: row.reaction_id ?? null,
    desired: row.desired,
    state: row.state,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function ensureReactionSchema(db) {
  db.exec(SCHEMA);
}

export class ReactionLedger {
  constructor({ db, now = Date.now, logger = console } = {}) {
    if (!db) throw new TypeError('ReactionLedger 需要 SQLite 数据库');
    this.db = db;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.logger = logger;
    ensureReactionSchema(db);
  }

  #row(where, ...params) {
    return mapRow(this.db.prepare(`SELECT * FROM message_reactions WHERE ${where}`).get(...params));
  }

  getByMessageEmoji(colleagueId, messageId, emojiType) {
    return this.#row('colleague_id = ? AND message_id = ? AND emoji_type = ?', colleagueId, messageId, emojiType);
  }

  getByReactionId(colleagueId, reactionId) {
    return this.#row('colleague_id = ? AND reaction_id = ?', colleagueId, reactionId);
  }

  listPending(colleagueId = null) {
    const rows = colleagueId
      ? this.db.prepare("SELECT * FROM message_reactions WHERE colleague_id = ? AND state NOT IN ('removed','lost')").all(colleagueId)
      : this.db.prepare("SELECT * FROM message_reactions WHERE state NOT IN ('removed','lost')").all();
    return rows.map(mapRow);
  }

  beginAdd({ colleagueId, messageId, emojiType, now = this.now() }) {
    const at = Math.trunc(now);
    const existing = this.getByMessageEmoji(colleagueId, messageId, emojiType);
    if (existing) {
      if (existing.state === 'active') return { add: false, row: existing };
      // add_pending/unknown 表示上次添加可能已在平台生效或结果未知，绝不重新添加；只有失败/已删除/已丢失才允许重加。
      if (!['failed', 'removed', 'lost'].includes(existing.state)) return { add: false, row: existing };
    }
    this.db.prepare(`
      INSERT INTO message_reactions (
        colleague_id, message_id, emoji_type, desired, state, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, 'present', 'add_pending', 0, ?, ?)
      ON CONFLICT(colleague_id, message_id, emoji_type) DO UPDATE SET
        desired = 'present', state = 'add_pending', attempts = 0, next_attempt_at = NULL, last_error = NULL,
        reaction_id = NULL,
        updated_at = excluded.updated_at
    `).run(colleagueId, messageId, emojiType, at, at);
    return { add: true, row: this.getByMessageEmoji(colleagueId, messageId, emojiType) };
  }

  markAddSuccess(id, { reactionId, now = this.now() } = {}) {
    this.db.prepare(`
      UPDATE message_reactions SET reaction_id = ?, state = 'active', desired = 'present', attempts = attempts + 1,
        next_attempt_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?
    `).run(reactionId ?? null, Math.trunc(now), id);
    return this.getByMessageEmoji(...(() => {
      const row = this.db.prepare('SELECT colleague_id, message_id, emoji_type FROM message_reactions WHERE id = ?').get(id);
      return row ? [row.colleague_id, row.message_id, row.emoji_type] : [null, null, null];
    })());
  }

  markAddFailed(id, { error = null, unknown = false, now = this.now() } = {}) {
    const state = unknown ? 'unknown' : 'failed';
    this.db.prepare(`
      UPDATE message_reactions SET state = ?, desired = 'none', attempts = attempts + 1,
        next_attempt_at = NULL, last_error = ?, updated_at = ? WHERE id = ?
    `).run(state, typeof error === 'string' ? error.slice(0, 300) : null, Math.trunc(now), id);
    return this.#row('id = ?', id);
  }

  beginRemove({ colleagueId, messageId = null, reactionId = null, emojiType = null, now = this.now() }) {
    const row = reactionId
      ? this.getByReactionId(colleagueId, reactionId)
      : (messageId && emojiType ? this.getByMessageEmoji(colleagueId, messageId, emojiType) : null);
    if (!row) return null;
    this.db.prepare(`
      UPDATE message_reactions SET desired = 'none', state = 'remove_pending', updated_at = ? WHERE id = ?
    `).run(Math.trunc(now), row.id);
    return { ...row, desired: 'none', state: 'remove_pending' };
  }

  markRemoved(id, { now = this.now() } = {}) {
    this.db.prepare(`
      UPDATE message_reactions SET state = 'removed', desired = 'none', next_attempt_at = NULL,
        last_error = NULL, updated_at = ? WHERE id = ?
    `).run(Math.trunc(now), id);
  }

  markRemoveFailed(id, { error = null, unknown = false, now = this.now() } = {}) {
    const at = Math.trunc(now);
    const row = this.#row('id = ?', id);
    if (!row) return null;
    const attempts = row.attempts + 1;
    const state = attempts >= REACTION_MAX_ATTEMPTS ? 'lost' : (unknown ? 'remove_unknown' : 'remove_pending');
    this.db.prepare(`
      UPDATE message_reactions SET desired = 'none', state = ?, attempts = ?, next_attempt_at = ?,
        last_error = ?, updated_at = ? WHERE id = ?
    `).run(state, attempts, state === 'lost' ? null : at + REACTION_RETRY_MS * attempts,
      typeof error === 'string' ? error.slice(0, 300) : null, at, id);
    return this.#row('id = ?', id);
  }

  /**
   * 清理遗留表情：active/remove_* 用已记录 reaction_id 尝试删除；add_pending 表示崩溃前未拿到 ID，
   * unknown 表示平台结果未知且当前网关没有可靠的列表核对接口，统一标 unknown/lost，避免猜测重加。
   */
  async reconcile({ colleagueId = null, remove = null, now = this.now() } = {}) {
    const rows = this.listPending(colleagueId);
    const summary = { removed: 0, lost: 0, pending: 0 };
    for (const row of rows) {
      const at = Math.trunc(now);
      if (row.state === 'add_pending') {
        this.markAddFailed(row.id, { error: 'startup-add-pending-without-reaction-id', unknown: true, now: at });
        summary.lost += 1;
        continue;
      }
      if (row.state === 'unknown' || !row.reactionId) {
        this.db.prepare("UPDATE message_reactions SET state = 'lost', desired = 'none', updated_at = ? WHERE id = ?").run(at, row.id);
        summary.lost += 1;
        continue;
      }
      if (typeof remove !== 'function') {
        summary.pending += 1;
        continue;
      }
      try {
        await remove(row.colleagueId, row.messageId, row.reactionId);
        this.markRemoved(row.id, { now: at });
        summary.removed += 1;
      } catch (error) {
        const code = error?.code ?? error?.outbound?.code ?? null;
        if (code === 231003 || code === 230011) {
          this.markRemoved(row.id, { now: at });
          summary.removed += 1;
        } else {
          const unknown = error?.outcome === 'unknown' || error?.status === 'unknown';
          this.markRemoveFailed(row.id, { error: error instanceof Error ? error.message : String(error), unknown, now: at });
          summary.pending += 1;
        }
      }
    }
    return summary;
  }
}
