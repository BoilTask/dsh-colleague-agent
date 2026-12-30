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
import { INTERRUPTED_TEXT, INTERRUPTED_BY_USER_TEXT } from './cards.js';
import { FeishuGatewayError } from './feishu-gateway.js';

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

function errorOutcome(error) {
  if (error instanceof FeishuGatewayError) return error.outcome === 'failed' ? 'failed' : 'unknown';
  return 'unknown';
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
  const rootId = typeof message.rootId === 'string' ? message.rootId.trim() : '';
  if (threadId !== '' && parentId === threadId) return '';
  if (rootId !== '' && parentId === rootId && threadId === '') return '';
  return parentId;
}

/**
 * 观测式卡片映射与接续接线：不改写主回复流程的卡片发送/回退逻辑，
 * 仅通过包装 accept / actions.runAction / gateway 记录映射、注入接续上下文并在接续占用时阻止重复执行。
 */
export function installCardMappingObserver({
  pipeline, storeFor, getColleague = null, logger = console, llm = null, now = Date.now,
}) {
  if (!pipeline || pipeline.__cardMappingInstalled) return null;
  pipeline.__cardMappingInstalled = true;
  const originalGateway = pipeline.gateway;
  const originalActions = pipeline.actions;
  const originalAccept = typeof pipeline.accept === 'function' ? pipeline.accept.bind(pipeline) : null;
  const mappings = new WeakMap();
  const pendingFinalRuns = new Set();
  const probes = new Map();
  let llmRef = llm;

  const judge = new CardContinuationJudge({ llm: llmRef, logger });
  const setLlm = (value) => {
    llmRef = value ?? null;
    judge.llm = value && typeof value.complete === 'function' ? value : null;
  };

  const mappingFor = (store) => {
    if (!store || !store.db) return null;
    let mapping = mappings.get(store);
    if (!mapping) {
      mapping = new ReplyMapping({ db: store.db, now, logger });
      mappings.set(store, mapping);
      try {
        mapping.recoverInterrupted({ now: now() });
      } catch (error) {
        logger.warn?.(`[colleague-agent] 启动恢复卡片映射失败（已忽略）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return mapping;
  };

  const ensureRunForTrigger = (mapping, store, colleagueId, triggerMessageId, { state = 'preparing', requestText = '' } = {}) => {
    const id = replyRunIdFor(colleagueId, triggerMessageId);
    const existing = mapping.getRun(id);
    if (existing) return existing;
    const message = typeof store?.getMessage === 'function' ? store.getMessage(triggerMessageId) : null;
    const chatId = message?.chatId ?? '';
    const chatType = message?.chatType ?? (message?.chatId?.startsWith?.('oc_') ? 'group' : 'p2p');
    const threadKey = typeof message?.threadId === 'string' ? message.threadId : (typeof message?.rootId === 'string' ? message.rootId : '');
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
    const created = mapping.createCard({
      dedupeKey, runId: run.id, colleagueId: colleague.id, chatId, chatType: run.chatType || 'group',
      threadKey: run.threadKey || '', triggerMessageId: triggerId, replyToMessageId: triggerId,
      mode: 'text', kind: 'notice', messageState: 'sending', state: 'active', finalWriteState: 'inflight',
      requestExcerpt: run.requestExcerpt || '', now: now(),
    });
    if (!created.created) return null;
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

  const latestUnknownGuard = ({ mapping, mappingStore, colleague, message, chatId, threadKey, text }) => {
    const quotedId = quotedCardIdOf(message);
    if (quotedId !== '') {
      const quoted = mapping.getCardByMessageId(colleague.id, quotedId);
      if (quoted) {
        const quotedRun = mapping.getRun(quoted.runId);
        if (quotedRun?.deliveryUnknown === true || quoted.state === 'delivery_unknown' || quoted.finalUnknownSeen === true) {
          return quotedRun?.id ?? quoted.runId;
        }
      }
      if (quoted && quoted.kind !== 'notice' && quoted.state === 'final') return null;
    }
    if (quotedId !== '') return null;
    if (!isExplicitContinue(text) && !hasContinuationSignal(text)) return null;
    const recent = mapping.listRecentCards({ colleagueId: colleague.id, chatId, threadKey: threadKey || '', limit: 5 });
    const first = recent.find((card) => card.kind !== 'notice') ?? null;
    if (first && first.run?.deliveryUnknown === true) return first.runId;
    return null;
  };

  const candidateForMessage = ({ mapping, colleague, message, chatId, threadKey }) => {
    const quotedId = quotedCardIdOf(message);
    if (quotedId !== '') {
      const quoted = mapping.getCardByMessageId(colleague.id, quotedId);
      return { quotedCard: quoted, candidates: quoted && quoted.kind !== 'notice' ? [quoted] : [], quotedId };
    }
    const exact = mapping.listContinuationCandidates({ colleagueId: colleague.id, chatId, threadKey: threadKey || '', now: now(), limit: 5 });
    if (exact.length > 0) return { quotedCard: null, candidates: exact, quotedId: '' };
    const anyThread = mapping.listContinuationCandidates({ colleagueId: colleague.id, chatId, threadKey: threadKey || '', anyThread: true, now: now(), limit: 5 });
    return { quotedCard: null, candidates: anyThread, quotedId: '' };
  };

  if (originalAccept) {
    pipeline.accept = (colleague, message, store) => {
      try {
        if (colleague && message && message.senderType !== 'bot' && message.senderType !== 'app') {
          const mapping = mappingFor(store);
          if (mapping) {
            const text = messageTextOf(message);
            const chatType = message.chatType === 'p2p' ? 'p2p' : 'group';
            const chatId = typeof message.chatId === 'string' ? message.chatId : '';
            const threadKey = typeof message.threadId === 'string' ? message.threadId : (typeof message.rootId === 'string' ? message.rootId : '');
            if (!isNegativeOrSwitch(text) && (isContinuationLike(text) || quotedCardIdOf(message) !== '')) {
              const unknownRunId = latestUnknownGuard({ mapping, mappingStore: store, colleague, message, chatId, threadKey, text });
              if (unknownRunId) {
                void sendDedupedNotice({ store, mapping, colleague, message, dedupeKey: `mapping:notice:${unknownRunId}`, text: UNKNOWN_NOTICE_TEXT }).catch(() => {});
                return;
              }
              if (isContinuationLike(text)) {
                const { quotedCard, candidates } = candidateForMessage({ mapping, colleague, message, chatId, threadKey });
                const quotedBad = quotedCard && !isContinuableCard(quotedCard, now());
                if (!quotedBad) {
                  const target = quotedCard && isContinuableCard(quotedCard, now()) ? quotedCard : candidates.find((card) => isContinuableCard(card, now()));
                  if (target) {
                    const targetRun = mapping.getRun(target.runId);
                    if (targetRun && (targetRun.continuationClaimedBy || targetRun.deliveryUnknown)) {
                      void sendDedupedNotice({ store, mapping, colleague, message, dedupeKey: `mapping:conflict:${targetRun.id}:${message.messageId}`, text: targetRun.deliveryUnknown ? UNKNOWN_NOTICE_TEXT : CONFLICT_NOTICE_TEXT }).catch(() => {});
                      return;
                    }
                    probes.set(`${colleague.id}:${message.messageId}`, {
                      cardId: target.id,
                      runId: target.runId,
                      runIdSnapshot: target.runId,
                      candidateIds: candidates.slice(0, 5).map((card) => card.id),
                      quotedId: quotedCardIdOf(message),
                      triggerMessageId: message.messageId,
                      chatId,
                      threadKey,
                      createdAt: now(),
                    });
                  }
                }
              }
            }
          }
        }
      } catch (error) {
        logger.warn?.(`[colleague-agent] 接续预分类失败（按正常消息处理）：${error instanceof Error ? error.message : String(error)}`);
      }
      return originalAccept(colleague, message, store);
    };
  }

  const resolveContinuationInRun = async ({ mapping, store, colleague, input, triggerMessageId, message, text, injectedContext }) => {
    const chatId = input.chatId;
    const threadKey = typeof input.threadKey === 'string' ? input.threadKey : '';
    const probe = probes.get(`${colleague.id}:${triggerMessageId}`) ?? null;
    probes.delete(`${colleague.id}:${triggerMessageId}`);
    if (isNegativeOrSwitch(text)) return { injectedContext, blocked: null };
    const quotedId = quotedCardIdOf(message);
    const explicit = isExplicitContinue(text);
    const signal = hasContinuationSignal(text);
    if (!probe && !quotedId && !explicit && !signal) return { injectedContext, blocked: null };

    let quotedCard = quotedId ? mapping.getCardByMessageId(colleague.id, quotedId) : null;
    if (quotedCard && (quotedCard.state === 'delivery_unknown' || quotedCard.run?.deliveryUnknown === true)) {
      return { injectedContext, blocked: UNKNOWN_NOTICE_TEXT };
    }
    let candidateCards = [];
    if (probe) {
      candidateCards = [];
      for (const id of probe.candidateIds ?? []) {
        const card = mapping.getCard(id);
        if (card) candidateCards.push(card);
      }
      if (candidateCards.length === 0) {
        const target = mapping.getCard(probe.cardId);
        if (target) candidateCards = [target];
      }
    } else if (quotedCard) {
      candidateCards = [quotedCard];
    } else if (explicit || signal) {
      const exact = mapping.listContinuationCandidates({ colleagueId: colleague.id, chatId, threadKey, now: now(), limit: 5 });
      const any = exact.length > 0 ? exact : mapping.listContinuationCandidates({ colleagueId: colleague.id, chatId, threadKey, anyThread: true, now: now(), limit: 5 });
      candidateCards = any;
      if (!quotedCard && any.length > 0) {
        const first = any[0];
        if (first.run?.deliveryUnknown === true) return { injectedContext, blocked: UNKNOWN_NOTICE_TEXT };
      }
    }
    const quotedUsable = quotedCard && isContinuableCard(quotedCard, now()) ? quotedCard : null;
    const rule = decideContinuationByRule({ text, quotedCard: quotedUsable, candidates: candidateCards, now: now() });
    let targetCard = null;
    if (rule.action === 'continue') {
      targetCard = mapping.getCard(rule.cardId);
    } else if (rule.action === 'judge') {
      const judgeCards = (rule.cards ?? []).filter((card) => isContinuableCard(card, now())).slice(0, 5);
      if (judgeCards.length > 0) {
        const verdict = await judge.judge({ candidates: judgeCards, messageText: text, quotedCard: quotedUsable ?? null });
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
    const claim = mapping.claimContinuation(oldRun.id, newRun.id, 'natural', now());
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
            const lastUserId = sourceIds[sourceIds.length - 1] ?? triggerMessageId;
            const message = typeof store.getMessage === 'function' ? store.getMessage(lastUserId) : null;
            const text = messageTextOf(message);
            const threadKey = typeof input.threadKey === 'string' ? input.threadKey : '';
            ensureRunForTrigger(mapping, store, colleague.id, triggerMessageId, { state: 'preparing', requestText: text });
            let resolved;
            try {
              resolved = await resolveContinuationInRun({
                mapping, store, colleague, input: { ...input, chatId, threadKey }, triggerMessageId, message, text,
                injectedContext: injectedContext ?? [],
              });
            } catch (error) {
              logger.warn?.(`[colleague-agent] 接续判定失败（按正常消息处理）：${error instanceof Error ? error.message : String(error)}`);
              resolved = { injectedContext: injectedContext ?? [], blocked: null };
            }
            if (resolved.blocked) {
              mapping.updateRun(replyRunIdFor(colleague.id, triggerMessageId), { state: 'silent', interruptReason: 'continuation_notice', finishedAt: now() }, now());
              return { text: resolved.blocked, sessionId: null };
            }
            mapping.updateRun(replyRunIdFor(colleague.id, triggerMessageId), { state: 'running', threadKey, heartbeatAt: now() }, now());
            const nextInput = { ...input, injectedContext: resolved.injectedContext };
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
              return result;
            } catch (error) {
              const aborted = error?.name === 'AbortError';
              mapping.updateRun(replyRunIdFor(colleague.id, triggerMessageId), {
                state: aborted ? 'interrupted' : 'failed',
                finishedAt: now(),
                interruptReason: aborted ? 'agent_aborted' : 'agent_failed',
                lastError: error instanceof Error ? error.message : String(error),
              }, now());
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

  const handleFinalUpdateFailure = (mapping, row, error) => {
    const outcome = errorOutcome(error);
    const message = error instanceof Error ? error.message : String(error);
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
    mapping.updateCard(row.id, {
      finalWriteState: 'confirmed', state: 'final', answerExposure: 'confirmed',
      writeState: 'idle', lastError: null, answerExcerpt: extractCardText(card), finishedAt: now(),
    }, now());
    mapping.updateRun(row.runId, { state: 'replied', finishedAt: now() }, now());
    pendingFinalRuns.delete(row.runId);
  };

  const handleProgressUpdateSuccess = (mapping, row, card) => {
    if (row.state === 'final' || row.finalWriteState === 'confirmed' || row.state === 'delivery_unknown') return;
    const text = extractCardText(card);
    if (text.includes(INTERRUPTED_TEXT) || text.includes(INTERRUPTED_BY_USER_TEXT)) {
      mapping.updateCard(row.id, {
        state: 'interrupted', interruptedAt: now(), continuationUntil: now() + CARD_CONTINUATION_TTL_MS,
      }, now());
      mapping.updateRun(row.runId, { state: 'interrupted', interruptReason: 'pipeline_interrupted', finishedAt: now() }, now());
    }
  };

  const gatewayOverrides = {
    async replyCard(colleagueId, replyToMessageId, card, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalGateway.replyCard(colleagueId, replyToMessageId, card, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'preparing' });
      const isFinal = pendingFinalRuns.has(run.id);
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
        if (errorOutcome(error) === 'failed') mapping.markCardSendFailed(row.id, { error: message, now: now() });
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
      const isFinal = pendingFinalRuns.has(run.id);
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
        if (errorOutcome(error) === 'failed') mapping.markCardSendFailed(row.id, { error: message, now: now() });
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
        throw error;
      }
    },
    async updateCardEntity(colleagueId, cardId, card, sequence) {
      const { mapping } = mappingContext(colleagueId);
      const row = mapping ? mapping.getCardByCardkitId(colleagueId, cardId) : null;
      if (!row) return await originalGateway.updateCardEntity(colleagueId, cardId, card, sequence);
      const isFinal = pendingFinalRuns.has(row.runId);
      try {
        const result = await originalGateway.updateCardEntity(colleagueId, cardId, card, sequence);
        if (isFinal) handleFinalUpdateSuccess(mapping, mapping.getCard(row.id) ?? row, card);
        else handleProgressUpdateSuccess(mapping, mapping.getCard(row.id) ?? row, card);
        return result;
      } catch (error) {
        if (isFinal) handleFinalUpdateFailure(mapping, mapping.getCard(row.id) ?? row, error);
        throw error;
      }
    },
    async replyText(colleagueId, replyToMessageId, text, options = {}) {
      const { store, mapping } = mappingContext(colleagueId);
      if (!mapping) return await originalGateway.replyText(colleagueId, replyToMessageId, text, options);
      const run = ensureRunForTrigger(mapping, store, colleagueId, replyToMessageId, { state: 'finalizing' });
      const isFinal = pendingFinalRuns.has(run.id);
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
        if (isFinal) {
          const currentRun = mapping.getRun(run.id);
          if (currentRun && !currentRun.deliveryUnknown) {
            mapping.updateRun(run.id, { state: 'replied', finishedAt: now() }, now());
          }
          pendingFinalRuns.delete(run.id);
        }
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

  const wrappedGateway = new Proxy(originalGateway, {
    get(target, prop) {
      if (Object.prototype.hasOwnProperty.call(gatewayOverrides, prop)) return gatewayOverrides[prop];
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  pipeline.gateway = wrappedGateway;

  return {
    mappingFor,
    setLlm,
    probes,
    pendingFinalRuns,
    recoverAll(colleagues = []) {
      for (const colleague of colleagues) {
        const { mapping } = mappingContext(colleague.id);
        if (mapping) mapping.recoverInterrupted({ colleagueId: colleague.id, now: now() });
      }
    },
  };
}
