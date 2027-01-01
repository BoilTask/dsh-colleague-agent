import { ConfigValidationError } from '../shared/config.js';
import { localeFromTag } from '../shared/language.js';
import { API_LOCALE_HEADER, localizeApiErrorMessage } from './api-messages.js';

export const ADMIN_API_PREFIX = '/api/colleague-agent';
export const REGISTRATION_QR_PATH = `${ADMIN_API_PREFIX}/registration/qr.png`;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function requestLocale(request) {
  try {
    return request?.headers?.get?.(API_LOCALE_HEADER) ?? '';
  } catch {
    return '';
  }
}

function publicErrorMessage(error, locale = 'zh-CN') {
  const english = localeFromTag(locale) === 'en-US';
  const hidden = english ? '[hidden]' : '[已隐藏]';
  let message = localizeApiErrorMessage(error, locale);
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, `Bearer ${hidden}`);
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, hidden);
  message = message.replace(/\s+/g, ' ').trim();
  if (message === '') message = english ? 'Unknown error' : '未知错误';
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

async function readJsonBody(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, '请求体应为合法 JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, '请求体应为 JSON 对象');
  }
  return body;
}

export function buildAdminRoutes(service, log = console, {
  getClientRevision = () => null,
  getSessionRevision = () => null,
} = {}) {
  const definitions = [
    ['/state', 'GET', () => service.getState()],
    ['/colleague', 'POST', (body) => service.saveColleague(body)],
    ['/colleague/toggle', 'POST', (body) => service.toggleColleague(body)],
    ['/colleague/remove', 'POST', (body) => service.removeColleague(body)],
    ['/colleague/test', 'POST', (body) => service.testColleague(body)],
    ['/groups/allow', 'POST', (body) => service.setGroupAllowed(body)],
    ['/catchup/resume', 'POST', (body) => service.resumeLockedCatchup(body ?? {})],
    ['/memory/list', 'GET', () => service.getMemoryOverview()],
    ['/memory/save', 'POST', (body) => service.saveMemory(body)],
    ['/memory/remove', 'POST', (body) => service.removeMemory(body)],
    ['/memory/promote', 'POST', (body) => service.promoteMemory(body)],
    ['/memory/reject', 'POST', (body) => service.rejectMemoryCandidate(body)],
    ['/memory/demote', 'POST', (body) => service.demoteMemory(body)],
    ['/memory/clear', 'POST', (body) => service.clearChatMemory(body)],
    ['/memory/summary/rebuild', 'POST', (body) => service.rebuildSummary(body)],
    ['/memory/summary/remove', 'POST', (body) => service.removeSummary(body)],
    ['/memory/verify', 'POST', (body) => service.verifyMemory(body)],
    ['/shared-knowledge/save', 'POST', (body) => service.saveSharedKnowledge(body)],
    ['/shared-knowledge/remove', 'POST', (body) => service.removeSharedKnowledge(body)],
    ['/defaults/save', 'POST', (body) => service.saveDefaults(body)],
    ['/access-mode/save', 'POST', (body) => service.saveUnrestrictedAccess(body)],
    ['/coding-delegation/save', 'POST', (body) => service.saveCodingDelegation(body)],
    ['/registration/start', 'POST', (body) => service.startRegistration(body)],
    ['/registration/status', 'GET', () => service.getRegistration()],
    ['/registration/cancel', 'POST', () => service.cancelRegistration()],
    ['/qq-registration/start', 'POST', (body) => service.startQqRegistration(body ?? {})],
    ['/qq-registration/status', 'GET', () => service.getQqRegistration()],
    ['/qq-registration/cancel', 'POST', () => service.cancelQqRegistration()],
    ['/client-revision', 'GET', () => ({
      rev: getClientRevision() ?? null,
      sessionRev: getSessionRevision() ?? null,
    })],
  ];
  return definitions.map(([suffix, method, handle]) => {
    const path = `${ADMIN_API_PREFIX}${suffix}`;
    return {
      path,
      methods: [method],
      requestBody: 'buffered',
      fetch: async (request) => {
        const locale = requestLocale(request);
        try {
          const body = method === 'GET' ? undefined : await readJsonBody(request);
          const result = await handle(body);
          return jsonResponse(200, result);
        } catch (error) {
          if (error instanceof ApiError) {
            return jsonResponse(error.status, { error: publicErrorMessage(error, locale) });
          }
          if (error instanceof ConfigValidationError) {
            return jsonResponse(400, { error: publicErrorMessage(error, locale) });
          }
          if (typeof error?.status === 'number' && error.status >= 400 && error.status < 600) {
            return jsonResponse(error.status, { error: publicErrorMessage(error, locale) });
          }
          log.error?.(`[colleague-agent] 后台接口失败（${method} ${path}）：${publicErrorMessage(error)}`);
          return jsonResponse(500, {
            error: localeFromTag(locale) === 'en-US'
              ? 'An internal error occurred while handling the request. Check the DSH log for details.'
              : '处理请求时出现内部错误，请查看 DSH 日志',
          });
        }
      },
    };
  });
}

export function buildRegistrationQrRoute(service, log = console) {
  return {
    path: REGISTRATION_QR_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const headers = { 'cache-control': 'no-store' };
      try {
        const attempt = new URL(request.url).searchParams.get('attempt') ?? '';
        const png = typeof service.getRegistrationQrPng === 'function'
          ? await service.getRegistrationQrPng(attempt)
          : null;
        if (!png || png.length === 0) {
          return new Response('二维码不存在或已过期', {
            status: 404,
            headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        return new Response(png, {
          status: 200,
          headers: { ...headers, 'content-type': 'image/png', 'content-length': String(png.length) },
        });
      } catch (error) {
        log.error?.(`[colleague-agent] 获取扫码二维码失败：${publicErrorMessage(error)}`);
        return new Response('获取二维码失败', {
          status: 500,
          headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
        });
      }
    },
  };
}

export function installAdminApi(ctx, service, log = console, { getSessionRevision = () => null } = {}) {
  const getClientRevision = () => {
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('clientModules') : ctx.clientModules;
      return registry?.rebuilt?.('dsh-colleague-agent') ?? null;
    } catch (error) {
      log.warn?.(`[colleague-agent] 读取客户端界面版本失败：${publicErrorMessage(error)}`);
      return null;
    }
  };
  ctx.inject(['connection'], (connectionCtx) => {
    const register = connectionCtx.connection?.fetch?.register;
    if (typeof register !== 'function') {
      log.warn?.('[colleague-agent] 当前 DSH 缺少 connection.fetch 路由能力，后台接口不可用');
      return;
    }
    const routes = [
      ...buildAdminRoutes(service, log, { getClientRevision, getSessionRevision }),
      buildRegistrationQrRoute(service, log),
    ];
    for (const route of routes) {
      connectionCtx.effect(
        () => register(route),
        `colleague-agent: ${route.methods.join(',')} ${route.path}`,
      );
    }
  });
}
