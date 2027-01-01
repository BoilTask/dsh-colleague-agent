import assert from 'node:assert/strict';
import test from 'node:test';
import { QqGateway, QqGatewayError } from '../src/host/qq-gateway.js';
import { QqChannelAdapter, QQ_CAPABILITIES, QQ_PRESENTATION } from '../src/host/channels/qq-adapter.js';
import { ChannelRegistry } from '../src/host/channels/registry.js';
import { cardToPlainText, normalizeQqInboundMessage, splitQqText } from '../src/host/qq-content.js';
import { buildApprovalCard, buildQuestionCard } from '../src/host/cards.js';

const APP_ID = '190000001';
const SECRET = 'qq-test-secret';
const flush = () => new Promise((resolve) => setImmediate(resolve));

function qqColleague(overrides = {}) {
  return {
    id: 'qq-colleague',
    label: 'QQ 小同',
    channel: 'qq',
    enabled: true,
    qq: { appId: APP_ID, appSecretRef: 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET' },
    groups: { allow: ['qq:GROUP_OPENID'] },
    ...overrides,
  };
}

class FakeQqBot {
  static instances = [];
  static startError = null;
  static sendError = null;

  constructor(options) {
    this.options = options;
    this.handlers = new Map();
    this.sent = [];
    this.stopped = false;
    this.nextId = 1;
    this.end = null;
    FakeQqBot.instances.push(this);
  }

  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }

  emit(event, ...args) {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }

  start() {
    if (FakeQqBot.startError) return Promise.reject(FakeQqBot.startError);
    queueMicrotask(() => this.emit('ready', {}));
    return new Promise((resolve) => { this.end = resolve; });
  }

  stop() {
    this.stopped = true;
    this.end?.();
  }

  async send(payload) {
    this.sent.push(payload);
    if (FakeQqBot.sendError) throw FakeQqBot.sendError;
    return { id: `msg_${this.nextId++}`, timestamp: Date.now() };
  }
}

function makeGateway(options = {}) {
  return new QqGateway({
    sdk: { QQBot: FakeQqBot },
    logger: { info() {}, warn() {}, error() {} },
    connectTimeoutMs: 200,
    requestTimeoutMs: 200,
    ...options,
  });
}

function groupMessage(overrides = {}) {
  return {
    kind: 'group',
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    groupOpenid: 'GROUP_OPENID',
    senderId: 'USER_OPENID',
    senderName: '测试成员',
    content: '<@!BOT_OPENID> 你好',
    messageId: 'MESSAGE_1',
    timestamp: '2027-01-01T12:00:00.000Z',
    mentions: [{ is_you: true, member_openid: 'BOT_OPENID', nickname: '小同' }],
    replyTarget: { scope: 'group', targetId: 'GROUP_OPENID', msgId: 'MESSAGE_1' },
    ...overrides,
  };
}

test('QQ inbound normalization maps group and C2C messages into the internal message shape', () => {
  const received = [];
  const group = normalizeQqInboundMessage(groupMessage());
  assert.equal(group.platform, 'qq');
  assert.equal(group.chatType, 'group');
  assert.equal(group.messageId, 'qq:MESSAGE_1');
  assert.equal(group.chatId, 'qq:GROUP_OPENID');
  assert.equal(group.senderId, 'USER_OPENID');
  assert.equal(group.senderType, 'user');
  assert.equal(group.msgType, 'text');
  assert.equal(group.contentText, '你好');
  assert.equal(group.mentionedAccount, true);
  assert.equal(group.createdAt, Date.parse('2027-01-01T12:00:00.000Z'));
  assert.deepEqual(group.mentions, [{ id: 'BOT_OPENID', name: '小同' }]);

  const c2c = normalizeQqInboundMessage({
    kind: 'c2c',
    senderId: 'USER_OPENID',
    content: '私聊',
    messageId: 'MESSAGE_2',
    timestamp: 1700000000,
  });
  assert.equal(c2c.chatType, 'p2p');
  assert.equal(c2c.chatId, 'qq:USER_OPENID');
  assert.equal(c2c.mentionedAccount, false);
  assert.equal(c2c.createdAt, 1700000000000);

  const image = normalizeQqInboundMessage({
    kind: 'group',
    rawEventType: 'GROUP_MESSAGE_CREATE',
    groupOpenid: 'GROUP_OPENID',
    senderId: 'USER_OPENID',
    content: '',
    messageId: 'MESSAGE_3',
    timestamp: '2027-01-01T12:00:00.000Z',
    attachments: [{ content_type: 'image/png', url: 'https://example.invalid/image.png' }],
  });
  assert.equal(image.contentText, null);
  assert.equal(image.mentionedAccount, false);

  assert.equal(normalizeQqInboundMessage({ kind: 'guild', messageId: 'x' }), null);
  assert.equal(normalizeQqInboundMessage({ kind: 'group', groupOpenid: 'G', senderId: '', messageId: 'x' }), null);
  assert.equal(received.length, 0);
});

test('cardToPlainText flattens Feishu cards for QQ text delivery and splitQqText chunks long replies', () => {
  const card = {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: '小同 · 审批请求' } },
    body: {
      elements: [
        { tag: 'markdown', content: '需要你批准的操作' },
        { tag: 'button', text: { tag: 'plain_text', content: '批准' } },
        { tag: 'markdown', content: '需要你批准的操作' },
      ],
    },
  };
  assert.equal(cardToPlainText(card), '小同 · 审批请求\n需要你批准的操作\n批准');
  assert.equal(cardToPlainText('纯文本'), '纯文本');
  assert.equal(cardToPlainText(null), '');

  assert.deepEqual(splitQqText('abcdef', 2), ['ab', 'cd', 'ef']);
  assert.deepEqual(splitQqText('abc\ndef', 5), ['abc\n', 'def']);
  assert.deepEqual(splitQqText('   ', 5), []);
  assert.deepEqual(splitQqText('', 5), []);
});

test('QQ text fallback keeps approval codes and question answer commands readable', () => {
  const approval = cardToPlainText(buildApprovalCard({
    label: '小同',
    requester: '测试成员',
    toolName: 'run_command',
    summary: 'echo hi',
    code: 'AB12CD',
    expiresAt: Date.now() + 600000,
    status: 'pending',
    approvalId: 'approval-1',
    authorizedPeople: [{ id: 'USER_OPENID' }],
  }));
  assert.match(approval, /审批码：AB12CD/);
  assert.match(approval, /批准 AB12CD/);
  assert.doesNotMatch(approval, /\*\*|<font|`/);

  const question = cardToPlainText(buildQuestionCard({
    label: '小同',
    requester: '测试成员',
    code: 'CD34EF',
    questions: [{ id: 'q1', prompt: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
    status: 'pending',
    questionId: 'question-1',
  }));
  assert.match(question, /回答码：CD34EF/);
  assert.match(question, /回答 CD34EF/);
  assert.doesNotMatch(question, /\*\*|<font/);

  const settled = cardToPlainText(buildApprovalCard({
    label: '小同', requester: '测试成员', toolName: 'run_command', summary: 'echo hi',
    code: 'AB12CD', expiresAt: Date.now(), status: 'approved', approvalId: 'approval-1', decidedBy: 'USER_OPENID',
  }));
  assert.match(settled, /已批准/);
  assert.doesNotMatch(settled, /批准 AB12CD/);
});

test('QqGateway connects through the official SDK surface, normalizes inbound messages and replies passively', async () => {
  FakeQqBot.instances = [];
  FakeQqBot.startError = null;
  FakeQqBot.sendError = null;
  const received = [];
  const gateway = makeGateway({ onMessage: (id, message) => received.push({ id, message }) });
  const status = await gateway.connect(qqColleague(), SECRET);
  assert.equal(status.state, 'connected');
  assert.equal(status.appId, APP_ID);
  const bot = FakeQqBot.instances[0];
  assert.equal(bot.options.transport, 'websocket');
  assert.equal(bot.options.tokenPrefetch, 'sync');
  assert.equal(bot.options.markdownSupport, false);
  assert.equal(bot.options.accountId, 'qq-colleague');
  assert.equal(bot.options.appSecret, SECRET);

  bot.emit('message', {}, groupMessage());
  await flush();
  assert.equal(received.length, 1);
  assert.equal(received[0].id, 'qq-colleague');
  assert.equal(received[0].message.chatId, 'qq:GROUP_OPENID');
  assert.equal(received[0].message.contentText, '你好');

  await assert.rejects(
    () => gateway.replyText('qq-colleague', 'qq:UNKNOWN', 'x'),
    (error) => error instanceof QqGatewayError && error.outbound?.status === 'rejected',
  );
  const sent = await gateway.replyText('qq-colleague', 'MESSAGE_1', '收到');
  assert.deepEqual(sent, { providerMessageId: 'msg_1' });
  assert.deepEqual(bot.sent[0], {
    target: { scope: 'group', targetId: 'GROUP_OPENID', msgId: 'MESSAGE_1' },
    msgType: 0,
    content: '收到',
    extra: { msg_seq: 1 },
  });

  const proactive = await gateway.sendText('qq-colleague', 'GROUP_OPENID', '群公告');
  assert.equal(proactive.providerMessageId, 'msg_2');
  assert.deepEqual(bot.sent[1].target, { scope: 'group', targetId: 'GROUP_OPENID' });
  assert.equal(bot.sent[1].extra, undefined);
  await assert.rejects(() => gateway.sendText('qq-colleague', 'UNKNOWN_CHAT', 'x'), /尚未找到该 QQ 会话/);

  const structured = await gateway.outbound.replyText('qq-colleague', 'MESSAGE_1', '第二条');
  assert.equal(structured.status, 'sent');
  assert.equal(structured.value.providerMessageId, 'msg_3');
  assert.equal(bot.sent[2].extra.msg_seq, 2);
});

test('QqGateway falls back to proactive delivery when a passive reply is definitely rejected', async () => {
  FakeQqBot.instances = [];
  FakeQqBot.startError = null;
  FakeQqBot.sendError = null;
  const gateway = makeGateway({ maxTextChars: 2 });
  await gateway.connect(qqColleague({ groups: { allow: [] } }), SECRET);
  const bot = FakeQqBot.instances[0];
  bot.emit('message', {}, {
    kind: 'c2c',
    senderId: 'USER_OPENID',
    content: 'hi',
    messageId: 'MESSAGE_C2C',
    timestamp: '2027-01-01T12:00:00.000Z',
    replyTarget: { scope: 'c2c', targetId: 'USER_OPENID', msgId: 'MESSAGE_C2C' },
  });
  await flush();

  let calls = 0;
  const originalSend = bot.send.bind(bot);
  bot.send = async (payload) => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('msg_id expired');
      error.name = 'ApiError';
      error.httpStatus = 400;
      error.bizCode = 40054005;
      bot.sent.push(payload);
      throw error;
    }
    return originalSend(payload);
  };
  const result = await gateway.replyText('qq-colleague', 'MESSAGE_C2C', '长短');
  assert.equal(result.providerMessageId, 'msg_1');
  assert.equal(bot.sent[0].target.msgId, 'MESSAGE_C2C');
  assert.equal(bot.sent[1].target.msgId, undefined);
  assert.equal(bot.sent[1].content, '长短');
  assert.equal(bot.sent[1].extra, undefined);
});

test('QqGateway caps passive replies per message and sends remaining chunks proactively', async () => {
  FakeQqBot.instances = [];
  FakeQqBot.startError = null;
  FakeQqBot.sendError = null;
  const gateway = makeGateway({ maxTextChars: 2 });
  await gateway.connect(qqColleague({ groups: { allow: [] } }), SECRET);
  const bot = FakeQqBot.instances[0];
  bot.emit('message', {}, {
    kind: 'c2c',
    senderId: 'USER_OPENID',
    content: 'hi',
    messageId: 'MESSAGE_C2C',
    timestamp: '2027-01-01T12:00:00.000Z',
    replyTarget: { scope: 'c2c', targetId: 'USER_OPENID', msgId: 'MESSAGE_C2C' },
  });
  await flush();
  await gateway.replyText('qq-colleague', 'MESSAGE_C2C', 'abcdefghij');
  assert.equal(bot.sent.length, 5);
  assert.deepEqual(bot.sent.map((entry) => entry.content), ['ab', 'cd', 'ef', 'gh', 'ij']);
  assert.deepEqual(bot.sent.map((entry) => Boolean(entry.target.msgId)), [true, true, true, true, false]);
  assert.deepEqual(bot.sent.slice(0, 4).map((entry) => entry.extra.msg_seq), [1, 2, 3, 4]);
  assert.equal(bot.sent[4].extra, undefined);
});

test('QqGateway downgrades card replies and card updates to plain text messages', async () => {
  FakeQqBot.instances = [];
  FakeQqBot.startError = null;
  FakeQqBot.sendError = null;
  const gateway = makeGateway();
  const colleague = qqColleague({ groups: { allow: [] } });
  await gateway.connect(colleague, SECRET);
  const bot = FakeQqBot.instances[0];
  bot.emit('message', {}, {
    kind: 'c2c',
    senderId: 'USER_OPENID',
    content: 'hi',
    messageId: 'MESSAGE_C2C',
    timestamp: '2027-01-01T12:00:00.000Z',
    replyTarget: { scope: 'c2c', targetId: 'USER_OPENID', msgId: 'MESSAGE_C2C' },
  });
  await flush();
  const card = (title, body) => ({
    header: { title: { tag: 'plain_text', content: title } },
    body: { elements: [{ tag: 'markdown', content: body }] },
  });
  const sent = await gateway.replyCard('qq-colleague', 'MESSAGE_C2C', card('审批请求', '批准码 AB12CD'), { replyInThread: false });
  assert.equal(sent.providerMessageId, 'msg_1');
  assert.equal(bot.sent[0].content, '审批请求\n批准码 AB12CD');
  assert.equal(bot.sent[0].msgType, 0);

  const updated = await gateway.updateCard('qq-colleague', 'qq:msg_1', card('审批结果', '已批准（仅本次有效）'));
  assert.deepEqual(updated, { messageId: 'msg_1' });
  assert.equal(bot.sent[1].content, '审批结果\n已批准（仅本次有效）');
  assert.equal(bot.sent[1].target.msgId, undefined);

  const missing = await gateway.updateCard('qq-colleague', 'qq:UNKNOWN', card('x', 'y'));
  assert.deepEqual(missing, { messageId: 'UNKNOWN' });
  assert.equal(bot.sent.length, 2);
});

test('QqGateway reports connection failures and credential verification results', async () => {
  FakeQqBot.instances = [];
  FakeQqBot.startError = new Error('identify refused 4914');
  const gateway = makeGateway();
  await assert.rejects(() => gateway.connect(qqColleague(), SECRET), /identify refused 4914/);
  assert.equal(gateway.getStatus('qq-colleague').state, 'failed');
  assert.match(gateway.getStatus('qq-colleague').error, /identify refused 4914/);
  FakeQqBot.startError = null;

  const emptyGateway = makeGateway();
  await assert.rejects(
    () => emptyGateway.connect(qqColleague(), ''),
    (error) => error instanceof QqGatewayError && error.message === 'App Secret 未配置',
  );
  assert.equal(emptyGateway.getStatus('qq-colleague').state, 'failed');

  const calls = [];
  const verifying = makeGateway({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'fake-token', expires_in: 7200 }) };
    },
  });
  const verified = await verifying.verifyCredentials({ appId: APP_ID, appSecret: SECRET });
  assert.equal(verified.appId, APP_ID);
  assert.equal(calls[0].url, 'https://bots.qq.com/app/getAppAccessToken');
  assert.deepEqual(JSON.parse(calls[0].init.body), { appId: APP_ID, clientSecret: SECRET });

  const rejecting = makeGateway({
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ code: 10001, message: 'invalid secret' }) }),
  });
  await assert.rejects(
    () => rejecting.verifyCredentials({ appId: APP_ID, appSecret: SECRET }),
    (error) => error instanceof QqGatewayError && /invalid secret/.test(error.message) && !error.message.includes(SECRET),
  );
});

test('QqGateway disconnects, reconnects and exposes safe stubs for unsupported capabilities', async () => {
  FakeQqBot.instances = [];
  FakeQqBot.startError = null;
  FakeQqBot.sendError = null;
  const gateway = makeGateway();
  const colleague = qqColleague();
  await gateway.connect(colleague, SECRET);
  const first = FakeQqBot.instances[0];
  await gateway.ensureConnected(colleague, SECRET);
  assert.equal(FakeQqBot.instances.length, 1);
  await gateway.connect(colleague, 'another-secret');
  assert.equal(first.stopped, true);
  assert.equal(FakeQqBot.instances.length, 2);
  await gateway.disconnect('qq-colleague');
  assert.equal(FakeQqBot.instances[1].stopped, true);
  assert.equal(gateway.getStatus('qq-colleague').state, 'stopped');

  assert.deepEqual(await gateway.listChatMessages('qq-colleague', 'qq:GROUP_OPENID'), []);
  assert.deepEqual(await gateway.listChatMessagesWindow('qq-colleague', 'qq:GROUP_OPENID', {}), { items: [], hasMore: false, pageToken: '' });
  assert.equal(await gateway.isInChat('qq-colleague', 'qq:GROUP_OPENID'), false);
  assert.deepEqual(await gateway.getChatInfo('qq-colleague', 'qq:GROUP_OPENID'), { name: '', chatMode: '', groupMessageType: '' });
  assert.equal((await gateway.getMessage('qq-colleague', 'qq:MESSAGE_1')).status, 'unavailable');
  assert.deepEqual(gateway.getMessageSeq('qq-colleague', 'qq:MESSAGE_1'), { seq: 0, appliedSeq: 0 });
  assert.deepEqual(gateway.applyMessageSeq('qq-colleague', 'qq:MESSAGE_1', 1), { accepted: true, appliedSeq: 1 });
  assert.equal(gateway.releaseMessageState('qq-colleague', 'qq:MESSAGE_1'), true);
  await assert.rejects(() => gateway.createCardEntity('qq-colleague', {}), /不支持/);
  await assert.rejects(() => gateway.replyMedia('qq-colleague', 'qq:MESSAGE_1', {}), /不支持/);
  const cleanup = await gateway.createCleanupClient({ channel: 'qq', qq: { appId: APP_ID } }, SECRET);
  assert.deepEqual(await cleanup.closeStreaming('card'), { cardId: 'card' });
});

test('QqChannelAdapter declares QQ capabilities, converts IDs at the boundary and routes through ChannelRegistry', async () => {
  FakeQqBot.instances = [];
  FakeQqBot.startError = null;
  FakeQqBot.sendError = null;
  const gateway = makeGateway();
  const adapter = new QqChannelAdapter({ gateway });
  assert.equal(adapter.capabilities, QQ_CAPABILITIES);
  assert.equal(QQ_CAPABILITIES.text, true);
  assert.equal(QQ_CAPABILITIES.cards, false);
  assert.equal(QQ_CAPABILITIES.cardKit, false);
  assert.equal(QQ_CAPABILITIES.attachments, false);
  assert.equal(QQ_CAPABILITIES.history, false);
  assert.equal(adapter.presentation, QQ_PRESENTATION);
  assert.equal(QQ_PRESENTATION.platform, 'qq');

  await gateway.connect(qqColleague(), SECRET);
  const bot = FakeQqBot.instances[0];
  bot.emit('message', {}, groupMessage());
  await flush();

  const registry = new ChannelRegistry({
    adapters: { qq: adapter },
    resolvePlatform: () => 'qq',
    logger: { info() {}, warn() {}, error() {} },
  });
  assert.equal(registry.supports('qq-colleague', 'cards'), false);
  assert.equal(registry.supports('qq-colleague', 'text'), true);
  assert.equal(registry.presentationFor('qq-colleague'), QQ_PRESENTATION);
  assert.deepEqual(await registry.replyText('qq-colleague', 'qq:MESSAGE_1', '你好'), { providerMessageId: 'qq:msg_1' });
  assert.equal(bot.sent[0].target.msgId, 'MESSAGE_1');
  const structured = await registry.outbound.replyText('qq-colleague', 'qq:MESSAGE_1', '再见');
  assert.equal(structured.status, 'sent');
  assert.deepEqual(structured.value, { providerMessageId: 'qq:msg_2' });
  const results = await registry.stopAll();
  assert.equal(results.length, 1);
  assert.equal(gateway.getStatus('qq-colleague').state, 'stopped');
});
