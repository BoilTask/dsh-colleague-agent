import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigValidationError } from '../src/shared/config.js';
import {
  ADMIN_API_PREFIX,
  ApiError,
  REGISTRATION_QR_PATH,
  buildAdminRoutes,
  buildRegistrationQrRoute,
} from '../src/host/admin-api.js';

function createService() {
  const calls = [];
  return {
    calls,
    state: { version: 1, loadError: null, colleagues: [] },
    async getState() {
      calls.push(['getState']);
      return this.state;
    },
    async saveColleague(body) {
      calls.push(['saveColleague', body]);
      return this.state;
    },
    async toggleColleague(body) {
      calls.push(['toggleColleague', body]);
      return this.state;
    },
    async removeColleague(body) {
      calls.push(['removeColleague', body]);
      return this.state;
    },
    async testColleague(body) {
      calls.push(['testColleague', body]);
      return this.state;
    },
    async setGroupAllowed(body) {
      calls.push(['setGroupAllowed', body]);
      return this.state;
    },
    async rebuildSummary(body) {
      calls.push(['rebuildSummary', body]);
      return { updated: true, colleagueId: body.id, chatId: body.chatId, threadKey: body.threadKey ?? '' };
    },
    async getMemoryOverview() {
      calls.push(['getMemoryOverview']);
      return { colleagues: [], sharedKnowledge: [] };
    },
    async saveMemory(body) { calls.push(['saveMemory', body]); return { memory: { id: body.memoryId ?? 'mem_new' } }; },
    async removeMemory(body) { calls.push(['removeMemory', body]); return { removed: true }; },
    async promoteMemory(body) { calls.push(['promoteMemory', body]); return { memory: { id: body.memoryId, scope: 'shared' } }; },
    async rejectMemoryCandidate(body) { calls.push(['rejectMemoryCandidate', body]); return { memory: { id: body.memoryId, shareStatus: 'none' } }; },
    async demoteMemory(body) { calls.push(['demoteMemory', body]); return { memory: { id: body.memoryId, scope: 'colleague' } }; },
    async clearChatMemory(body) { calls.push(['clearChatMemory', body]); return { memories: 1, summaries: 1, chatId: body.chatId, reset: { deferred: false, reset: 1 } }; },
    async removeSummary(body) { calls.push(['removeSummary', body]); return { removed: true }; },
    async verifyMemory(body) { calls.push(['verifyMemory', body]); return { memory: { id: body.memoryId }, results: {} }; },
    async saveSharedKnowledge(body) { calls.push(['saveSharedKnowledge', body]); return { entry: { id: body.id ?? 'kb_1' }, sharedKnowledge: [] }; },
    async removeSharedKnowledge(body) { calls.push(['removeSharedKnowledge', body]); return { removed: true, sharedKnowledge: [] }; },
    async saveDefaults(body) { calls.push(['saveDefaults', body]); return this.state; },
    async saveUnrestrictedAccess(body) { calls.push(['saveUnrestrictedAccess', body]); return this.state; },
    async saveCodingDelegation(body) { calls.push(['saveCodingDelegation', body]); return this.state; },
    async startRegistration(body) {
      calls.push(['startRegistration', body]);
      return { attemptId: 'qr-1', state: 'starting', brand: body?.brand ?? 'feishu', qrSvg: null };
    },
    async getRegistration() {
      calls.push(['getRegistration']);
      return { attemptId: 'qr-1', state: 'qr_ready', brand: 'feishu', qrSvg: '<svg></svg>' };
    },
    async cancelRegistration() {
      calls.push(['cancelRegistration']);
      return { attemptId: 'qr-1', state: 'cancelled', brand: 'feishu', qrSvg: null };
    },
    async startQqRegistration(body) {
      calls.push(['startQqRegistration', body]);
      return { attemptId: 'qq-qr-1', state: 'starting', channel: 'qq', qrSvg: null };
    },
    async getQqRegistration() {
      calls.push(['getQqRegistration']);
      return { attemptId: 'qq-qr-1', state: 'qr_ready', channel: 'qq', qrSvg: '<svg></svg>' };
    },
    async cancelQqRegistration() {
      calls.push(['cancelQqRegistration']);
      return { attemptId: 'qq-qr-1', state: 'cancelled', channel: 'qq', qrSvg: null };
    },
  };
}

function findRoute(routes, path) {
  const route = routes.find((entry) => entry.path === path);
  assert.ok(route, `missing route ${path}`);
  return route;
}

test('admin routes expose the expected paths and methods', () => {
  const routes = buildAdminRoutes(createService());
  assert.deepEqual(
    routes.map((route) => [route.path, route.methods.join(','), route.requestBody]),
    [
      [`${ADMIN_API_PREFIX}/state`, 'GET', 'buffered'],
      [`${ADMIN_API_PREFIX}/colleague`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/colleague/toggle`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/colleague/remove`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/colleague/test`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/groups/allow`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/catchup/resume`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/list`, 'GET', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/save`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/remove`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/promote`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/reject`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/demote`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/clear`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/summary/rebuild`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/summary/remove`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/memory/verify`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/shared-knowledge/save`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/shared-knowledge/remove`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/defaults/save`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/access-mode/save`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/coding-delegation/save`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/registration/start`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/registration/status`, 'GET', 'buffered'],
      [`${ADMIN_API_PREFIX}/registration/cancel`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/qq-registration/start`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/qq-registration/status`, 'GET', 'buffered'],
      [`${ADMIN_API_PREFIX}/qq-registration/cancel`, 'POST', 'buffered'],
      [`${ADMIN_API_PREFIX}/client-revision`, 'GET', 'buffered'],
    ],
  );
});

test('QQ registration routes forward start, status and cancel to the service', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const start = await findRoute(routes, `${ADMIN_API_PREFIX}/qq-registration/start`).fetch(
    new Request('http://local/api/colleague-agent/qq-registration/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ colleagueId: 'qq-colleague' }),
    }),
  );
  assert.equal(start.status, 200);
  assert.deepEqual(await start.json(), { attemptId: 'qq-qr-1', state: 'starting', channel: 'qq', qrSvg: null });
  const status = await findRoute(routes, `${ADMIN_API_PREFIX}/qq-registration/status`).fetch(
    new Request('http://local/api/colleague-agent/qq-registration/status'),
  );
  assert.equal(status.status, 200);
  assert.equal((await status.json()).state, 'qr_ready');
  const cancel = await findRoute(routes, `${ADMIN_API_PREFIX}/qq-registration/cancel`).fetch(
    new Request('http://local/api/colleague-agent/qq-registration/cancel', { method: 'POST', body: '{}' }),
  );
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).state, 'cancelled');
  assert.deepEqual(service.calls, [
    ['startQqRegistration', { colleagueId: 'qq-colleague' }],
    ['getQqRegistration'],
    ['cancelQqRegistration'],
  ]);
});

test('POST access-mode/save forwards the unrestricted access flag to the service', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const response = await findRoute(routes, `${ADMIN_API_PREFIX}/access-mode/save`).fetch(
    new Request('http://local/api/colleague-agent/access-mode/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unrestrictedAccess: true }),
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(service.calls, [['saveUnrestrictedAccess', { unrestrictedAccess: true }]]);
});

test('POST coding-delegation/save forwards the delegation flag to the service', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const response = await findRoute(routes, `${ADMIN_API_PREFIX}/coding-delegation/save`).fetch(
    new Request('http://local/api/colleague-agent/coding-delegation/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ codingDelegation: false }),
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(service.calls, [['saveCodingDelegation', { codingDelegation: false }]]);
});

test('POST defaults/save forwards the default methodology to the service', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const response = await findRoute(routes, `${ADMIN_API_PREFIX}/defaults/save`).fetch(
    new Request('http://local/api/colleague-agent/defaults/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ methodology: '团队默认工作方法' }),
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(service.calls, [['saveDefaults', { methodology: '团队默认工作方法' }]]);
});

test('POST memory summary rebuild forwards the request to the service', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const response = await findRoute(routes, `${ADMIN_API_PREFIX}/memory/summary/rebuild`).fetch(
    new Request('http://local/api/colleague-agent/memory/summary/rebuild', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'colleague-1', chatId: 'feishu:oc_g1' }),
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { updated: true, colleagueId: 'colleague-1', chatId: 'feishu:oc_g1', threadKey: '' });
  assert.deepEqual(service.calls.at(-1), ['rebuildSummary', { id: 'colleague-1', chatId: 'feishu:oc_g1' }]);
});

test('GET state returns the service snapshot as JSON without caching', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const response = await findRoute(routes, `${ADMIN_API_PREFIX}/state`).fetch(new Request('http://local/api/colleague-agent/state'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await response.json(), service.state);
  assert.deepEqual(service.calls, [['getState']]);
});

test('POST colleague forwards the parsed body and reports validation errors as 400', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const route = findRoute(routes, `${ADMIN_API_PREFIX}/colleague`);
  const payload = { label: '小同', feishu: { appId: 'cli_abc123' }, appSecret: 'secret-value' };
  const ok = await route.fetch(new Request('http://local/api/colleague-agent/colleague', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }));
  assert.equal(ok.status, 200);
  assert.deepEqual(service.calls, [['saveColleague', payload]]);

  const malformed = await route.fetch(new Request('http://local/api/colleague-agent/colleague', {
    method: 'POST',
    body: '{not json',
  }));
  assert.equal(malformed.status, 400);
  assert.match((await malformed.json()).error, /合法 JSON/);

  service.saveColleague = async () => {
    throw new ConfigValidationError('label', '不能为空');
  };
  const invalid = await route.fetch(new Request('http://local/api/colleague-agent/colleague', {
    method: 'POST',
    body: JSON.stringify({ label: '' }),
  }));
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /label: 不能为空/);
});

test('admin route maps ApiError statuses, hides unexpected internals, and never echoes secrets', async () => {
  const service = createService();
  service.toggleColleague = async () => { throw new ApiError(404, '找不到同事：missing'); };
  const routes = buildAdminRoutes(service);
  const toggle = findRoute(routes, `${ADMIN_API_PREFIX}/colleague/toggle`);
  const notFound = await toggle.fetch(new Request('http://local/api/colleague-agent/colleague/toggle', {
    method: 'POST', body: JSON.stringify({ id: 'missing', enabled: false }),
  }));
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error, '找不到同事：missing');

  const logged = [];
  const log = { error(message) { logged.push(message); } };
  service.testColleague = async () => { throw new Error('upstream failed Bearer abcdefghijklmnop t-abcdefghijklmnop'); };
  const withLog = buildAdminRoutes(service, log);
  const testRoute = findRoute(withLog, `${ADMIN_API_PREFIX}/colleague/test`);
  const internal = await testRoute.fetch(new Request('http://local/api/colleague-agent/colleague/test', {
    method: 'POST', body: JSON.stringify({ id: 'xiaotong' }),
  }));
  assert.equal(internal.status, 500);
  assert.deepEqual(await internal.json(), { error: '处理请求时出现内部错误，请查看 DSH 日志' });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].includes('abcdefghijklmnop'), false);
  assert.match(logged[0], /\[已隐藏\]/);
});

test('admin routes localize error responses from the request locale header', async () => {
  const service = createService();
  service.toggleColleague = async () => { throw new ApiError(404, '找不到同事：missing'); };
  service.saveColleague = async () => { throw new ConfigValidationError('label', '不能为空'); };
  service.testColleague = async () => { throw new Error('internal failure Bearer abcdefghijklmnop'); };
  const routes = buildAdminRoutes(service, { error() {} });
  const en = { 'content-type': 'application/json', 'x-colleague-locale': 'en-US' };

  const notFound = await findRoute(routes, `${ADMIN_API_PREFIX}/colleague/toggle`).fetch(
    new Request('http://local/api/colleague-agent/colleague/toggle', {
      method: 'POST', headers: en, body: JSON.stringify({ id: 'missing', enabled: false }),
    }),
  );
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error, 'Colleague not found: missing');

  const invalid = await findRoute(routes, `${ADMIN_API_PREFIX}/colleague`).fetch(
    new Request('http://local/api/colleague-agent/colleague', {
      method: 'POST', headers: en, body: JSON.stringify({ label: '' }),
    }),
  );
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'label: must not be empty');

  const malformed = await findRoute(routes, `${ADMIN_API_PREFIX}/colleague`).fetch(
    new Request('http://local/api/colleague-agent/colleague', {
      method: 'POST', headers: en, body: '{not json',
    }),
  );
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'Request body must be valid JSON');

  const internal = await findRoute(routes, `${ADMIN_API_PREFIX}/colleague/test`).fetch(
    new Request('http://local/api/colleague-agent/colleague/test', {
      method: 'POST', headers: en, body: JSON.stringify({ id: 'xiaotong' }),
    }),
  );
  assert.equal(internal.status, 500);
  assert.equal(
    (await internal.json()).error,
    'An internal error occurred while handling the request. Check the DSH log for details.',
  );

  const zh = await findRoute(routes, `${ADMIN_API_PREFIX}/colleague/toggle`).fetch(
    new Request('http://local/api/colleague-agent/colleague/toggle', {
      method: 'POST', body: JSON.stringify({ id: 'missing', enabled: false }),
    }),
  );
  assert.equal(zh.status, 404);
  assert.equal((await zh.json()).error, '找不到同事：missing');

  const other = await findRoute(routes, `${ADMIN_API_PREFIX}/colleague/toggle`).fetch(
    new Request('http://local/api/colleague-agent/colleague/toggle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-colleague-locale': 'ja-JP' },
      body: JSON.stringify({ id: 'missing', enabled: false }),
    }),
  );
  assert.equal(other.status, 404);
  assert.equal((await other.json()).error, '找不到同事：missing');
});

test('registration routes forward start, status and cancel to the service', async () => {
  const service = createService();
  const routes = buildAdminRoutes(service);
  const start = await findRoute(routes, `${ADMIN_API_PREFIX}/registration/start`).fetch(
    new Request('http://local/api/colleague-agent/registration/start', {
      method: 'POST', body: JSON.stringify({ brand: 'lark' }),
    }),
  );
  assert.equal(start.status, 200);
  assert.equal((await start.json()).state, 'starting');
  const status = await findRoute(routes, `${ADMIN_API_PREFIX}/registration/status`).fetch(
    new Request('http://local/api/colleague-agent/registration/status'),
  );
  assert.equal(status.status, 200);
  assert.equal((await status.json()).state, 'qr_ready');
  const cancel = await findRoute(routes, `${ADMIN_API_PREFIX}/registration/cancel`).fetch(
    new Request('http://local/api/colleague-agent/registration/cancel', {
      method: 'POST', body: JSON.stringify({}),
    }),
  );
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).state, 'cancelled');
  assert.deepEqual(service.calls, [
    ['startRegistration', { brand: 'lark' }],
    ['getRegistration'],
    ['cancelRegistration'],
  ]);
});

test('client revision route exposes the current client bundle revision', async () => {
  const routes = buildAdminRoutes(createService(), console, {
    getClientRevision: () => 'rev-abc123',
    getSessionRevision: () => 7,
  });
  const response = await findRoute(routes, `${ADMIN_API_PREFIX}/client-revision`).fetch(
    new Request('http://local/api/colleague-agent/client-revision'),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rev: 'rev-abc123', sessionRev: 7 });
  const fallback = buildAdminRoutes(createService());
  const none = await findRoute(fallback, `${ADMIN_API_PREFIX}/client-revision`).fetch(
    new Request('http://local/api/colleague-agent/client-revision'),
  );
  assert.deepEqual(await none.json(), { rev: null, sessionRev: null });
});

test('registration QR route serves the active PNG only for the matching attempt', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const attempts = [];
  const service = {
    async getRegistrationQrPng(attemptId) {
      attempts.push(attemptId);
      return attemptId === 'qr-1' ? png : null;
    },
  };
  const route = buildRegistrationQrRoute(service);
  assert.equal(route.path, REGISTRATION_QR_PATH);
  assert.deepEqual(route.methods, ['GET']);

  const response = await route.fetch(new Request(`http://local${REGISTRATION_QR_PATH}?attempt=qr-1`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-length'), String(png.length));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), png);

  const missing = await route.fetch(new Request(`http://local${REGISTRATION_QR_PATH}?attempt=qr-2`));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.deepEqual(attempts, ['qr-1', 'qr-2']);

  const absent = await buildRegistrationQrRoute({}).fetch(new Request(`http://local${REGISTRATION_QR_PATH}`));
  assert.equal(absent.status, 404);
});

test('registration QR route hides internal failures and logs them', async () => {
  const logged = [];
  const route = buildRegistrationQrRoute({
    async getRegistrationQrPng() {
      throw new Error('render failed Bearer secret-token-123');
    },
  }, { error(message) { logged.push(message); } });
  const response = await route.fetch(new Request(`http://local${REGISTRATION_QR_PATH}?attempt=qr-1`));
  assert.equal(response.status, 500);
  assert.equal(await response.text(), '获取二维码失败');
  assert.equal(logged.length, 1);
  assert.match(logged[0], /获取扫码二维码失败/);
  assert.match(logged[0], /\[已隐藏\]/);
  assert.equal(logged[0].includes('secret-token-123'), false);
});
