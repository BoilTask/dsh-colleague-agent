import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assert,
  baseColleague,
  baseKeyFor,
  createActions,
  createCardGateway,
  createGate,
  createRealStore,
  message,
  recordRows,
  setup,
  settle,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';
import { normalizeHistoryMessage } from '../src/host/feishu-history.js';

function colleagueFast() {
  return { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
}

function botMessage(overrides = {}) {
  return message({
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '请按新版复审',
    mentionedAccount: false,
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  });
}

function fetchedTextItem({ messageId, content, updateTime, seq }) {
  return {
    status: 'found',
    found: true,
    deleted: false,
    subtype: 'readable',
    seq,
    messageId,
    colleagueId: 'colleague-1',
    item: {
      message_id: messageId,
      chat_id: 'feishu:oc_g1',
      msg_type: 'text',
      body: { content: JSON.stringify({ text: content }) },
      sender: { id: 'cli_other_bot', sender_type: 'app', sender_name: '小蓝' },
      create_time: 1_700_000_000_000,
      update_time: updateTime,
      mentions: [],
    },
  };
}

test('confirmed-empty then restored readable bot message is judged and answered (stale unjudgeable flag cleared)', async (t) => {
  const store = await createRealStore(t);
  const first = botMessage({ messageId: 'feishu:om_recover_empty' });
  recordRows(store, [first]);
  let fetches = 0;
  const gateway = createCardGateway();
  gateway.getStatus = () => ({ botOpenId: 'cli_self', appId: 'cli_app' });
  gateway.getMessage = async (colleagueId, messageId) => {
    fetches += 1;
    return fetchedTextItem({ messageId, content: first.contentText, updateTime: first.updateTime, seq: fetches });
  };
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确请求', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: '复审已完成。' });
  const ctx = setup(t, { store, gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.admitBotMessage(ctx.state.colleague, first, store);

  // 队列/pending 中的消息被确认空：写入不可判断标记并通知管线。
  const empty = store.updateInboundMessage('feishu:om_recover_empty', {
    outcome: 'confirmed-empty',
    rawContent: JSON.stringify({ title: ' ', elements: [[{ tag: 'text', text: ' ' }]] }),
    mentions: [],
    mentionedAccount: false,
    updateTime: first.updateTime + 1000,
    seq: 1,
  });
  assert.equal(empty.updated, true);
  ctx.pipeline.notifyMessageChanged('colleague-1', 'feishu:om_recover_empty', { reason: 'confirmed-empty' });
  await settle();
  await settle();

  // 恢复为可读原文：合并新记录时旧的不可判断标记必须被清除，否则后续出站会被误拦。
  const restored = store.updateInboundMessage('feishu:om_recover_empty', {
    outcome: 'readable',
    contentText: first.contentText,
    rawContent: JSON.stringify({ text: first.contentText }),
    mentions: [],
    mentionedAccount: false,
    updateTime: first.updateTime + 2000,
    seq: 2,
  });
  assert.equal(restored.updated, true);
  ctx.pipeline.notifyMessageChanged('colleague-1', 'feishu:om_recover_empty', { reason: 'readable' });
  await settle();
  await settle();

  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length >= 1);
  assert.equal(gate.calls[0].batch.some((entry) => entry.contentText?.includes('请按新版复审')), true);
  await waitFor(() => store.getAnswerState(baseKeyFor(first)).status === 'sent');
  assert.equal(store.getAnswerState(baseKeyFor(first)).exposure, 'confirmed');
  assert.equal(gate.calls.length, 1);
});

test('attachment delivery re-checks follow-up guard after upload and stops when the batch becomes invalid', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'colleague-attach-guard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'report.md');
  await writeFile(file, '# report\n');
  let markUploadStarted;
  const uploadStarted = new Promise((resolve) => { markUploadStarted = resolve; });
  let releaseUpload;
  const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
  const gateway = createCardGateway();
  gateway.mediaReplies = [];
  gateway.uploadedFiles = [];
  gateway.uploadFile = async (colleagueId, filePath, options) => {
    gateway.uploadedFiles.push({ colleagueId, filePath, options });
    markUploadStarted();
    await uploadGate;
    return { fileKey: 'file_key_guard_1' };
  };
  gateway.replyMedia = async (colleagueId, replyTo, payload, options) => {
    gateway.mediaReplies.push({ colleagueId, replyTo, payload, options });
    return { providerMessageId: `feishu:om_media_${gateway.mediaReplies.length}` };
  };
  const actions = createActions({
    text: '报告如下。',
    attachments: [{ path: file, name: 'report.md', kind: 'file', fileType: 'stream', bytes: 9 }],
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确请求', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { gateway, gate, actions, colleague: colleagueFast(), now: 1_700_000_000_000 });
  const msg = message({
    messageId: 'feishu:om_attach_guard',
    contentText: '@_user_1 发下报告',
    mentionedAccount: true,
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
  });
  ctx.pipeline.accept(ctx.state.colleague, msg, ctx.store);
  await ctx.scheduler.runPending();
  await uploadStarted;

  // 附件上传尚未返回时撤回目标消息，使批次与 run 失效。
  await ctx.pipeline.handleMessageRecalled('colleague-1', 'feishu:om_attach_guard');
  await settle();
  releaseUpload();
  await settle();
  await settle();
  await settle();
  await waitFor(() => gateway.uploadedFiles.length === 1);
  assert.equal(gateway.mediaReplies.length, 0, '上传完成后批次已失效，不得再调用 replyMedia');
});

test('replaying the same human message via accept does not duplicate the pending batch', async (t) => {
  const gate = createGate({ reply: false, confidence: 0.95, reason: '无需回复', closeBotThread: false, waitForMore: false });
  const ctx = setup(t, { gate, colleague: colleagueFast(), now: 1_700_000_000_000 });
  const msg = message({
    messageId: 'feishu:om_dup_human',
    contentText: '启动恢复窗口内的重复消息',
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
  });
  ctx.pipeline.accept(ctx.state.colleague, msg, ctx.store);
  ctx.pipeline.accept(ctx.state.colleague, msg, ctx.store);
  assert.equal(ctx.pipeline.getStateStats().pending, 1);
  assert.equal(ctx.pipeline.getStateStats().humanEpoch, 1);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gate.calls[0].batch.length, 1);
  assert.equal(gate.calls.length, 1);
});

test('history normalization marks missing or invalid create_time as untrusted (no Date.now freshness bypass)', () => {
  const base = {
    message_id: 'feishu:om_time_check',
    msg_type: 'text',
    body: { content: JSON.stringify({ text: '普通消息' }) },
    sender: { id: 'ou_a', sender_type: 'user', sender_name: 'A' },
  };
  const missing = normalizeHistoryMessage({ ...base }, 'feishu:oc_g1');
  assert.equal(missing.timeTrusted, false);
  const invalid = normalizeHistoryMessage({ ...base, create_time: 'not-a-time' }, 'feishu:oc_g1');
  assert.equal(invalid.timeTrusted, false);
  const valid = normalizeHistoryMessage({ ...base, create_time: '1700000000000' }, 'feishu:oc_g1');
  assert.equal(valid.timeTrusted, true);
  assert.equal(valid.createdAt, 1_700_000_000_000);
});
