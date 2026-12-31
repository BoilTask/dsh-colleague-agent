import { randomBytes, randomUUID } from 'node:crypto';
import { buildApprovalCard, buildAttachmentReviewCard } from './cards.js';
import {
  DEFAULT_LOCALE,
  createTranslator,
  currentLocale,
  registerTranslations,
  withLocale,
} from './i18n.js';
import { buildAuthorization, describeAuthorized } from './interaction-auth.js';
import { localeFromTag } from '../shared/language.js';
import { messageThreadKey } from './topic.js';

export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

const t = createTranslator('approval-broker');

registerTranslations('approval-broker', {
  'service.stopped': { zh: '审批功能已停止', en: 'Approval service is unavailable' },
  'action.unrecognized': { zh: '无法识别的审批操作', en: 'Unrecognized approval action' },
  'review.ended': { zh: '这条附件检查已结束或已失效', en: 'This attachment review has ended or expired' },
  'review.confirmed': {
    zh: '已确认可以发送，附件将在本轮回复后发出',
    en: 'Confirmed. The attachment will be sent after this reply.',
  },
  'approval.expired': { zh: '这条审批已失效或已处理', en: 'This approval has expired or already been handled' },
  'approval.approved': { zh: '已批准（仅本次有效）', en: 'Approved (this request only)' },
  'approval.rejected': { zh: '已拒绝本次操作', en: 'Rejected this action' },
  'error.adminsOnly': { zh: '无权限：仅管理员可操作', en: 'Unauthorized: admins only' },
  'error.unauthorized': {
    zh: '无权限：本次仅 {people} 可操作',
    en: 'Unauthorized: only {people} can act on this request',
  },
  'notice.unauthorized': {
    zh: '无权限：本次仅 {people} 可操作。',
    en: 'Unauthorized: only {people} can act on this request.',
  },
  'actor.admin': { zh: '管理员', en: 'admin' },
  'actor.adminTriggerer': { zh: '管理员/触发者', en: 'admin/triggerer' },
  'actor.triggerer': { zh: '触发者', en: 'triggerer' },
  'actor.admins': { zh: '管理员', en: 'admins' },
  'fallback.colleagueLabel': { zh: 'AI 同事', en: 'AI colleague' },
});

function normalizeLocale(locale) {
  return localeFromTag(locale, DEFAULT_LOCALE);
}

function toastResponse(type, key, params = {}) {
  return { toast: { type, content: t(key, params) } };
}

function describeAuthorizedActors(people) {
  if (normalizeLocale(currentLocale()) !== 'en-US') return describeAuthorized(people);
  if (!Array.isArray(people) || people.length === 0) return t('actor.admins');
  return people.map((person) => {
    const name = typeof person?.name === 'string' ? person.name.trim() : '';
    const id = typeof person?.id === 'string' ? person.id.trim() : '';
    const roleKey = person?.role === 'admin'
      ? 'actor.admin'
      : (person?.role === 'admin+triggerer' ? 'actor.adminTriggerer' : 'actor.triggerer');
    const role = t(roleKey);
    return name !== '' && name !== id ? `${name} (${role})` : role;
  }).filter((item) => item !== '').join(', ');
}

function safeMessage(error) {
  let message = error instanceof Error ? error.message : String(error ?? '未知错误');
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  message = message.replace(/\s+/g, ' ').trim();
  return message.length > 250 ? `${message.slice(0, 250)}…` : (message || '未知错误');
}

function cardEvent(payload) {
  if (payload && typeof payload === 'object' && payload.event && typeof payload.event === 'object') {
    return payload.event;
  }
  return payload;
}

export class ApprovalBroker {
  #pending = new Map();
  #byCode = new Map();
  #reviewOverrides = new Map();
  #disposed = false;

  constructor({
    gateway,
    logger = console,
    now = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    timeoutMs = APPROVAL_TIMEOUT_MS,
    storeFor = null,
  } = {}) {
    if (!gateway || typeof gateway.replyCard !== 'function' || typeof gateway.updateCard !== 'function') {
      throw new TypeError('ApprovalBroker 需要支持卡片的 gateway');
    }
    this.gateway = gateway;
    this.logger = logger;
    this.now = now;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timeoutMs = timeoutMs;
    this.storeFor = typeof storeFor === 'function' ? storeFor : null;
  }

  #newCode() {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const code = randomBytes(3).toString('hex').toUpperCase();
      if (!this.#byCode.has(code)) return code;
    }
    return randomBytes(4).toString('hex').toUpperCase();
  }

  #remove(entry, { keepPersisted = false } = {}) {
    this.#pending.delete(entry.id);
    if (this.#byCode.get(entry.code) === entry) this.#byCode.delete(entry.code);
    if (keepPersisted) return;
    this.#deletePersisted(entry);
  }

  #deletePersisted(entry) {
    try {
      this.storeFor?.(entry.colleagueId)?.deletePendingApproval?.(entry.id);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 清理持久化审批记录失败：${entry.colleagueId} / ${entry.id} / ${safeMessage(error)}`);
    }
  }

  #persist(entry) {
    try {
      this.storeFor?.(entry.colleagueId)?.savePendingApproval?.(entry);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 保存待审批记录失败：${entry.colleagueId} / ${entry.id} / ${safeMessage(error)}`);
    }
  }

  #persistReview(entry) {
    try {
      this.storeFor?.(entry.colleagueId)?.saveAttachmentReview?.(entry);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 保存附件审核记录失败：${entry.colleagueId} / ${entry.id} / ${safeMessage(error)}`);
    }
  }

  #deleteReview(entry) {
    try {
      this.storeFor?.(entry.colleagueId)?.deleteAttachmentReview?.(entry.id);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 清理附件审核记录失败：${entry.colleagueId} / ${entry.id} / ${safeMessage(error)}`);
    }
  }

  #buildCard(entry, status, decidedBy) {
    return withLocale(entry.locale, () => buildApprovalCard({
      label: entry.colleagueLabel,
      requester: entry.requesterName,
      requesterId: entry.requesterId,
      toolName: entry.toolName,
      summary: entry.argsSummary,
      reason: entry.reason,
      code: entry.code,
      expiresAt: entry.expiresAt,
      status,
      decidedBy,
      approvalId: entry.id,
      authorizedPeople: entry.authorizedPeople,
      adminsOnly: entry.adminsOnly === true,
    }));
  }

  async #updateCardSafe(entry, status, decidedBy) {
    if (!entry.messageId) return true;
    return withLocale(entry.locale, async () => {
      try {
        await this.gateway.updateCard(entry.colleagueId, entry.messageId, this.#buildCard(entry, status, decidedBy));
        return true;
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 更新审批卡片失败：${entry.colleagueId} / ${entry.messageId} / ${safeMessage(error)}`);
        return false;
      }
    });
  }

  async #settle(entry, outcome, { status = null, decidedBy = null, skipCardUpdate = false } = {}) {
    if (!entry || entry.settled) return false;
    return withLocale(entry.locale, async () => {
      entry.settled = true;
      entry.status = status ?? (outcome === 'allowed-once' ? 'approved' : (outcome === 'rejected' ? 'rejected' : 'cancelled'));
      entry.decidedBy = decidedBy;
      if (entry.timer !== null) {
        this.clearTimeoutFn(entry.timer);
        entry.timer = null;
      }
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
      this.#remove(entry, { keepPersisted: true });
      if (entry.messageId) {
        this.#persist(entry);
        const updated = skipCardUpdate ? true : await this.#updateCardSafe(entry, entry.status, decidedBy);
        if (updated) this.#deletePersisted(entry);
      }
      try {
        entry.resolve(outcome);
      } catch {
        // resolve 不应失败。
      }
      return true;
    });
  }

  async #expire(entry) {
    if (entry.settled) return;
    this.logger.info?.(`[colleague-agent] 工具审批超时，已拒绝：${entry.colleagueId} / ${entry.toolName} / ${entry.code}`);
    await this.#settle(entry, 'rejected', { status: 'expired' });
  }

  async request({
    colleague,
    chatId,
    replyToMessageId,
    replyInThread = false,
    requesterName = '',
    requesterId = '',
    toolName = '',
    argsSummary = '',
    reason = '',
    triggerers = [],
    adminsOnly = true,
    signal = null,
  }) {
    if (this.#disposed) return 'unavailable';
    const strict = adminsOnly === true;
    const authorization = buildAuthorization(colleague, triggerers, { adminsOnly: strict });
    if (authorization.ids.size === 0) {
      this.logger.info?.(`[colleague-agent] 没有可操作的审批人，已拒绝工具审批：${colleague?.id} / ${toolName}`);
      return 'rejected';
    }
    if (signal?.aborted) return 'cancelled';
    if (typeof replyToMessageId !== 'string' || replyToMessageId === '') return 'unavailable';
    const id = randomUUID();
    const code = this.#newCode();
    const createdAt = this.now();
    const expiresAt = createdAt + this.timeoutMs;
    const entry = {
      id,
      code,
      locale: currentLocale(),
      colleagueId: colleague.id,
      colleagueLabel: colleague.label,
      chatId,
      replyToMessageId,
      replyInThread: Boolean(replyInThread),
      requesterName,
      requesterId,
      toolName,
      argsSummary,
      reason,
      adminsOnly: strict,
      authorizedIds: authorization.ids,
      authorizedPeople: authorization.list,
      status: 'pending',
      createdAt,
      expiresAt,
      messageId: null,
      timer: null,
      settled: false,
      signal,
      onAbort: null,
      resolve: null,
    };
    const decision = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    this.#pending.set(id, entry);
    this.#byCode.set(code, entry);
    let sent;
    try {
      sent = await this.gateway.replyCard(colleague.id, replyToMessageId, buildApprovalCard({
        label: colleague.label,
        requester: requesterName,
        requesterId,
        toolName,
        summary: argsSummary,
        reason,
        code,
        expiresAt,
        status: 'pending',
        approvalId: id,
        authorizedPeople: entry.authorizedPeople,
        adminsOnly: entry.adminsOnly === true,
      }), { replyInThread: entry.replyInThread });
    } catch (error) {
      this.#remove(entry);
      this.logger.warn?.(`[colleague-agent] 发送审批卡片失败，已拒绝工具调用：${colleague.id} / ${toolName} / ${safeMessage(error)}`);
      return 'unavailable';
    }
    entry.messageId = sent.providerMessageId;
    if (entry.settled) {
      // 卡片发送期间已被取消/停用：补一次终态更新，避免卡片停在等待状态。
      this.#persist(entry);
      const updated = await this.#updateCardSafe(entry, entry.status, entry.decidedBy);
      if (updated) this.#deletePersisted(entry);
      return decision;
    }
    this.#persist(entry);
    entry.timer = this.setTimeoutFn(() => {
      void withLocale(entry.locale, () => this.#expire(entry));
    }, this.timeoutMs);
    entry.timer?.unref?.();
    if (signal) {
      entry.onAbort = () => {
        void withLocale(entry.locale, () => this.#settle(entry, 'cancelled', { status: 'cancelled' }));
      };
      signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    return decision;
  }

  beginReviewOverride({
    colleague,
    chatId,
    fileName = '',
    replyInThread = false,
    signal = null,
  } = {}) {
    if (this.#disposed) return null;
    if (!colleague?.id || typeof chatId !== 'string' || chatId === '') return null;
    if (signal?.aborted) return null;
    const authorization = buildAuthorization(colleague, [], { adminsOnly: true });
    if (authorization.ids.size === 0) return null;
    const entry = {
      id: randomUUID(),
      locale: currentLocale(),
      colleagueId: colleague.id,
      colleagueLabel: typeof colleague.label === 'string' ? colleague.label : '',
      chatId,
      fileName: typeof fileName === 'string' ? fileName : '',
      replyInThread: Boolean(replyInThread),
      authorizedIds: authorization.ids,
      authorizedPeople: authorization.list,
      messageId: null,
      settled: false,
      outcome: null,
      decidedBy: null,
      signal,
      onAbort: null,
      resolve: null,
      createdAt: this.now(),
    };
    const decision = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    this.#reviewOverrides.set(entry.id, entry);
    this.#persistReview(entry);
    if (signal) {
      entry.onAbort = () => {
        this.#settleReviewOverride(entry, 'cancelled');
      };
      signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    return {
      id: entry.id,
      decision,
      attachMessage: (messageId) => {
        entry.messageId = typeof messageId === 'string' && messageId !== '' ? messageId : null;
        this.#persistReview(entry);
      },
      cancel: () => this.#settleReviewOverride(entry, 'cancelled'),
    };
  }

  #settleReviewOverride(entry, outcome, decidedBy = null) {
    if (!entry) return null;
    return withLocale(entry.locale, () => {
      if (entry.settled) return entry.outcome;
      entry.settled = true;
      entry.outcome = outcome;
      entry.decidedBy = decidedBy;
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
      this.#reviewOverrides.delete(entry.id);
      this.#deleteReview(entry);
      try {
        entry.resolve(outcome);
      } catch {
        // resolve 不应失败。
      }
      return outcome;
    });
  }

  async decideFromCard(colleagueId, payload) {
    if (this.#disposed) return toastResponse('info', 'service.stopped');
    const event = cardEvent(payload);
    const operator = typeof event?.operator?.open_id === 'string' ? event.operator.open_id : null;
    const value = event?.action?.value;
    const chatId = event?.context?.open_chat_id ?? event?.open_chat_id ?? null;
    const action = value !== null && typeof value === 'object' ? value : null;
    if (action?.action === 'approve_attachment_review') {
      if (!operator) return toastResponse('warning', 'action.unrecognized');
      const reviewId = typeof action.reviewId === 'string' ? action.reviewId : '';
      const entry = reviewId === '' ? null : this.#reviewOverrides.get(reviewId);
      if (!entry) return toastResponse('info', 'review.ended');
      return withLocale(entry.locale, async () => {
        if (entry.colleagueId !== colleagueId || (chatId && entry.chatId !== chatId)) {
          return toastResponse('info', 'review.ended');
        }
        if (!entry.authorizedIds.has(operator)) {
          this.logger.info?.(`[colleague-agent] 无权限成员尝试确认附件发送，已忽略：${colleagueId} / ${entry.fileName} / ${operator}`);
          return toastResponse('error', 'error.adminsOnly');
        }
        this.#settleReviewOverride(entry, 'allowed', operator);
        this.logger.info?.(`[colleague-agent] 管理员在审核期间确认附件可发送：${colleagueId} / ${entry.fileName} / ${operator}`);
        return toastResponse('success', 'review.confirmed');
      });
    }
    if (!operator || !action || typeof action.approvalId !== 'string') {
      return toastResponse('warning', 'action.unrecognized');
    }
    const outcome = action.decision === 'allow' ? 'allowed-once' : (action.decision === 'deny' ? 'rejected' : null);
    if (outcome === null) return toastResponse('warning', 'action.unrecognized');
    const entry = this.#pending.get(action.approvalId);
    if (!entry) return toastResponse('info', 'approval.expired');
    return withLocale(entry.locale, async () => {
      if (entry.colleagueId !== colleagueId || (chatId && entry.chatId !== chatId)) {
        return toastResponse('info', 'approval.expired');
      }
      if (!entry.authorizedIds.has(operator)) {
        this.logger.info?.(`[colleague-agent] 无权限成员尝试审批，已忽略：${colleagueId} / ${entry.toolName} / ${operator}`);
        return toastResponse('error', 'error.unauthorized', { people: describeAuthorizedActors(entry.authorizedPeople) });
      }
      const status = outcome === 'allowed-once' ? 'approved' : 'rejected';
      await this.#settle(entry, outcome, {
        status,
        decidedBy: operator,
        skipCardUpdate: true,
      });
      return {
        toast: {
          type: outcome === 'allowed-once' ? 'success' : 'info',
          content: t(outcome === 'allowed-once' ? 'approval.approved' : 'approval.rejected'),
        },
        card: { type: 'raw', data: this.#buildCard(entry, status, operator) },
      };
    });
  }

  async handleTextCommand(colleague, message) {
    if (this.#disposed) return false;
    const raw = typeof message?.contentText === 'string'
      ? message.contentText.replace(/@_user_\d+/g, ' ').trim()
      : '';
    const match = /^(批准|拒绝|approve|reject)\s*([0-9A-Fa-f]{4,10})$/i.exec(raw);
    if (!match) return false;
    const entry = this.#byCode.get(match[2].toUpperCase());
    if (!entry || entry.colleagueId !== colleague.id || entry.chatId !== message.chatId) return false;
    const keyword = match[1].toLowerCase();
    const isEnglishCommand = keyword === 'approve' || keyword === 'reject';
    if (isEnglishCommand && normalizeLocale(entry.locale) !== 'en-US' && normalizeLocale(currentLocale()) !== 'en-US') {
      return false;
    }
    return withLocale(entry.locale, async () => {
      if (!entry.authorizedIds.has(message.senderId)) {
        this.logger.info?.(`[colleague-agent] 无权限成员尝试审批，已回复提示：${colleague.id} / ${entry.toolName} / ${message.senderId}`);
        const notice = t('notice.unauthorized', { people: describeAuthorizedActors(entry.authorizedPeople) });
        try {
          await this.gateway.replyText?.(entry.colleagueId, message.messageId, notice, {
            replyInThread: messageThreadKey(message) !== '',
          });
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 发送无权限提示失败：${colleague.id} / ${message.messageId} / ${safeMessage(error)}`);
        }
        return true;
      }
      const outcome = keyword === '批准' || keyword === 'approve' ? 'allowed-once' : 'rejected';
      await this.#settle(entry, outcome, {
        status: outcome === 'allowed-once' ? 'approved' : 'rejected',
        decidedBy: message.senderId,
      });
      return true;
    });
  }

  pendingCount(colleagueId = null) {
    if (colleagueId === null) return this.#pending.size;
    return [...this.#pending.values()].filter((entry) => entry.colleagueId === colleagueId).length;
  }

  async cancelColleague(colleagueId) {
    const entries = [...this.#pending.values()].filter((entry) => entry.colleagueId === colleagueId);
    await Promise.allSettled(entries.map((entry) => this.#settle(entry, 'cancelled', { status: 'cancelled' })));
    for (const entry of [...this.#reviewOverrides.values()]) {
      if (entry.colleagueId === colleagueId) this.#settleReviewOverride(entry, 'cancelled');
    }
  }

  async recoverStale(colleagueId) {
    if (this.#disposed) return 0;
    const store = this.storeFor?.(colleagueId);
    if (!store || typeof store.listPendingApprovals !== 'function') return 0;
    let rows = [];
    try {
      rows = store.listPendingApprovals(colleagueId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取遗留审批记录失败：${colleagueId} / ${safeMessage(error)}`);
      return 0;
    }
    let recovered = 0;
    for (const payload of Array.isArray(rows) ? rows : []) {
      if (!payload || typeof payload.id !== 'string' || this.#pending.has(payload.id)) continue;
      const entry = {
        ...payload,
        locale: normalizeLocale(payload.locale),
        authorizedIds: new Set(Array.isArray(payload.authorizedIds) ? payload.authorizedIds : []),
        authorizedPeople: Array.isArray(payload.authorizedPeople) ? payload.authorizedPeople : [],
      };
      const status = payload.settled === true && typeof payload.status === 'string'
        ? payload.status
        : (Number(payload.expiresAt) <= this.now() ? 'expired' : 'cancelled');
      const decidedBy = typeof payload.decidedBy === 'string' && payload.decidedBy !== '' ? payload.decidedBy : null;
      const updated = await this.#updateCardSafe(entry, status, decidedBy);
      if (!updated) continue;
      try {
        store.deletePendingApproval?.(payload.id);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 清理遗留审批记录失败：${colleagueId} / ${payload.id} / ${safeMessage(error)}`);
      }
      recovered += 1;
    }
    let reviewRows = [];
    try {
      reviewRows = typeof store.listAttachmentReviews === 'function' ? store.listAttachmentReviews(colleagueId) : [];
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取遗留附件审核记录失败：${colleagueId} / ${safeMessage(error)}`);
      reviewRows = [];
    }
    for (const payload of Array.isArray(reviewRows) ? reviewRows : []) {
      if (!payload || typeof payload.id !== 'string' || this.#reviewOverrides.has(payload.id)) continue;
      if (!payload.messageId) {
        try {
          store.deleteAttachmentReview?.(payload.id);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 清理遗留附件审核记录失败：${colleagueId} / ${payload.id} / ${safeMessage(error)}`);
        }
        continue;
      }
      try {
        await withLocale(payload.locale, () => this.gateway.updateCard(
          colleagueId,
          payload.messageId,
          buildAttachmentReviewCard({
            label: payload.colleagueLabel || t('fallback.colleagueLabel'),
            fileName: payload.fileName || '',
            status: 'failed',
          }),
        ));
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 更新遗留附件审核卡片失败：${colleagueId} / ${payload.messageId} / ${safeMessage(error)}`);
        continue;
      }
      try {
        store.deleteAttachmentReview?.(payload.id);
        recovered += 1;
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 清理遗留附件审核记录失败：${colleagueId} / ${payload.id} / ${safeMessage(error)}`);
      }
    }
    if (recovered > 0) {
      this.logger.info?.(`[colleague-agent] 已处理 ${recovered} 条遗留审批记录（标记为已过期或已取消）：${colleagueId}`);
    }
    return recovered;
  }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const entry of [...this.#reviewOverrides.values()]) {
      this.#settleReviewOverride(entry, 'cancelled');
    }
    const entries = [...this.#pending.values()];
    await Promise.allSettled(entries.map((entry) => this.#settle(entry, 'cancelled', { status: 'cancelled' })));
  }
}
