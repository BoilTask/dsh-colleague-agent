import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeColleague } from '../src/shared/config.js';
import {
  FeishuGateway,
  FeishuGatewayError,
  verifyFeishuCredentials,
} from '../src/host/feishu-gateway.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(5);
  }
  throw new Error('等待条件超时');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function messageItem(messageId, msgType, content, extra = {}) {
  return {
    message_id: messageId,
    chat_id: 'oc_group1',
    msg_type: msgType,
    create_time: '1700000000000',
    update_time: '1700000000000',
    deleted: false,
    body: { content: typeof content === 'string' ? content : JSON.stringify(content) },
    ...extra,
  };
}

function messageGetResponse(...items) {
  return { code: 0, msg: 'success', data: { items } };
}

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
          chat: {
            get: async (payload) => {
              this.calls.push(['chatGet', payload]);
              if (state.chatResponder) return state.chatResponder(payload);
              return { code: 0, data: { name: '研发群', chat_mode: 'group' } };
            },
          },
          chatMembers: {
            isInChat: async (payload) => {
              this.calls.push(['isInChat', payload]);
              if (state.isInChatResponder) return state.isInChatResponder(payload);
              return { code: 0, data: { is_in_chat: true } };
            },
          },
          message: {
            get: async (payload, options) => {
              this.calls.push(['messageGet', payload, options]);
              if (state.messageGetResponder) return state.messageGetResponder(payload, options);
              return { code: 0, data: { items: [] } };
            },
            reply: async (payload) => {
              this.calls.push(['reply', payload]);
              if (state.replyResponder) return state.replyResponder(payload);
              return { code: 0, data: { message_id: 'om_reply_1' } };
            },
            create: async (payload) => {
              this.calls.push(['create', payload]);
              if (state.createResponder) return state.createResponder(payload);
              return { code: 0, data: { message_id: 'om_sent_1' } };
            },
            patch: async (payload) => {
              this.calls.push(['patch', payload]);
              if (state.patchResponder) return state.patchResponder(payload);
              return { code: 0, data: {} };
            },
            delete: async (payload) => {
              this.calls.push(['delete', payload]);
              if (state.deleteResponder) return state.deleteResponder(payload);
              return { code: 0, data: {} };
            },
            list: async (payload) => {
              this.calls.push(['list', payload]);
              if (state.listResponder) return state.listResponder(payload);
              return { code: 0, data: { items: [], has_more: false } };
            },
          },
          messageReaction: {
            create: async (payload) => {
              this.calls.push(['reactionCreate', payload]);
              if (state.reactionCreateResponder) return state.reactionCreateResponder(payload);
              return { code: 0, data: { reaction_id: 'reaction_1' } };
            },
            delete: async (payload) => {
              this.calls.push(['reactionDelete', payload]);
              if (state.reactionDeleteResponder) return state.reactionDeleteResponder(payload);
              return { code: 0, data: {} };
            },
          },
          messageResource: {
            get: async (payload) => {
              this.calls.push(['messageResourceGet', payload]);
              if (state.resourceResponder) return state.resourceResponder(payload);
              return { getReadableStream: () => Readable.from([Buffer.from('resource-bytes')]) };
            },
          },
          image: {
            create: async (payload) => {
              this.calls.push(['imageCreate', payload]);
              if (state.imageResponder) return state.imageResponder(payload);
              return { image_key: 'img_uploaded' };
            },
          },
          file: {
            create: async (payload) => {
              this.calls.push(['fileCreate', payload]);
              if (state.fileResponder) return state.fileResponder(payload);
              return { file_key: 'file_uploaded' };
            },
          },
        },
      };
      this.contact = {
        v3: {
          user: {
            get: async (payload) => {
              this.calls.push(['userGet', payload]);
              if (state.userResponder) return state.userResponder(payload);
              return { code: 0, data: { user: { name: '张三' } } };
            },
          },
        },
      };
      this.cardkit = {
        v1: {
          card: {
            create: async (payload) => {
              this.calls.push(['cardCreate', payload]);
              if (state.cardkitResponder) return state.cardkitResponder('cardCreate', payload);
              return { code: 0, data: { card_id: 'card_1' } };
            },
            update: async (payload) => {
              this.calls.push(['cardUpdate', payload]);
              if (state.cardkitResponder) return state.cardkitResponder('cardUpdate', payload);
              return { code: 0, data: {} };
            },
            settings: async (payload) => {
              this.calls.push(['cardSettings', payload]);
              if (state.cardkitResponder) return state.cardkitResponder('cardSettings', payload);
              return { code: 0, data: {} };
            },
          },
          cardElement: {
            content: async (payload) => {
              this.calls.push(['cardElementContent', payload]);
              if (state.cardkitResponder) return state.cardkitResponder('cardElementContent', payload);
              return { code: 0, data: {} };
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
  const chatUpdates = [];
  const gateway = new FeishuGateway({
    sdk,
    logger: silentLogger,
    connectTimeoutMs: 1000,
    onMessage: async (colleagueId, payload) => received.push({ colleagueId, payload }),
    onRecall: async (colleagueId, payload) => recalls.push({ colleagueId, payload }),
    onChatUpdated: async (colleagueId, payload) => chatUpdates.push({ colleagueId, payload }),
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
  await state.websockets[0].emit('im.chat.updated_v1', { event_id: 'evt_chat', chat_id: 'oc_1', after_change: { name: '新群名' } });
  assert.equal(received.length, 1);
  assert.equal(received[0].colleagueId, 'xiaotong');
  assert.equal(received[0].payload.message.message_id, 'om_1');
  assert.equal(recalls.length, 1);
  assert.equal(chatUpdates.length, 1);
  assert.equal(chatUpdates[0].payload.after_change.name, '新群名');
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

test('stopReceiving closes the inbound long connection but keeps outbound HTTP available for draining replies', async (t) => {
  const { sdk, state } = createFakeSdk();
  const received = [];
  const gateway = new FeishuGateway({
    sdk,
    logger: silentLogger,
    connectTimeoutMs: 1000,
    onMessage: async (_colleagueId, payload) => received.push(payload),
  });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const ws = state.websockets[0];
  await gateway.stopReceivingAll();
  assert.equal(ws.closed, true);
  assert.equal(ws.forceClosed, true);
  assert.equal(gateway.getStatus('xiaotong').state, 'stopped');
  await ws.emit('im.message.receive_v1', { message: { message_id: 'om_late' } });
  assert.equal(received.length, 0);
  const reply = await gateway.replyText('xiaotong', 'om_1', '收尾');
  assert.deepEqual(reply, { providerMessageId: 'om_reply_1' });
  await gateway.ensureConnected(testColleague(), 'secret-value');
  assert.equal(state.websockets.length, 2);
  assert.equal(gateway.getStatus('xiaotong').state, 'connected');
});

test('sendCard creates an interactive message with serialized card content', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];
  const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: '结论' }] } };

  const sent = await gateway.sendCard('xiaotong', 'oc_group1', card);
  assert.deepEqual(sent, { providerMessageId: 'om_sent_1' });
  assert.equal(client.calls[0][0], 'create');
  assert.deepEqual(client.calls[0][1], {
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: 'oc_group1', msg_type: 'interactive', content: JSON.stringify(card) },
  });
  await assert.rejects(() => gateway.sendCard('missing', 'oc_group1', card), /尚未连接/);
  await assert.rejects(() => gateway.sendCard('xiaotong', '', card), /目标群 chat_id 为空/);
  await assert.rejects(() => gateway.sendCard('xiaotong', 'oc_group1', null), /卡片内容应为对象/);
  await assert.rejects(() => gateway.sendCard('xiaotong', 'oc_group1', { text: 'x'.repeat(30001) }), /超过 30KB/);
});

test('downloadMessageResource passes the resource type and returns the readable stream', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];

  const downloaded = await gateway.downloadMessageResource('xiaotong', 'om_1', 'img_abc', { type: 'image' });
  const chunks = [];
  for await (const chunk of downloaded.stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'resource-bytes');
  assert.deepEqual(client.calls.at(-1), ['messageResourceGet', {
    path: { message_id: 'om_1', file_key: 'img_abc' },
    params: { type: 'image' },
  }]);

  state.resourceResponder = () => ({ getReadableStream: () => Readable.from([]) });
  const empty = await gateway.downloadMessageResource('xiaotong', 'om_1', 'file_1');
  assert.equal(typeof empty.stream[Symbol.asyncIterator], 'function');
  assert.equal(client.calls.at(-1)[1].params.type, 'file');

  state.resourceResponder = () => { throw new Error('resource denied'); };
  await assert.rejects(
    () => gateway.downloadMessageResource('xiaotong', 'om_1', 'file_1'),
    (error) => error instanceof FeishuGatewayError && /下载消息资源失败/.test(error.message),
  );
  await assert.rejects(() => gateway.downloadMessageResource('xiaotong', 'om_1', 'file_1', { type: 'bad' }), /类型无效/);
});

test('uploadImage, uploadFile and replyMedia call the expected SDK methods', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];
  const filePath = fileURLToPath(new URL('./feishu-gateway.test.mjs', import.meta.url));

  const image = await gateway.uploadImage('xiaotong', filePath);
  assert.deepEqual(image, { imageKey: 'img_uploaded' });
  const imageCall = client.calls.at(-1);
  assert.equal(imageCall[0], 'imageCreate');
  assert.equal(imageCall[1].data.image_type, 'message');
  assert.equal(typeof imageCall[1].data.image.pipe, 'function');

  const file = await gateway.uploadFile('xiaotong', filePath, { fileType: 'stream', fileName: 'report.html' });
  assert.deepEqual(file, { fileKey: 'file_uploaded' });
  const fileCall = client.calls.at(-1);
  assert.equal(fileCall[0], 'fileCreate');
  assert.equal(fileCall[1].data.file_type, 'stream');
  assert.equal(fileCall[1].data.file_name, 'report.html');
  assert.equal(typeof fileCall[1].data.file.pipe, 'function');

  const video = await gateway.uploadFile('xiaotong', filePath, { fileType: 'mp4', fileName: 'clip.mp4', duration: 5000 });
  assert.deepEqual(video, { fileKey: 'file_uploaded' });
  assert.equal(client.calls.at(-1)[1].data.duration, 5000);

  const reply = await gateway.replyMedia('xiaotong', 'om_1', {
    msgType: 'image',
    content: { image_key: 'img_uploaded' },
  }, { replyInThread: true });
  assert.deepEqual(reply, { providerMessageId: 'om_reply_1' });
  assert.deepEqual(client.calls.at(-1), ['reply', {
    path: { message_id: 'om_1' },
    data: {
      msg_type: 'image',
      content: JSON.stringify({ image_key: 'img_uploaded' }),
      reply_in_thread: true,
    },
  }]);

  state.imageResponder = () => ({ code: 234006, msg: 'file size exceed' });
  await assert.rejects(
    () => gateway.uploadImage('xiaotong', filePath),
    (error) => error instanceof FeishuGatewayError && error.outcome === 'failed' && /上传图片失败/.test(error.message),
  );
  state.imageResponder = () => ({ code: 0, msg: 'success', data: { image_key: 'img_wrapped' } });
  assert.deepEqual(await gateway.uploadImage('xiaotong', filePath), { imageKey: 'img_wrapped' });
  state.fileResponder = () => ({ code: 0, msg: 'success', data: { file_key: 'file_wrapped' } });
  assert.deepEqual(
    await gateway.uploadFile('xiaotong', filePath, { fileName: 'a.txt' }),
    { fileKey: 'file_wrapped' },
  );
  state.fileResponder = () => ({ code: 234006, msg: 'file size exceed' });
  await assert.rejects(
    () => gateway.uploadFile('xiaotong', filePath, { fileName: 'a.txt' }),
    (error) => error instanceof FeishuGatewayError
      && error.outcome === 'failed'
      && error.code === 234006
      && /上传文件失败（code 234006）：file size exceed/.test(error.message),
  );
  state.fileResponder = () => ({ code: 0, data: {} });
  await assert.rejects(() => gateway.uploadFile('xiaotong', filePath, { fileName: 'a.txt' }), /未返回文件 Key/);
  await assert.rejects(() => gateway.replyMedia('xiaotong', 'om_1', { msgType: 'sticker', content: {} }), /不支持的媒体消息类型/);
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

test('replyCard, updateCard and reactions call the expected SDK methods', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];
  const card = {
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: '小同' }, template: 'blue' },
    body: { elements: [{ tag: 'markdown', content: '正在处理…' }] },
  };
  const reply = await gateway.replyCard('xiaotong', 'om_1', card, { replyInThread: true });
  assert.deepEqual(reply, { providerMessageId: 'om_reply_1' });
  assert.equal(client.calls[0][0], 'reply');
  assert.equal(client.calls[0][1].path.message_id, 'om_1');
  assert.equal(client.calls[0][1].data.msg_type, 'interactive');
  assert.equal(client.calls[0][1].data.reply_in_thread, true);
  assert.deepEqual(JSON.parse(client.calls[0][1].data.content), card);

  const answer = { ...card, body: { elements: [{ tag: 'markdown', content: '**完成**' }] } };
  const updated = await gateway.updateCard('xiaotong', 'om_reply_1', answer);
  assert.deepEqual(updated, { messageId: 'om_reply_1' });
  assert.equal(client.calls[1][0], 'patch');
  assert.equal(client.calls[1][1].path.message_id, 'om_reply_1');
  assert.deepEqual(JSON.parse(client.calls[1][1].data.content), answer);

  const reaction = await gateway.addReaction('xiaotong', 'om_1', 'OnIt');
  assert.deepEqual(reaction, { reactionId: 'reaction_1' });
  assert.equal(client.calls[2][0], 'reactionCreate');
  assert.deepEqual(client.calls[2][1], {
    path: { message_id: 'om_1' },
    data: { reaction_type: { emoji_type: 'OnIt' } },
  });
  assert.deepEqual(await gateway.removeReaction('xiaotong', 'om_1', 'reaction_1'), { removed: true });
  assert.equal(client.calls[3][0], 'reactionDelete');
  assert.deepEqual(client.calls[3][1], { path: { message_id: 'om_1', reaction_id: 'reaction_1' } });

  await assert.rejects(() => gateway.replyCard('xiaotong', 'om_1', null), /卡片内容应为对象/);
  await assert.rejects(() => gateway.updateCard('xiaotong', 'om_1', { ...card, big: 'x'.repeat(31000) }), /30KB/);
  await assert.rejects(() => gateway.replyCard('xiaotong', '', card), /回复目标 message_id 为空/);
  await assert.rejects(() => gateway.addReaction('xiaotong', 'om_1', ''), /表情类型为空/);
  await assert.rejects(() => gateway.removeReaction('xiaotong', 'om_1', ''), /参数不完整/);
});

test('listChatMessages pages through chat history and maps errors with the Feishu code', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];
  state.listResponder = (payload) => {
    if (!payload.params.page_token) {
      return { code: 0, data: { items: [{ message_id: 'om_3' }, { message_id: 'om_2' }], has_more: true, page_token: 'next-1' } };
    }
    return { code: 0, data: { items: [{ message_id: 'om_1' }], has_more: false } };
  };
  const items = await gateway.listChatMessages('xiaotong', 'oc_group1', { max: 3 });
  assert.deepEqual(items.map((item) => item.message_id), ['om_3', 'om_2', 'om_1']);
  assert.equal(client.calls[0][0], 'list');
  assert.deepEqual(client.calls[0][1], {
    params: { container_id_type: 'chat', container_id: 'oc_group1', sort_type: 'ByCreateTimeDesc', page_size: 3 },
  });
  assert.equal(client.calls[1][1].params.page_size, 1);
  assert.equal(client.calls[1][1].params.page_token, 'next-1');

  state.listResponder = () => ({ code: 230050, msg: 'history invisible' });
  await assert.rejects(() => gateway.listChatMessages('xiaotong', 'oc_group1'), (error) => {
    assert.ok(error instanceof FeishuGatewayError);
    assert.equal(error.code, 230050);
    assert.equal(error.outcome, 'failed');
    assert.match(error.message, /230050/);
    return true;
  });
  await assert.rejects(() => gateway.listChatMessages('xiaotong', ''), /chat_id 为空/);
});

test('getChatInfo reads group names and falls back to the peer user name for private chats', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];

  const group = await gateway.getChatInfo('xiaotong', 'oc_group1');
  assert.deepEqual(group, { name: '研发群', chatMode: 'group', groupMessageType: '' });
  assert.deepEqual(client.calls[0], ['chatGet', { path: { chat_id: 'oc_group1' } }]);

  state.chatResponder = () => ({ code: 0, data: { name: '', chat_mode: 'p2p' } });
  const direct = await gateway.getChatInfo('xiaotong', 'oc_dm1', { peerOpenId: 'ou_alice' });
  assert.deepEqual(direct, { name: '张三', chatMode: 'p2p', groupMessageType: '' });

  state.chatResponder = () => ({ code: 0, data: { name: '话题群', chat_mode: 'group', group_message_type: 'thread' } });
  const topicChat = await gateway.getChatInfo('xiaotong', 'oc_topic1');
  assert.deepEqual(topicChat, { name: '话题群', chatMode: 'group', groupMessageType: 'thread' });
  const userCall = client.calls.find((call) => call[0] === 'userGet');
  assert.deepEqual(userCall[1], {
    path: { user_id: 'ou_alice' },
    params: { user_id_type: 'open_id' },
  });

  state.chatResponder = () => ({ code: 99991672, msg: 'permission denied' });
  await assert.rejects(() => gateway.getChatInfo('xiaotong', 'oc_group1'), (error) => {
    assert.ok(error instanceof FeishuGatewayError);
    assert.equal(error.code, 99991672);
    assert.match(error.message, /读取会话信息失败/);
    return true;
  });
  await assert.rejects(() => gateway.getChatInfo('xiaotong', ''), /chat_id 为空/);
});

test('getUserDisplayName resolves and caches display names, falling back to empty on failure', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];

  state.userResponder = () => ({ code: 0, data: { user: { name: '欧阳天' } } });
  assert.equal(await gateway.getUserDisplayName('xiaotong', 'ou_alice'), '欧阳天');
  assert.equal(await gateway.getUserDisplayName('xiaotong', 'ou_alice'), '欧阳天');
  assert.equal(client.calls.filter((call) => call[0] === 'userGet').length, 1);

  state.userResponder = () => ({ code: 0, data: { user: { nickname: '小李' } } });
  assert.equal(await gateway.getUserDisplayName('xiaotong', 'ou_bob'), '小李');
  assert.deepEqual(client.calls.at(-1), ['userGet', { path: { user_id: 'ou_bob' }, params: { user_id_type: 'open_id' } }]);

  state.userResponder = () => ({ code: 41050, msg: 'no permission' });
  assert.equal(await gateway.getUserDisplayName('xiaotong', 'ou_carol'), '');
  state.userResponder = async () => { throw new Error('network down'); };
  assert.equal(await gateway.getUserDisplayName('xiaotong', 'ou_dave'), '');
  state.userResponder = () => ({ code: 0, data: { user: { name: '不应查询' } } });
  const callsBefore = client.calls.length;
  assert.equal(await gateway.getUserDisplayName('xiaotong', 'cli_not-a-user'), '');
  assert.equal(client.calls.length, callsBefore);
});

test('isInChat reports bot membership and classifies malformed or failed responses', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];
  assert.equal(await gateway.isInChat('xiaotong', 'oc_group1'), true);
  assert.deepEqual(client.calls[0], ['isInChat', { path: { chat_id: 'oc_group1' } }]);
  state.isInChatResponder = () => ({ code: 0, data: { is_in_chat: false } });
  assert.equal(await gateway.isInChat('xiaotong', 'oc_group1'), false);
  state.isInChatResponder = () => ({ code: 0, data: {} });
  await assert.rejects(() => gateway.isInChat('xiaotong', 'oc_group1'), (error) => {
    assert.ok(error instanceof FeishuGatewayError);
    assert.equal(error.protocol, true);
    return true;
  });
  state.isInChatResponder = () => ({ code: 230002, msg: 'bot not in chat' });
  await assert.rejects(() => gateway.isInChat('xiaotong', 'oc_group1'), (error) => {
    assert.ok(error instanceof FeishuGatewayError);
    assert.equal(error.code, 230002);
    assert.equal(error.outcome, 'failed');
    return true;
  });
  state.isInChatResponder = async () => { throw new Error('network down'); };
  await assert.rejects(() => gateway.isInChat('xiaotong', 'oc_group1'), (error) => {
    assert.equal(error.outcome, 'unknown');
    return true;
  });
  await assert.rejects(() => gateway.isInChat('xiaotong', ''), /chat_id 为空/);
});

test('cleanup client only exposes card patch, streaming close and reaction removal without opening a long connection', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  const cleanup = await gateway.createCleanupClient(testColleague(), 'secret-value');
  assert.equal(state.clients.length, 1);
  assert.equal(state.websockets.length, 0, '清理客户端不建立长连接');
  const client = state.clients[0];
  await cleanup.updateCard('om_card_1', { schema: '2.0', header: {}, body: { elements: [] } });
  const patchCall = client.calls.find((call) => call[0] === 'patch');
  assert.equal(patchCall[1].path.message_id, 'om_card_1');
  assert.ok(patchCall[1].data.content.includes('"schema"'));
  await cleanup.closeStreaming('cardkit_1', 3);
  const settingsCall = client.calls.find((call) => call[0] === 'cardSettings');
  assert.equal(settingsCall[1].path.card_id, 'cardkit_1');
  assert.equal(settingsCall[1].data.sequence, 3);
  assert.deepEqual(JSON.parse(settingsCall[1].data.settings), { config: { streaming_mode: false } });
  await cleanup.removeReaction('om_card_1', 'reaction_1');
  const reactionCall = client.calls.find((call) => call[0] === 'reactionDelete');
  assert.deepEqual(reactionCall[1].path, { message_id: 'om_card_1', reaction_id: 'reaction_1' });
  await assert.rejects(() => cleanup.updateCard('', {}), /卡片消息 ID 为空/);
  await assert.rejects(() => cleanup.closeStreaming('cardkit_1', 0), /序号无效/);
  await assert.rejects(() => cleanup.removeReaction('om_card_1', ''), /参数不完整/);
  await assert.rejects(() => gateway.createCleanupClient(testColleague(), ''), /App Secret 未配置/);
  assert.equal('replyText' in cleanup, false);
  assert.equal('replyCard' in cleanup, false);
  assert.equal('createCardEntity' in cleanup, false);
});

test('CardKit methods create, reply, update, stream text and close streaming with sequence', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];
  const card = {
    schema: '2.0',
    config: { update_multi: true, streaming_mode: true },
    header: { title: { tag: 'plain_text', content: '小同' } },
    body: { elements: [{ tag: 'markdown', element_id: 'answer', content: ' ' }] },
  };
  assert.deepEqual(await gateway.createCardEntity('xiaotong', card), { cardId: 'card_1' });
  assert.equal(client.calls[0][0], 'cardCreate');
  assert.equal(client.calls[0][1].data.type, 'card_json');
  assert.deepEqual(JSON.parse(client.calls[0][1].data.data), card);

  assert.deepEqual(await gateway.replyCardEntity('xiaotong', 'om_1', 'card_1', { replyInThread: true }), { providerMessageId: 'om_reply_1' });
  assert.equal(client.calls[1][0], 'reply');
  assert.equal(client.calls[1][1].data.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(client.calls[1][1].data.content), { type: 'card', data: { card_id: 'card_1' } });
  assert.equal(client.calls[1][1].data.reply_in_thread, true);

  await gateway.updateCardEntity('xiaotong', 'card_1', card, 1);
  assert.equal(client.calls[2][0], 'cardUpdate');
  assert.equal(client.calls[2][1].path.card_id, 'card_1');
  assert.equal(client.calls[2][1].data.sequence, 1);
  assert.equal(client.calls[2][1].data.card.type, 'card_json');
  assert.deepEqual(JSON.parse(client.calls[2][1].data.card.data), card);

  await gateway.updateCardElementContent('xiaotong', 'card_1', 'answer', '你好', 2);
  assert.equal(client.calls[3][0], 'cardElementContent');
  assert.deepEqual(client.calls[3][1], {
    path: { card_id: 'card_1', element_id: 'answer' },
    data: { content: '你好', sequence: 2 },
  });

  await gateway.updateCardSettings('xiaotong', 'card_1', { config: { streaming_mode: false } }, 3);
  assert.equal(client.calls[4][0], 'cardSettings');
  assert.equal(client.calls[4][1].path.card_id, 'card_1');
  assert.equal(client.calls[4][1].data.sequence, 3);
  assert.deepEqual(JSON.parse(client.calls[4][1].data.settings), { config: { streaming_mode: false } });

  state.cardkitResponder = (action) => (action === 'cardCreate'
    ? { code: 230027, msg: 'permission denied' }
    : { code: 300317, msg: 'sequence not incremented' });
  await assert.rejects(() => gateway.createCardEntity('xiaotong', card), (error) => {
    assert.ok(error instanceof FeishuGatewayError);
    assert.equal(error.code, 230027);
    assert.match(error.message, /创建卡片实体失败/);
    return true;
  });
  await assert.rejects(() => gateway.updateCardEntity('xiaotong', 'card_1', card, 1), /更新卡片实体失败/);
  await assert.rejects(() => gateway.updateCardElementContent('xiaotong', 'card_1', 'answer', 'x', 1), /流式更新卡片文本失败/);
  await assert.rejects(() => gateway.updateCardSettings('xiaotong', 'card_1', {}, 1), /更新卡片实体配置失败/);
  await assert.rejects(() => gateway.updateCardEntity('xiaotong', '', card, 1), /卡片实体 ID 为空/);
  await assert.rejects(() => gateway.updateCardEntity('xiaotong', 'card_1', card, 0), /序号无效/);
  await assert.rejects(() => gateway.updateCardElementContent('xiaotong', 'card_1', 'answer', '', 1), /文本为空/);
  await assert.rejects(() => gateway.replyCardEntity('xiaotong', 'om_1', ''), /card_id 为空/);
});

test('card action callbacks are routed to onCardAction and return its toast response', async (t) => {
  const { sdk, state } = createFakeSdk();
  const actions = [];
  const gateway = new FeishuGateway({
    sdk,
    logger: silentLogger,
    connectTimeoutMs: 1000,
    onCardAction: async (colleagueId, payload) => {
      actions.push({ colleagueId, payload });
      return { toast: { type: 'success', content: '已批准' } };
    },
  });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const result = await state.websockets[0].emit('card.action.trigger', {
    event: { operator: { open_id: 'ou_1' }, action: { value: { decision: 'allow' } } },
  });
  assert.deepEqual(result, { toast: { type: 'success', content: '已批准' } });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].colleagueId, 'xiaotong');
  assert.equal(actions[0].payload.event.operator.open_id, 'ou_1');
});

test('getMessage classifies found subtypes, deleted, unavailable and forbidden', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 200 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const respond = (response) => {
    state.messageGetResponder = () => response;
  };

  respond(messageGetResponse(messageItem('om_1', 'text', { text: '你好' })));
  let result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'found');
  assert.equal(result.subtype, 'readable');
  assert.equal(result.found, true);
  assert.equal(result.deleted, false);
  assert.equal(result.item.message_id, 'om_1');
  assert.equal(result.seq, 1);
  assert.equal(result.key, 'xiaotong:om_1');
  assert.equal(result.colleagueId, 'xiaotong');
  assert.equal(result.messageId, 'om_1');

  respond(messageGetResponse(messageItem('om_1', 'text', { text: '   ' })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'found');
  assert.equal(result.subtype, 'confirmed-empty');
  assert.equal(result.seq, 2);

  respond(messageGetResponse(messageItem('om_1', 'interactive', { schema: '2.0', body: { elements: [] } })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.subtype, 'confirmed-empty');

  respond(messageGetResponse(messageItem('om_1', 'post', { title: '', content: [] })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.subtype, 'confirmed-empty');

  respond(messageGetResponse(messageItem('om_1', 'interactive', {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: '标题' } },
    body: { elements: [{ tag: 'markdown', content: '正文' }] },
  })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.subtype, 'readable');

  respond(messageGetResponse(messageItem('om_1', 'interactive', { type: 'card', data: { card_id: 'card_1' } })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'found');
  assert.equal(result.subtype, 'unexpandable');

  respond(messageGetResponse(messageItem('om_1', 'interactive', { foo: 'bar' })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.subtype, 'unexpandable');

  respond(messageGetResponse(messageItem('om_1', 'text', '{broken')));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'found');
  assert.equal(result.subtype, 'parse-error');

  respond(messageGetResponse(messageItem('om_1', 'text', { foo: 1 })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.subtype, 'parse-error');

  respond(messageGetResponse(messageItem('om_1', 'text', { text: 'x' }, { deleted: true })));
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'deleted');
  assert.equal(result.deleted, true);
  assert.equal(result.found, false);
  assert.equal(result.item, null);
  assert.equal(result.subtype, null);

  respond({ code: 230011, msg: 'The message is recalled.' });
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'deleted');
  assert.equal(result.code, 230011);

  respond(messageGetResponse());
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'no-item');
  assert.equal(result.found, false);
  assert.equal(result.deleted, false);
  assert.equal(result.item, null);

  respond(null);
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'empty-response');

  respond({ code: 0, data: {} });
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.reason, 'no-item');

  state.messageGetResponder = () => {
    throw new Error('socket hang up');
  };
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'network-error');

  respond({ code: 99991663, msg: 'token invalid' });
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'unavailable');
  assert.equal(result.code, 99991663);

  respond({ code: 99991672, msg: 'permission denied' });
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'forbidden');
  assert.equal(result.code, 99991672);
  assert.equal(result.found, false);
  assert.equal(result.deleted, false);

  respond({ code: 230002, msg: 'bot not in chat' });
  result = await gateway.getMessage('xiaotong', 'om_1');
  assert.equal(result.status, 'forbidden');
});

test('getMessage single-flights concurrent fetches and tracks per-message seq state', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 500 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const gate = deferred();
  let calls = 0;
  state.messageGetResponder = async () => {
    calls += 1;
    await gate.promise;
    return messageGetResponse(messageItem('om_same', 'text', { text: '共享结果' }));
  };
  const first = gateway.getMessage('xiaotong', 'om_same', { priority: 'background' });
  const second = gateway.getMessage('xiaotong', 'om_same', { priority: 'foreground' });
  await waitFor(() => calls === 1);
  assert.equal(calls, 1);
  assert.equal(gateway.getMessageStats().active, 1);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.status, 'found');
  assert.equal(b.status, 'found');
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 1);
  assert.equal(a.item.message_id, 'om_same');
  assert.equal(gateway.getMessageStats().active, 0);
  assert.deepEqual(gateway.getMessageSeq('xiaotong', 'om_same'), { seq: 1, appliedSeq: 1 });
  assert.deepEqual(gateway.applyMessageSeq('xiaotong', 'om_same', 1), { accepted: true, appliedSeq: 1 });

  state.messageGetResponder = () => messageGetResponse(messageItem('om_same', 'text', { text: '更新' }));
  const third = await gateway.getMessage('xiaotong', 'om_same');
  assert.equal(third.seq, 2);
  assert.deepEqual(gateway.applyMessageSeq('xiaotong', 'om_same', 1), { accepted: false, appliedSeq: 2 });
  assert.equal(gateway.releaseMessageState('xiaotong', 'om_same'), true);
  assert.equal(gateway.getMessageStats().states, 0);
  const fourth = await gateway.getMessage('xiaotong', 'om_same');
  assert.equal(fourth.seq, 1);
});

test('disconnect preserves per-message seq state so reconnect fetch continues monotonically', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 500 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  state.messageGetResponder = () => messageGetResponse(messageItem('om_reconnect_seq', 'text', { text: '第一次' }));
  const first = await gateway.getMessage('xiaotong', 'om_reconnect_seq');
  assert.equal(first.status, 'found');
  assert.equal(first.seq, 1);
  await gateway.disconnect('xiaotong');
  await gateway.ensureConnected(testColleague(), 'secret-value');
  state.messageGetResponder = () => messageGetResponse(messageItem('om_reconnect_seq', 'text', { text: '第二次' }));
  const second = await gateway.getMessage('xiaotong', 'om_reconnect_seq');
  assert.equal(second.status, 'found');
  assert.equal(second.seq, 2, '重连后 seq 继续单调递增，避免存储层把合法更新误判为旧响应');
});

test('getMessage cancels subscribers independently and aborts the shared request only after the last leaves', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 500 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const gate = deferred();
  const signals = [];
  let calls = 0;
  state.messageGetResponder = async (_payload, options) => {
    calls += 1;
    signals.push(options?.signal ?? null);
    return await gate.promise;
  };
  const backgroundController = new AbortController();
  const background = gateway.getMessage('xiaotong', 'om_shared', {
    signal: backgroundController.signal,
    priority: 'background',
  });
  await waitFor(() => calls === 1);
  const foreground = gateway.getMessage('xiaotong', 'om_shared', { priority: 'foreground' });
  assert.equal(calls, 1);
  assert.equal(signals[0]?.aborted, false);
  backgroundController.abort();
  const backgroundResult = await background;
  assert.equal(backgroundResult.status, 'unavailable');
  assert.equal(backgroundResult.reason, 'cancelled');
  assert.equal(signals[0]?.aborted, false);
  assert.equal(gateway.getMessageStats().active, 1);
  assert.equal(gateway.getMessageStats().subscribers, 1);
  gate.resolve(messageGetResponse(messageItem('om_shared', 'text', { text: '前台仍拿到结果' })));
  const foregroundResult = await foreground;
  assert.equal(foregroundResult.status, 'found');
  assert.equal(foregroundResult.item.message_id, 'om_shared');

  const gate2 = deferred();
  const signals2 = [];
  state.messageGetResponder = async (_payload, options) => {
    signals2.push(options?.signal ?? null);
    return await gate2.promise;
  };
  const controller = new AbortController();
  const pending = gateway.getMessage('xiaotong', 'om_abandon', { signal: controller.signal, timeoutMs: 5000 });
  await waitFor(() => signals2.length === 1);
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, 'unavailable');
  assert.equal(cancelled.reason, 'cancelled');
  assert.equal(signals2[0]?.aborted, true);
  assert.equal(gateway.getMessageStats().active, 1);
  assert.equal(gateway.getMessageStats().flights, 0);
  gate2.resolve(messageGetResponse(messageItem('om_abandon', 'text', { text: '迟到结果' })));
  await waitFor(() => gateway.getMessageStats().active === 0);
  assert.equal(gateway.getMessageStats().flights, 0);
});

test('getMessage limits real in-flight fetches to 3 and serves foreground before background', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 2000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const gates = new Map();
  const started = [];
  state.messageGetResponder = async (payload) => {
    const id = payload.path.message_id;
    started.push(id);
    const gate = deferred();
    gates.set(id, gate);
    return await gate.promise;
  };
  const requests = ['om_a', 'om_b', 'om_c', 'om_d'].map((id) => (
    gateway.getMessage('xiaotong', id, { priority: 'background' })
  ));
  await waitFor(() => started.length === 3);
  assert.deepEqual(started, ['om_a', 'om_b', 'om_c']);
  assert.equal(gateway.getMessageStats().active, 3);
  assert.equal(gateway.getMessageStats().queued, 1);

  const backgroundController = new AbortController();
  const queuedBackground = gateway.getMessage('xiaotong', 'om_e', {
    priority: 'background',
    signal: backgroundController.signal,
  });
  const queuedForeground = gateway.getMessage('xiaotong', 'om_f', { priority: 'foreground' });
  const elevatedForeground = gateway.getMessage('xiaotong', 'om_e', { priority: 'foreground' });
  backgroundController.abort();
  const cancelledBackground = await queuedBackground;
  assert.equal(cancelledBackground.status, 'unavailable');
  assert.equal(cancelledBackground.reason, 'cancelled');
  assert.equal(gateway.getMessageStats().queued, 3);

  gates.get('om_a').resolve(messageGetResponse(messageItem('om_a', 'text', { text: 'a' })));
  await waitFor(() => started.length === 4);
  assert.equal(started[3], 'om_e');
  gates.get('om_b').resolve(messageGetResponse(messageItem('om_b', 'text', { text: 'b' })));
  await waitFor(() => started.length === 5);
  assert.equal(started[4], 'om_f');
  gates.get('om_c').resolve(messageGetResponse(messageItem('om_c', 'text', { text: 'c' })));
  await waitFor(() => started.length === 6);
  assert.equal(started[5], 'om_d');
  for (const id of ['om_e', 'om_f', 'om_d']) {
    gates.get(id).resolve(messageGetResponse(messageItem(id, 'text', { text: id })));
  }
  const results = await Promise.all(requests.concat([queuedForeground, elevatedForeground]));
  assert.equal(results.every((result) => result.status === 'found'), true);
  assert.equal(gateway.getMessageStats().active, 0);
});

test('getMessage starts timeout at slot acquisition, supports deadline, and holds slots until settle', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 30 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const gates = new Map();
  state.messageGetResponder = async (payload) => {
    const id = payload.path.message_id;
    const gate = deferred();
    gates.set(id, gate);
    return await gate.promise;
  };
  const busy = ['om_1', 'om_2', 'om_3'].map((id) => (
    gateway.getMessage('xiaotong', id, { timeoutMs: 5000 })
  ));
  await waitFor(() => gates.size === 3);
  const queued = gateway.getMessage('xiaotong', 'om_4', { timeoutMs: 30 });
  let queuedSettled = false;
  queued.then(() => {
    queuedSettled = true;
  });
  await delay(60);
  assert.equal(queuedSettled, false);
  assert.equal(gateway.getMessageStats().queued, 1);

  const deadlineResult = await gateway.getMessage('xiaotong', 'om_5', { deadline: Date.now() + 15 });
  assert.equal(deadlineResult.status, 'unavailable');
  assert.equal(deadlineResult.reason, 'deadline');

  gates.get('om_1').resolve(messageGetResponse(messageItem('om_1', 'text', { text: '1' })));
  await waitFor(() => gates.has('om_4'));
  const result4 = await queued;
  assert.equal(result4.status, 'unavailable');
  assert.equal(result4.reason, 'timeout');
  assert.equal(gateway.getMessageStats().active, 3);
  gates.get('om_4').resolve(messageGetResponse(messageItem('om_4', 'text', { text: 'late' })));
  await waitFor(() => gateway.getMessageStats().active === 2);
  gates.get('om_2').resolve(messageGetResponse(messageItem('om_2', 'text', { text: '2' })));
  gates.get('om_3').resolve(messageGetResponse(messageItem('om_3', 'text', { text: '3' })));
  const busyResults = await Promise.all(busy);
  assert.equal(busyResults.every((result) => result.status === 'found'), true);
});

test('getMessage aborts in-flight fetches on disconnect without unhandled rejections', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 5000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const gate = deferred();
  const signals = [];
  state.messageGetResponder = async (_payload, options) => {
    signals.push(options?.signal ?? null);
    return await gate.promise;
  };
  const pending = gateway.getMessage('xiaotong', 'om_late');
  await waitFor(() => signals.length === 1);
  await gateway.disconnect('xiaotong');
  const result = await pending;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'disconnected');
  assert.equal(signals[0]?.aborted, true);
  assert.equal(gateway.getMessageStats().active, 1);
  gate.reject(new Error('socket hang up'));
  await waitFor(() => gateway.getMessageStats().active === 0);
  await delay(20);
  assert.deepEqual(unhandled, []);
  await gateway.ensureConnected(testColleague(), 'secret-value');
  state.messageGetResponder = () => messageGetResponse(messageItem('om_ok', 'text', { text: 'ok' }));
  const fresh = await gateway.getMessage('xiaotong', 'om_ok');
  assert.equal(fresh.status, 'found');
  assert.equal(fresh.seq, 1);
});

test('getMessage applies timeout to a subscriber joining an already running single-flight', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 5000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const gate = deferred();
  let calls = 0;
  state.messageGetResponder = async () => {
    calls += 1;
    return await gate.promise;
  };
  const first = gateway.getMessage('xiaotong', 'om_join', { timeoutMs: 5000 });
  await waitFor(() => calls === 1);
  const joined = await gateway.getMessage('xiaotong', 'om_join', { timeoutMs: 20 });
  assert.equal(joined.status, 'unavailable');
  assert.equal(joined.reason, 'timeout');
  assert.equal(joined.seq, 1);
  gate.resolve(messageGetResponse(messageItem('om_join', 'text', { text: 'ok' })));
  const firstResult = await first;
  assert.equal(firstResult.status, 'found');
  assert.equal(firstResult.seq, 1);
});

test('abortMessageFetch aborts one message or all messages for a colleague', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 5000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const gates = new Map();
  state.messageGetResponder = async (payload) => {
    const id = payload.path.message_id;
    const gate = deferred();
    gates.set(id, gate);
    return await gate.promise;
  };
  const one = gateway.getMessage('xiaotong', 'om_one');
  const two = gateway.getMessage('xiaotong', 'om_two');
  await waitFor(() => gates.size === 2);
  assert.equal(gateway.abortMessageFetch('xiaotong', 'om_one'), 1);
  const oneResult = await one;
  assert.equal(oneResult.status, 'unavailable');
  assert.equal(oneResult.reason, 'aborted');
  assert.equal(gateway.getMessageStats().active, 2);
  gates.get('om_one').resolve(messageGetResponse(messageItem('om_one', 'text', { text: 'late' })));
  await waitFor(() => gateway.getMessageStats().active === 1);
  assert.equal(gateway.abortMessageFetch('xiaotong'), 1);
  const twoResult = await two;
  assert.equal(twoResult.status, 'unavailable');
  assert.equal(twoResult.reason, 'aborted');
  gates.get('om_two').reject(new Error('aborted by gateway'));
  await waitFor(() => gateway.getMessageStats().active === 0);
});

test('getMessage runs per-subscriber recheck before returning a result', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, getMessageTimeoutMs: 500 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  state.messageGetResponder = () => messageGetResponse(messageItem('om_recheck', 'text', { text: '内容' }));
  let allowed = false;
  const rejected = await gateway.getMessage('xiaotong', 'om_recheck', { recheck: () => allowed });
  assert.equal(rejected.status, 'unavailable');
  assert.equal(rejected.reason, 'stale');
  allowed = true;
  const accepted = await gateway.getMessage('xiaotong', 'om_recheck', { recheck: () => allowed });
  assert.equal(accepted.status, 'found');
  assert.equal(accepted.seq, 2);
  const thrown = await gateway.getMessage('xiaotong', 'om_recheck', {
    recheck: () => {
      throw new Error('local state broken');
    },
  });
  assert.equal(thrown.status, 'unavailable');
  assert.equal(thrown.reason, 'stale');
});

test('outbound tri-state interface reports sent and public methods keep returning success objects', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const card = { schema: '2.0', body: { elements: [] } };
  const sent = await gateway.outbound.replyText('xiaotong', 'om_1', '你好');
  assert.equal(sent.status, 'sent');
  assert.equal(sent.reasonKind, null);
  assert.equal(sent.operation, 'replyText');
  assert.deepEqual(sent.value, { providerMessageId: 'om_reply_1' });
  assert.equal(sent.error, null);
  assert.deepEqual(sent.outbound, {
    status: 'sent',
    reasonKind: null,
    operation: 'replyText',
    code: 0,
    message: null,
  });
  assert.deepEqual(await gateway.replyText('xiaotong', 'om_1', '你好'), { providerMessageId: 'om_reply_1' });
  const results = await Promise.all([
    gateway.outbound.replyCard('xiaotong', 'om_1', card),
    gateway.outbound.updateCard('xiaotong', 'om_1', card),
    gateway.outbound.createCardEntity('xiaotong', card),
    gateway.outbound.replyCardEntity('xiaotong', 'om_1', 'card_1'),
    gateway.outbound.updateCardEntity('xiaotong', 'card_1', card, 1),
    gateway.outbound.updateCardElementContent('xiaotong', 'card_1', 'answer', '你好', 2),
    gateway.outbound.updateCardSettings('xiaotong', 'card_1', { config: {} }, 3),
    gateway.outbound.addReaction('xiaotong', 'om_1'),
    gateway.outbound.removeReaction('xiaotong', 'om_1', 'reaction_1'),
    gateway.outbound.replyMedia('xiaotong', 'om_1', { msgType: 'image', content: { image_key: 'img_1' } }),
    gateway.outbound.sendText('xiaotong', 'oc_group1', '通知'),
    gateway.outbound.sendCard('xiaotong', 'oc_group1', card),
  ]);
  assert.equal(results.every((item) => item.status === 'sent'), true);
});

test('outbound classifies explicit platform rejections and public methods throw FeishuGatewayError', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const card = { schema: '2.0', body: { elements: [] } };

  state.patchResponder = () => ({ code: 230011, msg: 'message recalled' });
  const patchResult = await gateway.outbound.updateCard('xiaotong', 'om_1', card);
  assert.equal(patchResult.status, 'rejected');
  assert.equal(patchResult.reasonKind, 'platform');
  assert.equal(patchResult.value, null);
  assert.equal(patchResult.outbound.status, 'rejected');
  assert.equal(patchResult.outbound.reasonKind, 'platform');
  assert.equal(patchResult.outbound.operation, 'updateCard');
  assert.equal(patchResult.outbound.code, 230011);
  assert.ok(patchResult.error instanceof FeishuGatewayError);
  await assert.rejects(
    () => gateway.updateCard('xiaotong', 'om_1', card),
    (error) => error instanceof FeishuGatewayError
      && error.outcome === 'failed'
      && error.outbound.status === 'rejected'
      && error.outbound.reasonKind === 'platform'
      && error.outbound.operation === 'updateCard'
      && error.code === 230011,
  );

  state.cardkitResponder = (action) => ({ code: 300317, msg: `rejected ${action}` });
  for (const call of [
    () => gateway.outbound.createCardEntity('xiaotong', card),
    () => gateway.outbound.updateCardEntity('xiaotong', 'card_1', card, 1),
    () => gateway.outbound.updateCardElementContent('xiaotong', 'card_1', 'answer', 'x', 1),
    () => gateway.outbound.updateCardSettings('xiaotong', 'card_1', {}, 1),
  ]) {
    const result = await call();
    assert.equal(result.status, 'rejected');
    assert.equal(result.reasonKind, 'platform');
    assert.equal(result.error.code, 300317);
  }

  state.replyResponder = () => ({ code: 230011, msg: 'message recalled' });
  const reply = await gateway.outbound.replyText('xiaotong', 'om_1', 'x');
  assert.equal(reply.status, 'rejected');
  assert.equal(reply.reasonKind, 'platform');
  assert.equal((await gateway.outbound.replyCard('xiaotong', 'om_1', card)).status, 'rejected');
  assert.equal((await gateway.outbound.replyCardEntity('xiaotong', 'om_1', 'card_1')).status, 'rejected');
  assert.equal((await gateway.outbound.replyMedia('xiaotong', 'om_1', { msgType: 'image', content: { image_key: 'img_1' } })).status, 'rejected');
  state.createResponder = () => ({ code: 230011, msg: 'message recalled' });
  assert.equal((await gateway.outbound.sendText('xiaotong', 'oc_group1', 'x')).status, 'rejected');
  assert.equal((await gateway.outbound.sendCard('xiaotong', 'oc_group1', card)).status, 'rejected');
  state.reactionCreateResponder = () => ({ code: 230027, msg: 'no permission' });
  const reaction = await gateway.outbound.addReaction('xiaotong', 'om_1');
  assert.equal(reaction.status, 'rejected');
  assert.equal(reaction.reasonKind, 'platform');
  assert.equal(reaction.error.code, 230027);
  state.reactionDeleteResponder = () => ({ code: 230027, msg: 'no permission' });
  assert.equal((await gateway.outbound.removeReaction('xiaotong', 'om_1', 'reaction_1')).status, 'rejected');

  state.replyResponder = () => {
    const error = new Error('request failed');
    error.response = { data: { code: 230027, msg: 'no permission' } };
    throw error;
  };
  const thrown = await gateway.outbound.replyText('xiaotong', 'om_1', 'x');
  assert.equal(thrown.status, 'rejected');
  assert.equal(thrown.reasonKind, 'platform');
  assert.equal(thrown.error.code, 230027);
});

test('outbound classifies local validation failures as rejected(pre-send-local) without calling the platform', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const client = state.clients[0];
  const before = client.calls.length;
  const card = { schema: '2.0', body: { elements: [] } };
  const cases = [
    () => gateway.outbound.replyText('xiaotong', 'om_1', '   '),
    () => gateway.outbound.replyCard('xiaotong', 'om_1', null),
    () => gateway.outbound.updateCard('xiaotong', '', card),
    () => gateway.outbound.updateCardEntity('xiaotong', 'card_1', card, 0),
    () => gateway.outbound.updateCardElementContent('xiaotong', 'card_1', 'answer', '', 1),
    () => gateway.outbound.updateCardSettings('xiaotong', 'card_1', {}, 0),
    () => gateway.outbound.addReaction('xiaotong', 'om_1', ''),
    () => gateway.outbound.removeReaction('xiaotong', 'om_1', ''),
    () => gateway.outbound.replyMedia('xiaotong', 'om_1', { msgType: 'sticker', content: {} }),
    () => gateway.outbound.sendText('xiaotong', '', 'x'),
    () => gateway.outbound.sendCard('xiaotong', 'oc_group1', null),
    () => gateway.outbound.replyText('missing', 'om_1', 'x'),
  ];
  for (const call of cases) {
    const result = await call();
    assert.equal(result.status, 'rejected');
    assert.equal(result.reasonKind, 'pre-send-local');
    assert.equal(result.outbound.status, 'rejected');
    assert.equal(result.outbound.reasonKind, 'pre-send-local');
    assert.ok(result.error instanceof FeishuGatewayError);
    assert.equal(result.error.outcome, 'failed');
    assert.equal(result.error.outbound.status, 'rejected');
    assert.equal(result.error.outbound.reasonKind, 'pre-send-local');
  }
  assert.equal(client.calls.length, before);

  const controller = new AbortController();
  controller.abort();
  const aborted = await gateway.outbound.replyText('xiaotong', 'om_1', 'x', { signal: controller.signal });
  assert.equal(aborted.status, 'rejected');
  assert.equal(aborted.reasonKind, 'pre-send-local');
  assert.equal(client.calls.length, before);
  await assert.rejects(
    () => gateway.replyText('xiaotong', 'om_1', '   '),
    (error) => error instanceof FeishuGatewayError
      && error.outbound.status === 'rejected'
      && error.outbound.reasonKind === 'pre-send-local'
      && error.outbound.operation === 'replyText'
      && error.outcome === 'failed',
  );
});

test('outbound classifies empty, incomplete, timeout and network outcomes as unknown', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000, requestTimeoutMs: 5000 });
  t.after(() => gateway.stopAll());
  await gateway.ensureConnected(testColleague(), 'secret-value');
  const card = { schema: '2.0', body: { elements: [] } };
  const expectUnknown = async (resultPromise, operation) => {
    const result = await resultPromise;
    assert.equal(result.status, 'unknown', `${operation} 应为 unknown`);
    assert.equal(result.reasonKind, null);
    assert.equal(result.outbound.status, 'unknown');
    assert.equal(result.outbound.reasonKind, null);
    assert.equal(result.outbound.operation, operation);
    assert.equal(result.value, null);
    assert.ok(result.error instanceof FeishuGatewayError);
    assert.equal(result.error.outcome, 'unknown');
    assert.equal(result.error.outbound.status, 'unknown');
    return result;
  };

  state.patchResponder = () => null;
  await expectUnknown(gateway.outbound.updateCard('xiaotong', 'om_1', card), 'updateCard');
  state.cardkitResponder = () => null;
  await expectUnknown(gateway.outbound.updateCardEntity('xiaotong', 'card_1', card, 1), 'updateCardEntity');
  await expectUnknown(gateway.outbound.updateCardElementContent('xiaotong', 'card_1', 'answer', 'x', 1), 'updateCardElementContent');
  await expectUnknown(gateway.outbound.updateCardSettings('xiaotong', 'card_1', {}, 1), 'updateCardSettings');
  await expectUnknown(gateway.outbound.createCardEntity('xiaotong', card), 'createCardEntity');
  state.replyResponder = () => null;
  await expectUnknown(gateway.outbound.replyText('xiaotong', 'om_1', 'x'), 'replyText');
  await expectUnknown(gateway.outbound.replyCard('xiaotong', 'om_1', card), 'replyCard');
  state.createResponder = () => null;
  await expectUnknown(gateway.outbound.sendText('xiaotong', 'oc_group1', 'x'), 'sendText');
  await expectUnknown(gateway.outbound.sendCard('xiaotong', 'oc_group1', card), 'sendCard');
  state.reactionCreateResponder = () => null;
  await expectUnknown(gateway.outbound.addReaction('xiaotong', 'om_1'), 'addReaction');
  state.reactionDeleteResponder = () => null;
  await expectUnknown(gateway.outbound.removeReaction('xiaotong', 'om_1', 'reaction_1'), 'removeReaction');

  state.patchResponder = () => ({ code: 0 });
  await expectUnknown(gateway.outbound.updateCard('xiaotong', 'om_1', card), 'updateCard');
  state.patchResponder = () => ({ data: {} });
  await expectUnknown(gateway.outbound.updateCard('xiaotong', 'om_1', card), 'updateCard');
  state.replyResponder = () => ({ code: 0, data: {} });
  const missingId = await expectUnknown(gateway.outbound.replyText('xiaotong', 'om_1', 'x'), 'replyText');
  assert.match(missingId.error.message, /未返回回复的 message_id/);
  state.cardkitResponder = () => ({ code: 0, data: {} });
  await expectUnknown(gateway.outbound.createCardEntity('xiaotong', card), 'createCardEntity');
  state.reactionCreateResponder = () => ({ code: 0, data: {} });
  await expectUnknown(gateway.outbound.addReaction('xiaotong', 'om_1'), 'addReaction');

  state.patchResponder = () => {
    throw new Error('socket hang up');
  };
  await expectUnknown(gateway.outbound.updateCard('xiaotong', 'om_1', card), 'updateCard');
  state.patchResponder = () => {
    const error = new Error('timeout of 15000ms exceeded');
    error.code = 'ECONNABORTED';
    throw error;
  };
  await expectUnknown(gateway.outbound.updateCard('xiaotong', 'om_1', card), 'updateCard');

  const never = new Promise(() => {});
  state.patchResponder = () => never;
  const timedOut = await expectUnknown(
    gateway.outbound.updateCard('xiaotong', 'om_1', card, { timeoutMs: 20 }),
    'updateCard',
  );
  assert.match(timedOut.error.message, /超时（20ms）/);

  const controller = new AbortController();
  const pending = gateway.outbound.updateCard('xiaotong', 'om_1', card, { signal: controller.signal });
  await delay(10);
  controller.abort();
  await expectUnknown(pending, 'updateCard');

  state.patchResponder = () => null;
  await assert.rejects(
    () => gateway.updateCard('xiaotong', 'om_1', card),
    (error) => error instanceof FeishuGatewayError
      && error.outcome === 'unknown'
      && error.outbound.status === 'unknown'
      && error.outbound.reasonKind === null,
  );
  await delay(20);
  assert.deepEqual(unhandled, []);
});

test('outbound permission errors record the missing scopes on status until reconnect', async (t) => {
  const { sdk, state } = createFakeSdk();
  const gateway = new FeishuGateway({ sdk, logger: silentLogger, connectTimeoutMs: 1000 });
  t.after(() => gateway.stopAll());
  const colleague = testColleague();
  await gateway.ensureConnected(colleague, 'secret-value');
  assert.equal(gateway.getStatus(colleague.id).permissionError, null);

  state.replyResponder = () => ({
    code: 99991672,
    msg: 'Access denied. One of the following scopes is required: [im:message:send_as_bot, im:message]',
  });
  const result = await gateway.outbound.replyText(colleague.id, 'om_1', '你好');
  assert.equal(result.status, 'rejected');
  assert.equal(result.error.code, 99991672);
  const status = gateway.getStatus(colleague.id);
  assert.equal(status.state, 'connected');
  assert.equal(status.permissionError?.code, 99991672);
  assert.deepEqual(status.permissionError?.scopes, ['im:message:send_as_bot', 'im:message']);
  assert.match(status.permissionError?.message ?? '', /send_as_bot/);
  assert.ok(status.permissionError?.at);

  state.replyResponder = null;
  await gateway.disconnect(colleague.id);
  await gateway.ensureConnected(colleague, 'secret-value');
  assert.equal(gateway.getStatus(colleague.id).permissionError, null);
});
