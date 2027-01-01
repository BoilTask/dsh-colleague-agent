import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openColleagueStore } from '../src/host/sqlite.js';

async function withStore(t, { now = () => 1_700_000_000_000 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-sqlite-review-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'colleague', 'state.sqlite'), now });
  t.after(async () => {
    try {
      store.close();
    } catch {
      // 忽略重复关闭
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { store };
}

test('structured outbox visibility accepts hex contentVersion and vEmpty versions', async (t) => {
  const { store } = await withStore(t);
  const cases = [
    ['reply:colleague-1:feishu:oc_g1:feishu:om_hex:va1b2c3d4e5f', '已排队'],
    ['reply:colleague-1:feishu:oc_g1:feishu:om_vempty:vvEmpty', '[answer-claim] 真实回答文本'],
  ];
  for (const [base, answerText] of cases) {
    const claim = store.claimAnswer(base, 'feishu:oc_g1');
    assert.equal(claim.claimed, true, `claim should work for ${base}`);
    const hiddenKey = `${base}:card:a1:text:0`;
    const hiddenIntent = store.createOutboxIntent({ dedupeKey: hiddenKey, chatId: 'feishu:oc_g1', text: '隐藏卡内文本' });
    assert.equal(hiddenIntent.created, true);
    store.updateOutboxStatus(hiddenIntent.entry.id, 'sending');
    store.updateOutboxStatus(hiddenIntent.entry.id, 'sent', { providerMessageId: `${base}:hidden` });
    const visibleKey = `${base}:a1:text:0`;
    const visibleIntent = store.createOutboxIntent({ dedupeKey: visibleKey, chatId: 'feishu:oc_g1', text: answerText });
    assert.equal(visibleIntent.created, true);
    store.updateOutboxStatus(visibleIntent.entry.id, 'sending');
    store.updateOutboxStatus(visibleIntent.entry.id, 'sent', { providerMessageId: `${base}:visible` });
    const sent = store.markAnswerSent(base, claim.attempt, {
      carrierKind: 'text',
      carrierKey: null,
      providerMessageId: `${base}:visible`,
    });
    assert.equal(sent.updated, true);
    const visible = store.listSentOutbox('feishu:oc_g1', 200);
    const keys = visible.map((entry) => entry.dedupeKey);
    assert.equal(keys.includes(visibleKey), true, `真实回答（含控制文案）应进入上下文：${base}`);
    assert.equal(keys.includes(hiddenKey), false, `卡内文本属于非最终载体，不得进入上下文：${base}`);
  }
});

test('continuation card status on a hex-version key invalidates active chat summaries', async (t) => {
  const { store } = await withStore(t);
  const base = 'reply:colleague-1:feishu:oc_g1:feishu:om_sum_hex:va1b2c3d4e5f';
  const claim = store.claimAnswer(base, 'feishu:oc_g1');
  store.markAnswerSent(base, claim.attempt, { carrierKind: 'card', carrierKey: `${base}:card`, providerMessageId: 'feishu:om_main' });
  store.saveChatSummary({ chatId: 'feishu:oc_g1', threadKey: '', summary: '主会话摘要', status: 'active' });
  assert.equal(store.getChatSummary('feishu:oc_g1', '')?.status, 'active');
  const contKey = `${base}:card:a1:cont:1`;
  const cont = store.createOutboxIntent({ dedupeKey: contKey, chatId: 'feishu:oc_g1', text: '后续卡片内容' });
  store.updateOutboxStatus(cont.entry.id, 'sent', { providerMessageId: 'feishu:om_cont_1' });
  assert.equal(store.getChatSummary('feishu:oc_g1', ''), null, '续卡状态变化后旧摘要必须失效');
  const scope = store.getChatSummaryState('feishu:oc_g1', '');
  assert.equal(scope.status, 'stale');
  assert.equal(scope.generation >= 1, true);
});

test('purgeAllContent advances summary generations so an in-flight first summary cannot resurrect', async (t) => {
  const { store } = await withStore(t);
  store.recordInboundMessage({
    eventId: 'evt_sum_purge',
    messageId: 'feishu:om_sum_purge',
    chatId: 'feishu:oc_g1',
    chatType: 'group',
    senderId: 'ou_a',
    senderType: 'user',
    senderName: 'A',
    msgType: 'text',
    contentText: '将要清空的正文',
    rawContent: '{"text":"将要清空的正文"}',
    mentions: [],
    mentionedAccount: false,
    createdAt: 1_000,
  });
  const frozen = store.getChatSummaryState('feishu:oc_g1', '');
  assert.equal(frozen.generation, 0);
  assert.equal(frozen.hasSummary, false);
  store.purgeAllContent({ now: 5_000 });
  const saved = store.saveChatSummaryIfCurrent({
    chatId: 'feishu:oc_g1',
    threadKey: '',
    summary: '清空前启动的迟到摘要',
    status: 'active',
  }, frozen);
  assert.equal(saved, null, '清空前冻结的摘要任务不得在清空后写回 active');
  assert.deepEqual(store.listChatSummaries('feishu:oc_g1'), []);
  const after = store.getChatSummaryState('feishu:oc_g1', '');
  assert.equal(after.generation, frozen.generation + 1);
});

test('createCardOutboxIntent writes purpose/kind card metadata and purged is exposed on mapped messages', async (t) => {
  const { store } = await withStore(t);
  const base = 'reply:colleague-1:feishu:oc_g1:feishu:om_meta:v3f9a1c2b4d5e';
  const created = store.createCardOutboxIntent({ baseKey: base, chatId: 'feishu:oc_g1', text: '思考中', instance: 1 });
  assert.equal(created.created, true);
  assert.equal(created.entry.purpose, 'card');
  assert.equal(created.entry.kind, 'card');

  store.recordInboundMessage({
    eventId: 'evt_purged_flag',
    messageId: 'feishu:om_purged_flag',
    chatId: 'feishu:oc_g1',
    chatType: 'group',
    senderId: 'ou_a',
    senderType: 'user',
    senderName: 'A',
    msgType: 'text',
    contentText: '会被保留期清理的正文',
    rawContent: '{"text":"会被保留期清理的正文"}',
    mentions: [],
    mentionedAccount: false,
    createdAt: 1_000,
  });
  assert.equal(store.getMessage('feishu:om_purged_flag').purged, false);
  store.purgeExpiredMessages(2_000);
  const purged = store.getMessage('feishu:om_purged_flag');
  assert.equal(purged.contentText, null);
  assert.equal(purged.deleted, false);
  assert.equal(purged.purged, true);
});
