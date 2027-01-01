import { randomUUID } from 'node:crypto';
import { assistantMessageInfo } from './agent-runtime.js';
import {
  ProgressState,
  buildAgentInterruptedCard,
  buildCancelledCard,
  buildFailureCard,
  buildFinalCard,
  buildInterruptedCard,
  buildProgressCard,
} from './cards.js';
import { CARD_CONTINUATION_TTL_MS } from './reply-mapping.js';
import { FeishuGatewayError } from './feishu-gateway.js';
import { ChatAuthStore } from './chat-auth.js';

const PROGRESS_UPDATE_DELAY_MS = 250;

function safeMessage(error) {
  return error instanceof Error ? error.message : String(error ?? 'unknown');
}

function gatewayOutcome(error) {
  if (error instanceof FeishuGatewayError) return error.outcome === 'failed' ? 'failed' : 'unknown';
  return 'unknown';
}

export function installSessionContinuationObserver({
  subscribe = null,
  getColleagues = () => [],
  storeFor,
  mappingFor,
  gateway,
  logger = console,
  now = Date.now,
}) {
  const controllers = new Map();
  let disposed = false;

  const logWarning = (message) => {
    logger.warn?.(`[colleague-agent] ${message}`);
  };

  const createController = (session, startEvent) => {
    const sessionId = session.id;
    const startSeq = Number.isFinite(startEvent?.seq) ? startEvent.seq : null;
    let chain = Promise.resolve();
    let updateChain = Promise.resolve();
    let stopped = false;
    let initialized = false;
    let context = null;
    let state = null;
    let finalText = '';
    let lastText = '';
    let timer = null;
    let turnEnded = false;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (controllers.get(sessionId) === controller) controllers.delete(sessionId);
    };

    const flushProgress = async () => {
      if (stopped || !initialized || turnEnded || !context || !context.cardMessageId) return;
      const { colleague, mapping, cardRow } = context;
      const card = buildProgressCard({ label: colleague.label, state, colleagueLabel: colleague.label });
      try {
        await gateway.updateCard(colleague.id, context.cardMessageId, card);
        mapping.updateCard(cardRow.id, {
          writeState: 'idle',
          ...(state.currentText.trim() !== '' ? { answerExposure: 'possible' } : {}),
          lastError: null,
        }, now());
      } catch (error) {
        const message = safeMessage(error);
        if (gatewayOutcome(error) === 'failed') {
          mapping.updateCard(cardRow.id, { lastError: message }, now());
          logWarning(`更新会话续跑卡片失败（${colleague.id} / ${sessionId}）：${message}`);
          return;
        }
        const current = mapping.getCard(cardRow.id);
        mapping.updateCard(cardRow.id, {
          answerExposure: state.currentText.trim() !== '' || current?.answerExposure === 'possible' ? 'possible' : 'none',
          writeUncertain: true,
          writeState: 'uncertain',
          state: 'delivery_unknown',
          lastError: message,
        }, now());
        mapping.updateRun(context.newRun.id, {
          deliveryUnknown: true,
          state: 'failed',
          lastError: message,
          finishedAt: now(),
        }, now());
        logWarning(`会话续跑卡片更新结果未知，停止后续写入（${colleague.id} / ${sessionId}）：${message}`);
        stop();
      }
    };

    const scheduleFlush = () => {
      if (stopped || turnEnded || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        updateChain = updateChain.then(flushProgress).catch((error) => {
          logWarning(`刷新会话续跑卡片失败（${sessionId}）：${safeMessage(error)}`);
        });
      }, PROGRESS_UPDATE_DELAY_MS);
      timer?.unref?.();
    };

    const finalize = async (reason) => {
      if (stopped || !initialized || !context) {
        stop();
        return;
      }
      turnEnded = true;
      if (controllers.get(sessionId) === controller) controllers.delete(sessionId);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      await updateChain.catch(() => {});
      if (stopped) {
        stop();
        return;
      }
      const { colleague, mapping, newRun, cardRow, cardMessageId } = context;
      const reasonKind = typeof reason?.kind === 'string' ? reason.kind : 'unknown';
      const subKind = typeof reason?.reason?.kind === 'string' ? reason.reason.kind : '';
      const answer = (finalText || lastText || state.currentText).trim();
      let kind = 'failure';
      if (reasonKind === 'completed' && answer !== '') kind = 'final';
      else if (reasonKind === 'aborted' && subKind === 'user') kind = 'cancelled';
      else if (reasonKind === 'aborted') kind = 'interrupted';
      const at = now();
      const options = { label: colleague.label, colleagueLabel: colleague.label, state };
      let card;
      if (kind === 'final') card = buildFinalCard({ ...options, text: answer, completedAt: at });
      else if (kind === 'interrupted') card = subKind === 'disposed' ? buildAgentInterruptedCard(options) : buildInterruptedCard(options);
      else if (kind === 'cancelled') card = buildCancelledCard(options);
      else card = buildFailureCard(options);
      try {
        await gateway.updateCard(colleague.id, cardMessageId, card);
        if (kind === 'final') {
          mapping.updateCard(cardRow.id, {
            state: 'final',
            finalWriteState: 'confirmed',
            answerExposure: 'confirmed',
            progressSealed: true,
            writeState: 'idle',
            answerExcerpt: answer,
            finishedAt: at,
            lastError: null,
          }, at);
          mapping.updateRun(newRun.id, {
            state: 'replied',
            answerExcerpt: answer,
            finishedAt: at,
            heartbeatAt: at,
          }, at);
        } else if (kind === 'interrupted') {
          mapping.updateCard(cardRow.id, {
            state: 'interrupted',
            interruptedAt: at,
            continuationUntil: at + CARD_CONTINUATION_TTL_MS,
            lastError: null,
          }, at);
          mapping.updateRun(newRun.id, {
            state: 'interrupted',
            interruptReason: subKind === 'disposed' ? 'agent_disposed' : 'session_turn_interrupted',
            finishedAt: at,
          }, at);
        } else if (kind === 'cancelled') {
          mapping.updateCard(cardRow.id, {
            state: 'cancelled',
            interruptedAt: at,
            continuationUntil: at + CARD_CONTINUATION_TTL_MS,
            lastError: null,
          }, at);
          mapping.updateRun(newRun.id, {
            state: 'cancelled',
            interruptReason: 'session_turn_cancelled',
            finishedAt: at,
          }, at);
        } else {
          mapping.updateCard(cardRow.id, {
            state: 'failed',
            interruptedAt: at,
            continuationUntil: at + CARD_CONTINUATION_TTL_MS,
            lastError: reasonKind === 'completed' ? '会话未返回文字内容' : null,
          }, at);
          mapping.updateRun(newRun.id, {
            state: 'failed',
            interruptReason: 'session_turn_failed',
            lastError: reasonKind === 'completed' ? '会话未返回文字内容' : null,
            finishedAt: at,
          }, at);
        }
      } catch (error) {
        const message = safeMessage(error);
        if (gatewayOutcome(error) === 'failed') {
          mapping.updateCard(cardRow.id, {
            ...(kind === 'final' ? { state: 'failed', finalWriteState: 'none' } : {}),
            lastError: message,
          }, at);
          mapping.updateRun(newRun.id, {
            state: kind === 'interrupted' ? 'interrupted' : 'failed',
            interruptReason: 'session_turn_card_failed',
            lastError: message,
            finishedAt: at,
          }, at);
        } else {
          mapping.updateCard(cardRow.id, {
            state: 'delivery_unknown',
            finalWriteState: 'uncertain',
            finalUnknownSeen: true,
            writeState: 'uncertain',
            writeUncertain: true,
            answerExposure: kind === 'final' || state.currentText.trim() !== '' ? 'possible' : (mapping.getCard(cardRow.id)?.answerExposure ?? 'none'),
            lastError: message,
          }, at);
          mapping.updateRun(newRun.id, {
            deliveryUnknown: true,
            state: 'failed',
            lastError: message,
            finishedAt: at,
          }, at);
        }
        logWarning(`写入会话续跑卡片终态失败（${colleague.id} / ${sessionId}）：${message}`);
      }
      stop();
    };

    const handleEvent = async (event) => {
      if (stopped || !initialized || !state) return;
      if (startSeq !== null && Number.isFinite(event?.seq) && event.seq <= startSeq) return;
      switch (event?.type) {
        case 'session/title':
          state.apply({ type: 'session-title', title: event.data?.title });
          scheduleFlush();
          break;
        case 'assistant/message': {
          const info = assistantMessageInfo(event.data?.message);
          state.apply({
            type: 'assistant-message',
            text: info.text,
            hasToolCalls: info.hasToolCalls,
            step: event.data?.step,
          });
          if (info.text.trim() !== '') {
            if (info.hasToolCalls) lastText = info.text.trim();
            else finalText = info.text.trim();
          }
          scheduleFlush();
          break;
        }
        case 'tool/call':
          state.apply({
            type: 'tool-call',
            callId: event.data?.callId,
            name: event.data?.name,
            arguments: event.data?.arguments,
          });
          scheduleFlush();
          break;
        case 'tool/result': {
          const message = event.data?.message;
          state.apply({
            type: 'tool-result',
            callId: message?.toolCallId ?? message?.source?.callId ?? '',
            isError: message?.isError === true || Boolean(event.data?.error),
          });
          scheduleFlush();
          break;
        }
        case 'turn/end':
          await finalize(event.data?.reason);
          break;
        default:
          break;
      }
    };

    const initialize = async () => {
      if (disposed || stopped) return;
      const at = now();
      let found = null;
      for (const colleague of getColleagues() ?? []) {
        if (!colleague || typeof colleague.id !== 'string' || colleague.id === '' || colleague.enabled === false) continue;
        let store = null;
        let mapping = null;
        try {
          store = storeFor(colleague.id);
          if (!store) continue;
          mapping = mappingFor(store);
          if (!mapping) continue;
          if (mapping.listActiveRunsBySession(sessionId).length > 0) {
            stop();
            return;
          }
          const anchor = mapping.findSessionContinuationAnchor(sessionId, { now: at });
          if (anchor) {
            const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: colleague.id, now });
            const verdict = chatAuth.checkEligibility({ chatId: anchor.chatId, now: at });
            if (!verdict.allowed) {
              logWarning(`会话续跑所在聊天当前不可回复（${colleague.id} / ${anchor.chatId} / ${verdict.reason}）`);
              stop();
              return;
            }
            found = { colleague, store, mapping, anchor };
            break;
          }
        } catch (error) {
          logWarning(`查找会话续跑关联任务失败（${colleague.id} / ${sessionId}）：${safeMessage(error)}`);
        }
      }
      if (!found) {
        stop();
        return;
      }
      const { colleague, mapping, anchor } = found;
      const oldCard = mapping.listCardsForRun(anchor.id).find((card) => typeof card.cardMessageId === 'string' && card.cardMessageId !== '') ?? null;
      const newRunId = `reply:${colleague.id}:${anchor.triggerMessageId}:resume:${randomUUID()}`;
      let claim;
      try {
        claim = mapping.claimSessionContinuation(anchor.id, newRunId, {
          sessionId,
          now: at,
          requestExcerpt: anchor.requestExcerpt || '',
        });
      } catch (error) {
        logWarning(`占用会话续跑任务失败（${colleague.id} / ${sessionId}）：${safeMessage(error)}`);
        stop();
        return;
      }
      if (!claim?.claimed) {
        stop();
        return;
      }
      const { oldRun, newRun } = claim;
      state = new ProgressState({ label: colleague.label, now });
      if (typeof session.title === 'string' && session.title.trim() !== '') {
        state.apply({ type: 'session-title', title: session.title });
      }
      const replyToMessageId = oldRun.replyToMessageId || oldRun.triggerMessageId;
      const replyInThread = Boolean(oldCard?.threadKey || oldRun.threadKey);
      const created = mapping.createCard({
        dedupeKey: `mapping:${newRun.id}:progress:${randomUUID()}`,
        runId: newRun.id,
        colleagueId: colleague.id,
        chatId: oldRun.chatId,
        chatType: oldRun.chatType,
        threadKey: oldCard?.threadKey || oldRun.threadKey || '',
        triggerMessageId: oldRun.triggerMessageId,
        replyToMessageId,
        sessionId,
        mode: 'patch',
        kind: 'progress',
        messageState: 'sending',
        state: 'active',
        requestExcerpt: oldRun.requestExcerpt || '',
        continuedFromRunId: oldRun.id,
        continuedFromCardId: oldCard?.id ?? null,
        now: at,
      });
      if (!created.created) {
        mapping.updateRun(newRun.id, { state: 'failed', lastError: '创建接续卡记录失败', finishedAt: at }, at);
        stop();
        return;
      }
      const cardRow = created.card;
      const initialCard = buildProgressCard({ label: colleague.label, state, colleagueLabel: colleague.label });
      let result;
      try {
        result = await gateway.replyCard(colleague.id, replyToMessageId, initialCard, { replyInThread });
      } catch (error) {
        const message = safeMessage(error);
        if (gatewayOutcome(error) === 'failed') mapping.markCardSendFailed(cardRow.id, { error: message, now: now() });
        else mapping.markCardSendUnknown(cardRow.id, { error: message, now: now() });
        mapping.updateRun(newRun.id, {
          state: 'failed',
          interruptReason: 'session_resume_card_failed',
          lastError: message,
          finishedAt: now(),
        }, now());
        logWarning(`发送会话续跑卡片失败（${colleague.id} / ${sessionId}）：${message}`);
        stop();
        return;
      }
      const cardMessageId = result?.providerMessageId ?? null;
      if (typeof cardMessageId !== 'string' || cardMessageId === '') {
        const message = '发送会话续跑卡片后未返回 message_id';
        mapping.markCardSendUnknown(cardRow.id, { error: message, now: now() });
        mapping.updateRun(newRun.id, {
          state: 'failed',
          interruptReason: 'session_resume_card_unknown',
          lastError: message,
          finishedAt: now(),
        }, now());
        stop();
        return;
      }
      mapping.markCardSent(cardRow.id, { messageId: cardMessageId, now: now() });
      mapping.updateRun(newRun.id, { state: 'running', sessionId, heartbeatAt: now() }, now());
      context = { colleague, store: found.store, mapping, oldRun, newRun, cardRow, cardMessageId };
      initialized = true;
      logger.info?.(`[colleague-agent] 检测到 DSH 会话续跑，已创建接续卡（${colleague.id} / ${sessionId} / ${newRun.id}）`);
    };

    const controller = {
      stop,
      enqueue(_session, event) {
        chain = chain.then(() => handleEvent(event)).catch((error) => {
          logWarning(`处理会话续跑事件失败（${sessionId}）：${safeMessage(error)}`);
        });
      },
      start() {
        chain = chain.then(initialize).catch((error) => {
          logWarning(`初始化会话续跑卡片失败（${sessionId}）：${safeMessage(error)}`);
          stop();
        });
      },
    };
    return controller;
  };

  const handleSessionEvent = (session, event) => {
    if (disposed || !session || typeof session.id !== 'string' || session.id === '' || !event || typeof event !== 'object') return;
    const existing = controllers.get(session.id);
    if (existing) {
      existing.enqueue(session, event);
      return;
    }
    if (event.type !== 'turn/start') return;
    if (session.header?.parentSession) return;
    const controller = createController(session, event);
    controllers.set(session.id, controller);
    controller.start();
  };

  let unsubscribe = null;
  if (typeof subscribe === 'function') {
    try {
      unsubscribe = subscribe(handleSessionEvent);
    } catch (error) {
      logWarning(`订阅会话续跑事件失败：${safeMessage(error)}`);
    }
  }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const controller of controllers.values()) controller.stop?.();
      controllers.clear();
      try {
        unsubscribe?.();
      } catch (error) {
        logWarning(`释放会话续跑监听失败：${safeMessage(error)}`);
      }
    },
    get activeSessionCount() {
      return controllers.size;
    },
  };
}
