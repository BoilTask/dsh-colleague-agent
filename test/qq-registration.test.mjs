import assert from 'node:assert/strict';
import test from 'node:test';
import { QqRegistrationManager } from '../src/host/qq-registration.js';

const silentLogger = { info() {}, warn() {}, error() {} };
const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

function fakeConnector() {
  const state = { calls: [], stops: 0 };
  const startConnect = (callbacks, options) => {
    state.calls.push({ callbacks, options });
    return () => { state.stops += 1; };
  };
  return {
    state,
    startConnect,
    latest() { return state.calls.at(-1); },
  };
}

test('QqRegistrationManager renders the QQ binding QR code and completes create flow', async () => {
  const connector = fakeConnector();
  const completed = [];
  let clock = 1_000_000;
  const manager = new QqRegistrationManager({
    startConnect: connector.startConnect,
    renderQr: async (url) => `<svg data-url="${url}"></svg>`,
    onCompleted: async (result) => {
      completed.push(result);
      return { colleagueId: 'qq-new', label: 'QQ 机器人', appId: result.appId, channel: 'qq', mode: result.mode };
    },
    logger: silentLogger,
    now: () => clock,
  });

  const initial = manager.start({});
  assert.equal(initial.state, 'starting');
  assert.equal(initial.channel, 'qq');
  assert.equal(initial.brand, 'qq');
  assert.equal(initial.mode, 'create');
  assert.equal(initial.attemptId, 'qq-qr-1');
  const first = connector.latest();
  assert.equal(first.options.displayQrCodeToConsole, false);
  assert.equal(first.options.source, 'dsh-colleague-agent');
  assert.ok(first.options.signal instanceof AbortSignal);

  first.callbacks.onQrDisplayed('https://example.invalid/qq-binding');
  await flush();
  let status = manager.status();
  assert.equal(status.state, 'qr_ready');
  assert.match(status.qrSvg, /qq-binding/);
  assert.equal(status.expiresAt, clock + 5 * 60 * 1000);
  assert.equal(status.remainingSeconds, 300);
  assert.equal(status.expired, false);

  clock += 60_000;
  assert.equal(manager.status().remainingSeconds, 240);
  first.callbacks.onQrExpired();
  status = manager.status();
  assert.equal(status.expired, true);
  assert.equal(status.remainingSeconds, 0);
  first.callbacks.onQrDisplayed('https://example.invalid/qq-binding-refreshed');
  await flush();
  status = manager.status();
  assert.match(status.qrSvg, /qq-binding-refreshed/);
  assert.equal(status.expired, false);
  assert.equal(status.remainingSeconds, 300);

  first.callbacks.onSuccess([{ appId: '190000001', appSecret: 'qq-qr-secret' }]);
  assert.equal(manager.status().state, 'saving');
  await flush();
  assert.deepEqual(completed, [{ mode: 'create', colleagueId: null, appId: '190000001', appSecret: 'qq-qr-secret' }]);
  status = manager.status();
  assert.equal(status.state, 'succeeded');
  assert.equal(status.colleagueId, 'qq-new');
  assert.equal(status.label, 'QQ 机器人');
  assert.equal(status.appId, '190000001');
  assert.equal(status.qrSvg, null);
  assert.equal(JSON.stringify(status).includes('qq-qr-secret'), false, '状态快照不得包含 AppSecret');
  assert.equal(manager.active(), false);
});

test('QqRegistrationManager supports updating an existing QQ colleague and validates targets', async () => {
  const connector = fakeConnector();
  const completed = [];
  const manager = new QqRegistrationManager({
    startConnect: connector.startConnect,
    renderQr: async () => '<svg></svg>',
    onCompleted: async (result) => {
      completed.push(result);
      return { colleagueId: result.colleagueId, label: 'QQ 小同', appId: result.appId, channel: 'qq', mode: result.mode };
    },
    logger: silentLogger,
  });
  assert.throws(() => manager.start({ target: 'bad' }), /target/);
  assert.throws(() => manager.start({ target: { colleagueId: '' } }), /colleagueId/);
  assert.throws(() => manager.start({ target: { colleagueId: 'qq-colleague', appId: 'bad app id' } }), /appId/);

  const initial = manager.start({ target: { colleagueId: 'qq-colleague', appId: '190000001', label: 'QQ 小同' } });
  assert.equal(initial.mode, 'update');
  assert.equal(initial.colleagueId, 'qq-colleague');
  assert.equal(initial.appId, '190000001');
  const callbacks = connector.latest().callbacks;
  callbacks.onSuccess([{ appId: '190000002', appSecret: 'updated-secret' }]);
  await flush();
  assert.deepEqual(completed, [{ mode: 'update', colleagueId: 'qq-colleague', appId: '190000002', appSecret: 'updated-secret' }]);
  const status = manager.status();
  assert.equal(status.state, 'succeeded');
  assert.equal(status.mode, 'update');
  assert.equal(status.colleagueId, 'qq-colleague');
  assert.equal(status.label, 'QQ 小同');
  assert.equal(status.appId, '190000002');
});

test('QqRegistrationManager cancels, reports failures and rejects invalid completion results', async () => {
  const connector = fakeConnector();
  const completed = [];
  const manager = new QqRegistrationManager({
    startConnect: connector.startConnect,
    renderQr: async (url) => {
      if (url.includes('bad-render')) throw new Error('render failed');
      return '<svg></svg>';
    },
    onCompleted: async (result) => {
      completed.push(result);
      if (result.appId === 'DUPLICATE') throw Object.assign(new Error('already bound'), { code: 'app_exists' });
      return { colleagueId: 'qq-new', label: 'QQ 机器人', appId: result.appId };
    },
    logger: silentLogger,
  });

  manager.start({});
  const first = connector.latest();
  const cancelled = manager.cancel();
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.qrSvg, null);
  assert.equal(connector.state.stops, 1);
  assert.equal(first.options.signal.aborted, true);
  first.callbacks.onSuccess([{ appId: '190000001', appSecret: 'late-secret' }]);
  await flush();
  assert.equal(completed.length, 0, '取消后的迟到回调必须被忽略');

  manager.start({});
  const second = connector.latest();
  second.callbacks.onFailure(new Error('network down'));
  assert.equal(manager.status().state, 'error');
  assert.equal(manager.status().error.code, 'qq_qr_failed');

  manager.start({});
  const third = connector.latest();
  third.callbacks.onFailure(new Error('已取消'));
  assert.equal(manager.status().state, 'cancelled');

  manager.start({});
  const fourth = connector.latest();
  fourth.callbacks.onQrDisplayed('https://example.invalid/bad-render');
  await flush();
  assert.equal(manager.status().state, 'error');
  assert.equal(manager.status().error.code, 'qr_render_failed');

  manager.start({});
  const fifth = connector.latest();
  fifth.callbacks.onQrDisplayed('https://example.invalid/ok');
  await flush();
  fifth.callbacks.onSuccess([{ appId: 'DUPLICATE', appSecret: 'dup-secret' }]);
  await flush();
  assert.equal(manager.status().state, 'error');
  assert.equal(manager.status().error.code, 'app_exists');
  assert.equal(manager.status().appId, 'DUPLICATE');
  assert.equal(JSON.stringify(manager.status()).includes('dup-secret'), false);

  manager.start({});
  const sixth = connector.latest();
  sixth.callbacks.onSuccess([]);
  assert.equal(manager.status().state, 'error');
  assert.equal(manager.status().error.code, 'qq_qr_failed');

  const throwing = new QqRegistrationManager({
    startConnect: () => { throw new Error('connector unavailable'); },
    renderQr: async () => '<svg></svg>',
    logger: silentLogger,
  });
  const failed = throwing.start({});
  assert.equal(failed.state, 'error');
  assert.equal(failed.error.code, 'qq_qr_failed');
  assert.match(failed.error.message, /connector unavailable/);
  throwing.dispose();
  assert.throws(() => throwing.start({}), /已停止/);

  manager.dispose();
  assert.throws(() => manager.start({}), /已停止/);
});
