import QRCode from 'qrcode';
import { registerApp as defaultRegisterApp } from '@larksuiteoapi/node-sdk';
import { APP_ID_PATTERN, ConfigValidationError } from '../shared/config.js';
import { createTranslator, currentLocale, registerTranslations } from './i18n.js';
import { REGISTRATION_SCOPES } from './permissions.js';

export { REGISTRATION_SCOPES } from './permissions.js';

const ACTIVE_STATES = new Set([
  'starting',
  'qr_ready',
  'polling',
  'slow_down',
  'domain_switched',
  'saving',
]);
const POLLING_STATES = new Set(['polling', 'slow_down', 'domain_switched']);
const QR_VISIBLE_STATES = new Set(['qr_ready', 'polling', 'slow_down', 'domain_switched']);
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

export const REGISTRATION_EVENTS = Object.freeze([
  'im.message.receive_v1',
  'im.message.recalled_v1',
  'im.chat.member.bot.added_v1',
  'im.chat.member.bot.deleted_v1',
  'im.chat.updated_v1',
]);

export const REGISTRATION_CALLBACKS = Object.freeze(['card.action.trigger']);

const REGISTRATION_ERROR_MESSAGES = Object.freeze({
  create: Object.freeze({
    expired: {
      zh: '二维码已过期，请重新获取。',
      en: 'The QR code has expired. Please get a new one.',
    },
    access_denied: {
      zh: '飞书创建授权被拒绝或取消。',
      en: 'The authorization to create the app in Feishu was denied or cancelled.',
    },
    qr_render_failed: {
      zh: '二维码生成失败，请重试。',
      en: 'Failed to generate the QR code. Please try again.',
    },
    network_failed: {
      zh: '无法连接飞书扫码创建服务，请检查网络或代理后重试。',
      en: 'Unable to connect to the Feishu QR code app creation service. Check your network or proxy and try again.',
    },
    save_failed: {
      zh: '机器人已创建，但保存本地配置失败；请在飞书开放平台核对应用后重试。',
      en: 'The bot was created, but saving the local configuration failed. Verify the app in the Feishu Open Platform and try again.',
    },
    app_exists: {
      zh: '该应用已在同事列表中，请在对应同事卡片上点击“补齐权限”，无需重复添加。',
      en: 'This app is already in your colleague list. Click “Add permissions” on its colleague card; you do not need to add it again.',
    },
    registration_failed: {
      zh: '创建机器人失败，请稍后重试或在飞书开放平台手动创建。',
      en: 'Failed to create the bot. Please try again later or create it manually in the Feishu Open Platform.',
    },
  }),
  update: Object.freeze({
    expired: {
      zh: '二维码已过期，请重新获取。',
      en: 'The QR code has expired. Please get a new one.',
    },
    access_denied: {
      zh: '飞书权限补齐授权被拒绝或取消。',
      en: 'The authorization to add permissions in Feishu was denied or cancelled.',
    },
    qr_render_failed: {
      zh: '二维码生成失败，请重试。',
      en: 'Failed to generate the QR code. Please try again.',
    },
    network_failed: {
      zh: '无法连接飞书扫码服务，请检查网络或代理后重试。',
      en: 'Unable to connect to the Feishu QR code service. Check your network or proxy and try again.',
    },
    save_failed: {
      zh: '扫码已确认，但保存本地配置失败；请稍后在飞书开放平台核对应用并重试。',
      en: 'The scan was confirmed, but saving the local configuration failed. Verify the app in the Feishu Open Platform and try again later.',
    },
    registration_failed: {
      zh: '补齐权限失败，请稍后重试或在飞书开放平台手动调整。',
      en: 'Failed to add permissions. Please try again later or adjust them manually in the Feishu Open Platform.',
    },
  }),
});

registerTranslations('registration', Object.fromEntries(
  Object.entries(REGISTRATION_ERROR_MESSAGES).flatMap(([mode, messages]) => (
    Object.entries(messages).map(([code, message]) => [`${mode}.${code}`, message])
  )),
));

const t = createTranslator('registration');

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
    mode: null,
  };
}

export function registrationErrorInfo(code, mode = 'create', locale = currentLocale()) {
  const normalizedMode = mode === 'update' ? 'update' : 'create';
  const normalized = code === 'expired_token'
    ? 'expired'
    : (NETWORK_ERROR_CODES.has(code) ? 'network_failed' : code);
  const messages = REGISTRATION_ERROR_MESSAGES[normalizedMode];
  const errorCode = typeof normalized === 'string' && Object.hasOwn(messages, normalized)
    ? normalized
    : 'registration_failed';
  return {
    code: errorCode,
    message: t(`${normalizedMode}.${errorCode}`, {}, locale),
  };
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

  start({ brand = 'feishu', target = null } = {}) {
    if (this.#disposed) throw new Error('注册流程已停止');
    if (brand !== 'feishu' && brand !== 'lark') {
      throw new ConfigValidationError('brand', '只能是 feishu 或 lark');
    }
    let updateTarget = null;
    if (target !== null && target !== undefined) {
      if (typeof target !== 'object' || Array.isArray(target)) {
        throw new ConfigValidationError('target', '应为对象');
      }
      const colleagueId = typeof target.colleagueId === 'string' ? target.colleagueId.trim() : '';
      if (colleagueId === '' || colleagueId.length > 64) {
        throw new ConfigValidationError('colleagueId', '格式不正确');
      }
      const appId = typeof target.appId === 'string' ? target.appId.trim() : '';
      if (!APP_ID_PATTERN.test(appId)) throw new ConfigValidationError('appId', '格式不正确');
      const label = typeof target.label === 'string' ? target.label.trim().slice(0, 80) : '';
      updateTarget = { colleagueId, appId, label };
    }
    const mode = updateTarget ? 'update' : 'create';
    if (this.#active) this.cancel();
    const attemptId = `qr-${++this.#sequence}`;
    const run = {
      attemptId,
      brand,
      mode,
      locale: currentLocale(),
      colleagueId: updateTarget?.colleagueId ?? null,
      label: updateTarget?.label ?? '',
      appId: updateTarget?.appId ?? null,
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
      mode,
      colleagueId: run.colleagueId,
      appId: run.appId,
      label: run.label || null,
    };
    const options = {
      domain: ACCOUNTS_DOMAINS[brand],
      larkDomain: ACCOUNTS_DOMAINS.lark,
      source: 'dsh-colleague-agent',
      signal: run.controller.signal,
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
              this.#finish(run, 'error', { error: registrationErrorInfo('qr_render_failed', run.mode, run.locale) });
              run.controller.abort();
            });
        } catch {
          if (!this.#isCurrent(run) || run.settled) return;
          this.#finish(run, 'error', { error: registrationErrorInfo('registration_failed', run.mode, run.locale) });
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
    if (mode === 'update') {
      // 更新已有应用：不传 createOnly，飞书确认页只展示 addons 带来的增量 diff。
      options.appId = run.appId;
    } else {
      // 不传 createOnly：飞书落地页可选择已有应用或新建应用，addons 对新旧应用都会生效。
      options.appPreset = {
        name: '{user} 的 AI 同事',
        desc: '由 DeepSeek Harness 创建，用来在群聊里协助团队的 AI 同事。',
      };
    }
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

  async qrPng(attemptId) {
    this.#expireIfNeeded();
    const run = this.#active;
    if (!run || run.settled || typeof run.qrUrl !== 'string' || run.qrUrl === '') return null;
    if (typeof attemptId !== 'string' || attemptId === '' || attemptId !== run.attemptId) return null;
    if (!QR_VISIBLE_STATES.has(this.#snapshot.state)) return null;
    return QRCode.toBuffer(run.qrUrl, {
      type: 'png',
      margin: 1,
      width: 240,
      errorCorrectionLevel: 'M',
    });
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
      this.#finish(run, 'expired', { error: registrationErrorInfo('expired', run.mode, run.locale) });
      run.controller.abort();
    }, Math.max(0, Math.round(seconds * 1000)));
    run.expiryTimer?.unref?.();
  }

  #expireIfNeeded() {
    const run = this.#active;
    if (!run || run.settled || run.expiresAt === null) return;
    if (this.now() >= run.expiresAt) {
      this.#finish(run, 'expired', { error: registrationErrorInfo('expired', run.mode, run.locale) });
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
      this.logger.warn?.(`[colleague-agent] ${run.mode === 'update' ? '扫码补齐权限' : '扫码创建'}返回的应用凭据不完整`);
      this.#finish(run, 'error', { error: registrationErrorInfo('registration_failed', run.mode, run.locale) });
      return;
    }
    if (run.mode === 'update' && appId !== run.appId) {
      this.logger.warn?.('[colleague-agent] 扫码补齐权限返回的 App ID 与目标同事不一致');
      this.#finish(run, 'error', { error: registrationErrorInfo('registration_failed', run.mode, run.locale) });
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
      completed = await this.onCompleted({
        mode: run.mode,
        colleagueId: run.colleagueId,
        appId,
        appSecret,
        brand,
      });
    } catch (error) {
      if (!this.#isCurrent(run) || run.settled) return;
      const code = run.mode === 'create' && error?.code === 'app_exists' ? 'app_exists' : 'save_failed';
      this.logger.warn?.(`[colleague-agent] ${run.mode === 'update' ? '扫码补齐权限' : '扫码添加应用'}后处理失败（${code}）：${safeErrorDetail(error)}`);
      this.#finish(run, 'error', { error: registrationErrorInfo(code, run.mode, run.locale) });
      return;
    }
    if (!this.#isCurrent(run) || run.settled) return;
    const colleagueId = typeof completed?.colleagueId === 'string' ? completed.colleagueId : null;
    const label = typeof completed?.label === 'string' ? completed.label : null;
    if (!colleagueId || (run.mode === 'update' && colleagueId !== run.colleagueId)) {
      this.#finish(run, 'error', { error: registrationErrorInfo('save_failed', run.mode, run.locale) });
      return;
    }
    this.#finish(run, 'succeeded', {
      colleagueId,
      label: label ?? (run.mode === 'update' ? run.label : null),
      appId,
      brand: completed?.brand === 'lark' ? 'lark' : brand,
      error: null,
      mode: run.mode,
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
    const info = registrationErrorInfo(code, run.mode, run.locale);
    this.logger.warn?.(`[colleague-agent] ${run.mode === 'update' ? '扫码补齐权限' : '扫码创建'}失败（${info.code}${code ? ` / ${code}` : ''}）：${safeErrorDetail(error)}`);
    const state = info.code === 'expired' ? 'expired' : 'error';
    this.#finish(run, state, { error: info });
  }
}
