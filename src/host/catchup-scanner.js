import { normalizeHistoryMessage } from './feishu-history.js';

const CATCHUP_TTL_MS = 10 * 60 * 1000;
const PERIODIC_INTERVAL_MS = 5 * 60 * 1000;
const TICK_ITEM_BUDGET = 200;
const TICK_TIME_BUDGET_MS = 20_000;
const MAX_PAGES_PER_TICK = 20;
const MAX_SEEN_TOKENS = 200;
const MAX_PROTOCOL_RESTARTS = 3;
const BACKOFF_MS = [30_000, 120_000, 600_000];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_watermarks (
  chat_id TEXT PRIMARY KEY,
  colleague_id TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'group',
  last_observed_at INTEGER,
  covered_until INTEGER NOT NULL DEFAULT 0,
  last_message_id TEXT,
  last_scan_finished_at INTEGER,
  scan_status TEXT NOT NULL DEFAULT 'idle',
  scan_version INTEGER NOT NULL DEFAULT 0,
  scan_start_at INTEGER,
  scan_upper_at INTEGER,
  scan_page_token TEXT,
  scan_seen_tokens_json TEXT NOT NULL DEFAULT '[]',
  scan_last_create_time INTEGER,
  scan_last_message_id TEXT,
  scan_restarts INTEGER NOT NULL DEFAULT 0,
  scan_error TEXT,
  scan_next_at INTEGER,
  transport_failures INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

function backoffFor(failures) {
  return BACKOFF_MS[Math.min(Math.max(failures - 1, 0), BACKOFF_MS.length - 1)];
}

function mapRow(row) {
  if (!row) return null;
  let seen = [];
  try {
    const parsed = JSON.parse(row.scan_seen_tokens_json ?? '[]');
    if (Array.isArray(parsed)) seen = parsed.filter((item) => typeof item === 'string');
  } catch {
    seen = [];
  }
  return { ...row, seen };
}

export function ensureCatchupSchema(db) {
  db.exec(SCHEMA);
}

export class CatchupScanner {
  constructor({
    db, colleagueId, gateway, store, allowedGroups = [], logger = console, now = Date.now,
    normalize = null, onEligible = null,
  }) {
    if (!db || !gateway || !colleagueId) throw new TypeError('CatchupScanner 缺少必要依赖');
    this.db = db;
    this.colleagueId = colleagueId;
    this.gateway = gateway;
    this.store = store;
    this.allowedGroups = typeof allowedGroups === 'function' ? allowedGroups : () => allowedGroups;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.normalize = normalize;
    this.onEligible = onEligible;
    this.running = false;
    ensureCatchupSchema(db);
  }

  getRow(chatId) {
    return mapRow(this.db.prepare('SELECT * FROM chat_watermarks WHERE chat_id = ?').get(chatId));
  }

  unlockChat(chatId, { now = this.now() } = {}) {
    const row = this.getRow(chatId);
    if (!row) return null;
    const at = Math.trunc(now);
    const covered = Number(row.covered_until) || 0;
    const startAt = Math.max(covered, at - CATCHUP_TTL_MS);
    this.#save(chatId, {
      scanStatus: 'scanning',
      scanVersion: row.scan_version + 1,
      scanStartAt: startAt,
      scanUpperAt: at,
      scanPageToken: null,
      scanSeenTokens: [],
      scanLastCreateTime: null,
      scanLastMessageId: null,
      scanRestarts: 0,
      scanError: null,
      scanNextAt: null,
      transportFailures: 0,
    }, at);
    return this.getRow(chatId);
  }

  #save(chatId, patch) {
    const columns = {
      chatType: 'chat_type', lastObservedAt: 'last_observed_at', coveredUntil: 'covered_until',
      lastMessageId: 'last_message_id', lastScanFinishedAt: 'last_scan_finished_at', scanStatus: 'scan_status',
      scanVersion: 'scan_version', scanStartAt: 'scan_start_at', scanUpperAt: 'scan_upper_at',
      scanPageToken: 'scan_page_token', scanSeenTokens: 'scan_seen_tokens_json', scanLastCreateTime: 'scan_last_create_time',
      scanLastMessageId: 'scan_last_message_id', scanRestarts: 'scan_restarts', scanError: 'scan_error',
      scanNextAt: 'scan_next_at', transportFailures: 'transport_failures',
    };
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = columns[key];
      if (!column) continue;
      sets.push(`${column} = ?`);
      values.push(key === 'scanSeenTokens' ? JSON.stringify(value ?? []) : value);
    }
    sets.push('updated_at = ?');
    values.push(Math.trunc(this.now()), chatId);
    this.db.prepare(`UPDATE chat_watermarks SET ${sets.join(', ')} WHERE chat_id = ?`).run(...values);
  }

  #ensureRow(chatId, chatType) {
    let row = this.getRow(chatId);
    if (!row) {
      const at = Math.trunc(this.now());
      this.db.prepare(`
        INSERT INTO chat_watermarks (chat_id, colleague_id, chat_type, updated_at) VALUES (?, ?, ?, ?)
      `).run(chatId, this.colleagueId, chatType, at);
      row = this.getRow(chatId);
    } else if (row.chat_type !== chatType) {
      this.#save(chatId, { chatType });
      row = this.getRow(chatId);
    }
    return row;
  }

  #protocolFailure(chatId, row, error, now) {
    const restarts = row.scan_restarts + 1;
    const locked = restarts >= MAX_PROTOCOL_RESTARTS;
    this.#save(chatId, {
      scanStatus: locked ? 'paused_locked' : 'paused_retry',
      scanVersion: row.scan_version + 1,
      scanPageToken: null,
      scanSeenTokens: [],
      scanRestarts: restarts,
      scanError: typeof error === 'string' ? error.slice(0, 200) : 'protocol_error',
      scanNextAt: locked ? null : now + backoffFor(restarts),
      transportFailures: 0,
    });
    this.logger.warn?.(`[colleague-agent] 补拉扫描协议异常（${chatId}，第 ${restarts} 次${locked ? '，已锁定' : ''}）：${error}`);
  }

  #transportFailure(chatId, row, error, now) {
    const failures = row.transport_failures + 1;
    this.#save(chatId, {
      scanStatus: 'paused_retry',
      scanError: typeof error === 'string' ? error.slice(0, 200) : 'transport_error',
      scanNextAt: now + backoffFor(failures),
      transportFailures: failures,
    });
  }

  #shouldStartNewScan(row, now) {
    if (row.scan_status !== 'idle') return false;
    if (!row.last_scan_finished_at) return true;
    return now - row.last_scan_finished_at >= PERIODIC_INTERVAL_MS;
  }

  #startNewScan(chatId, row, now) {
    const covered = Number(row.covered_until) || 0;
    const earliest = now - CATCHUP_TTL_MS;
    const startAt = Math.max(covered > 0 ? covered - 2000 : earliest, earliest);
    this.#save(chatId, {
      scanStatus: 'scanning',
      scanVersion: row.scan_version + 1,
      scanStartAt: startAt,
      scanUpperAt: now,
      scanPageToken: null,
      scanSeenTokens: [],
      scanRestarts: 0,
      scanError: null,
      scanNextAt: null,
      transportFailures: 0,
    });
    return this.getRow(chatId);
  }

  #normalizeItem(item, chatId, chatType) {
    let status = null;
    try { status = this.gateway.getStatus?.(this.colleagueId) ?? null; } catch { status = null; }
    if (typeof this.normalize === 'function') return this.normalize(item, chatId, chatType);
    const message = normalizeHistoryMessage(item, chatId, {
      botOpenId: status?.botOpenId ?? null,
      appId: status?.appId ?? null,
    });
    if (message && chatType === 'p2p') message.chatType = 'p2p';
    return message;
  }

  #processItem(item, chatId, chatType, scanStartAt, now) {
    if (!item || typeof item !== 'object') return;
    if (item.deleted === true) return;
    const message = this.#normalizeItem(item, chatId, chatType);
    if (!message) return;
    let result = null;
    try {
      result = this.store.recordInboundMessage({ ...message, source: 'catchup' });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 补拉消息入库失败（${chatId} / ${message.messageId}）：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const fresh = result?.inserted === true;
    // 原始 create_time 缺失/非法时 normalize 会用 Date.now() 兜底（timeTrusted=false），不得据此判断“新鲜”。
    const eligible = fresh && message.timeTrusted !== false
      && message.createdAt >= now - CATCHUP_TTL_MS && message.createdAt >= scanStartAt
      && message.senderType === 'user'
      && (chatType === 'p2p' || message.mentionedAccount === true);
    if (eligible && typeof this.onEligible === 'function') {
      try {
        this.onEligible(message, chatId, chatType);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 补拉消息入队失败（${chatId} / ${message.messageId}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async scanChat(chatId, chatType = 'group') {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      let row = this.#ensureRow(chatId, chatType);
      let now = Math.trunc(this.now());
      if (row.scan_status === 'paused_locked') return { status: 'paused_locked' };
      if (row.scan_status === 'paused_retry') {
        if (!row.scan_next_at || now < row.scan_next_at) return { status: 'paused_retry' };
        const covered = Number(row.covered_until) || 0;
        const earliest = now - CATCHUP_TTL_MS;
        const startAt = row.scan_start_at ?? Math.max(covered > 0 ? covered - 2000 : earliest, earliest);
        this.#save(chatId, {
          scanStatus: 'scanning',
          scanVersion: row.scan_version + 1,
          scanStartAt: startAt,
          scanUpperAt: row.scan_upper_at ?? now,
          scanPageToken: null,
          scanSeenTokens: [],
          scanError: null,
          scanNextAt: null,
        });
        row = this.getRow(chatId);
      } else if (this.#shouldStartNewScan(row, now)) {
        row = this.#startNewScan(chatId, row, now);
      } else if (row.scan_status !== 'scanning') {
        return { status: row.scan_status };
      }

      const seen = new Set(row.seen);
      let pageToken = row.scan_page_token ?? '';
      let processed = 0;
      let pages = 0;
      const startedAt = Date.now();
      while (pages < MAX_PAGES_PER_TICK) {
        pages += 1;
        now = Math.trunc(this.now());
        let result;
        try {
          result = await this.gateway.listChatMessagesWindow(this.colleagueId, chatId, {
            startTime: row.scan_start_at,
            endTime: row.scan_upper_at,
            pageToken,
            pageSize: 50,
          });
        } catch (error) {
          if (error?.protocol === true || error?.outcome === 'protocol') {
            this.#protocolFailure(chatId, row, error instanceof Error ? error.message : String(error), now);
          } else {
            this.#transportFailure(chatId, row, error instanceof Error ? error.message : String(error), now);
          }
          return { status: this.getRow(chatId)?.scan_status ?? 'paused_retry' };
        }
        if (!result || !Array.isArray(result.items) || typeof result.hasMore !== 'boolean') {
          this.#protocolFailure(chatId, row, 'invalid_scan_response', now);
          return { status: this.getRow(chatId)?.scan_status };
        }
        for (const item of result.items) {
          this.#processItem(item, chatId, chatType, Number(row.scan_start_at), now);
          processed += 1;
          const createTime = Number(item?.create_time);
          if (Number.isFinite(createTime) && createTime > 0) {
            const createdAt = createTime < 1e11 ? createTime * 1000 : createTime;
            if (createdAt > (row.last_observed_at ?? 0)) {
              row = { ...row, last_observed_at: createdAt };
            }
            if (createdAt > (row.scan_last_create_time ?? 0)) {
              row = { ...row, scan_last_create_time: createdAt, scan_last_message_id: typeof item?.message_id === 'string' ? item.message_id : row.scan_last_message_id };
            }
          }
        }
        const nextToken = typeof result.pageToken === 'string' ? result.pageToken : '';
        if (result.hasMore === true) {
          if (nextToken === '') {
            this.#protocolFailure(chatId, row, 'has_more_without_token', now);
            return { status: this.getRow(chatId)?.scan_status };
          }
          if (seen.has(nextToken)) {
            this.#protocolFailure(chatId, row, 'page_token_loop', now);
            return { status: this.getRow(chatId)?.scan_status };
          }
          if (seen.size >= MAX_SEEN_TOKENS) {
            this.#protocolFailure(chatId, row, 'token_capacity', now);
            return { status: this.getRow(chatId)?.scan_status };
          }
          seen.add(nextToken);
          pageToken = nextToken;
          this.#save(chatId, {
            scanPageToken: pageToken,
            scanSeenTokens: [...seen],
            scanLastCreateTime: row.scan_last_create_time ?? null,
            scanLastMessageId: row.scan_last_message_id ?? null,
            lastObservedAt: row.last_observed_at ?? null,
          });
          if (processed >= TICK_ITEM_BUDGET || Date.now() - startedAt >= TICK_TIME_BUDGET_MS) {
            return { status: 'scanning', processed };
          }
          continue;
        }
        if (result.hasMore === false) {
          if (nextToken !== '') {
            this.#protocolFailure(chatId, row, 'end_with_token', now);
            return { status: this.getRow(chatId)?.scan_status };
          }
          this.#save(chatId, {
            scanStatus: 'idle',
            coveredUntil: row.scan_upper_at,
            lastScanFinishedAt: now,
            scanPageToken: null,
            scanSeenTokens: [],
            scanRestarts: 0,
            scanError: null,
            scanNextAt: null,
            transportFailures: 0,
            scanLastCreateTime: row.scan_last_create_time ?? null,
            scanLastMessageId: row.scan_last_message_id ?? null,
            lastObservedAt: row.last_observed_at ?? null,
          });
          return { status: 'idle', processed };
        }
        this.#protocolFailure(chatId, row, 'invalid_has_more', now);
        return { status: this.getRow(chatId)?.scan_status };
      }
      this.#save(chatId, {
        scanPageToken: pageToken,
        scanSeenTokens: [...seen],
        scanLastCreateTime: row.scan_last_create_time ?? null,
        scanLastMessageId: row.scan_last_message_id ?? null,
        lastObservedAt: row.last_observed_at ?? null,
      });
      return { status: 'scanning', processed };
    } finally {
      this.running = false;
    }
  }

  #chats() {
    const groups = [...new Set((this.allowedGroups() ?? []).filter((id) => typeof id === 'string' && id !== ''))]
      .map((chatId) => ({ chatId, chatType: 'group' }));
    let p2p = [];
    try {
      p2p = this.db.prepare("SELECT DISTINCT chat_id FROM messages WHERE chat_type = 'p2p' ORDER BY chat_id LIMIT 50")
        .all().map((row) => ({ chatId: row.chat_id, chatType: 'p2p' })).filter((item) => typeof item.chatId === 'string' && item.chatId !== '');
    } catch {
      p2p = [];
    }
    const seen = new Set();
    const combined = [];
    for (const entry of [...groups, ...p2p]) {
      if (seen.has(entry.chatId)) continue;
      seen.add(entry.chatId);
      combined.push(entry);
    }
    return combined;
  }

  async tick() {
    if (this.running) return [];
    const results = [];
    for (const { chatId, chatType } of this.#chats()) {
      try {
        results.push({ chatId, ...(await this.scanChat(chatId, chatType)) });
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 补拉扫描异常（${chatId}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return results;
  }
}
