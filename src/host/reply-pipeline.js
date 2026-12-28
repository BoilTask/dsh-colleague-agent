import { FeishuGatewayError } from './feishu-gateway.js';
import { formatMessageForPrompt } from './gate.js';

const DEFAULT_GUARD = Object.freeze({
  debounceMs: 5000,
  minIntervalMs: 30000,
  maxAutoPerHour: 6,
});
const HOUR_MS = 60 * 60 * 1000;
const MAX_REPLY_CHARS = 3800;
const DIRECT_DEBOUNCE_MS = 1500;

function safeMessage(error) {
  let message = error instanceof Error ? error.message : String(error ?? '未知错误');
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  message = message.replace(/\s+/g, ' ').trim();
  return message.length > 250 ? `${message.slice(0, 250)}…` : (message || '未知错误');
}

export function splitReplyText(text, maxChars = MAX_REPLY_CHARS) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (value === '') return [];
  const chunks = [];
  let rest = value;
  while (rest.length > maxChars) {
    const cut = rest.lastIndexOf('\n', maxChars);
    const index = cut >= Math.floor(maxChars / 2) && cut > 0 ? cut : maxChars;
    const chunk = rest.slice(0, index).trimEnd();
    if (chunk !== '') chunks.push(chunk);
    rest = rest.slice(index).trimStart();
  }
  if (rest !== '') chunks.push(rest);
  return chunks;
}

export function buildActionUserPrompt({ chatId, batch, contextMessages = [], now = Date.now(), chatType = 'group' }) {
  const direct = chatType === 'p2p';
  const context = contextMessages.length > 0
    ? contextMessages.map(formatMessageForPrompt).join('\n')
    : '（没有更早的本地记录）';
  const pending = batch.map(formatMessageForPrompt).join('\n');
  return [
    `飞书${direct ? '私聊' : '群'}：${chatId}；当前时间：${new Date(now).toISOString()}`,
    '',
    direct ? '最近的私聊上下文（按时间从旧到新）：' : '最近的群聊上下文（按时间从旧到新）：',
    context,
    '',
    '当前需要回复的新消息（按时间从旧到新）：',
    pending,
    '',
    direct
      ? '请直接输出一条要回复给对方的正文。保持简洁、自然、有依据；不要输出“回复：”这类前缀，不要输出 JSON，也不要声称调用了工具。'
      : '请直接输出一条要发到这个群里的回复正文。保持简洁、自然、有依据；不要输出“回复：”这类前缀，不要输出 JSON，也不要声称调用了工具。',
  ].join('\n');
}

export class ReplyPipeline {
  #pending = new Map();
  #queues = new Map();
  #running = new Set();
  #controllers = new Map();
  #tasks = new Set();
  #sentTimes = new Map();
  #disposed = false;

  constructor({
    getColleague,
    gateway,
    storeFor,
    gate,
    actions,
    logger = console,
    now = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  }) {
    if (typeof getColleague !== 'function' || typeof storeFor !== 'function') {
      throw new TypeError('ReplyPipeline 需要配置读取回调');
    }
    if (!gateway || typeof gateway.replyText !== 'function') throw new TypeError('ReplyPipeline 需要 gateway');
    if (!gate || typeof gate.judge !== 'function') throw new TypeError('ReplyPipeline 需要 Gate');
    if (!actions || typeof actions.runAction !== 'function') throw new TypeError('ReplyPipeline 需要 Agent 运行时');
    this.getColleague = getColleague;
    this.gateway = gateway;
    this.storeFor = storeFor;
    this.gate = gate;
    this.actions = actions;
    this.logger = logger;
    this.now = now;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
  }

  #chatKey(colleagueId, chatId) {
    return `${colleagueId}:${chatId}`;
  }

  #activeColleague(colleagueId, chatId, chatType = 'group') {
    const colleague = this.getColleague(colleagueId);
    if (!colleague || !colleague.enabled) return null;
    if (chatType !== 'p2p' && !colleague.groups?.allow?.includes(chatId)) return null;
    return colleague;
  }

  accept(colleague, message, store) {
    if (this.#disposed) return;
    if (!colleague || !colleague.enabled) return;
    if (message.senderType !== 'user') return;
    const isDirect = message.chatType === 'p2p';
    if (!isDirect && message.chatType !== 'group') return;
    if (!isDirect && !colleague.groups?.allow?.includes(message.chatId)) return;
    const key = this.#chatKey(colleague.id, message.chatId);
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = {
        colleagueId: colleague.id,
        chatId: message.chatId,
        chatType: message.chatType,
        messages: [],
        timer: null,
      };
      this.#pending.set(key, pending);
    }
    pending.messages.push(message);
    if (pending.timer !== null) this.clearTimeoutFn(pending.timer);
    const configuredDelay = Math.max(0, Number(colleague.replyGuard?.debounceMs ?? DEFAULT_GUARD.debounceMs));
    const delay = isDirect ? Math.min(configuredDelay, DIRECT_DEBOUNCE_MS) : configuredDelay;
    pending.timer = this.setTimeoutFn(() => {
      if (this.#pending.get(key) !== pending) return;
      this.#pending.delete(key);
      if (this.#disposed) return;
      this.#enqueue(key, pending.colleagueId, pending.chatId, pending.chatType, pending.messages);
    }, delay);
    pending.timer?.unref?.();
  }

  #enqueue(key, colleagueId, chatId, chatType, messages) {
    if (this.#disposed || messages.length === 0) return;
    let queue = this.#queues.get(key);
    if (!queue) {
      queue = [];
      this.#queues.set(key, queue);
    }
    queue.push({ key, colleagueId, chatId, chatType, messages });
    if (this.#running.has(key)) return;
    this.#running.add(key);
    const task = this.#drain(key)
      .catch((error) => {
        if (error?.name !== 'AbortError') {
          this.logger.warn?.(`[colleague-agent] 回复队列异常（${colleagueId} / ${chatId}）：${safeMessage(error)}`);
        }
      })
      .finally(() => {
        this.#tasks.delete(task);
      });
    this.#tasks.add(task);
  }

  async #drain(key) {
    try {
      for (;;) {
        if (this.#disposed) break;
        const queue = this.#queues.get(key);
        if (!queue || queue.length === 0) break;
        const item = queue.shift();
        try {
          await this.#processBatch(item);
        } catch (error) {
          if (error?.name !== 'AbortError' && !this.#disposed) {
            this.logger.warn?.(`[colleague-agent] 回复处理失败（${item.colleagueId} / ${item.chatId}）：${safeMessage(error)}`);
          }
        }
      }
    } finally {
      this.#running.delete(key);
      const queue = this.#queues.get(key);
      if (!queue || queue.length === 0) this.#queues.delete(key);
    }
  }

  #limitReason(key, colleague, now) {
    const guard = colleague.replyGuard ?? DEFAULT_GUARD;
    const maxPerHour = Number.isInteger(guard.maxAutoPerHour) ? guard.maxAutoPerHour : DEFAULT_GUARD.maxAutoPerHour;
    const minInterval = Number.isFinite(guard.minIntervalMs) ? guard.minIntervalMs : DEFAULT_GUARD.minIntervalMs;
    const times = (this.#sentTimes.get(key) ?? []).filter((time) => now - time < HOUR_MS);
    if (times.length === 0) this.#sentTimes.delete(key);
    else this.#sentTimes.set(key, times);
    if (times.length >= maxPerHour) return 'hourly_limit';
    const last = times.at(-1);
    if (last !== undefined && now - last < minInterval) return 'min_interval';
    return null;
  }

  #recordSent(key, now) {
    const times = (this.#sentTimes.get(key) ?? []).filter((time) => now - time < HOUR_MS);
    times.push(now);
    this.#sentTimes.set(key, times);
  }

  async #processBatch({ key, colleagueId, chatId, chatType = 'group', messages }) {
    const isDirect = chatType === 'p2p';
    let colleague = this.#activeColleague(colleagueId, chatId, chatType);
    if (!colleague) {
      this.logger.info?.(`[colleague-agent] 批次已取消（同事停用或该聊天不再允许）：${colleagueId} / ${chatId}`);
      return;
    }
    const limitedBefore = this.#limitReason(key, colleague, this.now());
    if (limitedBefore) {
      this.logger.info?.(`[colleague-agent] 回复被护栏抑制（${limitedBefore}）：${colleagueId} / ${chatId} / ${messages.map((message) => message.messageId).join(',')}`);
      return;
    }
    const store = this.storeFor(colleagueId);
    if (!store) return;
    const controller = new AbortController();
    this.#controllers.set(key, controller);
    try {
      const recent = typeof store.listRecentChatMessages === 'function'
        ? store.listRecentChatMessages(chatId, 20)
        : [];
      const batchIds = new Set(messages.map((message) => message.messageId));
      const contextMessages = recent.filter((message) => !batchIds.has(message.messageId));
      if (isDirect) {
        // 私聊消息直接发给这位同事，不再经过群聊的 Gate 意图判断。
        this.logger.info?.(`[colleague-agent] 私聊直接进入回复（${colleagueId} / ${chatId} / ${messages.map((message) => message.messageId).join(',')}）`);
      } else {
        const decision = await this.gate.judge({
          colleague,
          chatId,
          batch: messages,
          contextMessages,
          signal: controller.signal,
          now: this.now(),
        });
        this.logger.info?.(`[colleague-agent] Gate 判断（${colleagueId} / ${chatId} / ${messages.map((message) => message.messageId).join(',')}）：${decision.reply ? '回复' : '沉默'}（置信度 ${decision.confidence}）：${decision.reason}`);
        if (!decision.reply) return;
      }
      if (controller.signal.aborted) throw Object.assign(new Error('会话已取消'), { name: 'AbortError' });
      colleague = this.#activeColleague(colleagueId, chatId, chatType);
      if (!colleague) {
        this.logger.info?.(`[colleague-agent] 回复生成前取消（同事停用或该聊天不再允许）：${colleagueId} / ${chatId}`);
        return;
      }

      const actionPrompt = buildActionUserPrompt({ chatId, batch: messages, contextMessages, now: this.now(), chatType });
      const action = await this.actions.runAction({
        colleague,
        chatId,
        store,
        prompt: actionPrompt,
        signal: controller.signal,
        chatType,
      });
      if (controller.signal.aborted) throw Object.assign(new Error('会话已取消'), { name: 'AbortError' });
      const text = typeof action?.text === 'string' ? action.text.trim() : '';
      if (text === '') {
        this.logger.warn?.(`[colleague-agent] 同事没有生成可发送的文字回复：${colleagueId} / ${chatId}`);
        return;
      }
      colleague = this.#activeColleague(colleagueId, chatId, chatType);
      if (!colleague) {
        this.logger.info?.(`[colleague-agent] 回复发送前取消（同事停用或该聊天不再允许）：${colleagueId} / ${chatId}`);
        return;
      }
      const limitedBeforeSend = this.#limitReason(key, colleague, this.now());
      if (limitedBeforeSend) {
        this.logger.info?.(`[colleague-agent] 回复发送前被护栏抑制（${limitedBeforeSend}）：${colleagueId} / ${chatId}`);
        return;
      }
      const last = messages[messages.length - 1];
      const sent = await this.#sendReply(colleague, last, text, store);
      if (sent) this.#recordSent(key, this.now());
    } finally {
      if (this.#controllers.get(key) === controller) this.#controllers.delete(key);
    }
  }

  async #sendReply(colleague, message, text, store) {
    const chunks = splitReplyText(text);
    let sentAny = false;
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      let intent;
      try {
        intent = store.createOutboxIntent({
          dedupeKey: `reply:${colleague.id}:${message.messageId}:${index}`,
          chatId: message.chatId,
          replyToMessageId: message.messageId,
          text: chunk,
        });
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 记录回复发送意图失败：${safeMessage(error)}`);
        return sentAny;
      }
      if (!intent.created) continue;
      try {
        store.updateOutboxStatus(intent.entry.id, 'sending');
        const result = await this.gateway.replyText(colleague.id, message.messageId, chunk, {
          replyInThread: Boolean(message.threadId),
        });
        store.updateOutboxStatus(intent.entry.id, 'sent', { providerMessageId: result.providerMessageId });
        sentAny = true;
      } catch (error) {
        const outcome = error instanceof FeishuGatewayError ? error.outcome : 'unknown';
        const status = outcome === 'failed' ? 'failed' : 'unknown';
        try {
          store.updateOutboxStatus(intent.entry.id, status, { error: safeMessage(error) });
        } catch (statusError) {
          this.logger.warn?.(`[colleague-agent] 更新回复发送状态失败：${safeMessage(statusError)}`);
        }
        this.logger.warn?.(`[colleague-agent] 回复发送失败（${status}）：${colleague.id} / ${message.messageId} / ${safeMessage(error)}`);
        break;
      }
    }
    if (sentAny) {
      this.logger.info?.(`[colleague-agent] 已回复群消息：${colleague.id} / ${message.messageId}（${chunks.length > 1 ? `${chunks.length} 段` : '单段'}）`);
    }
    return sentAny;
  }

  stopColleague(colleagueId) {
    const prefix = `${colleagueId}:`;
    for (const [key, pending] of [...this.#pending.entries()]) {
      if (!key.startsWith(prefix)) continue;
      if (pending.timer !== null) this.clearTimeoutFn(pending.timer);
      this.#pending.delete(key);
    }
    for (const key of [...this.#queues.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.#queues.delete(key);
      const controller = this.#controllers.get(key);
      if (controller) controller.abort();
      this.#sentTimes.delete(key);
    }
    for (const key of [...this.#sentTimes.keys()]) {
      if (key.startsWith(prefix)) this.#sentTimes.delete(key);
    }
  }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const pending of this.#pending.values()) {
      if (pending.timer !== null) this.clearTimeoutFn(pending.timer);
    }
    this.#pending.clear();
    this.#queues.clear();
    for (const controller of this.#controllers.values()) controller.abort();
    this.#controllers.clear();
    await Promise.allSettled([...this.#tasks]);
  }
}
