import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryService } from '../src/host/memory.js';
import { registerMemoryTools } from '../src/host/memory-tools.js';
import { openColleagueStore } from '../src/host/sqlite.js';

const BASE = 1_700_000_000_000;

function inbound(overrides = {}) {
  return {
    eventId: 'evt_1',
    messageId: 'om_1',
    chatId: 'oc_a',
    chatType: 'group',
    senderId: 'ou_alice',
    senderType: 'user',
    senderName: 'Alice',
    msgType: 'text',
    contentText: '旧内容',
    rawContent: JSON.stringify({ text: '旧内容' }),
    mentions: [],
    createdAt: BASE,
    updateTime: BASE,
    ...overrides,
  };
}

function gatewayItem({ messageId = 'om_1', chatId = 'oc_a', text = '新内容', createTime = BASE, updateTime = BASE, deleted = false } = {}) {
  return {
    message_id: messageId,
    chat_id: chatId,
    msg_type: 'text',
    create_time: String(createTime),
    update_time: String(updateTime),
    deleted,
    body: { content: JSON.stringify({ text }) },
    sender: { id: { open_id: 'ou_alice' }, sender_type: 'user' },
  };
}

async function withStore(t, now = () => BASE + 10_000) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-memory-retention-test-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite'), now });
  t.after(async () => {
    try {
      store.close();
    } catch {
      // Already closed by the test.
    }
    await rm(dir, { recursive: true, force: true });
  });
  return store;
}

test('verifyMessageSource detects edits and deletions, protects purged bodies and respects the TTL', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'om_1', eventId: 'e1', contentText: '旧内容' }));
  store.recordInboundMessage(inbound({ messageId: 'om_2', eventId: 'e2', contentText: '将被撤回' }));
  const memory1 = store.createMemory({ chatId: 'oc_a', content: '基于旧内容的记忆', sourceMessageIds: ['om_1'] });
  const memory2 = store.createMemory({ chatId: 'oc_a', content: '基于撤回消息的记忆', sourceMessageIds: ['om_2'] });
  const summary = store.saveChatSummary({
    chatId: 'oc_a',
    summary: '包含旧内容的摘要',
    coveredUntilMessageId: 'om_1',
    coveredUntilCreatedAt: BASE,
    coveredCount: 1,
  });
  const invalidations = [];
  const gateway = {
    calls: [],
    async getMessage(colleagueId, messageId) {
      gateway.calls.push({ colleagueId, messageId });
      if (messageId === 'om_1') {
        return { found: true, deleted: false, item: gatewayItem({ messageId: 'om_1', text: '新内容', updateTime: BASE + 500 }) };
      }
      if (messageId === 'om_2') return { found: false, deleted: true, item: null };
      if (messageId === 'om_3') {
        return { found: true, deleted: false, item: gatewayItem({ messageId: 'om_3', text: '被清理前的正文', updateTime: BASE }) };
      }
      if (messageId === 'om_4') throw new Error('网络超时');
      return { found: false, deleted: true, item: null };
    },
  };
  const memory = new MemoryService({
    llm: null,
    logger: { info() {}, warn() {} },
    now: () => BASE + 600_000,
    gateway,
    onConversationInvalidated: (info) => {
      invalidations.push(info);
    },
  });

  const edited = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'om_1' });
  assert.equal(edited.status, 'edited');
  assert.equal(edited.changed, true);
  assert.equal(edited.chatId, 'oc_a');
  assert.equal(store.getMessage('om_1').contentText, '新内容');
  assert.equal(store.getMessage('om_1').updateTime, BASE + 500);
  assert.equal(store.getMemory(memory1.id).status, 'stale');
  assert.equal(store.getChatSummary('oc_a'), null);
  assert.equal(store.listChatSummaries('oc_a')[0].status, 'stale');
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].chatId, 'oc_a');
  assert.equal(invalidations[0].colleagueId, 'colleague-1');

  const cached = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'om_1' });
  assert.equal(cached.status, 'cached');
  assert.equal(gateway.calls.length, 1);

  const deleted = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'om_2' });
  assert.equal(deleted.status, 'deleted');
  assert.equal(store.getMessage('om_2').deleted, true);
  assert.equal(store.getMessage('om_2').contentText, null);
  assert.equal(store.getMemory(memory2.id).status, 'stale');
  assert.equal(invalidations.length, 2);
  assert.equal(summary.version, 1);

  store.recordInboundMessage(inbound({ messageId: 'om_3', eventId: 'e3', contentText: '被清理前的正文' }));
  const memory3 = store.createMemory({ chatId: 'oc_a', content: '基于已清理原文的记忆', sourceMessageIds: ['om_3'] });
  assert.equal(store.purgeExpiredMessages(BASE + 5_000), 2);
  assert.equal(store.getMessage('om_3').contentText, null);
  const restored = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'om_3' });
  assert.equal(restored.status, 'ok');
  assert.equal(restored.changed, false);
  assert.equal(store.getMessage('om_3').contentText, null);
  assert.equal(store.getMessage('om_3').purgedAt, BASE + 10_000);
  assert.equal(store.getMemory(memory3.id).status, 'active');
  assert.equal(invalidations.length, 2);

  store.recordInboundMessage(inbound({ messageId: 'om_4', eventId: 'e4', contentText: '无法回源的消息' }));
  const unavailable = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'om_4' });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.verified, false);
  assert.equal(store.getMessage('om_4').contentText, '无法回源的消息');
  assert.equal(invalidations.length, 2);
});

test('verifyMemorySources drops memories whose sources changed or cannot be verified', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'om_ok', eventId: 'e1', contentText: '保持不变的内容' }));
  store.recordInboundMessage(inbound({ messageId: 'om_bad', eventId: 'e2', contentText: '会被编辑的内容' }));
  store.recordInboundMessage(inbound({ messageId: 'om_fail', eventId: 'e3', contentText: '回源失败的内容' }));
  const okMemory = store.createMemory({ id: 'mem_ok', chatId: 'oc_a', content: '可靠记忆', sourceMessageIds: ['om_ok'] });
  const badMemory = store.createMemory({ id: 'mem_bad', chatId: 'oc_a', content: '过期记忆', sourceMessageIds: ['om_bad'] });
  const localMemory = store.createMemory({ id: 'mem_local', chatId: 'oc_a', content: '无来源记忆', sourceMessageIds: [] });
  store.createMemory({ id: 'mem_fail', chatId: 'oc_a', content: '无法校验来源的记忆', sourceMessageIds: ['om_fail'] });
  const gateway = {
    async getMessage(_colleagueId, messageId) {
      if (messageId === 'om_ok') return { found: true, deleted: false, item: gatewayItem({ messageId: 'om_ok', text: '保持不变的内容', updateTime: BASE }) };
      if (messageId === 'om_bad') return { found: true, deleted: false, item: gatewayItem({ messageId: 'om_bad', text: '已被编辑的内容', updateTime: BASE + 100 }) };
      throw new Error('回源超时');
    },
  };
  const invalidations = [];
  const memory = new MemoryService({
    llm: null,
    logger: { info() {}, warn() {} },
    now: () => BASE + 10_000,
    gateway,
    onConversationInvalidated: (info) => invalidations.push(info),
  });
  const verified = await memory.verifyMemorySources({
    store,
    colleagueId: 'colleague-1',
    memories: [okMemory, badMemory, localMemory, store.getMemory('mem_fail')],
  });
  assert.deepEqual(verified.memories.map((entry) => entry.id), ['mem_ok', 'mem_local']);
  assert.equal(store.getMemory('mem_bad').status, 'stale');
  assert.equal(store.getMemory('mem_ok').status, 'active');
  assert.equal(store.getMemory('mem_fail').status, 'active');
  assert.equal(store.getMessage('om_bad').contentText, '已被编辑的内容');
  assert.equal(invalidations.length, 1);
});

test('memory tools verify sources before returning history or memory results', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'om_1', eventId: 'e1', contentText: '部署窗口原先在周四' }));
  store.recordInboundMessage(inbound({ messageId: 'om_2', eventId: 'e2', contentText: '另一个无法回源的部署问题' }));
  store.createMemory({ id: 'mem_1', chatId: 'oc_a', content: '部署窗口在周四', sourceMessageIds: ['om_1'] });
  store.createMemory({ id: 'mem_2', chatId: 'oc_a', content: '无法回源的部署问题', sourceMessageIds: ['om_2'] });
  const gateway = {
    async getMessage(_colleagueId, messageId) {
      if (messageId === 'om_1') return { found: true, deleted: false, item: gatewayItem({ messageId: 'om_1', text: '部署窗口改到周五', updateTime: BASE + 200 }) };
      throw new Error('回源超时');
    },
  };
  const memory = new MemoryService({ llm: null, logger: { info() {}, warn() {} }, now: () => BASE + 10_000, gateway });
  const tools = new Map();
  const context = { store, chatId: 'oc_a', threadKey: '', colleague: { id: 'colleague-1' } };
  registerMemoryTools(
    { ctx: { tools: { register(tool) { tools.set(tool.name, tool); } } } },
    { getContext: () => context, memory, logger: { info() {}, warn() {} } },
  );
  const history = await tools.get('colleague_history_search').execute({ query: '部署' });
  assert.match(history.message, /部署窗口改到周五/);
  assert.equal(history.message.includes('部署窗口原先在周四'), false);
  assert.equal(store.getMemory('mem_1').status, 'stale');
  const recalled = await tools.get('colleague_memory_search').execute({ query: '部署' });
  assert.equal(recalled.message.includes('mem_1'), false);
  assert.equal(recalled.message.includes('mem_2'), false);
  assert.match(recalled.message, /没有找到/);
});
