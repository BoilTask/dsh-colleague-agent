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
