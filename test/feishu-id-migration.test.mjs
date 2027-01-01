import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openColleagueStore } from '../src/host/sqlite.js';
import { ChatAuthStore } from '../src/host/chat-auth.js';
import { ReactionLedger } from '../src/host/reaction-ledger.js';
import { ReplyMapping } from '../src/host/reply-mapping.js';
import { EnableIntentLedger } from '../src/host/enable-intents.js';
import { ConfigChangeLedger } from '../src/host/config-changes.js';

const NOW = 1_700_000_000_000;

const LEGACY_COLUMNS = Object.freeze({
  messages: ['message_id', 'chat_id', 'thread_id', 'root_id', 'parent_id'],
  messages_fts: ['message_id'],
  seen_events: ['event_id', 'message_id'],
  pending_groups: ['chat_id', 'added_by_event_id'],
  outbox: ['chat_id', 'reply_to_message_id', 'provider_message_id', 'dedupe_key', 'text'],
  agent_outbox: ['chat_id', 'provider_message_id'],
  agent_sessions: ['session_key'],
  chat_workspaces: ['chat_key'],
  chat_model_state: ['chat_key'],
  chat_auth: ['chat_id'],
  chat_watermarks: ['chat_id', 'last_message_id', 'scan_last_message_id'],
  chat_summaries: ['chat_id', 'thread_key', 'covered_until_message_id'],
  summary_generations: ['chat_id', 'thread_key'],
  enable_intents: ['chat_id', 'trigger_message_id'],
  gate_decisions: ['chat_id', 'message_ids'],
  reply_guard_events: ['chat_id', 'message_ids'],
  reply_runs: ['chat_id', 'thread_key', 'trigger_message_id', 'trigger_message_ids_json', 'reply_to_message_id'],
  reply_cards: ['chat_id', 'thread_key', 'trigger_message_id', 'reply_to_message_id', 'card_message_id', 'dedupe_key'],
  pending_approvals: ['chat_id', 'message_id', 'payload_json'],
  question_requests: ['chat_id', 'message_id', 'payload_json'],
  attachment_reviews: ['chat_id', 'message_id', 'payload_json'],
  pending_config_change: ['chat_id', 'operation_json'],
  reply_sends: ['chat_id'],
  message_reactions: ['message_id'],
  protected_messages: ['message_id'],
  memories: ['chat_id', 'source_message_ids'],
});

function message(overrides = {}) {
  return {
    messageId: 'feishu:om_m1',
    platform: 'feishu',
    chatId: 'feishu:oc_c1',
    chatType: 'group',
    senderId: 'ou_u1',
    senderType: 'user',
    msgType: 'text',
    contentText: '迁移验证文本',
    rawContent: JSON.stringify({ text: '迁移验证文本' }),
    mentions: [],
    createdAt: NOW,
    ...overrides,
  };
}

function downgradeToV34(db) {
  for (const [table, columns] of Object.entries(LEGACY_COLUMNS)) {
    for (const column of columns) {
      db.prepare(`UPDATE ${table} SET ${column} = REPLACE(${column}, 'feishu:', '') WHERE ${column} LIKE '%feishu:%'`).run();
    }
  }
  db.exec('PRAGMA user_version = 34');
}

function seedFixture(store) {
  const db = store.db;
  store.recordInboundMessage(message({
    threadId: 'feishu:om_t1',
    rootId: 'feishu:om_r1',
    parentId: 'feishu:om_p1',
  }));
  store.recordInboundMessage(message({
    messageId: 'feishu:om_m2',
    contentText: '第二条消息',
    createdAt: NOW + 1000,
  }));
  store.recordInboundMessage(message({
    messageId: 'qq:om_q1',
    platform: 'qq',
    chatId: 'qq:chat-1',
    contentText: '其他平台消息',
  }));

  const feishuMemory = store.createMemory({
    chatId: 'feishu:oc_c1',
    platform: 'feishu',
    scope: 'local',
    content: '迁移记忆',
    sourceMessageIds: ['feishu:om_m1'],
  });
  const qqMemory = store.createMemory({
    chatId: 'qq:chat-1',
    platform: 'qq',
    scope: 'local',
    content: '其他平台记忆',
    sourceMessageIds: ['qq:om_q1'],
  });

  store.recordSimpleEvent({ eventId: 'recall:feishu:om_other', kind: 'recall', messageId: 'feishu:om_other' });
  store.recordSimpleEvent({ eventId: 'history-backfill:feishu:oc_c1', kind: 'history_backfill' });
  store.recordPendingGroup('feishu:oc_c1', {
    addedBy: 'ou_u1',
    eventId: 'im.chat.member.bot.added_v1:feishu:oc_c1',
  });

  const outbox = store.createOutboxIntent({
    dedupeKey: 'reply:colleague-1:feishu:oc_c1:feishu:om_m1:v1:final-carrier',
    chatId: 'feishu:oc_c1',
    replyToMessageId: 'feishu:om_m1',
    text: '[final-carrier:card:reply:colleague-1:feishu:oc_c1:feishu:om_m1:v1:card]',
  });
  store.updateOutboxStatus(outbox.entry.id, 'sent', { providerMessageId: 'feishu:om_out1' });

  const agentOutbox = store.createAgentOutboxIntent({
    dedupeKey: 'agent-job-1',
    chatId: 'feishu:oc_c1',
    msgType: 'text',
    content: 'agent 内容',
  });
  store.updateAgentOutboxStatus(agentOutbox.entry.id, 'sent', { providerMessageId: 'feishu:om_agent1' });

  store.setAgentSession('colleague-1:feishu:oc_c1:ws-1', 'session-1');
  store.setAgentSession('colleague-1:feishu:oc_c1:ws-1:thread:feishu:om_t1', 'session-2');
  store.setChatWorkspace('colleague-1:feishu:oc_c1', 'ws-1', 'chat');
  store.setChatModelOverride('colleague-1:feishu:oc_c1', 'primary', { provider: 'p1', model: 'm1' });

  new ChatAuthStore({ db, colleagueId: 'colleague-1', now: () => NOW }).ensureChat({
    chatId: 'feishu:oc_c1',
    chatType: 'group',
    allowedConfig: true,
    inGroup: true,
    now: NOW,
  });
  db.prepare(`
    INSERT INTO chat_watermarks(chat_id, colleague_id, chat_type, last_observed_at, last_message_id,
      scan_last_message_id, updated_at)
    VALUES (?, ?, 'group', ?, ?, ?, ?)
  `).run('feishu:oc_c1', 'colleague-1', NOW, 'feishu:om_m2', 'feishu:om_m1', NOW);

  store.saveChatSummary({
    chatId: 'feishu:oc_c1',
    threadKey: 'feishu:om_t1',
    summary: '摘要内容',
    coveredUntilMessageId: 'feishu:om_m1',
  });
  store.getChatSummaryState('feishu:oc_c1', 'feishu:om_t1');

  new EnableIntentLedger({ db, colleagueId: 'colleague-1', now: () => NOW }).begin({
    chatId: 'feishu:oc_c1',
    addedBy: 'ou_u1',
    appId: 'cli_test',
    triggerMessageId: 'feishu:om_m1',
    verifyDeadline: NOW + 1000,
  });
  store.recordGateDecision({
    chatId: 'feishu:oc_c1',
    messageIds: ['feishu:om_m1', 'feishu:om_m2'],
    reply: true,
    confidence: 0.9,
    reason: 'ok',
  });
  store.recordReplyGuardEvent({
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_c1',
    messageIds: ['feishu:om_m1'],
    reason: 'min_interval',
    action: 'deferred',
  });
  store.recordReplySent('colleague-1', 'feishu:oc_c1', NOW);

  const mapping = new ReplyMapping({ db, now: () => NOW });
  const started = mapping.startRun({
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_c1',
    threadKey: 'feishu:om_t1',
    triggerMessageId: 'feishu:om_m1',
    triggerMessageIds: ['feishu:om_m1', 'feishu:om_m2'],
    replyToMessageId: 'feishu:om_m1',
    requestExcerpt: '请求',
  });
  mapping.createCard({
    dedupeKey: 'reply:colleague-1:feishu:oc_c1:feishu:om_m1:v1:card',
    runId: started.run.id,
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_c1',
    threadKey: 'feishu:om_t1',
    triggerMessageId: 'feishu:om_m1',
    replyToMessageId: 'feishu:om_m1',
    cardMessageId: 'feishu:om_card1',
  });

  store.savePendingApproval({
    id: 'appr-1',
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_c1',
    messageId: 'feishu:om_m1',
    replyToMessageId: 'feishu:om_m1',
    createdAt: NOW,
    expiresAt: NOW + 1000,
  });
  store.savePendingQuestion({
    id: 'question-1',
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_c1',
    messageId: 'feishu:om_m1',
    replyToMessageId: 'feishu:om_m1',
    questions: [],
    createdAt: NOW,
  });
  store.saveAttachmentReview({
    id: 'review-1',
    colleagueId: 'colleague-1',
    chatId: 'feishu:oc_c1',
    messageId: 'feishu:om_m1',
    fileName: 'a.txt',
    createdAt: NOW,
  });
  new ConfigChangeLedger({ db, colleagueId: 'colleague-1', now: () => NOW }).begin({
    scope: 'group',
    chatId: 'feishu:oc_c1',
    oldFingerprint: 'old',
    newFingerprint: 'new',
    operation: { type: 'group_allowed', chatId: 'feishu:oc_c1', oldAllowed: false, newAllowed: true },
    now: NOW,
  });
  store.recordRecallTombstone('feishu:om_tomb');
  new ReactionLedger({ db, now: () => NOW }).beginAdd({
    colleagueId: 'colleague-1',
    messageId: 'feishu:om_r1',
    emojiType: 'OnIt',
    now: NOW,
  });
  return { feishuMemory, qqMemory, outbox, agentOutbox, runId: started.run.id };
}

test('schema 34 to 35 migrates messages, keys, JSON and structured outbox references while keeping other platforms', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-id-migration-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let store = openColleagueStore({ dbPath, now: () => NOW });
  const seeded = seedFixture(store);
  store.close();

  let raw = new DatabaseSync(dbPath);
  downgradeToV34(raw);
  assert.equal(raw.prepare('SELECT message_id FROM messages WHERE message_id = ?').get('om_m1').message_id, 'om_m1');
  raw.close();

  store = openColleagueStore({ dbPath, now: () => NOW });
  try {
    const db = store.db;
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 35);
    assert.equal(existsSync(`${dbPath}.v34.bak`), true);
    const backup = new DatabaseSync(`${dbPath}.v34.bak`, { readOnly: true });
    try {
      assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 34);
      assert.equal(backup.prepare('SELECT message_id FROM messages WHERE message_id = ?').get('om_m1').message_id, 'om_m1');
    } finally {
      backup.close();
    }

    const migrated = store.getMessage('om_m1');
    assert.equal(migrated.messageId, 'feishu:om_m1');
    assert.equal(migrated.chatId, 'feishu:oc_c1');
    assert.equal(migrated.threadId, 'feishu:om_t1');
    assert.equal(migrated.rootId, 'feishu:om_r1');
    assert.equal(migrated.parentId, 'feishu:om_p1');
    assert.equal(store.searchMessages('迁移验证')[0].messageId, 'feishu:om_m1');
    assert.equal(store.searchMessagesInChat('oc_c1', '迁移验证')[0].messageId, 'feishu:om_m1');
    assert.equal(store.getMessage('qq:om_q1').chatId, 'qq:chat-1');
    assert.equal(store.getMessage('qq:om_q1').messageId, 'qq:om_q1');

    assert.deepEqual(store.getMemory(seeded.feishuMemory.id).sourceMessageIds, ['feishu:om_m1']);
    assert.deepEqual(store.getMemory(seeded.qqMemory.id).sourceMessageIds, ['qq:om_q1']);
    assert.ok(store.searchMemories({ chatId: 'oc_c1', platform: 'feishu', terms: ['迁移记忆'] })
      .some((entry) => entry.id === seeded.feishuMemory.id));

    assert.equal(store.hasSimpleEvent('recall:om_other'), true);
    assert.equal(store.hasSimpleEvent('history-backfill:oc_c1'), true);
    const pendingGroup = store.getPendingGroup('oc_c1');
    assert.equal(pendingGroup.chatId, 'feishu:oc_c1');
    assert.equal(pendingGroup.addedByEventId, 'im.chat.member.bot.added_v1:feishu:oc_c1');

    const outbox = store.getOutbox(seeded.outbox.entry.id);
    assert.equal(outbox.dedupeKey, 'reply:colleague-1:feishu:oc_c1:feishu:om_m1:v1:final-carrier');
    assert.equal(outbox.text, '[final-carrier:card:reply:colleague-1:feishu:oc_c1:feishu:om_m1:v1:card]');
    assert.equal(outbox.chatId, 'feishu:oc_c1');
    assert.equal(outbox.replyToMessageId, 'feishu:om_m1');
    assert.equal(outbox.providerMessageId, 'feishu:om_out1');
    const agentOutbox = store.getAgentOutbox(seeded.agentOutbox.entry.id);
    assert.equal(agentOutbox.dedupeKey, 'agent-job-1');
    assert.equal(agentOutbox.chatId, 'feishu:oc_c1');
    assert.equal(agentOutbox.providerMessageId, 'feishu:om_agent1');

    assert.equal(store.getAgentSession('colleague-1:oc_c1:ws-1'), 'session-1');
    assert.equal(store.getAgentSession('colleague-1:feishu:oc_c1:ws-1:thread:feishu:om_t1'), 'session-2');
    assert.equal(store.getChatWorkspace('colleague-1:oc_c1').workspaceId, 'ws-1');
    assert.equal(store.getChatModelState('colleague-1:oc_c1', 'primary').model, 'm1');

    assert.equal(db.prepare('SELECT chat_id FROM chat_auth').get().chat_id, 'feishu:oc_c1');
    const watermark = db.prepare('SELECT * FROM chat_watermarks').get();
    assert.equal(watermark.chat_id, 'feishu:oc_c1');
    assert.equal(watermark.last_message_id, 'feishu:om_m2');
    assert.equal(watermark.scan_last_message_id, 'feishu:om_m1');
    const summary = store.getChatSummary('oc_c1', 'om_t1');
    assert.equal(summary.chatId, 'feishu:oc_c1');
    assert.equal(summary.threadKey, 'feishu:om_t1');
    assert.equal(summary.coveredUntilMessageId, 'feishu:om_m1');
    assert.equal(db.prepare('SELECT chat_id FROM summary_generations').get().chat_id, 'feishu:oc_c1');

    const intent = db.prepare('SELECT * FROM enable_intents').get();
    assert.equal(intent.chat_id, 'feishu:oc_c1');
    assert.equal(intent.trigger_message_id, 'feishu:om_m1');
    const gate = store.listRecentGateDecisions('oc_c1')[0];
    assert.equal(gate.chatId, 'feishu:oc_c1');
    assert.deepEqual(gate.messageIds, ['feishu:om_m1', 'feishu:om_m2']);
    const guard = store.listRecentGuardEvents('oc_c1')[0];
    assert.equal(guard.chatId, 'feishu:oc_c1');
    assert.deepEqual(guard.messageIds, ['feishu:om_m1']);
    assert.ok(store.listReplySentTimes('colleague-1', 'oc_c1', 0).length > 0);

    const mapping = new ReplyMapping({ db, now: () => NOW });
    const run = mapping.getRun(seeded.runId);
    assert.equal(run.chatId, 'feishu:oc_c1');
    assert.equal(run.threadKey, 'feishu:om_t1');
    assert.equal(run.triggerMessageId, 'feishu:om_m1');
    assert.deepEqual(run.triggerMessageIds, ['feishu:om_m1', 'feishu:om_m2']);
    assert.equal(run.replyToMessageId, 'feishu:om_m1');
    const card = mapping.getCardByDedupeKey('reply:colleague-1:feishu:oc_c1:feishu:om_m1:v1:card');
    assert.equal(card.chatId, 'feishu:oc_c1');
    assert.equal(card.cardMessageId, 'feishu:om_card1');

    const approval = store.listPendingApprovals('colleague-1')[0];
    assert.equal(approval.chatId, 'feishu:oc_c1');
    assert.equal(approval.messageId, 'feishu:om_m1');
    assert.equal(approval.replyToMessageId, 'feishu:om_m1');
    const question = store.listPendingQuestions('colleague-1')[0];
    assert.equal(question.chatId, 'feishu:oc_c1');
    assert.equal(question.messageId, 'feishu:om_m1');
    const review = store.listAttachmentReviews('colleague-1')[0];
    assert.equal(review.chatId, 'feishu:oc_c1');
    assert.equal(review.messageId, 'feishu:om_m1');
    const pendingChange = db.prepare('SELECT * FROM pending_config_change').get();
    assert.equal(pendingChange.chat_id, 'feishu:oc_c1');
    assert.equal(JSON.parse(pendingChange.operation_json).chatId, 'feishu:oc_c1');
    assert.equal(store.isMessageTombstoned('om_tomb'), true);
    assert.ok(db.prepare('SELECT message_id FROM protected_messages WHERE message_id = ?').get('feishu:om_tomb'));
    assert.equal(db.prepare('SELECT message_id FROM message_reactions').get().message_id, 'feishu:om_r1');
  } finally {
    store.close();
  }

  store = openColleagueStore({ dbPath, now: () => NOW });
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 35);
    assert.equal(store.getMessage('feishu:om_m1').chatId, 'feishu:oc_c1');
    assert.equal(existsSync(`${dbPath}.v35.bak`), false);
  } finally {
    store.close();
  }
});

test('a failed schema 35 migration rolls back all ID rewrites and leaves the backup intact', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-id-rollback-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));

  let store = openColleagueStore({ dbPath, now: () => NOW });
  store.recordInboundMessage(message({ messageId: 'feishu:om_dup', contentText: '已迁移行' }));
  store.close();

  const raw = new DatabaseSync(dbPath);
  raw.prepare(`
    INSERT INTO messages(message_id, platform, chat_id, chat_type, sender_id, sender_type, msg_type, created_at, received_at)
    VALUES (?, 'feishu', ?, 'group', 'ou_u1', 'user', 'text', ?, ?)
  `).run('om_dup', 'oc_c1', NOW, NOW);
  raw.exec('PRAGMA user_version = 34');
  raw.close();

  assert.throws(() => openColleagueStore({ dbPath, now: () => NOW }), /数据库迁移失败/);
  assert.equal(existsSync(`${dbPath}.v34.bak`), true);

  const check = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 34);
    const ids = check.prepare('SELECT message_id FROM messages ORDER BY message_id').all().map((row) => row.message_id);
    assert.deepEqual(ids, ['feishu:om_dup', 'om_dup']);
  } finally {
    check.close();
  }
});

test('migrate:db CLI upgrades a legacy database and reports the backup path', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-id-cli-'));
  const dbPath = path.join(dir, 'state.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openColleagueStore({ dbPath, now: () => NOW });
  store.recordInboundMessage(message());
  store.close();
  const raw = new DatabaseSync(dbPath);
  downgradeToV34(raw);
  raw.close();

  const output = execFileSync(process.execPath, [
    path.join(process.cwd(), 'scripts', 'migrate-db.mjs'),
    dbPath,
  ], { encoding: 'utf8' });
  assert.match(output, /schema 34 -> 35/);
  assert.match(output, /v34\.bak/);
  assert.equal(existsSync(`${dbPath}.v34.bak`), true);
  const check = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 35);
    assert.equal(check.prepare('SELECT message_id FROM messages').get().message_id, 'feishu:om_m1');
  } finally {
    check.close();
  }
});
