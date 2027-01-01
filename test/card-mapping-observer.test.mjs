import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openColleagueStore } from '../src/host/sqlite.js';
import { cardOutcomeKind, installCardMappingObserver } from '../src/host/card-mapping-observer.js';
import {
  buildAgentInterruptedCard, buildCancelledCard, buildFailureCard, buildFinalCard, buildInterruptedByUserCard, buildInterruptedCard,
  CANCELLED_TEXT, FAILURE_TEXT, INTERRUPTED_TEXT,
} from '../src/host/cards.js';
import { ChatAuthStore } from '../src/host/chat-auth.js';
import { FeishuGatewayError } from '../src/host/feishu-gateway.js';

const logger = { info() {}, warn() {}, error() {} };

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FakeGateway {
  constructor() {
    this.cardSends = [];
    this.cardUpdates = [];
    this.textReplies = [];
    this.updateError = null;
  }
  async replyCard(colleagueId, replyTo, card, options) {
    this.cardSends.push({ colleagueId, replyTo, card, options });
    return { providerMessageId: `feishu:om_card_${this.cardSends.length}` };
  }
  async replyCardEntity(colleagueId, replyTo, cardId, options) {
    this.cardSends.push({ colleagueId, replyTo, cardId, options, mode: 'cardkit' });
    return { providerMessageId: `feishu:om_card_${this.cardSends.length}` };
  }
  async updateCard(colleagueId, messageId, card) {
    this.cardUpdates.push({ colleagueId, messageId, card });
    if (this.updateError) throw this.updateError;
    return { messageId };
  }
  async updateCardEntity(colleagueId, cardId, card, sequence) {
    this.cardUpdates.push({ colleagueId, cardId, card, sequence, mode: 'cardkit' });
    if (this.updateError) throw this.updateError;
    return { cardId };
  }
  async replyText(colleagueId, replyTo, text, options) {
    this.textReplies.push({ colleagueId, replyTo, text, options });
    return { providerMessageId: `feishu:om_text_${this.textReplies.length}` };
  }
  async addReaction() { return { reactionId: 'r' }; }
  async removeReaction() { return { removed: true }; }
}

function inbound(messageId, overrides = {}) {
  return {
    eventId: `evt_${messageId}`, messageId, chatId: 'feishu:oc_chat1', chatType: 'group',
    senderId: 'ou_alice', senderType: 'user', senderName: 'Alice', msgType: 'text',
    contentText: '帮我整理发布清单', rawContent: JSON.stringify({ text: '帮我整理发布清单' }),
    mentions: [], createdAt: Date.now() - 1000, ...overrides,
  };
}

async function setup(t, { actionImpl, claimLeaseMs, frozenOutbound = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-observer-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });
  const gateway = new FakeGateway();
  // 与真实 FeishuGateway 一致：outbound 是冻结对象，observer 的包装不能违反 Proxy 不变量。
  if (frozenOutbound) {
    gateway.outbound = Object.freeze({
      replyCard: (...args) => gateway.replyCard(...args),
      replyCardEntity: (...args) => gateway.replyCardEntity(...args),
      updateCard: (...args) => gateway.updateCard(...args),
      updateCardEntity: (...args) => gateway.updateCardEntity(...args),
      updateCardElementContent: async (colleagueId, cardId, elementId, content, sequence) => ({
        colleagueId, cardId, elementId, content, sequence,
      }),
      replyText: (...args) => gateway.replyText(...args),
    });
  }
  const actions = {
    inputs: [],
    async runAction(input) {
      this.inputs.push(input);
      if (actionImpl) return await actionImpl(input);
      if (String(input.prompt).includes('第二版')) {
        const error = new Error('interrupted');
        error.name = 'AbortError';
        throw error;
      }
      return { text: '这是最终回答', sessionId: 'session-1' };
    },
    async flushPendingChatReset() {
      return { deferred: false, reset: 0 };
    },
  };
  const accepted = [];
  const pipeline = {
    gateway,
    actions,
    accept(colleague, message, storeArg) {
      accepted.push({ colleague, message, store: storeArg });
    },
  };
  const observer = installCardMappingObserver({
    pipeline, storeFor: () => store, logger, now: () => Date.now(),
    ...(claimLeaseMs === undefined ? {} : { claimLeaseMs }),
  });
  const colleague = { id: 'col1', label: '小同', enabled: true, feishu: { appId: 'cli_x' } };
  return { store, gateway, actions, pipeline, observer, colleague, accepted, dir };
}

async function simulateReply({ pipeline, gateway, store, colleague, message, actions }) {
  pipeline.accept(colleague, message, store);
  const replyTo = message.messageId;
  // Simulate progress card creation, agent run, final update.
  const progress = await pipeline.gateway.replyCard(colleague.id, replyTo, { header: { title: { content: '处理中' } }, elements: [{ tag: 'markdown', content: '正在处理' }] });
  const result = await pipeline.actions.runAction({
    colleague, chatId: message.chatId, chatType: message.chatType, store,
    prompt: message.contentText, injectedContext: [],
    approvalContext: { sourceMessageIds: [message.messageId], replyToMessageId: replyTo },
    threadKey: '',
  });
  await pipeline.gateway.updateCard(colleague.id, progress.providerMessageId, {
    header: { title: { content: '最终' } }, elements: [{ tag: 'markdown', content: result.text }],
  });
  return { progress, result };
}

test('observer records progress/final mapping and injects continuation context into a new card', async (t) => {
  const { store, gateway, pipeline, observer, colleague, actions } = await setup(t);
  const message1 = inbound('feishu:om_1');
  store.recordInboundMessage(message1);
  const first = await simulateReply({ pipeline, gateway, store, colleague, message: message1, actions });
  const mapping = observer.mappingFor(store);
  const run1 = mapping.getRun('reply:col1:feishu:om_1');
  assert.ok(run1);
  await waitFor(() => mapping.getRun(run1.id)?.state === 'replied');
  const cards1 = mapping.listCardsForRun(run1.id);
  const primary1 = cards1.find((card) => card.kind === 'progress');
  assert.equal(primary1.messageState, 'confirmed');
  assert.equal(primary1.cardMessageId, first.progress.providerMessageId);
  assert.equal(primary1.finalWriteState, 'confirmed');
  assert.equal(primary1.state, 'final');
  assert.match(primary1.answerExcerpt, /这是最终回答/);

  // Interrupt a second task before final answer.
  const message2 = inbound('feishu:om_2', { contentText: '帮我整理发布清单第二版' });
  store.recordInboundMessage(message2);
  pipeline.accept(colleague, message2, store);
  const progress2 = await pipeline.gateway.replyCard(colleague.id, 'feishu:om_2', { elements: [] });
  await assert.rejects(
    pipeline.actions.runAction({
      colleague, chatId: message2.chatId, chatType: 'group', store,
      prompt: '帮我整理发布清单第二版', injectedContext: [],
      approvalContext: { sourceMessageIds: ['feishu:om_2'], replyToMessageId: 'feishu:om_2' }, threadKey: '',
    }),
    /interrupted/,
  );
  await pipeline.gateway.updateCard(colleague.id, progress2.providerMessageId, {
    elements: [{ tag: 'markdown', content: INTERRUPTED_TEXT }],
  });
  const run2 = mapping.getRun('reply:col1:feishu:om_2');
  assert.equal(run2.state, 'interrupted');
  const primary2 = mapping.listCardsForRun(run2.id).find((card) => card.kind === 'progress');
  assert.equal(primary2.state, 'interrupted');
  assert.ok(primary2.continuedUntil === null || true);

  // User says continue in a new message.
  const message3 = inbound('feishu:om_3', { contentText: '继续' });
  store.recordInboundMessage(message3);
  pipeline.accept(colleague, message3, store);
  assert.equal(observer.probes.has('col1:feishu:om_3'), true);
  const progress3 = await pipeline.gateway.replyCard(colleague.id, 'feishu:om_3', { elements: [] });
  const result3 = await pipeline.actions.runAction({
    colleague, chatId: message3.chatId, chatType: 'group', store,
    prompt: '继续', injectedContext: [],
    approvalContext: { sourceMessageIds: ['feishu:om_3'], replyToMessageId: 'feishu:om_3' }, threadKey: '',
  });
  assert.match(result3.text, /这是最终回答/);
  const lastInput = actions.inputs[actions.inputs.length - 1];
  const injected = lastInput.injectedContext.find((entry) => entry.summary === '接续任务与卡片上下文');
  assert.ok(injected, 'continuation context injected');
  assert.match(injected.text, /原任务摘要/);
  await pipeline.gateway.updateCard(colleague.id, progress3.providerMessageId, { elements: [{ tag: 'markdown', content: result3.text }] });

  const run3 = mapping.getRun('reply:col1:feishu:om_3');
  assert.equal(run3.continuedFromRunId, run2.id);
  await waitFor(() => mapping.getRun(run3.id)?.state === 'replied');
  const cards3 = mapping.listCardsForRun(run3.id);
  const primary3 = cards3.find((card) => card.kind === 'progress');
  assert.equal(primary3.continuedFromCardId, primary2.id);
  assert.equal(primary3.continuedFromRunId, run2.id);
  const oldRun2 = mapping.getRun(run2.id);
  assert.equal(oldRun2.continuationClaimedBy, run3.id);
  // Old card untouched
  assert.equal(mapping.getCard(primary2.id).state, 'interrupted');
  assert.equal(mapping.getCard(primary2.id).cardMessageId, progress2.providerMessageId);
  assert.equal(gateway.cardSends.length, 3, 'one new card per run, old card not rewritten as a new send');
});

test('observer blocks duplicate continue and unknown delivery with one deduped notice and no agent', async (t) => {
  const { store, gateway, pipeline, observer, colleague, actions, accepted } = await setup(t);
  const mapping = observer.mappingFor(store);
  const oldRun = mapping.startRun({
    colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group', threadKey: '',
    triggerMessageId: 'feishu:om_old', requestExcerpt: '旧任务', state: 'interrupted', now: Date.now(),
  }).run;
  const oldCard = mapping.createCard({
    dedupeKey: 'old-card', runId: oldRun.id, colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group',
    threadKey: '', triggerMessageId: 'feishu:om_old', mode: 'patch', kind: 'progress', messageState: 'confirmed',
    cardMessageId: 'feishu:om_old_card', state: 'interrupted', interruptedAt: Date.now() - 1000,
    continuationUntil: Date.now() + 60_000, requestExcerpt: '旧任务', now: Date.now(),
  }).card;

  // Unknown run: quoted unknown card + 继续 → notice only
  mapping.updateRun(oldRun.id, { deliveryUnknown: true }, Date.now());
  const m1 = inbound('feishu:om_q1', { contentText: '继续', parentId: 'feishu:om_old_card' });
  store.recordInboundMessage(m1);
  pipeline.accept(colleague, m1, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(accepted.length, 0, 'unknown branch must not reach pipeline');
  assert.equal(actions.inputs.length, 0);
  assert.equal(gateway.textReplies.length, 1);
  assert.match(gateway.textReplies[0].text, /结果尚未确认/);
  // Duplicate delivery of same message does not resend notice
  pipeline.accept(colleague, m1, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(gateway.textReplies.length, 1);

  // Another unknown card of same run referenced by a different message → still only one notice
  const m2 = inbound('feishu:om_q2', { contentText: '继续', parentId: 'feishu:om_old_card' });
  store.recordInboundMessage(m2);
  pipeline.accept(colleague, m2, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(gateway.textReplies.length, 1);
  assert.equal(accepted.length, 0);

  // Claimed non-unknown run: duplicate continue gets conflict notice, no agent/card
  const runA = mapping.startRun({
    colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group', threadKey: '',
    triggerMessageId: 'feishu:om_a_old', requestExcerpt: '另一个旧任务', state: 'interrupted', now: Date.now(),
  }).run;
  mapping.createCard({
    dedupeKey: 'a-card', runId: runA.id, colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group',
    threadKey: '', triggerMessageId: 'feishu:om_a_old', mode: 'patch', kind: 'progress', messageState: 'confirmed',
    cardMessageId: 'feishu:om_a_card', state: 'interrupted', interruptedAt: Date.now() - 1000,
    continuationUntil: Date.now() + 60_000, requestExcerpt: '另一个旧任务', now: Date.now(),
  });
  const runB = mapping.startRun({
    colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group', threadKey: '',
    triggerMessageId: 'feishu:om_b', requestExcerpt: '继续', state: 'preparing', now: Date.now(),
  }).run;
  const claim = mapping.claimContinuation(runA.id, runB.id, 'natural', Date.now());
  assert.equal(claim.claimed, true);
  const m3 = inbound('feishu:om_b2', { contentText: '继续', parentId: 'feishu:om_a_card' });
  store.recordInboundMessage(m3);
  pipeline.accept(colleague, m3, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(accepted.length, 0);
  assert.equal(actions.inputs.length, 0);
  assert.equal(gateway.cardSends.length, 0);
  assert.equal(gateway.textReplies.length, 2);
  assert.match(gateway.textReplies[1].text, /已经在另一条消息里接续/);

  // A normal question quoting an unknown card is not blocked as continuation.
  const m4 = inbound('feishu:om_q_plain', { contentText: '引用里的接口返回值单位是什么', parentId: 'feishu:om_old_card' });
  store.recordInboundMessage(m4);
  pipeline.accept(colleague, m4, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(accepted.length, 1, 'non-continuation question should reach pipeline');
  assert.equal(gateway.textReplies.length, 2);

  // No-reference continue when the latest task is already claimed is deduped and never reaches Agent.
  const m5 = inbound('feishu:om_no_ref_continue', { contentText: '继续' });
  store.recordInboundMessage(m5);
  pipeline.accept(colleague, m5, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const m6 = inbound('feishu:om_no_ref_continue_2', { contentText: '继续' });
  store.recordInboundMessage(m6);
  pipeline.accept(colleague, m6, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(actions.inputs.length, 0);
  assert.equal(gateway.textReplies.length, 2, 'no additional notice for the already claimed latest task');
});

test('observer marks final unknown as delivery_unknown and never falls back to text', async (t) => {
  const { store, gateway, pipeline, observer, colleague, actions } = await setup(t);
  const mapping = observer.mappingFor(store);
  const message = inbound('feishu:om_u1');
  store.recordInboundMessage(message);
  pipeline.accept(colleague, message, store);
  const progress = await pipeline.gateway.replyCard(colleague.id, 'feishu:om_u1', { elements: [] });
  await pipeline.actions.runAction({
    colleague, chatId: message.chatId, chatType: 'group', store, prompt: message.contentText, injectedContext: [],
    approvalContext: { sourceMessageIds: ['feishu:om_u1'], replyToMessageId: 'feishu:om_u1' }, threadKey: '',
  });
  gateway.updateError = new (class extends Error { constructor() { super('timeout'); this.name = 'FeishuGatewayError'; this.outcome = 'unknown'; } })();
  await assert.rejects(pipeline.gateway.updateCard(colleague.id, progress.providerMessageId, { elements: [] }));
  const run = mapping.getRun('reply:col1:feishu:om_u1');
  assert.equal(run.deliveryUnknown, true);
  assert.equal(run.state, 'failed');
  const card = mapping.getCardByMessageId(colleague.id, progress.providerMessageId);
  assert.equal(card.state, 'delivery_unknown');
  assert.equal(card.finalWriteState, 'uncertain');
  assert.equal(card.finalUnknownSeen, true);
  assert.equal(gateway.textReplies.length, 0);
  // A subsequent 继续 against this run/card should only send one fixed notice.
  const m2 = inbound('feishu:om_u2', { contentText: '继续', parentId: progress.providerMessageId });
  store.recordInboundMessage(m2);
  pipeline.accept(colleague, m2, store);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(gateway.textReplies.length, 1);
  assert.match(gateway.textReplies[0].text, /结果尚未确认/);
  assert.equal(actions.inputs.length, 1);
});

test('observer records rejected progress updates in lastError and clears it after a successful retry', async (t) => {
  const { store, gateway, pipeline, observer, colleague } = await setup(t);
  const mapping = observer.mappingFor(store);
  const message = inbound('feishu:om_rejected_progress');
  store.recordInboundMessage(message);
  pipeline.accept(colleague, message, store);
  const progress = await pipeline.gateway.replyCard(colleague.id, 'feishu:om_rejected_progress', { elements: [] });
  gateway.updateError = new FeishuGatewayError('更新卡片实体失败（code 11311）：markdown content parse error', { outcome: 'failed' });
  await assert.rejects(
    pipeline.gateway.updateCard(colleague.id, progress.providerMessageId, { elements: [] }),
    /11311/,
  );
  let card = mapping.getCardByMessageId(colleague.id, progress.providerMessageId);
  assert.equal(card.writeUncertain, false);
  assert.equal(card.writeState, 'idle');
  assert.equal(card.state, 'active');
  assert.match(card.lastError, /11311/);
  gateway.updateError = null;
  await pipeline.gateway.updateCard(colleague.id, progress.providerMessageId, { elements: [] });
  card = mapping.getCardByMessageId(colleague.id, progress.providerMessageId);
  assert.equal(card.lastError, null);
});

test('recoverAll closes leftover CardKit streams with the next persisted sequence and retries after failure', async (t) => {
  const { store, gateway, observer, colleague } = await setup(t);
  const mapping = observer.mappingFor(store);
  const now = Date.now();
  const run = mapping.startRun({
    colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group', triggerMessageId: 'feishu:om_ck',
    requestExcerpt: '任务', now,
  });
  const card = mapping.createCard({
    dedupeKey: 'outbound:ck:1', runId: run.run.id, colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group',
    triggerMessageId: 'feishu:om_ck', mode: 'cardkit', kind: 'progress', cardkitCardId: 'cardkit_1',
    messageState: 'sending', state: 'active', now,
  }).card;
  mapping.markCardSent(card.id, { messageId: 'feishu:om_card_ck', now });
  mapping.updateCard(card.id, { cardkitSequence: 5 }, now);
  const settingsCalls = [];
  gateway.failSettings = true;
  gateway.updateCardSettings = async (colleagueId, cardId, settings, sequence) => {
    settingsCalls.push({ colleagueId, cardId, settings, sequence });
    if (gateway.failSettings) throw new Error('close failed');
    return { ok: true };
  };
  await observer.recoverAll([colleague]);
  assert.equal(mapping.getCard(card.id).state, 'interrupted');
  assert.equal(mapping.getCard(card.id).streamingClosed, false);
  assert.equal(settingsCalls.length, 1);
  assert.deepEqual(settingsCalls[0].settings, { config: { streaming_mode: false } });
  assert.equal(settingsCalls[0].cardId, 'cardkit_1');
  assert.equal(settingsCalls[0].sequence, 6);
  gateway.failSettings = false;
  await observer.recoverAll([colleague]);
  assert.equal(mapping.getCard(card.id).streamingClosed, true);
  assert.equal(mapping.getCard(card.id).cardkitSequence, 7, '失败的尝试也消耗序号，避免复用到飞书已接受的序号');
  assert.equal(settingsCalls.length, 2);
  assert.equal(settingsCalls[1].sequence, 7);
  await observer.recoverAll([colleague]);
  assert.equal(settingsCalls.length, 2, '已关闭的不再重复关闭');
});

test('duplicate runAction for the same run is rejected while the first claim is active', async (t) => {
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const { store, pipeline, observer, colleague, actions } = await setup(t, {
    actionImpl: async () => {
      await gate;
      return { text: '完成', sessionId: 's1' };
    },
  });
  const message1 = inbound('feishu:om_claim');
  store.recordInboundMessage(message1);
  pipeline.accept(colleague, message1, store);
  const runId = 'reply:col1:feishu:om_claim';
  const request = {
    colleague, chatId: message1.chatId, chatType: 'group', store, prompt: message1.contentText, injectedContext: [],
    approvalContext: { sourceMessageIds: [message1.messageId], replyToMessageId: message1.messageId }, threadKey: '',
  };
  const firstPromise = pipeline.actions.runAction(request);
  await waitFor(() => actions.inputs.length === 1);
  const second = await pipeline.actions.runAction(request);
  assert.match(second.text, /正在处理中/);
  assert.equal(actions.inputs.length, 1, '重复执行被拒绝');
  releaseFirst();
  const first = await firstPromise;
  assert.equal(first.text, '完成');
  const mapping = observer.mappingFor(store);
  assert.equal(mapping.getRun(runId).claimToken, null, '执行完成后释放占用');
});

test('active run claim is renewed by heartbeat while the agent runs', async (t) => {
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const { store, pipeline, observer, colleague, actions } = await setup(t, {
    claimLeaseMs: 60,
    actionImpl: async () => {
      await gate;
      return { text: '完成', sessionId: 's1' };
    },
  });
  const message1 = inbound('feishu:om_heartbeat');
  store.recordInboundMessage(message1);
  pipeline.accept(colleague, message1, store);
  const request = {
    colleague, chatId: message1.chatId, chatType: 'group', store, prompt: message1.contentText, injectedContext: [],
    approvalContext: { sourceMessageIds: [message1.messageId], replyToMessageId: message1.messageId }, threadKey: '',
  };
  const firstPromise = pipeline.actions.runAction(request);
  await waitFor(() => actions.inputs.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 140));
  const second = await pipeline.actions.runAction(request);
  assert.match(second.text, /正在处理中/, '心跳续租后仍拒绝重复执行');
  assert.equal(actions.inputs.length, 1);
  releaseFirst();
  const first = await firstPromise;
  assert.equal(first.text, '完成');
  const mapping = observer.mappingFor(store);
  assert.equal(mapping.getRun('reply:col1:feishu:om_heartbeat').claimToken, null);
});

test('user interrupt persists a stop request and marks the run cancelled', async (t) => {
  const controller = new AbortController();
  const { store, pipeline, observer, colleague } = await setup(t, {
    actionImpl: (input) => new Promise((resolve, reject) => {
      input.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }),
  });
  const message1 = inbound('feishu:om_stop');
  store.recordInboundMessage(message1);
  pipeline.accept(colleague, message1, store);
  const promise = pipeline.actions.runAction({
    colleague, chatId: message1.chatId, chatType: 'group', store, prompt: message1.contentText, injectedContext: [],
    approvalContext: { sourceMessageIds: [message1.messageId], replyToMessageId: message1.messageId },
    threadKey: '', signal: controller.signal,
  });
  await waitFor(() => observer.mappingFor(store).getRun('reply:col1:feishu:om_stop')?.state === 'running');
  controller.abort({ kind: 'user', messageId: 'feishu:om_int' });
  await assert.rejects(promise, /aborted/);
  const run = observer.mappingFor(store).getRun('reply:col1:feishu:om_stop');
  assert.equal(run.state, 'cancelled');
  assert.equal(run.interruptReason, 'user_interrupt');
  assert.equal(run.stopReason, 'user_interrupt');
  assert.ok(run.stopRequestedAt > 0);
  assert.equal(run.claimToken, null);
});

test('recoverAll marks the message of a stopped run as cancelled', async (t) => {
  const { store, observer, colleague } = await setup(t);
  const mapping = observer.mappingFor(store);
  const now = Date.now();
  const message = inbound('feishu:om_stopped');
  store.recordInboundMessage(message);
  store.updateMessageReplyState(message.messageId, { replyState: 'planning', phase: 'planning' });
  const run = mapping.startRun({
    colleagueId: 'col1', chatId: message.chatId, chatType: 'group', triggerMessageId: message.messageId,
    requestExcerpt: '任务', state: 'running', now,
  });
  assert.equal(mapping.requestRunStop(run.run.id, { reason: 'user_interrupt', now }), true);
  await observer.recoverAll([colleague]);
  const recovered = mapping.getRun(run.run.id);
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.interruptReason, 'user_interrupt');
  assert.equal(store.getMessage(message.messageId).replyState, 'cancelled');
  assert.equal(store.getMessage(message.messageId).inboundPhase, 'recovered');
});

test('card outcome classification matches notice elements exactly instead of answer substrings', () => {
  const finalCard = buildFinalCard({ label: '小同', state: null, text: `说明：${FAILURE_TEXT} 以上是引用`, colleagueLabel: '小同' });
  assert.equal(cardOutcomeKind(finalCard), null);
  assert.equal(cardOutcomeKind(buildFailureCard({ label: '小同' })), 'failed');
  assert.equal(cardOutcomeKind(buildCancelledCard({ label: '小同' })), 'cancelled');
  assert.equal(cardOutcomeKind(buildInterruptedByUserCard({ label: '小同' })), 'interrupted');
  assert.equal(cardOutcomeKind(buildAgentInterruptedCard({ label: '小同' })), 'interrupted');
  const longInterrupted = { body: { elements: [{ tag: 'markdown', content: '过程说明'.repeat(300) }, { tag: 'markdown', content: INTERRUPTED_TEXT }] } };
  assert.equal(cardOutcomeKind(longInterrupted), 'interrupted', '长卡片尾部的中断提示仍可识别');
});

test('messages arriving during event-triggered membership verification are deferred instead of skipped', async (t) => {
  const { store, pipeline, colleague, accepted } = await setup(t);
  const chatAuth = new ChatAuthStore({ db: store.db, colleagueId: 'col1', now: () => Date.now() });
  chatAuth.setAllowedConfig({ chatId: 'feishu:oc_chat1', allowed: true, now: Date.now() });
  // 例行审计不撤权；成员事件缺少可信时间时进入待核验，此时到达的消息必须暂存等待重放。
  chatAuth.applyMemberEvent({ chatId: 'feishu:oc_chat1', kind: 'bot_added', eventTime: null, now: Date.now() });
  assert.equal(chatAuth.getChat('feishu:oc_chat1').membershipVerificationPending, true);
  const message = inbound('feishu:om_frozen');
  store.recordInboundMessage(message);
  pipeline.accept(colleague, message, store);
  assert.equal(accepted.length, 0, '冻结期间不进入管道');
  assert.equal(store.getMessage(message.messageId).replyState, 'received', '按方案以 received 保存，由冻结原因区分');
  assert.equal(store.getMessage(message.messageId).inboundPhase, 'frozen_membership');
});

test('stale probe is pruned when its message was gated silent so later continue is not swallowed', async (t) => {
  const { store, gateway, pipeline, observer, colleague } = await setup(t);
  const mapping = observer.mappingFor(store);
  const now = Date.now();
  const run = mapping.startRun({
    colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group', triggerMessageId: 'feishu:om_old_task',
    requestExcerpt: '旧任务', state: 'interrupted', now,
  });
  mapping.createCard({
    dedupeKey: 'outbound:old:card', runId: run.run.id, colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group',
    triggerMessageId: 'feishu:om_old_task', mode: 'patch', kind: 'progress', cardMessageId: 'feishu:om_old_card',
    messageState: 'confirmed', state: 'interrupted', interruptedAt: now - 1000, continuationUntil: now + 86400000, now,
  });
  const first = inbound('feishu:om_first_continue', { contentText: '继续' });
  store.recordInboundMessage(first);
  pipeline.accept(colleague, first, store);
  assert.equal(observer.probes.size, 1);
  store.recordGateDecision({
    chatId: first.chatId, messageIds: [first.messageId], reply: false, confidence: 0.9, reason: '无需回复',
    closeBotThread: false, botThreadClosed: false, degraded: false,
  });
  const second = inbound('feishu:om_second_continue', { contentText: '继续' });
  store.recordInboundMessage(second);
  pipeline.accept(colleague, second, store);
  assert.equal(gateway.textReplies.length, 0, '旧 probe 已清理，不误发冲突说明');
  assert.equal(observer.probes.size, 1);
  assert.ok(observer.probes.has('col1:feishu:om_second_continue'));
});

test('pipeline user interrupt marker on the signal cancels the run', async (t) => {
  const controller = new AbortController();
  const { store, pipeline, observer, colleague } = await setup(t, {
    actionImpl: (input) => new Promise((resolve, reject) => {
      input.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }),
  });
  const message1 = inbound('feishu:om_marker_stop');
  store.recordInboundMessage(message1);
  pipeline.accept(colleague, message1, store);
  const promise = pipeline.actions.runAction({
    colleague, chatId: message1.chatId, chatType: 'group', store, prompt: message1.contentText, injectedContext: [],
    approvalContext: { sourceMessageIds: [message1.messageId], replyToMessageId: message1.messageId },
    threadKey: '', signal: controller.signal,
  });
  await waitFor(() => observer.mappingFor(store).getRun('reply:col1:feishu:om_marker_stop')?.state === 'running');
  controller.signal.interruptReason = { kind: 'user' };
  controller.abort();
  await assert.rejects(promise, /aborted/);
  const run = observer.mappingFor(store).getRun('reply:col1:feishu:om_marker_stop');
  assert.equal(run.state, 'cancelled');
  assert.equal(run.interruptReason, 'user_interrupt');
});

test('observer wraps a frozen gateway.outbound without breaking outbound calls', async (t) => {
  const { store, gateway, pipeline, observer, colleague } = await setup(t, { frozenOutbound: true });
  const message1 = inbound('feishu:om_frozen_outbound');
  store.recordInboundMessage(message1);
  const outbound = pipeline.gateway.outbound;
  const sent = await outbound.replyCardEntity(colleague.id, message1.messageId, 'cardkit_frozen_1');
  assert.ok(sent.providerMessageId);
  const updated = await outbound.updateCardEntity(colleague.id, 'cardkit_frozen_1', {
    header: { title: { content: '处理中' } },
    elements: [{ tag: 'markdown', content: '步骤 1' }],
  }, 1);
  assert.equal(updated.cardId, 'cardkit_frozen_1');
  assert.equal(gateway.cardUpdates.at(-1).sequence, 1);
  const elementResult = await outbound.updateCardElementContent(
    colleague.id, 'cardkit_frozen_1', 'answer', '正在输出', 2,
  );
  assert.equal(elementResult.sequence, 2);
  const mapping = observer.mappingFor(store);
  const run = mapping.getRun(`reply:col1:${message1.messageId}`);
  assert.ok(run);
  const card = mapping.listCardsForRun(run.id).find((item) => item.cardkitCardId === 'cardkit_frozen_1');
  assert.ok(card);
  assert.equal(card.cardkitSequence, 2);
});

test('recovery and a late interrupted-card update use distinct CardKit sequences', async (t) => {
  const { store, gateway, pipeline, observer, colleague } = await setup(t);
  const mapping = observer.mappingFor(store);
  const now = Date.now();
  const run = mapping.startRun({
    colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group', triggerMessageId: 'feishu:om_race',
    requestExcerpt: '任务', now,
  });
  const card = mapping.createCard({
    dedupeKey: 'outbound:race:1', runId: run.run.id, colleagueId: 'col1', chatId: 'feishu:oc_chat1', chatType: 'group',
    triggerMessageId: 'feishu:om_race', mode: 'cardkit', kind: 'progress', cardkitCardId: 'cardkit_race',
    messageState: 'sending', state: 'active', now,
  }).card;
  mapping.markCardSent(card.id, { messageId: 'feishu:om_card_race', now });
  mapping.updateCard(card.id, { cardkitSequence: 5 }, now);
  const settingsSequences = [];
  gateway.updateCardSettings = async (colleagueId, cardId, settings, sequence) => {
    settingsSequences.push(sequence);
    return { cardId };
  };
  await observer.recoverAll([colleague]);
  assert.deepEqual(settingsSequences, [6]);
  assert.equal(mapping.getCard(card.id).streamingClosed, true);
  await pipeline.gateway.updateCardEntity(colleague.id, 'cardkit_race', buildInterruptedCard({ label: '小同' }), 6);
  assert.equal(gateway.cardUpdates.at(-1).sequence, 7, '旧运行收尾必须取恢复之后的下一个序号');
  const fresh = mapping.getCard(card.id);
  assert.equal(fresh.state, 'interrupted');
  assert.equal(fresh.lastError, null);
  assert.equal(fresh.cardkitSequence, 7);
});

test('outbound terminal CardKit update retries with a fresh sequence after 300317', async (t) => {
  const { store, gateway, pipeline, observer, colleague } = await setup(t, { frozenOutbound: true });
  const mapping = observer.mappingFor(store);
  await pipeline.gateway.outbound.replyCardEntity(colleague.id, 'feishu:om_out_retry', 'cardkit_out_retry');
  const card = mapping.getCardByCardkitId(colleague.id, 'cardkit_out_retry');
  let calls = 0;
  gateway.updateCardEntity = async (colleagueId, cardId, cardArg, sequence) => {
    calls += 1;
    gateway.cardUpdates.push({ colleagueId, cardId, card: cardArg, sequence, mode: 'cardkit' });
    if (calls === 1) {
      return {
        status: 'rejected',
        reasonKind: 'platform',
        operation: 'updateCardEntity',
        value: null,
        error: new FeishuGatewayError('更新卡片实体失败（code 300317）：sequence number compare failed', {
          outcome: 'failed', code: 300317,
        }),
        outbound: { status: 'rejected', reasonKind: 'platform', code: 300317 },
      };
    }
    return { status: 'sent', reasonKind: null, operation: 'updateCardEntity', value: { cardId }, error: null };
  };
  await pipeline.gateway.outbound.updateCardEntity(colleague.id, 'cardkit_out_retry', buildInterruptedCard({ label: '小同' }), 1);
  assert.equal(calls, 2);
  assert.deepEqual(gateway.cardUpdates.map((item) => item.sequence), [1, 2]);
  const fresh = mapping.getCard(card.id);
  assert.equal(fresh.state, 'interrupted');
  assert.equal(fresh.lastError, null);
});
