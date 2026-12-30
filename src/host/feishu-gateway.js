import * as defaultSdk from '@larksuiteoapi/node-sdk';
import { createReadStream } from 'node:fs';

const DEFAULT_CONNECT_TIMEOUT_MS = 20000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const MAX_TEXT_LENGTH = 4000;

export class FeishuGatewayError extends Error {
  constructor(message, { outcome = 'failed', code = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'FeishuGatewayError';
    this.outcome = outcome;
    this.code = code;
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
    updatedAt: new Date().toISOString(),
  };
}

export class FeishuGateway {
  #entries = new Map();
  #statuses = new Map();
  #nextGeneration = 0;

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
  }

  getStatus(colleagueId) {
    const status = this.#statuses.get(colleagueId);
    return status ? { ...status } : emptyStatus();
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
    };
    this.#entries.set(colleague.id, entry);
    this.#setStatus(colleague.id, {
      state: 'connecting',
      error: null,
      botName: null,
      botOpenId: null,
      appId: colleague.feishu.appId,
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
      if (entry.stopping || this.#entries.get(colleague.id)?.generation !== generation) return;
      try {
        await callback();
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 事件处理失败（${colleague.id}）：${sanitizeText(error, appSecret)}`);
      }
    };

    const failConnection = (error) => {
      if (entry.stopping || this.#entries.get(colleague.id)?.generation !== generation) return;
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
          if (entry.stopping || this.#entries.get(colleague.id)?.generation !== generation) return;
          this.#setStatus(colleague.id, { state: 'connected', error: null });
          settleReady();
        },
        onError: (error) => failConnection(error),
        onReconnecting: () => {
          if (entry.stopping || this.#entries.get(colleague.id)?.generation !== generation) return;
          this.#setStatus(colleague.id, { state: 'reconnecting', error: null });
        },
        onReconnected: () => {
          if (entry.stopping || this.#entries.get(colleague.id)?.generation !== generation) return;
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
      if (entry.stopping || this.#entries.get(colleague.id)?.generation !== generation) {
        throw new FeishuGatewayError('连接在就绪前被停止');
      }
      this.logger.info?.(`[colleague-agent] 长连接已就绪：${colleague.id}（${verified.name ?? '未命名机器人'}）`);
      return this.getStatus(colleague.id);
    } catch (error) {
      if (entry.stopping || this.#entries.get(colleague.id)?.generation !== generation) {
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
    const current = this.#statuses.get(colleagueId);
    if (current) {
      this.#setStatus(colleagueId, { state: 'stopped', error: null });
    }
  }

  async stopAll() {
    const ids = [...new Set([...this.#entries.keys(), ...this.#statuses.keys()])];
    await Promise.allSettled(ids.map((id) => this.disconnect(id)));
  }

  #requireEntry(colleagueId) {
    const entry = this.#entries.get(colleagueId);
    if (!entry || !entry.client) {
      throw new FeishuGatewayError('机器人尚未连接', { outcome: 'failed' });
    }
    return entry;
  }

  async replyText(colleagueId, replyToMessageId, text, { replyInThread = false } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') {
      throw new FeishuGatewayError('回复目标 message_id 为空', { outcome: 'failed' });
    }
    if (typeof text !== 'string' || text.trim() === '') {
      throw new FeishuGatewayError('回复内容为空', { outcome: 'failed' });
    }
    if (text.length > MAX_TEXT_LENGTH) {
      throw new FeishuGatewayError(`回复内容超过 ${MAX_TEXT_LENGTH} 个字符`, { outcome: 'failed' });
    }
    try {
      const response = await entry.client.im.v1.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          msg_type: 'text',
          content: JSON.stringify({ text }),
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`发送消息失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const providerMessageId = response.data?.message_id ?? null;
      if (!providerMessageId) {
        throw new FeishuGatewayError('飞书已响应，但未返回回复的 message_id', { outcome: 'unknown' });
      }
      return { providerMessageId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`发送消息失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async replyCard(colleagueId, replyToMessageId, card, { replyInThread = false } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') {
      throw new FeishuGatewayError('回复目标 message_id 为空', { outcome: 'failed' });
    }
    const content = serializeCard(card);
    try {
      const response = await entry.client.im.v1.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          msg_type: 'interactive',
          content,
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`发送卡片失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const providerMessageId = response.data?.message_id ?? null;
      if (!providerMessageId) {
        throw new FeishuGatewayError('飞书已响应，但未返回卡片消息的 message_id', { outcome: 'unknown' });
      }
      return { providerMessageId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`发送卡片失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async updateCard(colleagueId, messageId, card) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      throw new FeishuGatewayError('待更新的卡片消息 ID 为空', { outcome: 'failed' });
    }
    const content = serializeCard(card);
    try {
      const response = await entry.client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`更新卡片失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      return { messageId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`更新卡片失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async createCardEntity(colleagueId, card) {
    const entry = this.#requireEntry(colleagueId);
    const cardkit = entry.client?.cardkit?.v1;
    if (!cardkit?.card?.create) {
      throw new FeishuGatewayError('飞书 SDK 缺少 CardKit 能力', { outcome: 'failed' });
    }
    const data = serializeCard(card);
    try {
      const response = await cardkit.card.create({ data: { type: 'card_json', data } });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`创建卡片实体失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const cardId = response.data?.card_id;
      if (!cardId) throw new FeishuGatewayError('飞书已响应，但未返回卡片实体 ID', { outcome: 'unknown' });
      return { cardId: String(cardId) };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`创建卡片实体失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async replyCardEntity(colleagueId, replyToMessageId, cardId, { replyInThread = false } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') {
      throw new FeishuGatewayError('回复目标 message_id 为空', { outcome: 'failed' });
    }
    if (typeof cardId !== 'string' || cardId.trim() === '') {
      throw new FeishuGatewayError('回复目标 card_id 为空', { outcome: 'failed' });
    }
    try {
      const response = await entry.client.im.v1.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          msg_type: 'interactive',
          content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`发送卡片失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const providerMessageId = response.data?.message_id ?? null;
      if (!providerMessageId) {
        throw new FeishuGatewayError('飞书已响应，但未返回卡片消息的 message_id', { outcome: 'unknown' });
      }
      return { providerMessageId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`发送卡片失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async updateCardEntity(colleagueId, cardId, card, sequence) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof cardId !== 'string' || cardId.trim() === '') {
      throw new FeishuGatewayError('待更新的卡片实体 ID 为空', { outcome: 'failed' });
    }
    if (!Number.isInteger(sequence) || sequence < 1) {
      throw new FeishuGatewayError('卡片实体更新序号无效', { outcome: 'failed' });
    }
    const data = serializeCard(card);
    try {
      const response = await entry.client.cardkit.v1.card.update({
        path: { card_id: cardId },
        data: { card: { type: 'card_json', data }, sequence },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`更新卡片实体失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      return { cardId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`更新卡片实体失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async updateCardElementContent(colleagueId, cardId, elementId, content, sequence) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof cardId !== 'string' || cardId.trim() === '') {
      throw new FeishuGatewayError('待更新的卡片实体 ID 为空', { outcome: 'failed' });
    }
    if (typeof elementId !== 'string' || elementId.trim() === '') {
      throw new FeishuGatewayError('待更新的卡片组件 ID 为空', { outcome: 'failed' });
    }
    if (!Number.isInteger(sequence) || sequence < 1) {
      throw new FeishuGatewayError('卡片实体更新序号无效', { outcome: 'failed' });
    }
    if (typeof content !== 'string' || content.length === 0) {
      throw new FeishuGatewayError('卡片组件文本为空', { outcome: 'failed' });
    }
    try {
      const response = await entry.client.cardkit.v1.cardElement.content({
        path: { card_id: cardId, element_id: elementId },
        data: { content, sequence },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`流式更新卡片文本失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      return { cardId, elementId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`流式更新卡片文本失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async updateCardSettings(colleagueId, cardId, settings, sequence) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof cardId !== 'string' || cardId.trim() === '') {
      throw new FeishuGatewayError('待更新的卡片实体 ID 为空', { outcome: 'failed' });
    }
    if (!Number.isInteger(sequence) || sequence < 1) {
      throw new FeishuGatewayError('卡片实体更新序号无效', { outcome: 'failed' });
    }
    let serialized;
    try {
      serialized = JSON.stringify(settings);
    } catch {
      throw new FeishuGatewayError('卡片配置无法序列化', { outcome: 'failed' });
    }
    try {
      const response = await entry.client.cardkit.v1.card.settings({
        path: { card_id: cardId },
        data: { settings: serialized, sequence },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`更新卡片实体配置失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      return { cardId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`更新卡片实体配置失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async addReaction(colleagueId, messageId, emojiType = 'OnIt') {
    const entry = this.#requireEntry(colleagueId);
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      throw new FeishuGatewayError('消息 ID 为空', { outcome: 'failed' });
    }
    if (typeof emojiType !== 'string' || emojiType.trim() === '') {
      throw new FeishuGatewayError('表情类型为空', { outcome: 'failed' });
    }
    try {
      const response = await entry.client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`添加表情回复失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const reactionId = response.data?.reaction_id ?? null;
      if (!reactionId) {
        throw new FeishuGatewayError('飞书未返回表情回复 ID', { outcome: 'unknown' });
      }
      return { reactionId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`添加表情回复失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async removeReaction(colleagueId, messageId, reactionId) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof messageId !== 'string' || messageId.trim() === '' || typeof reactionId !== 'string' || reactionId.trim() === '') {
      throw new FeishuGatewayError('删除表情回复的参数不完整', { outcome: 'failed' });
    }
    try {
      const response = await entry.client.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`删除表情回复失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      return { removed: true };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`删除表情回复失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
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

  async replyMedia(colleagueId, replyToMessageId, { msgType, content } = {}, { replyInThread = false } = {}) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof replyToMessageId !== 'string' || replyToMessageId.trim() === '') {
      throw new FeishuGatewayError('回复目标 message_id 为空', { outcome: 'failed' });
    }
    if (!['image', 'file', 'media'].includes(msgType)) {
      throw new FeishuGatewayError('不支持的媒体消息类型', { outcome: 'failed' });
    }
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      throw new FeishuGatewayError('媒体消息内容应为对象', { outcome: 'failed' });
    }
    try {
      const response = await entry.client.im.v1.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          msg_type: msgType,
          content: JSON.stringify(content),
          ...(replyInThread ? { reply_in_thread: true } : {}),
        },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`发送${msgType === 'image' ? '图片' : (msgType === 'media' ? '视频' : '文件')}失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const providerMessageId = response.data?.message_id ?? null;
      if (!providerMessageId) {
        throw new FeishuGatewayError('飞书已响应，但未返回消息的 message_id', { outcome: 'unknown' });
      }
      return { providerMessageId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`发送媒体消息失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async sendText(colleagueId, chatId, text) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      throw new FeishuGatewayError('目标群 chat_id 为空', { outcome: 'failed' });
    }
    if (typeof text !== 'string' || text.trim() === '') {
      throw new FeishuGatewayError('消息内容为空', { outcome: 'failed' });
    }
    if (text.length > MAX_TEXT_LENGTH) {
      throw new FeishuGatewayError(`消息内容超过 ${MAX_TEXT_LENGTH} 个字符`, { outcome: 'failed' });
    }
    try {
      const response = await entry.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`发送消息失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const providerMessageId = response.data?.message_id ?? null;
      if (!providerMessageId) {
        throw new FeishuGatewayError('飞书已响应，但未返回消息的 message_id', { outcome: 'unknown' });
      }
      return { providerMessageId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`发送消息失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
  }

  async sendCard(colleagueId, chatId, card) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      throw new FeishuGatewayError('目标群 chat_id 为空', { outcome: 'failed' });
    }
    const content = serializeCard(card);
    try {
      const response = await entry.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content,
        },
      });
      if (!response || (response.code !== undefined && response.code !== 0)) {
        const code = response?.code ?? 'unknown';
        throw new FeishuGatewayError(`发送卡片失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
          outcome: 'failed',
          code: typeof code === 'number' ? code : null,
        });
      }
      const providerMessageId = response.data?.message_id ?? null;
      if (!providerMessageId) {
        throw new FeishuGatewayError('飞书已响应，但未返回卡片消息的 message_id', { outcome: 'unknown' });
      }
      return { providerMessageId };
    } catch (error) {
      if (error instanceof FeishuGatewayError) throw error;
      throw new FeishuGatewayError(`发送卡片失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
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

  async getMessage(colleagueId, messageId) {
    const entry = this.#requireEntry(colleagueId);
    if (typeof messageId !== 'string' || messageId.trim() === '') {
      throw new FeishuGatewayError('目标消息 message_id 为空', { outcome: 'failed' });
    }
    let response;
    try {
      response = await entry.client.im.v1.message.get({ path: { message_id: messageId.trim() } });
    } catch (error) {
      throw new FeishuGatewayError(`回源消息失败：${sanitizeText(error, entry.appSecret)}`, {
        outcome: 'unknown',
        cause: error,
      });
    }
    if (!response || (response.code !== undefined && response.code !== 0)) {
      const code = response?.code ?? 'unknown';
      throw new FeishuGatewayError(`回源消息失败（code ${code}）：${response?.msg ?? '飞书未返回说明'}`, {
        outcome: 'failed',
        code: typeof code === 'number' ? code : null,
      });
    }
    const items = Array.isArray(response.data?.items)
      ? response.data.items
      : (response.data?.message ? [response.data.message] : []);
    const item = items[0] ?? null;
    if (!item) return { found: false, deleted: true, item: null };
    const deleted = item.deleted === true || item.msg_type === 'deleted';
    return { found: true, deleted, item };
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
      try {
        const userResponse = await entry.client.contact.v3.user.get({
          path: { user_id: peerOpenId.trim() },
          params: { user_id_type: 'open_id' },
        });
        if (userResponse && (userResponse.code === undefined || userResponse.code === 0)) {
          const user = userResponse.data?.user ?? {};
          const displayName = typeof user.name === 'string' && user.name.trim() !== ''
            ? user.name.trim()
            : (typeof user.nickname === 'string' ? user.nickname.trim() : '');
          if (displayName !== '') name = displayName;
        }
      } catch (error) {
        this.logger.info?.(`[colleague-agent] 读取私聊对象名称失败（已忽略）：${sanitizeText(error, entry.appSecret)}`);
      }
    }
    return { name, chatMode, groupMessageType };
  }
}
