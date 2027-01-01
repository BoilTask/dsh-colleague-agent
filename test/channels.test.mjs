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
  assert.equal(typeof adapter.getStatus, 'function');
  assert.equal(typeof adapter.sendText, 'function');
  assert.equal(typeof adapter.replyCard, 'undefined');
  assert.deepEqual(adapter.getStatus('c1'), { appId: 'cli_abc123', connected: true });
  assert.deepEqual(adapter.sendText('c1', 'chat-1', 'hello'), { messageId: 'om_1' });
  assert.deepEqual(adapter.outbound.sendText('c1', 'chat-1', 'out'), { messageId: 'om_2' });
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

test('colleague config records the channel platform with Feishu as the only supported value', () => {
  const base = {
    id: 'xiaotong',
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_abc123' },
    workspace: 'C:/dsh-colleagues/xiaotong',
  };
  assert.equal(normalizeColleague(base).channel, 'feishu');
  assert.equal(normalizeColleague({ ...base, channel: 'feishu' }).channel, 'feishu');
  assert.throws(() => normalizeColleague({ ...base, channel: 'qq' }), /channel/);
  const merged = mergeColleaguePatch(normalizeColleague(base), { persona: '新的人设' });
  assert.equal(normalizeColleague(merged).channel, 'feishu');
});

test('conversation keys keep Feishu compatibility while namespacing other platforms', () => {
  assert.equal(platformChatId('feishu', 'oc_group1'), 'oc_group1');
  assert.equal(platformChatId('qq', 'oc_group1'), 'qq:oc_group1');
  assert.equal(platformChatId('', 'chat-1'), 'chat-1');
  assert.equal(workspaceChatKey('colleague-1', 'oc_group1', 'topic-1', 'feishu'), 'colleague-1:oc_group1:thread:topic-1');
  assert.equal(workspaceChatKey('colleague-1', 'oc_group1', '', 'feishu'), 'colleague-1:oc_group1');
  assert.equal(workspaceChatKey('colleague-1', 'oc_group1', 'topic-1', 'qq'), 'colleague-1:qq:oc_group1:thread:topic-1');
  assert.equal(platformMessageId('feishu', 'om_1'), 'om_1');
  assert.equal(platformMessageId('qq', 'om_1'), 'qq:om_1');
});
