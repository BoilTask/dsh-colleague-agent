import { randomUUID } from 'node:crypto';
import {
  CardContinuationJudge,
  buildContinuationContext,
  decideContinuationByRule,
  hasContinuationSignal,
  isContinuableCard,
  isContinuationLike,
  isExplicitContinue,
  isNegativeOrSwitch,
} from './card-continuation.js';
import { CARD_CONTINUATION_TTL_MS, ReplyMapping, replyRunIdFor } from './reply-mapping.js';
import {
  AGENT_INTERRUPTED_TEXT,
  CANCELLED_TEXT,
  FAILURE_TEXT,
  INTERRUPTED_TEXT,
  INTERRUPTED_BY_USER_TEXT,
} from './cards.js';
import { ChannelError } from './channels/contract.js';
import { messageThreadKey } from './topic.js';
import { ReactionLedger } from './reaction-ledger.js';
import { ChatAuthStore } from './chat-auth.js';
import { installSessionContinuationObserver } from './session-continuation.js';

const UNKNOWN_NOTICE_TEXT = '上次的回复结果尚未确认，为避免重复发送我没有自动重试；如确认要重新生成请明确说明。';
const CONFLICT_NOTICE_TEXT = '这个未完成任务已经在另一条消息里接续处理，本次没有重复执行。';
const INDETERMINATE_NOTICE_TEXT = '我暂时无法确认这条消息是否要接续之前的任务，为免重复执行先没有动手；请明确回复“继续”或直接说明新的请求。';
const UNCERTAIN_PROBE_TEXT = '暂时无法确认是否要接续之前的任务，请稍后再明确回复“继续”或说明新的请求。';

function clipText(text, max = 500) {
  if (typeof text !== 'string') return '';
  return [...text.replace(/\s+/g, ' ').trim()].slice(0, max).join('');
}

export function extractCardText(card) {
  const parts = [];
  const visit = (value, depth = 0) => {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === 'string') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string') {
        if (['content', 'text', 'title'].includes(key) && child.trim() !== '') parts.push(child.trim());
      } else if (typeof child === 'object') {
        visit(child, depth + 1);
      }
    }
  };
  visit(card);
  return clipText(parts.join(' '), 500);
}

const OUTCOME_NOTICE_KIND = new Map([
  [INTERRUPTED_TEXT.trim(), 'interrupted'],
  [AGENT_INTERRUPTED_TEXT.trim(), 'interrupted'],
  [INTERRUPTED_BY_USER_TEXT.trim(), 'interrupted'],
  [CANCELLED_TEXT.trim(), 'cancelled'],
  [FAILURE_TEXT.trim(), 'failed'],
]);

/**
 * 终态卡片只按构建出的通知元素精确匹配判定，避免回答正文恰好包含提示语时被误判。
 */
export function cardOutcomeKind(card) {
  const notices = new Set();
  const visit = (value, depth = 0) => {
    if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (value.tag === 'markdown' && typeof value.content === 'string') notices.add(value.content.trim());
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') visit(child, depth + 1);
    }
  };
  visit(card);
  for (const [notice, kind] of OUTCOME_NOTICE_KIND) {
    if (notices.has(notice)) return kind;
  }
  return null;
}

function errorOutcome(error) {
  if (error instanceof ChannelError) return error.outcome === 'failed' ? 'failed' : 'unknown';
  return 'unknown';
}

const CARDKIT_SEQUENCE_CONFLICT = 300317;
const CARDKIT_WRITE_MAX_ATTEMPTS = 3;

function isCardkitSequenceConflict(errorOrResult) {
  if (!errorOrResult) return false;
  const value = errorOrResult;
  const code = Number(value.code ?? value.outbound?.code ?? value.error?.code ?? value.error?.outbound?.code);
  if (code === CARDKIT_SEQUENCE_CONFLICT) return true;
  const message = String(value.message ?? value.outbound?.message ?? value.error?.message ?? '');
  return /sequence number compare failed/i.test(message);
}

function isRejectedOutboundResult(result) {
  return Boolean(result && typeof result === 'object' && typeof result.status === 'string' && result.status !== 'sent');
}

function messageTextOf(message) {
  if (!message || typeof message !== 'object') return '';
  const text = message.contentText ?? message.text ?? '';
  return typeof text === 'string' ? text : '';
}

function quotedCardIdOf(message) {
  if (!message || typeof message !== 'object') return '';
  const parentId = typeof message.parentId === 'string' ? message.parentId.trim() : '';
  if (parentId === '') return '';
  const threadId = typeof message.threadId === 'string' ? message.threadId.trim() : '';
  if (threadId !== '' && parentId === threadId) return '';
  return parentId;
}

function cardCarriesAnswer(card) {
  try {
    const text = JSON.stringify(card);
    return text.includes('"element_id":"answer"');
  } catch {
    return false;
  }
}

/**
 * 观测式卡片映射与接续接线：不改写主回复流程的卡片发送/回退逻辑，
 * 仅通过包装 accept / actions.runAction / gateway 记录映射、注入接续上下文并在接续占用时阻止重复执行。
 */
export function installCardMappingObserver({
  pipeline, storeFor, getColleague = null, getColleagues = () => [], subscribeSessionEvents = null,
  logger = console, llm = null, now = Date.now, claimLeaseMs = 60_000,
}) {
  if (!pipeline || pipeline.__cardMappingInstalled) return null;
  pipeline.__cardMappingInstalled = true;
  const originalGateway = pipeline.gateway;
  const originalActions = pipeline.actions;
  const originalAccept = typeof pipeline.accept === 'function' ? pipeline.accept.bind(pipeline) : null;
  const mappings = new WeakMap();
  const mappingStores = new WeakMap();
  const observerId = randomUUID();
  const RUN_CLAIM_LEASE_MS = Math.max(20, Math.trunc(Number(claimLeaseMs) || 60_000));
  const ledgers = new WeakMap();
  const reconcilingStores = new WeakSet();
  const pendingFinalRuns = new Set();
  const probes = new Map();
  const settleTimers = new Map();
  let llmRef = llm;

  const judge = new CardContinuationJudge({ llm: llmRef, logger });
  const setLlm = (value) => {
    llmRef = value ?? null;
    judge.llm = value && typeof value.complete === 'function' ? value : null;
  };

  const markMessageState = (store, messageId, patch) => {
    if (!store || typeof store.updateMessageReplyState !== 'function' || typeof messageId !== 'string' || messageId === '') return;
    try {
      store.updateMessageReplyState(messageId, patch);
    } catch (error) {
      logger.warn?.(`[colleague-agent] 记录消息回复状态失败（${messageId}）：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const clearSettleTimer = (runId) => {
    const timer = settleTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      settleTimers.delete(runId);
    }
  };

  const scheduleRunSettle = (mapping, runId) => {
    clearSettleTimer(runId);
    const timer = setTimeout(() => {
      settleTimers.delete(runId);
      try {
        const run = mapping.getRun(runId);
        if (!run || run.state !== 'finalizing') {
          if (run && run.state === 'replied') pendingFinalRuns.delete(runId);
          return;
        }
        const cards = mapping.listCardsForRun(runId);
        const unknown = cards.some((card) => card.state === 'delivery_unknown' || card.finalUnknownSeen);
        if (unknown || run.deliveryUnknown) return;
        mapping.updateRun(runId, { state: 'replied', finishedAt: now() }, now());
        pendingFinalRuns.delete(runId);
        markMessageState(mappingStores.get(mapping), run.triggerMessageId, { replyState: 'replied', phase: 'replied' });
      } catch (error) {
        logger.warn?.(`[colleague-agent] 结算接续运行状态失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }, 25);
    timer?.unref?.();
    settleTimers.set(runId, timer);
  };

  const mappingFor = (store) => {
    if (!store || !store.db) return null;
    let mapping = mappings.get(store);
    if (!mapping) {
      mapping = new ReplyMapping({ db: store.db, now, logger });
      mappings.set(store, mapping);
      mappingStores.set(mapping, store);
      try {
        mapping.recoverInterrupted({ now: now() });
        const ledger = ledgerFor(store);
        if (ledger) void reconcileStore(store, ledger);
      } catch (error) {
        logger.warn?.(`[colleague-agent] 启动恢复卡片映射失败（已忽略）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return mapping;
  };

  const ledgerFor = (store) => {
    if (!store || !store.db) return null;
    let ledger = ledgers.get(store);
    if (!ledger) {
      ledger = new ReactionLedger({ db: store.db, now, logger });
      ledgers.set(store, ledger);
    }
    return ledger;
  };

  const reconcileStore = async (store, ledger = ledgerFor(store)) => {
    if (!ledger || reconcilingStores.has(store)) return null;
    if (typeof originalGateway.removeReaction !== 'function') return null;
    reconcilingStores.add(store);
    try {
      const summary = await ledger.reconcile({
        remove: (colleagueId, messageId, reactionId) => originalGateway.removeReaction(colleagueId, messageId, reactionId),
        now: now(),
      });
      if (summary.removed > 0 || summary.lost > 0 || summary.pending > 0) {
        logger.info?.(`[colleague-agent] 表情遗留对账：清理 ${summary.removed}，无法确认 ${summary.lost}，待重试 ${summary.pending}`);
      }
      return summary;
    } catch (error) {
      logger.warn?.(`[colleague-agent] 表情遗留对账失败（已忽略）：${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      reconcilingStores.delete(store);
    }
  };

  const ensureRunForTrigger = (mapping, store, colleagueId, triggerMessageId, { state = 'preparing', requestText = '' } = {}) => {
    const id = replyRunIdFor(colleagueId, triggerMessageId);
    const existing = mapping.getRun(id);
    if (existing) return existing;
    const message = typeof store?.getMessage === 'function' ? store.getMessage(triggerMessageId) : null;
    const chatId = message?.chatId ?? '';
    const chatType = message?.chatType ?? (message?.chatId?.startsWith?.('oc_') ? 'group' : 'p2p');
    const threadKey = message ? messageThreadKey(message) : '';
    const created = mapping.startRun({
      id, colleagueId, chatId, chatType, threadKey, triggerMessageId,
      triggerMessageIds: [triggerMessageId], replyToMessageId: triggerMessageId,
      requestExcerpt: requestText || messageTextOf(message), state, now: now(),
    });
    return created.run;
  };

  const continuationLinkFor = (mapping, run) => {
    if (!run?.continuedFromRunId) return {};
    const oldCards = mapping.listCardsForRun(run.continuedFromRunId);
    const oldCard = oldCards.find((card) => card.cardMessageId) ?? oldCards[0] ?? null;
    return {
      continuedFromRunId: run.continuedFromRunId,
      ...(oldCard ? { continuedFromCardId: oldCard.id } : {}),
    };
  };

  const sendDedupedNotice = async ({ store, mapping, colleague, message, dedupeKey, text }) => {
    if (!mapping) return null;
    const triggerId = message?.messageId ?? '';
    const run = ensureRunForTrigger(mapping, store, colleague.id, triggerId, { state: 'silent' });
    const chatId = run.chatId || '';
    let created = mapping.createCard({
      dedupeKey, runId: run.id, colleagueId: colleague.id, chatId, chatType: run.chatType || 'group',
      threadKey: run.threadKey || '', triggerMessageId: triggerId, replyToMessageId: triggerId,
      mode: 'text', kind: 'notice', messageState: 'sending', state: 'active', finalWriteState: 'inflight',
      requestExcerpt: run.requestExcerpt || '', now: now(),
    });
    if (!created.created) {
      const existing = mapping.getCardByDedupeKey(dedupeKey);
      if (!existing || existing.state !== 'failed') return null;
      mapping.updateCard(existing.id, { state: 'active', messageState: 'sending', finalWriteState: 'inflight', lastError: null }, now());
      created = { created: true, card: mapping.getCard(existing.id) };
    }
    const cardRow = created.card;
    try {
      const result = await originalGateway.replyText(colleague.id, triggerId, text, {
        replyInThread: Boolean(message?.threadId || message?.chatMode === 'topic'),
      });
      mapping.markCardSent(cardRow.id, { messageId: result?.providerMessageId ?? null, now: now() });
      return result;
    } catch (error) {
      if (errorOutcome(error) === 'failed') mapping.markCardSendFailed(cardRow.id, { error: error instanceof Error ? error.message : String(error), now: now() });
      else mapping.markCardSendUnknown(cardRow.id, { error: error instanceof Error ? error.message : String(error), now: now() });
      return null;
    }
  };

  const probeIsLive = (store, probe) => {
    if (!probe || typeof probe.triggerMessageId !== 'string' || probe.triggerMessageId === '') return false;
    if (!store || typeof store.getMessage !== 'function') return true;
    let message = null;
    try {
      message = store.getMessage(probe.triggerMessageId);
    } catch {
      return true;
    }
    if (!message || message.deleted) return false;
    if (['skipped', 'deferred', 'cancelled', 'failed', 'interrupted', 'replied', 'silent', 'recovered'].includes(message.replyState)) return false;
    try {
      if (typeof store.listRecentGateDecisions === 'function' && typeof probe.chatId === 'string' && probe.chatId !== '') {
        const decisions = store.listRecentGateDecisions(probe.chatId, 50);
        for (const decision of decisions) {
          if (!Array.isArray(decision.messageIds) || !decision.messageIds.includes(probe.triggerMessageId)) continue;
          if (decision.reply === false) return false;
          break;
        }
      }
    } catch { /* ignore */ }
    try {
      const run = store.db?.prepare('SELECT state FROM reply_runs WHERE trigger_message_id = ? ORDER BY updated_at DESC LIMIT 1')
        .get(probe.triggerMessageId);
      if (run && !['queued', 'preparing', 'running', 'finalizing'].includes(run.state)) return false;
    } catch { /* ignore */ }
    return true;
  };

  const pruneProbes = (store = null) => {
    const cutoff = now() - 30 * 60 * 1000;
    for (const [key, value] of probes) {
      if (!value || value.createdAt < cutoff || (store && !probeIsLive(store, value))) probes.delete(key);
    }
    while (probes.size > 500) probes.delete(probes.keys().next().value);
  };

  const latestBusinessCard = ({ mapping, colleague, chatId, threadKey }) => {
    const recent = mapping.listRecentCards({ colleagueId: colleague.id, chatId, threadKey: threadKey || '', limit: 10 });
    return recent.find((card) => card.kind !== 'notice') ?? null;
  };

  const classifyLatestCard = ({ mapping, latest }) => {
    if (!latest) return { kind: 'none' };
    const run = mapping.getRun(latest.runId);
    if (run?.deliveryUnknown === true || latest.state === 'delivery_unknown' || latest.finalUnknownSeen === true) {
      return { kind: 'unknown', runId: run?.id ?? latest.runId };
    }
    if (run?.continuationClaimedBy) return { kind: 'claimed', runId: run.id };
    if (isContinuableCard(latest, now())) return { kind: 'continuable', card: latest, runId: latest.runId };
    return { kind: 'other', runId: latest.runId };
  };

  if (originalAccept) {
    pipeline.accept = (colleague, message, store) => {
      try {
        if (colleague && message && message.senderType !== 'bot' && message.senderType !== 'app' && store?.db) {
          const created = Number(message.createdAt);
          const identityFrom = typeof store.getMeta === 'function'
            ? Number(store.getMeta('identity_eligible_from', '0')) || 0
            : 0;
          if (identityFrom > 0 && Number.isFinite(created) && created < identityFrom) {
            logger.info?.(`[colleague-agent] 跳过身份变更前创建的旧消息（${colleague.id} / ${message.messageId}）`);
            markMessageState(store, message.messageId, { replyState: 'skipped', phase: 'filtered' });
            return;
          }
          if (typeof store.db.prepare === 'function') {
            const pending = store.db.prepare('SELECT change_id FROM pending_config_change WHERE colleague_id = ? LIMIT 1').get(colleague.id);
            if (pending) {
              logger.warn?.(`[colleague-agent] 配置变更待恢复，暂时冻结并跳过消息（${colleague.id} / ${message.messageId}）`);
              markMessageState(store, message.messageId, { replyState: 'received', phase: 'frozen_config' });
              return;
            }
          }
          if (message.chatType !== 'p2p') {
            const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: colleague.id, now });
            const verdict = chatAuth.checkEligibility({ chatId: message.chatId, createdAt: message.createdAt, messageId: message.messageId, now: now() });
            if (!verdict.allowed) {
              logger.info?.(`[colleague-agent] 跳过不在授权或资格期内的群消息（${colleague.id} / ${message.chatId} / ${message.messageId}）：${verdict.reason}`);
              if (verdict.reason === 'membership_pending') {
                markMessageState(store, message.messageId, { replyState: 'received', phase: 'frozen_membership' });
              } else {
                markMessageState(store, message.messageId, { replyState: 'skipped', phase: verdict.reason === 'before_eligible' ? 'before_eligible' : 'unauthorized' });
              }
              return;
            }
          }
        }
      } catch (error) {
        logger.warn?.(`[colleague-agent] 聊天授权状态校验失败（按正常消息处理）：${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        if (colleague && message && message.senderType !== 'bot' && message.senderType !== 'app') {
          const mapping = mappingFor(store);
          if (mapping) {
            const text = messageTextOf(message);
            const chatType = message.chatType === 'p2p' ? 'p2p' : 'group';
            const chatId = typeof message.chatId === 'string' ? message.chatId : '';
            const threadKey = messageThreadKey(message);
            if (!isNegativeOrSwitch(text) && isContinuationLike(text)) {
              pruneProbes(store);
              const quotedId = quotedCardIdOf(message);
              const quotedCard = quotedId ? mapping.getCardByMessageId(colleague.id, quotedId) : null;
              let target = null;
              if (quotedCard) {
                if (quotedCard.kind === 'notice') { /* 说明文本不作为任务 */ }
                else {
                  const classification = classifyLatestCard({ mapping, latest: quotedCard });
                  if (classification.kind === 'unknown') {
                    void sendDedupedNotice({ store, mapping, colleague, message, dedupeKey: `mapping:notice:${classification.runId}`, text: UNKNOWN_NOTICE_TEXT }).catch((error) => logger.warn?.(`[colleague-agent] 发送未知交付说明失败：${error instanceof Error ? error.message : String(error)}`));
                    return;
                  }
                  if (classification.kind === 'claimed') {
                    void sendDedupedNotice({ store, mapping, colleague, message, dedupeKey: `mapping:conflict:${classification.runId}`, text: CONFLICT_NOTICE_TEXT }).catch((error) => logger.warn?.(`[colleague-agent] 发送重复接续说明失败：${error instanceof Error ? error.message : String(error)}`));
                    return;
                  }
                  if (classification.kind === 'continuable') target = classification.card;
                }
              } else {
                const latest = latestBusinessCard({ mapping, colleague, chatId, threadKey });
                const classification = classifyLatestCard({ mapping, latest });
                if (classification.kind === 'unknown') {
                  void sendDedupedNotice({ store, mapping, colleague, message, dedupeKey: `mapping:notice:${classification.runId}`, text: UNKNOWN_NOTICE_TEXT }).catch((error) => logger.warn?.(`[colleague-agent] 发送未知交付说明失败：${error instanceof Error ? error.message : String(error)}`));
                  return;
                }
                if (classification.kind === 'claimed') {
                  void sendDedupedNotice({ store, mapping, colleague, message, dedupeKey: `mapping:conflict:${classification.runId}`, text: CONFLICT_NOTICE_TEXT }).catch((error) => logger.warn?.(`[colleague-agent] 发送重复接续说明失败：${error instanceof Error ? error.message : String(error)}`));
                  return;
                }
                if (classification.kind === 'continuable') target = classification.card;
              }
              if (target) {
                for (const [otherKey, other] of probes) {
                  if (otherKey !== `${colleague.id}:${message.messageId}` && other.runId === target.runId) {
                    void sendDedupedNotice({ store, mapping, colleague, message, dedupeKey: `mapping:conflict:${target.runId}`, text: CONFLICT_NOTICE_TEXT }).catch((error) => logger.warn?.(`[colleague-agent] 发送重复接续说明失败：${error instanceof Error ? error.message : String(error)}`));
                    return;
                  }
                }
                probes.set(`${colleague.id}:${message.messageId}`, {
                  cardId: target.id,
                  runId: target.runId,
                  runIdSnapshot: target.runId,
                  candidateIds: [target.id],
                  quotedId,
                  triggerMessageId: message.messageId,
                  chatId,
                  threadKey,
                  createdAt: now(),
                });
              }
            }
          }
        }
      } catch (error) {
        logger.warn?.(`[colleague-agent] 接续预分类失败（按正常消息处理）：${error instanceof Error ? error.message : String(error)}`);
      }
      const accepted = originalAccept(colleague, message, store);
      if (colleague && message && message.senderType !== 'bot' && message.senderType !== 'app' && typeof store?.updateMessageReplyState === 'function') {
        markMessageState(store, message.messageId, { replyState: 'accepted', phase: 'accepted' });
      }
      return accepted;
    };
  }

  const resolveContinuationInRun = async ({ mapping, store, colleague, input, triggerMessageId, probe, message, text, injectedContext }) => {
    const chatId = input.chatId;
    const threadKey = typeof input.threadKey === 'string' ? input.threadKey : '';
    if (!probe) return { injectedContext, blocked: null };
    if (isNegativeOrSwitch(text)) return { injectedContext, blocked: null };
    const quotedId = quotedCardIdOf(message);
    const explicit = isExplicitContinue(text);
    const signal = hasContinuationSignal(text);
    if (!explicit && !signal && quotedId === '') return { injectedContext, blocked: null };

    let quotedCard = quotedId ? mapping.getCardByMessageId(colleague.id, quotedId) : null;
    if (quotedCard) {
      const quotedRun = mapping.getRun(quotedCard.runId);
      if (quotedRun?.deliveryUnknown || quotedCard.state === 'delivery_unknown' || quotedCard.finalUnknownSeen) {
        return { injectedContext, blocked: UNKNOWN_NOTICE_TEXT };
      }
    }
    let candidateCards = [];
    for (const id of probe.candidateIds ?? []) {
      const card = mapping.getCard(id);
      if (card) candidateCards.push(card);
    }
    if (candidateCards.length === 0) {
      const target = mapping.getCard(probe.cardId);
      if (target) candidateCards = [target];
    }
    const quotedUsable = quotedCard && isContinuableCard(quotedCard, now()) ? quotedCard : null;
    const rule = decideContinuationByRule({ text, quotedCard: quotedUsable, candidates: candidateCards, now: now() });
    let targetCard = null;
    if (rule.action === 'continue') {
      targetCard = mapping.getCard(rule.cardId);
    } else if (rule.action === 'judge') {
      const judgeCards = (rule.cards ?? []).filter((card) => isContinuableCard(card, now())).slice(0, 5);
      if (judgeCards.length > 0) {
        const verdict = await judge.judge({
          candidates: judgeCards,
          messageText: text,
          quotedCard: quotedUsable ?? null,
          scope: { colleague, colleagueId: colleague.id, chatId, threadKey },
        });
        if (verdict.action === 'continue' && verdict.cardId) targetCard = mapping.getCard(verdict.cardId);
        else if (verdict.decidedBy === 'fallback' && probe) return { injectedContext, blocked: INDETERMINATE_NOTICE_TEXT };
      }
    }
    if (!targetCard) {
      if (probe && (explicit || quotedId !== '')) {
        const snapshotRun = mapping.getRun(probe.runIdSnapshot ?? probe.runId);
        if (snapshotRun && (snapshotRun.continuationClaimedBy || snapshotRun.deliveryUnknown)) {
          return { injectedContext, blocked: snapshotRun.deliveryUnknown ? UNKNOWN_NOTICE_TEXT : CONFLICT_NOTICE_TEXT };
        }
        if (explicit) return { injectedContext, blocked: INDETERMINATE_NOTICE_TEXT };
      }
      return { injectedContext, blocked: null };
    }
    const oldRun = mapping.getRun(targetCard.runId);
    if (!oldRun) return { injectedContext, blocked: null };
    if (oldRun.deliveryUnknown) return { injectedContext, blocked: UNKNOWN_NOTICE_TEXT };
    if (oldRun.continuationClaimedBy) return { injectedContext, blocked: CONFLICT_NOTICE_TEXT };
    if (!isContinuableCard(targetCard, now())) {
      if (probe && (explicit || quotedId !== '')) return { injectedContext, blocked: CONFLICT_NOTICE_TEXT };
      return { injectedContext, blocked: null };
    }
    const newRun = ensureRunForTrigger(mapping, store, colleague.id, triggerMessageId, { state: 'preparing', requestText: text });
    markMessageState(store, triggerMessageId, { replyState: 'planning', phase: 'planning', runId: newRun.id });
    const claim = mapping.claimContinuation(oldRun.id, newRun.id, 'natural', now(), targetCard.id);
    if (!claim.claimed) {
      if (claim.reason === 'delivery_unknown') return { injectedContext, blocked: UNKNOWN_NOTICE_TEXT };
      return { injectedContext, blocked: CONFLICT_NOTICE_TEXT };
    }
    mapping.updateRun(newRun.id, { state: 'preparing', threadKey, requestExcerpt: text }, now());
    for (const card of mapping.listCardsForRun(newRun.id)) {
      mapping.updateCard(card.id, {
        continuedFromRunId: oldRun.id,
        continuedFromCardId: targetCard.id,
      }, now());
    }
    const contextText = buildContinuationContext({ sourceCard: targetCard, sourceRun: oldRun });
    return {
      injectedContext: [...(Array.isArray(injectedContext) ? injectedContext : []), { summary: '接续任务与卡片上下文', text: contextText }],
      blocked: null,
      continuedFrom: { runId: oldRun.id, cardId: targetCard.id },
    };
  };

  if (originalActions && typeof originalActions.runAction === 'function') {
    const wrappedActions = new Proxy(originalActions, {
      get(target, prop, receiver) {
        if (prop === 'runAction') {
          return async (input) => {
            const { colleague, chatId, store, approvalContext, injectedContext } = input;
            const mapping = mappingFor(store);
            if (!mapping || !colleague || !chatId) return await target.runAction.call(target, input);
            const sourceIds = Array.isArray(approvalContext?.sourceMessageIds) ? approvalContext.sourceMessageIds : [];
            const triggerMessageId = (typeof approvalContext?.replyToMessageId === 'string' && approvalContext.replyToMessageId !== ''
              ? approvalContext.replyToMessageId
              : (sourceIds[sourceIds.length - 1] ?? ''));
            if (!triggerMessageId) return await target.runAction.call(target, input);
            const probeMessageId = sourceIds.find((id) => probes.has(`${colleague.id}:${id}`)) ?? null;
            const probeKey = probeMessageId ? `${colleague.id}:${probeMessageId}` : null;
            const probe = probeKey ? probes.get(probeKey) : null;
            if (probeKey) probes.delete(probeKey);
            const decisionMessageId = probeMessageId ?? (sourceIds[sourceIds.length - 1] ?? triggerMessageId);
            const message = typeof store.getMessage === 'function' ? store.getMessage(decisionMessageId) : null;
            const text = messageTextOf(message);
            const threadKey = typeof input.threadKey === 'string' ? input.threadKey : '';
            const run = ensureRunForTrigger(mapping, store, colleague.id, triggerMessageId, { state: 'preparing', requestText: text });
            markMessageState(store, triggerMessageId, { replyState: 'planning', phase: 'planning', runId: run.id });
            const claim = mapping.claimRun(run.id, { ownerId: observerId, leaseMs: RUN_CLAIM_LEASE_MS, now: now() });
            if (!claim.claimed) {
              logger.warn?.(`[colleague-agent] 回复任务已被占用，跳过重复执行（${colleague.id} / ${run.id}）`);
              return { text: '这条消息对应的任务正在处理中，请稍候再试。', sessionId: null };
            }
            const claimToken = claim.token;
            const claimTimer = setInterval(() => {
              try {
                mapping.renewRunLease(run.id, claimToken, { leaseMs: RUN_CLAIM_LEASE_MS, now: now() });
              } catch (error) {
                logger.warn?.(`[colleague-agent] 续租回复任务占用失败（${run.id}）：${error instanceof Error ? error.message : String(error)}`);
              }
            }, Math.max(5, Math.floor(RUN_CLAIM_LEASE_MS / 3)));
            claimTimer?.unref?.();
            const abortSignal = input.signal;
            const isUserInterrupt = (signal) => signal?.interruptReason?.kind === 'user' || signal?.reason?.kind === 'user';
            const onAbort = () => {
              try {
                mapping.requestRunStop(run.id, {
                  reason: isUserInterrupt(abortSignal)
                    ? 'user_interrupt'
                    : (abortSignal?.cancelReason ? 'colleague_stopped' : 'aborted'),
                  now: now(),
                });
              } catch (error) {
                logger.warn?.(`[colleague-agent] 记录回复任务停止请求失败（${run.id}）：${error instanceof Error ? error.message : String(error)}`);
              }
            };
            if (abortSignal?.aborted) onAbort();
            else if (typeof abortSignal?.addEventListener === 'function') abortSignal.addEventListener('abort', onAbort, { once: true });
            const releaseClaim = () => {
              try { clearInterval(claimTimer); } catch { /* ignore */ }
              if (typeof abortSignal?.removeEventListener === 'function') abortSignal.removeEventListener('abort', onAbort);
              try {
                mapping.releaseRunClaim(run.id, claimToken, { now: now() });
              } catch (error) {
                logger.warn?.(`[colleague-agent] 释放回复任务占用失败（${run.id}）：${error instanceof Error ? error.message : String(error)}`);
              }
            };
            if (run.threadKey !== threadKey) {
              mapping.updateRun(run.id, { threadKey }, now());
              for (const card of mapping.listCardsForRun(run.id)) {
                if (card.threadKey !== threadKey) mapping.updateCard(card.id, { threadKey }, now());
              }
            }
            const suspect = Boolean(probe) || (!isNegativeOrSwitch(text)
              && (quotedCardIdOf(message) !== '' || isExplicitContinue(text) || hasContinuationSignal(text)));
            let resolved;
            try {
              resolved = await resolveContinuationInRun({
                mapping, store, colleague, input: { ...input, chatId, threadKey }, triggerMessageId, probe, message, text,
                injectedContext: injectedContext ?? [],
              });
            } catch (error) {
              logger.warn?.(`[colleague-agent] 接续判定失败：${error instanceof Error ? error.message : String(error)}`);
              resolved = suspect
                ? { injectedContext: injectedContext ?? [], blocked: UNCERTAIN_PROBE_TEXT }
                : { injectedContext: injectedContext ?? [], blocked: null };
            }
            if (resolved.blocked) {
              mapping.updateRun(replyRunIdFor(colleague.id, triggerMessageId), { state: 'silent', interruptReason: 'continuation_notice', finishedAt: now() }, now());
              releaseClaim();
              return { text: resolved.blocked, sessionId: null };
            }
            mapping.updateRun(replyRunIdFor(colleague.id, triggerMessageId), { state: 'running', threadKey, heartbeatAt: now() }, now());
            const nextInput = {
              ...input,
              injectedContext: resolved.injectedContext,
              onSession: (sessionId) => {
                if (typeof sessionId === 'string' && sessionId !== '') {
                  try {
                    mapping.updateRun(run.id, { sessionId, heartbeatAt: now() }, now());
                  } catch (error) {
                    logger.warn?.(`[colleague-agent] 记录回复任务会话标识失败（${run.id}）：${error instanceof Error ? error.message : String(error)}`);
                  }
                }
                if (typeof input.onSession === 'function') {
                  try {
                    input.onSession(sessionId);
                  } catch (error) {
                    logger.warn?.(`[colleague-agent] 通知外部会话标识监听失败（${run.id}）：${error instanceof Error ? error.message : String(error)}`);
                  }
                }
              },
            };
            try {
              const result = await target.runAction.call(target, nextInput);
              const runId = replyRunIdFor(colleague.id, triggerMessageId);
              if (result && typeof result === 'object') {
                mapping.updateRun(runId, {
                  state: 'finalizing',
                  sessionId: typeof result.sessionId === 'string' && result.sessionId !== '' ? result.sessionId : null,
                  answerExcerpt: typeof result.text === 'string' ? result.text : '',
                  heartbeatAt: now(),
                }, now());
              }
              pendingFinalRuns.add(runId);
              releaseClaim();
              return result;
            } catch (error) {
              const aborted = error?.name === 'AbortError';
              const userStop = aborted && isUserInterrupt(input.signal);
              const colleagueStop = aborted && Boolean(input.signal?.cancelReason);
              const disposed = error?.interruptKind === 'agent_disposed';
              pendingFinalRuns.delete(replyRunIdFor(colleague.id, triggerMessageId));
              mapping.updateRun(replyRunIdFor(colleague.id, triggerMessageId), {
                state: userStop || colleagueStop ? 'cancelled' : (aborted ? 'interrupted' : 'failed'),
                finishedAt: now(),
                interruptReason: userStop
                  ? 'user_interrupt'
                  : (colleagueStop ? 'colleague_stopped' : (disposed ? 'agent_disposed' : (aborted ? 'agent_aborted' : 'agent_failed'))),
                lastError: error instanceof Error ? error.message : String(error),
              }, now());
              releaseClaim();
              throw error;
            }
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    pipeline.actions = wrappedActions;
  }

  const mappingContext = (colleagueId) => {
    const store = typeof storeFor === 'function' ? storeFor(colleagueId) : null;
    const mapping = mappingFor(store);
    return { store, mapping };
  };

  const allocateCardkitSequence = (mapping, row, fallbackSequence) => {
    const allocated = typeof mapping.allocateCardkitSequence === 'function'
      ? mapping.allocateCardkitSequence(row.id, now())
      : null;
    if (Number.isInteger(allocated) && allocated > 0) return allocated;
    const fallback = Math.trunc(Number(fallbackSequence) || 0);
    if (fallback > 0) mapping.updateCard(row.id, { cardkitSequence: fallback }, now());
    return fallback;
  };

  const writeCardkitWithFreshSequence = async ({ mapping, row, fallbackSequence, retryable, invoke }) => {
    let attempt = 0;
    for (;;) {
      const current = mapping.getCard(row.id) ?? row;
      const sequence = allocateCardkitSequence(mapping, current, fallbackSequence);
      try {
        const result = await invoke(sequence);
        if (isRejectedOutboundResult(result)) {
          if (retryable && isCardkitSequenceConflict(result) && attempt + 1 < CARDKIT_WRITE_MAX_ATTEMPTS) {
            attempt += 1;
            continue;
          }
          return {
            ok: false,
            sequence,
            result,
            error: result.error ?? new Error(result.outbound?.message ?? '更新卡片失败'),
          };
        }
        return { ok: true, sequence, result };
      } catch (error) {
        if (retryable && isCardkitSequenceConflict(error) && attempt + 1 < CARDKIT_WRITE_MAX_ATTEMPTS) {
          attempt += 1;
          continue;
        }
        return { ok: false, sequence, error };
      }
    }
  };

  const isSupersededSequenceFailure = (outcome, card, retryable) => (
    !retryable
    && !outcome.ok
    && isCardkitSequenceConflict(outcome.error ?? outcome.result)
    && Number(card?.cardkitSequence ?? 0) > Number(outcome.sequence ?? 0)
  );

  const handleFinalUpdateFailure = (mapping, row, error, status = null) => {
    const outcome = status === 'rejected' ? 'failed' : (status === 'unknown' ? 'unknown' : errorOutcome(error));
    const message = error instanceof Error ? error.message : String(error);
    clearSettleTimer(row.runId);
    if (outcome === 'failed') {
      mapping.updateCard(row.id, {
        finalWriteState: 'none', state: 'failed', writeState: 'idle', lastError: message,
      }, now());
      // 保留 pendingFinalRuns，让流程的文本回退可标记整轮完成；旧卡不再使用。
      return;
    }
    mapping.updateCard(row.id, {
      finalWriteState: 'uncertain', finalUnknownSeen: true, state: 'delivery_unknown',
      answerExposure: row.answerExposure === 'none' ? 'possible' : row.answerExposure,
      writeState: 'uncertain', writeUncertain: true, lastError: message, finishedAt: now(),
    }, now());
    mapping.updateRun(row.runId, { deliveryUnknown: true, state: 'failed', lastError: message, finishedAt: now() }, now());
    pendingFinalRuns.delete(row.runId);
  };

  const handleFinalUpdateSuccess = (mapping, row, card) => {
    if (row.state === 'delivery_unknown' || row.finalUnknownSeen === true) return;
    const outcome = cardOutcomeKind(card);
    if (outcome === 'interrupted') {
      mapping.updateCard(row.id, {
        state: 'interrupted', interruptedAt: now(), continuationUntil: now() + CARD_CONTINUATION_TTL_MS,
      }, now());
      mapping.updateRun(row.runId, { state: 'interrupted', interruptReason: 'pipeline_interrupted', finishedAt: now() }, now());
      pendingFinalRuns.delete(row.runId);
      return;
    }
    if (outcome === 'cancelled' || outcome === 'failed') {
      const cancelled = outcome === 'cancelled';
      mapping.updateCard(row.id, {
        state: cancelled ? 'cancelled' : 'failed', finalWriteState: 'none',
        interruptedAt: now(), continuationUntil: now() + CARD_CONTINUATION_TTL_MS,
      }, now());
      mapping.updateRun(row.runId, {
        state: cancelled ? 'cancelled' : 'failed',
        interruptReason: cancelled ? 'cancelled' : 'empty_or_failure',
        finishedAt: now(),
      }, now());
      pendingFinalRuns.delete(row.runId);
      return;
    }
    mapping.updateCard(row.id, {
      finalWriteState: 'confirmed', state: 'final', answerExposure: 'confirmed',
      progressSealed: true, writeState: 'idle', lastError: null, answerExcerpt: extractCardText(card), finishedAt: now(),
    }, now());
    mapping.updateRun(row.runId, { state: 'finalizing', heartbeatAt: now() }, now());
    scheduleRunSettle(mapping, row.runId);
  };

  const handleProgressUpdateSuccess = (mapping, row, card) => {
    if (row.state === 'final' || row.finalWriteState === 'confirmed' || row.state === 'delivery_unknown') return;
    if (row.lastError) mapping.updateCard(row.id, { lastError: null }, now());
    const outcome = cardOutcomeKind(card);
    if (cardCarriesAnswer(card)) {
      mapping.updateCard(row.id, { answerExposure: 'possible' }, now());
    }
    if (outcome === 'interrupted') {
      mapping.updateCard(row.id, {
        state: 'interrupted', interruptedAt: now(), continuationUntil: now() + CARD_CONTINUATION_TTL_MS,
      }, now());
      mapping.updateRun(row.runId, { state: 'interrupted', interruptReason: 'pipeline_interrupted', finishedAt: now() }, now());
      return;
    }
    if (outcome === 'cancelled' || outcome === 'failed') {
      const cancelled = outcome === 'cancelled';
      mapping.updateCard(row.id, {
        state: cancelled ? 'cancelled' : 'failed', interruptedAt: now(), continuationUntil: now() + CARD_CONTINUATION_TTL_MS,
      }, now());
      mapping.updateRun(row.runId, {
        state: cancelled ? 'cancelled' : 'failed',
        interruptReason: cancelled ? 'cancelled' : 'failure',
        finishedAt: now(),
      }, now());
    }
  };

  const handleProgressUpdateFailure = (mapping, row, card, status, error) => {
    if (!row || ['final', 'delivery_unknown'].includes(row.state) || row.finalWriteState === 'confirmed') return;
    const outcome = status === 'rejected' ? 'failed' : (status === 'unknown' ? 'unknown' : errorOutcome(error));
    const message = error instanceof Error ? error.message : String(error ?? 'unknown');
    if (outcome !== 'unknown') {
      // 平台拒绝（如飞书 11311 卡片 Markdown 校验失败）不会进入 write_uncertain，但要留下最后错误，避免卡片静默冻结。
      if (message !== '' && message !== row.lastError) mapping.updateCard(row.id, { lastError: message }, now());
      return;
    }
    const carriesAnswer = cardCarriesAnswer(card) || row.answerExposure !== 'none';
    if (carriesAnswer) {
      mapping.updateCard(row.id, {
        answerExposure: 'possible', writeUncertain: true, writeState: 'uncertain',
        state: 'delivery_unknown', lastError: message,
      }, now());
      mapping.updateRun(row.runId, { deliveryUnknown: true, state: 'failed', lastError: message, finishedAt: now() }, now());
      clearSettleTimer(row.runId);
      pendingFinalRuns.delete(row.runId);
    } else {
      mapping.updateCard(row.id, { writeUncertain: true, writeState: 'uncertain', lastError: message }, now());
    }
  };

  const gatewayOverrides = {
    async addReaction(colleagueId, messageId, emojiType = 'OnIt', options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      const ledger = ledgerFor(store);
      if (!mapping || !ledger) return await originalGateway.addReaction(colleagueId, messageId, emojiType, options);
      const begin = ledger.beginAdd({ colleagueId: colleagueId, messageId, emojiType, now: now() });
      if (!begin.add) {
        return { reactionId: begin.row.reactionId ?? null };
      }
      try {
        const result = await originalGateway.addReaction(colleagueId, messageId, emojiType, options);
        ledger.markAddSuccess(begin.row.id, { reactionId: result?.reactionId ?? null, now: now() });
        return result;
      } catch (error) {
        const failed = errorOutcome(error) === 'failed';
        ledger.markAddFailed(begin.row.id, {
          error: error instanceof Error ? error.message : String(error), unknown: !failed, now: now(),
        });
        throw error;
      }
    },
    async removeReaction(colleagueId, messageId, reactionId, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      const ledger = ledgerFor(store);
      if (!mapping || !ledger) return await originalGateway.removeReaction(colleagueId, messageId, reactionId, options);
      const begin = ledger.beginRemove({ colleagueId, messageId, reactionId, now: now() });
      try {
        const result = await originalGateway.removeReaction(colleagueId, messageId, reactionId, options);
        if (begin) ledger.markRemoved(begin.id, { now: now() });
        return result;
      } catch (error) {
        const code = error?.code ?? error?.outbound?.code ?? null;
        if (begin && (code === 231003 || code === 230011)) {
          ledger.markRemoved(begin.id, { now: now() });
          return { removed: true };
        }
        if (begin) {
          ledger.markRemoveFailed(begin.id, {
            error: error instanceof Error ? error.message : String(error),
            unknown: errorOutcome(error) === 'unknown', now: now(),
          });
        }
        throw error;
      }
    },
    async replyCard(colleagueId, replyToMessageId, card, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalGateway.replyCard(colleagueId, replyToMessageId, card, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'preparing' });
      const isFinal = pendingFinalRuns.has(run.id) || run.state === 'replied';
      const kind = isFinal ? 'followup' : 'progress';
      const existingFollowups = isFinal ? mapping.listCardsForRun(run.id).filter((item) => item.kind === 'followup').length : 0;
      const created = mapping.createCard({
        dedupeKey: `mapping:${run.id}:${kind}:${randomUUID()}`,
        runId: run.id, colleagueId, chatId: run.chatId || '', chatType: run.chatType || 'group',
        threadKey: run.threadKey || '', triggerMessageId: replyToMessageId, replyToMessageId,
        mode: 'patch', kind, partIndex: isFinal ? existingFollowups + 1 : 0,
        messageState: 'sending', state: 'active',
        finalWriteState: isFinal ? 'inflight' : 'none',
        answerExposure: isFinal ? 'possible' : 'none',
        requestExcerpt: run.requestExcerpt || '', ...continuationLinkFor(mapping, run), now: now(),
      });
      const row = created.card;
      if (!created.created) return await originalGateway.replyCard(colleagueId, replyToMessageId, card, options);
      try {
        const result = await originalGateway.replyCard(colleagueId, replyToMessageId, card, options);
        mapping.markCardSent(row.id, { messageId: result?.providerMessageId ?? null, now: now() });
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (errorOutcome(error) === 'failed') {
          mapping.markCardSendFailed(row.id, { error: message, now: now() });
          if (isFinal) mapping.updateRun(run.id, { state: 'failed', lastError: message, finishedAt: now() }, now());
        }
        else {
          mapping.markCardSendUnknown(row.id, { error: message, now: now() });
          if (isFinal) mapping.updateRun(run.id, { deliveryUnknown: true, state: 'failed', lastError: message, finishedAt: now() }, now());
        }
        throw error;
      }
    },
    async replyCardEntity(colleagueId, replyToMessageId, cardId, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalGateway.replyCardEntity(colleagueId, replyToMessageId, cardId, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'preparing' });
      const isFinal = pendingFinalRuns.has(run.id) || run.state === 'replied';
      const kind = isFinal ? 'followup' : 'progress';
      const existingFollowups = isFinal ? mapping.listCardsForRun(run.id).filter((item) => item.kind === 'followup').length : 0;
      const created = mapping.createCard({
        dedupeKey: `mapping:${run.id}:${kind}:${randomUUID()}`,
        runId: run.id, colleagueId, chatId: run.chatId || '', chatType: run.chatType || 'group',
        threadKey: run.threadKey || '', triggerMessageId: replyToMessageId, replyToMessageId,
        mode: 'cardkit', kind, partIndex: isFinal ? existingFollowups + 1 : 0, cardkitCardId: cardId,
        messageState: 'sending', state: 'active',
        finalWriteState: isFinal ? 'inflight' : 'none',
        answerExposure: isFinal ? 'possible' : 'none',
        requestExcerpt: run.requestExcerpt || '', ...continuationLinkFor(mapping, run), now: now(),
      });
      const row = created.card;
      if (!created.created) return await originalGateway.replyCardEntity(colleagueId, replyToMessageId, cardId, options);
      try {
        const result = await originalGateway.replyCardEntity(colleagueId, replyToMessageId, cardId, options);
        mapping.markCardSent(row.id, { messageId: result?.providerMessageId ?? null, now: now() });
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (errorOutcome(error) === 'failed') {
          mapping.markCardSendFailed(row.id, { error: message, now: now() });
          if (isFinal) mapping.updateRun(run.id, { state: 'failed', lastError: message, finishedAt: now() }, now());
        }
        else {
          mapping.markCardSendUnknown(row.id, { error: message, now: now() });
          if (isFinal) mapping.updateRun(run.id, { deliveryUnknown: true, state: 'failed', lastError: message, finishedAt: now() }, now());
        }
        throw error;
      }
    },
    async updateCard(colleagueId, messageId, card) {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByMessageId(colleagueId, messageId) : null;
      if (!row) return await originalGateway.updateCard(colleagueId, messageId, card);
      const isFinal = pendingFinalRuns.has(row.runId);
      try {
        const result = await originalGateway.updateCard(colleagueId, messageId, card);
        if (isFinal) handleFinalUpdateSuccess(mapping, mapping.getCard(row.id) ?? row, card);
        else handleProgressUpdateSuccess(mapping, mapping.getCard(row.id) ?? row, card);
        return result;
      } catch (error) {
        if (isFinal) handleFinalUpdateFailure(mapping, mapping.getCard(row.id) ?? row, error);
        else handleProgressUpdateFailure(mapping, mapping.getCard(row.id) ?? row, card, null, error);
        throw error;
      }
    },
    async updateCardEntity(colleagueId, cardId, card, sequence) {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByCardkitId(colleagueId, cardId) : null;
      if (!row) return await originalGateway.updateCardEntity(colleagueId, cardId, card, sequence);
      const isFinal = pendingFinalRuns.has(row.runId);
      const retryable = isFinal || cardOutcomeKind(card) !== null;
      const outcome = await writeCardkitWithFreshSequence({
        mapping, row, fallbackSequence: sequence, retryable,
        invoke: (nextSequence) => originalGateway.updateCardEntity(colleagueId, cardId, card, nextSequence),
      });
      const fresh = mapping.getCard(row.id) ?? row;
      if (outcome.ok) {
        if (isFinal) handleFinalUpdateSuccess(mapping, fresh, card);
        else handleProgressUpdateSuccess(mapping, fresh, card);
        return outcome.result;
      }
      if (!isSupersededSequenceFailure(outcome, fresh, retryable)) {
        if (isFinal) handleFinalUpdateFailure(mapping, fresh, outcome.error);
        else handleProgressUpdateFailure(mapping, fresh, card, null, outcome.error);
      }
      throw outcome.error;
    },
    async replyText(colleagueId, replyToMessageId, text, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalGateway.replyText(colleagueId, replyToMessageId, text, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'finalizing' });
      const isFinal = pendingFinalRuns.has(run.id) || run.state === 'replied';
      const existingText = mapping.listCardsForRun(run.id).filter((item) => item.kind === 'text').length;
      const created = mapping.createCard({
        dedupeKey: `mapping:${run.id}:text:${existingText}:${randomUUID()}`,
        runId: run.id, colleagueId, chatId: run.chatId || '', chatType: run.chatType || 'group',
        threadKey: run.threadKey || '', triggerMessageId: replyToMessageId, replyToMessageId,
        mode: 'text', kind: 'text', partIndex: isFinal ? 1 : 0, subIndex: existingText,
        messageState: 'sending', state: 'active', finalWriteState: 'inflight',
        answerExposure: 'possible', requestExcerpt: run.requestExcerpt || '', ...continuationLinkFor(mapping, run), now: now(),
      });
      const row = created.card;
      if (!created.created) return await originalGateway.replyText(colleagueId, replyToMessageId, text, options);
      try {
        const result = await originalGateway.replyText(colleagueId, replyToMessageId, text, options);
        mapping.markCardSent(row.id, { messageId: result?.providerMessageId ?? null, now: now() });
        if (isFinal) scheduleRunSettle(mapping, run.id);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (errorOutcome(error) === 'failed') mapping.markCardSendFailed(row.id, { error: message, now: now() });
        else {
          mapping.markCardSendUnknown(row.id, { error: message, now: now() });
          mapping.updateRun(run.id, { deliveryUnknown: true, state: 'failed', lastError: message, finishedAt: now() }, now());
          pendingFinalRuns.delete(run.id);
        }
        throw error;
      }
    },
  };

  if (typeof originalGateway.updateCardSettings === 'function') {
    gatewayOverrides.updateCardSettings = async (colleagueId, cardId, settings, sequence, options = {}) => {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByCardkitId(colleagueId, cardId) : null;
      if (!row) return await originalGateway.updateCardSettings(colleagueId, cardId, settings, sequence, options);
      const outcome = await writeCardkitWithFreshSequence({
        mapping, row, fallbackSequence: sequence, retryable: true,
        invoke: (nextSequence) => originalGateway.updateCardSettings(colleagueId, cardId, settings, nextSequence, options),
      });
      if (outcome.ok) return outcome.result;
      throw outcome.error;
    };
  }

  const originalOutbound = originalGateway?.outbound ?? null;
  const errorTextOfResult = (result) => (result?.error instanceof Error ? result.error.message : String(result?.error ?? result?.reasonKind ?? '发送失败'));
  const applySendResult = (mapping, row, result, { isFinal = false, runId = null, colleagueId = null } = {}) => {
    if (!result) {
      mapping.markCardSendUnknown(row.id, { error: 'missing outbound result', now: now() });
      if (isFinal && runId) mapping.updateRun(runId, { deliveryUnknown: true, state: 'failed', lastError: 'missing outbound result', finishedAt: now() }, now());
      return;
    }
    if (result.status === 'sent') {
      mapping.markCardSent(row.id, { messageId: result.value?.providerMessageId ?? result.value?.messageId ?? null, now: now() });
      if (isFinal && runId) scheduleRunSettle(mapping, runId);
      return;
    }
    if (result.status === 'rejected') {
      if (isFinal && runId) { clearSettleTimer(runId); pendingFinalRuns.delete(runId); }
      mapping.markCardSendFailed(row.id, { error: errorTextOfResult(result), now: now() });
      if (isFinal && runId) mapping.updateRun(runId, { state: 'failed', lastError: errorTextOfResult(result), finishedAt: now() }, now());
      return;
    }
    if (isFinal && runId) { clearSettleTimer(runId); pendingFinalRuns.delete(runId); }
    mapping.markCardSendUnknown(row.id, { error: errorTextOfResult(result), now: now() });
    if (isFinal && runId) mapping.updateRun(runId, { deliveryUnknown: true, state: 'failed', lastError: errorTextOfResult(result), finishedAt: now() }, now());
    void colleagueId;
  };
  const outboundOverrides = originalOutbound ? {
    async replyCard(colleagueId, replyToMessageId, card, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalOutbound.replyCard(colleagueId, replyToMessageId, card, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'preparing' });
      const isFinal = pendingFinalRuns.has(run.id) || run.state === 'replied';
      const kind = isFinal ? 'followup' : 'progress';
      const existingFollowups = isFinal ? mapping.listCardsForRun(run.id).filter((item) => item.kind === 'followup').length : 0;
      const created = mapping.createCard({
        dedupeKey: `mapping:${run.id}:${kind}:${randomUUID()}`,
        runId: run.id, colleagueId, chatId: run.chatId || '', chatType: run.chatType || 'group',
        threadKey: run.threadKey || '', triggerMessageId: replyToMessageId, replyToMessageId,
        mode: 'patch', kind, partIndex: isFinal ? existingFollowups + 1 : 0,
        messageState: 'sending', state: 'active',
        finalWriteState: isFinal ? 'inflight' : 'none',
        answerExposure: isFinal ? 'possible' : 'none',
        requestExcerpt: run.requestExcerpt || '', ...continuationLinkFor(mapping, run), now: now(),
      });
      const row = created.card;
      if (!created.created) return await originalOutbound.replyCard(colleagueId, replyToMessageId, card, options);
      const result = await originalOutbound.replyCard(colleagueId, replyToMessageId, card, options);
      applySendResult(mapping, row, result, { isFinal, runId: run.id, colleagueId });
      return result;
    },
    async replyCardEntity(colleagueId, replyToMessageId, cardId, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalOutbound.replyCardEntity(colleagueId, replyToMessageId, cardId, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'preparing' });
      const isFinal = pendingFinalRuns.has(run.id) || run.state === 'replied';
      const kind = isFinal ? 'followup' : 'progress';
      const existingFollowups = isFinal ? mapping.listCardsForRun(run.id).filter((item) => item.kind === 'followup').length : 0;
      const created = mapping.createCard({
        dedupeKey: `mapping:${run.id}:${kind}:${randomUUID()}`,
        runId: run.id, colleagueId, chatId: run.chatId || '', chatType: run.chatType || 'group',
        threadKey: run.threadKey || '', triggerMessageId: replyToMessageId, replyToMessageId,
        mode: 'cardkit', kind, partIndex: isFinal ? existingFollowups + 1 : 0, cardkitCardId: cardId,
        messageState: 'sending', state: 'active',
        finalWriteState: isFinal ? 'inflight' : 'none',
        answerExposure: isFinal ? 'possible' : 'none',
        requestExcerpt: run.requestExcerpt || '', ...continuationLinkFor(mapping, run), now: now(),
      });
      const row = created.card;
      if (!created.created) return await originalOutbound.replyCardEntity(colleagueId, replyToMessageId, cardId, options);
      const result = await originalOutbound.replyCardEntity(colleagueId, replyToMessageId, cardId, options);
      applySendResult(mapping, row, result, { isFinal, runId: run.id, colleagueId });
      return result;
    },
    async updateCard(colleagueId, messageId, card, options = {}) {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByMessageId(colleagueId, messageId) : null;
      const result = await originalOutbound.updateCard(colleagueId, messageId, card, options);
      if (!row || !result) return result;
      const isFinal = pendingFinalRuns.has(row.runId);
      if (result.status === 'sent') {
        if (isFinal) handleFinalUpdateSuccess(mapping, mapping.getCard(row.id) ?? row, card);
        else handleProgressUpdateSuccess(mapping, mapping.getCard(row.id) ?? row, card);
      } else if (isFinal) {
        handleFinalUpdateFailure(mapping, mapping.getCard(row.id) ?? row, result.error ?? new Error(errorTextOfResult(result)), result.status);
      } else handleProgressUpdateFailure(mapping, mapping.getCard(row.id) ?? row, card, result.status, result.error);
      return result;
    },
    async updateCardEntity(colleagueId, cardId, card, sequence, options = {}) {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByCardkitId(colleagueId, cardId) : null;
      if (!row) return await originalOutbound.updateCardEntity(colleagueId, cardId, card, sequence, options);
      const isFinal = pendingFinalRuns.has(row.runId);
      const retryable = isFinal || cardOutcomeKind(card) !== null;
      const outcome = await writeCardkitWithFreshSequence({
        mapping, row, fallbackSequence: sequence, retryable,
        invoke: (nextSequence) => originalOutbound.updateCardEntity(colleagueId, cardId, card, nextSequence, options),
      });
      const fresh = mapping.getCard(row.id) ?? row;
      if (outcome.ok) {
        if (isFinal) handleFinalUpdateSuccess(mapping, fresh, card);
        else handleProgressUpdateSuccess(mapping, fresh, card);
        return outcome.result;
      }
      if (!outcome.result) throw outcome.error;
      if (!isSupersededSequenceFailure(outcome, fresh, retryable)) {
        if (isFinal) handleFinalUpdateFailure(mapping, fresh, outcome.error, outcome.result.status);
        else handleProgressUpdateFailure(mapping, fresh, card, outcome.result.status, outcome.error);
      }
      return outcome.result;
    },
    async updateCardElementContent(colleagueId, cardId, elementId, content, sequence, options = {}) {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByCardkitId(colleagueId, cardId) : null;
      if (!row) return await originalOutbound.updateCardElementContent(colleagueId, cardId, elementId, content, sequence, options);
      if (row && String(content ?? '').trim() !== '') {
        mapping.updateCard(row.id, { answerExposure: row.answerExposure === 'confirmed' ? 'confirmed' : 'possible' }, now());
      }
      const outcome = await writeCardkitWithFreshSequence({
        mapping, row, fallbackSequence: sequence, retryable: false,
        invoke: (nextSequence) => originalOutbound.updateCardElementContent(colleagueId, cardId, elementId, content, nextSequence, options),
      });
      const fresh = mapping.getCard(row.id) ?? row;
      if (outcome.ok) {
        mapping.updateCard(row.id, { answerExposure: 'confirmed', ...(fresh.lastError ? { lastError: null } : {}) }, now());
        return outcome.result;
      }
      if (!outcome.result) throw outcome.error;
      const result = outcome.result;
      if (result.status === 'unknown') {
        const message = errorTextOfResult(result);
        mapping.updateCard(row.id, {
          answerExposure: 'possible', writeUncertain: true, writeState: 'uncertain', state: 'delivery_unknown',
          lastError: message,
        }, now());
        mapping.updateRun(row.runId, { deliveryUnknown: true, state: 'failed', lastError: message, finishedAt: now() }, now());
        clearSettleTimer(row.runId);
        pendingFinalRuns.delete(row.runId);
      } else if (result.status === 'rejected' && !isSupersededSequenceFailure(outcome, fresh, false)) {
        const message = errorTextOfResult(result);
        if (message !== '' && message !== fresh.lastError) mapping.updateCard(row.id, { lastError: message }, now());
      }
      return result;
    },
    async replyText(colleagueId, replyToMessageId, text, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalOutbound.replyText(colleagueId, replyToMessageId, text, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'finalizing' });
      const isFinal = pendingFinalRuns.has(run.id) || run.state === 'replied';
      const existingText = mapping.listCardsForRun(run.id).filter((item) => item.kind === 'text').length;
      const created = mapping.createCard({
        dedupeKey: `mapping:${run.id}:text:${existingText}:${randomUUID()}`,
        runId: run.id, colleagueId, chatId: run.chatId || '', chatType: run.chatType || 'group',
        threadKey: run.threadKey || '', triggerMessageId: replyToMessageId, replyToMessageId,
        mode: 'text', kind: 'text', partIndex: isFinal ? 1 : 0, subIndex: existingText,
        messageState: 'sending', state: 'active', finalWriteState: 'inflight',
        answerExposure: 'possible', requestExcerpt: run.requestExcerpt || '', ...continuationLinkFor(mapping, run), now: now(),
      });
      const row = created.card;
      if (!created.created) return await originalOutbound.replyText(colleagueId, replyToMessageId, text, options);
      const result = await originalOutbound.replyText(colleagueId, replyToMessageId, text, options);
      applySendResult(mapping, row, result, { isFinal, runId: run.id, colleagueId });
      return result;
    },
  } : null;
  if (outboundOverrides && typeof originalOutbound.updateCardSettings === 'function') {
    outboundOverrides.updateCardSettings = async (colleagueId, cardId, settings, sequence, options = {}) => {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByCardkitId(colleagueId, cardId) : null;
      if (!row) return await originalOutbound.updateCardSettings(colleagueId, cardId, settings, sequence, options);
      const outcome = await writeCardkitWithFreshSequence({
        mapping, row, fallbackSequence: sequence, retryable: true,
        invoke: (nextSequence) => originalOutbound.updateCardSettings(colleagueId, cardId, settings, nextSequence, options),
      });
      if (outcome.ok) return outcome.result;
      if (outcome.result) return outcome.result;
      throw outcome.error;
    };
  }
  const wrappedOutbound = originalOutbound && outboundOverrides
    // gateway.outbound 由 FeishuGateway 冻结为非可配置属性，Proxy get 返回覆盖函数会触发不变量 TypeError；
    // 原来的出站函数都绑定在网关实例上，复制到新对象即可安全覆盖。
    ? { ...originalOutbound, ...outboundOverrides }
    : null;

  const wrappedGateway = new Proxy(originalGateway, {
    get(target, prop) {
      if (prop === 'outbound' && wrappedOutbound) return wrappedOutbound;
      if (Object.prototype.hasOwnProperty.call(gatewayOverrides, prop)) return gatewayOverrides[prop];
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  pipeline.gateway = wrappedGateway;

  const closeOpenCardkitStreams = async (colleagueId, mapping) => {
    if (typeof originalGateway.updateCardSettings !== 'function') return 0;
    let closed = 0;
    for (const card of mapping.listOpenCardkitCards(colleagueId)) {
      try {
        const nextSequence = mapping.allocateCardkitSequence(card.id, now());
        if (!Number.isInteger(nextSequence)) continue;
        await originalGateway.updateCardSettings(colleagueId, card.cardkitCardId, { config: { streaming_mode: false } }, nextSequence);
        mapping.updateCard(card.id, { streamingClosed: true }, now());
        closed += 1;
      } catch (error) {
        logger.warn?.(`[colleague-agent] 关闭遗留 CardKit 流式失败（${colleagueId} / ${card.cardkitCardId}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return closed;
  };

  const sessionContinuationObserver = installSessionContinuationObserver({
    subscribe: subscribeSessionEvents,
    getColleagues,
    storeFor,
    mappingFor,
    gateway: originalGateway,
    logger,
    now,
  });

  return {
    mappingFor,
    setLlm,
    probes,
    pendingFinalRuns,
    dispose() {
      sessionContinuationObserver.dispose();
      for (const timer of settleTimers.values()) clearTimeout(timer);
      settleTimers.clear();
      pendingFinalRuns.clear();
    },
    async recoverAll(colleagues = []) {
      for (const colleague of colleagues) {
        const { store, mapping } = mappingContext(colleague.id);
        if (mapping) mapping.recoverInterrupted({ colleagueId: colleague.id, now: now() });
        if (mapping) {
          for (const run of mapping.listStartupInterruptedRuns(colleague.id)) {
            const targetState = run.state === 'failed' ? 'failed' : (run.state === 'cancelled' ? 'cancelled' : 'interrupted');
            let current = null;
            try {
              current = typeof store.getMessage === 'function' ? store.getMessage(run.triggerMessageId) : null;
            } catch {
              current = null;
            }
            if (!current) continue;
            if (current.replyState === targetState && current.replyRunId === run.id) continue;
            markMessageState(store, run.triggerMessageId, {
              replyState: targetState,
              phase: 'recovered',
              runId: run.id,
            });
          }
        }
        const ledger = ledgerFor(store);
        if (ledger) await reconcileStore(store, ledger);
        if (mapping) await closeOpenCardkitStreams(colleague.id, mapping);
      }
    },
  };
}
