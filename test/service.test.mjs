import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeishuColleagueService } from '../src/host/index.js';
import { REGISTRATION_SCOPES } from '../src/host/registration.js';
import { FeishuGatewayError } from '../src/host/feishu-gateway.js';
import { isBotMessageTrigger } from '../src/host/event-normalizer.js';
import { CleanupRegistry, configFingerprint } from '../src/host/cleanup-registry.js';
import { ChatAuthStore } from '../src/host/chat-auth.js';
import { ConfigChangeLedger } from '../src/host/config-changes.js';
import { EnableIntentLedger } from '../src/host/enable-intents.js';
import { ReplyMapping } from '../src/host/reply-mapping.js';
import { ReactionLedger } from '../src/host/reaction-ledger.js';
import { canonicalChatId, canonicalMessageId } from '../src/host/channels/conversation.js';

const silentLogger = { info() {}, warn() {}, error() {} };

test('service writes activity.json and exposes live pipeline activity in state', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-activity-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const credentials = {
    async resolve() { return undefined; },
    async describe() { return { configured: false, source: null, writable: true }; },
    async set() {},
    async unset() {},
  };
  const snapshot = {
    idle: false,
    activeReplies: [{
      id: 'active-1',
      colleagueId: 'colleague-1',
      colleagueLabel: '小同',
      chatId: 'feishu:oc_1',
      chatName: '研发群',
      chatType: 'group',
      triggerMessageId: 'feishu:om_1',
      startedAt: 1_000,
      elapsedMs: 2_000,
    }],
    queuedBatches: 2,
    pendingMessages: 1,
  };
  const pipeline = {
    accept() {},
    stopColleague() {},
    async dispose() {},
    getActivity() { return snapshot; },
    setActivityListener() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    gateway: new FakeGateway(),
    pipeline,
  });
  t.after(async () => { await service.dispose(); });
  await service.start();
  await service.publishActivity();
  const state = await service.getState();
  assert.equal(state.activity.idle, false);
  assert.equal(state.activity.activeReplies.length, 1);
  assert.equal(state.activity.activeReplies[0].chatName, '研发群');
  assert.equal(state.activity.activeReplies[0].triggerMessageId, 'feishu:om_1');
  assert.equal(state.activity.queuedBatches, 2);
  assert.equal(state.activity.pendingMessages, 1);
  assert.equal(typeof state.activity.updatedAt, 'number');
  const written = JSON.parse(await readFile(path.join(dataDir, 'activity.json'), 'utf8'));
  assert.equal(written.idle, false);
  assert.equal(written.activeReplies.length, 1);
  assert.equal(written.queuedBatches, 2);
  assert.equal(written.pendingMessages, 1);
});

test('service stops inbound intake before draining in-flight replies on dispose', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-dispose-order-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const credentials = {
    async resolve() { return undefined; },
    async describe() { return { configured: false, source: null, writable: true }; },
    async set() {},
    async unset() {},
  };
  const gateway = new FakeGateway();
  const order = [];
  gateway.stopReceivingAll = async () => { order.push('stopReceivingAll'); };
  const originalStopAll = gateway.stopAll.bind(gateway);
  gateway.stopAll = async () => { order.push('stopAll'); await originalStopAll(); };
  const pipeline = {
    accept() {},
    stopColleague() {},
    async dispose() { order.push('pipelineDispose'); },
    getActivity() { return { idle: true, activeReplies: [], queuedBatches: 0, pendingMessages: 0 }; },
    setActivityListener() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    gateway,
    pipeline,
  });
  t.after(async () => { await service.dispose(); });
  await service.start();
  await service.dispose();
  assert.deepEqual(order, ['stopReceivingAll', 'pipelineDispose', 'stopAll']);
});

class FakeGateway {
  constructor() {
    this.statuses = new Map();
    this.calls = [];
    this.replyCalls = [];
    this.sendCalls = [];
    this.cardSends = [];
    this.cardReplyCalls = [];
    this.cardUpdates = [];
    this.reactionsAdded = [];
    this.reactionsRemoved = [];
    this.listChatCalls = [];
    this.listChatHandler = null;
    this.chatInfoCalls = [];
    this.chatInfoHandler = null;
    this.membershipCalls = [];
    this.isInChatHandler = null;
    this.cleanupClients = [];
  }
  getStatus(id) {
    return this.statuses.get(id) ?? { state: 'stopped', error: null, botName: null, botOpenId: null, appId: null };
  }
  getStatuses() {
    return Object.fromEntries(Array.from(this.statuses.entries(), ([id, status]) => [id, { ...status }]));
  }
  async stopAll() {
    await Promise.allSettled([...this.statuses.keys()].map((id) => this.disconnect(id)));
  }
  async disconnect(id) {
    this.calls.push(['disconnect', id]);
    const current = this.getStatus(id);
    this.statuses.set(id, { ...current, state: 'stopped', error: null });
  }
  async connect(colleague, secret) {
    this.calls.push(['connect', colleague.id]);
    if (!secret) {
      this.statuses.set(colleague.id, { state: 'failed', error: 'App Secret 未配置', botName: null, botOpenId: null, appId: colleague.feishu.appId });
      throw new Error('App Secret 未配置');
    }
    this.statuses.set(colleague.id, {
      state: 'connected', error: null, botName: '小同', botOpenId: 'ou_bot', appId: colleague.feishu.appId,
    });
    return this.getStatus(colleague.id);
  }
  async ensureConnected(colleague, secret) {
    this.calls.push(['ensure', colleague.id]);
    return this.connect(colleague, secret);
  }
  async verifyCredentials({ appId }) {
    if (appId === 'cli_bad') throw new Error('bad credentials');
    return { appId, name: '小同', openId: 'ou_bot', activated: 2 };
  }
  async replyText(colleagueId, replyTo, text) {
    replyTo = canonicalMessageId(replyTo);
    this.replyCalls.push({ colleagueId, replyTo, text });
    return { providerMessageId: 'feishu:om_reply_1' };
  }
  async sendText(colleagueId, chatId, text) {
    chatId = canonicalChatId(chatId);
    this.sendCalls.push({ colleagueId, chatId, text });
    return { providerMessageId: 'feishu:om_sent_1' };
  }
  async sendCard(colleagueId, chatId, card) {
    chatId = canonicalChatId(chatId);
    this.cardSends.push({ colleagueId, chatId, card });
    return { providerMessageId: 'feishu:om_card_sent_1' };
  }
  async replyCard(colleagueId, replyTo, card, options) {
    replyTo = canonicalMessageId(replyTo);
    this.cardReplyCalls.push({ colleagueId, replyTo, card, options });
    return { providerMessageId: 'feishu:om_card_1' };
  }
  async updateCard(colleagueId, messageId, card) {
    messageId = canonicalMessageId(messageId);
    this.cardUpdates.push({ colleagueId, messageId, card });
    return { messageId };
  }
  async addReaction(colleagueId, messageId, emojiType) {
    messageId = canonicalMessageId(messageId);
    this.reactionsAdded.push({ colleagueId, messageId, emojiType });
    return { reactionId: 'reaction_1' };
  }
  async removeReaction(colleagueId, messageId, reactionId) {
    messageId = canonicalMessageId(messageId);
    this.reactionsRemoved.push({ colleagueId, messageId, reactionId });
    return { removed: true };
  }
  async listChatMessages(colleagueId, chatId, options) {
    chatId = canonicalChatId(chatId);
    this.listChatCalls.push({ colleagueId, chatId, options });
    if (typeof this.listChatHandler === 'function') return this.listChatHandler(colleagueId, chatId, options);
    return [];
  }
  async getChatInfo(colleagueId, chatId, options) {
    chatId = canonicalChatId(chatId);
    this.chatInfoCalls.push({ colleagueId, chatId, options });
    if (typeof this.chatInfoHandler === 'function') return this.chatInfoHandler(colleagueId, chatId, options);
    return { name: '', chatMode: '', groupMessageType: '' };
  }
  async isInChat(colleagueId, chatId) {
    chatId = canonicalChatId(chatId);
    this.membershipCalls.push({ colleagueId, chatId });
    if (typeof this.isInChatHandler === 'function') return await this.isInChatHandler(colleagueId, chatId);
    return true;
  }
  async createCleanupClient(colleague, secret) {
    const calls = [];
    this.cleanupClients.push({ colleague, secret, calls });
    return {
      updateCard: async (messageId) => {
        messageId = canonicalMessageId(messageId);
        calls.push(['updateCard', messageId]);
        return { messageId };
      },
      closeStreaming: async (cardId, sequence) => { calls.push(['closeStreaming', cardId, sequence]); return { cardId }; },
      removeReaction: async (messageId, reactionId) => {
        messageId = canonicalMessageId(messageId);
        calls.push(['removeReaction', messageId, reactionId]);
        return { removed: true };
      },
    };
  }
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function messagePayload({
  eventId,
  messageId,
  chatId = 'feishu:oc_group1',
  text = '@_user_1 帮我看下部署',
  mentions = true,
  chatType = 'group',
  senderOpenId = 'ou_alice',
  senderType = 'user',
  senderName = 'Alice',
  mentionOpenId = 'ou_bot',
}) {
  return {
    event_id: eventId,
    app_id: 'cli_test123',
    sender: { sender_id: { open_id: senderOpenId }, sender_type: senderType, sender_name: senderName },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: chatType,
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: '1700000000000',
      ...(mentions ? { mentions: [{ key: '@_user_1', id: { open_id: mentionOpenId }, name: '小同' }] } : {}),
    },
  };
}

test('service saves, connects, stores allowed messages, echoes mentions and removes configuration', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-test-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();

  let state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    diagnosticEcho: true,
    groups: { allow: ['feishu:oc_group1'] },
  });
  assert.equal(state.colleagues.length, 1);
  const colleague = state.colleagues[0];
  const id = colleague.id;
  assert.match(id, /^colleague-/);
  assert.equal(colleague.workspace, `C:/colleagues/${id}`);
  assert.equal(colleague.secretConfigured, true);
  assert.equal(colleague.diagnosticEcho, true);
  assert.equal(secrets.size, 1);
  assert.ok([...secrets.values()].includes('secret-value'));

  await waitFor(() => gateway.getStatus(id).state === 'connected');
  state = await service.getState();
  assert.equal(state.colleagues[0].status.state, 'connected');
  assert.equal(state.colleagues[0].status.botOpenId, 'ou_bot');

  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_1', messageId: 'feishu:om_1' }));
  await waitFor(() => gateway.replyCalls.length === 1);
  assert.deepEqual(gateway.replyCalls[0], {
    colleagueId: id,
    replyTo: 'feishu:om_1',
    text: '诊断回声：小同 已收到这条群消息，飞书收发链路正常。',
  });
  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_1', messageId: 'feishu:om_1' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gateway.replyCalls.length, 1);

  state = await service.getState();
  assert.equal(state.colleagues[0].recentMessages.length, 1);
  assert.equal(state.colleagues[0].recentMessages[0].messageId, 'feishu:om_1');
  assert.match(state.colleagues[0].recentMessages[0].contentText, /帮我看下部署/);

  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_other', messageId: 'feishu:om_other', chatId: 'feishu:oc_other', text: '未允许群里的消息',
  }));
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].pendingGroups.map((group) => group.chatId), ['feishu:oc_other']);
  assert.equal(state.colleagues[0].recentMessages.length, 1);

  state = await service.setGroupAllowed({ id, chatId: 'feishu:oc_other', allowed: true });
  assert.deepEqual(state.colleagues[0].pendingGroups, []);
  assert.deepEqual(state.colleagues[0].groups.allow, ['feishu:oc_group1', 'feishu:oc_other']);
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_other_2', messageId: 'feishu:om_other_2', chatId: 'feishu:oc_other', text: '普通消息，没有 @', mentions: false,
  }));
  state = await service.getState();
  assert.equal(state.colleagues[0].recentMessages.length, 2);
  assert.equal(gateway.replyCalls.length, 1);

  await service.handleRecallEvent(id, {
    event_id: 'evt_recall_1',
    message_id: 'feishu:om_1',
    chat_id: 'feishu:oc_group1',
    operator_id: { open_id: 'ou_alice' },
  });
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].recentMessages.map((message) => message.messageId), ['feishu:om_other_2']);

  await service.handleBotAddedEvent(id, { event_id: 'evt_bot_added', chat_id: 'feishu:oc_new_group' });
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].pendingGroups.map((group) => group.chatId), ['feishu:oc_new_group']);

  state = await service.toggleColleague({ id, enabled: false });
  assert.equal(state.colleagues[0].enabled, false);
  assert.equal(state.colleagues[0].status.state, 'stopped');
  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_disabled', messageId: 'feishu:om_disabled' }));
  await new Promise((resolve) => setImmediate(resolve));
  state = await service.getState();
  assert.equal(state.colleagues[0].recentMessages.length, 1);

  state = await service.removeColleague({ id });
  assert.equal(state.colleagues.length, 0);
  assert.equal(secrets.size, 0);
});

test('service validates save and test inputs and keeps existing secrets on edits', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-test-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const service = new FeishuColleagueService({
    dataDir, credentials, logger: silentLogger, defaultWorkspace: (id) => `C:/colleagues/${id}`, gateway,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();

  await assert.rejects(
    () => service.saveColleague({ label: '小同', feishu: { appId: 'cli_test123' } }),
    /首次保存需要填写 App Secret/,
  );
  const created = await service.saveColleague({
    label: '小同', feishu: { appId: 'cli_test123' }, appSecret: 'first-secret',
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const secretRef = created.colleagues[0].feishu.appSecretRef;

  const updated = await service.saveColleague({ id, label: '小同改', enabled: false });
  assert.equal(updated.colleagues[0].label, '小同改');
  assert.equal(secrets.get(secretRef), 'first-secret');

  const tested = await service.testColleague({ id });
  assert.equal(tested.colleagues[0].status.state, 'stopped');
  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const testedConnected = await service.testColleague({ id });
  assert.equal(testedConnected.colleagues[0].status.state, 'connected');

  await assert.rejects(() => service.testColleague({ id: 'missing' }), /找不到同事/);
  await assert.rejects(() => service.toggleColleague({ id, enabled: 'yes' }), /enabled/);
  await assert.rejects(() => service.setGroupAllowed({ id, chatId: 'bad' }), /chatId/);
});

test('QR registration saves the new colleague, stores its secret and connects it', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-qr-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  let captureOptions;
  let resolveRegistration;
  const registerApp = (options) => {
    captureOptions = options;
    return new Promise((resolve) => { resolveRegistration = resolve; });
  };
  const gateway = new FakeGateway();
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    registerApp,
    renderQr: async () => '<svg data-qr="test"></svg>',
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();

  assert.equal(service.startRegistration({ brand: 'feishu' }).state, 'starting');
  assert.equal('createOnly' in captureOptions, false);
  captureOptions.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/test', expireIn: 120 });
  await waitFor(() => service.getRegistration().state === 'qr_ready');
  assert.match(service.getRegistration().qrSvg, /^<svg/);

  resolveRegistration({
    client_id: 'cli_created123',
    client_secret: 'created-secret-value',
    user_info: { tenant_brand: 'feishu' },
  });
  await waitFor(() => service.getRegistration().state === 'succeeded');
  const registration = service.getRegistration();
  const state = await service.getState();
  assert.equal(state.colleagues.length, 1);
  const colleague = state.colleagues[0];
  assert.equal(registration.colleagueId, colleague.id);
  assert.equal(registration.label, '小同');
  assert.equal(registration.appId, 'cli_created123');
  assert.equal(colleague.feishu.appId, 'cli_created123');
  assert.equal(colleague.label, '小同');
  assert.equal(colleague.enabled, true);
  assert.equal(colleague.diagnosticEcho, false);
  assert.equal(colleague.secretConfigured, true);
  assert.equal(
    colleague.feishu.appSecretRef,
    `DSH_COLLEAGUE_${colleague.id.replaceAll('-', '_').toUpperCase()}_APP_SECRET`,
  );
  assert.equal(secrets.get(colleague.feishu.appSecretRef), 'created-secret-value');
  assert.equal(JSON.stringify(state).includes('created-secret-value'), false);
  assert.equal(JSON.stringify(registration).includes('created-secret-value'), false);
  await waitFor(() => gateway.getStatus(colleague.id).state === 'connected');
  assert.equal(gateway.getStatus(colleague.id).botOpenId, 'ou_bot');
});

test('QR registration refuses an app that is already a colleague and points to permission top-up', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-qr-existing-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  let captureOptions;
  let resolveRegistration;
  const registerApp = (options) => {
    captureOptions = options;
    return new Promise((resolve) => { resolveRegistration = resolve; });
  };
  const gateway = new FakeGateway();
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    registerApp,
    renderQr: async () => '<svg data-qr="existing"></svg>',
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const initial = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_existing123' },
    appSecret: 'secret-original',
    persona: '保持人设',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const colleague = initial.colleagues[0];
  await waitFor(() => gateway.getStatus(colleague.id).state === 'connected');
  const connectsBefore = gateway.calls.filter(([name]) => name === 'connect').length;

  assert.equal(service.startRegistration({ brand: 'feishu' }).state, 'starting');
  assert.equal('createOnly' in captureOptions, false);
  captureOptions.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/existing', expireIn: 300 });
  await waitFor(() => service.getRegistration().state === 'qr_ready');
  resolveRegistration({
    client_id: 'cli_existing123',
    client_secret: 'secret-new',
    user_info: { tenant_brand: 'feishu' },
  });
  await waitFor(() => service.getRegistration().state === 'error');
  const registration = service.getRegistration();
  assert.equal(registration.error.code, 'app_exists');
  assert.match(registration.error.message, /补齐权限/);
  assert.equal(registration.appId, 'cli_existing123');
  assert.equal(JSON.stringify(registration).includes('secret-new'), false);

  const state = await service.getState();
  assert.equal(state.colleagues.length, 1);
  assert.equal(state.colleagues[0].id, colleague.id);
  assert.equal(state.colleagues[0].persona, '保持人设');
  assert.deepEqual(state.colleagues[0].groups.allow, ['feishu:oc_group1']);
  assert.equal(secrets.get(colleague.feishu.appSecretRef), 'secret-original');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gateway.calls.filter(([name]) => name === 'connect').length, connectsBefore);
});

test('service forwards allowed messages to the reply pipeline and releases it on edit, pause and removal', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-pipeline-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const accepted = [];
  const stopped = [];
  const released = [];
  const flags = { pipelineDisposed: false, runtimeDisposed: false };
  const pipeline = {
    accept(colleague, message, store) {
      accepted.push({
        colleagueId: colleague.id,
        message,
        hasStore: typeof store?.recordInboundMessage === 'function',
        allowed: [...(colleague.groups?.allow ?? [])],
      });
    },
    stopColleague(id) { stopped.push(id); },
    async dispose() { flags.pipelineDisposed = true; },
  };
  const agentRuntime = {
    async releaseColleague(id) { released.push(id); },
    async dispose() { flags.runtimeDisposed = true; },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
    agentRuntime,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  let state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_1', messageId: 'feishu:om_1' }));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].colleagueId, id);
  assert.equal(accepted[0].message.messageId, 'feishu:om_1');
  assert.equal(accepted[0].message.chatId, 'feishu:oc_group1');
  assert.equal(accepted[0].message.senderName, 'Alice');
  assert.equal(accepted[0].hasStore, true);
  assert.equal(gateway.replyCalls.length, 0);

  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_1', messageId: 'feishu:om_1' }));
  assert.equal(accepted.length, 1);

  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_2', messageId: 'feishu:om_2', chatId: 'feishu:oc_other' }));
  assert.equal(accepted.length, 1);
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].pendingGroups.map((group) => group.chatId), ['feishu:oc_other']);

  await service.saveColleague({ id, persona: '新的说话方式' });
  assert.deepEqual(stopped, [id]);
  assert.deepEqual(released, [id]);

  await service.saveColleague({ id, methodology: '遇到评审先加载对应技能' });
  assert.deepEqual(stopped, [id, id]);
  assert.deepEqual(released, [id, id]);

  await service.toggleColleague({ id, enabled: false });
  assert.deepEqual(stopped, [id, id, id]);
  assert.deepEqual(released, [id, id, id]);
  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_3', messageId: 'feishu:om_3' }));
  assert.equal(accepted.length, 1);

  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await service.saveColleague({ id, diagnosticEcho: true });
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_4', messageId: 'feishu:om_4', text: '普通消息，没有 @', mentions: false,
  }));
  assert.equal(accepted.length, 1);
  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_5', messageId: 'feishu:om_5' }));
  await waitFor(() => gateway.replyCalls.length === 1);
  assert.equal(accepted.length, 1);

  const stopsBeforeSaveDisable = stopped.length;
  const releasesBeforeSaveDisable = released.length;
  await service.saveColleague({ id, enabled: false });
  assert.equal(stopped.length, stopsBeforeSaveDisable + 1);
  assert.equal(released.length, releasesBeforeSaveDisable + 1);

  const stopsBeforeRemove = stopped.length;
  const releasesBeforeRemove = released.length;
  await service.removeColleague({ id });
  assert.equal(stopped.length, stopsBeforeRemove + 1);
  assert.equal(released.length, releasesBeforeRemove + 1);
  await service.dispose();
  assert.equal(flags.pipelineDisposed, true);
  assert.equal(flags.runtimeDisposed, true);
});

test('service admits readable bot messages (including non-@), ignores placeholder-only, own, private or unallowed-group bot messages', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-bot-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const accepted = [];
  const approvalCommands = [];
  const pipeline = {
    accept(colleague, message) { accepted.push(message); },
    admitBotMessage(colleague, message, store) {
      if (!isBotMessageTrigger(message)) return false;
      this.accept(colleague, message, store);
      return true;
    },
    notifyMessageChanged() {},
    stopColleague() {},
    async dispose() {},
  };
  const approvalBroker = {
    async handleTextCommand(colleague, message) {
      approvalCommands.push(message.messageId);
      return false;
    },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
    approvalBroker,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_bot_ctx',
    messageId: 'feishu:om_bot_ctx',
    senderOpenId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    text: '刚跑完发布',
    mentions: false,
  }));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].messageId, 'feishu:om_bot_ctx');
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_bot_empty',
    messageId: 'feishu:om_bot_empty',
    senderOpenId: 'cli_other_bot',
    senderType: 'bot',
    senderName: '小蓝',
    text: '@_user_1   ',
    mentions: true,
  }));
  assert.equal(accepted.length, 1);
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_bot_at',
    messageId: 'feishu:om_bot_at',
    senderOpenId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    text: '@_user_1 发布状态现在正常吗？',
    mentions: true,
  }));
  assert.equal(accepted.length, 2);
  assert.equal(accepted[1].messageId, 'feishu:om_bot_at');
  assert.equal(accepted[1].senderType, 'app');
  assert.equal(accepted[1].mentionedAccount, true);
  assert.equal(approvalCommands.length, 0);

  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_self',
    messageId: 'feishu:om_self',
    senderOpenId: 'ou_bot',
    senderType: 'app',
    senderName: '小同',
    text: '@_user_1 自己发的',
    mentions: true,
  }));
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_self_app',
    messageId: 'feishu:om_self_app',
    senderOpenId: 'cli_test123',
    senderType: 'app',
    senderName: '小同',
    text: '@_user_1 自己应用发的',
    mentions: true,
  }));
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_bot_p2p',
    messageId: 'feishu:om_bot_p2p',
    chatType: 'p2p',
    chatId: 'feishu:oc_dm_bot',
    senderOpenId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    text: '@_user_1 私聊',
    mentions: true,
  }));
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_bot_other',
    messageId: 'feishu:om_bot_other',
    chatId: 'feishu:oc_other',
    senderOpenId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    text: '@_user_1 未允许群',
    mentions: true,
  }));
  assert.equal(accepted.length, 2);

  const after = await service.getState();
  assert.deepEqual(after.colleagues[0].pendingGroups, []);
  const storedIds = after.colleagues[0].recentMessages.map((item) => item.messageId);
  assert.equal(storedIds.includes('feishu:om_bot_ctx'), true);
  assert.equal(storedIds.includes('feishu:om_bot_at'), true);
  assert.equal(storedIds.includes('feishu:om_bot_other'), false);
  assert.equal(storedIds.includes('feishu:om_bot_p2p'), false);
  assert.equal(storedIds.includes('feishu:om_self'), false);
  assert.equal(storedIds.includes('feishu:om_self_app'), false);
});

test('permission top-up keeps the colleague unchanged, saves rotated secrets and reconnects only when enabled', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-topup-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const registrationCalls = [];
  let resolveRegistration;
  const registerApp = (options) => {
    registrationCalls.push(options);
    return new Promise((resolve) => { resolveRegistration = resolve; });
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    registerApp,
    renderQr: async () => '<svg data-qr="update"></svg>',
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_manual123' },
    appSecret: 'secret-original',
    persona: '保持人设',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const colleague = state.colleagues[0];
  const id = colleague.id;
  const ref = colleague.feishu.appSecretRef;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const connectCalls = () => gateway.calls.filter(([name]) => name === 'connect').length;
  const disconnectCalls = () => gateway.calls.filter(([name, target]) => name === 'disconnect' && target === id).length;

  assert.throws(() => service.startRegistration({ colleagueId: 'colleague-missing' }), /找不到同事/);
  assert.throws(() => service.startRegistration({ colleagueId: '' }), /colleagueId/);

  const starting = service.startRegistration({ colleagueId: id });
  assert.equal(starting.mode, 'update');
  assert.equal(starting.colleagueId, id);
  assert.equal(starting.appId, 'cli_manual123');
  assert.equal(starting.label, '小同');
  const options = registrationCalls[0];
  assert.equal(options.appId, 'cli_manual123');
  assert.equal('createOnly' in options, false);
  assert.equal('appPreset' in options, false);
  assert.equal(options.domain, 'accounts.feishu.cn');
  assert.deepEqual(options.addons.scopes.tenant, [...REGISTRATION_SCOPES]);
  options.onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/update', expireIn: 300 });
  await waitFor(() => service.getRegistration().state === 'qr_ready');

  // 凭据未变化：不重写凭据，但重建长连接让新权限/事件生效。
  const connectsBefore = connectCalls();
  resolveRegistration({ client_id: 'cli_manual123', client_secret: 'secret-original', user_info: { tenant_brand: 'feishu' } });
  await waitFor(() => service.getRegistration().state === 'succeeded');
  const completed = service.getRegistration();
  assert.equal(completed.mode, 'update');
  assert.equal(completed.colleagueId, id);
  assert.equal(completed.label, '小同');
  assert.equal(completed.error, null);
  assert.equal(secrets.get(ref), 'secret-original');
  const baselineStore = service.getColleagueStore(id);
  assert.equal(baselineStore.getMeta('permissions.scopes', null), JSON.stringify([...REGISTRATION_SCOPES]));
  let current = await service.getState();
  assert.equal(current.colleagues.length, 1);
  assert.equal(current.colleagues[0].id, id);
  assert.equal(current.colleagues[0].persona, '保持人设');
  assert.deepEqual(current.colleagues[0].groups.allow, ['feishu:oc_group1']);
  assert.equal(current.colleagues[0].label, '小同');
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  assert.ok(connectCalls() > connectsBefore);
  assert.ok(disconnectCalls() >= 1);

  // 凭据变化：更新凭据并重连。
  service.startRegistration({ colleagueId: id });
  registrationCalls[1].onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/update2', expireIn: 300 });
  await waitFor(() => service.getRegistration().state === 'qr_ready');
  resolveRegistration({ client_id: 'cli_manual123', client_secret: 'secret-rotated', user_info: { tenant_brand: 'feishu' } });
  await waitFor(() => service.getRegistration().state === 'succeeded');
  current = await service.getState();
  const ref2 = current.colleagues[0].feishu.appSecretRef;
  assert.equal(ref2, `${ref}:v2`);
  assert.equal(secrets.get(ref2), 'secret-rotated');
  assert.equal(secrets.get(ref), 'secret-original', '旧引用保留供在途请求与回退窗口使用');
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  // App ID 不一致：拒绝保存，不覆盖凭据，不新增同事。
  service.startRegistration({ colleagueId: id });
  registrationCalls[2].onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/update3', expireIn: 300 });
  await waitFor(() => service.getRegistration().state === 'qr_ready');
  resolveRegistration({ client_id: 'cli_other999', client_secret: 'secret-evil', user_info: { tenant_brand: 'feishu' } });
  await waitFor(() => service.getRegistration().state === 'error');
  assert.equal(secrets.get(ref2), 'secret-rotated');
  assert.equal(secrets.has(`${ref}:v3`), false);
  current = await service.getState();
  assert.equal(current.colleagues.length, 1);

  // 已暂停的同事：只保存凭据，不重连。
  await service.toggleColleague({ id, enabled: false });
  const connectsWhileDisabled = connectCalls();
  service.startRegistration({ colleagueId: id });
  registrationCalls[3].onQRCodeReady({ url: 'https://accounts.feishu.cn/qr/update4', expireIn: 300 });
  await waitFor(() => service.getRegistration().state === 'qr_ready');
  resolveRegistration({ client_id: 'cli_manual123', client_secret: 'secret-disabled', user_info: { tenant_brand: 'feishu' } });
  await waitFor(() => service.getRegistration().state === 'succeeded');
  current = await service.getState();
  const ref3 = current.colleagues[0].feishu.appSecretRef;
  assert.equal(ref3, `${ref}:v3`);
  assert.equal(secrets.get(ref3), 'secret-disabled');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connectCalls(), connectsWhileDisabled);
  assert.equal(gateway.getStatus(id).state, 'stopped');
  current = await service.getState();
  assert.equal(current.colleagues[0].enabled, false);
  assert.equal(current.colleagues[0].persona, '保持人设');
});

test('service stores and routes private messages without the group allowlist, even when diagnostic echo is on', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-p2p-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const accepted = [];
  const pipeline = {
    accept(colleague, message, store) {
      accepted.push({ colleagueId: colleague.id, message, hasStore: typeof store?.recordInboundMessage === 'function' });
    },
    stopColleague() {},
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    diagnosticEcho: true,
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_dm1', messageId: 'feishu:om_dm1', chatId: 'feishu:oc_dm_1', chatType: 'p2p', text: '你好', mentions: false,
  }));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].colleagueId, id);
  assert.equal(accepted[0].message.chatType, 'p2p');
  assert.equal(accepted[0].message.chatId, 'feishu:oc_dm_1');
  assert.equal(accepted[0].message.contentText, '你好');
  assert.equal(accepted[0].hasStore, true);
  let current = await service.getState();
  assert.deepEqual(current.colleagues[0].groups.allow, ['feishu:oc_group1']);
  assert.deepEqual(current.colleagues[0].pendingGroups, []);
  assert.equal(current.colleagues[0].recentMessages.length, 1);
  assert.equal(current.colleagues[0].recentMessages[0].messageId, 'feishu:om_dm1');
  assert.equal(current.colleagues[0].recentMessages[0].chatType, 'p2p');
  assert.equal(gateway.replyCalls.length, 0);

  // 诊断回声仍只服务群聊：群消息不会进入正式回复管道。
  await service.handleMessageEvent(id, messagePayload({ eventId: 'evt_g1', messageId: 'feishu:om_g1', chatId: 'feishu:oc_group1' }));
  assert.equal(accepted.length, 1);
  await waitFor(() => gateway.replyCalls.length === 1);
  assert.match(gateway.replyCalls[0].text, /诊断回声/);

  // 重复私聊事件被去重；其他聊天类型（如话题群）被忽略。
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_dm1', messageId: 'feishu:om_dm1', chatId: 'feishu:oc_dm_1', chatType: 'p2p', text: '你好', mentions: false,
  }));
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_x', messageId: 'feishu:om_x', chatId: 'feishu:oc_x', chatType: 'topic', text: 'x', mentions: false,
  }));
  assert.equal(accepted.length, 1);
  current = await service.getState();
  assert.equal(current.colleagues[0].recentMessages.length, 2);
});

test('new groups get onboarding, and only the operator who added the bot can enable the group by messaging in it', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-onboard-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const accepted = [];
  const pipeline = {
    accept(colleague, message, store) {
      accepted.push({
        colleagueId: colleague.id,
        message,
        hasStore: typeof store?.recordInboundMessage === 'function',
        allowed: [...(colleague.groups?.allow ?? [])],
      });
    },
    stopColleague() {},
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  let state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  // 机器人被 ou_adder 拉进新群：登记待启用群并发送入群指引。
  await service.handleBotAddedEvent(id, {
    event_id: 'evt_added_1',
    chat_id: 'feishu:oc_new_1',
    operator_id: { open_id: 'ou_adder' },
    create_time: String(Math.floor(Date.now() / 1000)),
  });
  await waitFor(() => gateway.sendCalls.length === 1);
  assert.equal(gateway.sendCalls[0].chatId, 'feishu:oc_new_1');
  assert.match(gateway.sendCalls[0].text, /小同/);
  assert.match(gateway.sendCalls[0].text, /启用本群/);
  assert.match(gateway.sendCalls[0].text, /直接 @我/);
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].pendingGroups.map((group) => group.chatId), ['feishu:oc_new_1']);
  assert.equal(state.colleagues[0].pendingGroups[0].addedBy, 'ou_adder');
  assert.equal(state.colleagues[0].pendingGroups[0].memberVersion, 2);
  assert.equal(state.colleagues[0].pendingGroups[0].addedByEventId, 'evt_added_1');
  assert.equal(state.colleagues[0].pendingGroups[0].autoEnableConsumed, false);

  // 其他成员在待启用群发消息：不启用、不处理。
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_other_1', messageId: 'feishu:om_other_1', chatId: 'feishu:oc_new_1', senderOpenId: 'ou_other', text: '你好', mentions: false,
  }));
  assert.equal(accepted.length, 0);
  assert.equal(gateway.replyCalls.length, 0);
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].groups.allow, []);
  assert.deepEqual(state.colleagues[0].pendingGroups.map((group) => group.chatId), ['feishu:oc_new_1']);

  // 添加人发送“启用本群”：自动允许该群、回复确认，命令本身不进入 AI 回复。
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_cmd', messageId: 'feishu:om_cmd', chatId: 'feishu:oc_new_1', senderOpenId: 'ou_adder', text: '启用本群', mentions: false,
  }));
  await waitFor(() => gateway.replyCalls.length === 1);
  assert.equal(gateway.replyCalls[0].replyTo, 'feishu:om_cmd');
  assert.match(gateway.replyCalls[0].text, /本群已启用/);
  assert.equal(accepted.length, 0);
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].groups.allow, ['feishu:oc_new_1']);
  assert.deepEqual(state.colleagues[0].pendingGroups, []);
  const store = service.getColleagueStore(id);
  const selfIntent = store.db.prepare('SELECT * FROM enable_intents WHERE chat_id = ?').get('feishu:oc_new_1');
  assert.equal(selfIntent.status, 'completed');
  assert.equal(selfIntent.policy, 'self');
  assert.equal(selfIntent.trigger_message_id, 'feishu:om_cmd');
  assert.equal(selfIntent.added_by, 'ou_adder');
  const selfChat = store.db.prepare('SELECT auth_epoch FROM chat_auth WHERE chat_id = ?').get('feishu:oc_new_1');
  assert.equal(selfIntent.bound_auth_epoch, selfChat.auth_epoch);

  // 启用后，其他成员的普通 @ 消息正常进入回复管道。
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_after', messageId: 'feishu:om_after', chatId: 'feishu:oc_new_1', senderOpenId: 'ou_other', text: '@_user_1 帮我看下部署', mentions: true,
  }));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].message.messageId, 'feishu:om_after');

  // 第二个群：添加人 @ 机器人发问题，自动启用并继续处理这条消息。
  await service.handleBotAddedEvent(id, {
    event_id: 'evt_added_2',
    chat_id: 'feishu:oc_new_2',
    operator_id: { open_id: 'ou_adder' },
    create_time: String(Math.floor(Date.now() / 1000)),
  });
  await waitFor(() => gateway.sendCalls.length === 2);
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_q', messageId: 'feishu:om_q', chatId: 'feishu:oc_new_2', senderOpenId: 'ou_adder', text: '@_user_1 帮我看下部署', mentions: true,
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accepted.length, 2);
  assert.equal(accepted[1].message.messageId, 'feishu:om_q');
  assert.equal(accepted[1].allowed.includes('feishu:oc_new_2'), true);
  assert.equal(gateway.replyCalls.length, 1);
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].groups.allow, ['feishu:oc_new_1', 'feishu:oc_new_2']);
  assert.deepEqual(state.colleagues[0].pendingGroups, []);
  const autoIntent = store.db.prepare('SELECT * FROM enable_intents WHERE chat_id = ?').get('feishu:oc_new_2');
  assert.equal(autoIntent.status, 'completed');
  assert.equal(autoIntent.policy, 'self');
  assert.equal(autoIntent.trigger_message_id, 'feishu:om_q');
});

test('disabling requireAddedByToEnable auto-enables new and pending groups', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-auto-enable-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const accepted = [];
  const pipeline = {
    accept(colleague, message, store) {
      accepted.push({
        colleagueId: colleague.id,
        message,
        allowed: [...(colleague.groups?.allow ?? [])],
        hasStore: typeof store?.recordInboundMessage === 'function',
      });
    },
    stopColleague() {},
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  let state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: [], requireAddedByToEnable: false },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  await service.handleBotAddedEvent(id, {
    event_id: 'evt_auto_added',
    chat_id: 'feishu:oc_auto_1',
    operator_id: { open_id: 'ou_adder' },
  });
  await waitFor(() => gateway.sendCalls.length === 1);
  assert.equal(gateway.sendCalls[0].chatId, 'feishu:oc_auto_1');
  assert.match(gateway.sendCalls[0].text, /本群已自动启用/);
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].groups.allow, ['feishu:oc_auto_1']);
  assert.deepEqual(state.colleagues[0].pendingGroups, []);

  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_auto_msg', messageId: 'feishu:om_auto_msg', chatId: 'feishu:oc_auto_1', senderOpenId: 'ou_other', text: '@_user_1 帮我看下部署', mentions: true,
  }));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].allowed.includes('feishu:oc_auto_1'), true);

  await service.saveColleague({ id, groups: { requireAddedByToEnable: true } });
  await service.handleBotAddedEvent(id, {
    event_id: 'evt_pending_added',
    chat_id: 'feishu:oc_pending_1',
    operator_id: { open_id: 'ou_adder' },
  });
  await waitFor(() => gateway.sendCalls.length === 2);
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].pendingGroups.map((group) => group.chatId), ['feishu:oc_pending_1']);

  await service.saveColleague({ id, groups: { requireAddedByToEnable: false } });
  await waitFor(() => gateway.sendCalls.length === 3);
  assert.equal(gateway.sendCalls[2].chatId, 'feishu:oc_pending_1');
  assert.match(gateway.sendCalls[2].text, /本群已启用/);
  await waitFor(() => service.configStore.findColleague(id).groups.allow.includes('feishu:oc_pending_1'));
  state = await service.getState();
  assert.deepEqual(state.colleagues[0].pendingGroups, []);
});

test('chat names are cached, injected into messages and refreshed by update events', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-chat-info-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  gateway.chatInfoHandler = (colleagueId, chatId) => {
    if (chatId === 'feishu:oc_group1') return { name: '研发群', chatMode: 'group', groupMessageType: 'chat' };
    if (chatId === 'feishu:oc_dm1') return { name: '', chatMode: 'p2p', groupMessageType: '' };
    return { name: '', chatMode: '', groupMessageType: '' };
  };
  const accepted = [];
  const pipeline = {
    accept(colleague, message) {
      accepted.push({ colleagueId: colleague.id, message });
    },
    stopColleague() {},
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  assert.deepEqual(await service.resolveChatInfo(id, 'feishu:oc_group1', { chatType: 'group' }), {
    name: '研发群', chatMode: 'group', groupMessageType: 'chat',
  });
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_name_1', messageId: 'feishu:om_name_1', chatId: 'feishu:oc_group1',
  }));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].message.chatName, '研发群');
  assert.equal(accepted[0].message.chatMode, 'group');
  assert.equal(accepted[0].message.groupMessageType, 'chat');
  assert.equal(gateway.chatInfoCalls.length, 1);

  await service.handleChatUpdatedEvent(id, {
    event_id: 'evt_chat_updated',
    chat_id: 'feishu:oc_group1',
    after_change: { name: '新研发群' },
  });
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_name_2', messageId: 'feishu:om_name_2', chatId: 'feishu:oc_group1',
  }));
  assert.equal(accepted[1].message.chatName, '新研发群');
  assert.equal(gateway.chatInfoCalls.length, 1);
  assert.deepEqual(await service.resolveChatInfo(id, 'feishu:oc_group1'), {
    name: '新研发群', chatMode: 'group', groupMessageType: 'chat',
  });

  gateway.chatInfoHandler = (colleagueId, chatId) => {
    if (chatId === 'feishu:oc_group1') return { name: '再改一次', chatMode: 'group', groupMessageType: 'thread' };
    if (chatId === 'feishu:oc_dm1') return { name: '', chatMode: 'p2p', groupMessageType: '' };
    return { name: '', chatMode: '', groupMessageType: '' };
  };
  await service.handleChatUpdatedEvent(id, {
    event_id: 'evt_chat_updated_2',
    chat_id: 'feishu:oc_group1',
    after_change: { description: '只改了描述' },
  });
  assert.deepEqual(await service.resolveChatInfo(id, 'feishu:oc_group1'), {
    name: '再改一次', chatMode: 'group', groupMessageType: 'thread',
  });
  assert.equal(gateway.chatInfoCalls.length, 2);

  assert.deepEqual(
    await service.resolveChatInfo(id, 'feishu:oc_dm1', { chatType: 'p2p', peerOpenId: 'ou_alice' }),
    { name: '', chatMode: 'p2p', groupMessageType: '' },
  );
  assert.equal(gateway.chatInfoCalls.at(-1).options.peerOpenId, 'ou_alice');
});

test('enabled groups backfill visible history once and handle invisible history', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-history-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  gateway.listChatHandler = (colleagueId, chatId) => {
    if (chatId === 'feishu:oc_visible') {
      return [
        {
          message_id: 'feishu:om_h1',
          chat_id: chatId,
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '历史消息：部署窗口定在周四' }) },
          create_time: '1700000000000',
          sender: { id: { open_id: 'ou_old' }, sender_type: 'user' },
        },
        {
          message_id: 'feishu:om_h2',
          chat_id: chatId,
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '已撤回的历史消息' }) },
          create_time: '1700000001000',
          sender: { id: { open_id: 'ou_old' }, sender_type: 'user' },
          deleted: true,
        },
        {
          message_id: 'feishu:om_h3',
          chat_id: chatId,
          msg_type: 'image',
          body: { content: '{"image_key":"img_x"}' },
          create_time: '1700000002000',
          sender: { id: { open_id: 'ou_old' }, sender_type: 'user' },
        },
      ];
    }
    if (chatId === 'feishu:oc_hidden') {
      throw new FeishuGatewayError('读取群历史消息失败（code 230050）：history invisible', { outcome: 'failed', code: 230050 });
    }
    return [];
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_visible', 'feishu:oc_hidden'] },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await waitFor(() => gateway.listChatCalls.length === 2);
  await waitFor(() => service.getColleagueStore(id).getMessage('feishu:om_h1') !== null);
  const store = service.getColleagueStore(id);
  assert.equal(store.getMessage('feishu:om_h1').source, 'history');
  assert.equal(store.getMessage('feishu:om_h1').contentText, '历史消息：部署窗口定在周四');
  assert.equal(store.getMessage('feishu:om_h1').chatId, 'feishu:oc_visible');
  assert.equal(store.getMessage('feishu:om_h3').contentText, null);
  assert.equal(store.getMessage('feishu:om_h2'), null);
  const current = await service.getState();
  assert.deepEqual(current.colleagues[0].recentMessages.map((entry) => entry.messageId).sort(), ['feishu:om_h1', 'feishu:om_h3']);
  assert.equal(store.hasSimpleEvent('history-backfill:feishu:oc_visible'), true);
  assert.equal(store.hasSimpleEvent('history-backfill:feishu:oc_hidden'), true);

  // 重连后不重复补读。
  await service.toggleColleague({ id, enabled: false });
  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gateway.listChatCalls.length, 2);
});

test('service consumes approval text commands, forwards card actions and cancels pending approvals', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-approval-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const accepted = [];
  const commands = [];
  const cancels = [];
  const flags = { disposed: false };
  const pipeline = {
    accept(colleague, message, store) { accepted.push(message.messageId); },
    stopColleague() {},
    async dispose() {},
  };
  const approvalBroker = {
    async handleTextCommand(colleague, message) {
      commands.push({ colleagueId: colleague.id, messageId: message.messageId });
      return message.contentText === '批准 ABCDEF';
    },
    async decideFromCard(colleagueId) {
      return { toast: { type: 'success', content: `ok:${colleagueId}` } };
    },
    async cancelColleague(id) { cancels.push(id); },
    async dispose() { flags.disposed = true; },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
    approvalBroker,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_group1'] },
    approvals: { whitelist: ['ou_approver'] },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_cmd', messageId: 'feishu:om_cmd', chatId: 'feishu:oc_group1', text: '批准 ABCDEF', mentions: false,
  }));
  assert.deepEqual(commands.map((entry) => entry.messageId), ['feishu:om_cmd']);
  assert.deepEqual(accepted, []);
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_normal', messageId: 'feishu:om_normal', chatId: 'feishu:oc_group1', text: '@_user_1 你好',
  }));
  assert.deepEqual(accepted, ['feishu:om_normal']);
  assert.deepEqual(await service.handleCardAction(id, { event: { action: { value: {} } } }), {
    toast: { type: 'success', content: `ok:${id}` },
  });
  await service.toggleColleague({ id, enabled: false });
  assert.deepEqual(cancels, [id]);
  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await service.removeColleague({ id });
  assert.deepEqual(cancels, [id, id]);
  await service.dispose();
  assert.equal(flags.disposed, true);
});

test('service routes question commands and card actions to the question broker and cancels on stop', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-question-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const accepted = [];
  const questionCommands = [];
  const questionCards = [];
  const questionCancels = [];
  const questionFlags = { disposed: false };
  const pipeline = {
    accept(colleague, message) { accepted.push(message.messageId); },
    stopColleague() {},
    async dispose() {},
  };
  const approvalBroker = {
    async handleTextCommand() { return false; },
    async decideFromCard() { return { toast: { type: 'info', content: 'approval' } }; },
    async cancelColleague() {},
    async dispose() {},
  };
  const questionBroker = {
    async handleTextCommand(colleague, message) {
      questionCommands.push(message.messageId);
      return message.contentText.startsWith('回答 ABCDEF');
    },
    async decideFromCard(colleagueId, payload) {
      questionCards.push({ colleagueId, payload });
      return { toast: { type: 'success', content: 'answered' } };
    },
    async cancelColleague(id) { questionCancels.push(id); },
    async dispose() { questionFlags.disposed = true; },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline,
    approvalBroker,
    questionBroker,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_group1'] },
    approvals: { whitelist: ['ou_approver'] },
  });
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_answer', messageId: 'feishu:om_answer', chatId: 'feishu:oc_group1', text: '回答 ABCDEF 继续', mentions: false,
  }));
  assert.deepEqual(questionCommands, ['feishu:om_answer']);
  assert.deepEqual(accepted, []);
  await service.handleMessageEvent(id, messagePayload({
    eventId: 'evt_normal_q', messageId: 'feishu:om_normal_q', chatId: 'feishu:oc_group1', text: '@_user_1 你好',
  }));
  assert.deepEqual(accepted, ['feishu:om_normal_q']);
  const questionPayload = { event: { action: { value: { action: 'answer_question', questionId: 'q1' } } } };
  assert.deepEqual(await service.handleCardAction(id, questionPayload), {
    toast: { type: 'success', content: 'answered' },
  });
  assert.equal(questionCards.length, 1);
  assert.deepEqual(await service.handleCardAction(id, { event: { action: { value: {} } } }), {
    toast: { type: 'info', content: 'approval' },
  });
  assert.equal(
    await service.handleCardAction(id, { event: { action: { value: { action: 'noop' } } } }),
    undefined,
  );
  assert.equal(
    await service.handleCardAction(id, { event: { action: { value: undefined } } }),
    undefined,
  );
  assert.equal(
    await service.handleCardAction(id, { event: { action: {} } }),
    undefined,
  );
  await service.toggleColleague({ id, enabled: false });
  assert.deepEqual(questionCancels, [id]);
  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await service.removeColleague({ id });
  assert.deepEqual(questionCancels, [id, id]);
  await service.dispose();
  assert.equal(questionFlags.disposed, true);
});

test('service exposes DSH workspaces, validates bindings and releases agents when workspace settings change', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-workspaces-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const workspaces = [
    { id: 'ws-ss', title: 'SS', mainDirectory: 'C:\\work\\primary', directories: ['C:\\work\\primary'], available: true },
    { id: 'ws-other', title: 'Other', mainDirectory: 'C:\\Other', directories: ['C:\\Other'], available: true },
    { id: 'ws-missing', title: 'Missing', mainDirectory: 'C:\\Missing', directories: ['C:\\Missing'], available: false },
  ];
  const workspaceResolver = {
    available: true,
    listWorkspaces: () => workspaces,
    getWorkspace: (id) => workspaces.find((item) => item.id === id) ?? null,
  };
  const gateway = new FakeGateway();
  const released = [];
  const agentRuntime = {
    async releaseColleague(id) { released.push(id); },
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    agentRuntime,
    workspaceResolver,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  let state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    workspaceId: 'ws-ss',
    switchableWorkspaceIds: ['ws-other'],
    groups: { allow: ['feishu:oc_group1'], workspaceOverrides: { 'feishu:oc_group1': 'ws-other' } },
  });
  assert.deepEqual(state.dshWorkspaces.map((item) => item.id), ['ws-ss', 'ws-other', 'ws-missing']);
  assert.equal(state.colleagues[0].workspaceId, 'ws-ss');
  assert.deepEqual(state.colleagues[0].switchableWorkspaceIds, ['ws-other']);
  assert.equal(state.colleagues[0].groups.workspaceOverrides, undefined);
  const id = state.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');

  await assert.rejects(() => service.saveColleague({
    id,
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    workspaceId: 'ws-missing',
    groups: { allow: ['feishu:oc_group1'] },
  }), /主目录不可用/);
  await assert.rejects(() => service.saveColleague({
    id,
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    workspaceId: 'ws-nope',
    groups: { allow: ['feishu:oc_group1'] },
  }), /工作区不存在/);
  state = await service.getState();
  assert.equal(state.colleagues[0].workspaceId, 'ws-ss');

  state = await service.setGroupAllowed({ id, chatId: 'feishu:oc_group2', allowed: true });
  assert.deepEqual(state.colleagues[0].groups.allow, ['feishu:oc_group1', 'feishu:oc_group2']);

  state = await service.saveColleague({
    id,
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    workspaceId: 'ws-other',
    switchableWorkspaceIds: [],
    groups: { allow: ['feishu:oc_group1', 'feishu:oc_group2'] },
  });
  assert.equal(state.colleagues[0].workspaceId, 'ws-other');
  assert.equal(released.includes(id), true);
  await waitFor(() => gateway.getStatus(id).state === 'connected');
});

test('service purges expired original messages per colleague retention and schedules a cleanup interval', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-retention-service-'));
  const fixedNow = 1_700_000_000_000;
  const intervals = [];
  const cleared = [];
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => fixedNow,
    setIntervalFn: (fn, delay) => {
      const timer = { fn, delay, unref() {} };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn: (timer) => cleared.push(timer),
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  assert.equal(intervals.length, 2);
  assert.equal(intervals[0].delay, 6 * 60 * 60 * 1000);
  assert.equal(intervals[1].delay, 15 * 1000);
  await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_retention' },
    appSecret: 'secret-value',
    context: { originalRetentionDays: 7 },
  });
  const id = (await service.getState()).colleagues[0].id;
  const store = service.getColleagueStore(id);
  const base = {
    chatId: 'feishu:oc_g1', chatType: 'group', senderId: 'ou_a', senderType: 'user', senderName: 'A',
    msgType: 'text', rawContent: '{}', mentions: [],
  };
  store.recordInboundMessage({ ...base, eventId: 'e_old', messageId: 'feishu:om_old', contentText: '很久以前的正文', createdAt: fixedNow - 8 * 24 * 60 * 60 * 1000 });
  store.recordInboundMessage({ ...base, eventId: 'e_new', messageId: 'feishu:om_new', contentText: '较新的正文', createdAt: fixedNow - 6 * 24 * 60 * 60 * 1000 });
  assert.equal(service.purgeExpiredOriginals({ colleagueId: id }).purged, 1);
  assert.equal(store.getMessage('feishu:om_old').contentText, null);
  assert.equal(store.getMessage('feishu:om_old').purgedAt !== null, true);
  assert.equal(store.getMessage('feishu:om_new').contentText, '较新的正文');
  intervals[0].fn();
  assert.equal(service.purgeExpiredOriginals({ colleagueId: id }).purged, 0);
  await service.dispose();
  assert.ok(cleared.includes(intervals[0]));
});

test('recall clears the body, invalidates memories and summaries and resets the chat session', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-recall-memory-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const agentRuntime = {
    resets: [],
    async resetChatSessions(colleagueId, chatId, options) {
      this.resets.push({ colleagueId, chatId, store: options?.store });
      return { deferred: false, reset: 1 };
    },
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    agentRuntime,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_recall' },
    appSecret: 'secret-value',
  });
  const id = (await service.getState()).colleagues[0].id;
  const store = service.getColleagueStore(id);
  store.recordInboundMessage({
    eventId: 'e1', messageId: 'feishu:om_1', chatId: 'feishu:oc_g1', chatType: 'group', senderId: 'ou_a', senderType: 'user',
    senderName: 'A', msgType: 'text', contentText: '会被撤回的内容', rawContent: '{}', mentions: [], createdAt: 1_700_000_000_000,
  });
  const memory = store.createMemory({ chatId: 'feishu:oc_g1', content: '基于撤回内容的记忆', sourceMessageIds: ['feishu:om_1'] });
  store.saveChatSummary({ chatId: 'feishu:oc_g1', summary: '包含撤回内容的摘要' });
  await service.handleRecallEvent(id, {
    event_id: 'evt_recall_x',
    message_id: 'feishu:om_1',
    chat_id: 'feishu:oc_g1',
    operator_id: { open_id: 'ou_alice' },
  });
  assert.equal(store.getMessage('feishu:om_1').deleted, true);
  assert.equal(store.getMessage('feishu:om_1').contentText, null);
  assert.equal(store.getMemory(memory.id).status, 'stale');
  assert.equal(store.getChatSummary('feishu:oc_g1'), null);
  assert.equal(store.listChatSummaries('feishu:oc_g1')[0].status, 'stale');
  assert.equal(agentRuntime.resets.length, 1);
  assert.equal(agentRuntime.resets[0].colleagueId, id);
  assert.equal(agentRuntime.resets[0].chatId, 'feishu:oc_g1');
  assert.equal(agentRuntime.resets[0].store, store);
});

test('admin memory management confirms candidates, promotes and clears chat memories, and maintains shared knowledge', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-admin-memory-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const agentRuntime = {
    resets: [],
    async resetChatSessions(colleagueId, chatId, options) {
      this.resets.push({ colleagueId, chatId, store: options?.store });
      return { deferred: false, reset: 1 };
    },
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    agentRuntime,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_admin_mem' },
    appSecret: 'secret-value',
  });
  const id = (await service.getState()).colleagues[0].id;
  const store = service.getColleagueStore(id);
  const createdResult = await service.saveMemory({ id, chatId: 'feishu:oc_g1', content: '管理员记录的本群记忆', kind: 'decision' });
  const adminMemory = createdResult.memory;
  assert.equal(adminMemory.scope, 'colleague');
  assert.equal(adminMemory.createdBy, 'admin');
  await service.saveMemory({ id, memoryId: adminMemory.id, content: '管理员更新后的内容', kind: 'fact' });
  assert.equal(store.getMemory(adminMemory.id).content, '管理员更新后的内容');
  assert.equal(store.getMemory(adminMemory.id).kind, 'fact');
  await service.saveMemory({ id, memoryId: adminMemory.id, content: '只在本聊天的内容', kind: 'fact', scope: 'local' });
  assert.equal(store.getMemory(adminMemory.id).scope, 'local');
  await service.saveMemory({ id, memoryId: adminMemory.id, content: '管理员更新后的内容', kind: 'fact', scope: 'colleague' });
  assert.equal(store.getMemory(adminMemory.id).scope, 'colleague');

  const candidate = store.createMemory({ id: 'mem_candidate', chatId: 'feishu:oc_g1', content: 'Agent 提名的共享候选', shareStatus: 'candidate' });
  assert.equal((await service.promoteMemory({ id, memoryId: candidate.id })).memory.scope, 'shared');
  assert.equal(store.searchMemories({ chatId: 'feishu:oc_g2', terms: ['共享候选'] }).some((entry) => entry.id === candidate.id), true);
  assert.equal((await service.demoteMemory({ id, memoryId: candidate.id })).memory.scope, 'colleague');
  const candidate2 = store.createMemory({ id: 'mem_candidate_2', chatId: 'feishu:oc_g1', content: '将被驳回的候选', shareStatus: 'candidate' });
  assert.equal((await service.rejectMemoryCandidate({ id, memoryId: candidate2.id })).memory.shareStatus, 'none');
  assert.equal((await service.promoteMemory({ id, memoryId: candidate2.id })).memory.scope, 'shared');

  store.saveChatSummary({ chatId: 'feishu:oc_g1', summary: '本群摘要', coveredUntilMessageId: 'feishu:om_1', coveredUntilCreatedAt: 1_000, coveredCount: 1 });
  store.createMemory({ id: 'mem_keep_global', chatId: 'feishu:oc_g1', content: '保持在公开共享的记忆', scope: 'shared' });
  const overview = await service.getMemoryOverview();
  const mine = overview.colleagues.find((entry) => entry.id === id);
  assert.ok(mine.summaries.some((entry) => entry.chatId === 'feishu:oc_g1'));
  assert.ok(mine.memories.some((entry) => entry.id === 'mem_candidate_2'));
  const cleared = await service.clearChatMemory({ id, chatId: 'feishu:oc_g1' });
  assert.equal(cleared.memories, 2);
  assert.equal(cleared.summaries, 1);
  assert.ok(store.getMemory('mem_candidate_2'));
  assert.ok(store.getMemory('mem_keep_global'));
  assert.equal(store.getChatSummary('feishu:oc_g1'), null);
  assert.equal(agentRuntime.resets.at(-1).chatId, 'feishu:oc_g1');

  store.saveChatSummary({ chatId: 'feishu:oc_g1', summary: '稍后删除的摘要' });
  assert.equal((await service.removeSummary({ id, chatId: 'feishu:oc_g1' })).removed, true);
  await assert.rejects(() => service.removeSummary({ id, chatId: 'feishu:oc_g1' }), /找不到对应的摘要/);
  assert.equal((await service.removeMemory({ id, memoryId: 'mem_keep_global' })).removed, true);

  const payload = { id: 'kb_flow', title: '发布流程', content: '发布前完成回归测试并通知测试群。' };
  const savedKnowledge = await service.saveSharedKnowledge(payload);
  assert.equal(savedKnowledge.entry.id, 'kb_flow');
  assert.equal(savedKnowledge.entry.updatedAt > 0, true);
  const state = await service.getState();
  assert.equal(state.sharedKnowledge.length, 1);
  assert.equal(state.sharedKnowledge[0].title, '发布流程');
  const removedKnowledge = await service.removeSharedKnowledge({ id: 'kb_flow' });
  assert.equal(removedKnowledge.removed, true);
  assert.deepEqual(removedKnowledge.sharedKnowledge, []);
  await assert.rejects(() => service.removeSharedKnowledge({ id: 'kb_flow' }), /找不到团队公共资料/);
  await assert.rejects(() => service.saveSharedKnowledge({ title: '', content: '缺少标题' }), /sharedKnowledge\[0\]\.title/);
  await assert.rejects(() => service.saveMemory({ id, memoryId: 'mem_missing', content: '不存在' }), /找不到记忆/);
});

test('service saves plugin default methodology and releases colleague sessions only when it changes', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-prompt-defaults-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const stopped = [];
  const released = [];
  const pipeline = {
    accept() {},
    stopColleague(id) { stopped.push(id); },
    async dispose() {},
  };
  const agentRuntime = {
    async releaseColleague(id) { released.push(id); },
    async dispose() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    pipeline,
    agentRuntime,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  await service.saveColleague({ label: '小同', feishu: { brand: 'feishu', appId: 'cli_defaults1' }, appSecret: 'secret-1' });
  await service.saveColleague({ label: '小蓝', feishu: { brand: 'feishu', appId: 'cli_defaults2' }, appSecret: 'secret-2' });
  const initial = await service.getState();
  assert.deepEqual(initial.defaults, { methodology: '' });
  const ids = initial.colleagues.map((entry) => entry.id).sort();
  stopped.length = 0;
  released.length = 0;

  const saved = await service.saveDefaults({ methodology: '  团队默认：先澄清再动手。  ' });
  assert.equal(saved.defaults.methodology, '团队默认：先澄清再动手。');
  assert.deepEqual([...stopped].sort(), ids);
  assert.deepEqual([...released].sort(), ids);

  const unchanged = await service.saveDefaults({ methodology: '团队默认：先澄清再动手。' });
  assert.equal(unchanged.defaults.methodology, '团队默认：先澄清再动手。');
  assert.equal(stopped.length, ids.length);
  assert.equal(released.length, ids.length);

  const cleared = await service.saveDefaults({ methodology: '   ' });
  assert.equal(cleared.defaults.methodology, '');
  assert.equal(stopped.length, ids.length * 2);
  assert.equal(released.length, ids.length * 2);
  await assert.rejects(() => service.saveDefaults({ methodology: 123 }), /defaults\.methodology/);
});

test('secret rotation versions refs, retires old credentials after a delay and rolls back failed saves', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-cred-'));
  const secrets = new Map();
  const provider = {
    failUnset: new Set(),
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) {
      if (provider.failUnset.has(ref)) {
        provider.failUnset.delete(ref);
        throw new Error('unset failed');
      }
      secrets.delete(ref);
    },
  };
  let clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials: provider,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => clock,
    setIntervalFn: (fn, delay) => ({ fn, delay, unref() {} }),
    clearIntervalFn() {},
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_rot123' }, appSecret: 'secret-1',
  });
  const id = created.colleagues[0].id;
  const baseRef = created.colleagues[0].feishu.appSecretRef;
  assert.equal(baseRef, `DSH_COLLEAGUE_${id.replaceAll('-', '_').toUpperCase()}_APP_SECRET`);
  assert.equal(secrets.get(baseRef), 'secret-1');

  const rotated = await service.saveColleague({ id, appSecret: 'secret-2' });
  const ref2 = rotated.colleagues[0].feishu.appSecretRef;
  assert.equal(ref2, `${baseRef}:v2`);
  assert.equal(secrets.get(ref2), 'secret-2');
  assert.equal(secrets.get(baseRef), 'secret-1', '旧引用保留供在途请求与回退窗口使用');
  const store = service.getColleagueStore(id);
  let rows = store.db.prepare('SELECT * FROM credential_retirements WHERE colleague_id = ?').all(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref, baseRef);
  assert.equal(rows[0].reason, 'old');
  assert.equal(rows[0].retire_after, clock + 7 * 24 * 60 * 60 * 1000);

  const edited = await service.saveColleague({ id, persona: '保持人设' });
  assert.equal(edited.colleagues[0].feishu.appSecretRef, ref2, '保存其他配置保留版本化引用');
  assert.equal(secrets.get(ref2), 'secret-2');

  clock += 7 * 24 * 60 * 60 * 1000 - 1;
  assert.deepEqual(await service.retireExpiredCredentials(), { retired: 0 });
  assert.equal(secrets.has(baseRef), true);
  clock += 1;
  assert.deepEqual(await service.retireExpiredCredentials(), { retired: 1 });
  assert.equal(secrets.has(baseRef), false);
  assert.equal(secrets.get(ref2), 'secret-2');
  rows = store.db.prepare('SELECT * FROM credential_retirements WHERE colleague_id = ?').all(id);
  assert.equal(rows.length, 0);

  const originalUpsert = service.configStore.compareAndWriteColleague.bind(service.configStore);
  service.configStore.compareAndWriteColleague = async () => { throw new Error('disk full'); };
  await assert.rejects(() => service.saveColleague({ id, appSecret: 'secret-3' }), /disk full/);
  assert.equal(secrets.has(`${baseRef}:v3`), false, '配置保存失败时移除未激活的新引用');
  assert.equal((await service.getState()).colleagues[0].feishu.appSecretRef, ref2);
  assert.equal(secrets.get(ref2), 'secret-2');

  provider.failUnset.add(`${baseRef}:v3`);
  await assert.rejects(() => service.saveColleague({ id, appSecret: 'secret-4' }), /disk full/);
  assert.equal(secrets.get(`${baseRef}:v3`), 'secret-4');
  rows = store.db.prepare('SELECT * FROM credential_retirements WHERE colleague_id = ?').all(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref, `${baseRef}:v3`);
  assert.equal(rows[0].reason, 'unactivated_new');
  assert.equal(rows[0].retire_after, clock + 7 * 24 * 60 * 60 * 1000);
  service.configStore.compareAndWriteColleague = originalUpsert;
  clock += 7 * 24 * 60 * 60 * 1000;
  assert.deepEqual(await service.retireExpiredCredentials(), { retired: 1 });
  assert.equal(secrets.has(`${baseRef}:v3`), false);
  assert.equal(secrets.get(ref2), 'secret-2');

  const again = await service.saveColleague({ id, appSecret: 'secret-5' });
  const ref3 = again.colleagues[0].feishu.appSecretRef;
  assert.equal(ref3, `${baseRef}:v3`);
  assert.equal(secrets.get(ref3), 'secret-5');
  await service.removeColleague({ id });
  assert.equal(secrets.has(ref3), false, '删除同事移除当前引用');
  assert.equal(secrets.has(ref2), false, '删除同事同时清理历史退役义务引用');
  rows = store.db.prepare('SELECT * FROM credential_retirements WHERE colleague_id = ?').all(id);
  assert.equal(rows.length, 0);
});

test('deleting a colleague records cleanup intent, commit marker and lifecycle metadata', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-delete-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const NOW = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => NOW,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_del123' },
    appSecret: 'secret-del',
    context: { originalRetentionDays: 7 },
  });
  const id = created.colleagues[0].id;
  const ref = created.colleagues[0].feishu.appSecretRef;
  const store = service.getColleagueStore(id);
  store.setMeta('identity_epoch', '3');
  store.recordInboundMessage({
    eventId: 'evt_del_1', messageId: 'feishu:om_del_1', chatId: 'feishu:oc_g1', chatType: 'group',
    senderId: 'ou_a', senderType: 'user', senderName: 'A', msgType: 'text',
    contentText: '删除前正文', rawContent: '{"text":"删除前正文"}', mentions: [],
    mentionedAccount: false, createdAt: NOW,
  });
  await service.removeColleague({ id });

  const registry = JSON.parse(await readFile(path.join(dataDir, 'cleanup-registry.json'), 'utf8'));
  assert.equal(registry.entries.length, 1);
  const entry = registry.entries[0];
  assert.equal(entry.status, 'finished');
  assert.equal(entry.colleagueId, id);
  assert.equal(entry.appId, 'cli_del123');
  assert.equal(entry.credentialRef, ref);
  assert.equal(entry.identity_epoch_at_delete, 3);
  assert.equal(entry.retention_days, 7);
  assert.equal(entry.retain_until, NOW + 7 * 24 * 60 * 60 * 1000);
  assert.equal(entry.deleting_lifecycle_epoch, 1);
  assert.ok(entry.db_instance_id);
  assert.equal(entry.deletedAt, NOW);
  const marker = JSON.parse(await readFile(path.join(dataDir, 'cleanup-commits', `${entry.changeId}.json`), 'utf8'));
  assert.equal(marker.changeId, entry.changeId);
  assert.equal(marker.colleagueId, id);
  assert.equal(marker.db_instance_id, entry.db_instance_id);
  assert.equal(marker.config_fingerprint_after, 'absent');
  assert.equal(marker.config_fingerprint_before, entry.config_fingerprint_before);
  assert.equal(store.getMeta('lifecycle_state'), 'deleted');
  assert.equal(store.getMeta('lifecycle_epoch'), '1');
  assert.equal(store.getMeta('deleting_change_id'), entry.changeId);
  assert.equal(store.getMeta('deleted_at'), String(NOW));
  const purgedMessage = store.db.prepare('SELECT content_text, raw_content FROM messages WHERE message_id = ?').get('feishu:om_del_1');
  assert.equal(purgedMessage.content_text, null);
  assert.equal(purgedMessage.raw_content, null);
  assert.equal(secrets.has(ref), false);
});

test('failed config removal rolls back delete preparation and keeps the colleague', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-delete-fail-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_delfail' }, appSecret: 'secret-keep',
  });
  const id = created.colleagues[0].id;
  const store = service.getColleagueStore(id);
  const original = service.configStore.removeColleague.bind(service.configStore);
  service.configStore.removeColleague = async () => { throw new Error('disk full'); };
  await assert.rejects(() => service.removeColleague({ id }), /disk full/);
  service.configStore.removeColleague = original;

  const registry = JSON.parse(await readFile(path.join(dataDir, 'cleanup-registry.json'), 'utf8'));
  assert.deepEqual(registry.entries, []);
  assert.equal(store.getMeta('lifecycle_state'), 'active');
  assert.equal(store.getMeta('deleting_change_id', null), null);
  assert.equal(store.getMeta('lifecycle_epoch', '0'), '1', '生命周期代次单调递增，回滚不回退');
  assert.ok((await service.getState()).colleagues.some((colleague) => colleague.id === id));
  assert.equal(secrets.has(created.colleagues[0].feishu.appSecretRef), true);
});

test('startup reconciliation finishes committed deletions and rolls back uncommitted preparation', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-reconcile-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const NOW = 1_800_000_000_000;
  const makeService = () => new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => NOW,
  });
  const first = makeService();
  await first.start();
  const state = await first.saveColleague({ label: '小同', feishu: { brand: 'feishu', appId: 'cli_rec1' }, appSecret: 'secret-a' });
  const idA = state.colleagues[0].id;
  const refA = state.colleagues[0].feishu.appSecretRef;
  const second = await first.saveColleague({ label: '小蓝', feishu: { brand: 'feishu', appId: 'cli_rec2' }, appSecret: 'secret-b' });
  const idB = second.colleagues.find((colleague) => colleague.id !== idA).id;
  const colleagueB = second.colleagues.find((colleague) => colleague.id === idB);
  const storeA = first.getColleagueStore(idA);
  const storeB = first.getColleagueStore(idB);

  const registry = new CleanupRegistry({ dataDir, now: () => NOW });
  await registry.load();
  const entryA = await registry.beginDelete({
    colleagueId: idA, appId: 'cli_rec1', brand: 'feishu', credentialRef: refA,
    configFingerprintBefore: configFingerprint(state.colleagues[0]), dbInstanceId: 'db-a',
    deletingLifecycleEpoch: 1, retentionDays: 30,
  });
  storeA.setMeta('lifecycle_state', 'deleting');
  storeA.setMeta('lifecycle_epoch', '1');
  storeA.setMeta('deleting_change_id', entryA.changeId);
  storeA.setMeta('db_instance_id', 'db-a');
  await registry.writeCommitMarker({
    changeId: entryA.changeId, colleagueId: idA, dbInstanceId: 'db-a',
    configFingerprintBefore: entryA.config_fingerprint_before, configFingerprintAfter: 'absent', deletedAt: NOW,
  });
  await first.configStore.removeColleague(idA);

  const entryB = await registry.beginDelete({
    colleagueId: idB, appId: 'cli_rec2', brand: 'feishu', credentialRef: colleagueB.feishu.appSecretRef,
    configFingerprintBefore: configFingerprint(first.configStore.findColleague(idB)), dbInstanceId: 'db-b',
    deletingLifecycleEpoch: 1, retentionDays: 30,
  });
  storeB.setMeta('lifecycle_state', 'deleting');
  storeB.setMeta('lifecycle_epoch', '1');
  storeB.setMeta('deleting_change_id', entryB.changeId);
  storeB.setMeta('db_instance_id', 'db-b');
  await first.dispose();

  const restarted = makeService();
  t.after(async () => {
    await restarted.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await restarted.start();
  const recovered = JSON.parse(await readFile(path.join(dataDir, 'cleanup-registry.json'), 'utf8'));
  assert.equal(recovered.entries.length, 1);
  assert.equal(recovered.entries[0].changeId, entryA.changeId);
  assert.equal(recovered.entries[0].status, 'finished');
  const reopenedA = restarted.getColleagueStore(idA);
  const reopenedB = restarted.getColleagueStore(idB);
  assert.equal(reopenedA.getMeta('lifecycle_state'), 'deleted');
  assert.equal(reopenedB.getMeta('lifecycle_state'), 'active');
  assert.equal(reopenedB.getMeta('deleting_change_id', null), null);
  assert.equal(secrets.has(refA), false);
  assert.equal(secrets.has(colleagueB.feishu.appSecretRef), true);
  const config = await restarted.getState();
  assert.deepEqual(config.colleagues.map((colleague) => colleague.id), [idB]);
});

test('membership events update chat authorization versions and eligibility windows', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-auth-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  let clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_auth1' },
    appSecret: 'secret-auth',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  let row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.allowedConfig, true);
  assert.equal(row.authorized, true);
  assert.equal(row.authEpoch, 1);
  assert.equal(row.memberVersion, 1);

  await service.handleBotRemovedEvent(id, { event_id: 'evt_rm1', chat_id: 'feishu:oc_group1', create_time: '1800000000' });
  row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.inGroup, false);
  assert.equal(row.authorized, false);
  assert.equal(row.authEpoch, 2);
  assert.equal(row.memberVersion, 2);
  assert.equal(row.eligibleFrom, 0);
  assert.equal(chatAuth.checkEligibility({ chatId: 'feishu:oc_group1', createdAt: clock + 1 }).reason, 'unauthorized');

  clock = 1_800_000_002_000;
  await service.handleBotAddedEvent(id, { event_id: 'evt_add1', chat_id: 'feishu:oc_group1', create_time: '1800000002' });
  row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.inGroup, true);
  assert.equal(row.authorized, true);
  assert.equal(row.authEpoch, 3);
  assert.equal(row.memberVersion, 3);
  assert.equal(row.eligibleFrom, clock);
  assert.equal(chatAuth.checkEligibility({ chatId: 'feishu:oc_group1', createdAt: clock - 1 }).reason, 'before_eligible');
  assert.equal(chatAuth.checkEligibility({ chatId: 'feishu:oc_group1', createdAt: clock }).allowed, true);

  clock = 1_800_000_010_000;
  await service.setGroupAllowed({ id, chatId: 'feishu:oc_group1', allowed: false });
  row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.allowedConfig, false);
  assert.equal(row.authorized, false);
  assert.equal(row.authEpoch, 4);
  clock = 1_800_000_020_000;
  await service.setGroupAllowed({ id, chatId: 'feishu:oc_group1', allowed: true });
  row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.allowedConfig, true);
  assert.equal(row.authorized, true);
  assert.equal(row.authEpoch, 5);
  assert.equal(row.eligibleFrom, clock);
});

test('service reconciles in-flight outbox rows to unknown on first store open', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-outbox-reconcile-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const makeService = () => new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => 1_800_000_000_000,
  });
  const first = makeService();
  await first.start();
  const created = await first.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_ob1' }, appSecret: 'secret-ob',
  });
  const id = created.colleagues[0].id;
  const store = first.getColleagueStore(id);
  const intent = store.createOutboxIntent({ dedupeKey: 'svc:k1', chatId: 'feishu:oc_g1', text: 'x' });
  store.updateOutboxStatus(intent.entry.id, 'sending');
  await first.dispose();
  const second = makeService();
  t.after(async () => {
    await second.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await second.start();
  const reopened = second.getColleagueStore(id);
  const row = reopened.listOutbox(20).find((entry) => entry.dedupeKey === 'svc:k1');
  assert.equal(row.status, 'unknown');
  assert.match(row.lastError, /结果未知/);
});

test('identity changes bump identity epoch and set the eligibility window', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-identity-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  let clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_id1' }, appSecret: 'secret-1',
  });
  const id = created.colleagues[0].id;
  const store = service.getColleagueStore(id);
  assert.equal(store.getMeta('identity_epoch'), '1');
  assert.equal(store.getMeta('identity_eligible_from'), String(clock));
  assert.equal(store.getMeta('identity_change_reason'), 'create');

  await service.saveColleague({ id, persona: '新的人设' });
  assert.equal(store.getMeta('identity_epoch'), '1', '仅修改运行配置不递增身份代次');

  clock += 1000;
  await service.toggleColleague({ id, enabled: false });
  assert.equal(store.getMeta('identity_epoch'), '2');
  assert.equal(store.getMeta('identity_eligible_from'), String(clock));
  assert.equal(store.getMeta('identity_change_reason'), 'disable');

  clock += 1000;
  await service.toggleColleague({ id, enabled: true });
  assert.equal(store.getMeta('identity_epoch'), '3');
  assert.equal(store.getMeta('identity_change_reason'), 'enable');

  clock += 1000;
  await service.saveColleague({ id, appSecret: 'secret-2' });
  assert.equal(store.getMeta('identity_epoch'), '4');
  assert.equal(store.getMeta('identity_eligible_from'), String(clock));
  assert.equal(store.getMeta('identity_change_reason'), 'credential');
});

test('startup membership audit corrects missing bot membership and re-add restores authorization', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-membership-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  let clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  gateway.isInChatHandler = async () => false;
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_audit1' },
    appSecret: 'secret-audit',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  await waitFor(() => gateway.membershipCalls.some((call) => call.chatId === 'feishu:oc_group1'));
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  await waitFor(() => chatAuth.getChat('feishu:oc_group1')?.membershipLastAuditedAt != null);
  let row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.inGroup, false);
  assert.equal(row.authorized, false);
  assert.equal(row.membershipVerificationPending, false);
  assert.equal(row.memberVersion, 2);
  assert.equal(row.authEpoch, 2);
  assert.equal(chatAuth.checkEligibility({ chatId: 'feishu:oc_group1', createdAt: clock + 1 }).reason, 'unauthorized');

  clock += 1000;
  await service.handleBotAddedEvent(id, {
    event_id: 'evt_add_audit', chat_id: 'feishu:oc_group1', create_time: String(Math.floor(clock / 1000)),
  });
  row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.inGroup, true);
  assert.equal(row.authorized, true);
  assert.equal(row.eligibleFrom, clock);
  assert.equal(row.memberVersion, 3);
});

test('failed group config write keeps pending change frozen and reconcile rolls it back', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-config-freeze-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_cfg1' },
    appSecret: 'secret-cfg',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  const pendingRows = () => store.db.prepare('SELECT * FROM pending_config_change WHERE colleague_id = ?').all(id);
  const original = service.configStore.compareAndWriteColleague.bind(service.configStore);
  service.configStore.compareAndWriteColleague = async () => { throw new Error('disk full'); };
  await assert.rejects(() => service.setGroupAllowed({ id, chatId: 'feishu:oc_group1', allowed: false }), /disk full/);
  service.configStore.compareAndWriteColleague = original;
  assert.equal(pendingRows().length, 1);
  assert.equal(chatAuth.getChat('feishu:oc_group1').allowedConfig, false, '预应用的授权变更保留到恢复');
  await assert.rejects(() => service.setGroupAllowed({ id, chatId: 'feishu:oc_group2', allowed: true }), /冻结/);
  await assert.rejects(() => service.saveColleague({ id, persona: '新人设' }), /冻结/);
  const result = await service.reconcileConfigChanges();
  assert.equal(result.recovered, 1);
  assert.equal(pendingRows().length, 0);
  const row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.allowedConfig, true);
  assert.equal(row.authorized, true);
});

test('reconcile confirms a pending change when config already matches the target', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-config-confirm-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_cfg2' },
    appSecret: 'secret-cfg2',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  await service.setGroupAllowed({ id, chatId: 'feishu:oc_group1', allowed: false });
  const current = service.configStore.findColleague(id);
  const ledger = new ConfigChangeLedger({ db: store.db, colleagueId: id, now: () => clock });
  ledger.begin({
    scope: 'group',
    chatId: 'feishu:oc_group1',
    oldFingerprint: 'old-fp',
    newFingerprint: configFingerprint(current),
    operation: { chatId: 'feishu:oc_group1', oldAllowed: true },
    now: clock,
  });
  const result = await service.reconcileConfigChanges();
  assert.equal(result.recovered, 1);
  assert.equal(ledger.getPending(), null);
  assert.equal(chatAuth.getChat('feishu:oc_group1').allowedConfig, false);
  assert.equal(chatAuth.getChat('feishu:oc_group1').authorized, false);
});

test('startup reconciliation completes active enable intents for authorized chats and cancels expired ones', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-intents-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const clock = 1_800_000_000_000;
  const makeService = () => new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    now: () => clock,
  });
  const first = makeService();
  await first.start();
  const created = await first.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_int1' },
    appSecret: 'secret-int1',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  const store = first.getColleagueStore(id);
  const intents = new EnableIntentLedger({ db: store.db, colleagueId: id, now: () => clock });
  const active = intents.begin({
    chatId: 'feishu:oc_group1', policy: 'self', appId: 'cli_int1', triggerMessageId: 'feishu:om_1', verifyDeadline: clock + 60_000, now: clock,
  });
  assert.equal(active.created, true);
  const expired = intents.begin({
    chatId: 'feishu:oc_other', policy: 'auto', appId: 'cli_int1', verifyDeadline: clock - 1, now: clock - 120_000,
  });
  assert.equal(expired.created, true);
  await first.dispose();

  const second = makeService();
  t.after(async () => {
    await second.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await second.start();
  const reopened = second.getColleagueStore(id);
  const ledger = new EnableIntentLedger({ db: reopened.db, colleagueId: id, now: () => clock });
  const rows = ledger.listRecent(10);
  const allowedIntent = rows.find((row) => row.chatId === 'feishu:oc_group1');
  assert.equal(allowedIntent.status, 'completed');
  assert.ok(allowedIntent.boundAuthEpoch >= 1);
  const expiredIntent = rows.find((row) => row.chatId === 'feishu:oc_other');
  assert.equal(expiredIntent.status, 'cancelled');
  assert.equal(expiredIntent.reason, 'expired');
});

test('startup recovery re-feeds accepted messages without a reply run and skips others', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-msg-recovery-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const clock = 1_800_000_000_000;
  const makeService = (pipeline) => new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(),
    pipeline,
    now: () => clock,
  });
  const firstAccepted = [];
  const first = makeService({
    accept(colleague, message) { firstAccepted.push(message.messageId); },
    stopColleague() {},
    async dispose() {},
  });
  await first.start();
  const created = await first.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_recmsg' }, appSecret: 'secret-msg',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  const store = first.getColleagueStore(id);
  const base = {
    chatType: 'group', senderId: 'ou_alice', senderType: 'user', senderName: 'Alice', msgType: 'text',
    rawContent: '{"text":"hi"}', mentions: [], mentionedAccount: true, createdAt: clock,
  };
  store.recordInboundMessage({ ...base, eventId: 'evt_rec1', messageId: 'feishu:om_rec1', chatId: 'feishu:oc_group1', contentText: '请回答' });
  store.updateMessageReplyState('feishu:om_rec1', { replyState: 'accepted', phase: 'accepted' });
  store.recordInboundMessage({ ...base, eventId: 'evt_rec2', messageId: 'feishu:om_rec2', chatId: 'feishu:oc_other', contentText: '不在允许群', mentionedAccount: false });
  store.updateMessageReplyState('feishu:om_rec2', { replyState: 'accepted', phase: 'accepted' });
  store.recordInboundMessage({ ...base, eventId: 'evt_rec3', messageId: 'feishu:om_rec3', chatId: 'feishu:oc_group1', contentText: '已有任务' });
  store.updateMessageReplyState('feishu:om_rec3', { replyState: 'accepted', phase: 'accepted' });
  const mapping = new ReplyMapping({ db: store.db, now: () => clock });
  const recRun = mapping.startRun({
    colleagueId: id, chatId: 'feishu:oc_group1', chatType: 'group', triggerMessageId: 'feishu:om_rec3', requestExcerpt: '已有任务', now: clock,
  });
  await first.dispose();

  const accepted = [];
  const second = makeService({
    accept(colleague, message) { accepted.push(message.messageId); },
    stopColleague() {},
    async dispose() {},
  });
  t.after(async () => {
    await second.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await second.start();
  await waitFor(() => accepted.length >= 1);
  assert.deepEqual(accepted, ['feishu:om_rec1']);
  const reopened = second.getColleagueStore(id);
  assert.equal(reopened.getMessage('feishu:om_rec1').replyState, 'recovered');
  assert.equal(reopened.getMessage('feishu:om_rec1').inboundPhase, 'recovered');
  assert.equal(reopened.getMessage('feishu:om_rec2').replyState, 'skipped');
  assert.equal(reopened.getMessage('feishu:om_rec2').inboundPhase, 'recovered_unauthorized');
  assert.equal(reopened.getMessage('feishu:om_rec3').replyState, 'planning');
  assert.equal(reopened.getMessage('feishu:om_rec3').replyRunId, recRun.run.id);
});

test('deleting a colleague closes leftover CardKit streams and removes reactions with a cleanup client before purging', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-cleanup-client-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_clean1' }, appSecret: 'secret-clean',
  });
  const id = created.colleagues[0].id;
  const store = service.getColleagueStore(id);
  const mapping = new ReplyMapping({ db: store.db, now: () => clock });
  const run = mapping.startRun({
    colleagueId: id, chatId: 'feishu:oc_g1', chatType: 'group', triggerMessageId: 'feishu:om_1', requestExcerpt: '任务', now: clock,
  });
  const card = mapping.createCard({
    dedupeKey: 'outbound:cleanup:1', runId: run.run.id, colleagueId: id, chatId: 'feishu:oc_g1', chatType: 'group',
    triggerMessageId: 'feishu:om_1', mode: 'cardkit', kind: 'progress', cardkitCardId: 'cardkit_del',
    messageState: 'sending', state: 'active', now: clock,
  }).card;
  mapping.markCardSent(card.id, { messageId: 'feishu:om_card_del', now: clock });
  mapping.updateCard(card.id, { cardkitSequence: 4 }, clock);
  const reactions = new ReactionLedger({ db: store.db, now: () => clock, logger: silentLogger });
  const begin = reactions.beginAdd({ colleagueId: id, messageId: 'feishu:om_1', emojiType: 'OnIt', now: clock });
  reactions.markAddSuccess(begin.row.id, { reactionId: 'reaction_del', now: clock });
  await service.removeColleague({ id });
  assert.equal(gateway.cleanupClients.length, 1);
  assert.equal(gateway.cleanupClients[0].colleague.feishu.appId, 'cli_clean1');
  assert.equal(gateway.cleanupClients[0].secret, 'secret-clean');
  const calls = gateway.cleanupClients[0].calls;
  assert.ok(calls.some((call) => call[0] === 'closeStreaming' && call[1] === 'cardkit_del' && call[2] === 5));
  assert.ok(calls.some((call) => call[0] === 'removeReaction' && call[1] === 'feishu:om_1' && call[2] === 'reaction_del'));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM reply_cards').get().n, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM message_reactions').get().n, 0);
});

test('membership audit rebuilds the current-cycle pending group without inheriting the old adder', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-audit-pending-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  let clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_audit_pending' }, appSecret: 'secret-audit-pending',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  await waitFor(() => chatAuth.getChat('feishu:oc_group1')?.membershipLastAuditedAt != null);
  chatAuth.setAllowedConfig({ chatId: 'feishu:oc_group1', allowed: false, now: clock });
  chatAuth.applyMemberEvent({ chatId: 'feishu:oc_group1', kind: 'bot_removed', eventTime: clock + 100, now: clock });
  const pendingEvent = chatAuth.applyMemberEvent({ chatId: 'feishu:oc_group1', kind: 'bot_added', eventTime: clock + 50, now: clock });
  assert.equal(pendingEvent.chat.membershipVerificationPending, true);
  assert.equal(pendingEvent.chat.membershipRequiresNewCycle, true);
  store.recordPendingGroup('feishu:oc_group1', { addedBy: 'ou_old', memberVersion: 1, eventId: 'evt_old', now: clock });
  gateway.isInChatHandler = async () => true;
  await service.toggleColleague({ id, enabled: false });
  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => store.getPendingGroup('feishu:oc_group1')?.addedBy === null);
  const row = chatAuth.getChat('feishu:oc_group1');
  assert.equal(row.inGroup, true);
  assert.equal(row.authorized, false);
  const pending = store.getPendingGroup('feishu:oc_group1');
  assert.ok(pending);
  assert.equal(pending.addedBy, null, '不继承旧添加人');
  assert.equal(pending.addedByEventId, null);
  assert.equal(pending.memberVersion, row.memberVersion);
  assert.equal(pending.autoEnableConsumed, false);

  clock += 5 * 60 * 1000 + 1000;
  chatAuth.setAllowedConfig({ chatId: 'feishu:oc_group1', allowed: true, now: clock });
  gateway.isInChatHandler = async () => false;
  await service.toggleColleague({ id, enabled: false });
  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => chatAuth.getChat('feishu:oc_group1')?.inGroup === false && chatAuth.getChat('feishu:oc_group1')?.membershipVerificationPending === false);
  assert.equal(store.getPendingGroup('feishu:oc_group1'), null);
});

test('saving a colleague with group allow changes uses pending CAS and reconcile applies the target', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-save-cas-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_save_cas' }, appSecret: 'secret-save-cas',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  const saved = await service.saveColleague({ id, groups: { allow: ['feishu:oc_group1', 'feishu:oc_group2'] } });
  assert.deepEqual([...saved.colleagues[0].groups.allow].sort(), ['feishu:oc_group1', 'feishu:oc_group2']);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM pending_config_change').get().n, 0);
  assert.equal(chatAuth.getChat('feishu:oc_group2').allowedConfig, true);
  assert.equal(chatAuth.getChat('feishu:oc_group2').authorized, true);

  chatAuth.setAllowedConfig({ chatId: 'feishu:oc_group2', allowed: false, now: clock });
  const current = service.configStore.findColleague(id);
  const ledger = new ConfigChangeLedger({ db: store.db, colleagueId: id, now: () => clock });
  ledger.begin({
    scope: 'colleague',
    oldFingerprint: 'old-fp',
    newFingerprint: configFingerprint(current),
    operation: { type: 'save_colleague', allowChanges: [{ chatId: 'feishu:oc_group2', oldAllowed: false, newAllowed: true }] },
    now: clock,
  });
  const result = await service.reconcileConfigChanges();
  assert.equal(result.recovered, 1);
  assert.equal(ledger.getPending(), null);
  assert.equal(chatAuth.getChat('feishu:oc_group2').allowedConfig, true);
  assert.equal(chatAuth.getChat('feishu:oc_group2').authorized, true);

  const epochBefore = Number(store.getMeta('identity_epoch', '0')) || 0;
  const currentAfter = service.configStore.findColleague(id);
  ledger.begin({
    scope: 'colleague',
    oldFingerprint: 'old-fp',
    newFingerprint: configFingerprint(currentAfter),
    operation: { type: 'save_colleague', allowChanges: [], identityChanged: true },
    now: clock,
  });
  const identityResult = await service.reconcileConfigChanges();
  assert.equal(identityResult.recovered, 1);
  assert.equal(store.getMeta('identity_epoch'), String(epochBefore + 1), '对账确认时补递增身份代次');
  assert.equal(ledger.getPending(), null);
});

test('saving a colleague with both secret rotation and group allow changes uses pending CAS', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-save-cas-cred-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_save_cas_cred' }, appSecret: 'secret-1',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  const baseRef = created.colleagues[0].feishu.appSecretRef;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  const saved = await service.saveColleague({ id, appSecret: 'secret-2', groups: { allow: ['feishu:oc_group1', 'feishu:oc_group3'] } });
  assert.equal(saved.colleagues[0].feishu.appSecretRef, `${baseRef}:v2`);
  assert.deepEqual([...saved.colleagues[0].groups.allow].sort(), ['feishu:oc_group1', 'feishu:oc_group3']);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM pending_config_change').get().n, 0);
  assert.equal(chatAuth.getChat('feishu:oc_group3').allowedConfig, true);
  assert.equal(chatAuth.getChat('feishu:oc_group3').authorized, true);

  const original = service.configStore.compareAndWriteColleague.bind(service.configStore);
  service.configStore.compareAndWriteColleague = async () => { throw new Error('disk full'); };
  await assert.rejects(() => service.saveColleague({ id, appSecret: 'secret-3', groups: { allow: ['feishu:oc_group3'] } }), /disk full/);
  service.configStore.compareAndWriteColleague = original;
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM pending_config_change').get().n, 1);
  assert.equal(secrets.has(`${baseRef}:v3`), false, '配置写入失败时回滚未激活的新凭据引用');
  const result = await service.reconcileConfigChanges();
  assert.equal(result.recovered, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM pending_config_change').get().n, 0);
  assert.equal(chatAuth.getChat('feishu:oc_group1').allowedConfig, true);
  assert.equal(chatAuth.getChat('feishu:oc_group3').allowedConfig, true);
});

test('deferred messages are replayed once after membership audit clears the freeze', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-deferred-replay-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const clock = 1_800_000_000_000;
  const accepted = [];
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    pipeline: {
      accept(colleague, message) { accepted.push(message.messageId); },
      stopColleague() {},
      async dispose() {},
    },
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_deferred' }, appSecret: 'secret-deferred',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  chatAuth.applyMemberEvent({ chatId: 'feishu:oc_group1', kind: 'bot_added', eventTime: null, now: clock });
  store.recordInboundMessage({
    eventId: 'evt_def1', messageId: 'feishu:om_def1', chatId: 'feishu:oc_group1', chatType: 'group',
    senderId: 'ou_alice', senderType: 'user', senderName: 'Alice', msgType: 'text',
    contentText: '@_user_1 请回答', rawContent: '{}', mentions: [], mentionedAccount: true, createdAt: clock,
  });
  // 模拟冻结期间到达的消息：观测器会把它记为 received + frozen_membership。
  store.updateMessageReplyState('feishu:om_def1', { replyState: 'received', phase: 'frozen_membership' });
  gateway.isInChatHandler = async () => true;
  await service.toggleColleague({ id, enabled: false });
  await service.toggleColleague({ id, enabled: true });
  await waitFor(() => accepted.includes('feishu:om_def1'));
  assert.equal(store.getMessage('feishu:om_def1').replyState, 'accepted', '解冻重放后按正常准入落 accepted，崩溃恢复仍可扫到');
  assert.equal(store.getMessage('feishu:om_def1').inboundPhase, 'accepted');
  assert.equal(accepted.filter((item) => item === 'feishu:om_def1').length, 1, '只重放一次');
});

test('cleanup entry stays pending when credential removal fails and reconcile retries after fix', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-cleanup-pending-'));
  const secrets = new Map();
  const failUnset = new Set();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) {
      if (failUnset.has(ref)) throw new Error('vault busy');
      secrets.delete(ref);
    },
  };
  const clock = 1_800_000_000_000;
  const makeService = () => new FeishuColleagueService({
    dataDir, credentials, logger: silentLogger, defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(), now: () => clock,
  });
  const first = makeService();
  await first.start();
  const created = await first.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_cleanup_pending' }, appSecret: 'secret-cleanup',
  });
  const id = created.colleagues[0].id;
  const ref = created.colleagues[0].feishu.appSecretRef;
  failUnset.add(ref);
  await first.removeColleague({ id });
  const registry = JSON.parse(await readFile(path.join(dataDir, 'cleanup-registry.json'), 'utf8'));
  const entry = registry.entries.find((item) => item.colleagueId === id);
  assert.equal(entry.status, 'cleaning', '凭据清理失败不标记完成');
  assert.ok(entry.pending_cleanup.some((item) => item.startsWith('credential:')));
  assert.equal(secrets.has(ref), true);
  await first.dispose();

  failUnset.delete(ref);
  const second = makeService();
  t.after(async () => {
    await second.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await second.start();
  const registryAfter = JSON.parse(await readFile(path.join(dataDir, 'cleanup-registry.json'), 'utf8'));
  assert.equal(registryAfter.entries.find((item) => item.changeId === entry.changeId).status, 'finished');
  assert.equal(secrets.has(ref), false);
});

test('reconcile freezes cleanup entry when database instance no longer matches', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-cleanup-instance-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const clock = 1_800_000_000_000;
  const makeService = () => new FeishuColleagueService({
    dataDir, credentials, logger: silentLogger, defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway: new FakeGateway(), now: () => clock,
  });
  const service = makeService();
  let restarted = null;
  t.after(async () => {
    await service.dispose();
    if (restarted) await restarted.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同', feishu: { brand: 'feishu', appId: 'cli_cleanup_instance' }, appSecret: 'secret-instance',
  });
  const id = created.colleagues[0].id;
  const ref = created.colleagues[0].feishu.appSecretRef;
  const store = service.getColleagueStore(id);
  store.setMeta('db_instance_id', 'db-1');
  const registry = new CleanupRegistry({ dataDir, now: () => clock });
  await registry.load();
  const entry = await registry.beginDelete({
    colleagueId: id, appId: 'cli_cleanup_instance', brand: 'feishu', credentialRef: ref,
    configFingerprintBefore: configFingerprint(service.configStore.findColleague(id)), dbInstanceId: 'db-other',
    deletingLifecycleEpoch: 1, retentionDays: 30,
  });
  await registry.writeCommitMarker({
    changeId: entry.changeId, colleagueId: id, dbInstanceId: 'db-other',
    configFingerprintBefore: entry.config_fingerprint_before, configFingerprintAfter: 'absent', deletedAt: clock,
  });
  await service.configStore.removeColleague(id);
  await service.dispose();
  // 清理登记由启动对账读取：重启服务，让新实例重新加载登记文件。
  restarted = makeService();
  await restarted.start();
  const after = JSON.parse(await readFile(path.join(dataDir, 'cleanup-registry.json'), 'utf8'))
    .entries.find((item) => item.changeId === entry.changeId);
  assert.equal(after.status, 'preparing');
  assert.equal(secrets.has(ref), true, '实例不匹配时不清理凭据');
});

test('permission notices report scope additions, runtime permission errors and audit failures', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-permission-notice-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const clock = 1_800_000_000_000;
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  gateway.isInChatHandler = async () => {
    throw new FeishuGatewayError(
      '查询机器人在群状态失败（code 99991672）：Access denied. One of the following scopes is required: [im:chat.members:read, im:chat]',
      { outcome: 'failed', code: 99991672 },
    );
  };
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_notice1' },
    appSecret: 'secret-notice',
    groups: { allow: ['feishu:oc_group1'] },
  });
  const id = created.colleagues[0].id;
  await waitFor(() => gateway.getStatus(id).state === 'connected');
  const store = service.getColleagueStore(id);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: id, now: () => clock });
  await waitFor(() => store.getMeta('permissions.audit_issue', null) != null);
  assert.equal(chatAuth.getChat('feishu:oc_group1').authorized, true, '核验失败保留授权');
  let state = await service.getState();
  let notice = state.colleagues.find((colleague) => colleague.id === id).permissionNotice;
  assert.equal(notice.kind, 'audit-error');
  assert.deepEqual(notice.scopes, ['im:chat.members:read', 'im:chat']);

  gateway.statuses.set(id, {
    ...gateway.getStatus(id),
    permissionError: { code: 99991672, scopes: ['im:message:send_as_bot'], message: '发送失败' },
  });
  state = await service.getState();
  notice = state.colleagues.find((colleague) => colleague.id === id).permissionNotice;
  assert.equal(notice.kind, 'permission-error');
  assert.deepEqual(notice.scopes, ['im:message:send_as_bot']);
  gateway.statuses.set(id, { ...gateway.getStatus(id), permissionError: null });

  store.setMeta('permissions.scopes', JSON.stringify(REGISTRATION_SCOPES.filter((scope) => scope !== 'im:chat.members:read')));
  state = await service.getState();
  notice = state.colleagues.find((colleague) => colleague.id === id).permissionNotice;
  assert.equal(notice.kind, 'scopes-updated');
  assert.deepEqual(notice.scopes, ['im:chat.members:read']);

  store.setMeta('permissions.scopes', null);
  state = await service.getState();
  notice = state.colleagues.find((colleague) => colleague.id === id).permissionNotice;
  assert.equal(notice.kind, 'audit-error', '老数据没有基线时先初始化，不误报缺权限');
  assert.equal(store.getMeta('permissions.scopes', null), JSON.stringify([...REGISTRATION_SCOPES]));
});

test('saveUnrestrictedAccess persists the mode and stops in-flight work only when it changes', async () => {
  const calls = [];
  const fake = {
    saved: false,
    before: { unrestrictedAccess: false, colleagues: [{ id: 'c1' }, { id: 'c2' }] },
    configStore: {
      snapshot() { return fake.before; },
      async setUnrestrictedAccess(value) { fake.saved = value; return value; },
    },
    approvalBroker: { async cancelColleague(id) { calls.push(['approval', id]); } },
    questionBroker: { async cancelColleague(id) { calls.push(['question', id]); } },
    pipeline: { async stopColleague(id) { calls.push(['pipeline', id]); } },
    agentRuntime: { async releaseColleague(id) { calls.push(['agent', id]); } },
    logger: silentLogger,
    getState() { return { unrestrictedAccess: fake.saved }; },
  };
  const result = await FeishuColleagueService.prototype.saveUnrestrictedAccess.call(fake, { unrestrictedAccess: true });
  assert.equal(result.unrestrictedAccess, true);
  assert.deepEqual(calls, [
    ['approval', 'c1'], ['question', 'c1'], ['pipeline', 'c1'], ['agent', 'c1'],
    ['approval', 'c2'], ['question', 'c2'], ['pipeline', 'c2'], ['agent', 'c2'],
  ]);

  calls.length = 0;
  fake.before = { unrestrictedAccess: true, colleagues: [{ id: 'c1' }] };
  const unchanged = await FeishuColleagueService.prototype.saveUnrestrictedAccess.call(fake, { unrestrictedAccess: true });
  assert.equal(unchanged.unrestrictedAccess, true);
  assert.deepEqual(calls, []);
  await assert.rejects(
    () => FeishuColleagueService.prototype.saveUnrestrictedAccess.call(fake, { unrestrictedAccess: 'yes' }),
    /unrestrictedAccess/,
  );
});

test('saveCodingDelegation persists the setting and refreshes tools only when it changes', async () => {
  const calls = [];
  const fake = {
    saved: true,
    before: { codingDelegation: false, colleagues: [{ id: 'c1' }] },
    configStore: {
      snapshot() { return fake.before; },
      async setCodingDelegation(value) { fake.saved = value; return value; },
    },
    agentRuntime: { refreshCodingDelegation() { calls.push('refresh'); } },
    logger: silentLogger,
    getState() { return { codingDelegation: { enabled: fake.saved } }; },
  };
  const result = await FeishuColleagueService.prototype.saveCodingDelegation.call(fake, { codingDelegation: true });
  assert.equal(result.codingDelegation.enabled, true);
  assert.deepEqual(calls, ['refresh']);

  calls.length = 0;
  fake.before = { codingDelegation: true, colleagues: [{ id: 'c1' }] };
  await FeishuColleagueService.prototype.saveCodingDelegation.call(fake, { codingDelegation: true });
  assert.deepEqual(calls, []);
  await assert.rejects(
    () => FeishuColleagueService.prototype.saveCodingDelegation.call(fake, { codingDelegation: 'yes' }),
    /codingDelegation/,
  );
});

test('saveColleague validates per-role models against the DSH catalog and state exposes them', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-models-'));
  const credentials = {
    async resolve() { return undefined; },
    async describe() { return { configured: false, source: null, writable: true }; },
    async set() {},
    async unset() {},
  };
  const llm = {
    async listProviders() {
      return [{ id: 'p1', displayName: 'P1' }, { id: 'p2', displayName: 'P2' }];
    },
    async resolveModelInfo(provider, model) {
      if (provider === 'p1' && model === 'm1') {
        return { id: 'm1', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' } };
      }
      if (provider === 'p2' && model === 'm2') return { id: 'm2' };
      throw new Error('unknown model');
    },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    gateway: new FakeGateway(),
    llm,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const base = {
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_models1' },
    appSecret: 'secret-value',
  };
  await assert.rejects(
    () => service.saveColleague({ ...base, models: { primary: { provider: 'p1', model: 'm1', reasoningEffort: 'off' } } }),
    /模型配置无效.*主模型不支持思考等级「off」/,
  );
  await assert.rejects(
    () => service.saveColleague({ ...base, models: { primary: { provider: 'p9', model: 'm9' } } }),
    /模型配置无效.*模型提供方不存在或未启用/,
  );
  const created = await service.saveColleague({
    ...base,
    models: {
      primary: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
      auxiliary: { provider: 'p2', model: 'm2' },
    },
  });
  const colleague = created.colleagues.find((entry) => entry.label === '小同');
  assert.deepEqual(colleague.models, {
    primary: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
    auxiliary: { provider: 'p2', model: 'm2' },
  });
  const id = colleague.id;
  const unchanged = await service.saveColleague({ id, label: '小同改' });
  assert.deepEqual(unchanged.colleagues.find((entry) => entry.id === id).models, colleague.models);
  const cleared = await service.saveColleague({ id, models: { primary: null } });
  assert.deepEqual(cleared.colleagues.find((entry) => entry.id === id).models, {
    auxiliary: { provider: 'p2', model: 'm2' },
  });
});

test('saveColleague rejects a stale model validation write instead of overwriting a concurrent edit', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-models-race-'));
  const credentials = {
    async resolve() { return undefined; },
    async describe() { return { configured: false, source: null, writable: true }; },
    async set() {},
    async unset() {},
  };
  const llm = {
    async listProviders() { return [{ id: 'p1' }]; },
    async resolveModelInfo(provider, model) {
      if (provider === 'p1' && model === 'm1') return { id: 'm1' };
      throw new Error('unknown model');
    },
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    gateway: new FakeGateway(),
    llm,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_race1' },
    appSecret: 'secret-value',
  });
  const id = created.colleagues.find((entry) => entry.label === '小同').id;

  let releaseValidation;
  const validationGate = new Promise((resolve) => { releaseValidation = resolve; });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const originalResolve = llm.resolveModelInfo;
  llm.resolveModelInfo = async (provider, model) => {
    if (model === 'm1') {
      markStarted();
      await validationGate;
    }
    return originalResolve(provider, model);
  };

  const pending = service.saveColleague({
    id,
    models: { primary: { provider: 'p1', model: 'm1' } },
  }).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  await started;
  const concurrent = await service.saveColleague({ id, label: '并发改名' });
  assert.equal(concurrent.colleagues.find((entry) => entry.id === id).label, '并发改名');
  releaseValidation();
  const stale = await pending;
  assert.equal(stale.ok, false);
  assert.match(stale.error.message, /配置已被其他变更修改/);
  const state = await service.getState();
  const colleague = state.colleagues.find((entry) => entry.id === id);
  assert.equal(colleague.label, '并发改名');
  assert.equal(colleague.models, undefined);
});

test('saveColleague clears chat model state and workspace when a group is removed from allow', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-models-group-'));
  const credentials = {
    async resolve() { return undefined; },
    async describe() { return { configured: false, source: null, writable: true }; },
    async set() {},
    async unset() {},
  };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    gateway: new FakeGateway(),
    llm: {
      async listProviders() { return []; },
      async resolveModelInfo() { throw new Error('unused'); },
    },
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const created = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_group1' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_g1', 'feishu:oc_g2'] },
  });
  const id = created.colleagues.find((entry) => entry.label === '小同').id;
  const store = service.getColleagueStore(id);
  store.setChatModelOverride(`${id}:feishu:oc_g1`, 'primary', { provider: 'p1', model: 'm1' });
  store.setChatModelOverride(`${id}:feishu:oc_g1:thread:thread-1`, 'auxiliary', { provider: 'p2', model: 'm2' });
  store.setChatModelOverride(`${id}:feishu:oc_g2`, 'primary', { provider: 'p3', model: 'm3' });
  store.setChatWorkspace(`${id}:feishu:oc_g1`, 'ws-1', 'chat');

  const saved = await service.saveColleague({ id, groups: { allow: ['feishu:oc_g2'] } });
  assert.deepEqual(saved.colleagues.find((entry) => entry.id === id).groups.allow, ['feishu:oc_g2']);
  assert.equal(store.getChatModelState(`${id}:feishu:oc_g1`, 'primary'), null);
  assert.equal(store.getChatModelState(`${id}:feishu:oc_g1:thread:thread-1`, 'auxiliary'), null);
  assert.ok(store.getChatModelState(`${id}:feishu:oc_g2`, 'primary'));
  assert.equal(store.getChatWorkspace(`${id}:feishu:oc_g1`), null);
});

test('service accepts legacy bare Feishu IDs and stores them in canonical form', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-service-legacy-id-'));
  const secrets = new Map();
  const credentials = {
    async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return secrets.has(ref) ? { configured: true, source: 'stored', writable: true } : { configured: false, writable: true }; },
    async set(ref, value) { secrets.set(ref, value); },
    async unset(ref) { secrets.delete(ref); },
  };
  const gateway = new FakeGateway();
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  let state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    diagnosticEcho: true,
    allowAgentSend: true,
    groups: { allow: ['oc_group1'] },
  });
  const colleague = state.colleagues[0];
  assert.deepEqual(colleague.groups.allow, ['feishu:oc_group1']);
  await waitFor(() => gateway.getStatus(colleague.id).state === 'connected');

  await service.handleMessageEvent(colleague.id, messagePayload({
    eventId: 'evt_legacy_1',
    messageId: 'om_legacy_1',
    chatId: 'oc_group1',
  }));
  await waitFor(() => gateway.replyCalls.length === 1);
  assert.equal(gateway.replyCalls[0].replyTo, 'feishu:om_legacy_1');
  state = await service.getState();
  assert.equal(state.colleagues[0].recentMessages[0].messageId, 'feishu:om_legacy_1');
  assert.equal(state.colleagues[0].recentMessages[0].chatId, 'feishu:oc_group1');

  state = await service.setGroupAllowed({ id: colleague.id, chatId: 'oc_group2', allowed: true });
  assert.deepEqual(state.colleagues[0].groups.allow, ['feishu:oc_group1', 'feishu:oc_group2']);
  const sent = await service.sendAsColleague({
    colleague: colleague.id,
    chatId: 'oc_group2',
    kind: 'text',
    text: '代发测试',
  });
  assert.equal(sent.chatId, 'feishu:oc_group2');
  assert.equal(gateway.sendCalls[0].chatId, 'feishu:oc_group2');
});
