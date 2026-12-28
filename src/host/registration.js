import QRCode from 'qrcode';
import { registerApp as defaultRegisterApp } from '@larksuiteoapi/node-sdk';
import { APP_ID_PATTERN, ConfigValidationError } from '../shared/config.js';

const ACTIVE_STATES = new Set([
  'starting',
  'qr_ready',
  'polling',
  'slow_down',
  'domain_switched',
  'saving',
]);
const POLLING_STATES = new Set(['polling', 'slow_down', 'domain_switched']);
const ACCOUNTS_DOMAINS = Object.freeze({
  feishu: 'accounts.feishu.cn',
  lark: 'accounts.larksuite.com',
});
const NETWORK_ERROR_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_NETWORK',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

// 收发群消息、撤回/历史读取，以及收发图片和文件所需的最小权限集。
export const REGISTRATION_SCOPES = Object.freeze([
  'im:message.group_msg',
  'im:message:readonly',
  'im:message:send_as_bot',
  'im:resource',
]);

export const REGISTRATION_EVENTS = Object.freeze([
  'im.message.receive_v1',
  'im.message.recalled_v1',
  'im.chat.member.bot.added_v1',
  'im.chat.member.bot.deleted_v1',
]);

export const REGISTRATION_CALLBACKS = Object.freeze(['card.action.trigger']);

const ERROR_MESSAGES = Object.freeze({
  expired: '二维码已过期，请重新获取。',
  access_denied: '飞书创建授权被拒绝或取消。',
  qr_render_failed: '二维码生成失败，请重试。',
  network_failed: '无法连接飞书扫码创建服务，请检查网络或代理后重试。',
  save_failed: '机器人已创建，但保存本地配置失败；请在飞书开放平台核对应用后重试。',
  registration_failed: '创建机器人失败，请稍后重试或在飞书开放平台手动创建。',
});

function emptySnapshot() {
  return {
    attemptId: null,
    state: 'idle',
    brand: null,
    qrSvg: null,
    expiresAt: null,
    remainingSeconds: null,
    error: null,
    colleagueId: null,
    appId: null,
    label: null,
  };
}

function errorInfo(code) {
  const normalized = code === 'expired_token'
    ? 'expired'
    : (NETWORK_ERROR_CODES.has(code) ? 'network_failed' : code);
  const message = ERROR_MESSAGES[normalized] ?? ERROR_MESSAGES.registration_failed;
  return { code: normalized in ERROR_MESSAGES ? normalized : 'registration_failed', message };
}

function safeErrorDetail(error) {
  let text = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? '');
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  text = text.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function isActive(state) {
  return ACTIVE_STATES.has(state);
}

function assertUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new TypeError('飞书返回的二维码 URL 无效');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError('飞书返回的二维码 URL 无效');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError('飞书返回的二维码 URL 协议无效');
  }
  return value;
}

function assertExpireIn(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new TypeError('飞书返回的二维码有效期无效');
  }
  return seconds;
}

export async function renderQrSvg(url) {
  const svg = await QRCode.toString(url, {
    type: 'svg',
    margin: 1,
    width: 240,
    errorCorrectionLevel: 'M',
  });
  if (typeof svg !== 'string' || !svg.includes('<svg')) {
    throw new Error('二维码生成结果无效');
  }
  return svg;
}

export class RegistrationManager {
  #active = null;
  #snapshot = emptySnapshot();
  #sequence = 0;
  #disposed = false;

  constructor({
    registerApp = defaultRegisterApp,
    renderQr = renderQrSvg,
    onCompleted = async () => ({}),
    logger = console,
    now = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    if (typeof registerApp !== 'function') throw new TypeError('registerApp 应为函数');
    if (typeof renderQr !== 'function') throw new TypeError('renderQr 应为函数');
    if (typeof onCompleted !== 'function') throw new TypeError('onCompleted 应为函数');
    this.registerApp = registerApp;
    this.renderQr = renderQr;
    this.onCompleted = onCompleted;
    this.logger = logger;
    this.now = now;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
  }

  start({ brand = 'feishu' } = {}) {
    if (this.#disposed) throw new Error('注册流程已停止');
    if (brand !== 'feishu' && brand !== 'lark') {
      throw new ConfigValidationError('brand', '只能是 feishu 或 lark');
    }
    if (this.#active) this.cancel();
    const attemptId = `qr-${++this.#sequence}`;
    const run = {
      attemptId,
      brand,
      controller: new AbortController(),
      expiryTimer: null,
      expiresAt: null,
      qrUrl: null,
      settled: false,
    };
    this.#active = run;
    this.#snapshot = {
      ...emptySnapshot(),
      attemptId,
      state: 'starting',
      brand,
    };
    const options = {
      domain: ACCOUNTS_DOMAINS[brand],
      larkDomain: ACCOUNTS_DOMAINS.lark,
      source: 'dsh-colleague-agent',
      createOnly: true,
      signal: run.controller.signal,
      appPreset: {
        name: '{user} 的 AI 同事',
        desc: '由 DeepSeek Harness 创建，用来在群聊里协助团队的 AI 同事。',
      },
      addons: {
        preset: false,
        scopes: { tenant: [...REGISTRATION_SCOPES] },
        events: { items: { tenant: [...REGISTRATION_EVENTS] } },
        callbacks: { items: [...REGISTRATION_CALLBACKS] },
      },
      onQRCodeReady: (info) => {
        if (!this.#isCurrent(run) || run.settled || run.controller.signal.aborted
          || this.#snapshot.state === 'saving') return;
        try {
          const url = assertUrl(info?.url);
          const seconds = assertExpireIn(info?.expireIn);
          run.qrUrl = url;
          run.expiresAt = this.now() + seconds * 1000;
          this.#snapshot = {
            ...this.#snapshot,
            expiresAt: run.expiresAt,
            remainingSeconds: Math.ceil(seconds),
          };
          this.#scheduleExpiry(run, seconds);
          const serial = (run.qrSerial = (run.qrSerial ?? 0) + 1);
          void Promise.resolve()
            .then(() => this.renderQr(url))
            .then((svg) => {
              if (!this.#isCurrent(run) || run.settled || run.qrSerial !== serial) return;
              if (!['starting', 'qr_ready', 'polling', 'slow_down', 'domain_switched'].includes(this.#snapshot.state)) return;
              if (typeof svg !== 'string' || !svg.includes('<svg')) {
                throw new Error('二维码生成结果无效');
              }
              this.#snapshot = {
                ...this.#snapshot,
                state: 'qr_ready',
                qrSvg: svg,
                remainingSeconds: this.#remainingSeconds(run),
                error: null,
              };
            })
            .catch(() => {
              if (!this.#isCurrent(run) || run.settled) return;
              this.#finish(run, 'error', { error: errorInfo('qr_render_failed') });
              run.controller.abort();
            });
        } catch {
          if (!this.#isCurrent(run) || run.settled) return;
          this.#finish(run, 'error', { error: errorInfo('registration_failed') });
          run.controller.abort();
        }
      },
      onStatusChange: (info) => {
        if (!this.#isCurrent(run) || run.settled) return;
        if (!POLLING_STATES.has(info?.status)) return;
        if (!isActive(this.#snapshot.state) || this.#snapshot.state === 'saving') return;
        this.#snapshot = {
          ...this.#snapshot,
          state: info.status,
          remainingSeconds: this.#remainingSeconds(run),
        };
      },
    };
    let registration;
    try {
      registration = Promise.resolve(this.registerApp(options));
    } catch (error) {
      registration = Promise.reject(error);
    }
    void registration.then(
      (result) => this.#handleSuccess(run, result),
      (error) => this.#handleFailure(run, error),
    );
    return this.status();
  }

  status() {
    this.#expireIfNeeded();
    const snapshot = { ...this.#snapshot };
    if (snapshot.error) snapshot.error = { ...snapshot.error };
    if (this.#active && isActive(snapshot.state)) {
      snapshot.remainingSeconds = this.#remainingSeconds(this.#active);
    }
    return snapshot;
  }

  cancel() {
    const run = this.#active;
    if (!run || run.settled) return this.status();
    this.#finish(run, 'cancelled', { error: null });
    run.controller.abort();
    return this.status();
  }

  dispose() {
    if (this.#disposed) return;
    this.cancel();
    this.#disposed = true;
  }

  #isCurrent(run) {
    return this.#active === run;
  }

  #remainingSeconds(run) {
    if (run?.expiresAt === null || run?.expiresAt === undefined) return null;
    return Math.max(0, Math.ceil((run.expiresAt - this.now()) / 1000));
  }

  #clearExpiryTimer(run) {
    if (run.expiryTimer !== null) {
      this.clearTimeoutFn(run.expiryTimer);
      run.expiryTimer = null;
    }
  }

  #scheduleExpiry(run, seconds) {
    this.#clearExpiryTimer(run);
    run.expiryTimer = this.setTimeoutFn(() => {
      if (!this.#isCurrent(run) || run.settled) return;
      this.#finish(run, 'expired', { error: errorInfo('expired') });
      run.controller.abort();
    }, Math.max(0, Math.round(seconds * 1000)));
    run.expiryTimer?.unref?.();
  }

  #expireIfNeeded() {
    const run = this.#active;
    if (!run || run.settled || run.expiresAt === null) return;
    if (this.now() >= run.expiresAt) {
      this.#finish(run, 'expired', { error: errorInfo('expired') });
      run.controller.abort();
    }
  }

  #finish(run, state, extra = {}) {
    if (run.settled) return;
    run.settled = true;
    this.#clearExpiryTimer(run);
    if (this.#active === run) this.#active = null;
    this.#snapshot = {
      ...this.#snapshot,
      ...extra,
      state,
      qrSvg: null,
      expiresAt: null,
      remainingSeconds: null,
    };
  }

  async #handleSuccess(run, result) {
    if (!this.#isCurrent(run) || run.settled || run.controller.signal.aborted) return;
    const appId = typeof result?.client_id === 'string' ? result.client_id.trim() : '';
    const appSecret = typeof result?.client_secret === 'string' ? result.client_secret.trim() : '';
    if (!APP_ID_PATTERN.test(appId) || appSecret === '') {
      this.logger.warn?.('[colleague-agent] 扫码创建返回的应用凭据不完整');
      this.#finish(run, 'error', { error: errorInfo('registration_failed') });
      return;
    }
    this.#clearExpiryTimer(run);
    this.#snapshot = {
      ...this.#snapshot,
      state: 'saving',
      qrSvg: null,
      expiresAt: null,
      remainingSeconds: null,
      appId,
      error: null,
    };
    const tenantBrand = result?.user_info?.tenant_brand;
    const brand = tenantBrand === 'feishu' || tenantBrand === 'lark' ? tenantBrand : run.brand;
    let completed;
    try {
      completed = await this.onCompleted({ appId, appSecret, brand });
    } catch {
      if (!this.#isCurrent(run) || run.settled) return;
      this.#finish(run, 'error', { error: errorInfo('save_failed') });
      return;
    }
    if (!this.#isCurrent(run) || run.settled) return;
    const colleagueId = typeof completed?.colleagueId === 'string' ? completed.colleagueId : null;
    const label = typeof completed?.label === 'string' ? completed.label : null;
    if (!colleagueId) {
      this.#finish(run, 'error', { error: errorInfo('save_failed') });
      return;
    }
    this.#finish(run, 'succeeded', {
      colleagueId,
      label,
      appId,
      brand: completed?.brand === 'lark' ? 'lark' : brand,
      error: null,
    });
  }

  #handleFailure(run, error) {
    if (!this.#isCurrent(run) || run.settled) return;
    const code = typeof error?.code === 'string' ? error.code : '';
    if (code === 'abort') {
      this.#finish(run, 'cancelled', { error: null });
      return;
    }
    if (run.controller.signal.aborted) return;
    const info = errorInfo(code);
    this.logger.warn?.(`[colleague-agent] 扫码创建失败（${info.code}${code ? ` / ${code}` : ''}）：${safeErrorDetail(error)}`);
    const state = info.code === 'expired' ? 'expired' : 'error';
    this.#finish(run, state, { error: info });
  }
}
