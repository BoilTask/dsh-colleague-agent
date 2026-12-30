const UPLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
  expires_at INTEGER,
  PRIMARY KEY (colleague_id, kind, sha256, size, file_type)
);
`;

export function ensureAttachmentUploadSchema(db) {
  db.exec(SCHEMA);
  const columns = db.prepare('PRAGMA table_info(attachment_uploads)').all().map((row) => row.name);
  if (!columns.includes('expires_at')) {
    db.exec('ALTER TABLE attachment_uploads ADD COLUMN expires_at INTEGER');
  }
}

export class AttachmentUploadLedger {
  constructor({ db, now = Date.now } = {}) {
    if (!db) throw new TypeError('AttachmentUploadLedger 需要 SQLite 数据库');
    this.db = db;
    this.now = typeof now === 'function' ? now : () => Date.now();
    ensureAttachmentUploadSchema(db);
  }

  find({ colleagueId, kind, sha256, size, fileType = '', name = '', now = this.now() }) {
    const row = this.db.prepare(`
      SELECT upload_key, name, created_at, last_used_at, expires_at FROM attachment_uploads
      WHERE colleague_id = ? AND kind = ? AND sha256 = ? AND size = ? AND file_type = ?
    `).get(colleagueId, kind, sha256, Math.trunc(size), fileType);
    if (!row) return null;
    // 旧记录没有 expires_at，按最近使用时间补算有效期；避免迁移前的 key 永久有效。
    const expiresAt = row.expires_at !== null && row.expires_at !== undefined
      ? Number(row.expires_at)
      : Number(row.last_used_at) + UPLOAD_TTL_MS;
    if (expiresAt <= Math.trunc(now)) return null;
    if (kind !== 'image' && typeof name === 'string' && name !== '' && (row.name ?? '') !== name) return null;
    return {
      uploadKey: row.upload_key,
      name: row.name ?? null,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at ?? null,
    };
  }

  record({ colleagueId, kind, sha256, size, uploadKey, fileType = '', name = '', now = this.now() }) {
    if (typeof uploadKey !== 'string' || uploadKey === '') return null;
    const at = Math.trunc(now);
    const expiresAt = at + UPLOAD_TTL_MS;
    this.db.prepare(`
      INSERT INTO attachment_uploads(colleague_id, kind, sha256, size, file_type, upload_key, name, created_at, last_used_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(colleague_id, kind, sha256, size, file_type) DO UPDATE SET
        upload_key = excluded.upload_key,
        name = excluded.name,
        last_used_at = excluded.last_used_at,
        expires_at = excluded.expires_at
    `).run(colleagueId, kind, sha256, Math.trunc(size), fileType, uploadKey, name || null, at, at, expiresAt);
    return { uploadKey, name: name || null, createdAt: at, lastUsedAt: at, expiresAt };
  }

  touch({ colleagueId, kind, sha256, size, fileType = '', now = this.now() }) {
    const at = Math.trunc(now);
    this.db.prepare(`
      UPDATE attachment_uploads SET last_used_at = ?, expires_at = ?
      WHERE colleague_id = ? AND kind = ? AND sha256 = ? AND size = ? AND file_type = ?
    `).run(at, at + UPLOAD_TTL_MS, colleagueId, kind, sha256, Math.trunc(size), fileType);
  }

  remove({ colleagueId, kind, sha256, size, fileType = '' }) {
    return this.db.prepare(`
      DELETE FROM attachment_uploads
      WHERE colleague_id = ? AND kind = ? AND sha256 = ? AND size = ? AND file_type = ?
    `).run(colleagueId, kind, sha256, Math.trunc(size), fileType).changes > 0;
  }

  purgeOlderThan(cutoff) {
    return this.db.prepare('DELETE FROM attachment_uploads WHERE last_used_at < ?').run(Math.trunc(cutoff)).changes;
  }
}
