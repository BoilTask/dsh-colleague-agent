import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeishuColleagueService } from '../src/host/index.js';
import { QqGateway } from '../src/host/qq-gateway.js';
import { ApprovalBroker } from '../src/host/approval-broker.js';

const silentLogger = { info() {}, warn() {}, error() {} };
const APP_ID = '190000001';
const SECRET = 'qq-test-secret';
const WORKSPACE = 'C:/dsh-colleagues/qq-colleague';

class FakeQqBot {
  static instances = [];
  static startError = null;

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
    return { id: `qq_msg_${this.nextId++}`, timestamp: Date.now() };
  }
}

class FakeFeishuGateway {
  constructor() {
    this.calls = [];
  }

  getStatus(id) {
    return { state: this.calls.some((call) => call === `connect:${id}`) ? 'connected' : 'stopped', appId: 'unused' };
  }

  getStatuses() {
    return {};
  }

  async connect(colleague) {
    this.calls.push(`connect:${colleague.id}`);
    return this.getStatus(colleague.id);
  }

  async ensureConnected(colleague) {
    return this.connect(colleague);
  }

  async verifyCredentials() {
    this.calls.push('verify');
    return { name: 'fake' };
  }

  async disconnect(id) {
    this.calls.push(`disconnect:${id}`);
  }

  async stopAll() {}
  async stopReceivingAll() {}
}

class MemoryCredentials {
  constructor() {
    this.secrets = new Map();
  }

  async resolve(ref) {
    return this.secrets.has(ref) ? { value: this.secrets.get(ref) } : undefined;
  }

  async describe(ref) {
    return { configured: this.secrets.has(ref), source: this.secrets.has(ref) ? 'memory' : null, writable: true };
  }

  async set(ref, secret) {
    this.secrets.set(ref, secret);
  }

  async unset(ref) {
    this.secrets.delete(ref);
  }
}

function qqBotMessage(overrides = {}) {
  return {
    kind: 'group',
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    groupOpenid: 'GROUP_OPENID',
    senderId: 'USER_OPENID',
    senderName: '测试成员',
    content: '<@!BOT_OPENID> 帮我看看',
    messageId: 'MESSAGE_1',
    timestamp: '2027-01-01T12:00:00.000Z',
    mentions: [{ is_you: true, member_openid: 'BOT_OPENID', nickname: '小同' }],
    replyTarget: { scope: 'group', targetId: 'GROUP_OPENID', msgId: 'MESSAGE_1' },
    ...overrides,
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fakeQqConnector() {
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

async function createService(t, { fetchImpl, qqQrConnect, renderQr } = {}) {
  FakeQqBot.instances = [];
  FakeQqBot.startError = null;
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qq-service-'));
  const credentials = new MemoryCredentials();
  const feishuGateway = new FakeFeishuGateway();
  const accepted = [];
  const pipeline = {
    accept(colleague, message) { accepted.push({ colleagueId: colleague.id, message }); },
    admitBotMessage() {},
    notifyMessageChanged() {},
    stopColleague() {},
    async dispose() {},
    getActivity() { return { idle: true, activeReplies: [], queuedBatches: 0, pendingMessages: 0 }; },
    setActivityListener() {},
  };
  let service;
  const qqGateway = new QqGateway({
    sdk: { QQBot: FakeQqBot },
    logger: silentLogger,
    onMessage: (colleagueId, message) => service.handleQqMessageEvent(colleagueId, message),
    connectTimeoutMs: 500,
    requestTimeoutMs: 500,
    fetchImpl,
  });
  service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    gateway: feishuGateway,
    qqGateway,
    pipeline,
    ...(qqQrConnect ? { qqQrConnect } : {}),
    ...(renderQr ? { renderQr } : {}),
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  return { service, credentials, feishuGateway, qqGateway, accepted };
}

test('service saves, connects and lists a QQ colleague using QQ credentials only', async (t) => {
  const tokenCalls = [];
  const { service, credentials, feishuGateway, qqGateway } = await createService(t, {
    fetchImpl: async (url, init) => {
      tokenCalls.push({ url, init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'fake-token', expires_in: 7200 }) };
    },
  });
  const state = await service.saveColleague({
    id: 'qq-colleague',
    label: 'QQ 小同',
    channel: 'qq',
    qq: { appId: APP_ID },
    appSecret: SECRET,
    workspace: WORKSPACE,
    groups: { allow: ['GROUP_OPENID'] },
    approvals: { whitelist: ['USER_OPENID'] },
  });
  const saved = state.colleagues.find((entry) => entry.id === 'qq-colleague');
  assert.equal(saved.channel, 'qq');
  assert.deepEqual(saved.qq, { appId: APP_ID, appSecretRef: 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET' });
  assert.equal(saved.feishu, undefined);
  assert.deepEqual(saved.groups.allow, ['qq:GROUP_OPENID']);
  assert.equal(saved.secretConfigured, true);
  assert.equal(credentials.secrets.get('DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET'), SECRET);
  assert.equal(feishuGateway.calls.length, 0);

  const connected = await waitFor(async () => {
    const current = (await service.getState()).colleagues.find((entry) => entry.id === 'qq-colleague');
    return current?.status.state === 'connected' ? current : null;
  });
  assert.equal(connected.status.appId, APP_ID);
  assert.equal(FakeQqBot.instances.length, 1);
  assert.equal(FakeQqBot.instances[0].options.appId, APP_ID);
  assert.equal(FakeQqBot.instances[0].options.appSecret, SECRET);
  assert.equal(feishuGateway.calls.length, 0, 'QQ 同事连接不应触碰飞书网关');

  // 停用后测试连接只验证 QQ 凭据（token 端点），不要求手机 QQ 在线。
  await service.toggleColleague({ id: 'qq-colleague', enabled: false });
  assert.equal(FakeQqBot.instances[0].stopped, true);
  await service.testColleague({ id: 'qq-colleague' });
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].url, 'https://bots.qq.com/app/getAppAccessToken');
  assert.equal(feishuGateway.calls.filter((call) => call === 'verify').length, 0, 'verifyCredentials 必须路由到 QQ 适配器');

  // 再次启用并改为 QQ 不支持的新渠道应被拒绝。
  await service.toggleColleague({ id: 'qq-colleague', enabled: true });
  await waitFor(async () => {
    const current = (await service.getState()).colleagues.find((entry) => entry.id === 'qq-colleague');
    return current?.status.state === 'connected';
  });
  await assert.rejects(
    () => service.saveColleague({ id: 'qq-colleague', channel: 'wechat' }),
    /channel/,
  );
  await assert.rejects(
    async () => service.startRegistration({ colleagueId: 'qq-colleague' }),
    /QQ 同事不支持飞书扫码/,
  );
  assert.ok(qqGateway.getStatus('qq-colleague').state === 'connected');
});

test('service rotates QQ secrets under the QQ ref and keeps the previous ref for retirement', async (t) => {
  const { service, credentials } = await createService(t);
  await service.saveColleague({
    id: 'qq-colleague',
    label: 'QQ 小同',
    channel: 'qq',
    qq: { appId: APP_ID },
    appSecret: SECRET,
    workspace: WORKSPACE,
  });
  await waitFor(async () => (await service.getState()).colleagues[0]?.status.state === 'connected');
  await service.saveColleague({ id: 'qq-colleague', appSecret: 'qq-rotated-secret' });
  const current = (await service.getState()).colleagues[0];
  assert.equal(current.qq.appSecretRef, 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET:v2');
  assert.equal(credentials.secrets.get(current.qq.appSecretRef), 'qq-rotated-secret');
  await waitFor(async () => {
    const state = await service.getState();
    return state.colleagues[0]?.status.state === 'connected' && FakeQqBot.instances.length >= 2;
  });
  assert.equal(FakeQqBot.instances.at(-1).options.appSecret, 'qq-rotated-secret');
  assert.equal(FakeQqBot.instances[0].stopped, true);

  await assert.rejects(
    () => service.saveColleague({ id: 'qq-colleague', channel: 'feishu', feishu: { appId: 'cli_newapp' } }),
    /切换渠道需要重新填写 App Secret/,
  );
});

test('service routes QQ group and direct messages through allowlist, text commands and the reply pipeline', async (t) => {
  const { service, accepted } = await createService(t);
  await service.saveColleague({
    id: 'qq-colleague',
    label: 'QQ 小同',
    channel: 'qq',
    qq: { appId: APP_ID },
    appSecret: SECRET,
    workspace: WORKSPACE,
    groups: { allow: ['GROUP_OPENID'] },
  });
  await waitFor(async () => (await service.getState()).colleagues[0]?.status.state === 'connected');
  const bot = FakeQqBot.instances[0];

  bot.emit('message', {}, qqBotMessage());
  await waitFor(() => accepted.length === 1);
  assert.equal(accepted[0].colleagueId, 'qq-colleague');
  assert.equal(accepted[0].message.chatId, 'qq:GROUP_OPENID');
  assert.equal(accepted[0].message.messageId, 'qq:MESSAGE_1');
  assert.equal(accepted[0].message.mentionedAccount, true);
  assert.equal(accepted[0].message.contentText, '帮我看看');

  bot.emit('message', {}, qqBotMessage({
    kind: 'c2c',
    rawEventType: 'C2C_MESSAGE_CREATE',
    groupOpenid: undefined,
    content: '私聊问题',
    messageId: 'MESSAGE_2',
    replyTarget: { scope: 'c2c', targetId: 'USER_OPENID', msgId: 'MESSAGE_2' },
    mentions: [],
  }));
  await waitFor(() => accepted.length === 2);
  assert.equal(accepted[1].message.chatType, 'p2p');
  assert.equal(accepted[1].message.chatId, 'qq:USER_OPENID');

  // 未允许群中的普通消息不会进入管线，也不得自动启用。
  bot.emit('message', {}, qqBotMessage({
    groupOpenid: 'GROUP_OTHER',
    messageId: 'MESSAGE_3',
    replyTarget: { scope: 'group', targetId: 'GROUP_OTHER', msgId: 'MESSAGE_3' },
  }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(accepted.length, 2);
  const pending = (await service.getState()).colleagues[0].pendingGroups.map((group) => group.chatId);
  assert.deepEqual(pending, ['qq:GROUP_OTHER']);

  // QQ 没有入群事件：首个在未允许群中发送启用指令的可信成员成为添加人并启用该群，不会把该指令送入管线。
  bot.emit('message', {}, qqBotMessage({
    groupOpenid: 'GROUP_OTHER',
    messageId: 'MESSAGE_4',
    content: '<@!BOT_OPENID> 启用本群',
    replyTarget: { scope: 'group', targetId: 'GROUP_OTHER', msgId: 'MESSAGE_4' },
  }));
  const enabled = await waitFor(async () => {
    const current = (await service.getState()).colleagues[0];
    return current.groups.allow.includes('qq:GROUP_OTHER') ? current : null;
  });
  assert.equal(enabled.groups.allow.includes('qq:GROUP_OTHER'), true);
  await waitFor(() => bot.sent.some((entry) => entry.content.includes('本群已启用')));
  assert.equal(accepted.length, 2);

  // 后续普通消息进入管线。
  bot.emit('message', {}, qqBotMessage({
    groupOpenid: 'GROUP_OTHER',
    messageId: 'MESSAGE_5',
    content: '<@!BOT_OPENID> 继续回答',
    replyTarget: { scope: 'group', targetId: 'GROUP_OTHER', msgId: 'MESSAGE_5' },
  }));
  await waitFor(() => accepted.length === 3);
  assert.equal(accepted[2].message.chatId, 'qq:GROUP_OTHER');

  // 群允许列表的 ID 校验按 QQ 格式执行。
  await assert.rejects(() => service.setGroupAllowed({ id: 'qq-colleague', chatId: 'feishu:oc_group1' }), /chatId/);
  await service.setGroupAllowed({ id: 'qq-colleague', chatId: 'GROUP_THIRD' });
  const finalState = await service.getState();
  assert.equal(finalState.colleagues[0].groups.allow.includes('qq:GROUP_THIRD'), true);
});

test('QQ approval requests degrade to a text message and can be resolved by a QQ text command', async (t) => {
  const { service, accepted } = await createService(t);
  await service.saveColleague({
    id: 'qq-colleague',
    label: 'QQ 小同',
    channel: 'qq',
    qq: { appId: APP_ID },
    appSecret: SECRET,
    workspace: WORKSPACE,
    groups: { allow: ['GROUP_OPENID'] },
    approvals: { whitelist: ['USER_OPENID'] },
  });
  await waitFor(async () => (await service.getState()).colleagues[0]?.status.state === 'connected');
  const broker = new ApprovalBroker({
    gateway: service.gateway,
    logger: silentLogger,
    storeFor: (id) => service.getColleagueStore(id),
  });
  service.setApprovalBroker(broker);
  const bot = FakeQqBot.instances[0];
  bot.emit('message', {}, qqBotMessage({
    messageId: 'MESSAGE_APPROVAL',
    content: '<@!BOT_OPENID> 运行一个需要审批的命令',
    replyTarget: { scope: 'group', targetId: 'GROUP_OPENID', msgId: 'MESSAGE_APPROVAL' },
  }));
  await waitFor(() => accepted.length === 1);
  const colleague = service.configStore.findColleague('qq-colleague');
  const decision = broker.request({
    colleague,
    chatId: 'qq:GROUP_OPENID',
    replyToMessageId: 'qq:MESSAGE_APPROVAL',
    requesterName: '测试成员',
    requesterId: 'USER_OPENID',
    toolName: 'run_command',
    argsSummary: 'echo hi',
    triggerers: [{ id: 'USER_OPENID', name: '测试成员' }],
    adminsOnly: false,
  });
  await waitFor(() => bot.sent.length >= 1);
  const requestMessage = bot.sent[0];
  assert.equal(requestMessage.msgType, 0);
  assert.equal(requestMessage.target.msgId, 'MESSAGE_APPROVAL');
  assert.match(requestMessage.content, /审批码/);
  assert.doesNotMatch(requestMessage.content, /\*\*|<font|`/);
  const code = /批准\s+([0-9A-F]{6,10})/.exec(requestMessage.content)?.[1];
  assert.ok(code, 'QQ 审批文本应包含可回复的批准码');

  bot.emit('message', {}, qqBotMessage({
    messageId: 'MESSAGE_APPROVE',
    content: `<@!BOT_OPENID> 批准 ${code}`,
    replyTarget: { scope: 'group', targetId: 'GROUP_OPENID', msgId: 'MESSAGE_APPROVE' },
  }));
  assert.equal(await decision, 'allowed-once');
  await waitFor(() => bot.sent.length >= 2);
  assert.match(bot.sent[1].content, /已批准/);
  assert.equal(bot.sent[1].target.msgId, undefined, '审批结果以主动文本补发，不占用被动回复额度');
  assert.equal(accepted.length, 1, '审批文本命令不应进入回复管线');
  await broker.dispose();
});

test('service creates a QQ colleague through QR binding and rejects duplicate bots', async (t) => {
  const connector = fakeQqConnector();
  const { service, credentials } = await createService(t, {
    qqQrConnect: connector.startConnect,
    renderQr: async (url) => `<svg data-url="${url}"></svg>`,
  });
  const initial = service.startQqRegistration({});
  assert.equal(initial.state, 'starting');
  assert.equal(initial.channel, 'qq');
  assert.equal(initial.mode, 'create');
  const first = connector.latest();
  assert.equal(first.options.displayQrCodeToConsole, false);
  first.callbacks.onQrDisplayed('https://example.invalid/qq-bind');
  const ready = await waitFor(() => {
    const snapshot = service.getQqRegistration();
    return snapshot.state === 'qr_ready' ? snapshot : null;
  });
  assert.match(ready.qrSvg, /qq-bind/);
  assert.equal(JSON.stringify(ready).includes(SECRET), false);

  first.callbacks.onSuccess([{ appId: '190000002', appSecret: 'qq-qr-secret' }]);
  const succeeded = await waitFor(() => {
    const snapshot = service.getQqRegistration();
    return snapshot.state === 'succeeded' ? snapshot : null;
  });
  assert.equal(succeeded.appId, '190000002');
  assert.equal(succeeded.mode, 'create');
  const state = await service.getState();
  const created = state.colleagues.find((entry) => entry.id === succeeded.colleagueId);
  assert.ok(created);
  assert.equal(created.channel, 'qq');
  assert.equal(created.qq.appId, '190000002');
  assert.equal(created.label, 'QQ 机器人');
  assert.equal(created.secretConfigured, true);
  assert.equal(credentials.secrets.get(created.qq.appSecretRef), 'qq-qr-secret');
  assert.equal(JSON.stringify(succeeded).includes('qq-qr-secret'), false);
  await waitFor(async () => {
    const current = (await service.getState()).colleagues.find((entry) => entry.id === succeeded.colleagueId);
    return current?.status.state === 'connected'
      && FakeQqBot.instances.at(-1).options.appId === '190000002'
      && FakeQqBot.instances.at(-1).options.appSecret === 'qq-qr-secret';
  });

  // 同一个 QQ 机器人重复扫码添加必须被拒绝，不产生第二个同事。
  service.startQqRegistration({});
  const second = connector.latest();
  second.callbacks.onQrDisplayed('https://example.invalid/qq-bind-2');
  await waitFor(() => service.getQqRegistration().state === 'qr_ready');
  second.callbacks.onSuccess([{ appId: '190000002', appSecret: 'another-secret' }]);
  const failed = await waitFor(() => {
    const snapshot = service.getQqRegistration();
    return snapshot.state === 'error' ? snapshot : null;
  });
  assert.equal(failed.error.code, 'app_exists');
  assert.equal((await service.getState()).colleagues.length, 1);
  assert.equal(credentials.secrets.get(created.qq.appSecretRef), 'qq-qr-secret');
});

test('service rebinds an existing QQ colleague through QR, rotating credentials and reconnecting', async (t) => {
  const connector = fakeQqConnector();
  const { service, credentials } = await createService(t, {
    qqQrConnect: connector.startConnect,
    renderQr: async (url) => `<svg data-url="${url}"></svg>`,
  });
  await service.saveColleague({
    id: 'qq-colleague',
    label: 'QQ 小同',
    channel: 'qq',
    qq: { appId: APP_ID },
    appSecret: SECRET,
    workspace: WORKSPACE,
  });
  await waitFor(async () => (await service.getState()).colleagues[0]?.status.state === 'connected');
  await service.saveColleague({
    id: 'feishu-colleague',
    label: '飞书小同',
    channel: 'feishu',
    feishu: { brand: 'feishu', appId: 'cli_abc123' },
    appSecret: 'feishu-secret',
    workspace: 'C:/dsh-colleagues/feishu-colleague',
  });
  await assert.rejects(async () => service.startQqRegistration({ colleagueId: 'feishu-colleague' }), /只有 QQ 同事支持 QQ 扫码绑定/);
  await assert.rejects(async () => service.startQqRegistration({ colleagueId: 'missing' }), /找不到同事/);
  assert.equal(connector.state.calls.length, 0);

  const initial = service.startQqRegistration({ colleagueId: 'qq-colleague' });
  assert.equal(initial.mode, 'update');
  assert.equal(initial.colleagueId, 'qq-colleague');
  assert.equal(initial.appId, APP_ID);
  const callbacks = connector.latest().callbacks;
  callbacks.onQrDisplayed('https://example.invalid/qq-rebind');
  await waitFor(() => service.getQqRegistration().state === 'qr_ready');
  callbacks.onSuccess([{ appId: '190000003', appSecret: 'qq-rebound-secret' }]);
  const succeeded = await waitFor(() => {
    const snapshot = service.getQqRegistration();
    return snapshot.state === 'succeeded' ? snapshot : null;
  });
  assert.equal(succeeded.mode, 'update');
  assert.equal(succeeded.appId, '190000003');
  assert.equal(succeeded.colleagueId, 'qq-colleague');
  assert.equal(succeeded.label, 'QQ 小同');
  const current = (await service.getState()).colleagues.find((entry) => entry.id === 'qq-colleague');
  assert.equal(current.qq.appId, '190000003');
  assert.equal(current.qq.appSecretRef, 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET:v2');
  assert.equal(credentials.secrets.get(current.qq.appSecretRef), 'qq-rebound-secret');
  await waitFor(async () => {
    const latest = FakeQqBot.instances.at(-1);
    const state = await service.getState();
    return latest.options.appId === '190000003'
      && latest.options.appSecret === 'qq-rebound-secret'
      && state.colleagues.find((entry) => entry.id === 'qq-colleague')?.status.state === 'connected';
  });

  // 用相同凭据再次扫码：不轮换引用，只返回成功。
  service.startQqRegistration({ colleagueId: 'qq-colleague' });
  const same = connector.latest().callbacks;
  same.onQrDisplayed('https://example.invalid/qq-rebind-same');
  await waitFor(() => service.getQqRegistration().state === 'qr_ready');
  same.onSuccess([{ appId: '190000003', appSecret: 'qq-rebound-secret' }]);
  const sameSucceeded = await waitFor(() => {
    const snapshot = service.getQqRegistration();
    return snapshot.state === 'succeeded' ? snapshot : null;
  });
  assert.equal(sameSucceeded.appId, '190000003');
  const unchanged = (await service.getState()).colleagues.find((entry) => entry.id === 'qq-colleague');
  assert.equal(unchanged.qq.appSecretRef, 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET:v2');

  // 目标机器人已绑定到其他同事时拒绝重新绑定，原同事配置不变。
  await service.saveColleague({
    id: 'qq-other',
    label: 'QQ 其他同事',
    channel: 'qq',
    qq: { appId: '190000004' },
    appSecret: 'other-secret',
    workspace: 'C:/dsh-colleagues/qq-other',
  });
  service.startQqRegistration({ colleagueId: 'qq-colleague' });
  const conflict = connector.latest().callbacks;
  conflict.onQrDisplayed('https://example.invalid/qq-rebind-conflict');
  await waitFor(() => service.getQqRegistration().state === 'qr_ready');
  conflict.onSuccess([{ appId: '190000004', appSecret: 'other-secret' }]);
  const failed = await waitFor(() => {
    const snapshot = service.getQqRegistration();
    return snapshot.state === 'error' ? snapshot : null;
  });
  assert.equal(failed.error.code, 'app_exists');
  const stillSame = (await service.getState()).colleagues.find((entry) => entry.id === 'qq-colleague');
  assert.equal(stillSame.qq.appId, '190000003');
  assert.equal(stillSame.qq.appSecretRef, 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET:v2');
});
