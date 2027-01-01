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
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_a',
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

function gatewayItem({ messageId = 'feishu:om_1', chatId = 'feishu:oc_a', text = '新内容', createTime = BASE, updateTime = BASE, deleted = false } = {}) {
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
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_1', eventId: 'e1', contentText: '旧内容' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_2', eventId: 'e2', contentText: '将被撤回' }));
  const memory1 = store.createMemory({ chatId: 'feishu:oc_a', content: '基于旧内容的记忆', sourceMessageIds: ['feishu:om_1'] });
  const memory2 = store.createMemory({ chatId: 'feishu:oc_a', content: '基于撤回消息的记忆', sourceMessageIds: ['feishu:om_2'] });
  const summary = store.saveChatSummary({
    chatId: 'feishu:oc_a',
    summary: '包含旧内容的摘要',
    coveredUntilMessageId: 'feishu:om_1',
    coveredUntilCreatedAt: BASE,
    coveredCount: 1,
  });
  const invalidations = [];
  const gateway = {
    calls: [],
    async getMessage(colleagueId, messageId) {
      gateway.calls.push({ colleagueId, messageId });
      if (messageId === 'feishu:om_1') {
        return { found: true, deleted: false, item: gatewayItem({ messageId: 'feishu:om_1', text: '新内容', updateTime: BASE + 500 }) };
      }
      if (messageId === 'feishu:om_2') return { found: false, deleted: true, item: null };
      if (messageId === 'feishu:om_3') {
        return { found: true, deleted: false, item: gatewayItem({ messageId: 'feishu:om_3', text: '被清理前的正文', updateTime: BASE }) };
      }
      if (messageId === 'feishu:om_4') throw new Error('网络超时');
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

  const edited = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_1' });
  assert.equal(edited.status, 'edited');
  assert.equal(edited.changed, true);
  assert.equal(edited.chatId, 'feishu:oc_a');
  assert.equal(store.getMessage('feishu:om_1').contentText, '新内容');
  assert.equal(store.getMessage('feishu:om_1').updateTime, BASE + 500);
  assert.equal(store.getMemory(memory1.id).status, 'stale');
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.listChatSummaries('feishu:oc_a')[0].status, 'stale');
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].chatId, 'feishu:oc_a');
  assert.equal(invalidations[0].colleagueId, 'colleague-1');

  const cached = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_1' });
  assert.equal(cached.status, 'cached');
  assert.equal(gateway.calls.length, 1);

  const deleted = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_2' });
  assert.equal(deleted.status, 'deleted');
  assert.equal(store.getMessage('feishu:om_2').deleted, true);
  assert.equal(store.getMessage('feishu:om_2').contentText, null);
  assert.equal(store.getMemory(memory2.id).status, 'stale');
  assert.equal(invalidations.length, 2);
  assert.equal(summary.version, 1);

  store.recordInboundMessage(inbound({ messageId: 'feishu:om_3', eventId: 'e3', contentText: '被清理前的正文' }));
  const memory3 = store.createMemory({ chatId: 'feishu:oc_a', content: '基于已清理原文的记忆', sourceMessageIds: ['feishu:om_3'] });
  assert.equal(store.purgeExpiredMessages(BASE + 5_000), 2);
  assert.equal(store.getMessage('feishu:om_3').contentText, null);
  const restored = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_3' });
  assert.equal(restored.status, 'ok');
  assert.equal(restored.changed, false);
  assert.equal(store.getMessage('feishu:om_3').contentText, null);
  assert.equal(store.getMessage('feishu:om_3').purgedAt, BASE + 10_000);
  assert.equal(store.getMemory(memory3.id).status, 'active');
  assert.equal(invalidations.length, 2);

  store.recordInboundMessage(inbound({ messageId: 'feishu:om_4', eventId: 'e4', contentText: '无法回源的消息' }));
  const unavailable = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_4' });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.verified, false);
  assert.equal(store.getMessage('feishu:om_4').contentText, '无法回源的消息');
  assert.equal(invalidations.length, 2);
});

test('verifyMemorySources drops memories whose sources changed or cannot be verified', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_ok', eventId: 'e1', contentText: '保持不变的内容' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_bad', eventId: 'e2', contentText: '会被编辑的内容' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_fail', eventId: 'e3', contentText: '回源失败的内容' }));
  const okMemory = store.createMemory({ id: 'mem_ok', chatId: 'feishu:oc_a', content: '可靠记忆', sourceMessageIds: ['feishu:om_ok'] });
  const badMemory = store.createMemory({ id: 'mem_bad', chatId: 'feishu:oc_a', content: '过期记忆', sourceMessageIds: ['feishu:om_bad'] });
  const localMemory = store.createMemory({ id: 'mem_local', chatId: 'feishu:oc_a', content: '无来源记忆', sourceMessageIds: [] });
  store.createMemory({ id: 'mem_fail', chatId: 'feishu:oc_a', content: '无法校验来源的记忆', sourceMessageIds: ['feishu:om_fail'] });
  const gateway = {
    async getMessage(_colleagueId, messageId) {
      if (messageId === 'feishu:om_ok') return { found: true, deleted: false, item: gatewayItem({ messageId: 'feishu:om_ok', text: '保持不变的内容', updateTime: BASE }) };
      if (messageId === 'feishu:om_bad') return { found: true, deleted: false, item: gatewayItem({ messageId: 'feishu:om_bad', text: '已被编辑的内容', updateTime: BASE + 100 }) };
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
  assert.equal(store.getMessage('feishu:om_bad').contentText, '已被编辑的内容');
  assert.equal(invalidations.length, 1);
});

test('memory tools verify sources before returning history or memory results', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_1', eventId: 'e1', contentText: '部署窗口原先在周四' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_2', eventId: 'e2', contentText: '另一个无法回源的部署问题' }));
  store.createMemory({ id: 'mem_1', chatId: 'feishu:oc_a', content: '部署窗口在周四', sourceMessageIds: ['feishu:om_1'] });
  store.createMemory({ id: 'mem_2', chatId: 'feishu:oc_a', content: '无法回源的部署问题', sourceMessageIds: ['feishu:om_2'] });
  const gateway = {
    async getMessage(_colleagueId, messageId) {
      if (messageId === 'feishu:om_1') return { found: true, deleted: false, item: gatewayItem({ messageId: 'feishu:om_1', text: '部署窗口改到周五', updateTime: BASE + 200 }) };
      throw new Error('回源超时');
    },
  };
  const memory = new MemoryService({ llm: null, logger: { info() {}, warn() {} }, now: () => BASE + 10_000, gateway });
  const tools = new Map();
  const context = { store, chatId: 'feishu:oc_a', threadKey: '', colleague: { id: 'colleague-1' } };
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

test('verifyMessageSource degrades unexpandable/parse-error/unavailable/forbidden without touching content or delete state', async (t) => {
  const store = await withStore(t);
  for (const [index, id] of ['feishu:om_unexpandable', 'feishu:om_parse', 'feishu:om_forbidden', 'feishu:om_unavailable'].entries()) {
    store.recordInboundMessage(inbound({ messageId: id, eventId: `e${index}`, contentText: `${id} 正文` }));
  }
  const memories = ['feishu:om_unexpandable', 'feishu:om_parse', 'feishu:om_forbidden', 'feishu:om_unavailable'].map((id) => (
    store.createMemory({ chatId: 'feishu:oc_a', content: `基于 ${id} 的记忆`, sourceMessageIds: [id] })
  ));
  const calls = [];
  const gateway = {
    async getMessage(_colleagueId, messageId) {
      calls.push(messageId);
      if (messageId === 'feishu:om_unexpandable') {
        return {
          status: 'found',
          found: true,
          deleted: false,
          subtype: 'unexpandable',
          item: {
            ...gatewayItem({ messageId, updateTime: BASE + 100 }),
            msg_type: 'interactive',
            body: { content: JSON.stringify({ type: 'card', data: { card_id: 'card_1' } }) },
          },
        };
      }
      if (messageId === 'feishu:om_parse') {
        return {
          status: 'found',
          found: true,
          deleted: false,
          subtype: 'parse-error',
          item: { ...gatewayItem({ messageId, updateTime: BASE + 100 }), body: { content: '{broken' } },
        };
      }
      if (messageId === 'feishu:om_forbidden') {
        return { status: 'forbidden', found: false, deleted: false, item: null, subtype: null, reason: 'forbidden' };
      }
      return { status: 'unavailable', found: false, deleted: false, item: null, subtype: null, reason: 'no-item' };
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
  const unexpandable = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_unexpandable' });
  assert.equal(unexpandable.verified, false);
  assert.equal(unexpandable.status, 'unavailable');
  assert.equal(unexpandable.subtype, 'unexpandable');
  const parseError = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_parse' });
  assert.equal(parseError.status, 'unavailable');
  assert.equal(parseError.subtype, 'parse-error');
  const forbidden = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_forbidden' });
  assert.equal(forbidden.status, 'forbidden');
  const unavailable = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_unavailable' });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(calls.length, 4);
  for (const id of ['feishu:om_unexpandable', 'feishu:om_parse', 'feishu:om_forbidden', 'feishu:om_unavailable']) {
    const row = store.getMessage(id);
    assert.equal(row.contentText, `${id} 正文`);
    assert.equal(row.deleted, false);
    assert.equal(row.sourceReadable, true);
    assert.equal(row.sourceVersion, null);
    assert.equal(store.isMessageTombstoned(id), false);
    assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', `${id} 正文`, 5).map((entry) => entry.messageId), [id]);
  }
  assert.equal(store.getMemory(memories[0].id).status, 'active');
  assert.equal(invalidations.length, 0);

  const gatewayEdited = {
    async getMessage() {
      return {
        status: 'found',
        found: true,
        deleted: false,
        subtype: 'readable',
        item: gatewayItem({ messageId: 'feishu:om_unexpandable', text: '恢复后的正文', updateTime: BASE + 200 }),
        seq: 2,
      };
    },
  };
  const editedMemory = new MemoryService({
    llm: null,
    logger: { info() {}, warn() {} },
    now: () => BASE + 10_000,
    gateway: gatewayEdited,
    onConversationInvalidated: (info) => invalidations.push(info),
  });
  const edited = await editedMemory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_unexpandable' });
  assert.equal(edited.status, 'edited');
  assert.equal(edited.changed, true);
  assert.equal(store.getMessage('feishu:om_unexpandable').contentText, '恢复后的正文');
  assert.equal(store.getMemory(memories[0].id).status, 'stale');
  assert.equal(invalidations.length, 1);
});

test('verifyMessageSource marks only confirmed deletes via recall, never revives purged/tombstoned rows, and skips refetching known deletes', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_del', eventId: 'e1', contentText: '撤回秘密' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_tomb', eventId: 'e2', contentText: '已撤回正文' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_purged', eventId: 'e3', contentText: '已清理正文' }));
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_local_deleted', eventId: 'e4', contentText: '本地已删除正文' }));
  const memDel = store.createMemory({ chatId: 'feishu:oc_a', content: '基于将撤回消息', sourceMessageIds: ['feishu:om_del'] });
  const memTomb = store.createMemory({ chatId: 'feishu:oc_a', content: '基于已撤回消息', sourceMessageIds: ['feishu:om_tomb'] });
  const memPurged = store.createMemory({ chatId: 'feishu:oc_a', content: '基于已清理消息', sourceMessageIds: ['feishu:om_purged'] });
  store.recordMessageRecall({ eventId: 'evt_recall_tomb', messageId: 'feishu:om_tomb', source: 'ws' });
  store.markMessageDeleted('feishu:om_local_deleted');
  store.purgeExpiredMessages(BASE + 5_000);
  assert.equal(store.getMessage('feishu:om_purged').contentText, null);
  assert.equal(store.getMessage('feishu:om_purged').purgedAt !== null, true);
  const calls = [];
  const gateway = {
    async getMessage(_colleagueId, messageId) {
      calls.push(messageId);
      if (messageId === 'feishu:om_del') {
        return { status: 'deleted', found: false, deleted: true, item: null, subtype: null, reason: 'item-deleted' };
      }
      return {
        status: 'found',
        found: true,
        deleted: false,
        subtype: 'readable',
        item: gatewayItem({ messageId, text: '回源临时正文', updateTime: BASE + 500 }),
        seq: 1,
      };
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
  const deleted = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_del' });
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.changed, true);
  assert.equal(store.getMessage('feishu:om_del').deleted, true);
  assert.equal(store.getMessage('feishu:om_del').contentText, null);
  assert.equal(store.isMessageTombstoned('feishu:om_del'), true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM seen_events WHERE event_id = 'source-recall:feishu:om_del' AND kind = 'recall'").get().n, 1);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', '撤回秘密', 5), []);
  assert.equal(store.getMemory(memDel.id).status, 'stale');
  assert.equal(invalidations.length, 1);
  assert.deepEqual(calls, ['feishu:om_del']);

  // 已知撤回/本地删除的消息不再回源。
  const tomb = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_tomb' });
  assert.equal(tomb.status, 'deleted');
  assert.equal(tomb.changed, false);
  const localDeleted = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_local_deleted' });
  assert.equal(localDeleted.status, 'deleted');
  assert.equal(localDeleted.changed, false);
  assert.deepEqual(calls, ['feishu:om_del']);
  assert.equal(store.getMemory(memTomb.id).status, 'stale');

  // 已清理消息回源只作临时内容校验，不恢复 DB 正文/FTS。
  const purged = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_purged' });
  assert.equal(purged.status, 'ok');
  assert.equal(purged.changed, false);
  assert.equal(purged.temporaryContent, '回源临时正文');
  assert.equal(store.getMessage('feishu:om_purged').contentText, null);
  assert.equal(store.getMessage('feishu:om_purged').purgedAt !== null, true);
  assert.equal(store.getMessage('feishu:om_purged').deleted, false);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', '已清理正文', 5), []);
  assert.deepEqual(store.searchMessagesInChat('feishu:oc_a', '回源临时正文', 5), []);
  assert.equal(store.getMemory(memPurged.id).status, 'active');
  assert.equal(invalidations.length, 1);
  assert.deepEqual(calls, ['feishu:om_del', 'feishu:om_purged']);

  // 已撤回消息再次校验仍不回源。
  const again = await memory.verifyMessageSource({ store, colleagueId: 'colleague-1', messageId: 'feishu:om_del' });
  assert.equal(again.status, 'deleted');
  assert.deepEqual(calls, ['feishu:om_del', 'feishu:om_purged']);
});
