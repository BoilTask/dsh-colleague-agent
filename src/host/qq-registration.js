import { startQrConnect as defaultStartQrConnect } from '@tencent-connect/qqbot-connector';
import { ConfigValidationError, QQ_APP_ID_PATTERN } from '../shared/config.js';
import { renderQrSvg } from './registration.js';

const ACTIVE_STATES = new Set(['starting', 'qr_ready', 'saving']);
const QR_TTL_MS = 5 * 60 * 1000;
const DEFAULT_SOURCE = 'dsh-colleague-agent';
const MAX_COLLEAGUE_ID_LENGTH = 64;

function emptySnapshot() {
  return {
    attemptId: null,
    channel: 'qq',
    state: 'idle',
    brand: 'qq',
    qrSvg: null,
    expiresAt: null,
    remainingSeconds: null,
    error: null,
    colleagueId: null,
    appId: null,
    label: null,
    mode: null,
    expired: false,
  };
}

function safeDetail(error) {
  let text = error instanceof Error ? error.message : String(error ?? '');
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function firstCredentials(credentials) {
  const list = Array.isArray(credentials) ? credentials : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const appId = typeof item.appId === 'string' ? item.appId.trim() : '';
    const appSecret = typeof item.appSecret === 'string' ? item.appSecret.trim() : '';
    if (appId !== '' && appSecret !== '') return { appId, appSecret };
  }
  return null;
}

/**
 * QQ 官方机器人扫码绑定：调用 @tencent-connect/qqbot-connector 获取绑定任务二维码，
 * 手机 QQ 确认后由 onCompleted 保存为新建同事或更新已有 QQ 同事的凭据。
 */
export class QqRegistrationManager {
  #active = null;
  #snapshot = emptySnapshot();
  #sequence = 0;
  #disposed = false;

  constructor({
    startConnect = defaultStartQrConnect,
    renderQr = renderQrSvg,
    onCompleted = async () => ({}),
    logger = console,
    now = Date.now,
    source = DEFAULT_SOURCE,
  } = {}) {
    if (typeof startConnect !== 'function') throw new TypeError('QQ 扫码组件 startConnect 应为函数');
    if (typeof renderQr !== 'function') throw new TypeError('renderQr 应为函数');
    if (typeof onCompleted !== 'function') throw new TypeError('onCompleted 应为函数');
    this.startConnect = startConnect;
    this.renderQr = renderQr;
    this.onCompleted = onCompleted;
    this.logger = logger;
    this.now = now;
    this.source = source;
  }

  #isCurrent(run) {
    return this.#active === run && !run.settled;
  }

  #remainingSeconds(run) {
    if (!Number.isFinite(run.expiresAt)) return null;
    return Math.max(0, Math.ceil((run.expiresAt - this.now()) / 1000));
  }

  #settle(run, state, patch = {}) {
    if (this.#active !== run || run.settled) return;
    run.settled = true;
    this.#active = null;
    try {
      run.controller.abort();
    } catch {
      // 已结束的控制器无需再处理。
    }
    this.#snapshot = {
      ...this.#snapshot,
      ...patch,
      state,
      expired: false,
      remainingSeconds: state === 'saving' ? 0 : this.#remainingSeconds(run),
    };
  }

  start({ target = null } = {}) {
    if (this.#disposed) throw new Error('扫码流程已停止');
    let updateTarget = null;
    if (target !== null && target !== undefined) {
      if (typeof target !== 'object' || Array.isArray(target)) {
        throw new ConfigValidationError('target', '应为对象');
      }
      const colleagueId = typeof target.colleagueId === 'string' ? target.colleagueId.trim() : '';
      if (colleagueId === '' || colleagueId.length > MAX_COLLEAGUE_ID_LENGTH) {
        throw new ConfigValidationError('colleagueId', '格式不正确');
      }
      const appId = typeof target.appId === 'string' ? target.appId.trim() : '';
      if (appId !== '' && !QQ_APP_ID_PATTERN.test(appId)) {
        throw new ConfigValidationError('appId', '格式不正确');
      }
      const label = typeof target.label === 'string' ? target.label.trim().slice(0, 80) : '';
      updateTarget = { colleagueId, appId, label };
    }
    const mode = updateTarget ? 'update' : 'create';
    if (this.#active) this.cancel();
    const attemptId = `qq-qr-${++this.#sequence}`;
    const run = {
      attemptId,
      mode,
      colleagueId: updateTarget?.colleagueId ?? null,
      label: updateTarget?.label ?? '',
      appId: updateTarget?.appId ?? null,
      controller: new AbortController(),
      stop: null,
      settled: false,
      serial: 0,
      expiresAt: null,
    };
    this.#active = run;
    this.#snapshot = {
      ...emptySnapshot(),
      attemptId,
      state: 'starting',
      mode,
      colleagueId: run.colleagueId,
      label: run.label || null,
      appId: run.appId || null,
    };

    const fail = (code, error = null) => {
      if (this.#active !== run || run.settled) return;
      run.settled = true;
      this.#active = null;
      try {
        run.controller.abort();
      } catch {
        // 忽略。
      }
      this.#snapshot = {
        ...this.#snapshot,
        state: 'error',
        qrSvg: null,
        expired: false,
        remainingSeconds: 0,
        error: { code, message: safeDetail(error) },
      };
    };

    const callbacks = {
      onQrDisplayed: (url) => {
        if (!this.#isCurrent(run)) return;
        const serial = ++run.serial;
        if (typeof url !== 'string' || url.trim() === '') {
          fail('qq_qr_failed', new Error('QQ 返回的二维码链接无效'));
          return;
        }
        Promise.resolve()
          .then(() => this.renderQr(url))
          .then((svg) => {
            if (!this.#isCurrent(run) || run.serial !== serial) return;
            if (typeof svg !== 'string' || !svg.includes('<svg')) throw new Error('二维码生成结果无效');
            run.expiresAt = this.now() + QR_TTL_MS;
            this.#snapshot = {
              ...this.#snapshot,
              state: 'qr_ready',
              qrSvg: svg,
              expiresAt: run.expiresAt,
              remainingSeconds: this.#remainingSeconds(run),
              expired: false,
              error: null,
            };
          })
          .catch((error) => fail('qr_render_failed', error));
      },
      onQrExpired: () => {
        if (!this.#isCurrent(run)) return;
        // 组件会自动刷新并再次回调 onQrDisplayed；这里仅提示旧码已过期。
        this.#snapshot = { ...this.#snapshot, expired: true, remainingSeconds: 0 };
      },
      onSuccess: (credentials) => {
        if (!this.#isCurrent(run)) return;
        const parsed = firstCredentials(credentials);
        if (!parsed) {
          fail('qq_qr_failed', new Error('QQ 返回的绑定凭据不完整'));
          return;
        }
        run.settled = true;
        this.#snapshot = {
          ...this.#snapshot,
          state: 'saving',
          expired: false,
          remainingSeconds: 0,
          error: null,
          appId: parsed.appId,
        };
        Promise.resolve()
          .then(() => this.onCompleted({
            mode: run.mode,
            colleagueId: run.colleagueId,
            appId: parsed.appId,
            appSecret: parsed.appSecret,
          }))
          .then((result) => {
            if (this.#disposed) return;
            const label = typeof result?.label === 'string' && result.label !== '' ? result.label : (run.label || null);
            this.#snapshot = {
              ...this.#snapshot,
              state: 'succeeded',
              colleagueId: result?.colleagueId ?? run.colleagueId,
              appId: result?.appId ?? parsed.appId,
              label,
              mode: run.mode,
              qrSvg: null,
              error: null,
            };
            if (this.#active === run) this.#active = null;
          })
          .catch((error) => {
            if (this.#disposed) return;
            const code = error?.code === 'app_exists' ? 'app_exists' : 'save_failed';
            this.#snapshot = {
              ...this.#snapshot,
              state: 'error',
              qrSvg: null,
              error: { code, message: safeDetail(error) },
              appId: parsed.appId,
            };
            if (this.#active === run) this.#active = null;
          });
      },
      onFailure: (error) => {
        if (!this.#isCurrent(run)) return;
        if (run.controller.signal.aborted) return;
        const message = safeDetail(error);
        if (/取消|cancel|abort/i.test(message)) {
          this.#settle(run, 'cancelled', { qrSvg: null, remainingSeconds: 0, error: null });
          return;
        }
        fail('qq_qr_failed', error);
      },
    };

    try {
      const stop = this.startConnect(callbacks, {
        displayQrCodeToConsole: false,
        source: this.source,
        signal: run.controller.signal,
      });
      if (typeof stop !== 'function') throw new TypeError('QQ 扫码组件返回的停止函数无效');
      run.stop = stop;
    } catch (error) {
      fail('qq_qr_failed', error);
    }
    return this.status();
  }

  status() {
    const snapshot = { ...this.#snapshot, channel: 'qq', brand: 'qq' };
    if (this.#active && this.#snapshot.expiresAt && ACTIVE_STATES.has(this.#snapshot.state) && !this.#snapshot.expired) {
      snapshot.remainingSeconds = Math.max(0, Math.ceil((this.#snapshot.expiresAt - this.now()) / 1000));
    }
    return snapshot;
  }

  active() {
    return Boolean(this.#active);
  }

  cancel() {
    const run = this.#active;
    if (run) {
      run.settled = true;
      this.#active = null;
      try {
        run.stop?.();
      } catch {
        // 停止轮询失败不阻塞取消。
      }
      try {
        run.controller.abort();
      } catch {
        // 忽略。
      }
      this.#snapshot = {
        ...this.#snapshot,
        state: 'cancelled',
        qrSvg: null,
        expired: false,
        remainingSeconds: 0,
        error: null,
      };
    }
    return this.status();
  }

  dispose() {
    if (this.#disposed) return;
    this.cancel();
    this.#disposed = true;
  }
}
