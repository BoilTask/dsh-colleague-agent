import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeColleague } from '../src/shared/config.js';
import {
  FeishuGateway,
  FeishuGatewayError,
  verifyFeishuCredentials,
} from '../src/host/feishu-gateway.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function createFakeSdk({ failHttp = null } = {}) {
  const state = { httpCalls: [], clients: [], websockets: [] };
  class FakeEventDispatcher {
    constructor(options) {
      this.options = options;
      this.handlers = {};
    }
    register(handlers) {
      Object.assign(this.handlers, handlers);
      return this;
    }
  }
  class FakeWSClient {
    constructor(params) {
      this.params = params;
      this.closed = false;
      this.started = false;
      this.dispatcher = null;
      state.websockets.push(this);
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
      this.started = true;
      queueMicrotask(() => this.params.onReady?.());
    }
    close({ force } = {}) {
      this.closed = true;
      this.forceClosed = force === true;
    }
    async emit(type, payload) {
      return this.dispatcher.handlers[type]?.(payload);
    }
  }
  class FakeClient {
    constructor(params) {
      this.params = params;
      this.calls = [];
      state.clients.push(this);
      this.im = {
        v1: {
          message: {
            reply: async (payload) => {
              this.calls.push(['reply', payload]);
              return { code: 0, data: { message_id: 'om_reply_1' } };
            },
            create: async (payload) => {
              this.calls.push(['create', payload]);
              return { code: 0, data: { message_id: 'om_sent_1' } };
            },
          },
        },
      };
    }
  }
  const sdk = {
    Client: FakeClient,
    WSClient: FakeWSClient,
    EventDispatcher: FakeEventDispatcher,
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { error: 1, warn: 2, info: 3 },
    defaultHttpInstance: {
      request: async (options) => {
        state.httpCalls.push(options);
        if (failHttp) throw failHttp;
        if (options.url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
          return { code: 0, tenant_access_token: 't-token-value' };
        }
        if (options.url.includes('/open-apis/bot/v3/info')) {
          return { code: 0, bot: { open_id: 'ou_bot', app_name: '小同', activate_status: 2 } };
        }
        throw new Error(`unexpected HTTP call: ${options.url}`);
      },
    },
  };
  return { sdk, state };
}

function testColleague(overrides = {}) {
  return normalizeColleague({
    id: 'xiaotong',
    label: '小同',
    feishu: { appId: 'cli_test123', brand: 'feishu' },
    workspace: 'C:/dsh-colleagues/xiaotong',
    ...overrides,
  });
}

test('connect verifies credentials, opens the WS client, and routes events', async (t) => {
  const { sdk, state } = createFakeSdk();
  const received = [];
  const recalls = [];
  const gateway = new FeishuGateway({
    sdk,
    logger: silentLogger,
    connectTimeoutMs: 1000,
    onMessage: async (colleagueId, payload) => received.push({ colleagueId, payload }),
    onRecall: async (colleagueId, payload) => recalls.push({ colleagueId, payload }),
  });
  t.after(() => gateway.stopAll());
  const colleague = testColleague();
  const status = await gateway.ensureConnected(colleague, 'secret-value');
  assert.equal(status.state, 'connected');
  assert.equal(status.botName, '小同');
  assert.equal(status.botOpenId, 'ou_bot');
  assert.equal(state.httpCalls.length, 2);
  assert.equal(state.websockets.length, 1);
  assert.equal(state.websockets[0].started, true);
  assert.equal(state.websockets[0].params.domain, 0);

  const before = state.websockets.length;
  const again = await gateway.ensureConnected(colleague, 'secret-value');
  assert.equal(again.state, 'connected');
  assert.equal(state.websockets.length, before);

  await state.websockets[0].emit('im.message.receive_v1', { event_id: 'evt_1', message: { message_id: 'om_1' } });
  await state.websockets[0].emit('im.message.recalled_v1', { event_id: 'evt_recall', message_id: 'om_1' });
  assert.equal(received.length, 1);
  assert.equal(received[0].colleagueId, 'xiaotong');
  assert.equal(received[0].payload.message.message_id, 'om_1');
  assert.equal(recalls.length, 1);
});

test('replyText and sendText call the expected SDK methods with JSON text content', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];

  const reply = await gateway.replyText('xiaotong', 'om_1', '你好', { replyInThread: true });
  assert.deepEqual(reply, { providerMessageId: 'om_reply_1' });
  assert.equal(client.calls[0][0], 'reply');
  assert.deepEqual(client.calls[0][1], {
    path: { message_id: 'om_1' },
    data: { msg_type: 'text', content: JSON.stringify({ text: '你好' }), reply_in_thread: true },
  });

  const direct = await gateway.sendText('xiaotong', 'oc_group1', '通知');
  assert.deepEqual(direct, { providerMessageId: 'om_sent_1' });
  assert.equal(client.calls[1][0], 'create');
  assert.deepEqual(client.calls[1][1], {
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: 'oc_group1', msg_type: 'text', content: JSON.stringify({ text: '通知' }) },
  });

  await assert.rejects(() => gateway.replyText('xiaotong', 'om_1', '   '), FeishuGatewayError);
  await assert.rejects(() => gateway.sendText('missing', 'oc_group1', 'x'), /尚未连接/);
  await gateway.disconnect('xiaotong');
  assert.equal(state.websockets[0].closed, true);
  assert.equal(gateway.getStatus('xiaotong').state, 'stopped');
  await assert.rejects(() => gateway.replyText('xiaotong', 'om_1', 'x'), /尚未连接/);
  assert.equal(gateway.getStatus('unknown').state, 'stopped');
});

test('credential verification errors hide secrets and connecting failures leave a failed status', async (t) => {
  const failure = new Error('request failed for super-secret-value with Bearer abcdefghijklmnop');
  const { sdk } = createFakeSdk({ failHttp: failure });
  await assert.rejects(
    () => verifyFeishuCredentials({ sdk, appId: 'cli_test', appSecret: 'super-secret-value' }),
    (error) => {
      assert.ok(error instanceof FeishuGatewayError);
      assert.equal(error.message.includes('super-secret-value'), false);
      assert.equal(error.message.includes('abcdefghijklmnop'), false);
      assert.match(error.message, /\[已隐藏\]/);
      return true;
    },
  );

  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await assert.rejects(() => gateway.ensureConnected(testColleague(), 'super-secret-value'), FeishuGatewayError);
  const status = gateway.getStatus('xiaotong');
  assert.equal(status.state, 'failed');
  assert.equal(status.error.includes('super-secret-value'), false);
  assert.equal(status.error.includes('abcdefghijklmnop'), false);
});
