import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeishuColleagueService } from '../src/host/index.js';
import { FeishuChannelAdapter, FEISHU_CAPABILITIES } from '../src/host/channels/feishu-adapter.js';
import { ChannelRegistry } from '../src/host/channels/registry.js';
import { platformChatId, platformMessageId } from '../src/host/channels/conversation.js';
import { workspaceChatKey } from '../src/host/workspace-resolver.js';
import { normalizeColleague, mergeColleaguePatch } from '../src/shared/config.js';
import { FEISHU_PRESENTATION } from '../src/host/channels/presentation.js';

function createFeishuGateway() {
  const calls = [];
  const gateway = {
    calls,
    getStatus(colleagueId) { calls.push(['getStatus', colleagueId]); return { appId: 'cli_abc123', connected: true }; },
    sendText(colleagueId, chatId, text) { calls.push(['sendText', colleagueId, chatId, text]); return { messageId: 'om_1' }; },
    connect(colleague) { calls.push(['connect', colleague.id]); return { appId: 'cli_abc123' }; },
    async getStatuses() { return { feishu: { connected: true } }; },
    async stopAll() { calls.push(['stopAll']); },
    outbound: {
      sendText(colleagueId, chatId, text) { calls.push(['outbound.sendText', colleagueId, chatId, text]); return { messageId: 'om_2' }; },
    },
  };
  return gateway;
}

function createFakeAdapter(platform = 'feishu') {
  const calls = [];
  return {
    platform,
    capabilities: { text: true, cards: platform === 'feishu' },
    calls,
    getStatus(colleagueId) { calls.push(['getStatus', colleagueId]); return { platform, colleagueId }; },
    sendText(colleagueId, chatId, text) { calls.push(['sendText', colleagueId, chatId, text]); return { platform, chatId, text }; },
    connect(colleague) { calls.push(['connect', colleague.id]); return { platform }; },
    async getStatuses() { return { [platform]: { connected: true } }; },
    async stopAll() { calls.push(['stopAll']); },
    outbound: {
      sendText(colleagueId, chatId, text) { calls.push(['outbound.sendText', colleagueId, chatId, text]); return { platform }; },
    },
  };
}

test('FeishuChannelAdapter exposes Feishu capabilities and only delegates methods the gateway provides', () => {
  const gateway = createFeishuGateway();
  const adapter = new FeishuChannelAdapter({ gateway });
  assert.equal(adapter.platform, 'feishu');
  assert.equal(adapter.capabilities, FEISHU_CAPABILITIES);
  assert.equal(adapter.capabilities.cards, true);
  assert.equal(adapter.presentation, FEISHU_PRESENTATION);
  assert.equal(typeof adapter.getStatus, 'function');
  assert.equal(typeof adapter.sendText, 'function');
  assert.equal(typeof adapter.replyCard, 'undefined');
  assert.deepEqual(adapter.getStatus('c1'), { appId: 'cli_abc123', connected: true });
  assert.deepEqual(adapter.sendText('c1', 'chat-1', 'hello'), { messageId: 'feishu:om_1' });
  assert.deepEqual(adapter.outbound.sendText('c1', 'chat-1', 'out'), { messageId: 'feishu:om_2' });
  assert.deepEqual(gateway.calls, [
    ['getStatus', 'c1'],
    ['sendText', 'c1', 'chat-1', 'hello'],
    ['outbound.sendText', 'c1', 'chat-1', 'out'],
  ]);
});

test('ChannelRegistry routes calls by colleague platform and exposes only supported capabilities', async () => {
  const feishu = createFakeAdapter('feishu');
  const registry = new ChannelRegistry({
    adapters: { feishu },
    resolvePlatform: (colleagueId) => (colleagueId === 'missing-platform' ? 'qq' : 'feishu'),
  });
  assert.equal(registry.platformFor('c1'), 'feishu');
  assert.equal(registry.capabilitiesFor('c1').cards, true);
  assert.equal(registry.supports('c1', 'cards'), true);
  assert.equal(registry.supports('c1', 'unknown'), false);
  assert.deepEqual(registry.getStatus('c1'), { platform: 'feishu', colleagueId: 'c1' });
  assert.deepEqual(registry.connect({ id: 'c1' }), { platform: 'feishu' });
  assert.deepEqual(await registry.getStatuses(), { feishu: { connected: true } });
  assert.deepEqual(await registry.stopAll(), [undefined]);
  assert.deepEqual(registry.outbound.sendText('c1', 'chat-1', 'hi'), { platform: 'feishu' });
  assert.equal(registry.presentationFor('c1'), FEISHU_PRESENTATION);
  assert.equal(typeof registry.replyCard, 'undefined');
  assert.throws(() => registry.getStatus('missing-platform'), /不支持的聊天平台：qq/);
  assert.deepEqual(feishu.calls, [
    ['getStatus', 'c1'],
    ['connect', 'c1'],
    ['stopAll'],
    ['outbound.sendText', 'c1', 'chat-1', 'hi'],
  ]);
});

test('FeishuColleagueService uses the channel registry as its gateway facade', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-channel-service-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gateway = createFeishuGateway();
  const credentials = {
    async resolve() { return undefined; },
    async describe() { return { configured: false, source: null, writable: true }; },
    async set() {},
    async unset() {},
  };
  const service = new FeishuColleagueService({
    dataDir: dir,
    credentials,
    gateway,
    logger: { info() {}, warn() {}, error() {} },
  });
  assert.ok(service.gateway instanceof ChannelRegistry);
  assert.equal(service.gateway.platformFor('colleague-1'), 'feishu');
  assert.equal(service.gateway.supports('colleague-1', 'cards'), true);
  assert.deepEqual(service.gateway.getStatus('colleague-1'), { appId: 'cli_abc123', connected: true });
});

test('colleague config records the channel platform and accepts Feishu or QQ', () => {
  const base = {
    id: 'xiaotong',
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_abc123' },
    workspace: 'C:/dsh-colleagues/xiaotong',
  };
  assert.equal(normalizeColleague(base).channel, 'feishu');
  assert.equal(normalizeColleague({ ...base, channel: 'feishu' }).channel, 'feishu');
  assert.throws(() => normalizeColleague({ ...base, channel: 'qq' }), /qq: 应为对象/);
  assert.throws(() => normalizeColleague({ ...base, channel: 'wechat' }), /channel/);
  const merged = mergeColleaguePatch(normalizeColleague(base), { persona: '新的人设' });
  assert.equal(normalizeColleague(merged).channel, 'feishu');
  const withGroups = normalizeColleague({
    ...base,
    groups: { allow: ['oc_group1', 'feishu:oc_group2'] },
  });
  assert.deepEqual(withGroups.groups.allow, ['feishu:oc_group1', 'feishu:oc_group2']);
});

test('QQ colleague config stores QQ app credentials and QQ namespaced allowlists', () => {
  const base = {
    id: 'qq-colleague',
    label: 'QQ 小同',
    channel: 'qq',
    qq: { appId: '190000001', appSecretRef: 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET:v2' },
    workspace: 'C:/dsh-colleagues/qq-colleague',
    groups: { allow: ['GROUP_OPENID_1', 'qq:group_openid_2'] },
    approvals: { whitelist: ['USER_OPENID_1', 'qq:user_openid_2'] },
  };
  const normalized = normalizeColleague(base);
  assert.equal(normalized.channel, 'qq');
  assert.equal(normalized.qq.appId, '190000001');
  assert.equal(normalized.qq.appSecretRef, 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET:v2');
  assert.equal(normalized.feishu, undefined);
  assert.deepEqual(normalized.groups.allow, ['qq:GROUP_OPENID_1', 'qq:group_openid_2']);
  assert.deepEqual(normalized.approvals.whitelist, ['USER_OPENID_1', 'user_openid_2']);

  const fresh = normalizeColleague({ ...base, qq: { appId: '190000001' } });
  assert.equal(fresh.qq.appSecretRef, 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET');
  const foreignRef = normalizeColleague({ ...base, qq: { appId: '190000001', appSecretRef: 'OTHER_SECRET' } });
  assert.equal(foreignRef.qq.appSecretRef, 'DSH_COLLEAGUE_QQ_COLLEAGUE_QQ_APP_SECRET');
  assert.throws(() => normalizeColleague({ ...base, qq: { appId: 'bad app id' } }), /qq\.appId/);
  assert.throws(() => normalizeColleague({ ...base, groups: { allow: ['feishu:oc_group1'] } }), /groups\.allow/);
  assert.throws(() => normalizeColleague({ ...base, approvals: { whitelist: ['ou_not_qq'] } }), /approvals\.whitelist/);

  const merged = mergeColleaguePatch(normalized, { qq: { appId: '190000002' } });
  assert.equal(normalizeColleague(merged).qq.appId, '190000002');
  assert.equal(normalizeColleague(merged).qq.appSecretRef, normalized.qq.appSecretRef);
});

test('conversation keys keep Feishu compatibility while namespacing other platforms', () => {
  assert.equal(platformChatId('feishu', 'oc_group1'), 'feishu:oc_group1');
  assert.equal(platformChatId('qq', 'oc_group1'), 'qq:oc_group1');
  assert.equal(platformChatId('', 'chat-1'), 'feishu:chat-1');
  assert.equal(workspaceChatKey('colleague-1', 'oc_group1', 'topic-1', 'feishu'), 'colleague-1:feishu:oc_group1:thread:feishu:topic-1');
  assert.equal(workspaceChatKey('colleague-1', 'oc_group1', '', 'feishu'), 'colleague-1:feishu:oc_group1');
  assert.equal(workspaceChatKey('colleague-1', 'oc_group1', 'topic-1', 'qq'), 'colleague-1:qq:oc_group1:thread:qq:topic-1');
  assert.equal(platformMessageId('feishu', 'om_1'), 'feishu:om_1');
  assert.equal(platformMessageId('qq', 'om_1'), 'qq:om_1');
});

test('FeishuChannelAdapter converts canonical IDs to native at the gateway boundary and back', async () => {
  const calls = [];
  const nativeItem = {
    message_id: 'om_n1',
    chat_id: 'oc_n1',
    thread_id: 'om_t1',
    root_id: 'om_r1',
    parent_id: 'om_p1',
  };
  const gateway = {
    async replyText(colleagueId, replyTo) {
      calls.push(['replyText', replyTo]);
      return { providerMessageId: 'om_reply' };
    },
    async sendText(colleagueId, chatId) {
      calls.push(['sendText', chatId]);
      return { providerMessageId: 'om_sent' };
    },
    async getMessage(colleagueId, messageId) {
      calls.push(['getMessage', messageId]);
      return { status: 'found', messageId: 'om_n1', item: nativeItem };
    },
    async listChatMessages(colleagueId, chatId) {
      calls.push(['listChatMessages', chatId]);
      return [nativeItem];
    },
    async listChatMessagesWindow(colleagueId, chatId) {
      calls.push(['listChatMessagesWindow', chatId]);
      return { items: [nativeItem], hasMore: false, pageToken: '' };
    },
    getMessageSeq(colleagueId, messageId) {
      calls.push(['getMessageSeq', messageId]);
      return { seq: 3, appliedSeq: 1 };
    },
    async createCleanupClient() {
      return {
        async updateCard(messageId) {
          calls.push(['cleanup.updateCard', messageId]);
          return { messageId };
        },
        async removeReaction(messageId, reactionId) {
          calls.push(['cleanup.removeReaction', messageId, reactionId]);
          return { removed: true };
        },
        async closeStreaming(cardId, sequence) {
          calls.push(['cleanup.closeStreaming', cardId, sequence]);
          return { cardId };
        },
      };
    },
    outbound: {
      async sendText(colleagueId, chatId) {
        calls.push(['outbound.sendText', chatId]);
        return { status: 'sent', value: { providerMessageId: 'om_outbound' } };
      },
    },
  };
  const adapter = new FeishuChannelAdapter({ gateway });
  assert.deepEqual(await adapter.replyText('c1', 'feishu:om_trigger', 'hi'), { providerMessageId: 'feishu:om_reply' });
  assert.deepEqual(await adapter.sendText('c1', 'feishu:oc_n1', 'hi'), { providerMessageId: 'feishu:om_sent' });
  assert.deepEqual(await adapter.sendText('c1', 'oc_n1', 'hi'), { providerMessageId: 'feishu:om_sent' });
  const fetched = await adapter.getMessage('c1', 'feishu:om_n1');
  assert.equal(fetched.messageId, 'feishu:om_n1');
  assert.deepEqual(fetched.item, {
    message_id: 'feishu:om_n1',
    chat_id: 'feishu:oc_n1',
    thread_id: 'feishu:om_t1',
    root_id: 'feishu:om_r1',
    parent_id: 'feishu:om_p1',
  });
  assert.deepEqual((await adapter.listChatMessages('c1', 'feishu:oc_n1')).map((item) => item.message_id), ['feishu:om_n1']);
  assert.deepEqual((await adapter.listChatMessagesWindow('c1', 'feishu:oc_n1')).items.map((item) => item.chat_id), ['feishu:oc_n1']);
  assert.deepEqual(adapter.getMessageSeq('c1', 'feishu:om_n1'), { seq: 3, appliedSeq: 1 });
  const cleanup = await adapter.createCleanupClient({ id: 'c1' }, 'secret');
  assert.deepEqual(await cleanup.updateCard('feishu:om_n1', {}), { messageId: 'feishu:om_n1' });
  await cleanup.removeReaction('feishu:om_n1', 'reaction_1');
  await cleanup.closeStreaming('card_entity_1', 2);
  const outbound = await adapter.outbound.sendText('c1', 'feishu:oc_n1', 'hi');
  assert.deepEqual(outbound.value, { providerMessageId: 'feishu:om_outbound' });
  assert.deepEqual(calls, [
    ['replyText', 'om_trigger'],
    ['sendText', 'oc_n1'],
    ['sendText', 'oc_n1'],
    ['getMessage', 'om_n1'],
    ['listChatMessages', 'oc_n1'],
    ['listChatMessagesWindow', 'oc_n1'],
    ['getMessageSeq', 'om_n1'],
    ['cleanup.updateCard', 'om_n1'],
    ['cleanup.removeReaction', 'om_n1', 'reaction_1'],
    ['cleanup.closeStreaming', 'card_entity_1', 2],
    ['outbound.sendText', 'oc_n1'],
  ]);
});
