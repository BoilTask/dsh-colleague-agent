import assert from 'node:assert/strict';
import test from 'node:test';
import { withLocale } from '../src/host/i18n.js';
import {
  REGISTRATION_CALLBACKS,
  REGISTRATION_EVENTS,
  REGISTRATION_SCOPES,
  RegistrationManager,
  registrationErrorInfo,
  renderQrSvg,
} from '../src/host/registration.js';

const silentLogger = { info() {}, warn() {}, error() {} };

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function baseOptions(overrides = {}) {
  let resolveRegistration;
  let rejectRegistration;
  const calls = [];
  const options = {
    logger: silentLogger,
    renderQr: async (url) => `<svg data-url="${url}"></svg>`,
    onCompleted: async ({ mode, colleagueId, appId, appSecret, brand }) => {
      calls.push({ mode, colleagueId, appId, appSecret, brand });
      return { colleagueId: colleagueId ?? 'colleague-new', label: '小同', brand };
    },
    registerApp: (registerOptions) => new Promise((resolve, reject) => {
      resolveRegistration = resolve;
      rejectRegistration = reject;
      options.captured = registerOptions;
    }),
    ...overrides,
  };
  return {
    options,
    calls,
    resolve: (value) => resolveRegistration(value),
    reject: (error) => rejectRegistration(error),
  };
}

test('start lets the scan page choose an existing app or create a new one with prefilled scopes', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  const starting = manager.start({ brand: 'feishu' });
  assert.equal(starting.attemptId, 'qr-1');
  assert.equal(starting.state, 'starting');
  assert.equal(starting.brand, 'feishu');
  assert.equal(starting.mode, 'create');
  assert.equal(starting.qrSvg, null);
  const captured = env.options.captured;
  assert.equal('createOnly' in captured, false);
  assert.equal(captured.domain, 'accounts.feishu.cn');
  assert.equal(captured.larkDomain, 'accounts.larksuite.com');
  assert.equal(captured.source, 'dsh-colleague-agent');
  assert.equal(captured.appPreset.name, '{user} 的 AI 同事');
  assert.deepEqual(captured.addons.scopes.tenant, [...REGISTRATION_SCOPES]);
  assert.equal(REGISTRATION_SCOPES.includes('im:message.p2p_msg:readonly'), true);
  assert.equal(REGISTRATION_SCOPES.includes('im:message.group_msg.include_bot:read'), true);
  assert.equal(REGISTRATION_SCOPES.includes('im:chat:read'), true);
  assert.equal(REGISTRATION_SCOPES.includes('im:chat.members:read'), true);
  assert.equal(REGISTRATION_SCOPES.includes('im:chat:readonly'), false);
  assert.equal(REGISTRATION_SCOPES.includes('contact:user.base:readonly'), true);
  assert.equal(REGISTRATION_SCOPES.includes('cardkit:card:write'), true);
  assert.equal(REGISTRATION_EVENTS.includes('im.chat.updated_v1'), true);
  assert.deepEqual(captured.addons.events.items.tenant, [...REGISTRATION_EVENTS]);
  assert.deepEqual(captured.addons.callbacks.items, [...REGISTRATION_CALLBACKS]);
  assert.equal(captured.addons.preset, false);
  assert.equal(captured.signal instanceof AbortSignal, true);

  captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/example', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  const ready = manager.status();
  assert.match(ready.qrSvg, /^<svg/);
  assert.equal(ready.remainingSeconds, 300);
  assert.equal(JSON.stringify(ready).includes('client_secret'), false);

  captured.onStatusChange({ status: 'polling' });
  assert.equal(manager.status().state, 'polling');
  captured.onStatusChange({ status: 'slow_down' });
  assert.equal(manager.status().state, 'slow_down');
  captured.onStatusChange({ status: 'domain_switched' });
  assert.equal(manager.status().state, 'domain_switched');
  captured.onStatusChange({ status: 'unrelated' });
  assert.equal(manager.status().state, 'domain_switched');
});

test('Scan registration success saves through onCompleted without exposing the app secret', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  manager.start({ brand: 'feishu' });
  env.options.captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/example', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  env.resolve({
    client_id: 'cli_created123',
    client_secret: 'secret-created-value',
    user_info: { tenant_brand: 'feishu' },
  });
  await waitFor(() => manager.status().state === 'succeeded');
  const final = manager.status();
  assert.equal(final.appId, 'cli_created123');
  assert.equal(final.colleagueId, 'colleague-new');
  assert.equal(final.label, '小同');
  assert.equal(final.qrSvg, null);
  assert.equal(final.error, null);
  assert.equal(JSON.stringify(final).includes('secret-created-value'), false);
  assert.deepEqual(env.calls, [{
    mode: 'create', colleagueId: null, appId: 'cli_created123', appSecret: 'secret-created-value', brand: 'feishu',
  }]);
  assert.equal(env.options.captured.signal.aborted, false);
});

test('Cancel aborts the SDK attempt, clears the QR and ignores late callbacks', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  manager.start({ brand: 'lark' });
  assert.equal(env.options.captured.domain, 'accounts.larksuite.com');
  env.options.captured.onQRCodeReady({ url: 'https://accounts.larksuite.com/qr/example', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  const cancelled = manager.cancel();
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.qrSvg, null);
  assert.equal(cancelled.error, null);
  assert.equal(env.options.captured.signal.aborted, true);
  env.resolve({ client_id: 'cli_late', client_secret: 'secret-late', user_info: { tenant_brand: 'lark' } });
  env.options.captured.onStatusChange({ status: 'polling' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(manager.status().state, 'cancelled');
  assert.deepEqual(env.calls, []);
});

test('QR expiry aborts waiting and late success cannot revive an expired attempt', async (t) => {
  let currentNow = 10_000;
  const timers = [];
  const env = baseOptions({
    now: () => currentNow,
    setTimeoutFn: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (timer) => { timer.cleared = true; },
  });
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  manager.start({ brand: 'feishu' });
  env.options.captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/example', expireIn: 45 });
  await waitFor(() => manager.status().state === 'qr_ready');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 45_000);
  currentNow += 45_001;
  const expired = manager.status();
  assert.equal(expired.state, 'expired');
  assert.equal(expired.error.code, 'expired');
  assert.equal(expired.qrSvg, null);
  assert.equal(env.options.captured.signal.aborted, true);
  assert.equal(timers[0].cleared, true);
  env.resolve({ client_id: 'cli_late', client_secret: 'secret-late' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(manager.status().state, 'expired');
  assert.deepEqual(env.calls, []);
});

test('SDK denial, corruption, expiry error and save failures map to safe error states', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());

  manager.start({ brand: 'feishu' });
  env.reject(Object.assign(new Error('denied raw'), { code: 'access_denied' }));
  await waitFor(() => manager.status().state === 'error');
  assert.equal(manager.status().error.code, 'access_denied');
  assert.equal(JSON.stringify(manager.status()).includes('denied raw'), false);

  manager.start({ brand: 'feishu' });
  env.options.captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/second', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  env.reject(Object.assign(new Error('expired'), { code: 'expired_token' }));
  await waitFor(() => manager.status().state === 'expired');
  assert.equal(manager.status().error.code, 'expired');

  manager.start({ brand: 'feishu' });
  env.resolve({ client_id: 'cli_missing_secret', client_secret: '' });
  await waitFor(() => manager.status().state === 'error');
  assert.equal(manager.status().error.code, 'registration_failed');

  let completed = false;
  env.options.onCompleted = async () => {
    completed = true;
    throw new Error('disk full secret-created-value');
  };
  const saveManager = new RegistrationManager(env.options);
  t.after(() => saveManager.dispose());
  saveManager.start({ brand: 'feishu' });
  env.resolve({ client_id: 'cli_saved123', client_secret: 'secret-created-value', user_info: { tenant_brand: 'feishu' } });
  await waitFor(() => completed && saveManager.status().state === 'error');
  const failed = saveManager.status();
  assert.equal(failed.error.code, 'save_failed');
  assert.equal(failed.appId, 'cli_saved123');
  assert.equal(JSON.stringify(failed).includes('secret-created-value'), false);
  assert.equal(JSON.stringify(failed).includes('disk full'), false);
});

test('create mode reports an already-added app separately from save failures', async (t) => {
  const env = baseOptions({
    onCompleted: async () => {
      throw Object.assign(new Error('应用 cli_existing123 已在同事列表中（小同）'), { code: 'app_exists' });
    },
  });
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  manager.start({ brand: 'feishu' });
  env.options.captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/existing', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  env.resolve({
    client_id: 'cli_existing123',
    client_secret: 'secret-existing-value',
    user_info: { tenant_brand: 'feishu' },
  });
  await waitFor(() => manager.status().state === 'error');
  const failed = manager.status();
  assert.equal(failed.error.code, 'app_exists');
  assert.match(failed.error.message, /补齐权限/);
  assert.equal(failed.appId, 'cli_existing123');
  assert.equal(JSON.stringify(failed).includes('secret-existing-value'), false);
});

test('start validates brand and replaces an active attempt', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  assert.throws(() => manager.start({ brand: 'slack' }), /brand/);
  const first = manager.start({ brand: 'feishu' });
  const firstSignal = env.options.captured.signal;
  const second = manager.start({ brand: 'lark' });
  assert.equal(second.attemptId, 'qr-2');
  assert.equal(second.state, 'starting');
  assert.equal(firstSignal.aborted, true);
  assert.equal(first.attemptId, 'qr-1');
  env.reject(Object.assign(new Error('aborted'), { code: 'abort' }));
  await waitFor(() => manager.status().state === 'cancelled');
  manager.dispose();
  assert.throws(() => manager.start({ brand: 'feishu' }), /已停止/);
});

test('network and TLS errors map to an actionable message and log a sanitized detail', async (t) => {
  const warnings = [];
  const env = baseOptions({
    logger: { info() {}, error() {}, warn(message) { warnings.push(message); } },
  });
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  manager.start({ brand: 'feishu' });
  env.reject(Object.assign(
    new Error('Hostname/IP does not match certificate altnames for Bearer abcdefghijklmnop'),
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
  ));
  await waitFor(() => manager.status().state === 'error');
  const failed = manager.status();
  assert.equal(failed.error.code, 'network_failed');
  assert.match(failed.error.message, /无法连接飞书扫码创建服务/);
  assert.equal(JSON.stringify(failed).includes('abcdefghijklmnop'), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /network_failed/);
  assert.match(warnings[0], /ERR_TLS_CERT_ALTNAME_INVALID/);
  assert.equal(warnings[0].includes('abcdefghijklmnop'), false);
});

test('renderQrSvg produces a self-contained SVG for the official login URL', async () => {
  const svg = await renderQrSvg('https://accounts.feishu.cn/qr/example');
  assert.match(svg, /^<svg /);
  assert.match(svg, /<path/);
  assert.equal(svg.includes('https://accounts.feishu.cn'), false);
});

test('update mode targets an existing appId with the same addons and no createOnly or appPreset', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  const starting = manager.start({
    brand: 'lark',
    target: { colleagueId: 'colleague-old', appId: 'cli_existing123', label: '小同' },
  });
  assert.equal(starting.mode, 'update');
  assert.equal(starting.colleagueId, 'colleague-old');
  assert.equal(starting.appId, 'cli_existing123');
  assert.equal(starting.label, '小同');
  assert.equal(starting.state, 'starting');
  const captured = env.options.captured;
  assert.equal(captured.appId, 'cli_existing123');
  assert.equal('createOnly' in captured, false);
  assert.equal('appPreset' in captured, false);
  assert.equal(captured.domain, 'accounts.larksuite.com');
  assert.equal(captured.larkDomain, 'accounts.larksuite.com');
  assert.equal(captured.source, 'dsh-colleague-agent');
  assert.equal(captured.addons.preset, false);
  assert.deepEqual(captured.addons.scopes.tenant, [...REGISTRATION_SCOPES]);
  assert.deepEqual(captured.addons.events.items.tenant, [...REGISTRATION_EVENTS]);
  assert.deepEqual(captured.addons.callbacks.items, [...REGISTRATION_CALLBACKS]);
  assert.equal(captured.signal instanceof AbortSignal, true);
  captured.onQRCodeReady({ url: 'https://accounts.larksuite.com/qr/update', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  assert.match(manager.status().qrSvg, /^<svg/);
  assert.equal(manager.status().remainingSeconds, 300);
});

test('update mode completes through onCompleted, keeps secrets out of snapshots and rejects a different appId', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  manager.start({
    brand: 'feishu',
    target: { colleagueId: 'colleague-old', appId: 'cli_existing123', label: '小同' },
  });
  env.options.captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/update', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  env.resolve({
    client_id: 'cli_existing123',
    client_secret: 'secret-updated-value',
    user_info: { tenant_brand: 'feishu' },
  });
  await waitFor(() => manager.status().state === 'succeeded');
  const final = manager.status();
  assert.equal(final.mode, 'update');
  assert.equal(final.colleagueId, 'colleague-old');
  assert.equal(final.label, '小同');
  assert.equal(final.appId, 'cli_existing123');
  assert.equal(final.error, null);
  assert.equal(final.qrSvg, null);
  assert.equal(JSON.stringify(final).includes('secret-updated-value'), false);
  assert.deepEqual(env.calls, [{
    mode: 'update',
    colleagueId: 'colleague-old',
    appId: 'cli_existing123',
    appSecret: 'secret-updated-value',
    brand: 'feishu',
  }]);

  manager.start({
    brand: 'feishu',
    target: { colleagueId: 'colleague-old', appId: 'cli_existing123', label: '小同' },
  });
  env.resolve({ client_id: 'cli_other999', client_secret: 'secret-other-value', user_info: { tenant_brand: 'feishu' } });
  await waitFor(() => manager.status().state === 'error');
  assert.equal(manager.status().error.code, 'registration_failed');
  assert.match(manager.status().error.message, /补齐权限失败/);
  assert.equal(env.calls.length, 1);
});

test('update mode maps denial, network and save failures to permission-specific messages', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  const target = { colleagueId: 'colleague-old', appId: 'cli_existing123', label: '小同' };
  manager.start({ brand: 'feishu', target });
  env.reject(Object.assign(new Error('denied raw'), { code: 'access_denied' }));
  await waitFor(() => manager.status().state === 'error');
  assert.equal(manager.status().mode, 'update');
  assert.equal(manager.status().error.code, 'access_denied');
  assert.match(manager.status().error.message, /权限补齐授权被拒绝/);
  assert.equal(JSON.stringify(manager.status()).includes('denied raw'), false);

  manager.start({ brand: 'feishu', target });
  env.reject(Object.assign(new Error('socket hang up'), { code: 'ERR_NETWORK' }));
  await waitFor(() => manager.status().state === 'error');
  assert.equal(manager.status().error.code, 'network_failed');
  assert.match(manager.status().error.message, /无法连接飞书扫码服务/);

  env.options.onCompleted = async () => { throw new Error('disk full secret-updated-value'); };
  const saveManager = new RegistrationManager(env.options);
  t.after(() => saveManager.dispose());
  saveManager.start({ brand: 'feishu', target });
  env.resolve({
    client_id: 'cli_existing123',
    client_secret: 'secret-updated-value',
    user_info: { tenant_brand: 'feishu' },
  });
  await waitFor(() => saveManager.status().state === 'error');
  assert.equal(saveManager.status().error.code, 'save_failed');
  assert.match(saveManager.status().error.message, /保存本地配置失败/);
  assert.equal(JSON.stringify(saveManager.status()).includes('secret-updated-value'), false);
  assert.equal(JSON.stringify(saveManager.status()).includes('disk full'), false);
});

test('start validates update target fields before calling registerApp', (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  assert.throws(() => manager.start({ brand: 'feishu', target: 'x' }), /target/);
  assert.throws(() => manager.start({ brand: 'feishu', target: { colleagueId: '', appId: 'cli_existing123' } }), /colleagueId/);
  assert.throws(() => manager.start({ brand: 'feishu', target: { colleagueId: 'colleague-old', appId: 'bad' } }), /appId/);
  assert.equal(env.options.captured, undefined);
});

test('qrPng returns a PNG only while the matching QR is scannable', async (t) => {
  const env = baseOptions();
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  manager.start({ brand: 'feishu' });
  assert.equal(await manager.qrPng('qr-1'), null);

  env.options.captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/example', expireIn: 300 });
  await waitFor(() => manager.status().state === 'qr_ready');
  const png = await manager.qrPng('qr-1');
  assert.equal(Buffer.isBuffer(png), true);
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(await manager.qrPng('qr-2'), null);
  assert.equal(await manager.qrPng(''), null);
  assert.equal(await manager.qrPng(), null);

  env.options.captured.onStatusChange({ status: 'polling' });
  assert.equal(Buffer.isBuffer(await manager.qrPng('qr-1')), true);
  manager.cancel();
  assert.equal(await manager.qrPng('qr-1'), null);
});

test('registrationErrorInfo provides Chinese and English messages for every create and update failure', () => {
  const cases = [
    {
      mode: 'create',
      codes: ['expired', 'access_denied', 'qr_render_failed', 'network_failed', 'save_failed', 'app_exists', 'registration_failed'],
      zh: [
        '二维码已过期，请重新获取。',
        '飞书创建授权被拒绝或取消。',
        '二维码生成失败，请重试。',
        '无法连接飞书扫码创建服务，请检查网络或代理后重试。',
        '机器人已创建，但保存本地配置失败；请在飞书开放平台核对应用后重试。',
        '该应用已在同事列表中，请在对应同事卡片上点击“补齐权限”，无需重复添加。',
        '创建机器人失败，请稍后重试或在飞书开放平台手动创建。',
      ],
      en: [
        'The QR code has expired. Please get a new one.',
        'The authorization to create the app in Feishu was denied or cancelled.',
        'Failed to generate the QR code. Please try again.',
        'Unable to connect to the Feishu QR code app creation service. Check your network or proxy and try again.',
        'The bot was created, but saving the local configuration failed. Verify the app in the Feishu Open Platform and try again.',
        'This app is already in your colleague list. Click “Add permissions” on its colleague card; you do not need to add it again.',
        'Failed to create the bot. Please try again later or create it manually in the Feishu Open Platform.',
      ],
    },
    {
      mode: 'update',
      codes: ['expired', 'access_denied', 'qr_render_failed', 'network_failed', 'save_failed', 'registration_failed'],
      zh: [
        '二维码已过期，请重新获取。',
        '飞书权限补齐授权被拒绝或取消。',
        '二维码生成失败，请重试。',
        '无法连接飞书扫码服务，请检查网络或代理后重试。',
        '扫码已确认，但保存本地配置失败；请稍后在飞书开放平台核对应用并重试。',
        '补齐权限失败，请稍后重试或在飞书开放平台手动调整。',
      ],
      en: [
        'The QR code has expired. Please get a new one.',
        'The authorization to add permissions in Feishu was denied or cancelled.',
        'Failed to generate the QR code. Please try again.',
        'Unable to connect to the Feishu QR code service. Check your network or proxy and try again.',
        'The scan was confirmed, but saving the local configuration failed. Verify the app in the Feishu Open Platform and try again later.',
        'Failed to add permissions. Please try again later or adjust them manually in the Feishu Open Platform.',
      ],
    },
  ];
  for (const { mode, codes, zh, en } of cases) {
    codes.forEach((code, index) => {
      assert.deepEqual(registrationErrorInfo(code, mode), { code, message: zh[index] });
      assert.deepEqual(registrationErrorInfo(code, mode, 'zh-CN'), { code, message: zh[index] });
      assert.deepEqual(registrationErrorInfo(code, mode, 'en-US'), { code, message: en[index] });
      assert.equal(/[\u3400-\u9fff]/.test(en[index]), false);
      withLocale('en-US', () => {
        assert.deepEqual(registrationErrorInfo(code, mode), { code, message: en[index] });
      });
    });
  }
});

test('registrationErrorInfo normalizes codes and chooses explicit locale over ambient locale', () => {
  assert.deepEqual(registrationErrorInfo('expired_token'), {
    code: 'expired',
    message: '二维码已过期，请重新获取。',
  });
  assert.deepEqual(registrationErrorInfo('expired_token', 'create', 'en'), {
    code: 'expired',
    message: 'The QR code has expired. Please get a new one.',
  });
  assert.deepEqual(registrationErrorInfo('ERR_TLS_CERT_ALTNAME_INVALID', 'update', 'en-US'), {
    code: 'network_failed',
    message: 'Unable to connect to the Feishu QR code service. Check your network or proxy and try again.',
  });
  assert.deepEqual(registrationErrorInfo('ECONNRESET', 'create', 'zh-CN'), {
    code: 'network_failed',
    message: '无法连接飞书扫码创建服务，请检查网络或代理后重试。',
  });
  assert.deepEqual(registrationErrorInfo('app_exists', 'update', 'en-US'), {
    code: 'registration_failed',
    message: 'Failed to add permissions. Please try again later or adjust them manually in the Feishu Open Platform.',
  });
  assert.deepEqual(registrationErrorInfo('unknown_failure', 'create', 'en-US'), {
    code: 'registration_failed',
    message: 'Failed to create the bot. Please try again later or create it manually in the Feishu Open Platform.',
  });
  assert.deepEqual(registrationErrorInfo('toString', 'create', 'zh-CN'), {
    code: 'registration_failed',
    message: '创建机器人失败，请稍后重试或在飞书开放平台手动创建。',
  });
  withLocale('en-US', () => {
    assert.deepEqual(registrationErrorInfo('access_denied', 'update', 'zh-CN'), {
      code: 'access_denied',
      message: '飞书权限补齐授权被拒绝或取消。',
    });
    assert.deepEqual(registrationErrorInfo('access_denied', 'update'), {
      code: 'access_denied',
      message: 'The authorization to add permissions in Feishu was denied or cancelled.',
    });
  });
});

test('registration keeps the request locale for deferred errors and leaves the app preset unchanged', async (t) => {
  const timers = [];
  const env = baseOptions({
    now: () => 10_000,
    setTimeoutFn: (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: () => {},
  });
  const manager = new RegistrationManager(env.options);
  t.after(() => manager.dispose());
  withLocale('en-US', () => manager.start({ brand: 'feishu' }));
  const captured = env.options.captured;
  assert.equal(captured.appPreset.name, '{user} 的 AI 同事');
  assert.equal(captured.appPreset.desc, '由 DeepSeek Harness 创建，用来在群聊里协助团队的 AI 同事。');

  captured.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/example', expireIn: 45 });
  await waitFor(() => manager.status().state === 'qr_ready');
  assert.equal(timers.length, 1);
  timers[0].fn();
  const expired = manager.status();
  assert.equal(expired.state, 'expired');
  assert.deepEqual(expired.error, {
    code: 'expired',
    message: 'The QR code has expired. Please get a new one.',
  });
  assert.equal(JSON.stringify(expired).includes('二维码'), false);
});
