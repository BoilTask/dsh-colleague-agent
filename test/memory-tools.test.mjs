import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerMemoryTools, MEMORY_TOOL_NAMES } from '../src/host/memory-tools.js';
import { openColleagueStore } from '../src/host/sqlite.js';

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
    contentText: '部署窗口定在周四下午，发布负责人是小王。',
    rawContent: JSON.stringify({ text: '部署窗口定在周四下午，发布负责人是小王。' }),
    mentions: [],
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

async function setup(t, { sharedKnowledge = [], memory = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-memory-tools-test-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite'), now: () => 1_700_000_500_000 });
  t.after(async () => {
    try {
      store.close();
    } catch {
      // Already closed by the test.
    }
    await rm(dir, { recursive: true, force: true });
  });
  const context = { store, chatId: 'oc_a', threadKey: '', sourceMessageIds: [] };
  const tools = new Map();
  const agent = { ctx: { tools: { register(tool) { tools.set(tool.name, tool); } } } };
  const registered = registerMemoryTools(agent, {
    getContext: () => context,
    getSharedKnowledge: () => sharedKnowledge,
    memory,
    logger: { info() {}, warn() {} },
  });
  assert.equal(registered, true);
  assert.deepEqual([...tools.keys()].sort(), [...MEMORY_TOOL_NAMES].sort());
  return { store, context, tools };
}

test('colleague_memory_save writes colleague memories by default, supports local locks, updates, candidate nomination and forget', async (t) => {
  const { store, context, tools } = await setup(t);
  store.recordInboundMessage(inbound());
  context.sourceMessageIds = ['om_1'];
  const remember = tools.get('colleague_memory_save');
  const created = await remember.execute({ content: '发布窗口定在周四下午，负责人是小王。', kind: 'decision' });
  assert.equal(created.created, true);
  assert.equal(created.shareStatus, 'none');
  assert.match(created.id, /^mem_/);
  let memory = store.getMemory(created.id);
  assert.equal(memory.chatId, 'oc_a');
  assert.equal(memory.scope, 'colleague');
  assert.equal(memory.kind, 'decision');
  assert.deepEqual(memory.sourceMessageIds, ['om_1']);

  const localOnly = await remember.execute({ content: '仅本群备注：发布时间由小王最终确认，别外传。', visibility: 'local' });
  assert.equal(store.getMemory(localOnly.id).scope, 'local');
  await assert.rejects(
    () => remember.execute({ content: '不能公开的本群内容', visibility: 'local', share_candidate: true }),
    /只在本群的记忆不能提名公开共享/,
  );

  const nominated = await remember.execute({ content: '团队周会固定在周一上午。', share_candidate: true });
  assert.equal(nominated.shareStatus, 'candidate');
  const candidateMemory = store.getMemory(nominated.id);
  assert.equal(candidateMemory.scope, 'colleague');

  const updated = await remember.execute({ id: created.id, content: '发布窗口改到周五上午，负责人仍是小王。', kind: 'decision' });
  assert.equal(updated.created, false);
  assert.equal(updated.shareStatus, 'none');
  memory = store.getMemory(created.id);
  assert.equal(memory.content, '发布窗口改到周五上午，负责人仍是小王。');

  const withdrawn = await remember.execute({ id: nominated.id, content: '团队周会固定在周一上午。', share_candidate: false });
  assert.equal(withdrawn.shareStatus, 'none');

  const missing = assert.rejects(() => remember.execute({ id: 'mem_missing', content: '不存在' }), /找不到要更新的记忆/);
  await missing;

  const forgot = await tools.get('colleague_memory_forget').execute({ id: created.id });
  assert.equal(forgot.deleted, true);
  assert.equal(store.getMemory(created.id), null);
  await assert.rejects(() => tools.get('colleague_memory_forget').execute({ id: created.id }), /找不到要删除的记忆/);
});

test('colleague_memory_save rejects sources and updates outside the current chat or scope', async (t) => {
  const { store, tools } = await setup(t);
  store.recordInboundMessage(inbound({ messageId: 'om_1', eventId: 'e1', chatId: 'oc_a' }));
  store.recordInboundMessage(inbound({ messageId: 'om_other', eventId: 'e2', chatId: 'oc_b', contentText: '别的群消息' }));
  const remember = tools.get('colleague_memory_save');
  await assert.rejects(
    () => remember.execute({ content: '错误来源', source_message_ids: ['om_other'] }),
    /来源消息不属于当前聊天/,
  );
  const global = store.createMemory({ chatId: 'oc_a', content: '公开共享内容', scope: 'shared' });
  await assert.rejects(
    () => remember.execute({ id: global.id, content: '尝试改写公开共享' }),
    /只能更新当前聊天产生的同事级或仅本聊天记忆/,
  );
  const other = store.createMemory({ chatId: 'oc_b', content: '别的群记忆' });
  await assert.rejects(
    () => tools.get('colleague_memory_forget').execute({ id: other.id }),
    /只能删除当前聊天产生的仅本聊天或同事级记忆/,
  );
  await assert.rejects(
    () => remember.execute({ id: other.id, content: '跨群改写' }),
    /只能更新当前聊天产生的同事级或仅本聊天记忆/,
  );
  assert.equal(store.getMemory(global.id).content, '公开共享内容');
  assert.ok(store.getMemory(other.id));
});

test('colleague_memory_search returns colleague memories across chats, excludes local-only memories elsewhere, and finds cross-chat summaries when relevant', async (t) => {
  const { store, context, tools } = await setup(t, {
    sharedKnowledge: [
      { id: 'kb_1', title: '发布流程', content: '发布前需要完成回归测试并通知测试群。' },
      { id: 'kb_2', title: '报销', content: '差旅报销在财务系统提交。' },
    ],
  });
  store.recordInboundMessage(inbound({ messageId: 'om_1', eventId: 'e1', chatId: 'oc_a' }));
  store.recordInboundMessage(inbound({ messageId: 'om_b', eventId: 'e2', chatId: 'oc_b' }));
  store.recordInboundMessage(inbound({ messageId: 'om_dm', eventId: 'e3', chatId: 'oc_dm', chatType: 'p2p' }));
  const local = store.createMemory({ chatId: 'oc_a', content: '发布窗口定在周四下午，负责人是小王。', kind: 'decision', sourceMessageIds: ['om_1'] });
  const shared = store.createMemory({ chatId: 'oc_a', content: '发布前要在群里同步部署清单。', shareStatus: 'candidate' });
  store.promoteMemory(shared.id);
  const localOnly = store.createMemory({ chatId: 'oc_a', content: '仅本群备注：发布窗口由小王最终确认，别外传。', scope: 'local' });
  const privateChat = store.createMemory({ chatId: 'oc_dm', content: '私聊里约定发布窗口前先给我确认。', kind: 'preference' });
  store.createMemory({ chatId: 'oc_a', content: '小王喜欢喝无糖可乐。', kind: 'preference' });
  store.saveChatSummary({ chatId: 'oc_a', summary: '本群讨论过发布窗口和部署清单，发布负责人是小王。' });
  store.saveChatSummary({ chatId: 'oc_b', summary: '其他群也讨论过发布窗口的排期。' });

  const search = tools.get('colleague_memory_search');
  const result = await search.execute({ query: '发布窗口' });
  assert.ok(result.count >= 3);
  assert.match(result.message, new RegExp(`\\[${local.id}\\]`));
  assert.match(result.message, /同事记忆/);
  assert.match(result.message, new RegExp(`\\[${shared.id}\\]`));
  assert.match(result.message, /公开共享/);
  assert.match(result.message, new RegExp(`\\[${localOnly.id}\\]`));
  assert.match(result.message, /仅本聊天/);
  assert.match(result.message, /来源：当前聊天/);
  assert.match(result.message, /当前会话摘要|相关会话摘要/);
  assert.match(result.message, /发布窗口定在周四下午/);
  assert.match(result.message, /其他群也讨论过发布窗口的排期/);
  assert.match(result.message, /发布流程/);
  assert.equal(result.message.includes('报销'), false);
  assert.equal(result.message.includes('无糖可乐'), false);

  context.chatId = 'oc_b';
  const fromOtherChat = await search.execute({ query: '发布窗口' });
  assert.equal(fromOtherChat.message.includes('小王喜欢喝无糖可乐'), false);
  assert.match(fromOtherChat.message, new RegExp(`\\[${shared.id}\\]`));
  assert.match(fromOtherChat.message, new RegExp(`\\[${local.id}\\]`));
  assert.match(fromOtherChat.message, /来源：其他群聊/);
  assert.match(fromOtherChat.message, new RegExp(`\\[${privateChat.id}\\][^\\n]*来源：私聊`));
  assert.match(fromOtherChat.message, /私聊里约定发布窗口前先给我确认/);
  assert.equal(fromOtherChat.message.includes(localOnly.id), false);
  assert.equal(fromOtherChat.message.includes('仅本群备注'), false);
  assert.match(fromOtherChat.message, /本群讨论过发布窗口和部署清单/);
  const lonely = await search.execute({ query: '完全不存在的话题' });
  assert.equal(lonely.count, 0);
  assert.match(lonely.message, /没有找到/);
});

test('colleague_history_search only reads the current chat and supports keywords, ids and time windows', async (t) => {
  const { store, context, tools } = await setup(t);
  store.recordInboundMessage(inbound({ messageId: 'om_old', eventId: 'e1', chatId: 'oc_a', contentText: '旧消息：部署窗口在周四', createdAt: 1_000 }));
  store.recordInboundMessage(inbound({ messageId: 'om_mid', eventId: 'e2', chatId: 'oc_a', contentText: '中间的闲聊', createdAt: 2_000 }));
  store.recordInboundMessage(inbound({ messageId: 'om_new', eventId: 'e3', chatId: 'oc_a', contentText: '新消息：部署窗口改到周五', createdAt: 3_000 }));
  store.recordInboundMessage(inbound({ messageId: 'om_other', eventId: 'e4', chatId: 'oc_b', contentText: '别的群：部署窗口在周一', createdAt: 2_500 }));
  const search = tools.get('colleague_history_search');
  const byKeyword = await search.execute({ query: '部署窗口' });
  assert.equal(byKeyword.count, 2);
  assert.match(byKeyword.message, /om_old/);
  assert.match(byKeyword.message, /om_new/);
  assert.equal(byKeyword.message.includes('om_other'), false);
  const byTime = await search.execute({ after: 1_500, before: 3_500 });
  assert.deepEqual(byTime.count, 2);
  assert.match(byTime.message, /om_mid/);
  assert.match(byTime.message, /om_new/);
  const byIsoTime = await search.execute({
    after: new Date(1_500).toISOString(),
    before: new Date(3_500).toISOString(),
  });
  assert.equal(byIsoTime.count, 2);
  assert.match(byIsoTime.message, /om_mid/);
  assert.match(byIsoTime.message, /om_new/);
  await assert.rejects(() => search.execute({ after: '今晚' }), /时间参数无效/);
  const byId = await search.execute({ message_ids: ['om_old', 'om_other'] });
  assert.equal(byId.count, 1);
  assert.match(byId.message, /om_old/);
  assert.match(byId.message, /另有 1 条消息已撤回、不可用或不在当前聊天/);
  store.purgeExpiredMessages(2_500);
  const purged = await search.execute({ message_ids: ['om_old', 'om_new'] });
  assert.match(purged.message, /om_old.*原文已清理/);
  assert.match(purged.message, /om_new.*部署窗口改到周五/);
  context.chatId = 'oc_b';
  const otherChat = await search.execute({ query: '部署窗口' });
  assert.equal(otherChat.count, 1);
  assert.match(otherChat.message, /om_other/);
  assert.equal(otherChat.message.includes('om_old'), false);
});

test('colleague_history_search returns full message text only when full is requested', async (t) => {
  const { store, tools } = await setup(t);
  const longText = `开头${'甲'.repeat(900)}结尾`;
  store.recordInboundMessage(inbound({ messageId: 'om_long', eventId: 'e1', chatId: 'oc_a', contentText: longText, createdAt: 1_000 }));
  const search = tools.get('colleague_history_search');
  const summary = await search.execute({ message_ids: ['om_long'] });
  assert.equal(summary.message.includes('结尾'), false);
  assert.match(summary.message, /…/);
  const full = await search.execute({ message_ids: ['om_long'], full: true });
  assert.equal(full.message.includes(longText), true);
  assert.match(search.description, /full: true/);
});

test('colleague_history_search appends attachment hints for image and file messages', async (t) => {
  const { store, tools } = await setup(t);
  store.recordInboundMessage(inbound({
    messageId: 'om_img',
    eventId: 'e1',
    chatId: 'oc_a',
    msgType: 'image',
    contentText: '[图片]',
    rawContent: JSON.stringify({ image_key: 'img_1' }),
    createdAt: 1_000,
  }));
  store.recordInboundMessage(inbound({
    messageId: 'om_file',
    eventId: 'e2',
    chatId: 'oc_a',
    msgType: 'file',
    contentText: '[文件：报告.pdf]',
    rawContent: JSON.stringify({ file_key: 'file_1', file_name: '报告.pdf' }),
    createdAt: 2_000,
  }));
  const result = await tools.get('colleague_history_search').execute({ message_ids: ['om_img', 'om_file'] });
  assert.match(result.message, /om_img.*〔附件1个：1 图片；按需读取：colleague_read_attachments\(message_id="om_img"\)〕/);
  assert.match(result.message, /om_file.*〔附件1个：1 文件「报告\.pdf」；按需读取：colleague_read_attachments\(message_id="om_file"\)〕/);
});

test('colleague_history_search backfills message ids missing locally from Feishu source', async (t) => {
  const fetched = [];
  const memory = {
    async fetchHistoryMessage({ store, colleagueId, chatId, chatType, messageId }) {
      fetched.push({ colleagueId, chatId, chatType, messageId });
      if (messageId === 'om_gone') return { status: 'deleted', message: null };
      store.recordInboundMessage(inbound({
        messageId,
        eventId: `source-message:${messageId}`,
        chatId,
        chatType: chatType || 'group',
        contentText: '回源得到的历史内容',
        createdAt: 1_000,
      }));
      return { status: 'ok', message: store.getMessage(messageId) };
    },
  };
  const { store, context, tools } = await setup(t, { memory });
  context.colleague = { id: 'colleague-1' };
  context.chatType = 'p2p';
  const result = await tools.get('colleague_history_search').execute({ message_ids: ['om_remote', 'om_gone'] });
  assert.equal(result.count, 1);
  assert.match(result.message, /om_remote.*回源得到的历史内容/);
  assert.match(result.message, /另有 1 条消息已撤回、不可用或不在当前聊天/);
  assert.deepEqual(fetched, [
    { colleagueId: 'colleague-1', chatId: 'oc_a', chatType: 'p2p', messageId: 'om_remote' },
    { colleagueId: 'colleague-1', chatId: 'oc_a', chatType: 'p2p', messageId: 'om_gone' },
  ]);
  assert.equal(store.getMessage('om_remote').chatType, 'p2p');
});

const BASE = 1_700_000_000_000;

function sendOutbox(store, dedupeKey, chatId, text, providerMessageId = null) {
  const created = store.createOutboxIntent({ dedupeKey, chatId, text });
  assert.equal(created.created, true, `duplicate outbox key in test: ${dedupeKey}`);
  return store.updateOutboxStatus(created.entry.id, 'sent', { providerMessageId, text });
}

function recordAppMessage(store, messageId, contentText, createdAt, chatId = 'oc_a') {
  store.recordInboundMessage(inbound({
    messageId,
    eventId: `evt_${messageId}`,
    chatId,
    senderId: 'cli_bot',
    senderType: 'app',
    senderName: '小同',
    contentText,
    rawContent: JSON.stringify({ text: contentText }),
    createdAt,
    updateTime: createdAt,
  }));
}

function setupOwnVisibility(store, chatId = 'oc_a') {
  const base = `reply:colleague-1:${chatId}:om_trigger:v1`;
  const mainCardKey = `${base}:card`;
  store.claimAnswer(base, chatId, 120_000, BASE);
  sendOutbox(store, mainCardKey, chatId, '最终回答正文 可见关键词', 'om_final');
  store.markAnswerSent(base, 1, { carrierKind: 'card', carrierKey: mainCardKey, providerMessageId: 'om_final' });
  sendOutbox(store, `${base}:card:i2`, chatId, '非最终思考卡 可见关键词', 'om_thinking');
  sendOutbox(store, `${base}:card:i3`, chatId, '灰卡内容 可见关键词', 'om_gray');
  store.closeCardInstance(`${base}:card:i3`, { outcome: 'cancelled', providerMessageId: 'om_gray' });
  sendOutbox(store, `${mainCardKey}:a1:cont:1`, chatId, '续卡回答 可见关键词', 'om_cont');
  sendOutbox(store, `${mainCardKey}:a1:text:0`, chatId, '卡内文本 可见关键词', 'om_inner');
  sendOutbox(store, `${base}:a1:text:1`, chatId, '正在处理…', 'om_processing');
  sendOutbox(store, 'legacy:thinking', chatId, '正在处理…', 'om_legacy_thinking');
  sendOutbox(store, 'legacy:answer', chatId, '旧版真实回答 可见关键词', 'om_legacy_answer');
  recordAppMessage(store, 'om_final', '最终回答正文 可见关键词', BASE + 100, chatId);
  recordAppMessage(store, 'om_thinking', '非最终思考卡 可见关键词', BASE + 200, chatId);
  recordAppMessage(store, 'om_gray', '灰卡内容 可见关键词', BASE + 300, chatId);
  recordAppMessage(store, 'om_cont', '续卡回答 可见关键词', BASE + 400, chatId);
  recordAppMessage(store, 'om_inner', '卡内文本 可见关键词', BASE + 450, chatId);
  recordAppMessage(store, 'om_processing', '正在处理…', BASE + 500, chatId);
  recordAppMessage(store, 'om_legacy_thinking', '正在处理…', BASE + 550, chatId);
  recordAppMessage(store, 'om_legacy_answer', '旧版真实回答 可见关键词', BASE + 600, chatId);
  store.recordInboundMessage(inbound({
    messageId: 'om_human',
    eventId: 'evt_om_human',
    chatId,
    contentText: '真人消息 可见关键词',
    createdAt: BASE + 700,
    updateTime: BASE + 700,
  }));
}

test('colleague_history_search applies unified own-message visibility to ids, keywords, time windows and keeps real control-like answers', async (t) => {
  const { store, tools } = await setup(t);
  setupOwnVisibility(store);
  const search = tools.get('colleague_history_search');
  const hiddenIds = ['om_thinking', 'om_gray', 'om_inner', 'om_legacy_thinking'];

  const byKeyword = await search.execute({ query: '可见关键词', limit: 30 });
  assert.equal(byKeyword.count, 4);
  for (const id of ['om_final', 'om_cont', 'om_legacy_answer', 'om_human']) assert.match(byKeyword.message, new RegExp(id));
  for (const id of hiddenIds) assert.equal(byKeyword.message.includes(id), false, `关键词入口不应返回 ${id}`);

  const byTime = await search.execute({ after: BASE + 50, before: BASE + 800, limit: 30 });
  assert.equal(byTime.count, 5);
  for (const id of ['om_final', 'om_cont', 'om_processing', 'om_legacy_answer', 'om_human']) assert.match(byTime.message, new RegExp(id));
  for (const id of hiddenIds) assert.equal(byTime.message.includes(id), false, `时间入口不应返回 ${id}`);
  // 结构化版本化真实回答恰为“正在处理…”时保留，不按文案误过滤。
  assert.match(byTime.message, /om_processing.*正在处理…/);
  assert.equal(byTime.message.includes('om_legacy_thinking'), false);

  const byId = await search.execute({
    message_ids: ['om_thinking', 'om_gray', 'om_inner', 'om_legacy_thinking', 'om_final', 'om_processing'],
  });
  assert.equal(byId.count, 2);
  assert.match(byId.message, /om_final/);
  assert.match(byId.message, /om_processing.*正在处理…/);
  assert.match(byId.message, /另有 4 条消息已撤回、不可用或不在当前聊天/);
  for (const id of hiddenIds) assert.equal(byId.message.includes(id), false, `按 ID 入口不应返回 ${id}`);
});

test('colleague_history_search skips refetching tombstoned or forbidden provider ids and filters recalled rows on second read', async (t) => {
  const fetched = [];
  let recallOnVerify = null;
  const memory = {
    async fetchHistoryMessage({ store, chatId, chatType, messageId }) {
      fetched.push(messageId);
      store.recordInboundMessage(inbound({
        messageId,
        eventId: `source-message:${messageId}`,
        chatId,
        chatType: chatType || 'group',
        contentText: `回源内容 ${messageId}`,
        createdAt: BASE + 100,
        updateTime: BASE + 100,
      }));
      return { status: 'ok', message: store.getMessage(messageId) };
    },
    async verifyMessageSources({ store, messageIds }) {
      const statuses = new Map();
      for (const id of messageIds) {
        statuses.set(id, 'ok');
        if (recallOnVerify === id) {
          store.recordMessageRecall({ eventId: `evt_recall_${id}`, messageId: id, source: 'ws' });
        }
      }
      return statuses;
    },
  };
  const { store, context, tools } = await setup(t, { memory });
  context.colleague = { id: 'colleague-1' };
  setupOwnVisibility(store);
  store.recordRecallTombstone('om_tomb_missing');
  const search = tools.get('colleague_history_search');

  const byId = await search.execute({ message_ids: ['om_thinking', 'om_gray', 'om_tomb_missing', 'om_remote'] });
  assert.equal(byId.count, 1);
  assert.match(byId.message, /om_remote.*回源内容 om_remote/);
  assert.deepEqual(fetched, ['om_remote']);
  for (const id of ['om_thinking', 'om_gray', 'om_tomb_missing']) assert.equal(byId.message.includes(id), false);

  // 来源校验后二次读取：校验期间被撤回的消息不再出现在结果里。
  recallOnVerify = 'om_final';
  const keyword = await search.execute({ query: '可见关键词', limit: 30 });
  assert.equal(keyword.message.includes('om_final'), false);
  assert.match(keyword.message, /om_cont/);
  assert.match(keyword.message, /om_human/);
});

test('colleague_memory_search drops memories from forbidden sources and only returns active summaries', async (t) => {
  const { store, tools } = await setup(t);
  setupOwnVisibility(store);
  store.createMemory({ id: 'mem_normal', chatId: 'oc_a', content: '正常来源记忆关键词', sourceMessageIds: ['om_human'] });
  store.createMemory({ id: 'mem_hidden', chatId: 'oc_a', content: '隐藏卡来源记忆关键词', sourceMessageIds: ['om_thinking'] });
  store.createMemory({ id: 'mem_recalled', chatId: 'oc_a', content: '撤回来源记忆关键词', sourceMessageIds: ['om_recalled'] });
  store.recordInboundMessage(inbound({
    messageId: 'om_recalled',
    eventId: 'evt_om_recalled',
    chatId: 'oc_a',
    contentText: '撤回消息正文',
    createdAt: BASE + 800,
    updateTime: BASE + 800,
  }));
  store.createMemory({ id: 'mem_recalled2', chatId: 'oc_a', content: '撤回来源记忆关键词二', sourceMessageIds: ['om_recalled'] });
  store.recordMessageRecall({ eventId: 'evt_recall_mem', messageId: 'om_recalled', source: 'ws' });
  store.saveChatSummary({ chatId: 'oc_a', threadKey: '', summary: '活跃摘要关键词内容', coveredUntilMessageId: 'om_human', coveredUntilCreatedAt: BASE + 700, coveredCount: 1 });
  store.saveChatSummary({ chatId: 'oc_a', threadKey: 'om_topic', summary: '过期摘要关键词内容', coveredUntilMessageId: 'om_topic', coveredUntilCreatedAt: BASE + 900, coveredCount: 1 });
  store.markChatSummaryStale('oc_a', 'om_topic');
  assert.equal(store.getChatSummary('oc_a', 'om_topic'), null);

  const search = tools.get('colleague_memory_search');
  const result = await search.execute({ query: '关键词' });
  assert.match(result.message, /mem_normal/);
  assert.equal(result.message.includes('mem_hidden'), false);
  assert.equal(result.message.includes('mem_recalled'), false);
  assert.equal(result.message.includes('隐藏卡来源记忆'), false);
  assert.match(result.message, /活跃摘要关键词内容/);
  assert.equal(result.message.includes('过期摘要关键词内容'), false);
});
