import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryService, buildMemoryTerms } from '../src/host/memory.js';
import { openColleagueStore } from '../src/host/sqlite.js';

function inbound(overrides = {}) {
  return {
    eventId: 'evt_1',
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_g1',
    chatType: 'group',
    senderId: 'ou_alice',
    senderType: 'user',
    senderName: 'Alice',
    msgType: 'text',
    contentText: '部署窗口定在周四下午，发布负责人是小王。',
    rawContent: JSON.stringify({ text: '部署窗口定在周四下午，发布负责人是小王。' }),
    mentions: [],
    createdAt: 1_000,
    ...overrides,
  };
}

async function withStore(t, now = () => 10_000) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-memory-test-'));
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

function createLlm(handler) {
  const llm = {
    calls: [],
    async complete(request) {
      llm.calls.push(request);
      return typeof handler === 'function' ? handler(request, llm.calls.length) : handler;
    },
  };
  return llm;
}

test('buildMemoryTerms keeps useful words and drops filler', () => {
  const terms = buildMemoryTerms('小同，部署窗口现在定在周四下午了吗？');
  for (const expected of ['部署', '窗口', '周四', '下午']) {
    assert.equal(terms.includes(expected), true, `应包含关键词 ${expected}：${terms.join(',')}`);
  }
  assert.equal(terms.includes('现在'), false);
  assert.equal(terms.includes('什么'), false);
  assert.deepEqual(buildMemoryTerms('   '), []);
});

test('summarizeConversation incrementally covers new messages and keeps the old summary on failure', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_1', eventId: 'e1', createdAt: 1_000 }));
  const llm = createLlm((_request, call) => (call === 1
    ? '项目发布窗口定在周四下午，负责人是小王。'
    : '项目发布窗口改到周五上午，负责人仍为小王。'));
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => 10_000 });
  const first = await memory.summarizeConversation({ store, chatId: 'feishu:oc_g1', colleague: { label: '小同' } });
  assert.equal(first.updated, true);
  assert.equal(first.summary.version, 1);
  assert.equal(first.summary.coveredUntilMessageId, 'feishu:om_1');
  assert.equal(first.summary.coveredCount, 1);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].lightweight, true);
  assert.match(llm.calls[0].prompt, /部署窗口定在周四下午/);
  assert.equal(llm.calls[0].prompt.includes('已有摘要'), false);

  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_2',
    eventId: 'e2',
    contentText: '发布窗口改到周五上午，负责人继续由小王负责。',
    createdAt: 2_000,
  }));
  const second = await memory.summarizeConversation({ store, chatId: 'feishu:oc_g1' });
  assert.equal(second.updated, true);
  assert.equal(second.summary.version, 2);
  assert.equal(second.summary.coveredUntilMessageId, 'feishu:om_2');
  assert.equal(second.summary.coveredCount, 2);
  assert.match(llm.calls[1].prompt, /已有摘要：\n项目发布窗口定在周四下午/);
  assert.match(llm.calls[1].prompt, /发布窗口改到周五上午/);
  assert.equal(llm.calls[1].prompt.includes('部署窗口定在周四下午'), false);

  const noNew = await memory.summarizeConversation({ store, chatId: 'feishu:oc_g1' });
  assert.deepEqual(noNew, { updated: false, reason: 'no_new_messages' });
  assert.equal(llm.calls.length, 2);

  store.recordInboundMessage(inbound({ messageId: 'feishu:om_3', eventId: 'e3', contentText: '新的讨论', createdAt: 3_000 }));
  llm.calls.length = 0;
  const failingMemory = new MemoryService({
    llm: createLlm(() => {
      throw new Error('模型超时');
    }),
    logger: { info() {}, warn() {} },
  });
  const failed = await failingMemory.summarizeConversation({ store, chatId: 'feishu:oc_g1' });
  assert.equal(failed.updated, false);
  assert.equal(failed.reason, 'failed');
  assert.match(failed.error, /模型超时/);
  const kept = store.getChatSummary('feishu:oc_g1');
  assert.equal(kept.version, 2);
  assert.equal(kept.coveredUntilMessageId, 'feishu:om_2');
});

test('summarizeConversation can rebuild from the latest messages without the old summary', async (t) => {
  const store = await withStore(t);
  for (let index = 1; index <= 4; index += 1) {
    store.recordInboundMessage(inbound({
      messageId: `om_${index}`,
      eventId: `e_${index}`,
      contentText: `第 ${index} 条消息`,
      createdAt: index * 1_000,
    }));
  }
  const llm = createLlm('重建后的摘要');
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} } });
  await memory.summarizeConversation({ store, chatId: 'feishu:oc_g1' });
  const rebuilt = await memory.summarizeConversation({ store, chatId: 'feishu:oc_g1', forceRebuild: true });
  assert.equal(rebuilt.updated, true);
  assert.equal(rebuilt.summary.version, 2);
  assert.equal(rebuilt.summary.coveredCount, 4);
  assert.equal(llm.calls[1].prompt.includes('已有摘要'), false);
  assert.match(llm.calls[1].prompt, /第 1 条消息/);
  assert.match(llm.calls[1].prompt, /第 4 条消息/);
});

test('summarizeConversation scopes thread summaries to that thread and reports empty chats', async (t) => {
  const store = await withStore(t);
  store.recordInboundMessage(inbound({ messageId: 'feishu:om_main', eventId: 'em', chatId: 'feishu:oc_g1', contentText: '主聊天流消息', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({
    messageId: 'feishu:om_thread_reply',
    eventId: 'et',
    chatId: 'feishu:oc_g1',
    contentText: '话题回复消息',
    createdAt: 2_000,
    threadId: 'feishu:om_root',
    rootId: 'feishu:om_root',
  }));
  const llm = createLlm('话题摘要');
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} } });
  const empty = await memory.summarizeConversation({ store, chatId: 'feishu:oc_missing' });
  assert.deepEqual(empty, { updated: false, reason: 'no_messages' });
  assert.equal(llm.calls.length, 0);
  const result = await memory.summarizeConversation({ store, chatId: 'feishu:oc_g1', threadKey: 'feishu:om_root' });
  assert.equal(result.updated, true);
  assert.equal(result.summary.threadKey, 'feishu:om_root');
  assert.match(llm.calls[0].prompt, /话题回复消息/);
  assert.equal(llm.calls[0].prompt.includes('主聊天流消息'), false);
  assert.equal(store.getChatSummary('feishu:oc_g1', ''), null);
});
