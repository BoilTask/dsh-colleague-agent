const AUDIT_INTERVAL_MS = 5 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_auth (
  chat_id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'group',
  allowed_config INTEGER NOT NULL DEFAULT 0,
  in_group INTEGER NOT NULL DEFAULT 1,
  authorized INTEGER NOT NULL DEFAULT 0,
  auth_epoch INTEGER NOT NULL DEFAULT 1,
  member_version INTEGER NOT NULL DEFAULT 0,
  eligible_from INTEGER NOT NULL DEFAULT 0,
  enable_eligible_from INTEGER NOT NULL DEFAULT 0,
  membership_verification_pending INTEGER NOT NULL DEFAULT 0,
  membership_verify_generation INTEGER NOT NULL DEFAULT 0,
  membership_requires_new_cycle INTEGER NOT NULL DEFAULT 0,
  membership_verify_reason TEXT,
  membership_last_audited_at INTEGER,
  membership_audit_next_at INTEGER,
  membership_audit_failures INTEGER NOT NULL DEFAULT 0,
  member_order_boundary_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_auth_colleague_idx ON chat_auth(colleague_id);
`;

export function ensureChatAuthSchema(db) {
  db.exec(SCHEMA);
  const columns = db.prepare('PRAGMA table_info(chat_auth)').all().map((row) => row.name);
  if (!columns.includes('membership_audit_failures')) {
    db.exec('ALTER TABLE chat_auth ADD COLUMN membership_audit_failures INTEGER NOT NULL DEFAULT 0');
  }
}

function mapRow(row) {
  if (!row) return null;
  return {
    chatId: row.chat_id,
    colleagueId: row.colleague_id,
    chatType: row.chat_type,
    allowedConfig: row.allowed_config === 1,
    inGroup: row.in_group === 1,
    authorized: row.authorized === 1,
    authEpoch: row.auth_epoch,
    memberVersion: row.member_version,
    eligibleFrom: row.eligible_from,
    enableEligibleFrom: row.enable_eligible_from,
    membershipVerificationPending: row.membership_verification_pending === 1,
    membershipVerifyGeneration: row.membership_verify_generation,
    membershipRequiresNewCycle: row.membership_requires_new_cycle === 1,
    membershipVerifyReason: row.membership_verify_reason ?? null,
    membershipLastAuditedAt: row.membership_last_audited_at ?? null,
    membershipAuditNextAt: row.membership_audit_next_at ?? null,
    membershipAuditFailures: row.membership_audit_failures ?? 0,
    memberOrderBoundaryAt: row.member_order_boundary_at,
    updatedAt: row.updated_at,
  };
}

export class ChatAuthStore {
  constructor({ db, colleagueId, now = Date.now } = {}) {
    if (!db) throw new TypeError('ChatAuthStore 需要 SQLite 数据库');
    if (typeof colleagueId !== 'string' || colleagueId === '') throw new TypeError('ChatAuthStore 需要 colleagueId');
    this.db = db;
    this.colleagueId = colleagueId;
    this.now = typeof now === 'function' ? now : () => Date.now();
    ensureChatAuthSchema(db);
  }

  getChat(chatId) {
    return mapRow(this.db.prepare('SELECT * FROM chat_auth WHERE chat_id = ? AND colleague_id = ?')
      .get(chatId, this.colleagueId));
  }

  listChats() {
    return this.db.prepare('SELECT * FROM chat_auth WHERE colleague_id = ? ORDER BY chat_id ASC')
      .all(this.colleagueId).map(mapRow);
  }

  #insert({ chatId, chatType = 'group', allowedConfig = false, inGroup = true, now }) {
    const allowed = allowedConfig ? 1 : 0;
    const inGroupValue = inGroup ? 1 : 0;
    const authorized = allowed && inGroupValue ? 1 : 0;
    const at = Math.trunc(now);
    const eligibleFrom = allowed && inGroupValue ? at : 0;
    this.db.prepare(`
      INSERT INTO chat_auth(chat_id, colleague_id, chat_type, allowed_config, in_group, authorized, auth_epoch,
        member_version, eligible_from, enable_eligible_from, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, 0, ?)
    `).run(chatId, this.colleagueId, chatType, allowed, inGroupValue, authorized, eligibleFrom, at);
    return this.getChat(chatId);
  }

  #update(chatId, patch, now) {
    const keys = Object.keys(patch);
    const sets = keys.map((key) => `${key} = ?`).join(', ');
    this.db.prepare(`UPDATE chat_auth SET ${sets}, updated_at = ? WHERE chat_id = ? AND colleague_id = ?`)
      .run(...keys.map((key) => patch[key]), Math.trunc(now), chatId, this.colleagueId);
    return this.getChat(chatId);
  }

  ensureChat({ chatId, chatType = 'group', allowedConfig = false, inGroup = true, now = this.now() }) {
    return this.getChat(chatId) ?? this.#insert({ chatId, chatType, allowedConfig, inGroup, now });
  }

  setAllowedConfig({ chatId, allowed, chatType = 'group', now = this.now() }) {
    const existing = this.getChat(chatId);
    if (!existing) {
      const chat = this.#insert({ chatId, chatType, allowedConfig: allowed, inGroup: true, now });
      return { changed: true, chat };
    }
    const target = allowed ? 1 : 0;
    if ((existing.allowedConfig ? 1 : 0) === target) {
      const authorized = existing.allowedConfig && existing.inGroup && !existing.membershipVerificationPending ? 1 : 0;
      const chat = authorized === (existing.authorized ? 1 : 0) && existing.chatType === chatType
        ? existing
        : this.#update(chatId, { authorized, chat_type: chatType }, now);
      return { changed: false, chat };
    }
    const at = Math.trunc(now);
    if (allowed) {
      const usable = existing.inGroup && !existing.membershipVerificationPending;
      const chat = this.#update(chatId, {
        allowed_config: 1,
        chat_type: chatType,
        auth_epoch: existing.authEpoch + 1,
        authorized: usable ? 1 : 0,
        eligible_from: usable ? at : 0,
        enable_eligible_from: at,
      }, at);
      return { changed: true, chat };
    }
    const chat = this.#update(chatId, {
      allowed_config: 0,
      chat_type: chatType,
      auth_epoch: existing.authEpoch + 1,
      authorized: 0,
      eligible_from: 0,
      enable_eligible_from: at,
    }, at);
    return { changed: true, chat };
  }

  syncFromConfig({ chatId, allowed, chatType = 'group', now = this.now() }) {
    const existing = this.getChat(chatId);
    if (!existing) {
      const chat = this.#insert({ chatId, chatType, allowedConfig: allowed, inGroup: true, now });
      return { changed: true, chat };
    }
    return this.setAllowedConfig({ chatId, allowed, chatType, now });
  }

  applyMemberEvent({ chatId, kind, eventTime = null, trusted = true, now = this.now() }) {
    const at = Math.trunc(now);
    const existing = this.getChat(chatId);
    const row = existing ?? this.#insert({ chatId, chatType: 'group', allowedConfig: false, inGroup: kind === 'bot_added', now: at });
    const trustedTime = trusted && Number.isFinite(Number(eventTime)) && Number(eventTime) > 0;
    if (!trustedTime) {
      const pending = this.#update(chatId, {
        authorized: 0,
        membership_verification_pending: 1,
        membership_verify_generation: row.membershipVerificationPending
          ? row.membershipVerifyGeneration
          : row.membershipVerifyGeneration + 1,
        membership_requires_new_cycle: 1,
        membership_verify_reason: 'event',
        member_order_boundary_at: Math.max(row.memberOrderBoundaryAt, at),
        membership_audit_next_at: null,
      }, at);
      return { applied: false, reason: 'missing_time', chat: pending };
    }
    const time = Math.trunc(Number(eventTime));
    if (time <= row.memberOrderBoundaryAt) {
      const pending = !row.membershipVerificationPending
        ? this.#update(chatId, {
          authorized: 0,
          membership_verification_pending: 1,
          membership_verify_generation: row.membershipVerifyGeneration + 1,
          membership_requires_new_cycle: 1,
          membership_verify_reason: 'event',
          member_order_boundary_at: Math.max(row.memberOrderBoundaryAt, at),
          membership_audit_next_at: null,
        }, at)
        : row;
      return { applied: false, reason: 'out_of_order', chat: pending };
    }
    if (kind === 'bot_removed') {
      const chat = this.#update(chatId, {
        in_group: 0,
        authorized: 0,
        auth_epoch: row.authEpoch + 1,
        member_version: row.memberVersion + 1,
        eligible_from: 0,
        enable_eligible_from: at,
        member_order_boundary_at: time,
      }, at);
      return { applied: true, reason: 'applied', chat };
    }
    const usable = row.allowedConfig && !row.membershipVerificationPending;
    const chat = this.#update(chatId, {
      in_group: 1,
      authorized: usable ? 1 : 0,
      auth_epoch: row.authEpoch + 1,
      member_version: row.memberVersion + 1,
      eligible_from: at,
      enable_eligible_from: at,
      member_order_boundary_at: time,
    }, at);
    return { applied: true, reason: 'applied', chat };
  }

  beginMembershipAudit({ chatId, now = this.now() }) {
    const existing = this.ensureChat({ chatId, now });
    if (existing.membershipVerificationPending) return existing;
    // 例行审计是复核，不是成员事件：保持当前授权，等回源给出明确结果再决定是否撤销。
    return existing;
  }

  completeMembershipAudit({ chatId, inGroup, now = this.now() }) {
    const row = this.ensureChat({ chatId, now });
    const at = Math.trunc(now);
    const targetInGroup = inGroup ? 1 : 0;
    const changed = (row.inGroup ? 1 : 0) !== targetInGroup;
    const newCycle = row.membershipRequiresNewCycle || row.membershipVerifyReason === 'event' || changed;
    const usable = row.allowedConfig && targetInGroup === 1;
    const chat = this.#update(chatId, {
      in_group: targetInGroup,
      membership_verification_pending: 0,
      membership_requires_new_cycle: 0,
      membership_verify_reason: null,
      authorized: usable ? 1 : 0,
      auth_epoch: newCycle ? row.authEpoch + 1 : row.authEpoch,
      member_version: newCycle ? row.memberVersion + 1 : row.memberVersion,
      eligible_from: newCycle ? (usable ? at : 0) : (usable ? row.eligibleFrom : 0),
      enable_eligible_from: newCycle ? at : row.enableEligibleFrom,
      membership_last_audited_at: at,
      membership_audit_next_at: at + AUDIT_INTERVAL_MS,
      membership_audit_failures: 0,
    }, at);
    return { changed: newCycle, chat };
  }

  listMembershipCandidates({ now = this.now() } = {}) {
    const at = Math.trunc(now);
    return this.db.prepare(`
      SELECT * FROM chat_auth
      WHERE colleague_id = ? AND chat_type = 'group'
        AND (allowed_config = 1 OR membership_verification_pending = 1)
        AND COALESCE(membership_audit_next_at, 0) <= ?
      ORDER BY chat_id ASC
    `).all(this.colleagueId, at).map(mapRow);
  }

  recoverRoutineAudits({ now = this.now() } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM chat_auth
      WHERE colleague_id = ? AND chat_type = 'group'
        AND membership_verification_pending = 1
        AND membership_verify_reason = 'audit'
        AND membership_requires_new_cycle = 0
    `).all(this.colleagueId).map(mapRow);
    for (const row of rows) {
      this.#update(row.chatId, {
        membership_verification_pending: 0,
        membership_verify_reason: null,
        authorized: row.allowedConfig && row.inGroup ? 1 : 0,
      }, now);
    }
    return rows.length;
  }

  failMembershipAudit({ chatId, now = this.now() }) {
    const row = this.ensureChat({ chatId, now });
    const at = Math.trunc(now);
    const failures = (row.membershipAuditFailures ?? 0) + 1;
    const backoff = failures >= 3 ? 10 * 60 * 1000 : (failures === 2 ? 2 * 60 * 1000 : 30 * 1000);
    const patch = {
      membership_audit_failures: failures,
      membership_audit_next_at: at + backoff,
    };
    const legacyRoutineAudit = row.membershipVerificationPending
      && row.membershipVerifyReason === 'audit'
      && !row.membershipRequiresNewCycle;
    if (legacyRoutineAudit) {
      // 旧版本例行审计会先撤权；依赖故障无法核验时按最近已知成员状态恢复授权，后续审计成功仍会纠偏。
      patch.membership_verification_pending = 0;
      patch.membership_verify_reason = null;
      patch.authorized = row.allowedConfig && row.inGroup ? 1 : 0;
    }
    const chat = this.#update(chatId, patch, at);
    return { failures, backoff, chat };
  }

  checkEligibility({ chatId, createdAt, messageId = null, now = this.now() }) {
    const chat = this.getChat(chatId);
    if (!chat) return { allowed: true, reason: 'untracked', chat: null };
    if (chat.membershipVerificationPending) return { allowed: false, reason: 'membership_pending', chat };
    if (!chat.authorized) return { allowed: false, reason: 'unauthorized', chat };
    const created = Number(createdAt);
    if (Number.isFinite(created) && created < chat.eligibleFrom) {
      if (this.#isEnableTrigger({ chatId, messageId, authEpoch: chat.authEpoch })) {
        return { allowed: true, reason: 'enable_trigger', chat };
      }
      return { allowed: false, reason: 'before_eligible', chat };
    }
    return { allowed: true, reason: 'authorized', chat };
  }

  // 自助启用把 eligible_from 推到启用完成时刻，触发启用的那条消息创建时间必然更早；
  // 只对该意图绑定、且仍属于当前授权周期的那一条放行，不回拨群级资格窗口。
  #isEnableTrigger({ chatId, messageId, authEpoch }) {
    if (typeof messageId !== 'string' || messageId === '') return false;
    try {
      const row = this.db.prepare(`
        SELECT 1 AS matched FROM enable_intents
        WHERE colleague_id = ? AND chat_id = ? AND trigger_message_id = ?
          AND status = 'completed' AND bound_auth_epoch = ?
        LIMIT 1
      `).get(this.colleagueId, chatId, messageId, authEpoch);
      return row !== undefined;
    } catch {
      // enable_intents 由 openColleagueStore 建表；只有单独构造的局部库可能缺表，缺表时按无例外处理。
      return false;
    }
  }
}
