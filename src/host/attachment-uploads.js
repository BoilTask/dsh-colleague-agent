const SCHEMA = `
CREATE TABLE IF NOT EXISTS attachment_uploads (
  colleague_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  file_type TEXT NOT NULL DEFAULT '',
  upload_key TEXT NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  PRIMARY KEY (colleague_id, kind, sha256, size, file_type)
);
`;

export function ensureAttachmentUploadSchema(db) {
  db.exec(SCHEMA);
}

export class AttachmentUploadLedger {
  constructor({ db, now = Date.now } = {}) {
    if (!db) throw new TypeError('AttachmentUploadLedger 需要 SQLite 数据库');
    this.db = db;
    this.now = typeof now === 'function' ? now : () => Date.now();
    ensureAttachmentUploadSchema(db);
  }

  find({ colleagueId, kind, sha256, size, fileType = '' }) {
    const row = this.db.prepare(`
      SELECT upload_key, name, created_at, last_used_at FROM attachment_uploads
      WHERE colleague_id = ? AND kind = ? AND sha256 = ? AND size = ? AND file_type = ?
    `).get(colleagueId, kind, sha256, Math.trunc(size), fileType);
    if (!row) return null;
    return {
      uploadKey: row.upload_key,
      name: row.name ?? null,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    };
  }

  record({ colleagueId, kind, sha256, size, uploadKey, fileType = '', name = '', now = this.now() }) {
    if (typeof uploadKey !== 'string' || uploadKey === '') return null;
    const at = Math.trunc(now);
    this.db.prepare(`
      INSERT INTO attachment_uploads(colleague_id, kind, sha256, size, file_type, upload_key, name, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(colleague_id, kind, sha256, size, file_type) DO UPDATE SET
        upload_key = excluded.upload_key,
        name = excluded.name,
        last_used_at = excluded.last_used_at
    `).run(colleagueId, kind, sha256, Math.trunc(size), fileType, uploadKey, name || null, at, at);
    return { uploadKey, name: name || null, createdAt: at, lastUsedAt: at };
  }

  touch({ colleagueId, kind, sha256, size, fileType = '', now = this.now() }) {
    this.db.prepare(`
      UPDATE attachment_uploads SET last_used_at = ?
      WHERE colleague_id = ? AND kind = ? AND sha256 = ? AND size = ? AND file_type = ?
    `).run(Math.trunc(now), colleagueId, kind, sha256, Math.trunc(size), fileType);
  }

  purgeOlderThan(cutoff) {
    return this.db.prepare('DELETE FROM attachment_uploads WHERE last_used_at < ?').run(Math.trunc(cutoff)).changes;
  }
}
