import * as defaultSdk from '@tencent-connect/qqbot-nodejs';
import { setTimeout as setNodeTimeout, clearTimeout as clearNodeTimeout } from 'node:timers';
import { channelCredentials } from '../shared/config.js';
import { ChannelError } from './channels/contract.js';
import { toNativeChatId, toNativeMessageId } from './channels/conversation.js';
import { cardToPlainText, normalizeQqInboundMessage, splitQqText } from './qq-content.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 20000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_MAX_TEXT_CHARS = 1500;
const DEFAULT_TOKEN_BASE_URL = 'https://bots.qq.com';
const MAX_ROUTE_ENTRIES = 5000;
const PASSIVE_REPLY_LIMIT = Object.freeze({ c2c: 4, group: 5 });

export class QqGatewayError extends ChannelError {
  constructor(message, { outcome = null, code = null, cause, outbound = null } = {}) {
    super(message, { outcome, code, cause, outbound, platform: 'qq' });
    this.name = 'QqGatewayError';
  }
}

function emptyStatus() {
  return {
    state: 'stopped',
    error: null,
    botName: null,
    botOpenId: null,
    appId: null,
    permissionError: null,
    updatedAt: new Date().toISOString(),
  };
}

function sanitizeText(error, secret = '') {
  let text = error instanceof Error ? error.message : String(error ?? '');
  if (typeof secret === 'string' && secret !== '') text = text.replaceAll(secret, '[已隐藏]');
  return text.replace(/\s+/g, ' ').trim().slice(0, 300) || '未知错误';
}

function isDefiniteRejection(error) {
  if (error instanceof QqGatewayError) return error.outbound?.status === 'rejected';
  const status = Number(error?.httpStatus);
  return Number.isFinite(status) && status >= 400 && status < 500;
}

export class QqGateway {
  #entries = new Map();
  #statuses = new Map();
  #messageStates = new Map();
  #generation = 0;
  #createBot;

  constructor({
    sdk = defaultSdk,
    logger = console,
    onMessage = () => {},
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    maxTextChars = DEFAULT_MAX_TEXT_CHARS,
    tokenBaseUrl = DEFAULT_TOKEN_BASE_URL,
    fetchImpl = globalThis.fetch,
  } = {}) {
    const BotClass = sdk?.QQBot ?? sdk?.default?.QQBot;
    if (typeof BotClass !== 'function') throw new TypeError('QQ SDK 缺少 QQBot');
    this.#createBot = (options) => new BotClass(options);
    this.logger = logger;
    this.onMessage = onMessage;
    this.connectTimeoutMs = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0
      ? Math.trunc(connectTimeoutMs)
      : DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? Math.trunc(requestTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxTextChars = Number.isInteger(maxTextChars) && maxTextChars >= 1 ? maxTextChars : DEFAULT_MAX_TEXT_CHARS;
    this.tokenBaseUrl = typeof tokenBaseUrl === 'string' && tokenBaseUrl !== ''
      ? tokenBaseUrl.replace(/\/+$/, '')
      : DEFAULT_TOKEN_BASE_URL;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
    this.outbound = Object.freeze({
      replyText: (...args) => this.#outboundReplyText(...args),
      replyCard: (...args) => this.#outboundReplyCard(...args),
      updateCard: (...args) => this.#outboundUpdateCard(...args),
      sendText: (...args) => this.#outboundSendText(...args),
      sendCard: (...args) => this.#outboundSendCard(...args),
    });
  }

  getStatus(colleagueId) {
    const status = this.#statuses.get(colleagueId);
    return status ? { ...status } : emptyStatus();
  }

  clearPermissionIssue(colleagueId) {
    if (this.#statuses.get(colleagueId)?.permissionError) {
      this.#setStatus(colleagueId, { permissionError: null });
    }
  }

  getStatuses() {
    return Object.fromEntries(Array.from(this.#statuses.entries(), ([id, status]) => [id, { ...status }]));
  }

  #setStatus(colleagueId, patch) {
    const current = this.#statuses.get(colleagueId) ?? emptyStatus();
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.#statuses.set(colleagueId, next);
    return next;
  }

  async verifyCredentials({ appId, appSecret, timeoutMs = this.requestTimeoutMs, signal } = {}) {
    if (typeof appId !== 'string' || appId.trim() === '' || typeof appSecret !== 'string' || appSecret.trim() === '') {
      throw new QqGatewayError('App ID 或 App Secret 为空，无法验证凭据', { outcome: 'failed' });
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new QqGatewayError('当前运行环境缺少 fetch，无法验证 QQ 凭据', { outcome: 'failed' });
    }
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : this.requestTimeoutMs;
    const controller = new AbortController();
    let timer = null;
    let onAbort = null;
    if (signal) {
      if (signal.aborted) controller.abort();
      else {
        onAbort = () => controller.abort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    timer = setNodeTimeout(() => controller.abort(), limit);
    let response;
    try {
      response = await this.fetchImpl(`${this.tokenBaseUrl}/app/getAppAccessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: appId.trim(), clientSecret: appSecret.trim() }),
        signal: controller.signal,
      });
    } catch (error) {
      const reason = controller.signal.aborted ? `请求超时或已取消（${limit}ms）` : sanitizeText(error, appSecret);
      throw new QqGatewayError(`QQ 身份验证失败：${reason}`, { outcome: 'failed', cause: error });
    } finally {
      if (timer !== null) clearNodeTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    let data = null;
    try {
      const text = await response.text();
      data = text === '' ? null : JSON.parse(text);
    } catch {
      data = null;
    }
    if (!response.ok || !data || typeof data.access_token !== 'string' || data.access_token === '') {
      const detail = data?.message || data?.msg || data?.code || `HTTP ${response.status}`;
      throw new QqGatewayError(`QQ 身份验证失败：${sanitizeText(detail, appSecret)}`, {
        outcome: 'failed',
        code: Number.isFinite(Number(data?.code)) ? Number(data.code) : null,
      });
    }
    return { appId: appId.trim(), name: typeof data.app_name === 'string' ? data.app_name : null };
  }

  async ensureConnected(colleague, appSecret) {
    const creds = channelCredentials(colleague);
    const existing = this.#entries.get(colleague.id);
    if (existing
      && existing.appId === creds.appId
      && existing.appSecret === appSecret
      && ['connecting', 'connected', 'reconnecting'].includes(this.getStatus(colleague.id).state)) {
      return this.getStatus(colleague.id);
    }
    return this.connect(colleague, appSecret);
  }

  async connect(colleague, appSecret) {
    const creds = channelCredentials(colleague);
    const appId = typeof colleague?.qq?.appId === 'string' ? colleague.qq.appId.trim() : creds.appId;
    if (typeof appSecret !== 'string' || appSecret.trim() === '') {
      this.#setStatus(colleague.id, { state: 'failed', error: 'App Secret 未配置', appId });
      throw new QqGatewayError('App Secret 未配置', { outcome: 'failed' });
    }
    if (appId === '') {
      this.#setStatus(colleague.id, { state: 'failed', error: 'App ID 未配置', appId: null });
      throw new QqGatewayError('App ID 未配置', { outcome: 'failed' });
    }
    await this.disconnect(colleague.id);
    const generation = ++this.#generation;
    const entry = {
      bot: null,
      appId,
      appSecret,
      generation,
      stopping: false,
      inboundStopped: false,
      routes: new Map(),
      passiveCounts: new Map(),
    };
    this.#seedGroupRoutes(entry, colleague);
    this.#entries.set(colleague.id, entry);
    this.#setStatus(colleague.id, {
      state: 'connecting',
      error: null,
      appId,
      botName: null,
      botOpenId: null,
      permissionError: null,
    });
    let readyResolve;
    const ready = new Promise((resolve) => { readyResolve = resolve; });
    let bot = null;
    try {
      bot = this.#createBot({
        appId,
        appSecret,
        accountId: colleague.id,
        logger: this.#sdkLogger(appSecret),
        transport: 'websocket',
        tokenPrefetch: 'sync',
        markdownSupport: false,
      });
      if (!bot || typeof bot.start !== 'function' || typeof bot.stop !== 'function') {
        throw new TypeError('QQ SDK 返回了无效的机器人实例');
      }
      if (typeof bot.on !== 'function') throw new TypeError('QQ SDK 机器人实例缺少 on 方法');
      entry.bot = bot;
      const current = () => this.#entries.get(colleague.id) === entry && !entry.stopping && !entry.inboundStopped;
      bot.on('ready', () => {
        if (!current()) return;
        this.#setStatus(colleague.id, { state: 'connected', error: null });
        readyResolve();
      });
      bot.on('resumed', () => {
        if (!current()) return;
        this.#setStatus(colleague.id, { state: 'connected', error: null });
        readyResolve();
      });
      bot.on('disconnected', (event) => {
        if (!current()) return;
        if (event?.willReconnect === true) {
          this.#setStatus(colleague.id, { state: 'reconnecting', error: null });
        } else {
          this.#setStatus(colleague.id, { state: 'failed', error: '与 QQ 的连接已断开' });
        }
      });
      bot.on('error', (error) => {
        if (!current()) return;
        this.logger.warn?.(`[colleague-agent] QQ 连接异常（${colleague.id}）：${sanitizeText(error, appSecret)}`);
      });
      bot.on('message', (_ctx, message) => {
        if (!current()) return;
        this.#handleInbound(colleague.id, entry, message);
      });
      const started = Promise.resolve()
        .then(() => bot.start())
        .then(() => ({ kind: 'ended' }), (error) => ({ kind: 'error', error }));
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setNodeTimeout(() => resolve({ kind: 'timeout' }), this.connectTimeoutMs);
      });
      let outcome;
      try {
        outcome = await Promise.race([ready.then(() => ({ kind: 'ready' })), started, timeout]);
      } finally {
        if (timer !== null) clearNodeTimeout(timer);
      }
      if (outcome.kind === 'error') throw outcome.error;
      if (outcome.kind === 'timeout') throw new QqGatewayError(`QQ 长连接在 ${this.connectTimeoutMs}ms 内未就绪`);
      if (outcome.kind === 'ended') throw new QqGatewayError('QQ 长连接在就绪前已结束');
      if (!current()) throw new QqGatewayError('连接在就绪前被停止');
      this.logger.info?.(`[colleague-agent] QQ 长连接已就绪：${colleague.id}（AppID ${appId}）`);
      return this.getStatus(colleague.id);
    } catch (error) {
      if (this.#entries.get(colleague.id) === entry) {
        entry.stopping = true;
        this.#entries.delete(colleague.id);
      }
      try {
        bot?.stop?.();
      } catch {
        // 保留原始连接失败。
      }
      const safe = sanitizeText(error, appSecret);
      this.#setStatus(colleague.id, { state: 'failed', error: safe, appId });
      throw error instanceof QqGatewayError ? error : new QqGatewayError(safe, { cause: error });
    }
  }

  #seedGroupRoutes(entry, colleague) {
    const groups = Array.isArray(colleague?.groups?.allow) ? colleague.groups.allow : [];
    for (const chatId of groups) {
      const native = toNativeChatId('qq', chatId);
      if (typeof native !== 'string' || native === '') continue;
      entry.routes.set(native, { scope: 'group', targetId: native });
    }
  }

  #handleInbound(colleagueId, entry, raw) {
    let message;
    try {
      message = normalizeQqInboundMessage(raw, { appId: entry.appId });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 解析 QQ 消息失败（${colleagueId}）：${sanitizeText(error, entry.appSecret)}`);
      return;
    }
    if (!message) return;
    const replyTarget = raw?.replyTarget && typeof raw.replyTarget === 'object' ? raw.replyTarget : null;
    const scope = message.chatType === 'group' ? 'group' : 'c2c';
    const targetId = toNativeChatId('qq', message.chatId);
    const route = replyTarget?.scope === scope && typeof replyTarget.targetId === 'string' && replyTarget.targetId !== ''
      ? { scope, targetId: replyTarget.targetId }
      : { scope, targetId };
    const nativeMessageId = toNativeMessageId('qq', message.messageId);
    if (nativeMessageId !== '') entry.routes.set(nativeMessageId, route);
    if (targetId !== '') entry.routes.set(targetId, route);
    this.#pruneRoutes(entry);
    Promise.resolve()
      .then(() => this.onMessage(colleagueId, message))
      .catch((error) => {
        this.logger.warn?.(`[colleague-agent] 处理 QQ 消息失败（${colleagueId}）：${sanitizeText(error, entry.appSecret)}`);
      });
  }

  #pruneRoutes(entry) {
    while (entry.routes.size > MAX_ROUTE_ENTRIES) {
      const oldest = entry.routes.keys().next().value;
      entry.routes.delete(oldest);
    }
  }

  #sdkLogger(secret) {
    const emit = (level, args) => {
      const fn = this.logger?.[level] ?? this.logger?.info;
      if (typeof fn !== 'function') return;
      const text = args.map((arg) => (typeof arg === 'string' ? arg : (arg instanceof Error ? arg.message : ''))).filter(Boolean).join(' ');
      if (text === '') return;
      try {
        fn.call(this.logger, `[colleague-agent] QQ SDK：${sanitizeText(text, secret)}`);
      } catch {
        // 日志失败不影响连接。
      }
    };
    return {
      info: (...args) => emit('info', args),
      warn: (...args) => emit('warn', args),
      error: (...args) => emit('error', args),
      debug: () => {},
    };
  }

  async disconnect(colleagueId) {
    const entry = this.#entries.get(colleagueId);
    if (entry) {
      entry.stopping = true;
      this.#entries.delete(colleagueId);
      try {
        await Promise.resolve(entry.bot?.stop?.());
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 停止 QQ 连接失败（${colleagueId}）：${sanitizeText(error, entry.appSecret)}`);
      }
    }
    if (this.#statuses.has(colleagueId)) {
      this.#setStatus(colleagueId, { state: 'stopped', error: null });
    }
  }

  stopReceiving(colleagueId) {
    const entry = this.#entries.get(colleagueId);
    if (!entry || entry.stopping || entry.inboundStopped) return;
    entry.stopping = true;
    entry.inboundStopped = true;
    this.#entries.delete(colleagueId);
    try {
      Promise.resolve(entry.bot?.stop?.()).catch(() => {});
    } catch {
      // 停止入站失败不影响状态收口。
    }
    this.#setStatus(colleagueId, { state: 'stopped', error: null });
  }

  async stopReceivingAll() {
    for (const id of [...this.#entries.keys()]) this.stopReceiving(id);
  }

  async stopAll() {
    const stateColleagues = [...this.#messageStates.values()].map((state) => state.colleagueId);
    const ids = [...new Set([...this.#entries.keys(), ...this.#statuses.keys(), ...stateColleagues])];
    await Promise.allSettled(ids.map((id) => this.disconnect(id)));
  }

  #requireEntry(colleagueId) {
    const entry = this.#entries.get(colleagueId);
    if (!entry || !entry.bot || entry.stopping || entry.inboundStopped) {
      throw new QqGatewayError('机器人尚未连接', { outcome: 'failed' });
    }
    return entry;
  }

  async replyText(colleagueId, replyToMessageId, text, options = {}) {
    return this.#unwrapOutbound(await this.#outboundReplyText(colleagueId, replyToMessageId, text, options ?? {}));
  }

  async replyCard(colleagueId, replyToMessageId, card, options = {}) {
    return this.#unwrapOutbound(await this.#outboundReplyCard(colleagueId, replyToMessageId, card, options ?? {}));
  }

  async updateCard(colleagueId, messageId, card, options = {}) {
    return this.#unwrapOutbound(await this.#outboundUpdateCard(colleagueId, messageId, card, options ?? {}));
  }

  async sendText(colleagueId, chatId, text, options = {}) {
    return this.#unwrapOutbound(await this.#outboundSendText(colleagueId, chatId, text, options ?? {}));
  }

  async sendCard(colleagueId, chatId, card, options = {}) {
    return this.#unwrapOutbound(await this.#outboundSendCard(colleagueId, chatId, card, options ?? {}));
  }

  #unwrapOutbound(result) {
    if (result.status === 'sent') return result.value;
    throw result.error;
  }

  #outboundError(operation, status, message, { reasonKind = null, code = null, cause = undefined } = {}) {
    return new QqGatewayError(message, {
      outcome: status === 'unknown' ? 'unknown' : 'failed',
      code,
      cause,
      outbound: { status, reasonKind, operation, code, message },
    });
  }

  #preSendRejected(operation, message) {
    return this.#outboundError(operation, 'rejected', message, { reasonKind: 'pre-send-local' });
  }

  #platformRejected(operation, message, code = null) {
    return this.#outboundError(operation, 'rejected', message, { reasonKind: 'platform', code });
  }

  #outboundUnknown(operation, message, { cause = undefined, code = null } = {}) {
    return this.#outboundError(operation, 'unknown', message, { cause, code });
  }

  #outboundResult(operation, status, { value = null, error = null, reasonKind = null, code = null, message = null } = {}) {
    const outbound = { status, reasonKind, operation, code, message };
    return { status, reasonKind, operation, value, error, outbound };
  }

  #outboundFailure(error) {
    const outbound = error.outbound ?? {
      status: 'unknown',
      reasonKind: null,
      operation: null,
      code: error.code ?? null,
      message: error.message,
    };
    return {
      status: outbound.status,
      reasonKind: outbound.reasonKind ?? null,
      operation: outbound.operation ?? null,
      value: null,
      error,
      outbound,
    };
  }

  async #outbound(operation, label, colleagueId, options, { prepare, deliver }) {
    const { timeoutMs = null, signal = null } = options ?? {};
    let entry;
    let prepared;
    try {
      entry = this.#entries.get(colleagueId);
      if (!entry || !entry.bot || entry.stopping || entry.inboundStopped) throw new Error('机器人尚未连接');
      if (signal?.aborted) throw new Error('请求已取消');
      prepared = prepare(entry);
    } catch (error) {
      const message = error instanceof QqGatewayError ? error.message : sanitizeText(error);
      return this.#outboundFailure(this.#preSendRejected(operation, message));
    }
    try {
      const value = await deliver(entry, prepared, { timeoutMs, signal });
      return this.#outboundResult(operation, 'sent', { value, code: 0 });
    } catch (error) {
      if (error instanceof QqGatewayError && error.outbound) return this.#outboundFailure(error);
      return this.#outboundFailure(this.#classifyPlatformError(operation, label, error, entry.appSecret));
    }
  }

  #classifyPlatformError(operation, label, error, appSecret) {
    const httpStatus = Number(error?.httpStatus);
    const bizCode = Number.isFinite(Number(error?.bizCode)) ? Number(error.bizCode) : null;
    const detail = error?.bizMessage || error?.message || error;
    if (Number.isFinite(httpStatus) && httpStatus >= 400 && httpStatus < 500) {
      return this.#platformRejected(
        operation,
        `${label}（${bizCode ?? httpStatus}）：${sanitizeText(detail, appSecret)}`,
        bizCode ?? httpStatus,
      );
    }
    return this.#outboundUnknown(operation, `${label}：${sanitizeText(detail, appSecret)}`, {
      cause: error instanceof Error ? error : undefined,
      code: bizCode,
    });
  }

  async #callPlatform(operation, label, invoke, { timeoutMs = null, signal = null } = {}) {
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : this.requestTimeoutMs;
    let timer = null;
    let onAbort = null;
    const guarded = Promise.resolve()
      .then(() => invoke())
      .then((value) => ({ kind: 'value', value }), (error) => ({ kind: 'error', error }));
    const racers = [guarded];
    if (Number.isFinite(limit) && limit > 0) {
      racers.push(new Promise((resolve) => {
        timer = setNodeTimeout(() => resolve({ kind: 'timeout' }), limit);
      }));
    }
    if (signal) {
      racers.push(new Promise((resolve) => {
        if (signal.aborted) {
          resolve({ kind: 'aborted' });
          return;
        }
        onAbort = () => resolve({ kind: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    const outcome = await Promise.race(racers);
    if (timer !== null) clearNodeTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (outcome.kind === 'timeout') throw this.#outboundUnknown(operation, `${label}超时（${limit}ms），结果未知`);
    if (outcome.kind === 'aborted') throw this.#outboundUnknown(operation, `${label}已取消，结果未知`);
    if (outcome.kind === 'error') throw outcome.error;
    return outcome.value;
  }

  #declaredScope(target) {
    return target.scope === 'group' && typeof target.targetId === 'string' && target.targetId !== '' ? 'group' : 'c2c';
  }

  async #deliver(entry, prepared, { timeoutMs = null, signal = null } = {}) {
    const { route, text, msgId = null, operation, label } = prepared;
    const scope = this.#declaredScope(route);
    const chunks = splitQqText(text, this.maxTextChars);
    if (chunks.length === 0) throw this.#preSendRejected(operation, '消息内容为空');
    const limit = PASSIVE_REPLY_LIMIT[scope] ?? 0;
    let used = msgId ? (entry.passiveCounts.get(msgId) ?? 0) : 0;
    let first = null;
    for (const chunk of chunks) {
      if (signal?.aborted) throw this.#outboundUnknown(operation, `${label}已取消，结果未知`);
      let passive = Boolean(msgId) && used < limit;
      let seq = passive ? used + 1 : null;
      let response;
      try {
        response = await this.#sendChunk(entry, { scope, targetId: route.targetId }, chunk, {
          msgId: passive ? msgId : null,
          seq,
          operation,
          label,
          timeoutMs,
          signal,
        });
      } catch (error) {
        if (passive && isDefiniteRejection(error)) {
          entry.passiveCounts.set(msgId, limit);
          used = limit;
          passive = false;
          seq = null;
          response = await this.#sendChunk(entry, { scope, targetId: route.targetId }, chunk, {
            msgId: null,
            seq: null,
            operation,
            label,
            timeoutMs,
            signal,
          });
        } else {
          throw error;
        }
      }
      if (passive) {
        used += 1;
        entry.passiveCounts.set(msgId, used);
      } else if (msgId) {
        entry.passiveCounts.set(msgId, Math.max(entry.passiveCounts.get(msgId) ?? 0, used));
      }
      const providerId = this.#extractMessageId(response, operation, label);
      entry.routes.set(providerId, { scope, targetId: route.targetId });
      this.#pruneRoutes(entry);
      if (first === null) first = providerId;
    }
    return { providerMessageId: first };
  }

  #extractMessageId(response, operation, label) {
    const rawId = response && typeof response === 'object' ? response.id : null;
    const id = typeof rawId === 'string' ? rawId.trim() : (typeof rawId === 'number' ? String(rawId) : '');
    if (id === '') throw this.#outboundUnknown(operation, `${label}：QQ 返回空响应或缺少消息 ID，结果未知`);
    return id;
  }

  async #sendChunk(entry, route, chunk, { msgId = null, seq = null, operation, label, timeoutMs, signal }) {
    const target = { scope: route.scope, targetId: route.targetId };
    if (msgId) target.msgId = msgId;
    const invoke = () => {
      const bot = entry.bot;
      if (typeof bot?.send === 'function') {
        const payload = { target, msgType: 0, content: chunk };
        if (msgId && Number.isInteger(seq)) payload.extra = { msg_seq: seq };
        return bot.send(payload);
      }
      return bot.sendText(target, chunk);
    };
    try {
      return await this.#callPlatform(operation, label, invoke, { timeoutMs, signal });
    } catch (error) {
      if (error instanceof QqGatewayError) throw error;
      // 平台明确拒绝（4xx）时由调用方决定是否改走主动发送；其余错误原样上抛等待分类。
      throw error;
    }
  }

  async #outboundReplyText(colleagueId, replyToMessageId, text, options = {}) {
    const { replyInThread = false, timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('replyText', '发送消息失败', colleagueId, { timeoutMs, signal }, {
      prepare: (entry) => {
        if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') throw new Error('回复目标 message_id 为空');
        if (typeof text !== 'string' || text.trim() === '') throw new Error('回复内容为空');
        const msgId = toNativeMessageId('qq', replyToMessageId);
        const route = entry.routes.get(msgId);
        if (!route) throw new Error('尚未找到该 QQ 消息的回复目标，请等待对方再次发消息');
        return { route, text, msgId, operation: 'replyText', label: '发送消息失败' };
      },
      deliver: (entry, prepared, scope) => this.#deliver(entry, prepared, scope),
    });
  }

  async #outboundReplyCard(colleagueId, replyToMessageId, card, options = {}) {
    const { replyInThread = false, timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('replyCard', '发送卡片消息失败', colleagueId, { timeoutMs, signal }, {
      prepare: (entry) => {
        if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') throw new Error('回复目标 message_id 为空');
        const text = cardToPlainText(card);
        if (text === '') throw new Error('卡片内容为空');
        const msgId = toNativeMessageId('qq', replyToMessageId);
        const route = entry.routes.get(msgId);
        if (!route) throw new Error('尚未找到该 QQ 消息的回复目标，请等待对方再次发消息');
        return { route, text, msgId, operation: 'replyCard', label: '发送卡片消息失败' };
      },
      deliver: (entry, prepared, scope) => this.#deliver(entry, prepared, scope),
    });
  }

  async #outboundUpdateCard(colleagueId, messageId, card, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('updateCard', '更新卡片失败', colleagueId, { timeoutMs, signal }, {
      prepare: (entry) => {
        if (typeof messageId !== 'string' || messageId.trim() === '') throw new Error('待更新的卡片消息 ID 为空');
        const text = cardToPlainText(card);
        const native = toNativeMessageId('qq', messageId);
        const route = entry.routes.get(native) ?? null;
        return { native, text, route };
      },
      deliver: async (entry, prepared, scope) => {
        // QQ 不支持原地编辑消息：有文本且能找到会话时补发一条主动文本，否则视为无需更新。
        if (prepared.text === '' || !prepared.route) return { messageId: prepared.native };
        await this.#deliver(entry, {
          route: prepared.route,
          text: prepared.text,
          msgId: null,
          operation: 'updateCard',
          label: '更新卡片失败',
        }, scope);
        return { messageId: prepared.native };
      },
    });
  }

  #prepareChatRoute(entry, chatId, operation) {
    if (typeof chatId !== 'string' || chatId.trim() === '') throw new Error('目标会话 chat_id 为空');
    const native = toNativeChatId('qq', chatId);
    const route = entry.routes.get(native);
    if (!route) throw new Error('尚未找到该 QQ 会话，请等待对方先发消息或把群加入允许列表');
    return { route, native };
  }

  async #outboundSendText(colleagueId, chatId, text, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('sendText', '发送消息失败', colleagueId, { timeoutMs, signal }, {
      prepare: (entry) => {
        if (typeof text !== 'string' || text.trim() === '') throw new Error('消息内容为空');
        const { route } = this.#prepareChatRoute(entry, chatId, 'sendText');
        return { route, text, msgId: null, operation: 'sendText', label: '发送消息失败' };
      },
      deliver: (entry, prepared, scope) => this.#deliver(entry, prepared, scope),
    });
  }

  async #outboundSendCard(colleagueId, chatId, card, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('sendCard', '发送卡片消息失败', colleagueId, { timeoutMs, signal }, {
      prepare: (entry) => {
        const text = cardToPlainText(card);
        if (text === '') throw new Error('卡片内容为空');
        const { route } = this.#prepareChatRoute(entry, chatId, 'sendCard');
        return { route, text, msgId: null, operation: 'sendCard', label: '发送卡片消息失败' };
      },
      deliver: (entry, prepared, scope) => this.#deliver(entry, prepared, scope),
    });
  }

  // ---- QQ 暂不支持的富能力：保留安全实现，避免注册表并集暴露后在 QQ 同事上抛“方法不存在”。 ----

  #unsupported(name) {
    return new QqGatewayError(`QQ 渠道暂不支持 ${name}`, { outcome: 'failed', code: 'UNSUPPORTED' });
  }

  async createCardEntity() { throw this.#unsupported('卡片实体'); }
  async replyCardEntity() { throw this.#unsupported('卡片实体回复'); }
  async updateCardEntity() { throw this.#unsupported('卡片实体更新'); }
  async updateCardElementContent() { throw this.#unsupported('卡片元素更新'); }
  async updateCardSettings() { throw this.#unsupported('卡片设置更新'); }
  async addReaction() { return null; }
  async removeReaction() { return null; }
  async downloadMessageResource() { throw this.#unsupported('下载消息附件'); }
  async uploadImage() { throw this.#unsupported('上传图片'); }
  async uploadFile() { throw this.#unsupported('上传文件'); }
  async replyMedia() { throw this.#unsupported('发送媒体'); }
  async listChatMessages() { return []; }
  async listChatMessagesWindow() { return { items: [], hasMore: false, pageToken: '' }; }
  async isInChat() { return false; }
  async getChatInfo() { return { name: '', chatMode: '', groupMessageType: '' }; }
  async getUserDisplayName() { return ''; }

  async getMessage(colleagueId, messageId) {
    const cid = typeof colleagueId === 'string' ? colleagueId : String(colleagueId ?? '');
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    return {
      status: 'unavailable',
      found: false,
      deleted: false,
      item: null,
      subtype: null,
      reason: 'unsupported-platform',
      code: null,
      key: `${cid}:${id}`,
      colleagueId: cid,
      messageId: id,
      seq: 0,
    };
  }

  #messageKey(colleagueId, messageId) {
    return `${colleagueId}:${messageId}`;
  }

  getMessageSeq(colleagueId, messageId) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    if (typeof colleagueId !== 'string' || colleagueId === '' || id === '') return { seq: 0, appliedSeq: 0 };
    const state = this.#messageStates.get(this.#messageKey(colleagueId, id));
    return state ? { seq: state.seq, appliedSeq: state.appliedSeq } : { seq: 0, appliedSeq: 0 };
  }

  applyMessageSeq(colleagueId, messageId, seq) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    if (typeof colleagueId !== 'string' || colleagueId === '' || id === '' || !Number.isInteger(seq) || seq < 1) {
      return { accepted: false, appliedSeq: 0 };
    }
    const key = this.#messageKey(colleagueId, id);
    let state = this.#messageStates.get(key);
    if (!state) {
      state = { seq: 0, appliedSeq: 0, colleagueId };
      this.#messageStates.set(key, state);
    }
    if (seq < state.appliedSeq) return { accepted: false, appliedSeq: state.appliedSeq };
    state.appliedSeq = Math.max(state.appliedSeq, seq);
    return { accepted: true, appliedSeq: state.appliedSeq };
  }

  releaseMessageState(colleagueId, messageId) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    if (typeof colleagueId !== 'string' || colleagueId === '' || id === '') return false;
    return this.#messageStates.delete(this.#messageKey(colleagueId, id));
  }

  getMessageStats() {
    return {
      maxInflight: 0,
      active: 0,
      queued: 0,
      flights: 0,
      subscribers: 0,
      states: this.#messageStates.size,
    };
  }

  abortMessageFetch() {
    return 0;
  }

  async createCleanupClient(colleague, appSecret) {
    const appId = typeof colleague?.qq?.appId === 'string'
      ? colleague.qq.appId
      : (typeof colleague?.feishu?.appId === 'string' ? colleague.feishu.appId : '');
    if (appId === '') throw new QqGatewayError('清理客户端缺少 App ID', { outcome: 'failed' });
    if (typeof appSecret !== 'string' || appSecret.trim() === '') {
      throw new QqGatewayError('App Secret 未配置', { outcome: 'failed' });
    }
    return {
      async updateCard(messageId) {
        return { messageId };
      },
      async closeStreaming(cardId) {
        return { cardId };
      },
      async removeReaction() {
        return { removed: false };
      },
    };
  }
}
