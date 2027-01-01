import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryService } from '../src/host/memory.js';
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
    contentText: '默认消息内容',
    rawContent: JSON.stringify({ text: '默认消息内容' }),
    mentions: [],
    createdAt: BASE,
    updateTime: BASE,
    ...overrides,
  };
}

function recordMessage(store, messageId, contentText, createdAt, overrides = {}) {
  store.recordInboundMessage(inbound({
    messageId,
    eventId: `evt_${messageId}`,
    contentText,
    rawContent: JSON.stringify({ text: contentText }),
    createdAt,
    updateTime: createdAt,
    ...overrides,
  }));
}

function sendOutbox(store, dedupeKey, chatId, text, providerMessageId = null) {
  const created = store.createOutboxIntent({ dedupeKey, chatId, text });
  assert.equal(created.created, true, `duplicate outbox key in test: ${dedupeKey}`);
  return store.updateOutboxStatus(created.entry.id, 'sent', { providerMessageId, text });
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

async function withStore(t, now = () => BASE + 10_000) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-memory-summary-test-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const store = openColleagueStore({ dbPath, now });
  t.after(async () => {
    try {
      store.close();
    } catch {
      // Already closed by the test.
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { store, dir, dbPath };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test('stale and force-rebuild summaries rebuild from messages without feeding the old summary back', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_1', '第一条消息', BASE + 1_000);
  recordMessage(store, 'feishu:om_2', '第二条消息', BASE + 2_000);
  store.saveChatSummary({
    chatId: 'feishu:oc_a',
    summary: '旧摘要秘密文本',
    coveredUntilMessageId: 'feishu:om_2',
    coveredUntilCreatedAt: BASE + 2_000,
    coveredCount: 2,
  });
  store.markChatSummaryStale('feishu:oc_a');
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.getChatSummaryState('feishu:oc_a').status, 'stale');
  const llm = createLlm((_request, call) => (call === 1 ? '重建后的新摘要' : '再次重建的摘要'));
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const rebuilt = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  assert.equal(rebuilt.updated, true);
  assert.equal(rebuilt.summary.status, 'active');
  assert.equal(rebuilt.summary.summary, '重建后的新摘要');
  assert.equal(rebuilt.summary.version, 2);
  assert.equal(rebuilt.summary.coveredCount, 2);
  assert.match(llm.calls[0].prompt, /第一条消息/);
  assert.match(llm.calls[0].prompt, /第二条消息/);
  assert.equal(llm.calls[0].prompt.includes('旧摘要秘密文本'), false);
  assert.equal(llm.calls[0].prompt.includes('已有摘要'), false);
  assert.equal(store.getChatSummary('feishu:oc_a').summary, '重建后的新摘要');

  const forced = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a', forceRebuild: true });
  assert.equal(forced.updated, true);
  assert.equal(forced.summary.summary, '再次重建的摘要');
  assert.equal(forced.summary.version, 3);
  assert.equal(llm.calls[1].prompt.includes('重建后的新摘要'), false);
  assert.equal(llm.calls[1].prompt.includes('已有摘要'), false);
  assert.match(llm.calls[1].prompt, /第一条消息/);
});

test('pending_rebuild summary rebuilds fully without feeding the old summary back', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_1', '待重建消息', BASE + 1_000);
  store.saveChatSummary({
    chatId: 'feishu:oc_a',
    summary: '待重建旧摘要文本',
    coveredUntilMessageId: 'feishu:om_1',
    coveredUntilCreatedAt: BASE + 1_000,
    coveredCount: 1,
  });
  store.db.prepare("UPDATE chat_summaries SET status = 'pending_rebuild' WHERE chat_id = ? AND thread_key = ''").run('feishu:oc_a');
  const llm = createLlm('重建完成的新摘要');
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const result = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  assert.equal(result.updated, true);
  assert.equal(result.summary.status, 'active');
  assert.equal(result.summary.summary, '重建完成的新摘要');
  assert.equal(llm.calls[0].prompt.includes('待重建旧摘要文本'), false);
  assert.equal(llm.calls[0].prompt.includes('已有摘要'), false);
  assert.match(llm.calls[0].prompt, /待重建消息/);
});

test('in-flight invalidation discards the old summary result and leaves the next run to rebuild', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_1', '第一条消息', BASE + 1_000);
  const gate = deferred();
  const llm = createLlm(async (_request, call) => {
    if (call === 1) return gate.promise;
    return '第二次生成的摘要';
  });
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const task = memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  await waitFor(() => llm.calls.length === 1);
  const edited = store.updateInboundMessage('feishu:om_1', {
    outcome: 'readable',
    contentText: '生成期间编辑后的消息',
    rawContent: JSON.stringify({ text: '生成期间编辑后的消息' }),
    updateTime: BASE + 2_000,
    seq: 1,
  });
  assert.equal(edited.updated, true);
  assert.equal(edited.invalidated, true);
  gate.resolve('迟到的旧摘要');
  const stale = await task;
  assert.equal(stale.updated, false);
  assert.equal(stale.reason, 'superseded');
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.listChatSummaries('feishu:oc_a').length, 0);

  const next = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  assert.equal(next.updated, true);
  assert.equal(next.summary.summary, '第二次生成的摘要');
  assert.match(llm.calls[1].prompt, /生成期间编辑后的消息/);
  assert.equal(llm.calls[1].prompt.includes('第一条消息'), false);
});

test('a first summary task started before clearChatMemory cannot write back, while a fresh task succeeds', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_1', '清空前消息', BASE + 1_000);
  const gate = deferred();
  const llm = createLlm(async (_request, call) => {
    if (call === 1) return gate.promise;
    return '清空后新摘要';
  });
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const task = memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  await waitFor(() => llm.calls.length === 1);
  store.clearChatMemory('feishu:oc_a');
  gate.resolve('清空前旧摘要');
  const stale = await task;
  assert.equal(stale.updated, false);
  assert.equal(stale.reason, 'superseded');
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.listChatSummaries('feishu:oc_a').length, 0);

  const fresh = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  assert.equal(fresh.updated, true);
  assert.equal(fresh.summary.summary, '清空后新摘要');
  assert.equal(fresh.summary.status, 'active');
  assert.equal(store.getChatSummary('feishu:oc_a').summary, '清空后新摘要');
});

test('a summary task started before deletion cannot overwrite a newer rebuild', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_1', '第一条消息', BASE + 1_000);
  const gate = deferred();
  const llm = createLlm(async (_request, call) => {
    if (call === 1) return '初始摘要';
    if (call === 2) return gate.promise;
    return '删除后重建的新摘要';
  });
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const initial = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  assert.equal(initial.updated, true);
  assert.equal(initial.summary.version, 1);

  recordMessage(store, 'feishu:om_2', '删除前新增消息', BASE + 2_000);
  const oldTask = memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  await waitFor(() => llm.calls.length === 2);
  store.deleteChatSummary('feishu:oc_a');
  recordMessage(store, 'feishu:om_3', '删除后新增消息', BASE + 3_000);
  const rebuilt = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  assert.equal(rebuilt.updated, true);
  assert.equal(rebuilt.summary.summary, '删除后重建的新摘要');
  gate.resolve('删除前任务的迟到摘要');
  const late = await oldTask;
  assert.equal(late.updated, false);
  assert.equal(late.reason, 'superseded');
  assert.equal(store.getChatSummary('feishu:oc_a').summary, '删除后重建的新摘要');
  assert.equal(store.listChatSummaries('feishu:oc_a').length, 1);
});

test('concurrent summary tasks freeze the same state and only one commits', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_1', '并发消息', BASE + 1_000);
  const gates = [deferred(), deferred()];
  const llm = createLlm((_request, call) => gates[call - 1].promise);
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const first = memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  const second = memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  await waitFor(() => llm.calls.length === 2);
  gates[0].resolve('并发结果一');
  gates[1].resolve('并发结果二');
  const results = await Promise.all([first, second]);
  assert.equal(results.filter((entry) => entry.updated === true).length, 1);
  assert.equal(results.filter((entry) => entry.reason === 'superseded').length, 1);
  const saved = store.getChatSummary('feishu:oc_a');
  assert.equal(saved.version, 1);
  assert.equal(['并发结果一', '并发结果二'].includes(saved.summary), true);
  assert.equal(store.listChatSummaries('feishu:oc_a').length, 1);
});

test('clearChatMemory invalidates in-flight main and topic summary tasks across registered scopes', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_main', '主聊天流消息', BASE + 1_000);
  recordMessage(store, 'feishu:om_reply', '话题回复消息', BASE + 2_000, { threadId: 'feishu:om_root', rootId: 'feishu:om_root' });
  const gates = [deferred(), deferred()];
  const llm = createLlm(async (_request, call) => {
    if (call <= 2) return gates[call - 1].promise;
    return `清空后摘要 ${call}`;
  });
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const mainTask = memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  const topicTask = memory.summarizeConversation({ store, chatId: 'feishu:oc_a', threadKey: 'feishu:om_root' });
  await waitFor(() => llm.calls.length === 2);
  store.clearChatMemory('feishu:oc_a');
  gates[0].resolve('清空前主聊天流摘要');
  gates[1].resolve('清空前话题摘要');
  const [mainResult, topicResult] = await Promise.all([mainTask, topicTask]);
  assert.equal(mainResult.updated, false);
  assert.equal(mainResult.reason, 'superseded');
  assert.equal(topicResult.updated, false);
  assert.equal(topicResult.reason, 'superseded');
  assert.equal(store.getChatSummary('feishu:oc_a'), null);
  assert.equal(store.getChatSummary('feishu:oc_a', 'feishu:om_root'), null);

  const freshMain = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a' });
  const freshTopic = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a', threadKey: 'feishu:om_root' });
  assert.equal(freshMain.updated, true);
  assert.equal(freshTopic.updated, true);
  assert.equal(store.getChatSummary('feishu:oc_a').status, 'active');
  assert.equal(store.getChatSummary('feishu:oc_a', 'feishu:om_root').status, 'active');
  assert.equal(store.getChatSummary('feishu:oc_a').summary, '清空后摘要 3');
  assert.equal(store.getChatSummary('feishu:oc_a', 'feishu:om_root').summary, '清空后摘要 4');
});

test('editing a root message invalidates only matching registered topic scopes and discards the old task', async (t) => {
  const { store } = await withStore(t);
  recordMessage(store, 'feishu:om_root', '话题根内容', BASE + 1_000);
  recordMessage(store, 'feishu:om_reply', '话题回复内容', BASE + 2_000, { threadId: 'feishu:om_root', rootId: 'feishu:om_root' });
  const gate = deferred();
  const llm = createLlm(async (_request, call) => {
    if (call === 1) return '旧话题摘要文本';
    if (call === 2) return gate.promise;
    return '根消息编辑后的新话题摘要';
  });
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const initial = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a', threadKey: 'feishu:om_root' });
  assert.equal(initial.updated, true);
  const otherBefore = store.getChatSummaryState('feishu:oc_a', 'feishu:om_other').generation;
  recordMessage(store, 'feishu:om_reply2', '话题新增回复', BASE + 3_000, { threadId: 'feishu:om_root', rootId: 'feishu:om_root' });
  const task = memory.summarizeConversation({ store, chatId: 'feishu:oc_a', threadKey: 'feishu:om_root' });
  await waitFor(() => llm.calls.length === 2);
  const topicBefore = store.getChatSummaryState('feishu:oc_a', 'feishu:om_root').generation;
  const edited = store.updateInboundMessage('feishu:om_root', {
    outcome: 'readable',
    contentText: '话题根内容已编辑',
    rawContent: JSON.stringify({ text: '话题根内容已编辑' }),
    updateTime: BASE + 4_000,
    seq: 1,
  });
  assert.equal(edited.updated, true);
  assert.equal(store.getChatSummaryState('feishu:oc_a', 'feishu:om_root').generation, topicBefore + 1);
  assert.equal(store.getChatSummaryState('feishu:oc_a', 'feishu:om_other').generation, otherBefore);
  assert.equal(store.getChatSummary('feishu:oc_a', 'feishu:om_root'), null);
  assert.equal(store.listChatSummaries('feishu:oc_a').find((entry) => entry.threadKey === 'feishu:om_root').status, 'stale');
  gate.resolve('编辑期间旧摘要');
  const stale = await task;
  assert.equal(stale.updated, false);
  assert.equal(stale.reason, 'superseded');
  assert.equal(store.getChatSummary('feishu:oc_a', 'feishu:om_root'), null);

  const rebuilt = await memory.summarizeConversation({ store, chatId: 'feishu:oc_a', threadKey: 'feishu:om_root' });
  assert.equal(rebuilt.updated, true);
  assert.equal(rebuilt.summary.summary, '根消息编辑后的新话题摘要');
  assert.equal(llm.calls[2].prompt.includes('旧话题摘要文本'), false);
  assert.match(llm.calls[2].prompt, /话题根内容已编辑/);
  assert.match(llm.calls[2].prompt, /话题新增回复/);
});

test('reopened database rejects a late summary task from the old generation', async (t) => {
  const { store, dbPath } = await withStore(t);
  recordMessage(store, 'feishu:om_1', '重开前消息', BASE + 1_000);
  let current = store;
  const proxy = {
    getChatSummaryState: (...args) => current.getChatSummaryState(...args),
    getChatSummary: (...args) => current.getChatSummary(...args),
    listMessagesForSummary: (...args) => current.listMessagesForSummary(...args),
    saveChatSummaryIfCurrent: (...args) => current.saveChatSummaryIfCurrent(...args),
    listChatSummaries: (...args) => current.listChatSummaries(...args),
  };
  let reopened = null;
  const llm = createLlm(async (_request, call) => {
    if (call === 1) {
      store.close();
      reopened = openColleagueStore({ dbPath, now: () => BASE + 10_000 });
      reopened.deleteChatSummary('feishu:oc_a');
      current = reopened;
      return '重开前生成的迟到摘要';
    }
    return '重开后的新摘要';
  });
  t.after(() => {
    try {
      reopened?.close();
    } catch {
      // Already closed by the test.
    }
  });
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const stale = await memory.summarizeConversation({ store: proxy, chatId: 'feishu:oc_a' });
  assert.equal(stale.updated, false);
  assert.equal(stale.reason, 'superseded');
  assert.equal(reopened.getChatSummary('feishu:oc_a'), null);

  const fresh = await memory.summarizeConversation({ store: reopened, chatId: 'feishu:oc_a' });
  assert.equal(fresh.updated, true);
  assert.equal(fresh.summary.summary, '重开后的新摘要');
  assert.equal(reopened.getChatSummary('feishu:oc_a').summary, '重开后的新摘要');
  reopened.close();
  reopened = null;
});

test('summary rebuild only sees visible final answers and human messages, never hidden own cards or recalled content', async (t) => {
  let clock = BASE;
  const { store } = await withStore(t, () => clock + 10_000);
  const chat = 'feishu:oc_sum';
  const base = `reply:colleague-1:${chat}:feishu:om_1:v1`;
  const mainCardKey = `${base}:card`;
  store.claimAnswer(base, chat, 120_000, clock);
  sendOutbox(store, mainCardKey, chat, '最终回答正文', 'feishu:om_sum_card');
  store.markAnswerSent(base, 1, { carrierKind: 'card', carrierKey: mainCardKey, providerMessageId: 'feishu:om_sum_card' });
  sendOutbox(store, `${base}:card:i2`, chat, '非最终思考卡内容', 'feishu:om_sum_thinking');
  sendOutbox(store, `${base}:a1:text:1`, chat, '正在处理…', 'feishu:om_sum_processing');
  recordMessage(store, 'feishu:om_sum_card', '最终回答正文', BASE + 100, { chatId: chat, senderType: 'app', senderId: 'cli_bot', senderName: '小同' });
  recordMessage(store, 'feishu:om_sum_processing', '正在处理…', BASE + 150, { chatId: chat, senderType: 'app', senderId: 'cli_bot', senderName: '小同' });
  recordMessage(store, 'feishu:om_sum_thinking', '非最终思考卡内容', BASE + 200, { chatId: chat, senderType: 'app', senderId: 'cli_bot', senderName: '小同' });
  recordMessage(store, 'feishu:om_sum_human', '真人保留内容', BASE + 300, { chatId: chat });
  recordMessage(store, 'feishu:om_sum_recalled', '撤回秘密内容', BASE + 400, { chatId: chat });
  store.saveChatSummary({
    chatId: chat,
    summary: '包含撤回秘密内容与旧摘要的旧摘要文本',
    coveredUntilMessageId: 'feishu:om_sum_recalled',
    coveredUntilCreatedAt: BASE + 400,
    coveredCount: 5,
  });
  store.recordMessageRecall({ eventId: 'evt_recall_sum', messageId: 'feishu:om_sum_recalled', source: 'ws' });
  assert.equal(store.getChatSummary(chat), null);
  assert.equal(store.listChatSummaries(chat).find((entry) => entry.threadKey === '').status, 'stale');
  const visibleIds = store.listMessagesForSummary(chat, { limit: 100 }).map((entry) => entry.messageId);
  assert.deepEqual(visibleIds, ['feishu:om_sum_card', 'feishu:om_sum_processing', 'feishu:om_sum_human']);

  const llm = createLlm('重建后的可见摘要');
  const memory = new MemoryService({ llm, logger: { info() {}, warn() {} }, now: () => BASE + 10_000 });
  const rebuilt = await memory.summarizeConversation({ store, chatId: chat });
  assert.equal(rebuilt.updated, true);
  const prompt = llm.calls[0].prompt;
  assert.match(prompt, /最终回答正文/);
  assert.match(prompt, /真人保留内容/);
  assert.match(prompt, /正在处理…/);
  assert.equal(prompt.includes('非最终思考卡内容'), false);
  assert.equal(prompt.includes('撤回秘密内容'), false);
  assert.equal(prompt.includes('旧摘要文本'), false);
  assert.equal(store.getChatSummary(chat).summary, '重建后的可见摘要');
  assert.equal(store.getChatSummary(chat).status, 'active');
  assert.equal(store.listChatSummaries(chat).length, 1);
});
