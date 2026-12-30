import { randomUUID } from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pending_config_change (
  change_id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  chat_id TEXT,
  old_fingerprint TEXT NOT NULL,
  new_fingerprint TEXT NOT NULL,
  operation_json TEXT NOT NULL DEFAULT '{}',
  target_auth_epoch INTEGER,
  eligible_from INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_config_change_colleague_idx ON pending_config_change(colleague_id);
`;

export function ensureConfigChangesSchema(db) {
  db.exec(SCHEMA);
}

function mapRow(row) {
  if (!row) return null;
  let operation = {};
  try {
    const parsed = JSON.parse(row.operation_json ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) operation = parsed;
  } catch {
    // 损坏的操作快照不参与回滚决策，按未知处理。
  }
  return {
    changeId: row.change_id,
    colleagueId: row.colleague_id,
    scope: row.scope,
    chatId: row.chat_id ?? null,
    oldFingerprint: row.old_fingerprint,
    newFingerprint: row.new_fingerprint,
    operation,
    targetAuthEpoch: row.target_auth_epoch ?? null,
    eligibleFrom: row.eligible_from ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ConfigChangeLedger {
  constructor({ db, colleagueId, now = Date.now } = {}) {
    if (!db) throw new TypeError('ConfigChangeLedger 需要 SQLite 数据库');
    if (typeof colleagueId !== 'string' || colleagueId === '') throw new TypeError('ConfigChangeLedger 需要 colleagueId');
    this.db = db;
    this.colleagueId = colleagueId;
    this.now = typeof now === 'function' ? now : () => Date.now();
    ensureConfigChangesSchema(db);
  }

  getPending() {
    return mapRow(this.db.prepare(
      'SELECT * FROM pending_config_change WHERE colleague_id = ? ORDER BY created_at ASC, change_id ASC LIMIT 1',
    ).get(this.colleagueId));
  }

  begin({
    scope, chatId = null, oldFingerprint, newFingerprint, operation = {},
    targetAuthEpoch = null, eligibleFrom = null, changeId = randomUUID(), now = this.now(),
  }) {
    if (this.getPending()) throw new Error('已存在未解析的配置变更，禁止覆盖');
    const at = Math.trunc(now);
    this.db.prepare(`
      INSERT INTO pending_config_change(change_id, colleague_id, scope, chat_id, old_fingerprint, new_fingerprint,
        operation_json, target_auth_epoch, eligible_from, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      changeId, this.colleagueId, scope, chatId, oldFingerprint, newFingerprint,
      JSON.stringify(operation ?? {}), targetAuthEpoch, eligibleFrom, at, at,
    );
    return this.getPending();
  }

  confirm(changeId) {
    return this.db.prepare('DELETE FROM pending_config_change WHERE change_id = ? AND colleague_id = ?')
      .run(changeId, this.colleagueId).changes > 0;
  }

  cancel(changeId) {
    return this.confirm(changeId);
  }
}
