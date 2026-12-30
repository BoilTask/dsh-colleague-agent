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
          message: {
            reply: async (payload) => {
              this.calls.push(['reply', payload]);
              return { code: 0, data: { message_id: 'om_reply_1' } };
            },
            create: async (payload) => {
              this.calls.push(['create', payload]);
              return { code: 0, data: { message_id: 'om_sent_1' } };
            },
            patch: async (payload) => {
              this.calls.push(['patch', payload]);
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
              return { code: 0, data: { reaction_id: 'reaction_1' } };
            },
            delete: async (payload) => {
              this.calls.push(['reactionDelete', payload]);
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
