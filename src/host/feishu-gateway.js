import * as defaultSdk from '@larksuiteoapi/node-sdk';
import { createReadStream } from 'node:fs';
import { parseFeishuContent } from './feishu-content.js';
import { extractPermissionScopes, PERMISSION_DENIED_CODE } from './permissions.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 20000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const MAX_TEXT_LENGTH = 4000;
const DEFAULT_GET_MESSAGE_TIMEOUT_MS = 3000;
const DEFAULT_GET_MESSAGE_MAX_INFLIGHT = 3;
const USER_NAME_CACHE_TTL_MS = 10 * 60 * 1000;
const USER_NAME_FAILURE_TTL_MS = 60 * 1000;

const DELETED_MESSAGE_CODES = new Set([230011, 230110]);
const FORBIDDEN_MESSAGE_CODES = new Set([99991672, 230002, 230006, 230013, 230027, 230050, 230073, 10050]);
const CARD_STRUCTURE_KEYS = ['schema', 'body', 'elements', 'header', 'config', 'title', 'i18n_elements', 'i18n_header', 'card_link'];
const CARD_TEXT_KEYS = new Set(['text', 'content', 'title', 'subtitle', 'description', 'placeholder', 'label', 'alt', 'fallback']);
const PLACEHOLDER_TEXT_PATTERN = /^\[(?:卡片消息|富文本消息|[^\]]*消息，内容未展开)\]$/;

export class FeishuGatewayError extends Error {
  constructor(message, { outcome = null, code = null, cause, outbound = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'FeishuGatewayError';
    this.outcome = outcome ?? (outbound?.status === 'unknown' ? 'unknown' : 'failed');
    this.code = code;
    this.outbound = outbound ? { ...outbound } : null;
    this.status = this.outbound?.status ?? null;
    this.reasonKind = this.outbound?.reasonKind ?? null;
  }
}

function sanitizeText(error, secret = '') {
  let text = error instanceof Error ? error.message : String(error ?? '');
  if (secret) text = text.replaceAll(secret, '[已隐藏]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  text = text.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  text = text.trim().replace(/\s+/g, ' ');
  if (text === '') return '未知错误';
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function serializeCard(card) {
  if (card === null || typeof card !== 'object' || Array.isArray(card)) {
    throw new FeishuGatewayError('卡片内容应为对象', { outcome: 'failed' });
  }
  let content;
  try {
    content = JSON.stringify(card);
  } catch {
    throw new FeishuGatewayError('卡片内容无法序列化', { outcome: 'failed' });
  }
  if (Buffer.byteLength(content, 'utf8') > 30000) {
    throw new FeishuGatewayError('卡片内容超过 30KB 限制', { outcome: 'failed' });
  }
  return content;
}

function feishuOrigin(brand) {
  return brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

function checkTokenBody(body, operation) {
  if (!body || typeof body !== 'object' || body.code !== 0) {
    const code = body?.code ?? 'unknown';
    const message = typeof body?.msg === 'string' && body.msg ? body.msg : '飞书未返回错误说明';
    throw new FeishuGatewayError(`${operation}失败（code ${code}）：${message}`);
  }
  return body;
}

function normalizeGetMessagePriority(priority) {
  return priority === 'background' ? 'background' : 'foreground';
}

function parseRawContent(rawContent) {
  if (rawContent !== null && typeof rawContent === 'object' && !Array.isArray(rawContent)) {
    return { ok: true, value: rawContent };
  }
  if (typeof rawContent !== 'string' || rawContent.trim() === '') return { ok: false, value: null };
  try {
    const parsed = JSON.parse(rawContent);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
    return { ok: false, value: null };
  } catch {
    return { ok: false, value: null };
  }
}

function isPlaceholderText(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return trimmed === '' || PLACEHOLDER_TEXT_PATTERN.test(trimmed);
}

function collectCardText(value, out = [], depth = 0) {
  if (depth > 12 || value === null || value === undefined || typeof value === 'string') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectCardText(item, out, depth + 1);
    return out;
  }
  if (typeof value !== 'object') return out;
  for (const [key, entry] of Object.entries(value)) {
    if (CARD_TEXT_KEYS.has(key)) {
      if (typeof entry === 'string') {
        if (!isPlaceholderText(entry)) out.push(entry.trim());
      } else if (entry && typeof entry === 'object') {
        collectCardText(entry, out, depth + 1);
      }
      continue;
    }
    if (entry && typeof entry === 'object') collectCardText(entry, out, depth + 1);
  }
  return out;
}

function hasCardStructure(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && CARD_STRUCTURE_KEYS.some((key) => key in value);
}

function hasPostStructure(parsed) {
  if (Array.isArray(parsed.content)) return true;
  return Object.values(parsed).some((value) => (
    value !== null && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.content)
  ));
}

function classifyFoundItem(item) {
  const msgType = typeof item?.msg_type === 'string' ? item.msg_type : '';
  if (msgType === '') return { status: 'unavailable', reason: 'malformed-response' };
  const rawContent = item?.body?.content;
  const parsedResult = parseRawContent(rawContent);
  if (!parsedResult.ok) return { status: 'found', subtype: 'parse-error' };
  const parsed = parsedResult.value;
  if (msgType === 'text') {
    if (typeof parsed.text !== 'string') return { status: 'found', subtype: 'parse-error' };
    return { status: 'found', subtype: isPlaceholderText(parsed.text) ? 'confirmed-empty' : 'readable' };
  }
  if (msgType === 'post') {
    if (!hasPostStructure(parsed)) return { status: 'found', subtype: 'parse-error' };
    const text = parseFeishuContent('post', rawContent)?.text ?? '';
    return { status: 'found', subtype: isPlaceholderText(text) ? 'confirmed-empty' : 'readable' };
  }
  if (msgType === 'interactive') {
    let card = null;
    if (parsed.type === 'card' || parsed.type === 'raw' || parsed.type === 'template') {
      const data = parsed.data;
      if (data && typeof data === 'object' && !Array.isArray(data) && hasCardStructure(data)) card = data;
      else return { status: 'found', subtype: 'unexpandable' };
    } else if (hasCardStructure(parsed)) {
      card = parsed;
    } else {
      return { status: 'found', subtype: 'unexpandable' };
    }
    const sharedText = parseFeishuContent('interactive', rawContent)?.text ?? '';
    const text = sharedText.trim() !== '' ? sharedText : collectCardText(card).join('\n');
    return { status: 'found', subtype: isPlaceholderText(text) ? 'confirmed-empty' : 'readable' };
  }
  if (['image', 'file', 'media', 'audio', 'sticker'].includes(msgType)) {
    const text = parseFeishuContent(msgType, rawContent)?.text ?? '';
    return { status: 'found', subtype: isPlaceholderText(text) ? 'unexpandable' : 'readable' };
  }
  const text = parseFeishuContent(msgType, rawContent)?.text ?? '';
  return { status: 'found', subtype: isPlaceholderText(text) ? 'unexpandable' : 'readable' };
}

function makeMessageResult(status, base, fields = {}) {
  return {
    status,
    found: status === 'found',
    deleted: status === 'deleted',
    item: status === 'found' ? (fields.item ?? null) : null,
    subtype: status === 'found' ? (fields.subtype ?? null) : null,
    reason: fields.reason ?? null,
    code: fields.code ?? null,
    ...(fields.message ? { message: fields.message } : {}),
    key: base.key,
    colleagueId: base.colleagueId,
    messageId: base.messageId,
    seq: base.seq,
  };
}

function makeUnavailableResult(base, reason, fields = {}) {
  return makeMessageResult('unavailable', base, { reason, ...fields });
}

function errorCodeMessageResult(base, code, msg) {
  if (DELETED_MESSAGE_CODES.has(code)) {
    return makeMessageResult('deleted', base, { reason: 'platform-deleted', code });
  }
  if (FORBIDDEN_MESSAGE_CODES.has(code)) {
    return makeMessageResult('forbidden', base, { reason: 'forbidden', code, message: msg || null });
  }
  return makeMessageResult('unavailable', base, { reason: 'platform-error', code, message: msg || null });
}

function classifyGetMessageResponse(raw, base) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return makeUnavailableResult(base, 'empty-response');
  }
  if (typeof raw.code === 'number' && raw.code !== 0) {
    return errorCodeMessageResult(base, raw.code, typeof raw.msg === 'string' ? raw.msg : '');
  }
  if (raw.code !== undefined && typeof raw.code !== 'number') {
    return makeUnavailableResult(base, 'malformed-response');
  }
  const data = raw.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return makeUnavailableResult(base, 'missing-data');
  }
  let items;
  if (Array.isArray(data.items)) items = data.items;
  else if (data.message && typeof data.message === 'object' && !Array.isArray(data.message)) items = [data.message];
  else if (data.items !== undefined) return makeUnavailableResult(base, 'malformed-response');
  else return makeUnavailableResult(base, 'no-item');
  const item = items[0] ?? null;
  if (!item) return makeUnavailableResult(base, 'no-item');
  if (typeof item !== 'object' || Array.isArray(item)) return makeUnavailableResult(base, 'malformed-response');
  if (item.deleted === true || item.recalled === true || item.msg_type === 'deleted') {
    return makeMessageResult('deleted', base, { reason: 'item-deleted' });
  }
  const classified = classifyFoundItem(item);
  if (classified.status === 'unavailable') return makeUnavailableResult(base, classified.reason);
  return makeMessageResult('found', base, { item, subtype: classified.subtype });
}

function extractPlatformError(error) {
  const candidates = [error?.response?.data, error?.data, error?.response];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && typeof candidate.code === 'number' && candidate.code !== 0) {
      const msg = typeof candidate.msg === 'string' ? candidate.msg : (typeof error?.message === 'string' ? error.message : '');
      return { code: candidate.code, msg };
    }
  }
  if (error && typeof error === 'object' && typeof error.code === 'number' && error.code !== 0) {
    const msg = typeof error.msg === 'string' ? error.msg : (typeof error.message === 'string' ? error.message : '');
    return { code: error.code, msg };
  }
  return null;
}

function normalizeUploadResponse(response) {
  // SDK 1.78 的 im.v1.image.create / im.v1.file.create 会先取出响应体的 data 再返回（如 { file_key }），
  // 其他接口仍返回完整响应体 { code, msg, data }。这里统一成 { code, msg, data } 以兼容两种返回形状。
  const data = response?.data && typeof response.data === 'object' && !Array.isArray(response.data)
    ? response.data
    : response;
  return { code: response?.code, msg: response?.msg, data };
}

export async function verifyFeishuCredentials({
  sdk = defaultSdk,
  appId,
  appSecret,
  brand = 'feishu',
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  signal,
}) {
  const http = sdk.defaultHttpInstance;
  if (!http || typeof http.request !== 'function') {
    throw new FeishuGatewayError('飞书 SDK 缺少 HTTP 客户端，无法验证凭据');
  }
  if (typeof appId !== 'string' || appId.trim() === '' || typeof appSecret !== 'string' || appSecret.trim() === '') {
    throw new FeishuGatewayError('App ID 或 App Secret 为空，无法验证凭据', { outcome: 'failed' });
  }
  const deadline = AbortSignal.timeout(Math.max(1000, timeoutMs));
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const origin = feishuOrigin(brand);
  let tokenBody;
  try {
    tokenBody = await http.request({
      method: 'POST',
      url: `${origin}/open-apis/auth/v3/tenant_access_token/internal`,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      data: { app_id: appId, app_secret: appSecret },
      signal: requestSignal,
      timeout: Math.max(1000, timeoutMs),
    });
  } catch (error) {
    throw new FeishuGatewayError(`飞书身份验证失败：${sanitizeText(error, appSecret)}`, {
      outcome: 'failed',
      cause: error,
    });
  }
  const checkedToken = checkTokenBody(tokenBody, '飞书身份验证');
  if (typeof checkedToken.tenant_access_token !== 'string' || checkedToken.tenant_access_token === '') {
    throw new FeishuGatewayError('飞书身份验证未返回访问令牌');
  }
  let botBody;
  try {
    botBody = await http.request({
      method: 'GET',
      url: `${origin}/open-apis/bot/v3/info/`,
      headers: { authorization: `Bearer ${checkedToken.tenant_access_token}` },
      signal: requestSignal,
      timeout: Math.max(1000, timeoutMs),
    });
  } catch (error) {
    throw new FeishuGatewayError(`读取机器人信息失败：${sanitizeText(error, appSecret)}`, {
      outcome: 'failed',
      cause: error,
    });
  }
  const checkedBot = checkTokenBody(botBody, '读取机器人信息');
  const bot = checkedBot.bot ?? {};
  return {
    appId,
    name: bot.app_name ?? bot.bot_name ?? null,
    openId: bot.open_id ?? null,
    activated: bot.activate_status ?? null,
  };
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

export class FeishuGateway {
  #entries = new Map();
  #statuses = new Map();
  #nextGeneration = 0;
  #getMessageFlights = new Map();
  #getMessageQueue = [];
  #getMessageActive = 0;
  #messageStates = new Map();
  #userNames = new Map();

  constructor({
    sdk = defaultSdk,
    logger = console,
    onMessage = () => {},
    onRecall = () => {},
    onBotAdded = () => {},
    onBotRemoved = () => {},
    onChatUpdated = () => {},
    onCardAction = () => ({ toast: { type: 'info', content: '暂不支持该操作' } }),
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    getMessageTimeoutMs = DEFAULT_GET_MESSAGE_TIMEOUT_MS,
    getMessageMaxInflight = DEFAULT_GET_MESSAGE_MAX_INFLIGHT,
  } = {}) {
    if (!sdk || typeof sdk.Client !== 'function' || typeof sdk.WSClient !== 'function') {
      throw new TypeError('飞书 SDK 缺少 Client 或 WSClient');
    }
    this.sdk = sdk;
    this.logger = logger;
    this.onMessage = onMessage;
    this.onRecall = onRecall;
    this.onBotAdded = onBotAdded;
    this.onBotRemoved = onBotRemoved;
    this.onChatUpdated = onChatUpdated;
    this.onCardAction = onCardAction;
    this.connectTimeoutMs = connectTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.getMessageTimeoutMs = Number.isFinite(getMessageTimeoutMs) && getMessageTimeoutMs > 0
      ? Math.trunc(getMessageTimeoutMs)
      : DEFAULT_GET_MESSAGE_TIMEOUT_MS;
    this.getMessageMaxInflight = Number.isInteger(getMessageMaxInflight) && getMessageMaxInflight > 0
      ? getMessageMaxInflight
      : DEFAULT_GET_MESSAGE_MAX_INFLIGHT;
    this.outbound = Object.freeze({
      replyText: (...args) => this.#outboundReplyText(...args),
      replyCard: (...args) => this.#outboundReplyCard(...args),
      updateCard: (...args) => this.#outboundUpdateCard(...args),
      createCardEntity: (...args) => this.#outboundCreateCardEntity(...args),
      replyCardEntity: (...args) => this.#outboundReplyCardEntity(...args),
      updateCardEntity: (...args) => this.#outboundUpdateCardEntity(...args),
      updateCardElementContent: (...args) => this.#outboundUpdateCardElementContent(...args),
      updateCardSettings: (...args) => this.#outboundUpdateCardSettings(...args),
      addReaction: (...args) => this.#outboundAddReaction(...args),
      removeReaction: (...args) => this.#outboundRemoveReaction(...args),
      replyMedia: (...args) => this.#outboundReplyMedia(...args),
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

  async verifyCredentials({ appId, appSecret, brand = 'feishu', timeoutMs = this.requestTimeoutMs, signal }) {
    return verifyFeishuCredentials({
      sdk: this.sdk,
      appId,
      appSecret,
      brand,
      timeoutMs,
      signal,
    });
  }

  async ensureConnected(colleague, appSecret) {
    const existing = this.#entries.get(colleague.id);
    if (existing
      && existing.appId === colleague.feishu.appId
      && existing.brand === colleague.feishu.brand
      && existing.appSecret === appSecret
      && ['connecting', 'connected', 'reconnecting'].includes(this.getStatus(colleague.id).state)) {
      return this.getStatus(colleague.id);
    }
    return this.connect(colleague, appSecret);
  }

  async connect(colleague, appSecret) {
    if (typeof appSecret !== 'string' || appSecret.trim() === '') {
      this.#setStatus(colleague.id, { state: 'failed', error: 'App Secret 未配置', appId: colleague.feishu.appId });
      throw new FeishuGatewayError('App Secret 未配置');
    }
    await this.disconnect(colleague.id);

    const generation = ++this.#nextGeneration;
    const entry = {
      generation,
      colleagueId: colleague.id,
      appId: colleague.feishu.appId,
      brand: colleague.feishu.brand,
      appSecret,
      client: null,
      wsClient: null,
      stopping: false,
      inboundStopped: false,
    };
    this.#entries.set(colleague.id, entry);
    this.#setStatus(colleague.id, {
      state: 'connecting',
      error: null,
      botName: null,
      botOpenId: null,
      appId: colleague.feishu.appId,
      permissionError: null,
    });

    let verified;
    try {
      verified = await this.verifyCredentials({
        appId: colleague.feishu.appId,
        appSecret,
        brand: colleague.feishu.brand,
      });
    } catch (error) {
      if (this.#entries.get(colleague.id)?.generation === generation) {
        this.#entries.delete(colleague.id);
        this.#setStatus(colleague.id, { state: 'failed', error: sanitizeText(error, appSecret) });
      }
      throw error instanceof FeishuGatewayError
        ? error
        : new FeishuGatewayError(sanitizeText(error, appSecret), { cause: error });
    }
    if (this.#entries.get(colleague.id)?.generation !== generation) {
      throw new FeishuGatewayError('连接已被新的连接尝试替换');
    }
    entry.botOpenId = verified.openId;
    this.#setStatus(colleague.id, {
      state: 'connecting',
      botName: verified.name,
      botOpenId: verified.openId,
    });

    let resolveReady;
    let rejectReady;
    let readySettled = false;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const settleReady = () => {
      if (readySettled) return;
      readySettled = true;
      resolveReady();
    };
    const settleFailed = (error) => {
      if (readySettled) return;
      readySettled = true;
      rejectReady(error);
    };

    const dispatch = async (callback) => {
      if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) return;
      try {
        await callback();
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 事件处理失败（${colleague.id}）：${sanitizeText(error, appSecret)}`);
      }
    };

    const failConnection = (error) => {
      if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) return;
      this.logger.warn?.(`[colleague-agent] 长连接异常（${colleague.id}）：${sanitizeText(error, appSecret)}`);
      this.#entries.delete(colleague.id);
      try {
        entry.wsClient?.close?.({ force: true });
      } catch {
        // The connection has already failed; cleanup errors are not actionable.
      }
      this.#setStatus(colleague.id, { state: 'failed', error: sanitizeText(error, appSecret) });
      settleFailed(error);
    };

    try {
      const sdkDomain = colleague.feishu.brand === 'lark'
        ? this.sdk.Domain.Lark
        : this.sdk.Domain.Feishu;
      const loggerLevel = this.sdk.LoggerLevel?.warn;
      const client = new this.sdk.Client({
        appId: colleague.feishu.appId,
        appSecret,
        domain: sdkDomain,
        ...(loggerLevel === undefined ? {} : { loggerLevel }),
      });
      entry.client = client;
      const dispatcher = new this.sdk.EventDispatcher(
        loggerLevel === undefined ? {} : { loggerLevel: this.sdk.LoggerLevel?.error },
      ).register({
        'im.message.receive_v1': (payload) => dispatch(() => this.onMessage(colleague.id, payload)),
        'im.message.recalled_v1': (payload) => dispatch(() => this.onRecall(colleague.id, payload)),
        'im.chat.member.bot.added_v1': (payload) => dispatch(() => this.onBotAdded(colleague.id, payload)),
        'im.chat.member.bot.deleted_v1': (payload) => dispatch(() => this.onBotRemoved(colleague.id, payload)),
        'im.chat.updated_v1': (payload) => dispatch(() => this.onChatUpdated(colleague.id, payload)),
        'card.action.trigger': async (payload) => {
          if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) return;
          try {
            return await this.onCardAction(colleague.id, payload);
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 处理卡片回调失败（${colleague.id}）：${sanitizeText(error)}`);
            return { toast: { type: 'error', content: '处理失败，请稍后重试' } };
          }
        },
      });
      entry.dispatcher = dispatcher;

      const wsClient = new this.sdk.WSClient({
        appId: colleague.feishu.appId,
        appSecret,
        domain: sdkDomain,
        ...(loggerLevel === undefined ? {} : { loggerLevel }),
        autoReconnect: true,
        handshakeTimeoutMs: this.connectTimeoutMs,
        onReady: () => {
          if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) return;
          this.#setStatus(colleague.id, { state: 'connected', error: null });
          settleReady();
        },
        onError: (error) => failConnection(error),
        onReconnecting: () => {
          if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) return;
          this.#setStatus(colleague.id, { state: 'reconnecting', error: null });
        },
        onReconnected: () => {
          if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) return;
          this.#setStatus(colleague.id, { state: 'connected', error: null });
        },
      });
      entry.wsClient = wsClient;
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new FeishuGatewayError(`飞书长连接在 ${this.connectTimeoutMs}ms 内未就绪`));
        }, this.connectTimeoutMs);
      });
      const startPromise = Promise.resolve()
        .then(() => wsClient.start({ eventDispatcher: dispatcher }))
        .catch((error) => {
          settleFailed(error);
          throw error;
        });
      try {
        await Promise.race([Promise.all([startPromise, ready]), timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) {
        throw new FeishuGatewayError('连接在就绪前被停止');
      }
      this.logger.info?.(`[colleague-agent] 长连接已就绪：${colleague.id}（${verified.name ?? '未命名机器人'}）`);
      return this.getStatus(colleague.id);
    } catch (error) {
      if (entry.stopping || entry.inboundStopped || this.#entries.get(colleague.id)?.generation !== generation) {
        throw error instanceof FeishuGatewayError ? error : new FeishuGatewayError(sanitizeText(error, appSecret), { cause: error });
      }
      this.#entries.delete(colleague.id);
      try {
        entry.wsClient?.close?.({ force: true });
      } catch {
        // Keep the original connection failure.
      }
      const safe = sanitizeText(error, appSecret);
      this.#setStatus(colleague.id, { state: 'failed', error: safe });
      throw error instanceof FeishuGatewayError
        ? error
        : new FeishuGatewayError(safe, { cause: error });
    }
  }

  async disconnect(colleagueId) {
    const entry = this.#entries.get(colleagueId);
    if (entry) {
      entry.stopping = true;
      this.#entries.delete(colleagueId);
      try {
        entry.wsClient?.close?.({ force: true });
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 关闭长连接失败（${colleagueId}）：${sanitizeText(error, entry.appSecret)}`);
      }
    }
    this.#abortColleagueFlights(colleagueId, 'disconnected');
    const current = this.#statuses.get(colleagueId);
    if (current) {
      this.#setStatus(colleagueId, { state: 'stopped', error: null });
    }
  }

  /** 只停止入站事件（长连接），保留 HTTP 客户端给在途回复收尾；之后必须由 `stopAll`/`disconnect` 释放。 */
  stopReceiving(colleagueId) {
    const entry = this.#entries.get(colleagueId);
    if (!entry || entry.stopping || entry.inboundStopped) return;
    entry.inboundStopped = true;
    try {
      entry.wsClient?.close?.({ force: true });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 关闭旧实例长连接失败（${colleagueId}）：${sanitizeText(error, entry.appSecret)}`);
    }
    if (this.#entries.get(colleagueId) === entry) {
      this.#setStatus(colleagueId, { state: 'stopped', error: null });
    }
  }

  async stopReceivingAll() {
    for (const id of [...this.#entries.keys()]) this.stopReceiving(id);
  }

  async stopAll() {
    const stateColleagues = [...this.#messageStates.values()].map((state) => state.colleagueId);
    const ids = [...new Set([...this.#entries.keys(), ...this.#statuses.keys(), ...stateColleagues])];
    await Promise.allSettled(ids.map((id) => this.disconnect(id)));
    this.#userNames.clear();
  }

  #requireEntry(colleagueId) {
    const entry = this.#entries.get(colleagueId);
    if (!entry || !entry.client) {
      throw new FeishuGatewayError('机器人尚未连接', { outcome: 'failed' });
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

  async createCardEntity(colleagueId, card, options = {}) {
    return this.#unwrapOutbound(await this.#outboundCreateCardEntity(colleagueId, card, options ?? {}));
  }

  async replyCardEntity(colleagueId, replyToMessageId, cardId, options = {}) {
    return this.#unwrapOutbound(await this.#outboundReplyCardEntity(colleagueId, replyToMessageId, cardId, options ?? {}));
  }

  async updateCardEntity(colleagueId, cardId, card, sequence, options = {}) {
    return this.#unwrapOutbound(await this.#outboundUpdateCardEntity(colleagueId, cardId, card, sequence, options ?? {}));
  }

  async updateCardElementContent(colleagueId, cardId, elementId, content, sequence, options = {}) {
    return this.#unwrapOutbound(await this.#outboundUpdateCardElementContent(colleagueId, cardId, elementId, content, sequence, options ?? {}));
  }

  async updateCardSettings(colleagueId, cardId, settings, sequence, options = {}) {
    return this.#unwrapOutbound(await this.#outboundUpdateCardSettings(colleagueId, cardId, settings, sequence, options ?? {}));
  }

  async addReaction(colleagueId, messageId, emojiType = 'OnIt', options = {}) {
    return this.#unwrapOutbound(await this.#outboundAddReaction(colleagueId, messageId, emojiType, options ?? {}));
  }

  async removeReaction(colleagueId, messageId, reactionId, options = {}) {
    return this.#unwrapOutbound(await this.#outboundRemoveReaction(colleagueId, messageId, reactionId, options ?? {}));
  }

  async downloadMessageResource(colleagueId, messageId, fileKey, { type = 'file' } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      throw new FeishuGatewayError('消息 ID 为空', { outcome: 'failed' });
    }
    if (typeof fileKey !== 'string' || fileKey.trim() === '') {
      throw new FeishuGatewayError('资源 Key 为空', { outcome: 'failed' });
    }
    if (type !== 'image' && type !== 'file') {
      throw new FeishuGatewayError('消息资源类型无效', { outcome: 'failed' });
    }
    const resource = entry.client?.im?.v1?.messageResource;
    if (!resource || typeof resource.get !== 'function') {
      throw new FeishuGatewayError('飞书 SDK 缺少消息资源下载能力', { outcome: 'failed' });
    }
    try {
      const response = await resource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      });
      const stream = typeof response?.getReadableStream === 'function'
        ? response.getReadableStream()
        : response?.data;
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw new Error('飞书未返回可读资源流');
      }
      return { stream };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`下载消息资源失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'failed',
        cause: error,
      });
    }
  }

  async uploadImage(colleagueId, imagePath) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof imagePath !== 'string' || imagePath.trim() === '') {
      throw new FeishuGatewayError('图片路径为空', { outcome: 'failed' });
    }
    const image = entry.client?.im?.v1?.image;
    if (!image || typeof image.create !== 'function') {
      throw new FeishuGatewayError('飞书 SDK 缺少图片上传能力', { outcome: 'failed' });
    }
    try {
      const response = await image.create({
        data: { image_type: 'message', image: createReadStream(imagePath) },
      });
      const result = normalizeUploadResponse(response);
      if (!response || (result.code !== undefined && result.code !== 0)) {
        const code = result.code ?? 'unknown';
        throw new FeishuGatewayError(`上传图片失败（code ${code}）：${result.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const imageKey = result.data?.image_key;
      if (!imageKey) throw new FeishuGatewayError('飞书已响应，但未返回图片 Key', { outcome: 'failed' });
      return { imageKey: String(imageKey) };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`上传图片失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'failed',
        cause: error,
      });
    }
  }

  async uploadFile(colleagueId, filePath, { fileType = 'stream', fileName, duration } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      throw new FeishuGatewayError('文件路径为空', { outcome: 'failed' });
    }
    if (typeof fileName !== 'string' || fileName.trim() === '') {
      throw new FeishuGatewayError('文件名称为空', { outcome: 'failed' });
    }
    const file = entry.client?.im?.v1?.file;
    if (!file || typeof file.create !== 'function') {
      throw new FeishuGatewayError('飞书 SDK 缺少文件上传能力', { outcome: 'failed' });
    }
    try {
      const response = await file.create({
        data: {
          file_type: fileType,
          file_name: fileName,
          ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
          file: createReadStream(filePath),
        },
      });
      const result = normalizeUploadResponse(response);
      if (!response || (result.code !== undefined && result.code !== 0)) {
        const code = result.code ?? 'unknown';
        throw new FeishuGatewayError(`上传文件失败（code ${code}）：${result.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const fileKey = result.data?.file_key;
      if (!fileKey) throw new FeishuGatewayError('飞书已响应，但未返回文件 Key', { outcome: 'failed' });
      return { fileKey: String(fileKey) };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`上传文件失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'failed',
        cause: error,
      });
    }
  }

  async replyMedia(colleagueId, replyToMessageId, { msgType, content } = {}, options = {}) {
    return this.#unwrapOutbound(await this.#outboundReplyMedia(colleagueId, replyToMessageId, { msgType, content }, options ?? {}));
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
    return new FeishuGatewayError(message, {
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

  async #outbound(operation, label, colleagueId, options, { validate, invoke, extract }) {
    const { timeoutMs = null, signal = null } = options ?? {};
    let entry;
    let prepared;
    try {
      entry = this.#entries.get(colleagueId);
      if (!entry || !entry.client || entry.stopping) throw new Error('机器人尚未连接');
      if (signal?.aborted) throw new Error('请求已取消');
      prepared = validate(entry);
    } catch (error) {
      const message = error instanceof FeishuGatewayError ? error.message : sanitizeText(error);
      return this.#outboundFailure(this.#preSendRejected(operation, message));
    }
    let response;
    try {
      response = await this.#invokePlatform(operation, label, () => invoke(entry, prepared), {
        timeoutMs,
        signal,
        appSecret: entry.appSecret,
      });
    } catch (error) {
      if (error instanceof FeishuGatewayError && error.outbound) {
        if (error.code === PERMISSION_DENIED_CODE) this.#recordPermissionIssue(colleagueId, error.message);
        return this.#outboundFailure(error);
      }
      const platformError = extractPlatformError(error);
      if (platformError && platformError.code === PERMISSION_DENIED_CODE) {
        this.#recordPermissionIssue(colleagueId, platformError.msg);
      }
      return this.#outboundFailure(this.#classifyPlatformError(operation, label, error, entry.appSecret));
    }
    try {
      const value = extract(response, prepared);
      return this.#outboundResult(operation, 'sent', { value, code: 0 });
    } catch (error) {
      if (error instanceof FeishuGatewayError && error.outbound) {
        if (error.code === PERMISSION_DENIED_CODE) this.#recordPermissionIssue(colleagueId, error.message);
        return this.#outboundFailure(error);
      }
      const message = error instanceof FeishuGatewayError
        ? error.message
        : `${label}：${sanitizeText(error, entry.appSecret)}`;
      return this.#outboundFailure(this.#outboundUnknown(operation, message, { cause: error }));
    }
  }

  #classifyPlatformError(operation, label, error, appSecret) {
    const info = extractPlatformError(error);
    if (info) {
      const message = typeof info.msg === 'string' && info.msg ? info.msg : '飞书未返回说明';
      return this.#platformRejected(operation, `${label}（code ${info.code}）：${message}`, info.code);
    }
    return this.#outboundUnknown(operation, `${label}：${sanitizeText(error, appSecret)}`, { cause: error });
  }

  #recordPermissionIssue(colleagueId, message) {
    const text = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : '';
    const scopes = extractPermissionScopes(text);
    this.#setStatus(colleagueId, {
      permissionError: {
        code: PERMISSION_DENIED_CODE,
        scopes,
        message: text.slice(0, 300) || '飞书返回权限不足',
        at: new Date().toISOString(),
      },
    });
    this.logger.warn?.(`[colleague-agent] 飞书权限不足，需要补齐权限（${colleagueId}）${scopes.length ? `：${scopes.join(', ')}` : ''}`);
  }

  async #invokePlatform(operation, label, invoke, { timeoutMs = null, signal = null } = {}) {
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : this.requestTimeoutMs;
    let timer = null;
    let onAbort = null;
    const guarded = Promise.resolve()
      .then(() => invoke())
      .then((value) => ({ kind: 'value', value }), (error) => ({ kind: 'error', error }));
    const racers = [guarded];
    if (Number.isFinite(limit) && limit > 0) {
      racers.push(new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), limit);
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
    if (timer !== null) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (outcome.kind === 'timeout') throw this.#outboundUnknown(operation, `${label}超时（${limit}ms），结果未知`);
    if (outcome.kind === 'aborted') throw this.#outboundUnknown(operation, `${label}已取消，结果未知`);
    if (outcome.kind === 'error') throw outcome.error;
    return outcome.value;
  }

  #assertOutboundResponse(operation, label, response) {
    if (response === null || response === undefined || typeof response !== 'object' || Array.isArray(response)) {
      throw this.#outboundUnknown(operation, `${label}：飞书返回空响应，结果未知`);
    }
    if (typeof response.code !== 'number') {
      throw this.#outboundUnknown(operation, `${label}：飞书响应缺少 code，结果未知`);
    }
    if (response.code !== 0) {
      const message = typeof response.msg === 'string' && response.msg ? response.msg : '飞书未返回说明';
      throw this.#platformRejected(operation, `${label}（code ${response.code}）：${message}`, response.code);
    }
    if (response.data === null || response.data === undefined || typeof response.data !== 'object' || Array.isArray(response.data)) {
      throw this.#outboundUnknown(operation, `${label}：飞书响应缺少 data，结果未知`);
    }
  }

  #requireMessageId(operation, response, missingMessage) {
    const providerMessageId = response.data?.message_id ?? null;
    if (!providerMessageId) throw this.#outboundUnknown(operation, missingMessage);
    return { providerMessageId };
  }

  async #outboundReplyText(colleagueId, replyToMessageId, text, options = {}) {
    const { replyInThread = false, timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('replyText', '发送消息失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') throw new Error('回复目标 message_id 为空');
        if (typeof text !== 'string' || text.trim() === '') throw new Error('回复内容为空');
        if (text.length > MAX_TEXT_LENGTH) throw new Error(`回复内容超过 ${MAX_TEXT_LENGTH} 个字符`);
        return {
          payload: {
            path: { message_id: replyToMessageId },
            data: {
              msg_type: 'text',
              content: JSON.stringify({ text }),
              ...(replyInThread ? { reply_in_thread: true } : {}),
            },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.im.v1.message.reply(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('replyText', '发送消息失败', response);
        return this.#requireMessageId('replyText', response, '飞书已响应，但未返回回复的 message_id');
      },
    });
  }

  async #outboundReplyCard(colleagueId, replyToMessageId, card, options = {}) {
    const { replyInThread = false, timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('replyCard', '发送卡片失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') throw new Error('回复目标 message_id 为空');
        const content = serializeCard(card);
        return {
          payload: {
            path: { message_id: replyToMessageId },
            data: {
              msg_type: 'interactive',
              content,
              ...(replyInThread ? { reply_in_thread: true } : {}),
            },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.im.v1.message.reply(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('replyCard', '发送卡片失败', response);
        return this.#requireMessageId('replyCard', response, '飞书已响应，但未返回卡片消息的 message_id');
      },
    });
  }

  async #outboundUpdateCard(colleagueId, messageId, card, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('updateCard', '更新卡片失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof messageId !== 'string' || messageId.trim() === '') throw new Error('待更新的卡片消息 ID 为空');
        const content = serializeCard(card);
        return { payload: { path: { message_id: messageId }, data: { content } } };
      },
      invoke: (entry, prepared) => entry.client.im.v1.message.patch(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('updateCard', '更新卡片失败', response);
        return { messageId };
      },
    });
  }

  async #outboundCreateCardEntity(colleagueId, card, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('createCardEntity', '创建卡片实体失败', colleagueId, { timeoutMs, signal }, {
      validate: (entry) => {
        const cardkit = entry.client?.cardkit?.v1;
        if (!cardkit?.card?.create) throw new Error('飞书 SDK 缺少 CardKit 能力');
        const data = serializeCard(card);
        return { payload: { data: { type: 'card_json', data } } };
      },
      invoke: (entry, prepared) => entry.client.cardkit.v1.card.create(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('createCardEntity', '创建卡片实体失败', response);
        const cardId = response.data?.card_id;
        if (!cardId) throw this.#outboundUnknown('createCardEntity', '飞书已响应，但未返回卡片实体 ID');
        return { cardId: String(cardId) };
      },
    });
  }

  async #outboundReplyCardEntity(colleagueId, replyToMessageId, cardId, options = {}) {
    const { replyInThread = false, timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('replyCardEntity', '发送卡片失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') throw new Error('回复目标 message_id 为空');
        if (typeof cardId !== 'string' || cardId.trim() === '') throw new Error('回复目标 card_id 为空');
        return {
          payload: {
            path: { message_id: replyToMessageId },
            data: {
              msg_type: 'interactive',
              content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
              ...(replyInThread ? { reply_in_thread: true } : {}),
            },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.im.v1.message.reply(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('replyCardEntity', '发送卡片失败', response);
        return this.#requireMessageId('replyCardEntity', response, '飞书已响应，但未返回卡片消息的 message_id');
      },
    });
  }

  async #outboundUpdateCardEntity(colleagueId, cardId, card, sequence, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('updateCardEntity', '更新卡片实体失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof cardId !== 'string' || cardId.trim() === '') throw new Error('待更新的卡片实体 ID 为空');
        if (!Number.isInteger(sequence) || sequence < 1) throw new Error('卡片实体更新序号无效');
        const data = serializeCard(card);
        return {
          payload: {
            path: { card_id: cardId },
            data: { card: { type: 'card_json', data }, sequence },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.cardkit.v1.card.update(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('updateCardEntity', '更新卡片实体失败', response);
        return { cardId };
      },
    });
  }

  async #outboundUpdateCardElementContent(colleagueId, cardId, elementId, content, sequence, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('updateCardElementContent', '流式更新卡片文本失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof cardId !== 'string' || cardId.trim() === '') throw new Error('待更新的卡片实体 ID 为空');
        if (typeof elementId !== 'string' || elementId.trim() === '') throw new Error('待更新的卡片组件 ID 为空');
        if (!Number.isInteger(sequence) || sequence < 1) throw new Error('卡片实体更新序号无效');
        if (typeof content !== 'string' || content.length === 0) throw new Error('卡片组件文本为空');
        return {
          payload: {
            path: { card_id: cardId, element_id: elementId },
            data: { content, sequence },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.cardkit.v1.cardElement.content(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('updateCardElementContent', '流式更新卡片文本失败', response);
        return { cardId, elementId };
      },
    });
  }

  async #outboundUpdateCardSettings(colleagueId, cardId, settings, sequence, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('updateCardSettings', '更新卡片实体配置失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof cardId !== 'string' || cardId.trim() === '') throw new Error('待更新的卡片实体 ID 为空');
        if (!Number.isInteger(sequence) || sequence < 1) throw new Error('卡片实体更新序号无效');
        let serialized;
        try {
          serialized = JSON.stringify(settings);
        } catch {
          throw new Error('卡片配置无法序列化');
        }
        return {
          payload: {
            path: { card_id: cardId },
            data: { settings: serialized, sequence },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.cardkit.v1.card.settings(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('updateCardSettings', '更新卡片实体配置失败', response);
        return { cardId };
      },
    });
  }

  async #outboundAddReaction(colleagueId, messageId, emojiType = 'OnIt', options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('addReaction', '添加表情回复失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof messageId !== 'string' || messageId.trim() === '') throw new Error('消息 ID 为空');
        if (typeof emojiType !== 'string' || emojiType.trim() === '') throw new Error('表情类型为空');
        return {
          payload: {
            path: { message_id: messageId },
            data: { reaction_type: { emoji_type: emojiType } },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.im.v1.messageReaction.create(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('addReaction', '添加表情回复失败', response);
        const reactionId = response.data?.reaction_id ?? null;
        if (!reactionId) throw this.#outboundUnknown('addReaction', '飞书未返回表情回复 ID');
        return { reactionId };
      },
    });
  }

  async #outboundRemoveReaction(colleagueId, messageId, reactionId, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('removeReaction', '删除表情回复失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof messageId !== 'string' || messageId.trim() === '' || typeof reactionId !== 'string' || reactionId.trim() === '') {
          throw new Error('删除表情回复的参数不完整');
        }
        return { payload: { path: { message_id: messageId, reaction_id: reactionId } } };
      },
      invoke: (entry, prepared) => entry.client.im.v1.messageReaction.delete(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('removeReaction', '删除表情回复失败', response);
        return { removed: true };
      },
    });
  }

  async #outboundReplyMedia(colleagueId, replyToMessageId, { msgType, content } = {}, options = {}) {
    const { replyInThread = false, timeoutMs = null, signal = null } = options ?? {};
    const label = `发送${msgType === 'image' ? '图片' : (msgType === 'media' ? '视频' : '文件')}失败`;
    return await this.#outbound('replyMedia', label, colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') throw new Error('回复目标 message_id 为空');
        if (!['image', 'file', 'media'].includes(msgType)) throw new Error('不支持的媒体消息类型');
        if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('媒体消息内容应为对象');
        return {
          payload: {
            path: { message_id: replyToMessageId },
            data: {
              msg_type: msgType,
              content: JSON.stringify(content),
              ...(replyInThread ? { reply_in_thread: true } : {}),
            },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.im.v1.message.reply(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('replyMedia', label, response);
        return this.#requireMessageId('replyMedia', response, '飞书已响应，但未返回消息的 message_id');
      },
    });
  }

  async #outboundSendText(colleagueId, chatId, text, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('sendText', '发送消息失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof chatId !== 'string' || chatId.trim() === '') throw new Error('目标群 chat_id 为空');
        if (typeof text !== 'string' || text.trim() === '') throw new Error('消息内容为空');
        if (text.length > MAX_TEXT_LENGTH) throw new Error(`消息内容超过 ${MAX_TEXT_LENGTH} 个字符`);
        return {
          payload: {
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: chatId,
              msg_type: 'text',
              content: JSON.stringify({ text }),
            },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.im.v1.message.create(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('sendText', '发送消息失败', response);
        return this.#requireMessageId('sendText', response, '飞书已响应，但未返回消息的 message_id');
      },
    });
  }

  async #outboundSendCard(colleagueId, chatId, card, options = {}) {
    const { timeoutMs = null, signal = null } = options ?? {};
    return await this.#outbound('sendCard', '发送卡片失败', colleagueId, { timeoutMs, signal }, {
      validate: () => {
        if (typeof chatId !== 'string' || chatId.trim() === '') throw new Error('目标群 chat_id 为空');
        const content = serializeCard(card);
        return {
          payload: {
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: chatId,
              msg_type: 'interactive',
              content,
            },
          },
        };
      },
      invoke: (entry, prepared) => entry.client.im.v1.message.create(prepared.payload),
      extract: (response) => {
        this.#assertOutboundResponse('sendCard', '发送卡片失败', response);
        return this.#requireMessageId('sendCard', response, '飞书已响应，但未返回卡片消息的 message_id');
      },
    });
  }

  async listChatMessages(colleagueId, chatId, { max = 100 } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      throw new FeishuGatewayError('目标群 chat_id 为空', { outcome: 'failed' });
    }
    const bounded = Math.min(Math.max(Math.trunc(Number(max) || 100), 1), 200);
    const collected = [];
    let pageToken;
    for (let page = 0; page < 10 && collected.length < bounded; page += 1) {
      let response;
      try {
        response = await entry.client.im.v1.message.list({
          params: {
            container_id_type: 'chat',
            container_id: chatId,
            sort_type: 'ByCreateTimeDesc',
            page_size: Math.min(50, bounded - collected.length),
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        });
      } catch (error) {
        throw new FeishuGatewayError(`读取群历史消息失败：${sanitizeText(error, entry.appSecret)}`, {
          outcome: 'unknown',
          cause: error,
        });
      }
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`读取群历史消息失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const items = Array.isArray(response.data?.items) ? response.data.items : [];
      collected.push(...items);
      const nextToken = response.data?.page_token;
      if (response.data?.has_more !== true || typeof nextToken !== 'string' || nextToken === '') break;
      pageToken = nextToken;
    }
    return collected.slice(0, bounded);
  }

  async listChatMessagesWindow(colleagueId, chatId, {
    startTime, endTime, pageToken = '', pageSize = 50, timeoutMs = null, signal = null,
  } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      const error = new FeishuGatewayError('目标群 chat_id 为空', { outcome: 'failed' });
      error.protocol = true;
      throw error;
    }
    if (!Number.isFinite(Number(startTime)) || !Number.isFinite(Number(endTime))) {
      const error = new FeishuGatewayError('补拉扫描时间范围无效', { outcome: 'failed' });
      error.protocol = true;
      throw error;
    }
    const params = {
      container_id_type: 'chat',
      container_id: chatId,
      sort_type: 'ByCreateTimeAsc',
      start_time: String(Math.max(0, Math.floor(Number(startTime) / 1000))),
      end_time: String(Math.max(0, Math.ceil(Number(endTime) / 1000))),
      page_size: Math.min(50, Math.max(1, Math.trunc(Number(pageSize) || 50))),
      ...(typeof pageToken === 'string' && pageToken !== '' ? { page_token: pageToken } : {}),
    };
    let response;
    try {
      response = await entry.client.im.v1.message.list({ params });
    } catch (error) {
      throw new FeishuGatewayError(`补拉扫描读取消息失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown', cause: error,
      });
    }
    if (!response || (response.code !== undefined && response.code !== 0)) {
      const code = response?.code ?? 'unknown';
      const error = new FeishuGatewayError(`补拉扫描读取消息失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
        outcome: 'failed', code: typeof code === 'number' ? code : null,
      });
      error.protocol = true;
      throw error;
    }
    const data = response.data;
    if (!data || !Array.isArray(data.items) || typeof data.has_more !== 'boolean') {
      const error = new FeishuGatewayError('补拉扫描响应结构非法：items/has_more 缺失或类型错误', { outcome: 'failed' });
      error.protocol = true;
      throw error;
    }
    return {
      items: data.items,
      hasMore: data.has_more,
      pageToken: typeof data.page_token === 'string' ? data.page_token : '',
    };
  }

  #messageKey(colleagueId, messageId) {
    return `${colleagueId}:${messageId}`;
  }

  #messageState(key, colleagueId) {
    let state = this.#messageStates.get(key);
    if (!state) {
      state = { seq: 0, appliedSeq: 0, colleagueId };
      this.#messageStates.set(key, state);
    }
    return state;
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
    const state = this.#messageState(key, colleagueId);
    if (seq < state.appliedSeq) return { accepted: false, appliedSeq: state.appliedSeq };
    state.appliedSeq = Math.max(state.appliedSeq, seq);
    return { accepted: true, appliedSeq: state.appliedSeq };
  }

  releaseMessageState(colleagueId, messageId) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    if (typeof colleagueId !== 'string' || colleagueId === '' || id === '') return false;
    const key = this.#messageKey(colleagueId, id);
    if (this.#getMessageFlights.has(key)) return false;
    return this.#messageStates.delete(key);
  }

  getMessageStats() {
    let subscribers = 0;
    for (const flight of this.#getMessageFlights.values()) subscribers += flight.subscribers.size;
    return {
      maxInflight: this.getMessageMaxInflight,
      active: this.#getMessageActive,
      queued: this.#getMessageQueue.length,
      flights: this.#getMessageFlights.size,
      subscribers,
      states: this.#messageStates.size,
    };
  }

  abortMessageFetch(colleagueId, messageId = null) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    const flights = [];
    if (typeof colleagueId === 'string' && colleagueId !== '' && id !== '') {
      const flight = this.#getMessageFlights.get(this.#messageKey(colleagueId, id));
      if (flight) flights.push(flight);
    } else {
      for (const flight of this.#getMessageFlights.values()) {
        if (flight.colleagueId === colleagueId) flights.push(flight);
      }
    }
    for (const flight of flights) this.#abandonFlight(flight, 'aborted');
    return flights.length;
  }

  #unavailableResult(flight, reason, { message = null, code = null } = {}) {
    return makeMessageResult('unavailable', {
      key: flight.key,
      colleagueId: flight.colleagueId,
      messageId: flight.messageId,
      seq: flight.seq,
    }, { reason, code, message });
  }

  #settleSubscriber(subscriber, result) {
    if (subscriber.settled) return;
    subscriber.settled = true;
    if (subscriber.timer !== null) {
      clearTimeout(subscriber.timer);
      subscriber.timer = null;
    }
    if (subscriber.deadlineTimer !== null) {
      clearTimeout(subscriber.deadlineTimer);
      subscriber.deadlineTimer = null;
    }
    if (subscriber.signal && subscriber.onAbort) {
      subscriber.signal.removeEventListener('abort', subscriber.onAbort);
      subscriber.onAbort = null;
    }
    subscriber.flight.subscribers.delete(subscriber);
    subscriber.resolve(result);
  }

  #afterSubscriberRemoved(flight, reason) {
    if (flight.settled) return;
    if (flight.subscribers.size > 0) {
      let hasForeground = false;
      for (const subscriber of flight.subscribers) {
        if (subscriber.priority === 'foreground') {
          hasForeground = true;
          break;
        }
      }
      flight.priority = hasForeground ? 'foreground' : 'background';
      return;
    }
    this.#abandonFlight(flight, reason);
  }

  #abandonFlight(flight, reason) {
    if (flight.settled) return;
    flight.settled = true;
    if (this.#getMessageFlights.get(flight.key) === flight) this.#getMessageFlights.delete(flight.key);
    if (flight.state === 'queued') {
      const index = this.#getMessageQueue.indexOf(flight);
      if (index >= 0) this.#getMessageQueue.splice(index, 1);
    }
    try {
      flight.abortController.abort(new Error(reason));
    } catch {
      // abort 回调抛错不应影响订阅者收尾。
    }
    const result = this.#unavailableResult(flight, reason);
    for (const subscriber of [...flight.subscribers]) this.#settleSubscriber(subscriber, result);
    flight.subscribers.clear();
  }

  #abortColleagueFlights(colleagueId, reason) {
    const flights = [];
    for (const flight of this.#getMessageFlights.values()) {
      if (flight.colleagueId === colleagueId) flights.push(flight);
    }
    for (const flight of flights) this.#abandonFlight(flight, reason);
    // 保留 #messageStates（每消息 seq/appliedSeq）：重连后 SQLite 的已应用序号仍然有效，
    // 若在断开时清空 seq，重连后从 1 重新开始的合法回源会被存储层误判为旧响应而丢弃。
    // 状态由调用方在消息生命周期结束时 releaseMessageState 回收，或随进程重启自然清空。
  }

  #startSlotTimer(subscriber) {
    if (subscriber.settled || subscriber.timer !== null) return;
    const timeoutMs = Number.isFinite(subscriber.timeoutMs) && subscriber.timeoutMs > 0
      ? subscriber.timeoutMs
      : this.getMessageTimeoutMs;
    subscriber.timer = setTimeout(() => {
      if (subscriber.settled) return;
      const flight = subscriber.flight;
      this.#settleSubscriber(subscriber, this.#unavailableResult(flight, 'timeout'));
      this.#afterSubscriberRemoved(flight, 'timeout');
    }, timeoutMs);
  }

  #completeFlightWithoutSlot(flight, reason) {
    if (flight.settled) return;
    flight.settled = true;
    if (this.#getMessageFlights.get(flight.key) === flight) this.#getMessageFlights.delete(flight.key);
    const result = this.#unavailableResult(flight, reason);
    for (const subscriber of [...flight.subscribers]) this.#settleSubscriber(subscriber, result);
    flight.subscribers.clear();
  }

  #pumpGetMessageQueue() {
    while (this.#getMessageActive < this.getMessageMaxInflight && this.#getMessageQueue.length > 0) {
      let index = -1;
      let bestRank = 2;
      let bestQueuedAt = Infinity;
      for (let i = 0; i < this.#getMessageQueue.length; i += 1) {
        const candidate = this.#getMessageQueue[i];
        if (candidate.settled || candidate.subscribers.size === 0) {
          index = i;
          bestRank = -1;
          break;
        }
        const rank = candidate.priority === 'foreground' ? 0 : 1;
        if (rank < bestRank || (rank === bestRank && candidate.queuedAt < bestQueuedAt)) {
          bestRank = rank;
          bestQueuedAt = candidate.queuedAt;
          index = i;
        }
      }
      if (index < 0) break;
      const flight = this.#getMessageQueue.splice(index, 1)[0];
      if (flight.settled || flight.subscribers.size === 0) continue;
      const entry = this.#entries.get(flight.colleagueId);
      const messageApi = entry && !entry.stopping ? entry.client?.im?.v1?.message : null;
      if (!messageApi || typeof messageApi.get !== 'function') {
        this.#completeFlightWithoutSlot(flight, !entry || entry.stopping ? 'not-connected' : 'unsupported');
        continue;
      }
      flight.state = 'running';
      flight.slotHeld = true;
      flight.generation = entry.generation;
      flight.client = entry.client;
      this.#getMessageActive += 1;
      for (const subscriber of flight.subscribers) this.#startSlotTimer(subscriber);
      this.#runGetMessageFlight(flight, entry, messageApi).catch((error) => {
        this.logger.warn?.(`[colleague-agent] 回源消息异常（${flight.colleagueId} / ${flight.messageId}）：${sanitizeText(error, entry?.appSecret ?? '')}`);
      });
    }
  }

  #classifyGetMessageError(flight, error, secret) {
    const base = {
      key: flight.key,
      colleagueId: flight.colleagueId,
      messageId: flight.messageId,
      seq: flight.seq,
    };
    const info = extractPlatformError(error);
    if (info) {
      const result = errorCodeMessageResult(base, info.code, info.msg);
      if (result.status === 'unavailable') {
        this.logger.warn?.(`[colleague-agent] 回源消息失败（${flight.colleagueId} / ${flight.messageId}）：${sanitizeText(error, secret)}`);
      }
      return result;
    }
    const message = sanitizeText(error, secret);
    this.logger.warn?.(`[colleague-agent] 回源消息失败（${flight.colleagueId} / ${flight.messageId}）：${message}`);
    return makeUnavailableResult(base, 'network-error', { message });
  }

  #passesRecheck(subscriber, result) {
    if (!subscriber.recheck) return true;
    try {
      return Boolean(subscriber.recheck(result));
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 回源结果复查失败（${subscriber.flight.colleagueId} / ${subscriber.flight.messageId}）：${sanitizeText(error)}`);
      return false;
    }
  }

  async #runGetMessageFlight(flight, entry, messageApi) {
    let raw = null;
    let error = null;
    try {
      raw = await messageApi.get({ path: { message_id: flight.messageId } }, { signal: flight.abortController.signal });
    } catch (caught) {
      error = caught;
    }
    this.#getMessageActive = Math.max(0, this.#getMessageActive - 1);
    flight.slotHeld = false;
    try {
      if (!flight.settled) {
        const currentEntry = this.#entries.get(flight.colleagueId);
        const current = this.#getMessageFlights.get(flight.key) === flight;
        const state = this.#messageStates.get(flight.key);
        let result;
        if (!current
          || !currentEntry
          || currentEntry.stopping
          || currentEntry.generation !== flight.generation
          || currentEntry.client !== flight.client) {
          result = this.#unavailableResult(flight, 'stale');
        } else if (error !== null) {
          result = this.#classifyGetMessageError(flight, error, entry?.appSecret ?? '');
        } else {
          result = classifyGetMessageResponse(raw, {
            key: flight.key,
            colleagueId: flight.colleagueId,
            messageId: flight.messageId,
            seq: flight.seq,
          });
        }
        if (result.reason !== 'stale' && state && flight.seq < state.appliedSeq) {
          result = this.#unavailableResult(flight, 'stale');
        } else if (result.reason !== 'stale' && state) {
          state.appliedSeq = Math.max(state.appliedSeq, flight.seq);
        }
        flight.settled = true;
        if (current) this.#getMessageFlights.delete(flight.key);
        for (const subscriber of [...flight.subscribers]) {
          if (subscriber.settled) continue;
          if (subscriber.signal?.aborted) {
            this.#settleSubscriber(subscriber, this.#unavailableResult(flight, 'cancelled'));
          } else if (subscriber.deadline !== null && subscriber.deadline <= Date.now()) {
            this.#settleSubscriber(subscriber, this.#unavailableResult(flight, 'deadline'));
          } else if (!this.#passesRecheck(subscriber, result)) {
            this.#settleSubscriber(subscriber, this.#unavailableResult(flight, 'stale'));
          } else {
            this.#settleSubscriber(subscriber, result);
          }
        }
        flight.subscribers.clear();
      }
    } catch (processingError) {
      this.logger.warn?.(`[colleague-agent] 处理回源结果失败（${flight.colleagueId} / ${flight.messageId}）：${sanitizeText(processingError, entry?.appSecret ?? '')}`);
      if (!flight.settled) {
        flight.settled = true;
        if (this.#getMessageFlights.get(flight.key) === flight) this.#getMessageFlights.delete(flight.key);
        const result = this.#unavailableResult(flight, 'internal-error');
        for (const subscriber of [...flight.subscribers]) this.#settleSubscriber(subscriber, result);
        flight.subscribers.clear();
      }
    } finally {
      try {
        this.#pumpGetMessageQueue();
      } catch (pumpError) {
        this.logger.warn?.(`[colleague-agent] 调度回源请求失败（${flight.colleagueId} / ${flight.messageId}）：${sanitizeText(pumpError, entry?.appSecret ?? '')}`);
      }
    }
  }

  async getMessage(colleagueId, messageId, {
    signal = null,
    timeoutMs = null,
    priority = 'foreground',
    deadline = null,
    recheck = null,
  } = {}) {
    const id = typeof messageId === 'string' ? messageId.trim() : '';
    if (id === '') throw new FeishuGatewayError('目标消息 message_id 为空', { outcome: 'failed' });
    const cid = typeof colleagueId === 'string' ? colleagueId : String(colleagueId ?? '');
    const key = this.#messageKey(cid, id);
    const base = { key, colleagueId: cid, messageId: id, seq: 0 };
    const normalizedPriority = normalizeGetMessagePriority(priority);
    const resolvedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : this.getMessageTimeoutMs;
    const resolvedDeadline = deadline instanceof Date ? deadline.getTime() : (Number.isFinite(deadline) ? Number(deadline) : null);
    if (signal?.aborted) return makeUnavailableResult(base, 'cancelled');
    if (resolvedDeadline !== null && resolvedDeadline <= Date.now()) return makeUnavailableResult(base, 'deadline');
    return await new Promise((resolve) => {
      let flight = this.#getMessageFlights.get(key);
      if (!flight || flight.settled) {
        const state = this.#messageState(key, cid);
        state.seq += 1;
        flight = {
          key,
          colleagueId: cid,
          messageId: id,
          seq: state.seq,
          priority: normalizedPriority,
          subscribers: new Set(),
          abortController: new AbortController(),
          state: 'queued',
          settled: false,
          slotHeld: false,
          generation: null,
          client: null,
          queuedAt: Date.now(),
        };
        this.#getMessageFlights.set(key, flight);
        this.#getMessageQueue.push(flight);
      } else if (normalizedPriority === 'foreground') {
        flight.priority = 'foreground';
      }
      const subscriber = {
        flight,
        priority: normalizedPriority,
        signal,
        timeoutMs: resolvedTimeout,
        deadline: resolvedDeadline,
        settled: false,
        timer: null,
        deadlineTimer: null,
        onAbort: null,
        recheck: typeof recheck === 'function' ? recheck : null,
        resolve,
      };
      flight.subscribers.add(subscriber);
      if (flight.state === 'running') this.#startSlotTimer(subscriber);
      if (signal) {
        subscriber.onAbort = () => {
          if (subscriber.settled) return;
          this.#settleSubscriber(subscriber, this.#unavailableResult(flight, 'cancelled'));
          this.#afterSubscriberRemoved(flight, 'cancelled');
        };
        signal.addEventListener('abort', subscriber.onAbort, { once: true });
      }
      if (resolvedDeadline !== null) {
        const delay = Math.max(0, resolvedDeadline - Date.now());
        subscriber.deadlineTimer = setTimeout(() => {
          if (subscriber.settled) return;
          this.#settleSubscriber(subscriber, this.#unavailableResult(flight, 'deadline'));
          this.#afterSubscriberRemoved(flight, 'deadline');
        }, delay);
      }
      this.#pumpGetMessageQueue();
    });
  }

  async createCleanupClient(colleague, appSecret) {
    if (!colleague || typeof colleague.feishu?.appId !== 'string' || colleague.feishu.appId === '') {
      throw new FeishuGatewayError('清理客户端缺少 App ID', { outcome: 'failed' });
    }
    if (typeof appSecret !== 'string' || appSecret.trim() === '') {
      throw new FeishuGatewayError('App Secret 未配置', { outcome: 'failed' });
    }
    const sdkDomain = colleague.feishu.brand === 'lark' ? this.sdk.Domain.Lark : this.sdk.Domain.Feishu;
    const loggerLevel = this.sdk.LoggerLevel?.warn;
    const client = new this.sdk.Client({
      appId: colleague.feishu.appId,
      appSecret,
      domain: sdkDomain,
      ...(loggerLevel === undefined ? {} : { loggerLevel }),
    });
    const assertOk = (response, label) => {
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`${label}（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
    };
    return {
      async updateCard(messageId, card) {
        if (typeof messageId !== 'string' || messageId.trim() === '') {
          throw new FeishuGatewayError('待更新的卡片消息 ID 为空', { outcome: 'failed' });
        }
        let response;
        try {
          response = await client.im.v1.message.patch({ path: { message_id: messageId }, data: { content: serializeCard(card) } });
        } catch (error) {
          throw new FeishuGatewayError(`清理客户端更新卡片失败：${sanitizeText(error, appSecret)}`, { outcome: 'unknown', cause: error });
        }
        assertOk(response, '清理客户端更新卡片失败');
        return { messageId };
      },
      async closeStreaming(cardId, sequence) {
        if (typeof cardId !== 'string' || cardId.trim() === '') {
          throw new FeishuGatewayError('待关闭的卡片实体 ID 为空', { outcome: 'failed' });
        }
        if (!Number.isInteger(sequence) || sequence < 1) {
          throw new FeishuGatewayError('卡片实体更新序号无效', { outcome: 'failed' });
        }
        let response;
        try {
          response = await client.cardkit.v1.card.settings({
            path: { card_id: cardId },
            data: { settings: JSON.stringify({ config: { streaming_mode: false } }), sequence },
          });
        } catch (error) {
          throw new FeishuGatewayError(`清理客户端关闭流式失败：${sanitizeText(error, appSecret)}`, { outcome: 'unknown', cause: error });
        }
        assertOk(response, '清理客户端关闭流式失败');
        return { cardId };
      },
      async removeReaction(messageId, reactionId) {
        if (typeof messageId !== 'string' || messageId.trim() === '' || typeof reactionId !== 'string' || reactionId.trim() === '') {
          throw new FeishuGatewayError('删除表情回复的参数不完整', { outcome: 'failed' });
        }
        let response;
        try {
          response = await client.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } });
        } catch (error) {
          throw new FeishuGatewayError(`清理客户端删除表情失败：${sanitizeText(error, appSecret)}`, { outcome: 'unknown', cause: error });
        }
        assertOk(response, '清理客户端删除表情失败');
        return { removed: true };
      },
    };
  }

  async isInChat(colleagueId, chatId) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      const error = new FeishuGatewayError('目标会话 chat_id 为空', { outcome: 'failed' });
      error.protocol = true;
      throw error;
    }
    let response;
    try {
      response = await entry.client.im.v1.chatMembers.isInChat({ path: { chat_id: chatId } });
    } catch (error) {
      throw new FeishuGatewayError(`查询机器人在群状态失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
    if (!response || (response.code !== undefined && response.code !== 0)) {
      const code = response?.code ?? 'unknown';
      const error = new FeishuGatewayError(`查询机器人在群状态失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
        outcome: 'failed',
        code: typeof code === 'number' ? code : null,
      });
      error.protocol = true;
      throw error;
    }
    const inChat = response.data?.is_in_chat;
    if (typeof inChat !== 'boolean') {
      const error = new FeishuGatewayError('查询机器人在群状态失败：响应缺少 is_in_chat', { outcome: 'failed' });
      error.protocol = true;
      throw error;
    }
    return inChat;
  }

  async getChatInfo(colleagueId, chatId, { peerOpenId = '' } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      throw new FeishuGatewayError('目标会话 chat_id 为空', { outcome: 'failed' });
    }
    let response;
    try {
      response = await entry.client.im.v1.chat.get({ path: { chat_id: chatId } });
    } catch (error) {
      throw new FeishuGatewayError(`读取会话信息失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
    if (!response || (response.code !== undefined && response.code !== 0)) {
      const code = response?.code ?? 'unknown';
      throw new FeishuGatewayError(`读取会话信息失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
        outcome: 'failed',
        code: typeof code === 'number' ? code : null,
      });
    }
    const data = response.data ?? {};
    const chatMode = typeof data.chat_mode === 'string' ? data.chat_mode : '';
    const groupMessageType = typeof data.group_message_type === 'string' ? data.group_message_type : '';
    let name = typeof data.name === 'string' ? data.name.trim() : '';
    if (name === '' && chatMode === 'p2p' && typeof peerOpenId === 'string' && peerOpenId.trim() !== '') {
      name = await this.getUserDisplayName(colleagueId, peerOpenId.trim());
    }
    return { name, chatMode, groupMessageType };
  }

  async getUserDisplayName(colleagueId, openId) {
    const id = typeof openId === 'string' ? openId.trim() : '';
    if (!/^ou_[A-Za-z0-9_-]+$/.test(id)) return '';
    let entry;
    try {
      entry = this.#requireEntry(colleagueId);
    } catch {
      return '';
    }
    const cacheKey = `${colleagueId}:${id}`;
    const cached = this.#userNames.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.name;
    const getUser = entry.client?.contact?.v3?.user?.get;
    if (typeof getUser !== 'function') return '';
    let name = '';
    try {
      const response = await getUser({
        path: { user_id: id },
        params: { user_id_type: 'open_id' },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        this.logger.info?.(`[colleague-agent] 读取用户显示名失败（已忽略）：${colleagueId} / ${id} / code ${response?.code ?? 'unknown'}`);
      } else {
        const user = response.data?.user ?? {};
        name = typeof user.name === 'string' && user.name.trim() !== ''
          ? user.name.trim()
          : (typeof user.nickname === 'string' ? user.nickname.trim() : '');
      }
    } catch (error) {
      this.logger.info?.(`[colleague-agent] 读取用户显示名失败（已忽略）：${colleagueId} / ${sanitizeText(error, entry.appSecret)}`);
    }
    this.#userNames.set(cacheKey, {
      name,
      expiresAt: Date.now() + (name === '' ? USER_NAME_FAILURE_TTL_MS : USER_NAME_CACHE_TTL_MS),
    });
    return name;
  }
}
