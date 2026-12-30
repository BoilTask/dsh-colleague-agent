const SCHEMA = `
CREATE TABLE IF NOT EXISTS credential_retirements (
  colleague_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'old',
  retire_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (colleague_id, ref)
);
CREATE INDEX IF NOT EXISTS credential_retirements_due_idx ON credential_retirements(retire_after);
`;

export function ensureCredentialRetirementsSchema(db) {
  db.exec(SCHEMA);
}

export class CredentialRetirementLedger {
  constructor({ db, now = Date.now } = {}) {
    if (!db) throw new TypeError('CredentialRetirementLedger 需要 SQLite 数据库');
    this.db = db;
    this.now = typeof now === 'function' ? now : () => Date.now();
    ensureCredentialRetirementsSchema(db);
  }

  record({ colleagueId, ref, reason = 'old', retireAfter, now = this.now() }) {
    if (typeof ref !== 'string' || ref === '') return;
    const at = Math.trunc(now);
    this.db.prepare(`
      INSERT INTO credential_retirements (colleague_id, ref, reason, retire_after, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(colleague_id, ref) DO UPDATE SET
        reason = excluded.reason,
        retire_after = MIN(credential_retirements.retire_after, excluded.retire_after),
        updated_at = excluded.updated_at
    `).run(colleagueId, ref, reason, Math.trunc(retireAfter ?? at), at, at);
  }

  listDue({ colleagueId = null, now = this.now() } = {}) {
    const at = Math.trunc(now);
    const rows = colleagueId
      ? this.db.prepare('SELECT * FROM credential_retirements WHERE colleague_id = ? AND retire_after <= ? ORDER BY retire_after ASC').all(colleagueId, at)
      : this.db.prepare('SELECT * FROM credential_retirements WHERE retire_after <= ? ORDER BY retire_after ASC').all(at);
    return rows;
  }

  listPending(colleagueId) {
    return this.db.prepare('SELECT * FROM credential_retirements WHERE colleague_id = ? ORDER BY retire_after ASC').all(colleagueId);
  }

  markRetired({ colleagueId, ref }) {
    this.db.prepare('DELETE FROM credential_retirements WHERE colleague_id = ? AND ref = ?').run(colleagueId, ref);
  }

  markFailed({ colleagueId, ref, error, now = this.now() }) {
    const at = Math.trunc(now);
    this.db.prepare(`
      UPDATE credential_retirements
      SET attempts = attempts + 1, last_error = ?, retire_after = ?, updated_at = ?
      WHERE colleague_id = ? AND ref = ?
    `).run(typeof error === 'string' ? error.slice(0, 300) : null, at + 60 * 60 * 1000, at, colleagueId, ref);
  }
}
