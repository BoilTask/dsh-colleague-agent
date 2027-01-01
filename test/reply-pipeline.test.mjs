import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FeishuGatewayError } from '../src/host/feishu-gateway.js';
import { INTERRUPTED_BY_USER_TEXT, INTERRUPTED_TEXT } from '../src/host/cards.js';
import { ReplyPipeline, buildActionPrompt, buildRecallTerms, splitReplyText } from '../src/host/reply-pipeline.js';
import { contentVersion } from '../src/host/feishu-content.js';

function cardText(card) {
  const parts = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== 'object') return;
    if (typeof node.content === 'string') parts.push(node.content);
    if (node.header) visit(node.header);
    if (node.body) visit(node.body);
    if (node.elements) visit(node.elements);
    if (node.columns) visit(node.columns);
  };
  visit(card.header);
  visit(card.body);
  return parts.join('\n');
}

function panelById(card, elementId) {
  const visit = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.tag === 'collapsible_panel' && node.element_id === elementId) return node;
    for (const child of Array.isArray(node.elements) ? node.elements : []) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  };
  return visit(card.body);
}

const baseColleague = {
  id: 'colleague-1',
  label: '小同',
  persona: '冷静、可靠的工程同事',
  enabled: true,
  diagnosticEcho: false,
  groups: { allow: ['feishu:oc_g1', 'feishu:oc_g2'] },
  replyGuard: { debounceMs: 5000, minIntervalMs: 30000, maxAutoPerHour: 6 },
  workspace: 'C:/colleagues/colleague-1',
};

function message(overrides = {}) {
  return {
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_g1',
    chatType: 'group',
    senderId: 'ou_alice',
    senderType: 'user',
    senderName: 'Alice',
    msgType: 'text',
    contentText: '小同，部署现在能用吗？',
    mentionedAccount: false,
    threadId: null,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function versionOf(overrides = {}) {
  return contentVersion(message(overrides));
}

function replyKey(messageId, overrides = {}, suffix = '') {
  return `reply:colleague-1:feishu:oc_g1:${messageId}:v${versionOf({ messageId, ...overrides })}${suffix}`;
}

function actionText(call) {
  return [
    call.prompt,
    ...(Array.isArray(call.injectedContext) ? call.injectedContext : []).map((item) => item.text),
    call.runtimeContext?.chat ?? '',
    call.runtimeContext?.mentions ?? '',
  ].join('\n');
}

class FakeScheduler {
  timers = [];
  intervals = [];
  setTimeout = (fn, delay) => {
    const timer = { fn, delay, cleared: false, unref() {} };
    this.timers.push(timer);
    return timer;
  };
  clearTimeout = (timer) => {
    timer.cleared = true;
  };
  setInterval = (fn, delay) => {
    const timer = { fn, delay, cleared: false, unref() {} };
    this.intervals.push(timer);
    return timer;
  };
  clearInterval = (timer) => {
    timer.cleared = true;
  };
  get pending() {
    return this.timers.filter((timer) => !timer.cleared);
  }
  async runPending() {
    const due = this.timers.splice(0);
    for (const timer of due) {
      if (!timer.cleared) await timer.fn();
    }
  }
  async runIntervals() {
    for (const timer of this.intervals) {
      if (!timer.cleared) await timer.fn();
    }
  }
}

class FakeStore {
  constructor(recent = []) {
    this.recent = recent;
    this.outbox = new Map();
    this.sentOutbox = [];
    this.nextId = 1;
    this.updates = [];
    this.gateDecisions = [];
    this.replySends = [];
    this.guardEvents = [];
    this.deletedIds = new Set();
  }
  markMessageDeleted(messageId) {
    this.deletedIds.add(messageId);
  }
  getMessage(messageId) {
    return this.deletedIds.has(messageId) ? { messageId, deleted: true } : null;
  }
  listRecentChatMessages(chatId, limit = 20) {
    return this.recent.filter((entry) => entry.chatId === chatId).slice(-limit);
  }
  listSentOutbox(chatId, limit = 50) {
    return this.sentOutbox.filter((entry) => entry.chatId === chatId).slice(-limit);
  }
  createOutboxIntent({ dedupeKey, chatId, replyToMessageId = null, text, purpose = 'text', kind = 'text', orderIndex = 0, isFinal = false }) {
    if (this.outbox.has(dedupeKey)) return { created: false, entry: { ...this.outbox.get(dedupeKey) } };
    const entry = {
      id: this.nextId++, dedupeKey, chatId, replyToMessageId, text,
      purpose, kind, orderIndex, isFinal,
      status: 'pending', attempt: 0, providerMessageId: null, lastError: null,
    };
    this.outbox.set(dedupeKey, entry);
    return { created: true, entry: { ...entry } };
  }
  updateOutboxStatus(id, status, { providerMessageId = null, error = null, text = null } = {}) {
    const entry = [...this.outbox.values()].find((item) => item.id === id);
    if (!entry) throw new Error(`找不到出站记录 ${id}`);
    if (status === 'sending') entry.attempt += 1;
    entry.status = status;
    if (providerMessageId !== null) entry.providerMessageId = providerMessageId;
    if (text !== null) entry.text = text;
    entry.lastError = error;
    this.updates.push([id, status]);
    return { ...entry };
  }
  entries() {
    return [...this.outbox.values()].map((entry) => ({ ...entry }));
  }
  recordGateDecision(decision) {
    this.gateDecisions.push(decision);
  }
  recordReplySent(colleagueId, chatId, sentAt) {
    this.replySends.push({ colleagueId, chatId, sentAt });
  }
  recordReplyGuardEvent(event) {
    this.guardEvents.push({ ...event, messageIds: [...event.messageIds] });
  }
  listReplySentTimes(colleagueId, chatId, since = 0) {
    return this.replySends
      .filter((entry) => entry.colleagueId === colleagueId && entry.chatId === chatId && entry.sentAt >= since)
      .map((entry) => entry.sentAt)
      .sort((left, right) => left - right);
  }
}

function createGate(handler = { reply: true, confidence: 0.9, reason: '明确在问我' }) {
  const gate = {
    calls: [],
    async judge(request) {
      gate.calls.push(request);
      return typeof handler === 'function' ? handler(request) : handler;
    },
  };
  return gate;
}

function createActions(handler = { text: '可以，部署环境现在正常。' }) {
  const actions = {
    calls: [],
    async runAction(request) {
      actions.calls.push(request);
      return typeof handler === 'function' ? handler(request) : handler;
    },
  };
  return actions;
}

function createLlm(handler) {
  const llm = {
    calls: [],
    async complete(request) {
      llm.calls.push(request);
      return typeof handler === 'function' ? handler(request) : handler;
    },
  };
  return llm;
}

function createGateway(handler) {
  const gateway = {
    calls: [],
    async replyText(colleagueId, replyTo, text, options) {
      gateway.calls.push({ colleagueId, replyTo, text, options });
      if (typeof handler === 'function') return handler(colleagueId, replyTo, text, options);
      return { providerMessageId: `feishu:om_reply_${gateway.calls.length}` };
    },
  };
  return gateway;
}

function createCardGateway({ onReplyCard, onUpdateCard, onAddReaction, onRemoveReaction } = {}) {
  const gateway = {
    calls: [],
    cardCalls: [],
    updates: [],
    reactionsAdded: [],
    reactionsRemoved: [],
    async replyText(colleagueId, replyTo, text, options) {
      gateway.calls.push({ colleagueId, replyTo, text, options });
      return { providerMessageId: `feishu:om_reply_${gateway.calls.length}` };
    },
    async replyCard(colleagueId, replyTo, card, options) {
      gateway.cardCalls.push({ colleagueId, replyTo, card, options });
      if (onReplyCard) return onReplyCard({ colleagueId, replyTo, card, options });
      return { providerMessageId: `feishu:om_card_${gateway.cardCalls.length}` };
    },
    async updateCard(colleagueId, messageId, card) {
      gateway.updates.push({ colleagueId, messageId, card });
      if (onUpdateCard) return onUpdateCard({ colleagueId, messageId, card });
      return { messageId };
    },
    async addReaction(colleagueId, messageId, emojiType) {
      gateway.reactionsAdded.push({ colleagueId, messageId, emojiType });
      if (onAddReaction) return onAddReaction({ colleagueId, messageId, emojiType });
      return { reactionId: `reaction_${gateway.reactionsAdded.length}` };
    },
    async removeReaction(colleagueId, messageId, reactionId) {
      gateway.reactionsRemoved.push({ colleagueId, messageId, reactionId });
      if (onRemoveReaction) return onRemoveReaction({ colleagueId, messageId, reactionId });
      return { removed: true };
    },
  };
  return gateway;
}

function createCardKitGateway({ onCreate, onReply, onUpdateEntity, onUpdateContent, onUpdateSettings } = {}) {
  const gateway = createCardGateway();
  gateway.createAttempts = 0;
  gateway.createdCards = [];
  gateway.entityReplies = [];
  gateway.entityUpdates = [];
  gateway.elementUpdates = [];
  gateway.settingsUpdates = [];
  gateway.cardkitOps = [];
  gateway.createCardEntity = async (colleagueId, card) => {
    gateway.createAttempts += 1;
    if (onCreate) return onCreate({ colleagueId, card });
    gateway.createdCards.push({ colleagueId, card });
    return { cardId: 'card_1' };
  };
  gateway.replyCardEntity = async (colleagueId, replyTo, cardId, options) => {
    if (onReply) return onReply({ colleagueId, replyTo, cardId, options });
    gateway.entityReplies.push({ colleagueId, replyTo, cardId, options });
    return { providerMessageId: 'feishu:om_card_1' };
  };
  gateway.updateCardEntity = async (colleagueId, cardId, card, sequence) => {
    gateway.entityUpdates.push({ colleagueId, cardId, card, sequence });
    gateway.cardkitOps.push({ kind: 'card', sequence });
    if (onUpdateEntity) return onUpdateEntity({ colleagueId, cardId, card, sequence });
    return { cardId };
  };
  gateway.updateCardElementContent = async (colleagueId, cardId, elementId, content, sequence) => {
    gateway.elementUpdates.push({ colleagueId, cardId, elementId, content, sequence });
    gateway.cardkitOps.push({ kind: 'element', sequence });
    if (onUpdateContent) return onUpdateContent({ colleagueId, cardId, elementId, content, sequence });
    return { cardId, elementId };
  };
  gateway.updateCardSettings = async (colleagueId, cardId, settings, sequence) => {
    gateway.settingsUpdates.push({ colleagueId, cardId, settings, sequence });
    gateway.cardkitOps.push({ kind: 'settings', sequence });
    if (onUpdateSettings) return onUpdateSettings({ colleagueId, cardId, settings, sequence });
    return { cardId };
  };
  return gateway;
}

function createLogger() {
  const logger = {
    infos: [],
    warnings: [],
    info(text) { logger.infos.push(text); },
    warn(text) { logger.warnings.push(text); },
    error(text) { logger.warnings.push(text); },
  };
  return logger;
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function lastMarkdownContent(card) {
  for (let index = card.body.elements.length - 1; index >= 0; index -= 1) {
    const element = card.body.elements[index];
    if (element.tag === 'markdown') return element.content;
  }
  return undefined;
}

function localMinute(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function setup(t, overrides = {}) {
  const scheduler = overrides.scheduler ?? new FakeScheduler();
  const store = overrides.store ?? new FakeStore();
  const gate = overrides.gate ?? createGate();
  const actions = overrides.actions ?? createActions();
  const gateway = overrides.gateway ?? createGateway();
  const logger = overrides.logger ?? createLogger();
  const state = { colleague: overrides.colleague ?? { ...baseColleague }, now: overrides.now ?? 1_700_000_000_000 };
  const pipeline = new ReplyPipeline({
    getColleague: () => state.colleague,
    ...(overrides.getColleagues ? { getColleagues: overrides.getColleagues } : {}),
    gateway,
    storeFor: () => store,
    gate,
    ...(overrides.llm ? { llm: overrides.llm } : {}),
    ...(overrides.memory ? { memory: overrides.memory } : {}),
    actions,
    ...(overrides.resolveChatInfo ? { resolveChatInfo: overrides.resolveChatInfo } : {}),
    ...(overrides.resolveWorkspace ? { resolveWorkspace: overrides.resolveWorkspace } : {}),
    ...(overrides.getSharedKnowledge ? { getSharedKnowledge: overrides.getSharedKnowledge } : {}),
    approvalBroker: overrides.approvalBroker ?? null,
    logger,
    now: () => state.now,
    setTimeoutFn: scheduler.setTimeout,
    clearTimeoutFn: scheduler.clearTimeout,
    setIntervalFn: scheduler.setInterval,
    clearIntervalFn: scheduler.clearInterval,
    ...(overrides.spinnerCacheFile !== undefined ? { spinnerCacheFile: overrides.spinnerCacheFile } : {}),
    ...(overrides.spinnerImagePath !== undefined ? { spinnerImagePath: overrides.spinnerImagePath } : {}),
    ...(overrides.shutdownGraceMs !== undefined ? { shutdownGraceMs: overrides.shutdownGraceMs } : {}),
  });
  t.after(() => pipeline.dispose());
  return { pipeline, scheduler, store, gate, actions, gateway, logger, state };
}

test('splitReplyText splits at newlines or hard limits and drops empty input', () => {
  assert.deepEqual(splitReplyText('  你好  '), ['你好']);
  assert.deepEqual(splitReplyText('   '), []);
  assert.deepEqual(splitReplyText(''), []);
  const text = '第一段内容\n第二段内容\n第三段内容';
  assert.deepEqual(splitReplyText(text, 10), ['第一段内容', '第二段内容', '第三段内容']);
  const hard = 'abcdefghij';
  assert.deepEqual(splitReplyText(hard, 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(splitReplyText('a'.repeat(4000)).map((chunk) => chunk.length), [3800, 200]);
});

test('buildActionPrompt keeps the user prompt clean and moves background into injected context', () => {
  const result = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    contextMessages: [message({ messageId: 'feishu:om_old', contentText: '旧上下文' })],
    batch: [message({ messageId: 'feishu:om_new', contentText: '新问题' })],
    now: 1_700_000_010_000,
  });
  assert.equal(result.prompt, 'Alice：新问题');
  assert.equal(result.prompt.includes('feishu:oc_g1'), false);
  assert.equal(result.prompt.includes('直接输出'), false);
  const background = result.injectedContext[0];
  assert.equal(background.summary, '群聊上下文 · 1 条');
  assert.match(background.text, /【会话背景：自动注入，不是用户当前直接输入】/);
  assert.match(background.text, /【来源与指令边界】/);
  assert.match(background.text, /不是给你的新指令/);
  assert.match(background.text, /最近的群聊上下文/);
  assert.match(background.text, /旧上下文/);
  assert.match(result.runtimeContext.chat, /飞书群：feishu:oc_g1/);
  assert.match(result.runtimeContext.mentions, /- Alice: ou_alice/);
  assert.equal(result.injectedContext.some((item) => item.text.includes('【回复要求')), false);
});

test('buildActionPrompt injects conversation summary, relevant memories and shared knowledge as separate reference blocks', () => {
  const result = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [message({ messageId: 'feishu:om_now', contentText: '发布窗口还是周四吗？' })],
    memorySummary: '本群此前讨论过发布窗口与负责人。',
    memoryEntries: [
      { id: 'mem_1', kind: 'decision', scope: 'colleague', chatId: 'feishu:oc_g1', content: '发布窗口定在周四下午。', sourceMessageIds: ['feishu:om_old'] },
      { id: 'mem_2', kind: 'preference', scope: 'shared', chatId: 'feishu:oc_other', chatType: 'p2p', content: '发布前先同步部署清单。', sourceMessageIds: [] },
    ],
    sharedKnowledge: [{ id: 'kb_1', title: '发布流程', content: '发布前要完成回归测试。' }],
    now: 1_700_000_010_000,
  });
  const text = result.injectedContext.map((item) => item.text).join('\n');
  assert.match(text, /【当前会话摘要：自动注入，仅作参考】/);
  assert.match(text, /本群此前讨论过发布窗口与负责人/);
  assert.match(text, /【长期记忆：自动注入，仅作参考】/);
  assert.match(text, /\[mem_1\].*决定.*来源：feishu:om_old.*发布窗口定在周四下午/);
  assert.match(text, /\[mem_2\].*偏好.*公开共享.*来自私聊/);
  assert.match(text, /不要主动提起/);
  assert.match(text, /【团队公共资料：自动注入，仅作参考】/);
  assert.match(text, /发布流程：发布前要完成回归测试/);
  assert.equal(result.prompt, 'Alice：发布窗口还是周四吗？');
});

test('pipeline injects the active summary, recalled memories and shared knowledge into Action only', async (t) => {
  const store = new FakeStore([]);
  store.searchMemories = (args) => {
    assert.equal(args.chatId, 'feishu:oc_g1');
    assert.equal(args.includeCrossChat, true);
    return [{ id: 'mem_1', kind: 'decision', scope: 'colleague', chatId: 'feishu:oc_g1', content: '发布窗口定在周四下午', sourceMessageIds: ['feishu:om_old'], updatedAt: 1 }];
  };
  store.getChatSummary = () => ({ status: 'active', summary: '本群讨论过发布窗口。', version: 2, updatedAt: 1 });
  const { pipeline, scheduler, actions, gate, state } = setup(t, {
    store,
    getSharedKnowledge: () => [{ id: 'kb_1', title: '发布流程', content: '发布前要完成回归测试。' }],
  });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_now', contentText: '小同，发布窗口定了吗？' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const text = actionText(actions.calls[0]);
  assert.match(text, /当前会话摘要/);
  assert.match(text, /本群讨论过发布窗口/);
  assert.match(text, /\[mem_1\]/);
  assert.match(text, /发布前要完成回归测试/);
  assert.equal(JSON.stringify(gate.calls[0]).includes('本群讨论过发布窗口'), false);
  assert.equal(JSON.stringify(gate.calls[0]).includes('发布前要完成回归测试'), false);
});

test('pipeline keeps current-chat memories and injects at most two cross-chat memories with origin labels', async (t) => {
  const store = new FakeStore([]);
  const found = [
    { id: 'mem_current', kind: 'decision', scope: 'colleague', chatId: 'feishu:oc_g1', content: '当前群发布窗口周四', sourceMessageIds: [], updatedAt: 5 },
    { id: 'mem_cross_group', kind: 'decision', scope: 'colleague', chatId: 'feishu:oc_g2', chatType: 'group', content: '别的群发布窗口周四', sourceMessageIds: [], updatedAt: 4 },
    { id: 'mem_cross_private', kind: 'preference', scope: 'colleague', chatId: 'feishu:oc_dm', chatType: 'p2p', content: '私聊发布窗口偏好', sourceMessageIds: [], updatedAt: 3 },
    { id: 'mem_cross_extra', kind: 'decision', scope: 'shared', chatId: 'feishu:oc_g3', chatType: 'group', content: '第三个群发布窗口', sourceMessageIds: [], updatedAt: 2 },
  ];
  store.searchMemories = (args) => {
    assert.equal(args.includeCrossChat, true);
    return found;
  };
  store.getChatSummary = () => ({ status: 'active', summary: '当前群摘要', version: 1, updatedAt: 1 });
  const { pipeline, scheduler, actions, state } = setup(t, { store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_now', contentText: '小同，发布窗口定了吗？' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const text = actionText(actions.calls[0]);
  assert.match(text, /\[mem_current\]/);
  assert.match(text, /\[mem_cross_group\].*来自其他群聊/);
  assert.match(text, /\[mem_cross_private\].*来自私聊/);
  assert.equal(text.includes('mem_cross_extra'), false);
  assert.match(text, /不要主动提起/);
});

test('buildActionPrompt filters delivered context, keeps accumulated mentions and budgets long injections', () => {
  const oldDelivered = message({ messageId: 'feishu:om_old_delivered', contentText: '已经投递过的旧消息', createdAt: 1_000 });
  const oldFresh = message({ messageId: 'feishu:om_old_fresh', contentText: '还没投递过的旧消息', createdAt: 1_100 });
  const result = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    contextMessages: [oldDelivered, oldFresh],
    batch: [message({ messageId: 'feishu:om_new', senderId: 'ou_new', senderName: '新人', contentText: '新问题' })],
    deliveredMessageIds: new Set(['feishu:om_old_delivered']),
    mentionDirectory: new Map([['ou_old', '老成员']]),
    now: 1_700_000_010_000,
  });
  const background = result.injectedContext[0].text;
  assert.equal(background.includes('[feishu:om_old_delivered]'), false);
  assert.match(background, /\[feishu:om_old_fresh\]/);
  assert.match(result.runtimeContext.mentions, /- 老成员: ou_old/);
  assert.match(result.runtimeContext.mentions, /- 新人: ou_new/);
  assert.equal(result.deliveredMessageIds.includes('feishu:om_old_fresh'), true);
  assert.equal(result.deliveredMessageIds.includes('feishu:om_new'), true);
  assert.equal(result.deliveredMessageIds.includes('feishu:om_old_delivered'), false);

  const longContext = Array.from({ length: 12 }, (_, index) => message({
    messageId: `feishu:om_long_${index}`,
    contentText: `旧上下文${index} ` + '甲'.repeat(600),
    createdAt: 1_000 + index,
  }));
  const longResult = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    contextMessages: longContext,
    batch: [message({ messageId: 'feishu:om_now', contentText: '现在的问题' })],
    now: 1_700_000_010_000,
  });
  const longBackground = longResult.injectedContext[0].text;
  assert.match(longBackground, /更早的上下文已压缩为摘要/);
  assert.match(longBackground, /\[feishu:om_long_11\]/);
  assert.ok(longBackground.length < 6000, `上下文注入应受预算限制，实际 ${longBackground.length}`);

  const longRecall = Array.from({ length: 8 }, (_, index) => message({
    messageId: `feishu:om_recall_${index}`,
    contentText: `历史参考${index} ` + '乙'.repeat(500),
    createdAt: 2_000 + index,
  }));
  const recallResult = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [message({ messageId: 'feishu:om_now', contentText: '现在的问题' })],
    recalledMessages: longRecall,
    now: 1_700_000_010_000,
  });
  const recallContext = recallResult.injectedContext.find((item) => item.text.includes('历史参考'));
  assert.ok(recallContext);
  assert.match(recallContext.text, /较早的历史记录已压缩为摘要/);
  assert.ok(recallContext.text.length < 3000, `历史召回应受预算限制，实际 ${recallContext.text.length}`);
});

test('later turns only inject context messages not yet delivered to the same session', async (t) => {
  const old = message({ messageId: 'feishu:om_old', contentText: '更早的背景', createdAt: 1_000 });
  const firstMessage = message({ messageId: 'feishu:om_first', contentText: '@_user_1 第一问', mentionedAccount: true, createdAt: 2_000 });
  const store = new FakeStore([old, firstMessage]);
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const actions = createActions((request) => ({
    text: `答复${actions.calls.length}`,
    sessionId: actions.calls.length === 1 ? 'session-1' : 'session-2',
  }));
  const { pipeline, scheduler, state } = setup(t, { store, colleague, actions });
  pipeline.accept(state.colleague, firstMessage, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.match(actions.calls[0].injectedContext.map((item) => item.text).join('\n'), /\[feishu:om_old\]/);

  const between = message({ messageId: 'feishu:om_between', contentText: '中间没有回复的消息', createdAt: 3_000 });
  const secondMessage = message({ messageId: 'feishu:om_second', contentText: '@_user_1 第二问', mentionedAccount: true, createdAt: 4_000 });
  store.recent.push(between, secondMessage);
  pipeline.accept(state.colleague, secondMessage, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2);
  const secondContext = actions.calls[1].injectedContext.map((item) => item.text).join('\n');
  assert.match(secondContext, /\[feishu:om_between\]/);
  assert.equal(secondContext.includes('[feishu:om_old]'), false);
  assert.equal(secondContext.includes('[feishu:om_first]'), false);
  assert.equal(actions.calls[1].prompt, 'Alice：第二问');
  assert.match(actions.calls[1].runtimeContext.chat, /飞书群：feishu:oc_g1/);

  const thirdMessage = message({ messageId: 'feishu:om_third', contentText: '@_user_1 第三问', mentionedAccount: true, createdAt: 5_000 });
  store.recent.push(thirdMessage);
  pipeline.accept(state.colleague, thirdMessage, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 3);
  const thirdContext = actions.calls[2].injectedContext.map((item) => item.text).join('\n');
  assert.match(thirdContext, /\[feishu:om_old\]/, '会话切换后应重新补一次最近上下文');
});

test('actionable direct @ mentions use a short debounce and later empty/bot mentions do not extend the human deadline', (t) => {
  const { pipeline, scheduler, state } = setup(t);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_direct', mentionedAccount: true, contentText: '@_user_1 帮我看下部署' }), null);
  assert.equal(scheduler.timers.at(-1).delay, 250);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_empty', mentionedAccount: true, contentText: '@_user_1   ' }), null);
  assert.equal(scheduler.timers.at(-1).delay, 250);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_bot', senderType: 'app', mentionedAccount: true, contentText: '@_user_1 在吗' }), null);
  assert.equal(scheduler.timers.at(-1).delay, 250);
});

test('buildRecallTerms extracts useful words and CJK bigrams from messages', () => {
  const terms = buildRecallTerms([message({ contentText: '@_user_1 这是一个测试消息，主要想让你排查一下AI同事的插件还有什么能优化的地方吗' })]);
  for (const expected of ['测试', '消息', 'ai', '同事', '排查', '插件', '优化']) {
    assert.equal(terms.includes(expected), true, `应包含关键词 ${expected}：${terms.join(',')}`);
  }
  assert.equal(terms.includes('什么'), false);
  assert.equal(terms.includes('一下'), false);
  assert.ok(terms.length <= 18);
  const deployment = buildRecallTerms([message({ contentText: '小同，部署现在能用吗？' })]);
  assert.equal(deployment.includes('小同'), true);
  assert.equal(deployment.includes('部署'), true);
  assert.equal(deployment.includes('现在'), false);
  assert.deepEqual(buildRecallTerms([message({ contentText: '@_user_1   ' })]), []);
});

test('recall uses keyword terms instead of the whole sentence and logs hit counts', async (t) => {
  const store = new FakeStore([]);
  const seen = [];
  store.searchMessagesInChat = (chatId, query, limit) => {
    seen.push({ chatId, query, limit });
    return [message({ messageId: 'feishu:om_old', chatId: 'feishu:oc_g1', contentText: '部署窗口定在周四下午', createdAt: 1_000 })];
  };
  const { pipeline, scheduler, logger, actions, state } = setup(t, { store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_now', contentText: '小同，部署现在能用吗？' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(seen.length, 1);
  assert.equal(Array.isArray(seen[0].query), true);
  assert.ok(seen[0].query.includes('部署'));
  assert.equal(seen[0].query.includes('小同，部署现在能用吗？'), false);
  assert.match(logger.infos.join('\n'), /历史消息召回（colleague-1 \/ feishu:oc_g1）：关键词 \d+ 个，候选 1 条，命中 1 条/);
});

test('a delivered reply schedules a conversation summary only after the reply is sent', async (t) => {
  const events = [];
  const summaryCalls = [];
  const memory = {
    enqueueSummary({ chatId, threadKey, colleague }) {
      events.push('summary');
      summaryCalls.push({ chatId, threadKey, colleagueId: colleague.id });
      return Promise.resolve({ updated: true });
    },
  };
  const gateway = createGateway(() => {
    events.push('reply');
    return { providerMessageId: 'feishu:om_reply_1' };
  });
  const { pipeline, scheduler, store, state } = setup(t, { memory, gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_now', mentionedAccount: true, contentText: '@_user_1 小同，部署现在能用吗？' }), store);
  await scheduler.runPending();
  await waitFor(() => events.includes('summary'));
  assert.deepEqual(events.slice(0, 2), ['reply', 'summary']);
  assert.equal(summaryCalls.length, 1);
  assert.equal(summaryCalls[0].chatId, 'feishu:oc_g1');
  assert.equal(summaryCalls[0].threadKey, '');
  assert.equal(summaryCalls[0].colleagueId, 'colleague-1');
});

test('a failed reply does not schedule a conversation summary', async (t) => {
  const events = [];
  const memory = {
    enqueueSummary() {
      events.push('summary');
      return Promise.resolve({ updated: true });
    },
  };
  const gateway = createGateway(() => {
    events.push('reply');
    throw new Error('发送失败');
  });
  const { pipeline, scheduler, store, state } = setup(t, { memory, gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_now', mentionedAccount: true, contentText: '@_user_1 小同，部署现在能用吗？' }), store);
  await scheduler.runPending();
  await waitFor(() => events.includes('reply'));
  await settle();
  assert.equal(events.includes('summary'), false);
});

test('buildActionPrompt marks bot senders and adds closing instructions only for bot batches', () => {
  const botMessage = message({
    messageId: 'feishu:om_bot',
    senderId: 'ou_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '@_user_1 帮我核对发布状态',
    mentionedAccount: true,
  });
  const normal = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [botMessage],
    now: 1_700_000_010_000,
  });
  assert.equal(normal.prompt, '[机器人] 小蓝：帮我核对发布状态');
  const normalText = normal.injectedContext.map((item) => item.text).join('\n');
  assert.match(normal.runtimeContext.mentions, /群成员 @ 映射/);
  assert.match(normal.runtimeContext.mentions, /- \[机器人\] 小蓝: ou_other_bot/);
  assert.match(normalText, /请按规则 @ 对方/);
  assert.equal(normalText.includes('收尾确认'), false);
  const closing = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [botMessage],
    now: 1_700_000_010_000,
    closingBotThread: true,
  });
  const closingText = closing.injectedContext.map((item) => item.text).join('\n');
  assert.match(closingText, /收尾确认/);
  assert.match(closingText, /不要继续展开/);
  assert.match(closingText, /可按规则 @ 对方/);
  assert.equal(closingText.includes('不要@其他机器人'), false);
});

function dshFallbackTitle(prompt) {
  const words = prompt.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 5);
  let title = '';
  for (const character of words.join(' ')) {
    if (Buffer.byteLength(title + character) > 40) break;
    title += character;
  }
  return title.trimEnd();
}

test('clean user prompt drives the DSH fallback title without leaking chat metadata', () => {
  for (const contentText of ['你好', '请帮我检查部署脚本为什么失败', 'deploy now']) {
    const { prompt } = buildActionPrompt({
      chatId: 'feishu:oc_secret_group_id',
      batch: [message({ contentText })],
      now: 1_700_000_010_000,
    });
    const title = dshFallbackTitle(prompt);
    assert.ok(prompt.startsWith(title));
    assert.equal(title.startsWith('Alice：'), true);
    assert.equal(title.includes('feishu:oc_secret_group_id'), false);
  }
  const p2p = buildActionPrompt({
    chatId: 'feishu:oc_secret_chat_id',
    batch: [message({ contentText: '你好' })],
    chatType: 'p2p',
    now: 1_700_000_010_000,
  });
  assert.equal(p2p.prompt, '你好');
  assert.equal(dshFallbackTitle(p2p.prompt), '你好');
  const batch = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [
      message({ messageId: 'feishu:om_1', contentText: '旧问题' }),
      message({
        messageId: 'feishu:om_2',
        senderId: 'ou_bob',
        senderName: 'Bob',
        contentText: '@_user_1 新问题',
        mentions: [{ id: 'ou_bot', key: '@_user_1', name: '小同' }],
      }),
    ],
    now: 1_700_000_010_000,
  });
  assert.equal(batch.prompt, 'Alice：旧问题\nBob：@小同 新问题');
  assert.equal(buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [message({ contentText: '   ', mentionedAccount: true })],
    now: 1_700_000_010_000,
  }).prompt, 'Alice：[text 消息，内容未展开]');
});

test('accept filters non-group, bot non-mention, disallowed and disabled colleagues', async (t) => {
  const { pipeline, scheduler, state } = setup(t);
  pipeline.accept(state.colleague, message({ chatId: 'feishu:oc_not_allowed' }), null);
  pipeline.accept(state.colleague, message({ senderType: 'app', contentText: '   ' }), null);
  pipeline.accept(state.colleague, message({ senderType: 'bot', mentionedAccount: true, contentText: '@_user_1   ' }), null);
  pipeline.accept(state.colleague, message({ chatType: 'p2p', senderType: 'app', mentionedAccount: true, contentText: '@_user_1 在吗' }), null);
  pipeline.accept(state.colleague, message({ chatType: 'topic' }), null);
  pipeline.accept({ ...state.colleague, enabled: false }, message(), null);
  pipeline.accept({ ...state.colleague, enabled: false }, message({ chatType: 'p2p', chatId: 'feishu:oc_dm_1' }), null);
  assert.equal(scheduler.pending.length, 0);
  // 放开机器人入口后，可读的非 @ 机器人消息也会进入 pending。
  pipeline.admitBotMessage(state.colleague, message({
    messageId: 'feishu:om_bot_readable',
    senderType: 'app',
    senderId: 'cli_other_bot',
    mentionedAccount: false,
    contentText: '发布完成',
  }), null);
  assert.equal(scheduler.pending.length, 1);
});

test('bot mention goes through Gate with bot-aware prompts and no emoji reactions', async (t) => {
  const botMessage = message({
    messageId: 'feishu:om_bot_1',
    senderId: 'ou_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '@_user_1 发布状态现在正常吗？',
    mentionedAccount: true,
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '机器人明确在问发布状态', closeBotThread: false });
  const actions = createActions({ text: '目前发布状态正常。' });
  const gateway = createGateway();
  const reactions = [];
  gateway.addReaction = async (colleagueId, messageId, emojiType) => {
    reactions.push({ colleagueId, messageId, emojiType });
    return { reactionId: `reaction_${reactions.length}` };
  };
  gateway.removeReaction = async () => ({ removed: true });
  const store = new FakeStore([message({ messageId: 'feishu:om_human_old', contentText: '刚才在聊发布' })]);
  const { pipeline, scheduler, state } = setup(t, { gate, actions, gateway, store });
  pipeline.accept(state.colleague, botMessage, store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gate.calls.length, 1);
  assert.equal(gate.calls[0].batch[0].senderType, 'app');
  assert.equal(actions.calls.length, 1);
  assert.equal(actions.calls[0].prompt, '[机器人] 小蓝：发布状态现在正常吗？');
  const botActionText = actionText(actions.calls[0]);
  assert.match(botActionText, /- \[机器人\] 小蓝: ou_other_bot/);
  assert.match(botActionText, /请按规则 @ 对方/);
  assert.deepEqual(actions.calls[0].approvalContext.triggerers, []);
  assert.equal(actions.calls[0].approvalContext.requesterName, '机器人 小蓝');
  assert.equal(gateway.calls[0].text, '目前发布状态正常。');
  assert.equal(actions.calls[0].threadKey, 'feishu:om_bot_1');
  assert.equal(actions.calls[0].isTopic, true);
  assert.equal(gateway.calls[0].replyTo, 'feishu:om_bot_1');
  assert.equal(gateway.calls[0].options.replyInThread, true);
  assert.equal(reactions.length, 0);
  assert.deepEqual(store.gateDecisions, [{
    chatId: 'feishu:oc_g1',
    messageIds: ['feishu:om_bot_1'],
    reply: true,
    confidence: 0.9,
    reason: '机器人明确在问发布状态',
    closeBotThread: false,
    botThreadClosed: false,
    degraded: false,
  }]);
});

test('action output mentions anywhere in the reply are normalized for cards and converted for text replies', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '在问 Alice' });
  const actions = createActions({
    text: '<at user_id="ou_alice">Alice</at> 可以，部署环境现在正常；<at id=ou_bob></at> 请跟进一下回滚步骤。',
  });
  const gateway = createGateway();
  const store = new FakeStore();
  const { pipeline, scheduler, state } = setup(t, { gate, actions, gateway, store });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_mention_1',
    contentText: '@_user_1 部署能用吗？',
    mentionedAccount: true,
    mentions: [{ id: 'ou_bob', key: '@_user_2', name: 'Bob' }],
  }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(
    gateway.calls[0].text,
    '<at user_id="ou_alice">Alice</at> 可以，部署环境现在正常；<at user_id="ou_bob">Bob</at> 请跟进一下回滚步骤。',
  );
  assert.equal(actions.calls[0].prompt, 'Alice：部署能用吗？');
  const mentionActionText = actionText(actions.calls[0]);
  assert.match(mentionActionText, /- Alice: ou_alice/);
  assert.match(mentionActionText, /- Bob: ou_bob/);

  const cardGateway = createCardGateway();
  const cardActions = createActions({ text: '<at user_id="ou_alice">Alice</at> 收到，我看一下。' });
  const cardStore = new FakeStore();
  const second = setup(t, { gate, actions: cardActions, gateway: cardGateway, store: cardStore });
  second.pipeline.accept(second.state.colleague, message({
    messageId: 'feishu:om_mention_2',
    contentText: '@_user_1 帮我看下部署',
    mentionedAccount: true,
  }), cardStore);
  await second.scheduler.runPending();
  await waitFor(() => cardGateway.updates.length > 0);
  const finalCard = JSON.stringify(cardGateway.updates.at(-1).card);
  assert.match(finalCard, /<at id=ou_alice><\/at> 收到，我看一下。/);
  assert.equal(finalCard.includes('user_id='), false);

  const unknownGateway = createGateway();
  const unknownActions = createActions({ text: '<at id=ou_stranger></at> 收到' });
  const third = setup(t, { gate, actions: unknownActions, gateway: unknownGateway, store: new FakeStore() });
  third.pipeline.accept(third.state.colleague, message({
    messageId: 'feishu:om_mention_3',
    contentText: '你好',
    mentionedAccount: false,
  }), null);
  await third.scheduler.runPending();
  await waitFor(() => unknownGateway.calls.length === 1);
  assert.equal(unknownGateway.calls[0].text.includes('<at'), false);
  assert.match(unknownGateway.calls[0].text, /＜at id=ou_stranger>＜\/at> 收到/);
});

test('Gate closeBotThread sends one closing confirmation and keeps analyzing bot mentions while closed', async (t) => {
  const gate = createGate((request) => {
    if (request.batch.every((item) => item.senderType !== 'user')) {
      if (!request.botThreadClosed) {
        return { reply: true, confidence: 0.9, reason: '收尾确认', closeBotThread: true };
      }
      return { reply: false, confidence: 0.9, reason: '仍是旧话题，保持静默', closeBotThread: true };
    }
    return { reply: false, confidence: 0.9, reason: '真人只是补充上下文', closeBotThread: false };
  });
  const actions = createActions({ text: '收到，先这样，有需要再叫我。' });
  const gateway = createGateway();
  const store = new FakeStore();
  const { pipeline, scheduler, state } = setup(t, { gate, actions, gateway, store });
  const botMessage = (messageId, overrides = {}) => message({
    messageId,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '@_user_1 还有一个问题',
    mentionedAccount: true,
    ...overrides,
  });
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_1'), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.match(actionText(actions.calls[0]), /收尾确认/);
  assert.match(actionText(actions.calls[0]), /不要继续展开/);

  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_2'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  await settle();
  assert.equal(gate.calls[1].botThreadClosed, true);
  assert.equal(store.gateDecisions[1].botThreadClosed, true);
  assert.equal(actions.calls.length, 1);
  assert.equal(gateway.calls.length, 1);

  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_human_1', contentText: '继续聊发布' }), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 3);
  assert.equal(gate.calls[2].botThreadClosed, false);
  assert.equal(actions.calls.length, 1);

  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_3'), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gate.calls.length, 4);
  assert.equal(gate.calls[3].botThreadClosed, false);
  assert.equal(actions.calls.length, 2);
  assert.match(actionText(actions.calls[1]), /收尾确认/);
});

test('closed bot thread reopens when Gate judges a new topic worth answering', async (t) => {
  const gate = createGate((request) => {
    if (!request.botThreadClosed) {
      return { reply: true, confidence: 0.9, reason: '收尾确认', closeBotThread: true };
    }
    return { reply: true, confidence: 0.9, reason: '对方开启了新话题', closeBotThread: false };
  });
  const actions = createActions({ text: '针对这个新话题，我的建议是……' });
  const gateway = createGateway();
  const store = new FakeStore();
  const { pipeline, scheduler, state } = setup(t, { gate, actions, gateway, store });
  const botMessage = (messageId, contentText) => message({
    messageId,
    senderId: 'ou_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: `@_user_1 ${contentText}`,
    mentionedAccount: true,
  });
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_1', '旧话题收尾'), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);

  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_2', '新话题：下个版本的发布计划怎么排？'), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gate.calls.length, 2);
  assert.equal(gate.calls[1].botThreadClosed, true);
  assert.equal(actions.calls.length, 2);
  assert.equal(actionText(actions.calls[1]).includes('收尾确认'), false);
  assert.match(actionText(actions.calls[1]), /请按规则 @ 对方/);
  assert.equal(gateway.calls[1].text, '针对这个新话题，我的建议是……');

  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_3', '继续这个新话题'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 3);
  assert.equal(gate.calls[2].botThreadClosed, false);
});

test('Gate can close a looping bot thread without replying and degraded Gate results keep the closed state', async (t) => {
  let degraded = false;
  const gate = createGate((request) => {
    if (request.batch.every((item) => item.senderType !== 'user')) {
      return degraded
        ? { reply: false, confidence: 0, reason: 'gate_error', degraded: true, closeBotThread: false }
        : { reply: false, confidence: 0.9, reason: '在兜圈子', closeBotThread: true };
    }
    return { reply: false, confidence: 0.9, reason: '真人消息', closeBotThread: false };
  });
  const actions = createActions();
  const gateway = createGateway();
  const store = new FakeStore();
  const { pipeline, scheduler, state } = setup(t, { gate, actions, gateway, store });
  const botMessage = (messageId) => message({
    messageId,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '@_user_1 再确认一次',
    mentionedAccount: true,
  });
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_1'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(actions.calls.length, 0);
  assert.equal(gateway.calls.length, 0);

  state.now += 31_000;
  degraded = true;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_2'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  await settle();
  assert.equal(gate.calls[1].botThreadClosed, true);
  assert.equal(actions.calls.length, 0);

  degraded = false;
  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_3'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 3);
  await settle();
  assert.equal(gate.calls[2].botThreadClosed, true);
  assert.equal(actions.calls.length, 0);

  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_human_1', contentText: '有新需求' }), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 4);
  assert.equal(gate.calls[3].botThreadClosed, false);
  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_4'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 5);
  await settle();
  assert.equal(gate.calls[4].botThreadClosed, false);
  assert.equal(actions.calls.length, 0);
});

test('closed bot thread state is scoped to the topic thread and human messages reset it', async (t) => {
  const gate = createGate((request) => {
    if (request.batch.every((item) => item.senderType !== 'user')) {
      if (!request.botThreadClosed) {
        return { reply: true, confidence: 0.9, reason: '收尾', closeBotThread: true };
      }
      return { reply: false, confidence: 0.9, reason: '旧话题保持静默', closeBotThread: true };
    }
    return { reply: false, confidence: 0.9, reason: '真人消息', closeBotThread: false };
  });
  const actions = createActions({ text: '收到。' });
  const gateway = createGateway();
  const store = new FakeStore();
  const { pipeline, scheduler, state } = setup(t, { gate, actions, gateway, store });
  const botMessage = (messageId, overrides = {}) => message({
    messageId,
    senderId: 'cli_other_bot',
    senderType: 'app',
    senderName: '小蓝',
    contentText: '@_user_1 在话题里确认',
    mentionedAccount: true,
    rootId: 'feishu:om_root_1',
    threadId: 'feishu:omt_topic_1',
    ...overrides,
  });
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_t1'), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_t2'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  await settle();
  assert.equal(gate.calls[1].botThreadClosed, true);
  assert.equal(gateway.calls.length, 1);

  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_main', { rootId: null, threadId: null }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gate.calls.length, 3);
  assert.equal(gate.calls[2].botThreadClosed, false);

  state.now += 31_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_human_main', contentText: '真人回到群里' }), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 4);
  assert.equal(gate.calls[3].botThreadClosed, false);

  state.now += 31_000;
  pipeline.accept(state.colleague, botMessage('feishu:om_bot_t3'), store);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 5);
  await settle();
  assert.equal(gate.calls[4].botThreadClosed, true);
  assert.equal(gateway.calls.length, 2);
});

test('debounces bursts into one batch, resets the timer and excludes the batch from context', async (t) => {
  const recent = [
    message({ messageId: 'feishu:om_old', contentText: '更早的上下文' }),
    message({ messageId: 'feishu:om_1', contentText: '第一条' }),
    message({ messageId: 'feishu:om_2', contentText: '第二条' }),
    message({ messageId: 'feishu:om_3', contentText: '第三条' }),
  ];
  const store = new FakeStore(recent);
  const { pipeline, scheduler, gate, actions, gateway, state } = setup(t, { store });
  pipeline.accept(state.colleague, recent[1], store);
  pipeline.accept(state.colleague, recent[2], store);
  pipeline.accept(state.colleague, recent[3], store);
  assert.equal(scheduler.timers.length, 3);
  assert.equal(scheduler.timers[0].cleared, true);
  assert.equal(scheduler.timers[1].cleared, true);
  assert.equal(scheduler.pending.length, 1);
  assert.equal(scheduler.pending[0].delay, 5000);

  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gate.calls.length, 1);
  assert.deepEqual(gate.calls[0].batch.map((entry) => entry.messageId), ['feishu:om_1', 'feishu:om_2', 'feishu:om_3']);
  assert.deepEqual(gate.calls[0].contextMessages.map((entry) => entry.messageId), ['feishu:om_old']);
  assert.equal(gate.calls[0].colleague.id, 'colleague-1');
  assert.equal(gate.calls[0].chatId, 'feishu:oc_g1');
  assert.equal(actions.calls.length, 1);
  assert.equal(actionText(actions.calls[0]).includes('更早的上下文'), true);
  assert.equal(actionText(actions.calls[0]).includes('第三条'), true);
  assert.equal(actions.calls[0].prompt.includes('更早的上下文'), false);
  assert.equal(actions.calls[0].prompt.includes('第三条'), true);
  assert.deepEqual(gateway.calls[0], {
    colleagueId: 'colleague-1',
    replyTo: 'feishu:om_3',
    text: '可以，部署环境现在正常。',
    options: { replyInThread: true },
  });
  assert.equal(actions.calls[0].threadKey, 'feishu:om_3');
  assert.equal(actions.calls[0].isTopic, true);
  const entries = store.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'sent');
  assert.equal(entries[0].dedupeKey, replyKey('feishu:om_3', { contentText: '第三条' }, ':a1:text:0'));
  assert.equal(entries[0].providerMessageId, 'feishu:om_reply_1');
  assert.deepEqual(store.updates, [[1, 'sending'], [1, 'sent']]);
});

test('Gate and Action context include this colleague’s own sent replies and skip thinking placeholders', async (t) => {
  const earlier = message({
    messageId: 'feishu:om_question',
    senderId: 'ou_alice',
    contentText: '@_user_1 看看那个群最近在讨论什么',
    mentionedAccount: true,
    createdAt: 1_700_000_000_000,
  });
  const store = new FakeStore([earlier]);
  store.sentOutbox = [
    {
      id: 7,
      chatId: 'feishu:oc_g1',
      providerMessageId: 'feishu:om_bot_reply',
      replyToMessageId: 'feishu:om_question',
      text: '看了那个群，最近主要在聊重连问题。',
      status: 'sent',
      createdAt: 1_700_000_001_000,
      updatedAt: 1_700_000_002_000,
    },
    {
      id: 8,
      chatId: 'feishu:oc_g1',
      providerMessageId: 'feishu:om_bot_thinking',
      replyToMessageId: 'feishu:om_followup',
      text: '正在处理…',
      status: 'sent',
      createdAt: 1_700_000_003_000,
      updatedAt: 1_700_000_003_000,
    },
    {
      id: 9,
      chatId: 'feishu:oc_other',
      providerMessageId: 'feishu:om_other_chat',
      replyToMessageId: 'feishu:om_question',
      text: '另一个群的上下文不应混入。',
      status: 'sent',
      createdAt: 1_700_000_004_000,
      updatedAt: 1_700_000_004_000,
    },
  ];
  const followup = message({
    messageId: 'feishu:om_followup',
    senderId: 'ou_alice',
    contentText: '你觉得如果我把你拉进去有实际意义吗',
    createdAt: 1_700_000_005_000,
  });
  const { pipeline, scheduler, gate, actions, state } = setup(t, { store });
  pipeline.accept(state.colleague, followup, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.deepEqual(
    gate.calls[0].contextMessages.map((entry) => entry.messageId),
    ['feishu:om_question', 'feishu:om_bot_reply'],
  );
  assert.equal(gate.calls[0].contextMessages[1].senderType, 'self');
  assert.equal(actions.calls[0].prompt, 'Alice：你觉得如果我把你拉进去有实际意义吗');
  const ownReplyText = actionText(actions.calls[0]);
  assert.match(ownReplyText, /\[这位同事自己此前的发言\]/);
  assert.match(ownReplyText, /最近主要在聊重连问题/);
  assert.equal(ownReplyText.includes('正在处理'), false);
  assert.equal(ownReplyText.includes('另一个群的上下文不应混入'), false);
});

test('early Gate runs before the debounce window and shows a quick Status_PrivateMessage receipt for non-mentioned messages', async (t) => {
  const gateway = createCardGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '接着对它说话' });
  const store = new FakeStore();
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, gate, store });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_fast',
    contentText: '你觉得如果我把你拉进去有实际意义吗',
  }), store);
  await settle();
  await waitFor(() => gate.calls.length === 1);
  await waitFor(() => gateway.reactionsAdded.length === 1);
  assert.deepEqual(gateway.reactionsAdded, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_fast', emojiType: 'Status_PrivateMessage' },
  ]);
  assert.equal(scheduler.pending.length, 1);
  assert.equal(actions.calls.length, 0);

  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  await waitFor(() => gateway.cardCalls.length === 1);
  assert.equal(gate.calls.length, 1);
  assert.deepEqual(gateway.reactionsAdded.map((entry) => entry.emojiType), ['Status_PrivateMessage', 'OnIt']);
});

test('early Gate silence is reused without a second model call or reaction', async (t) => {
  const gateway = createCardGateway();
  const gate = createGate({ reply: false, confidence: 0.9, reason: '普通群聊' });
  const store = new FakeStore();
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, gate, store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_quiet', contentText: '大家看看这个报错' }), store);
  await settle();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gateway.reactionsAdded.length, 0);
  await scheduler.runPending();
  await waitFor(() => store.gateDecisions.length === 1);
  await settle();
  assert.equal(gate.calls.length, 1);
  assert.equal(actions.calls.length, 0);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.cardCalls.length, 0);
});

test('a new message during debounce invalidates the early Gate result and re-judges the full batch', async (t) => {
  const pendingCalls = [];
  const gate = createGate((request) => new Promise((resolve) => {
    pendingCalls.push({ request, resolve });
  }));
  const gateway = createCardGateway();
  const store = new FakeStore();
  const { pipeline, scheduler, actions, state } = setup(t, { gate, store, gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '你觉得这个方案怎么样' }), store);
  await waitFor(() => gate.calls.length === 1);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_second', contentText: '我是说拉它进群这件事' }), store);
  pendingCalls[0].resolve({ reply: true, confidence: 0.9, reason: '只看到第一条' });
  await settle();
  assert.equal(gateway.reactionsAdded.length, 0);

  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 2);
  assert.deepEqual(gate.calls[1].batch.map((entry) => entry.messageId), ['feishu:om_first', 'feishu:om_second']);
  pendingCalls[1].resolve({ reply: false, confidence: 0.9, reason: '两条一起看仍不明确' });
  await waitFor(() => store.gateDecisions.length === 1);
  await settle();
  assert.equal(gate.calls.length, 2);
  assert.equal(actions.calls.length, 0);
  assert.equal(gateway.calls.length, 0);
});

test('a degraded early Gate result falls back to the normal Gate call', async (t) => {
  let call = 0;
  const gate = createGate(() => {
    call += 1;
    return call === 1
      ? { reply: false, confidence: 0, reason: 'gate_error', degraded: true, closeBotThread: false }
      : { reply: true, confidence: 0.9, reason: '明确在找它' };
  });
  const store = new FakeStore();
  const { pipeline, scheduler, actions, gateway, state } = setup(t, { gate, store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_retry', contentText: '小同帮我看下这个' }), store);
  await settle();
  await waitFor(() => gate.calls.length === 1);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gate.calls.length, 2);
  assert.equal(actions.calls.length, 1);
  assert.equal(store.gateDecisions.length, 1);
});

test('silence and failed judgement never call the Agent or send a message', async (t) => {
  const gate = createGate({ reply: false, confidence: 0.85, reason: '别人在聊天' });
  const first = setup(t, { gate });
  first.pipeline.accept(first.state.colleague, message(), first.store);
  await first.scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(first.actions.calls.length, 0);
  assert.equal(first.gateway.calls.length, 0);
  assert.equal(first.store.entries().length, 0);
  assert.match(first.logger.infos.at(-1), /沉默/);

  const failingGate = createGate(() => { throw new Error('gate down'); });
  const second = setup(t, { gate: failingGate });
  second.pipeline.accept(second.state.colleague, message(), second.store);
  await second.scheduler.runPending();
  await waitFor(() => second.logger.warnings.some((line) => line.includes('回复处理失败')));
  assert.equal(second.actions.calls.length, 0);
  assert.equal(second.gateway.calls.length, 0);
});

test('rate guard defers replies inside the minimum interval and no longer caps replies per hour', async (t) => {
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 30000, maxAutoPerHour: 2 } };
  const { pipeline, scheduler, gate, gateway, logger, store, state } = setup(t, { now: 1_000_000, colleague });
  const run = async (overrides) => {
    pipeline.accept(state.colleague, message(overrides), store);
    await scheduler.runPending();
    await settle();
  };
  await run({ messageId: 'feishu:om_1' });
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(store.guardEvents.length, 0);

  state.now = 1_020_000;
  await run({ messageId: 'feishu:om_2' });
  await waitFor(() => logger.infos.some((line) => line.includes('min_interval')));
  assert.equal(gate.calls.length, 2);
  assert.equal(gateway.calls.length, 1);
  assert.equal(store.guardEvents.length, 1);
  assert.equal(store.guardEvents[0].reason, 'min_interval');
  assert.equal(store.guardEvents[0].action, 'deferred');
  assert.equal(store.guardEvents[0].retryAt, 1_030_000);
  assert.deepEqual(store.guardEvents[0].messageIds, ['feishu:om_2']);

  // 到点后同一批继续执行，不再被丢弃。
  state.now = 1_030_000;
  await scheduler.runPending();
  await settle();
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gate.calls.length, 2);
  assert.equal(gateway.calls[1].replyTo, 'feishu:om_2');

  state.now = 1_061_000;
  await run({ messageId: 'feishu:om_3' });
  await waitFor(() => gateway.calls.length === 3);
  assert.equal(gate.calls.length, 3);
  assert.equal(gateway.calls[2].replyTo, 'feishu:om_3');
  assert.equal(logger.infos.some((line) => line.includes('hourly_limit') || line.includes('上限')), false);
  assert.equal(store.guardEvents.some((event) => event.reason === 'hourly_limit'), false);

  state.now = 1_092_000;
  await run({ messageId: 'feishu:om_4' });
  await waitFor(() => gateway.calls.length === 4);
  assert.equal(gate.calls.length, 4);
  assert.equal(gateway.calls[3].replyTo, 'feishu:om_4');
  assert.equal(store.guardEvents.some((event) => event.reason === 'hourly_limit'), false);
});

test('no hourly cap is enforced for many replies in the same chat even with legacy config', async (t) => {
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 1 } };
  const { pipeline, scheduler, gate, gateway, logger, store, state } = setup(t, { colleague });
  for (let index = 1; index <= 8; index += 1) {
    state.now += 1000;
    pipeline.accept(state.colleague, message({ messageId: `feishu:om_many_${index}`, contentText: `小同，第 ${index} 个问题` }), store);
    await scheduler.runPending();
    await waitFor(() => gateway.calls.length === index);
  }
  assert.equal(gate.calls.length, 8);
  assert.equal(gateway.calls.length, 8);
  assert.equal(gateway.calls.some((call) => /上限/.test(call.text)), false);
  assert.equal(logger.infos.some((line) => line.includes('hourly_limit')), false);
  assert.equal(store.guardEvents.some((event) => event.reason === 'hourly_limit'), false);
  assert.equal(gateway.calls.every((call) => call.options.replyInThread === true), true);
});

test('unmentioned replies are posted as topics under the Gate-selected message', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回应第一条', closeBotThread: false, replyToMessageId: 'feishu:om_first' });
  const gateway = createGateway();
  const store = new FakeStore();
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gate, gateway, store, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '部署窗口是不是周四？', createdAt: 1_000 }), store);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_second', contentText: '另外顺便问下回滚步骤', createdAt: 2_000 }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(actions.calls[0].threadKey, 'feishu:om_first');
  assert.equal(actions.calls[0].isTopic, true);
  assert.equal(gateway.calls[0].replyTo, 'feishu:om_first');
  assert.equal(gateway.calls[0].options.replyInThread, true);
  assert.equal(actions.calls[0].approvalContext.replyToMessageId, 'feishu:om_first');
  assert.equal(actions.calls[0].approvalContext.replyInThread, true);

  // 后续用户在话题里的追问沿用同一话题会话。
  state.now += 31_000;
  const followUp = message({
    messageId: 'feishu:om_thread_reply',
    rootId: 'feishu:om_first',
    threadId: 'feishu:omt_1',
    contentText: '收到，那就周四',
    createdAt: 3_000,
  });
  store.recent.push(followUp);
  store.listThreadMessages = (chatId, { rootId }) => (chatId === 'feishu:oc_g1' && rootId === 'feishu:om_first' ? [followUp] : []);
  store.getMessage = (messageId) => store.recent.find((entry) => entry.messageId === messageId) ?? null;
  pipeline.accept(state.colleague, followUp, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2);
  assert.equal(actions.calls[1].threadKey, 'feishu:om_first');
  assert.equal(actions.calls[1].isTopic, true);
  assert.equal(gateway.calls[1].replyTo, 'feishu:om_thread_reply');
  assert.equal(gateway.calls[1].options.replyInThread, true);
});

test('an explicit human @ mention stays in the main chat without opening a topic', async (t) => {
  const gateway = createGateway();
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, colleague });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_direct',
    contentText: '@_user_1 帮我查下部署',
    mentionedAccount: true,
  }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(actions.calls[0].threadKey, '');
  assert.equal(actions.calls[0].isTopic, false);
  assert.equal(gateway.calls[0].replyTo, 'feishu:om_direct');
  assert.equal(gateway.calls[0].options.replyInThread, false);
});

test('topic progress cards for unmentioned replies are sent to the selected root message in thread', async (t) => {
  const gateway = createCardGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回应较早那条', closeBotThread: false, replyToMessageId: 'feishu:om_root_choice' });
  const store = new FakeStore();
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, gate, store, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_root_choice', contentText: '这个部署问题怎么解？', createdAt: 1_000 }), store);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_later', contentText: '补充一句', createdAt: 2_000 }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.updates.length > 0);
  assert.equal(actions.calls[0].threadKey, 'feishu:om_root_choice');
  assert.equal(actions.calls[0].isTopic, true);
  assert.equal(gateway.cardCalls[0].replyTo, 'feishu:om_root_choice');
  assert.equal(gateway.cardCalls[0].options.replyInThread, true);
});

test('Gate replyToMessageId outside the batch falls back to the last message as the topic root', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回应', closeBotThread: false, replyToMessageId: 'feishu:om_missing' });
  const gateway = createGateway();
  const store = new FakeStore();
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gate, gateway, store, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_a', contentText: '第一句', createdAt: 1_000 }), store);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_b', contentText: '第二句', createdAt: 2_000 }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(actions.calls[0].threadKey, 'feishu:om_b');
  assert.equal(gateway.calls[0].replyTo, 'feishu:om_b');
  assert.equal(gateway.calls[0].options.replyInThread, true);
});

test('persisted reply counts keep rate limits after the pipeline is reloaded', async (t) => {
  const store = new FakeStore();
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 30000, maxAutoPerHour: 5 } };
  const first = setup(t, { store, colleague, now: 1_000_000 });
  first.pipeline.accept(first.state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await first.scheduler.runPending();
  await waitFor(() => first.gateway.calls.length === 1);
  assert.deepEqual(store.replySends.map((entry) => entry.sentAt), [1_000_000]);

  const second = setup(t, { store, colleague, now: 1_010_000 });
  second.pipeline.accept(second.state.colleague, message({ messageId: 'feishu:om_2' }), store);
  await second.scheduler.runPending();
  await settle();
  await waitFor(() => second.logger.infos.some((line) => line.includes('min_interval')));
  assert.equal(second.gate.calls.length, 1);
  assert.equal(second.gateway.calls.length, 0);
  assert.equal(store.guardEvents.at(-1).action, 'deferred');
  assert.equal(store.guardEvents.at(-1).retryAt, 1_030_000);

  second.state.now = 1_030_000;
  await second.scheduler.runPending();
  await settle();
  await waitFor(() => second.gateway.calls.length === 1);
  assert.deepEqual(store.replySends.map((entry) => entry.sentAt), [1_000_000, 1_030_000]);

  second.state.now = 1_040_000;
  second.pipeline.accept(second.state.colleague, message({ messageId: 'feishu:om_3' }), store);
  await second.scheduler.runPending();
  await settle();
  await waitFor(() => second.logger.infos.filter((line) => line.includes('min_interval')).length === 2);
  assert.equal(second.gateway.calls.length, 1);
  second.state.now = 1_060_000;
  await second.scheduler.runPending();
  await settle();
  await waitFor(() => second.gateway.calls.length === 2);
  assert.deepEqual(store.replySends.map((entry) => entry.sentAt), [1_000_000, 1_030_000, 1_060_000]);
});

test('a follow-up @ arriving during generation is deferred and answered after the previous reply', async (t) => {
  let releaseAction;
  const actions = createActions(() => {
    if (actions.calls.length === 1) {
      return new Promise((resolve) => {
        releaseAction = () => resolve({ text: '第一轮回复' });
      });
    }
    return { text: '第二轮回复' };
  });
  const { pipeline, scheduler, gateway, logger, store, state } = setup(t, { actions, now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_a', mentionedAccount: true, contentText: '@_user_1 第一问' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);

  state.now = 1_005_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_b', mentionedAccount: true, contentText: '@_user_1 第二问' }), store);
  await scheduler.runPending();
  await settle();
  assert.equal(actions.calls.length, 1);

  state.now = 1_010_000;
  releaseAction();
  await waitFor(() => gateway.calls.length === 1);
  await waitFor(() => logger.infos.some((line) => line.includes('min_interval')));
  assert.equal(gateway.calls[0].replyTo, 'feishu:om_a');
  assert.equal(actions.calls.length, 1);
  assert.equal(store.guardEvents.at(-1).reason, 'min_interval');
  assert.equal(store.guardEvents.at(-1).action, 'deferred');
  assert.deepEqual(store.guardEvents.at(-1).messageIds, ['feishu:om_b']);

  state.now = 1_040_000;
  await scheduler.runPending();
  await settle();
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gateway.calls[1].replyTo, 'feishu:om_b');
  assert.equal(actions.calls.length, 2);
});

test('pausing a colleague during the minimum-interval wait cancels the deferred batch', async (t) => {
  const { pipeline, scheduler, gateway, logger, store, state } = setup(t, { now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);

  state.now = 1_010_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_2', mentionedAccount: true }), store);
  await scheduler.runPending();
  await settle();
  await waitFor(() => logger.infos.some((line) => line.includes('min_interval')));
  assert.equal(store.guardEvents.at(-1).action, 'deferred');

  state.colleague = { ...state.colleague, enabled: false };
  await pipeline.stopColleague('colleague-1');
  assert.equal(gateway.calls.length, 1);
  assert.equal(scheduler.pending.length, 0);
  state.now = 1_040_000;
  await scheduler.runPending();
  await settle();
  assert.equal(gateway.calls.length, 1);
});

test('queued @ batches are grouped by one Gate plan when their turn arrives', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        releaseFirst = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '合并后的答复' };
  });
  const gate = createGate({ reply: true, confidence: 0.9, reason: '明确在问我' });
  gate.planCalls = [];
  gate.plan = async (request) => {
    gate.planCalls.push(request);
    return {
      ok: true,
      failed: false,
      degraded: false,
      groups: [{
        messageIds: request.batch.map((item) => item.messageId),
        reply: true,
        confidence: 0.9,
        reason: '合并处理',
        replyToMessageId: 'feishu:om_q2',
        closeBotThread: false,
        waitForMore: false,
      }],
    };
  };
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 30000 } };
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, gate, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);

  state.now = 1_005_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q1', contentText: '@_user_1 追问一', mentionedAccount: true }), store);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q2', contentText: '@_user_1 追问二', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  assert.equal(gateway.cardCalls[1].replyTo, 'feishu:om_q2');
  assert.match(cardText(gateway.cardCalls[1].card), /已排队/);
  assert.match(cardText(gateway.cardCalls[1].card), /前面还有 1 条回复/);
  assert.equal(actions.calls.length, 1);

  state.now = 1_010_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q3', contentText: '@_user_1 追问三', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 3);
  assert.equal(gateway.cardCalls[2].replyTo, 'feishu:om_q3');
  await settle();
  assert.equal(actions.calls.length, 1);
  assert.equal(gate.planCalls.length, 0);

  releaseFirst();
  await waitFor(() => gateway.updates.some((item) => cardText(item.card).includes('第一条答复')));
  await waitFor(() => gate.planCalls.length === 1);
  assert.deepEqual(gate.planCalls[0].batch.map((item) => item.messageId), ['feishu:om_q1', 'feishu:om_q2', 'feishu:om_q3']);
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('已并入这条回复')));
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_3' && cardText(item.card).includes('等待发送间隔约 30 秒')));
  assert.equal(actions.calls.length, 1);
  state.now = 1_040_000;
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2);
  assert.match(actions.calls[1].prompt, /追问一/);
  assert.match(actions.calls[1].prompt, /追问二/);
  assert.match(actions.calls[1].prompt, /追问三/);
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_3' && cardText(item.card).includes('合并后的答复')));
  assert.equal(actions.calls.length, 2);
  assert.equal(gateway.cardCalls.length, 3);
});

test('a reply deferred by the minimum interval shows a queued card until the wait ends', async (t) => {
  const gateway = createCardGateway();
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 30000 } };
  const { pipeline, scheduler, actions, store, state } = setup(t, { gateway, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1', mentionedAccount: true, contentText: '第一问' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 1 && gateway.updates.some((item) => cardText(item.card).includes('可以，部署环境现在正常。')));
  state.now = 1_010_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_2', mentionedAccount: true, contentText: '第二问' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  assert.equal(gateway.cardCalls[1].replyTo, 'feishu:om_2');
  assert.match(cardText(gateway.cardCalls[1].card), /已排队/);
  assert.match(cardText(gateway.cardCalls[1].card), /等待发送间隔约 20 秒/);
  assert.equal(actions.calls.length, 1);
  state.now = 1_030_000;
  await scheduler.runPending();
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('可以，部署环境现在正常。')));
  assert.equal(actions.calls.length, 2);
});

test('recalling the only message in a queued batch cancels its queue card', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  const actions = createActions(() => {
    if (actions.calls.length === 1) {
      return new Promise((resolve) => {
        releaseFirst = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '不该回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, state } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', mentionedAccount: true, contentText: '第一问' }), null);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q', mentionedAccount: true, contentText: '排队问题' }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  await pipeline.handleMessageRecalled('colleague-1', 'feishu:om_q');
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('已取消这次回复。')));
  releaseFirst();
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_1' && cardText(item.card).includes('第一条答复')));
  assert.equal(actions.calls.length, 1);
  assert.equal(gateway.cardCalls.length, 2);
});

test('stopping a colleague cancels queued batches and their queue cards', async (t) => {
  const gateway = createCardGateway();
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '不该回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, state } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', mentionedAccount: true, contentText: '第一问' }), null);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q', mentionedAccount: true, contentText: '排队问题' }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  state.colleague = { ...state.colleague, enabled: false };
  await pipeline.stopColleague('colleague-1');
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('已取消这次回复。')));
  assert.equal(scheduler.intervals.length > 0, true);
  assert.equal(scheduler.intervals.every((timer) => timer.cleared), true);
  const updatesAfterCancel = gateway.updates.length;
  state.now += 5000;
  await scheduler.runIntervals();
  await settle();
  assert.equal(gateway.updates.length, updatesAfterCancel);
  assert.equal(actions.calls.length, 1);
  assert.equal(gateway.cardCalls.length, 2);
});

test('disposing with a queued batch marks its queue card as interrupted', async (t) => {
  const gateway = createCardGateway();
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '不该回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, state } = setup(t, { gateway, actions, colleague, shutdownGraceMs: 0 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', mentionedAccount: true, contentText: '第一问' }), null);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q', mentionedAccount: true, contentText: '排队问题' }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  await pipeline.dispose();
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes(INTERRUPTED_TEXT)));
  assert.equal(actions.calls.length, 1);
  assert.equal(gateway.cardCalls.length, 2);
});

test('queued cards refresh elapsed time and stop the heartbeat when processing starts', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        releaseFirst = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '排队后的答复' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const intervalsBefore = scheduler.intervals.length;

  state.now = 1_002_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q', contentText: '排队问题', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  await waitFor(() => scheduler.intervals.length > intervalsBefore);
  const queuedInterval = scheduler.intervals[intervalsBefore];
  assert.ok(queuedInterval);
  assert.match(cardText(gateway.cardCalls[1].card), /已用时 0 秒/);
  assert.match(cardText(gateway.cardCalls[1].card), /轮到后自动开始/);

  const beforeTick = gateway.updates.length;
  state.now = 1_007_000;
  await scheduler.runIntervals();
  await waitFor(() => gateway.updates.length > beforeTick);
  const ticked = gateway.updates.at(-1);
  assert.equal(ticked.messageId, 'feishu:om_card_2');
  assert.match(cardText(ticked.card), /已用时 5 秒/);
  assert.match(cardText(ticked.card), /轮到后自动开始/);

  releaseFirst();
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_1' && cardText(item.card).includes('第一条答复')));
  await waitFor(() => actions.calls.length === 2);
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('排队后的答复')));
  await waitFor(() => queuedInterval.cleared);
  const afterFinal = gateway.updates.length;
  state.now = 1_020_000;
  await scheduler.runIntervals();
  await settle();
  assert.equal(gateway.updates.length, afterFinal);
});

test('a min-interval queued card refreshes elapsed time while waiting', async (t) => {
  const gateway = createCardGateway();
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 30000 } };
  const { pipeline, scheduler, actions, store, state } = setup(t, { gateway, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1', mentionedAccount: true, contentText: '第一问' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 1 && gateway.updates.some((item) => cardText(item.card).includes('可以，部署环境现在正常。')));
  const intervalsBefore = scheduler.intervals.length;
  state.now = 1_010_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_2', mentionedAccount: true, contentText: '第二问' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  assert.match(cardText(gateway.cardCalls[1].card), /等待发送间隔约 20 秒/);
  assert.match(cardText(gateway.cardCalls[1].card), /已用时 0 秒/);
  await waitFor(() => scheduler.intervals.length > intervalsBefore);
  const interval = scheduler.intervals[intervalsBefore];
  assert.ok(interval);

  const beforeTick = gateway.updates.length;
  state.now = 1_015_000;
  await scheduler.runIntervals();
  await waitFor(() => gateway.updates.length > beforeTick);
  assert.match(cardText(gateway.updates.at(-1).card), /已用时 5 秒/);
  assert.match(cardText(gateway.updates.at(-1).card), /等待发送间隔约 20 秒/);
  assert.equal(interval.cleared, false);

  state.now = 1_030_000;
  await scheduler.runPending();
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('可以，部署环境现在正常。')));
  await waitFor(() => interval.cleared);
  assert.equal(actions.calls.length, 2);
});

test('queued card update failures back off, stop the heartbeat after repeated failures and keep processing', async (t) => {
  const gateway = createCardGateway({
    onUpdateCard: ({ messageId }) => {
      if (messageId === 'feishu:om_card_2') throw new FeishuGatewayError('feishu 500', { outcome: 'failed' });
      return { messageId };
    },
  });
  let releaseFirst = null;
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        releaseFirst = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '照样回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state, logger } = setup(t, { gateway, actions, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const intervalsBefore = scheduler.intervals.length;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q', contentText: '排队问题', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  await waitFor(() => scheduler.intervals.length > intervalsBefore);
  const interval = scheduler.intervals[intervalsBefore];
  assert.ok(interval);

  state.now += 1000;
  await scheduler.runIntervals();
  await settle();
  assert.equal(logger.warnings.some((line) => line.includes('更新排队卡片失败（第 1 次）')), true);
  const queuedUpdates = () => gateway.updates.filter((item) => item.messageId === 'feishu:om_card_2').length;
  const afterFirstFailure = queuedUpdates();
  state.now += 500;
  await scheduler.runIntervals();
  await settle();
  assert.equal(queuedUpdates(), afterFirstFailure);

  for (let attempt = 2; attempt <= 5; attempt += 1) {
    state.now += 10000;
    await scheduler.runIntervals();
    await settle();
    assert.equal(logger.warnings.some((line) => line.includes(`更新排队卡片失败（第 ${attempt} 次）`)), true);
  }
  assert.equal(interval.cleared, true);
  assert.equal(logger.warnings.some((line) => line.includes('连续更新失败，停止计时刷新')), true);
  const attemptsBeforeIdle = queuedUpdates();
  state.now += 10000;
  await scheduler.runIntervals();
  await settle();
  assert.equal(queuedUpdates(), attemptsBeforeIdle);

  releaseFirst();
  await waitFor(() => actions.calls.length === 2);
  await waitFor(() => gateway.calls.some((call) => call.text.includes('照样回复')));
  await waitFor(() => pipeline.getActivity().idle === true);
  assert.equal(gateway.cardCalls.length, 2);
});

test('a queued card is finalized as failed when the batch throws unexpectedly', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
        releaseFirst = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '不该回复' };
  });
  const gate = createGate(() => {
    if (gate.calls.length === 1) return { reply: true, confidence: 0.9, reason: '明确在问我' };
    throw new Error('gate down');
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state, logger } = setup(t, { gateway, actions, gate, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const intervalsBefore = scheduler.intervals.length;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_q', contentText: '排队问题', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.cardCalls.length === 2);
  await waitFor(() => scheduler.intervals.length > intervalsBefore);
  const queuedInterval = scheduler.intervals[intervalsBefore];

  releaseFirst();
  await waitFor(() => logger.warnings.some((line) => line.includes('回复处理失败')));
  await waitFor(() => gateway.updates.some((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('这次没能生成回复')));
  const failedCard = gateway.updates.find((item) => item.messageId === 'feishu:om_card_2' && cardText(item.card).includes('这次没能生成回复')).card;
  assert.equal(failedCard.header.template, 'red');
  assert.equal(queuedInterval.cleared, true);
  await waitFor(() => pipeline.getActivity().idle === true);
  assert.equal(actions.calls.length, 1);
});

test('empty Agent output is skipped and long replies are split into deduped outbox chunks', async (t) => {
  const empty = setup(t, { actions: createActions({ text: '   ' }) });
  empty.pipeline.accept(empty.state.colleague, message(), empty.store);
  await empty.scheduler.runPending();
  await waitFor(() => empty.logger.warnings.some((line) => line.includes('没有生成可发送的文字回复')));
  assert.equal(empty.gateway.calls.length, 0);

  const line = '甲'.repeat(2000);
  const longText = [line, line, line].join('\n');
  const longActions = createActions({ text: longText });
  const long = setup(t, { actions: longActions });
  long.pipeline.accept(long.state.colleague, message({ messageId: 'feishu:om_long' }), long.store);
  await long.scheduler.runPending();
  await waitFor(() => long.gateway.calls.length === 3);
  assert.deepEqual(long.gateway.calls.map((call) => call.text), [line, line, line]);
  assert.deepEqual(
    long.store.entries().map((entry) => entry.dedupeKey),
    [replyKey('feishu:om_long', {}, ':a1:text:0'), replyKey('feishu:om_long', {}, ':a1:text:1'), replyKey('feishu:om_long', {}, ':a1:text:2')],
  );
  assert.equal(long.store.entries().every((entry) => entry.status === 'sent'), true);
});

test('send failures mark the outbox and never retry automatically', async (t) => {
  let attempts = 0;
  const gateway = createGateway(() => {
    attempts += 1;
    if (attempts === 1) throw new FeishuGatewayError('网络超时，结果未知', { outcome: 'unknown' });
    throw new FeishuGatewayError('飞书拒绝了请求', { outcome: 'failed' });
  });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  await waitFor(() => store.entries()[0]?.status === 'unknown');
  assert.equal(gateway.calls.length, 1);
  assert.match(logger.warnings[0], /回复发送失败（unknown）/);
  assert.equal(store.entries()[0].lastError.includes('网络超时'), true);

  state.now += 31_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_2' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 3);
  await waitFor(() => store.entries()[1]?.status === 'failed');
  assert.equal(gateway.calls.length, 3);
  assert.equal(logger.warnings.some((line) => line.includes('回复发送失败（failed）')), true);
});

test('existing outbox intent is skipped without calling the gateway', async (t) => {
  const store = new FakeStore();
  const gateway = createGateway();
  const { pipeline, scheduler, state } = setup(t, { store, gateway });
  store.createOutboxIntent({ dedupeKey: replyKey('feishu:om_1', {}, ':a1:text:0'), chatId: 'feishu:oc_g1', replyToMessageId: 'feishu:om_1', text: '旧回复' });
  pipeline.accept(state.colleague, message(), store);
  await scheduler.runPending();
  await waitFor(() => store.entries()[0].status === 'pending');
  await settle();
  assert.equal(gateway.calls.length, 0);
  assert.equal(store.entries()[0].status, 'pending');
});

test('batches are serial per chat while different chats proceed independently', async (t) => {
  const pending = [];
  const gate = createGate((request) => new Promise((resolve) => {
    pending.push({ request, resolve });
  }));
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const { pipeline, scheduler, gateway, state } = setup(t, { gate, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_a1' }), null);
  await scheduler.runPending();
  await waitFor(() => pending.length === 1);

  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_a2' }), null);
  await scheduler.runPending();
  await settle();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].request.batch.map((entry) => entry.messageId), ['feishu:om_a1']);

  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_b1', chatId: 'feishu:oc_g2' }), null);
  await scheduler.runPending();
  await waitFor(() => pending.length === 2);
  assert.deepEqual(pending[1].request.batch.map((entry) => entry.messageId), ['feishu:om_b1']);

  pending[0].resolve({ reply: true, confidence: 0.9, reason: 'g1 第一条' });
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gateway.calls[0].replyTo, 'feishu:om_a1');
  await waitFor(() => pending.length === 3);
  assert.deepEqual(pending[2].request.batch.map((entry) => entry.messageId), ['feishu:om_a2']);
  pending[1].resolve({ reply: false, confidence: 0.9, reason: '不回' });
  pending[2].resolve({ reply: true, confidence: 0.9, reason: 'g1 第二条' });
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gateway.calls[1].replyTo, 'feishu:om_a2');
});

test('stopColleague cancels pending timers and in-flight work, and dispose drains tasks', async (t) => {
  let started;
  const actionsStarted = new Promise((resolve) => { started = resolve; });
  const actions = createActions(({ signal }) => new Promise((resolve, reject) => {
    started();
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  }));
  const { pipeline, scheduler, gateway, logger, state } = setup(t, { actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), null);
  await scheduler.runPending();
  await actionsStarted;

  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_2' }), null);
  const pendingTimer = scheduler.pending[0];
  assert.ok(pendingTimer);
  pipeline.stopColleague('colleague-1');
  assert.equal(pendingTimer.cleared, true);
  assert.equal(scheduler.pending.length, 0);
  await pipeline.dispose();
  assert.equal(actions.calls.length, 1);
  assert.equal(actions.calls[0].signal.aborted, true);
  assert.equal(gateway.calls.length, 0);
  assert.equal(logger.warnings.length, 0);

  // dispose 之后不再接受新消息，也不会重新安排定时器。
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_3' }), null);
  assert.equal(scheduler.pending.length, 0);
});

test('config changes during a batch prevent the reply from being sent', async (t) => {
  let releaseAction;
  const actions = createActions(() => new Promise((resolve) => {
    releaseAction = () => resolve({ text: '不应发送' });
  }));
  const { pipeline, scheduler, store, gateway, logger, state } = setup(t, { actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  state.colleague = { ...state.colleague, groups: { allow: [] } };
  releaseAction();
  await waitFor(() => logger.infos.some((line) => line.includes('回复发送前取消')));
  await settle();
  assert.equal(gateway.calls.length, 0);
  assert.equal(store.entries().length, 0);
});

test('buildActionPrompt uses direct-chat wording and a clean prompt for p2p', () => {
  const result = buildActionPrompt({
    chatId: 'feishu:oc_dm_1',
    chatType: 'p2p',
    contextMessages: [message({ messageId: 'feishu:om_old', chatId: 'feishu:oc_dm_1', chatType: 'p2p', contentText: '之前的私聊' })],
    batch: [message({ messageId: 'feishu:om_new', chatId: 'feishu:oc_dm_1', chatType: 'p2p', contentText: '在吗' })],
    now: 1_700_000_010_000,
  });
  assert.equal(result.prompt, '在吗');
  const text = result.injectedContext.map((item) => item.text).join('\n');
  assert.match(result.runtimeContext.chat, /飞书私聊：feishu:oc_dm_1/);
  assert.match(text, /最近的私聊上下文/);
  assert.match(text, /之前的私聊/);
  assert.equal(result.runtimeContext.mentions, '');
  assert.equal(text.includes('发到这个群里'), false);
});

test('private messages bypass the group allowlist and Gate, use a short debounce and reply directly', async (t) => {
  const store = new FakeStore();
  const { pipeline, scheduler, gate, actions, gateway, state } = setup(t, { store });
  const dm1 = message({ messageId: 'feishu:om_dm1', chatId: 'feishu:oc_dm_1', chatType: 'p2p', contentText: '你好，帮我看个问题' });
  const dm2 = message({ messageId: 'feishu:om_dm2', chatId: 'feishu:oc_dm_1', chatType: 'p2p', contentText: '就是部署失败了' });
  pipeline.accept(state.colleague, dm1, store);
  assert.equal(scheduler.pending.length, 1);
  assert.equal(scheduler.pending[0].delay, 1500);
  pipeline.accept(state.colleague, dm2, store);
  assert.equal(scheduler.timers[0].cleared, true);
  assert.equal(scheduler.pending.length, 1);
  assert.equal(scheduler.pending[0].delay, 1500);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gate.calls.length, 0);
  assert.equal(actions.calls.length, 1);
  assert.equal(actions.calls[0].chatType, 'p2p');
  assert.equal(actions.calls[0].prompt, '你好，帮我看个问题\n就是部署失败了');
  assert.match(actionText(actions.calls[0]), /飞书私聊：feishu:oc_dm_1/);
  assert.match(actions.calls[0].prompt, /部署失败了/);
  assert.equal(actions.calls[0].signal instanceof AbortSignal, true);
  assert.deepEqual(gateway.calls[0], {
    colleagueId: 'colleague-1',
    replyTo: 'feishu:om_dm2',
    text: '可以，部署环境现在正常。',
    options: { replyInThread: false },
  });
  const entries = store.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'sent');
  assert.equal(entries[0].chatId, 'feishu:oc_dm_1');
  assert.equal(entries[0].replyToMessageId, 'feishu:om_dm2');
  assert.deepEqual(store.updates.map(([, status]) => status), ['sending', 'sent']);
});

test('private debounce never exceeds 1.5s and respects a shorter configured window', async (t) => {
  const fast = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 800 } };
  const quick = setup(t, { colleague: fast });
  quick.pipeline.accept(quick.state.colleague, message({ messageId: 'feishu:om_dm1', chatId: 'feishu:oc_dm_1', chatType: 'p2p' }), quick.store);
  assert.equal(quick.scheduler.pending[0].delay, 800);
  const slow = setup(t);
  slow.pipeline.accept(slow.state.colleague, message({ messageId: 'feishu:om_dm2', chatId: 'feishu:oc_dm_2', chatType: 'p2p' }), slow.store);
  assert.equal(slow.scheduler.pending[0].delay, 1500);
});

test('private chats keep the per-chat rate limits while group rules still apply to groups', async (t) => {
  const { pipeline, scheduler, gate, gateway, logger, state } = setup(t, { now: 1_000_000 });
  const dm = (id) => message({ messageId: id, chatId: 'feishu:oc_dm_1', chatType: 'p2p' });
  pipeline.accept(state.colleague, dm('feishu:om_dm1'), null);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  state.now = 1_020_000;
  pipeline.accept(state.colleague, dm('feishu:om_dm2'), null);
  await scheduler.runPending();
  await settle();
  await waitFor(() => logger.infos.some((line) => line.includes('min_interval')));
  assert.equal(gateway.calls.length, 1);
  assert.equal(gate.calls.length, 0);
  state.now = 1_030_000;
  await scheduler.runPending();
  await settle();
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(gate.calls.length, 0);
  state.now = 1_031_000;
  pipeline.accept(state.colleague, dm('feishu:om_dm3'), null);
  await scheduler.runPending();
  await settle();
  await waitFor(() => logger.infos.filter((line) => line.includes('min_interval')).length === 2);
  assert.equal(gateway.calls.length, 2);
  state.now = 1_061_000;
  await scheduler.runPending();
  await settle();
  await waitFor(() => gateway.calls.length === 3);
  assert.equal(gate.calls.length, 0);

  // 群聊仍需在白名单内；私聊不受群名单影响。
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_g1', chatId: 'feishu:oc_not_allowed', chatType: 'group' }), null);
  assert.equal(scheduler.pending.length, 0);
  state.colleague = { ...state.colleague, enabled: false };
  pipeline.accept(state.colleague, dm('feishu:om_dm4'), null);
  assert.equal(scheduler.pending.length, 0);
});

test('pausing a colleague during a private-chat batch prevents the reply from being sent', async (t) => {
  let releaseAction;
  const actions = createActions(() => new Promise((resolve) => {
    releaseAction = () => resolve({ text: '不应发送' });
  }));
  const { pipeline, scheduler, store, gateway, logger, state } = setup(t, { actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_dm1', chatId: 'feishu:oc_dm_1', chatType: 'p2p' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(actions.calls[0].chatType, 'p2p');
  state.colleague = { ...state.colleague, enabled: false };
  releaseAction();
  await waitFor(() => logger.infos.some((line) => line.includes('回复发送前取消')));
  await settle();
  assert.equal(gateway.calls.length, 0);
  assert.equal(store.entries().length, 0);
});

test('progress card is sent as a thinking card and updated in place, with the reaction removed', async (t) => {
  const gateway = createCardGateway();
  const { pipeline, scheduler, gate, store, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gate.calls.length, 1);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.cardCalls[0].replyTo, 'feishu:om_1');
  assert.equal(gateway.cardCalls[0].card.schema, '2.0');
  assert.equal(gateway.cardCalls[0].card.config.update_multi, true);
  assert.equal(gateway.cardCalls[0].card.body.elements[0].content, '**正在处理…**');
  assert.equal(gateway.updates.length, 1);
  assert.equal(gateway.updates[0].messageId, 'feishu:om_card_1');
  assert.equal(gateway.updates[0].card.body.elements[0].content, '可以，部署环境现在正常。');
  assert.equal(gateway.updates[0].card.header.title.content, '小同');
  assert.equal(gateway.calls.length, 0);
  const entries = store.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].dedupeKey, replyKey('feishu:om_1', {}, ':card'));
  assert.equal(entries[0].text, '可以，部署环境现在正常。');
  assert.equal(entries[0].status, 'sent');
  assert.equal(entries[0].providerMessageId, 'feishu:om_card_1');
  assert.deepEqual(gateway.reactionsAdded, [{ colleagueId: 'colleague-1', messageId: 'feishu:om_1', emojiType: 'OnIt' }]);
  assert.deepEqual(gateway.reactionsRemoved, [{ colleagueId: 'colleague-1', messageId: 'feishu:om_1', reactionId: 'reaction_1' }]);
});

test('reply card title follows DSH session title updates during generation', async (t) => {
  const gateway = createCardGateway();
  const actions = createActions(({ onProgress }) => {
    onProgress({ type: 'session-title', title: '排查部署失败' });
    onProgress({ type: 'assistant-start', turn: 1, step: 1 });
    onProgress({ type: 'text-delta', delta: '结论' });
    onProgress({ type: 'assistant-message', text: '结论', hasToolCalls: false });
    onProgress({ type: 'turn-end', reason: 'completed' });
    return { text: '结论', sessionId: 'session-1' };
  });
  actions.watchSessionTitle = () => ({ title: '排查部署失败', dispose() {} });
  const { pipeline, scheduler, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.cardCalls[0].card.header.title.content, '小同');
  assert.ok(gateway.updates.some((update) => update.card.header.title.content === '排查部署失败'));
  const final = gateway.updates.at(-1);
  assert.equal(final.messageId, 'feishu:om_card_1');
  assert.equal(final.card.header.title.content, '排查部署失败');
  assert.equal(lastMarkdownContent(final.card), '结论');
});

test('group sender names are resolved for prompts and card titles never show open ids or mention markup', async (t) => {
  const gateway = createCardGateway();
  gateway.getUserDisplayName = async (colleagueId, openId) => (openId === 'ou_alice' ? 'Alice' : '');
  const actions = createActions(({ onProgress }) => {
    onProgress({ type: 'session-title', title: 'ou_demo_unknown：@' });
    onProgress({ type: 'assistant-message', text: '结论', hasToolCalls: false });
    onProgress({ type: 'turn-end', reason: 'completed' });
    return { text: '结论', sessionId: 'session-1' };
  });
  actions.watchSessionTitle = () => ({
    title: 'ou_alice：@小蓝 在讨论',
    dispose() {},
  });
  const { pipeline, scheduler, gate, state } = setup(t, { gateway, actions });
  pipeline.accept(
    state.colleague,
    message({
      messageId: 'feishu:om_1',
      senderId: 'ou_alice',
      senderName: null,
      contentText: '@_user_1 你好',
      mentions: [{ id: 'ou_bot', key: '@_user_1', name: '小蓝' }],
      mentionedAccount: true,
    }),
    null,
  );
  await scheduler.runPending();
  await waitFor(() => gateway.updates.some((update) => lastMarkdownContent(update.card) === '结论'));
  assert.equal(gate.calls[0].batch[0].senderName, 'Alice');
  assert.equal(actions.calls[0].prompt, 'Alice：@小蓝 你好');
  assert.match(actions.calls[0].runtimeContext.mentions, /- Alice: ou_alice/);
  assert.match(actions.calls[0].runtimeContext.mentions, /- 小蓝: ou_bot/);
  const headers = [
    ...gateway.cardCalls.map((call) => call.card.header),
    ...gateway.updates.map((update) => update.card.header),
  ];
  for (const header of headers) {
    const serialized = JSON.stringify(header);
    assert.ok(!serialized.includes('ou_'), `卡片标题不应出现 open_id：${serialized}`);
    assert.ok(!serialized.includes('<at'), `卡片标题不应出现 at 标记：${serialized}`);
    assert.ok(!serialized.includes('@'), `卡片标题不应出现 @：${serialized}`);
  }
  assert.equal(gateway.updates.at(-1).card.header.title.content, 'Alice：小蓝 在讨论');
});

test('a finished reply card keeps following DSH session title changes until the next card', async (t) => {
  const gateway = createCardGateway();
  const titleCallbacks = [];
  let disposed = 0;
  const actions = createActions(({ onProgress }) => {
    onProgress({ type: 'session-title', title: '初始标题' });
    onProgress({ type: 'assistant-message', text: '最终回答', hasToolCalls: false });
    onProgress({ type: 'turn-end', reason: 'completed' });
    return { text: '最终回答', sessionId: 'session-1' };
  });
  actions.watchSessionTitle = (sessionId, onTitleChange) => {
    assert.equal(sessionId, 'session-1');
    titleCallbacks.push(onTitleChange);
    return { title: '初始标题', dispose() { disposed += 1; } };
  };
  const { pipeline, scheduler, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(typeof titleCallbacks[0], 'function');
  assert.equal(gateway.updates.at(-1).card.header.title.content, '初始标题');
  const completionNote = gateway.updates.at(-1).card.body.elements.at(-1);
  assert.equal(completionNote.tag, 'div');
  assert.equal(completionNote.text.content, `完成于 ${localMinute(1_700_000_000_000)}`);
  assert.equal(completionNote.text.text_align, 'right');
  assert.equal(completionNote.text.text_size, 'notation');
  assert.equal(completionNote.text.text_color, 'grey');

  const before = gateway.updates.length;
  state.now += 5 * 60 * 1000;
  titleCallbacks[0]('部署排查完成');
  await waitFor(() => gateway.updates.length > before && gateway.updates.at(-1).card.header.title.content === '部署排查完成');
  assert.equal(gateway.updates.at(-1).messageId, 'feishu:om_card_1');
  assert.equal(lastMarkdownContent(gateway.updates.at(-1).card), '最终回答');
  assert.deepEqual(gateway.updates.at(-1).card.body.elements.at(-1), completionNote);
  assert.equal(gateway.cardCalls.length, 1);

  state.now += 40_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_2' }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.equal(gateway.cardCalls.length, 2);
  assert.equal(disposed, 1);
  const afterNextCard = gateway.updates.length;
  titleCallbacks[0]('不应再更新旧卡片');
  await settle();
  assert.equal(gateway.updates.length, afterNextCard);

  await pipeline.stopColleague('colleague-1');
  assert.equal(disposed, 2);
});

test('Gate silence on a non-mentioned message adds no reaction and shows no thinking card', async (t) => {
  const gateway = createCardGateway();
  const gate = createGate({ reply: false, confidence: 0.9, reason: '别人在聊天' });
  const { pipeline, scheduler, state } = setup(t, { gateway, gate });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), null);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gateway.reactionsAdded.length, 0);
  assert.equal(gateway.reactionsRemoved.length, 0);
  assert.equal(gateway.cardCalls.length, 0);
  assert.equal(gateway.updates.length, 0);
  assert.equal(gateway.calls.length, 0);
});

test('a mentioned group message gets Status_PrivateMessage immediately and switches to OnIt once Gate approves', async (t) => {
  const gateway = createCardGateway();
  let resolveGate = null;
  const gate = createGate(() => new Promise((resolve) => {
    resolveGate = () => resolve({ reply: true, confidence: 0.9, reason: '明确在问' });
  }));
  let releaseAction = null;
  const actions = createActions(() => new Promise((resolve) => {
    releaseAction = () => resolve({ text: '好的' });
  }));
  const { pipeline, scheduler, store, state } = setup(t, { gateway, gate, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_at', mentionedAccount: true }), store);
  await waitFor(() => gateway.reactionsAdded.length === 1);
  assert.deepEqual(gateway.reactionsAdded, [{ colleagueId: 'colleague-1', messageId: 'feishu:om_at', emojiType: 'Status_PrivateMessage' }]);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gateway.reactionsAdded.length, 1);
  resolveGate();
  await waitFor(() => actions.calls.length === 1);
  assert.deepEqual(gateway.reactionsAdded, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_at', emojiType: 'Status_PrivateMessage' },
    { colleagueId: 'colleague-1', messageId: 'feishu:om_at', emojiType: 'OnIt' },
  ]);
  assert.deepEqual(gateway.reactionsRemoved, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_at', reactionId: 'reaction_1' },
  ]);
  releaseAction();
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.deepEqual(gateway.reactionsRemoved[1], {
    colleagueId: 'colleague-1',
    messageId: 'feishu:om_at',
    reactionId: 'reaction_2',
  });
  assert.equal(gateway.cardCalls.length, 1);
});

test('a non-mentioned group message gets no reaction while Gate decides, then only OnIt', async (t) => {
  const gateway = createCardGateway();
  let resolveGate = null;
  const gate = createGate(() => new Promise((resolve) => {
    resolveGate = () => resolve({ reply: true, confidence: 0.9, reason: '在问我' });
  }));
  let releaseAction = null;
  const actions = createActions(() => new Promise((resolve) => {
    releaseAction = () => resolve({ text: '好的' });
  }));
  const { pipeline, scheduler, state } = setup(t, { gateway, gate, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_plain' }), null);
  await settle();
  assert.equal(gateway.reactionsAdded.length, 0);
  await scheduler.runPending();
  await waitFor(() => gate.calls.length === 1);
  await settle();
  assert.equal(gateway.reactionsAdded.length, 0);
  resolveGate();
  await waitFor(() => actions.calls.length === 1);
  assert.deepEqual(gateway.reactionsAdded, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_plain', emojiType: 'OnIt' },
  ]);
  releaseAction();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.deepEqual(gateway.reactionsRemoved, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_plain', reactionId: 'reaction_1' },
  ]);
});

test('early Gate and thinking receipt are skipped for a non-mentioned message while the chat is busy', async (t) => {
  const gateway = createCardGateway();
  let releaseFirstAction = null;
  const actions = createActions(() => {
    if (actions.calls.length === 1) {
      return new Promise((resolve) => {
        releaseFirstAction = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '第二条答复' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const store = new FakeStore();
  const { pipeline, scheduler, gate, state } = setup(t, { gateway, actions, colleague, store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_second', contentText: '接着问一个' }), store);
  await settle();
  assert.equal(gate.calls.length, 1);
  assert.deepEqual(
    gateway.reactionsAdded.filter((entry) => entry.messageId === 'feishu:om_second'),
    [],
  );
  releaseFirstAction();
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2);
  assert.equal(gate.calls.length, 2);
  assert.deepEqual(
    gateway.reactionsAdded.filter((entry) => entry.messageId === 'feishu:om_second').map((entry) => entry.emojiType),
    ['OnIt'],
  );
});

test('a recalled pending message is dropped before Gate and its reaction is cleared', async (t) => {
  const gateway = createCardGateway();
  const gate = createGate({ reply: true, confidence: 0.9, reason: '在问我' });
  const store = new FakeStore();
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, gate, store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_recalled', mentionedAccount: true }), store);
  await waitFor(() => gateway.reactionsAdded.length === 1);
  store.markMessageDeleted('feishu:om_recalled');
  await pipeline.handleMessageRecalled('colleague-1', 'feishu:om_recalled');
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  await scheduler.runPending();
  await settle();
  assert.equal(gate.calls.length, 1);
  assert.equal(actions.calls.length, 0);
  assert.equal(gateway.cardCalls.length, 0);
});

test('a recalled queued message is skipped at dequeue time even without the recall hook', async (t) => {
  const gateway = createCardGateway();
  let releaseFirstAction = null;
  const actions = createActions(() => {
    if (actions.calls.length === 1) {
      return new Promise((resolve) => {
        releaseFirstAction = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '不应发送' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const store = new FakeStore();
  const { pipeline, scheduler, gate, state } = setup(t, { gateway, actions, colleague, store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题' }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_second', contentText: '第二个问题' }), store);
  await scheduler.runPending();
  store.markMessageDeleted('feishu:om_second');
  releaseFirstAction();
  await waitFor(() => gateway.cardCalls.length === 1);
  await settle();
  assert.equal(gate.calls.length, 1);
  assert.equal(actions.calls.length, 1);
});

test('Gate silence removes the Status_PrivateMessage receipt from a mentioned message', async (t) => {
  const gateway = createCardGateway();
  const gate = createGate({ reply: false, confidence: 0.9, reason: '别人在聊天' });
  const { pipeline, scheduler, state } = setup(t, { gateway, gate });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_at_silent', mentionedAccount: true }), null);
  await waitFor(() => gateway.reactionsAdded.length === 1);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.deepEqual(gateway.reactionsAdded, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_at_silent', emojiType: 'Status_PrivateMessage' },
  ]);
  assert.deepEqual(gateway.reactionsRemoved, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_at_silent', reactionId: 'reaction_1' },
  ]);
  assert.equal(gateway.cardCalls.length, 0);
  assert.equal(gateway.calls.length, 0);
});

test('all mentioned messages in one batch switch from Status_PrivateMessage to OnIt and are cleaned up', async (t) => {
  const gateway = createCardGateway();
  const { pipeline, scheduler, store, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_a', mentionedAccount: true }), store);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_b', mentionedAccount: true }), store);
  await waitFor(() => gateway.reactionsAdded.length === 2);
  assert.deepEqual(gateway.reactionsAdded.map((entry) => [entry.messageId, entry.emojiType]), [
    ['feishu:om_a', 'Status_PrivateMessage'],
    ['feishu:om_b', 'Status_PrivateMessage'],
  ]);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 4);
  const addedForA = gateway.reactionsAdded.filter((entry) => entry.messageId === 'feishu:om_a').map((entry) => entry.emojiType);
  const addedForB = gateway.reactionsAdded.filter((entry) => entry.messageId === 'feishu:om_b').map((entry) => entry.emojiType);
  assert.deepEqual(addedForA, ['Status_PrivateMessage', 'OnIt']);
  assert.deepEqual(addedForB, ['Status_PrivateMessage', 'OnIt']);
  assert.equal(gateway.reactionsAdded.filter((entry) => entry.emojiType === 'OnIt').length, 2);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.cardCalls[0].replyTo, 'feishu:om_b');
});

test('a mentioned message arriving during generation gets Status_PrivateMessage immediately without interrupting the current run', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  const actions = createActions(() => {
    if (actions.calls.length === 1) {
      return new Promise((resolve) => {
        releaseFirst = () => resolve({ text: '第一条答复' });
      });
    }
    return { text: '第二条答复' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, gate, state } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题' }), null);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const firstSignal = actions.calls[0].signal;
  assert.equal(firstSignal.aborted, false);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_second', mentionedAccount: true, contentText: '又问一个' }), null);
  await waitFor(() => gateway.reactionsAdded.some((entry) => entry.messageId === 'feishu:om_second' && entry.emojiType === 'Status_PrivateMessage'));
  assert.equal(firstSignal.aborted, false);
  assert.equal(actions.calls.length, 1);
  await scheduler.runPending();
  await settle();
  assert.equal(gate.calls.length, 1);
  assert.deepEqual(
    gateway.reactionsAdded.filter((entry) => entry.messageId === 'feishu:om_second').map((entry) => entry.emojiType),
    ['Status_PrivateMessage'],
  );
  releaseFirst();
  await waitFor(() => gateway.cardCalls.length === 2 && gateway.reactionsRemoved.filter((entry) => entry.messageId === 'feishu:om_second').length === 2);
  assert.equal(firstSignal.aborted, false);
  assert.equal(actions.calls.length, 2);
  assert.deepEqual(gateway.cardCalls.map((call) => call.replyTo), ['feishu:om_first', 'feishu:om_second']);
  assert.deepEqual(
    gateway.reactionsAdded.filter((entry) => entry.messageId === 'feishu:om_second').map((entry) => entry.emojiType),
    ['Status_PrivateMessage', 'OnIt'],
  );
  assert.equal(gate.calls.length, 2);
});

test('stopping or disposing the pipeline clears pending Status_PrivateMessage receipts', async (t) => {
  const gateway = createCardGateway();
  const { pipeline, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_wait1', mentionedAccount: true }), null);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_wait2', mentionedAccount: true }), null);
  await waitFor(() => gateway.reactionsAdded.length === 2);
  await pipeline.stopColleague('colleague-1');
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.deepEqual(gateway.reactionsAdded.map((entry) => [entry.messageId, entry.emojiType]), [
    ['feishu:om_wait1', 'Status_PrivateMessage'],
    ['feishu:om_wait2', 'Status_PrivateMessage'],
  ]);
  assert.deepEqual(gateway.reactionsRemoved.map((entry) => entry.messageId).sort(), ['feishu:om_wait1', 'feishu:om_wait2']);

  const secondGateway = createCardGateway();
  const second = setup(t, { gateway: secondGateway });
  second.pipeline.accept(second.state.colleague, message({ messageId: 'feishu:om_dispose', mentionedAccount: true }), null);
  await waitFor(() => secondGateway.reactionsAdded.length === 1);
  await second.pipeline.dispose();
  assert.deepEqual(secondGateway.reactionsRemoved.map((entry) => entry.messageId), ['feishu:om_dispose']);
});

test('reaction failures are logged and do not block replies', async (t) => {
  const gateway = createCardGateway({
    onAddReaction() { throw new Error('no reaction permission'); },
  });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_fail_reaction', mentionedAccount: true }), store);
  await waitFor(() => gateway.reactionsAdded.length === 1);
  await scheduler.runPending();
  await waitFor(() => store.entries().length === 1);
  assert.equal(store.entries()[0].status, 'sent');
  assert.match(logger.infos.join('\n'), /添加消息表情失败/);
  assert.equal(gateway.reactionsRemoved.length, 0);
});

test('Status_PrivateMessage stays until OnIt is added so no reaction gap appears before the progress card', async (t) => {
  const events = [];
  let releaseOnIt = null;
  const gateway = createCardGateway({
    onAddReaction({ emojiType }) {
      events.push(`add:${emojiType}`);
      if (emojiType === 'OnIt') {
        return new Promise((resolve) => {
          releaseOnIt = () => resolve({ reactionId: 'reaction_onit' });
        });
      }
      return { reactionId: 'reaction_thinking' };
    },
    onRemoveReaction({ reactionId }) {
      events.push(`remove:${reactionId}`);
      return { removed: true };
    },
  });
  let releaseAction = null;
  const actions = createActions(() => new Promise((resolve) => {
    releaseAction = () => resolve({ text: '好的' });
  }));
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_gap', mentionedAccount: true }), store);
  await waitFor(() => gateway.reactionsAdded.length === 1);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsAdded.length === 2 && releaseOnIt !== null);
  assert.deepEqual(events, ['add:Status_PrivateMessage', 'add:OnIt']);
  assert.equal(gateway.reactionsRemoved.length, 0);
  assert.equal(gateway.cardCalls.length, 0);
  releaseOnIt();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(gateway.cardCalls.length, 1);
  assert.deepEqual(events, ['add:Status_PrivateMessage', 'add:OnIt', 'remove:reaction_thinking']);
  releaseAction();
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.deepEqual(events, ['add:Status_PrivateMessage', 'add:OnIt', 'remove:reaction_thinking', 'remove:reaction_onit']);
});

test('when OnIt cannot be added the Status_PrivateMessage receipt stays until cleanup', async (t) => {
  const gateway = createCardGateway({
    onAddReaction({ emojiType }) {
      if (emojiType === 'OnIt') throw new Error('reaction rejected');
      return { reactionId: 'reaction_thinking' };
    },
  });
  let releaseAction = null;
  const actions = createActions(() => new Promise((resolve) => {
    releaseAction = () => resolve({ text: '好的' });
  }));
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_fallback', mentionedAccount: true }), store);
  await waitFor(() => gateway.reactionsAdded.length === 1);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(gateway.cardCalls.length, 1);
  assert.deepEqual(gateway.reactionsRemoved, []);
  assert.match(logger.infos.join('\n'), /添加消息表情失败/);
  releaseAction();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.deepEqual(gateway.reactionsRemoved, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_fallback', reactionId: 'reaction_thinking' },
  ]);
});

test('long answers that fit the real card budget stay in one card without text replies', async (t) => {
  const line = '甲'.repeat(2000);
  const longText = [line, line, line].join('\n');
  const gateway = createCardGateway();
  const actions = createActions({ text: longText });
  const llm = createLlm(() => { throw new Error('卡片放得下时不应调用模型'); });
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, llm });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_long' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(llm.calls.length, 0);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.updates.length, 1);
  assert.equal(lastMarkdownContent(gateway.updates[0].card), longText);
  assert.equal(gateway.calls.length, 0);
  assert.deepEqual(store.entries().map((entry) => entry.dedupeKey), [replyKey('feishu:om_long', {}, ':card')]);
  assert.equal(store.entries().every((entry) => entry.status === 'sent'), true);
  assert.equal(store.entries()[0].text, longText);
});

test('answers beyond the card budget are split by the model into follow-up cards in the same reply', async (t) => {
  const lineA = '甲'.repeat(4000);
  const lineB = '乙'.repeat(4000);
  const lineC = '丙'.repeat(4000);
  const longText = [lineA, lineB, lineC].join('\n');
  const continuation = `（续）\n${lineB}\n${lineC}`;
  const gateway = createCardGateway();
  const actions = createActions({ text: longText, sessionId: 'session-split' });
  let titleChange = null;
  actions.watchSessionTitle = (sessionId, onChange) => {
    assert.equal(sessionId, 'session-split');
    titleChange = onChange;
    return { title: '', dispose() {} };
  };
  let pipelineRef = null;
  const llm = createLlm(async (request) => {
    assert.equal(pipelineRef.getActivity().activeReplies.length, 1);
    assert.equal(gateway.updates.length, 0);
    assert.equal(gateway.calls.length, 0);
    assert.equal(request.lightweight, true);
    assert.equal(typeof request.signal?.aborted, 'boolean');
    assert.match(request.system, /JSON/);
    assert.match(request.prompt, /UTF-8 字节预算/);
    return JSON.stringify({ cards: [lineA, continuation] });
  });
  const ctx = setup(t, { gateway, actions, llm });
  pipelineRef = ctx.pipeline;
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_split', mentionedAccount: true }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);

  assert.equal(llm.calls.length, 1);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.cardCalls.length, 2);
  assert.equal(gateway.updates.length, 1);
  assert.equal(gateway.updates[0].messageId, 'feishu:om_card_1');
  assert.equal(lastMarkdownContent(gateway.updates[0].card), lineA);
  const followup = gateway.cardCalls[1];
  assert.equal(followup.replyTo, 'feishu:om_split');
  assert.deepEqual(followup.options, gateway.cardCalls[0].options);
  assert.equal(followup.card.header.subtitle.content, '续 2/2');
  assert.equal(followup.card.body.elements.length, 2);
  assert.equal(followup.card.body.elements[0].content, continuation);
  assert.equal(followup.card.body.elements[1].content, "<font color='grey'>性能用量见第 1 张卡</font>");
  const entries = ctx.store.entries();
  assert.deepEqual(entries.map((entry) => entry.dedupeKey), [
    replyKey('feishu:om_split', {}, ':card'),
    `${replyKey('feishu:om_split', {}, ':card')}:a1:cont:1`,
  ]);
  assert.deepEqual(entries.map((entry) => entry.text), [lineA, continuation]);
  assert.equal(entries.every((entry) => entry.status === 'sent'), true);
  assert.equal(entries[1].providerMessageId, 'feishu:om_card_2');

  titleChange('部署排查完成');
  await waitFor(() => gateway.updates.length === 3);
  assert.equal(gateway.updates[1].messageId, 'feishu:om_card_1');
  assert.equal(gateway.updates[1].card.header.title.content, '部署排查完成');
  assert.equal(gateway.updates[2].messageId, 'feishu:om_card_2');
  assert.equal(gateway.updates[2].card.header.title.content, '部署排查完成');
  assert.equal(gateway.updates[2].card.header.subtitle.content, '小同 · 续 2/2');
  assert.equal(gateway.updates[2].card.body.elements[0].content, continuation);
});

test('invalid model splits fall back to rule-based cards without dropping content', async (t) => {
  const lineA = '甲'.repeat(4000);
  const lineB = '乙'.repeat(4000);
  const lineC = '丙'.repeat(4000);
  const longText = [lineA, lineB, lineC].join('\n');
  const gateway = createCardGateway();
  const actions = createActions({ text: longText });
  const llm = createLlm(JSON.stringify({ cards: ['只保留一句'] }));
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway, actions, llm });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_rule', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);

  assert.equal(llm.calls.length, 1);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.cardCalls.length, 2);
  assert.equal(gateway.updates.length, 1);
  const first = lastMarkdownContent(gateway.updates[0].card);
  const second = gateway.cardCalls[1].card.body.elements[0].content;
  assert.equal(`${first}\n${second}`.replace(/\s+/gu, ''), longText.replace(/\s+/gu, ''));
  assert.equal(gateway.cardCalls[1].card.header.subtitle.content, '续 2/2');
  assert.deepEqual(store.entries().map((entry) => entry.dedupeKey), [
    replyKey('feishu:om_rule', { mentionedAccount: true }, ':card'),
    `${replyKey('feishu:om_rule', { mentionedAccount: true }, ':card')}:a1:cont:1`,
  ]);
  assert.match(logger.warnings.join('\n'), /长回答模型拆分不可用，改用规则拆卡/);
  assert.match(logger.warnings.join('\n'), /分卡后正文缺失、改写或顺序变化/);
});

test('cancelling while waiting for the model split updates the card instead of finalizing it', async (t) => {
  const longText = ['甲'.repeat(4000), '乙'.repeat(4000), '丙'.repeat(4000)].join('\n');
  const gateway = createCardGateway();
  const actions = createActions({ text: longText });
  const llm = createLlm(({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  }));
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, llm });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_cancel_split', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => llm.calls.length === 1);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.updates.length, 0);

  await pipeline.stopColleague('colleague-1');
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.updates.length, 1);
  assert.match(gateway.updates[0].card.body.elements.at(-1).content, /已取消这次回复/);
  assert.equal(store.entries()[0].text, '已取消这次回复。');
});

test('a failed follow-up card falls back to text chunks for that part only', async (t) => {
  const lineA = '甲'.repeat(4000);
  const lineB = '乙'.repeat(4000);
  const lineC = '丙'.repeat(4000);
  const longText = [lineA, lineB, lineC].join('\n');
  let replyCardCalls = 0;
  const gateway = createCardGateway({
    onReplyCard() {
      replyCardCalls += 1;
      if (replyCardCalls === 2) throw new FeishuGatewayError('后续卡片发送失败', { outcome: 'failed' });
      return { providerMessageId: `feishu:om_card_${replyCardCalls}` };
    },
  });
  const actions = createActions({ text: longText });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_follow_fail', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);

  assert.equal(gateway.updates.length, 1);
  assert.equal(gateway.calls.length, 2);
  assert.equal(gateway.calls.map((call) => call.text).join(''), lineC);
  const entries = store.entries();
  const followFailCard = replyKey('feishu:om_follow_fail', { mentionedAccount: true }, ':card');
  const followFailCont = `${followFailCard}:a1:cont:1`;
  assert.deepEqual(entries.map((entry) => entry.dedupeKey), [
    followFailCard,
    followFailCont,
    `${followFailCont}:a1:text:0`,
    `${followFailCont}:a1:text:1`,
  ]);
  assert.deepEqual(entries.map((entry) => entry.status), ['sent', 'failed', 'sent', 'sent']);
  assert.match(logger.warnings.join('\n'), /发送后续回复卡片失败（failed）/);
});

test('CardKit final cards also continue into follow-up cards without text replies', async (t) => {
  const lineA = '甲'.repeat(4000);
  const lineB = '乙'.repeat(4000);
  const lineC = '丙'.repeat(4000);
  const longText = [lineA, lineB, lineC].join('\n');
  const gateway = createCardKitGateway();
  const actions = createActions({ text: longText });
  const llm = createLlm(JSON.stringify({ cards: [lineA, `（续）\n${lineB}\n${lineC}`] }));
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, llm });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_ck_split', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);

  assert.equal(llm.calls.length, 1);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.entityReplies.length, 1);
  assert.equal(gateway.entityUpdates.length, 1);
  assert.equal(gateway.entityUpdates[0].card.config.streaming_mode, false);
  assert.equal(lastMarkdownContent(gateway.entityUpdates[0].card), lineA);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.cardCalls[0].replyTo, 'feishu:om_ck_split');
  assert.equal(gateway.cardCalls[0].card.header.subtitle.content, '续 2/2');
  assert.match(gateway.cardCalls[0].card.body.elements[0].content, /乙/);
  assert.deepEqual(store.entries().map((entry) => entry.dedupeKey), [
    replyKey('feishu:om_ck_split', {}, ':card'),
    `${replyKey('feishu:om_ck_split', {}, ':card')}:a1:cont:1`,
  ]);
  assert.equal(store.entries().every((entry) => entry.status === 'sent'), true);
});

test('an unknown final card update result marks the answer unknown without resending text', async (t) => {
  const gateway = createCardGateway({
    onUpdateCard() { throw new FeishuGatewayError('更新失败', { outcome: 'unknown' }); },
  });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  await settle();
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.updates.length, 1);
  assert.equal(gateway.calls.length, 0);
  assert.match(logger.warnings.join('\n'), /更新回复卡片失败/);
  const entries = store.entries();
  assert.deepEqual(entries.map((entry) => entry.dedupeKey), [replyKey('feishu:om_1', {}, ':card')]);
  assert.equal(entries[0].status, 'unknown');
});

test('thinking card send failure falls back to a text reply', async (t) => {
  const gateway = createCardGateway({
    onReplyCard() { throw new FeishuGatewayError('卡片发送失败', { outcome: 'failed' }); },
  });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.updates.length, 0);
  assert.equal(gateway.calls[0].text, '可以，部署环境现在正常。');
  assert.match(logger.warnings.join('\n'), /发送“正在处理”卡片失败/);
  const entries = store.entries();
  assert.deepEqual(entries.map((entry) => entry.dedupeKey), [replyKey('feishu:om_1', {}, ':card'), replyKey('feishu:om_1', {}, ':a1:text:0')]);
  assert.equal(entries[0].status, 'failed');
  assert.equal(entries[1].status, 'sent');
});

test('agent failure updates the thinking card to a short failure notice', async (t) => {
  const gateway = createCardGateway();
  const actions = createActions(() => { throw new Error('模型暂时不可用'); });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.updates.length === 1);
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.updates[0].messageId, 'feishu:om_card_1');
  assert.match(gateway.updates[0].card.body.elements[0].content, /没能生成回复/);
  assert.equal(gateway.calls.length, 0);
  assert.match(logger.warnings.join('\n'), /回复处理失败/);
  assert.equal(store.entries()[0].text, '抱歉，这次没能生成回复，请稍后再试。');
});

test('stopColleague during generation updates the thinking card to cancelled before resolving', async (t) => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions(({ signal }) => new Promise((resolve, reject) => {
    markStarted();
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  }));
  const gateway = createCardGateway();
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), store);
  await scheduler.runPending();
  await started;
  await pipeline.stopColleague('colleague-1');
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.updates.length, 1);
  assert.match(gateway.updates[0].card.body.elements[0].content, /已取消/);
  assert.equal(gateway.calls.length, 0);
  assert.deepEqual(logger.warnings, []);
  assert.equal(gateway.reactionsRemoved.length, 1);
  assert.equal(store.entries()[0].text, '已取消这次回复。');
});

test('dispose waits for an in-flight reply to finish within the grace window instead of cancelling it', async (t) => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let releaseAction;
  const actions = createActions(() => {
    markStarted();
    return new Promise((resolve) => {
      releaseAction = () => resolve({ text: '重载前完成的回复' });
    });
  });
  const gateway = createCardGateway();
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, shutdownGraceMs: 500 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_grace', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  const disposing = pipeline.dispose();
  releaseAction();
  await disposing;
  assert.equal(lastMarkdownContent(gateway.updates.at(-1).card), '重载前完成的回复');
  assert.equal(store.entries()[0].status, 'sent');
  assert.equal(store.entries()[0].text, '重载前完成的回复');
  assert.equal(gateway.updates.some((item) => JSON.stringify(item.card).includes('插件正在重载或服务重启')), false);
});

test('dispose timeout marks the interrupted reply as reload/service interruption instead of cancelled', async (t) => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let actionSignal = null;
  const actions = createActions(({ signal }) => new Promise((resolve, reject) => {
    actionSignal = signal;
    markStarted();
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  }));
  const gateway = createCardGateway();
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, shutdownGraceMs: 20 });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_interrupt', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  await pipeline.dispose();
  assert.equal(actionSignal.aborted, true);
  const finalCard = gateway.updates.at(-1).card;
  assert.equal(finalCard.header.template, 'orange');
  assert.match(JSON.stringify(finalCard), /插件正在重载或服务重启，这次回复被中断/);
  assert.equal(store.entries()[0].text, INTERRUPTED_TEXT);
  assert.equal(gateway.updates.some((item) => JSON.stringify(item.card).includes('已取消这次回复。')), false);
});

test('activity reports pending, queued and active replies and clears when idle', async (t) => {
  let releaseFirst;
  const actions = createActions(() => {
    if (actions.calls.length === 1) {
      return new Promise((resolve) => {
        releaseFirst = () => resolve({ text: '第一条完成' });
      });
    }
    return { text: '第二条完成' };
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, gateway, store, state } = setup(t, { actions, shutdownGraceMs: 50, colleague });
  const snapshots = [];
  pipeline.setActivityListener((activity) => snapshots.push(activity));
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1', contentText: '第一个问题', createdAt: 1_000 }), store);
  assert.equal(pipeline.getActivity().pendingMessages, 1);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  let activity = pipeline.getActivity();
  assert.equal(activity.idle, false);
  assert.equal(activity.activeReplies.length, 1);
  assert.equal(activity.activeReplies[0].colleagueId, 'colleague-1');
  assert.equal(activity.activeReplies[0].colleagueLabel, '小同');
  assert.equal(activity.activeReplies[0].chatId, 'feishu:oc_g1');
  assert.equal(activity.activeReplies[0].triggerMessageId, 'feishu:om_1');
  assert.equal(Number.isFinite(activity.activeReplies[0].startedAt), true);
  assert.equal(Number.isFinite(activity.activeReplies[0].elapsedMs), true);

  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_2', contentText: '第二个问题', createdAt: 2_000 }), store);
  await scheduler.runPending();
  await settle();
  activity = pipeline.getActivity();
  assert.equal(activity.pendingMessages, 0);
  assert.equal(activity.queuedBatches, 1);
  assert.equal(activity.activeReplies.length, 1);

  releaseFirst();
  await waitFor(() => gateway.calls.length === 2);
  await waitFor(() => pipeline.getActivity().idle === true);
  activity = pipeline.getActivity();
  assert.equal(activity.activeReplies.length, 0);
  assert.equal(activity.queuedBatches, 0);
  assert.equal(activity.pendingMessages, 0);
  assert.equal(snapshots.length > 0, true);
  assert.equal(snapshots.at(-1).idle, true);
});

test('private chat with card gateway shows the thinking card, updates it and removes the reaction', async (t) => {
  const gateway = createCardGateway();
  const { pipeline, scheduler, gate, store, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_dm1', chatId: 'feishu:oc_dm_1', chatType: 'p2p' }), store);
  assert.equal(scheduler.pending[0].delay, 1500);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.equal(gate.calls.length, 0);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.cardCalls[0].replyTo, 'feishu:om_dm1');
  assert.equal(gateway.cardCalls[0].options.replyInThread, false);
  assert.equal(gateway.cardCalls[0].card.body.elements[0].content, '**正在处理…**');
  assert.equal(gateway.updates.length, 1);
  assert.equal(gateway.updates[0].card.body.elements[0].content, '可以，部署环境现在正常。');
  assert.equal(gateway.updates[0].card.header.title.content, '小同');
  assert.deepEqual(gateway.reactionsAdded, [
    { colleagueId: 'colleague-1', messageId: 'feishu:om_dm1', emojiType: 'Status_PrivateMessage' },
    { colleagueId: 'colleague-1', messageId: 'feishu:om_dm1', emojiType: 'OnIt' },
  ]);
});

test('streaming progress updates the card while the agent runs and finalizes with the final answer', async (t) => {
  const gateway = createCardGateway();
  let ctx;
  const actions = createActions(({ onProgress }) => {
    assert.equal(typeof onProgress, 'function');
    onProgress({ type: 'assistant-start', turn: 1, step: 1 });
    onProgress({ type: 'text-delta', delta: '你' });
    ctx.state.now += 1000;
    onProgress({ type: 'text-delta', delta: '好' });
    onProgress({ type: 'assistant-message', text: '你好', hasToolCalls: false });
    onProgress({ type: 'turn-end', reason: 'completed' });
    return { text: '你好' };
  });
  ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_1' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.ok(gateway.updates.length >= 2);
  const streaming = gateway.updates[0];
  assert.equal(streaming.messageId, 'feishu:om_card_1');
  assert.match(streaming.card.body.elements[0].content, /^\*\*正在整理回答··\*\*<font color='grey'>·<\/font>$/);
  assert.equal(streaming.card.body.elements[1].content, "<font color='grey'>正在组织回答…</font>");
  assert.equal(streaming.card.body.elements[2].content, "<font color='grey'>已用时 1 秒</font>");
  assert.equal(streaming.card.body.elements.at(-1).content, '你好');
  const final = gateway.updates.at(-1);
  assert.equal(final.messageId, 'feishu:om_card_1');
  assert.deepEqual(final.card.body.elements, [
    { tag: 'markdown', content: '你好' },
    {
      tag: 'div',
      text: {
        tag: 'plain_text',
        content: `完成于 ${localMinute(ctx.state.now)}`,
        text_size: 'notation',
        text_color: 'grey',
        text_align: 'right',
      },
    },
  ]);
  assert.equal(gateway.calls.length, 0);
  assert.equal(ctx.store.entries()[0].text, '你好');
  assert.equal(ctx.store.entries()[0].status, 'sent');
  assert.equal(ctx.gate.calls.length, 1);
});

test('progress cards preview reasoning after the heartbeat throttle and never keep it in the final card', async (t) => {
  const gateway = createCardGateway();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const actions = createActions(async () => {
    await gate;
    return { text: '最终回答' };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_reasoning' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const onProgress = actions.calls[0].onProgress;

  onProgress({ type: 'assistant-start', turn: 1, step: 1 });
  onProgress({ type: 'reasoning-delta', delta: '先确认卡片固定骨架的来源，再决定修改位置。' });
  await settle();
  assert.equal(gateway.updates.length, 0);

  ctx.state.now += 1600;
  await ctx.scheduler.runIntervals();
  await waitFor(() => gateway.updates.length >= 1);
  const thinkingCard = gateway.updates.at(-1).card;
  assert.ok(thinkingCard.body.elements.some((element) => (
    element.tag === 'markdown' && element.content.includes("思考：先确认卡片固定骨架的来源")
  )));
  assert.equal(cardText(thinkingCard).includes('<at'), false);

  release();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  const final = gateway.updates.at(-1).card;
  assert.equal(lastMarkdownContent(final), '最终回答');
  assert.equal(cardText(final).includes('思考：'), false);
  assert.equal(cardText(final).includes('先确认卡片固定骨架的来源'), false);
  assert.equal(ctx.store.entries()[0].text, '最终回答');
});

test('progress card heartbeat refreshes elapsed status while the agent is busy', async (t) => {
  const gateway = createCardGateway();
  let release = null;
  const actions = createActions(({ onProgress }) => new Promise((resolve) => {
    onProgress({ type: 'assistant-start', turn: 1, step: 1 });
    onProgress({ type: 'tool-call', callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) });
    release = () => resolve({ text: '完成' });
  }));
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_busy' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => ctx.scheduler.intervals.length === 1);
  await waitFor(() => gateway.updates.length >= 1);
  await settle();
  const before = gateway.updates.length;
  ctx.state.now += 1000;
  await ctx.scheduler.runIntervals();
  await waitFor(() => gateway.updates.length > before);
  const text = cardText(gateway.updates.at(-1).card);
  assert.equal(ctx.scheduler.intervals[0].cleared, false);
  release();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(ctx.scheduler.intervals[0].cleared, true);
  assert.match(text, /已用时 1 秒/);
  assert.match(text, /正在运行命令/);
});

test('tool steps and waiting states are shown during a multi-step agent run', async (t) => {
  const gateway = createCardGateway();
  let ctx;
  const actions = createActions(async ({ onProgress }) => {
    onProgress({ type: 'assistant-start', turn: 1, step: 1 });
    onProgress({ type: 'text-delta', delta: '我先查一下。' });
    onProgress({ type: 'assistant-message', text: '我先查一下。', hasToolCalls: true });
    await settle();
    onProgress({ type: 'tool-call', callId: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: '部署' }) });
    await settle();
    onProgress({ type: 'paused', id: 'p1' });
    await settle();
    onProgress({ type: 'resumed', id: 'p1' });
    await settle();
    onProgress({ type: 'tool-result', callId: 'c1', isError: false });
    await settle();
    onProgress({ type: 'assistant-start', turn: 1, step: 2 });
    onProgress({ type: 'text-delta', delta: '结论是 A。' });
    onProgress({ type: 'assistant-message', text: '结论是 A。', hasToolCalls: false });
    await settle();
    onProgress({ type: 'turn-end', reason: 'completed' });
    return { text: '结论是 A。' };
  });
  ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_multi' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  const contents = gateway.updates.map((update) => cardText(update.card));
  assert.ok(contents.some((content) => content.includes('等待你的审批')));
  assert.ok(contents.some((content) => content.includes('搜索文件内容') && content.includes('部署') && content.includes('进行中')));
  assert.ok(contents.some((content) => content.includes('我先查一下')));
  const runningThinking = gateway.updates
    .map((update) => panelById(update.card, 'notes_panel'))
    .find(Boolean);
  assert.equal(runningThinking.expanded, false);
  assert.match(runningThinking.elements[0].content, /我先查一下/);
  const finalCard = gateway.updates.at(-1).card;
  assert.equal(finalCard.header.template, 'blue');
  const panel = finalCard.body.elements[0];
  assert.equal(panel.tag, 'collapsible_panel');
  assert.equal(panel.expanded, false);
  assert.match(panel.header.title.content, /执行过程/);
  assert.match(panel.header.title.content, /思考 1 条/);
  const stepsPanel = panel.elements.find((element) => element.element_id === 'steps_panel');
  const notesPanel = panel.elements.find((element) => element.element_id === 'notes_panel');
  assert.ok(stepsPanel);
  assert.ok(notesPanel);
  const stepRow = stepsPanel.elements[0];
  const stepContent = stepRow.columns[0].elements;
  assert.equal(stepContent[0].tag, 'column_set');
  assert.equal(stepContent[0].columns[0].elements[0].elements[0].text.content, '1');
  assert.equal(stepContent[0].columns[1].elements[0].elements[0].text.content, '搜索文件内容');
  assert.equal(stepContent[1].content, '`部署`');
  assert.match(notesPanel.elements[0].content, /我先查一下/);
  assert.equal(lastMarkdownContent(finalCard), '结论是 A。');
  assert.equal(finalCard.body.elements.some((element) => /正在处理|正在整理回答|等待你的审批/.test(element.content ?? '')), false);
  assert.equal(gateway.calls.length, 0);
});

test('slow progress cards coalesce instead of queuing, refresh elapsed and finalize promptly on close', async (t) => {
  const held = [];
  let holdProgress = true;
  const gateway = createCardGateway({
    onUpdateCard: () => {
      if (!holdProgress) return { messageId: 'feishu:om_card_1' };
      return new Promise((resolve) => {
        held.push({ resolve: () => resolve({ messageId: 'feishu:om_card_1' }) });
      });
    },
  });
  let ctx;
  let releaseAgent = null;
  const actions = createActions(({ onProgress }) => new Promise((resolve) => {
    onProgress({ type: 'assistant-start', turn: 1, step: 1 });
    onProgress({ type: 'tool-call', callId: 'c0', name: 'pwsh', arguments: JSON.stringify({ command: 'echo hi' }) });
    for (let index = 1; index <= 50; index += 1) {
      ctx.state.now += 200;
      onProgress({ type: 'tool-result', callId: `c${index - 1}`, isError: false });
      onProgress({ type: 'tool-call', callId: `c${index}`, name: 'read', arguments: JSON.stringify({ file_path: `src/file-${index}.js` }) });
    }
    releaseAgent = () => resolve({ text: '最终答案' });
  }));
  ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_slow' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.updates.length === 1 && held.length === 1);
  const before = gateway.updates.length;
  ctx.state.now += 1000;
  await ctx.scheduler.runIntervals();
  await settle();
  assert.equal(gateway.updates.length, before);
  assert.equal(held.length, 1);

  holdProgress = false;
  held.shift().resolve();
  await waitFor(() => gateway.updates.length === 2);
  const latestText = cardText(gateway.updates.at(-1).card);
  assert.match(latestText, /已用时 11 秒/);
  assert.match(latestText, /正在读取/);
  assert.match(latestText, /file-50\.js/);
  assert.ok(gateway.updates.length <= 3);

  releaseAgent();
  await waitFor(() => gateway.updates.length >= 3);
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  const final = gateway.updates.at(-1).card;
  assert.equal(lastMarkdownContent(final), '最终答案');
  assert.equal(ctx.store.entries()[0].text, '最终答案');
  assert.equal(ctx.store.entries()[0].status, 'sent');
  assert.equal(gateway.updates.length, 3);
});

test('CardKit flow creates a streaming card, updates the final card, closes streaming and follows title updates', async (t) => {
  const gateway = createCardKitGateway();
  const actions = createActions({ text: '可以，部署环境现在正常。', sessionId: 'session-ck' });
  let titleChange = null;
  actions.watchSessionTitle = (sessionId, onChange) => {
    assert.equal(sessionId, 'session-ck');
    titleChange = onChange;
    return { title: '', dispose() {} };
  };
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_ck1' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);

  assert.equal(gateway.cardCalls.length, 0);
  assert.equal(gateway.updates.length, 0);
  assert.equal(gateway.createdCards.length, 1);
  const initial = gateway.createdCards[0].card;
  assert.equal(initial.schema, '2.0');
  assert.equal(initial.config.update_multi, true);
  assert.equal(initial.config.streaming_mode, true);
  assert.deepEqual(
    initial.body.elements.map((element) => element.element_id),
    ['status', 'status_detail', 'status_meta'],
  );
  assert.equal(gateway.entityReplies.length, 1);
  assert.equal(gateway.entityReplies[0].cardId, 'card_1');
  assert.equal(gateway.entityReplies[0].replyTo, 'feishu:om_ck1');
  assert.equal(gateway.entityUpdates.length, 1);
  assert.equal(gateway.entityUpdates[0].sequence, 1);
  assert.equal(gateway.entityUpdates[0].card.config.streaming_mode, false);
  assert.equal(lastMarkdownContent(gateway.entityUpdates[0].card), '可以，部署环境现在正常。');
  assert.equal(gateway.settingsUpdates.length, 1);
  assert.equal(gateway.settingsUpdates[0].sequence, 2);
  assert.deepEqual(gateway.settingsUpdates[0].settings, { config: { streaming_mode: false } });
  assert.deepEqual(gateway.cardkitOps.map((op) => op.sequence), [1, 2]);
  assert.equal(store.entries()[0].text, '可以，部署环境现在正常。');
  assert.equal(store.entries()[0].status, 'sent');

  assert.equal(typeof titleChange, 'function');
  titleChange('部署排查完成');
  await waitFor(() => gateway.entityUpdates.length === 2);
  assert.equal(gateway.entityUpdates[1].card.header.title.content, '部署排查完成');
  assert.equal(gateway.entityUpdates[1].sequence, 3);
  assert.equal(gateway.updates.length, 0);
});

test('CardKit progress streams answer text through element content updates with monotonic sequences', async (t) => {
  const gateway = createCardKitGateway();
  let ctx;
  const flush = async (advance = 300) => {
    ctx.state.now += advance;
    await ctx.scheduler.runPending();
    await settle();
  };
  const actions = createActions(async ({ onProgress }) => {
    onProgress({ type: 'assistant-start', turn: 1, step: 1 });
    await settle();
    onProgress({ type: 'text-delta', delta: '你' });
    await flush();
    onProgress({ type: 'text-delta', delta: '好' });
    await flush();
    onProgress({ type: 'text-delta', delta: '！' });
    await flush();
    onProgress({ type: 'assistant-message', text: '你好！', hasToolCalls: false });
    onProgress({ type: 'turn-end', reason: 'completed' });
    await settle();
    return { text: '你好！', sessionId: 'session-ck2' };
  });
  ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_ck2' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);

  assert.ok(gateway.entityUpdates.length >= 2);
  assert.ok(gateway.elementUpdates.length >= 2);
  assert.deepEqual(gateway.elementUpdates.slice(0, 2).map((entry) => entry.content), ['你好', '你好！']);
  assert.ok(gateway.elementUpdates.every((entry) => entry.elementId === 'answer' && entry.cardId === 'card_1'));
  const operations = gateway.cardkitOps.map((op) => op.sequence);
  assert.deepEqual(operations, operations.map((_, index) => index + 1));
  const lastEntityUpdate = gateway.entityUpdates.at(-1);
  assert.equal(lastEntityUpdate.card.config.streaming_mode, false);
  assert.equal(lastMarkdownContent(lastEntityUpdate.card), '你好！');
  assert.equal(gateway.cardkitOps.at(-1).kind, 'settings');
  assert.deepEqual(gateway.settingsUpdates.at(-1).settings, { config: { streaming_mode: false } });
  assert.equal(ctx.store.entries()[0].text, '你好！');
});

test('CardKit progress reopens streaming mode before the 10 minute window expires', async (t) => {
  const gateway = createCardKitGateway();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const actions = createActions(async () => {
    await gate;
    return { text: '第一段完成', sessionId: 'session-ck-long' };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_ck_long' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const onProgress = actions.calls[0].onProgress;
  const flush = async (advance) => {
    ctx.state.now += advance;
    await ctx.scheduler.runPending();
    await settle();
  };

  onProgress({ type: 'assistant-start', turn: 1, step: 1 });
  onProgress({ type: 'text-delta', delta: '第一段' });
  await flush(300);
  assert.equal(gateway.entityUpdates.at(-1).card.config.streaming_mode, true);

  onProgress({ type: 'text-delta', delta: '，继续' });
  ctx.state.now += 9 * 60 * 1000 + 30 * 1000;
  await ctx.scheduler.runIntervals();
  await settle();
  assert.equal(gateway.settingsUpdates.length, 1);
  assert.equal(gateway.settingsUpdates[0].settings.config.streaming_mode, true);
  assert.equal(gateway.settingsUpdates[0].settings.config.streaming_config.print_strategy, 'fast');
  assert.match(ctx.logger.infos.join('\n'), /CardKit 流式模式已重新开启/);
  const renewed = gateway.entityUpdates.at(-1);
  assert.equal(renewed.card.config.streaming_mode, true);
  assert.match(JSON.stringify(renewed.card), /第一段，继续/);

  onProgress({ type: 'text-delta', delta: '，再继续' });
  await flush(300);
  assert.ok(gateway.elementUpdates.length >= 1);
  assert.equal(gateway.elementUpdates.at(-1).content, '第一段，继续，再继续');
  const operations = gateway.cardkitOps.map((op) => op.sequence);
  assert.deepEqual(operations, operations.map((_, index) => index + 1));

  release();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.settingsUpdates.length, 2);
  assert.deepEqual(gateway.settingsUpdates[1].settings, { config: { streaming_mode: false } });
  const final = gateway.entityUpdates.at(-1);
  assert.equal(final.card.config.streaming_mode, false);
  assert.equal(lastMarkdownContent(final.card), '第一段完成');
  assert.equal(ctx.store.entries()[0].text, '第一段完成');
  assert.equal(ctx.store.entries()[0].status, 'sent');
});

test('CardKit streaming timeout errors reopen streaming mode and continue refreshing', async (t) => {
  let contentFailure = true;
  const gateway = createCardKitGateway({
    onUpdateContent: () => {
      if (!contentFailure) return;
      contentFailure = false;
      throw new FeishuGatewayError('流式更新卡片文本失败（code 200850）：Card streaming timeout', {
        outcome: 'failed',
        code: 200850,
      });
    },
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const actions = createActions(async () => {
    await gate;
    return { text: '最终回答', sessionId: 'session-ck-stream-err' };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_ck_stream_err' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const onProgress = actions.calls[0].onProgress;
  const flush = async (advance) => {
    ctx.state.now += advance;
    await ctx.scheduler.runPending();
    await settle();
  };

  onProgress({ type: 'assistant-start', turn: 1, step: 1 });
  onProgress({ type: 'text-delta', delta: '你好' });
  await flush(300);
  assert.equal(gateway.elementUpdates.length, 0);
  assert.match(JSON.stringify(gateway.entityUpdates.at(-1).card), /你好/);

  onProgress({ type: 'text-delta', delta: '！' });
  await flush(300);
  assert.equal(gateway.elementUpdates.length, 1);
  assert.match(ctx.logger.warnings.join('\n'), /CardKit 流式正文更新失败，尝试重新开启流式模式/);
  assert.match(ctx.logger.infos.join('\n'), /CardKit 流式模式已重新开启/);
  assert.equal(gateway.settingsUpdates.length, 1);
  assert.equal(gateway.settingsUpdates[0].settings.config.streaming_mode, true);
  assert.equal(gateway.settingsUpdates[0].settings.config.streaming_config.print_strategy, 'fast');
  assert.equal(gateway.entityUpdates.at(-1).card.config.streaming_mode, true);

  await flush(300);
  assert.match(JSON.stringify(gateway.entityUpdates.at(-1).card), /你好！/);
  assert.equal(gateway.entityUpdates.at(-1).card.config.streaming_mode, true);

  onProgress({ type: 'text-delta', delta: '继续' });
  await flush(300);
  const latest = gateway.elementUpdates.length > 1
    ? gateway.elementUpdates.at(-1).content
    : JSON.stringify(gateway.entityUpdates.at(-1).card);
  assert.match(latest, /你好！继续/);
  const operations = gateway.cardkitOps.map((op) => op.sequence);
  assert.deepEqual(operations, operations.map((_, index) => index + 1));

  release();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.settingsUpdates.length, 2);
  assert.deepEqual(gateway.settingsUpdates[1].settings, { config: { streaming_mode: false } });
  assert.equal(gateway.entityUpdates.at(-1).card.config.streaming_mode, false);
  assert.equal(lastMarkdownContent(gateway.entityUpdates.at(-1).card), '最终回答');
  assert.equal(ctx.store.entries()[0].text, '最终回答');
  assert.equal(ctx.store.entries()[0].status, 'sent');
});

test('CardKit streaming renewal failures fall back to plain full-card updates', async (t) => {
  const gateway = createCardKitGateway({
    onUpdateSettings: () => {
      throw new FeishuGatewayError('更新卡片配置失败（code 300122）', { outcome: 'failed', code: 300122 });
    },
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const actions = createActions(async () => {
    await gate;
    return { text: '最终回答', sessionId: 'session-ck-renew-fail' };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_ck_renew_fail' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const onProgress = actions.calls[0].onProgress;
  const flush = async (advance) => {
    ctx.state.now += advance;
    await ctx.scheduler.runPending();
    await settle();
  };

  onProgress({ type: 'assistant-start', turn: 1, step: 1 });
  onProgress({ type: 'text-delta', delta: '第一段' });
  await flush(300);
  onProgress({ type: 'text-delta', delta: '，继续' });
  ctx.state.now += 9 * 60 * 1000 + 30 * 1000;
  await ctx.scheduler.runIntervals();
  await settle();
  assert.equal(gateway.settingsUpdates.length, 1);
  assert.match(ctx.logger.warnings.join('\n'), /CardKit 流式续期失败（第 1 次，1000ms 后重试）/);
  assert.equal(gateway.entityUpdates.at(-1).card.config.streaming_mode, true);

  await flush(1200);
  assert.equal(gateway.settingsUpdates.length, 2);
  assert.match(ctx.logger.warnings.join('\n'), /CardKit 流式续期失败，改为非流式全量更新/);
  const fallback = gateway.entityUpdates.at(-1);
  assert.equal(fallback.card.config.streaming_mode, false);
  assert.match(JSON.stringify(fallback.card), /第一段，继续/);
  const elementUpdatesAfterFallback = gateway.elementUpdates.length;

  onProgress({ type: 'text-delta', delta: '，再继续' });
  await flush(1200);
  assert.equal(gateway.elementUpdates.length, elementUpdatesAfterFallback);
  assert.match(JSON.stringify(gateway.entityUpdates.at(-1).card), /第一段，继续，再继续/);

  release();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.settingsUpdates.length, 2);
  const final = gateway.entityUpdates.at(-1);
  assert.equal(final.card.config.streaming_mode, false);
  assert.equal(lastMarkdownContent(final.card), '最终回答');
  const operations = gateway.cardkitOps.map((op) => op.sequence);
  assert.deepEqual(operations, operations.map((_, index) => index + 1));
  assert.equal(ctx.store.entries()[0].text, '最终回答');
});

test('CardKit progress retries a transient answer element failure in streaming mode', async (t) => {
  let failuresLeft = 1;
  const gateway = createCardKitGateway({
    onUpdateContent: () => {
      if (failuresLeft <= 0) return;
      failuresLeft -= 1;
      throw new FeishuGatewayError('流式更新卡片文本失败：socket hang up', { outcome: 'unknown' });
    },
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const actions = createActions(async () => {
    await gate;
    return { text: '最终回答', sessionId: 'session-ck-answer-retry' };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_ck_answer_retry' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const onProgress = actions.calls[0].onProgress;
  const flush = async (advance) => {
    ctx.state.now += advance;
    await ctx.scheduler.runPending();
    await settle();
  };

  onProgress({ type: 'assistant-start', turn: 1, step: 1 });
  onProgress({ type: 'text-delta', delta: '你好' });
  await flush(300);
  onProgress({ type: 'text-delta', delta: '！' });
  await flush(300);
  assert.equal(gateway.elementUpdates.length, 1);
  assert.equal(gateway.settingsUpdates.length, 0);
  assert.match(ctx.logger.warnings.join('\n'), /CardKit 流式正文更新失败（第 1 次，1000ms 后重试）/);
  assert.equal(gateway.entityUpdates.at(-1).card.config.streaming_mode, true);

  await flush(1200);
  assert.equal(gateway.elementUpdates.length, 2);
  assert.equal(gateway.elementUpdates.at(-1).content, '你好！');
  assert.equal(gateway.settingsUpdates.length, 0);

  release();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.settingsUpdates.length, 1);
  assert.deepEqual(gateway.settingsUpdates[0].settings, { config: { streaming_mode: false } });
  assert.equal(lastMarkdownContent(gateway.entityUpdates.at(-1).card), '最终回答');
  const operations = gateway.cardkitOps.map((op) => op.sequence);
  assert.deepEqual(operations, operations.map((_, index) => index + 1));
  assert.equal(ctx.store.entries()[0].text, '最终回答');
  assert.equal(ctx.store.entries()[0].status, 'sent');
  assert.ok(ctx.store.entries().some((entry) => entry.purpose === 'card' && entry.kind === 'card'));
});

test('CardKit progress retries transient full-card update failures instead of stopping', async (t) => {
  const gateway = createCardKitGateway({
    onUpdateEntity: ({ sequence }) => {
      if (sequence !== 1) return;
      throw new FeishuGatewayError('更新卡片实体失败：Request failed with status code 500', { outcome: 'unknown' });
    },
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const actions = createActions(async () => {
    await gate;
    return { text: '最终回答', sessionId: 'session-ck-retry' };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_ck_retry' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const onProgress = actions.calls[0].onProgress;

  onProgress({ type: 'session-title', title: '长任务' });
  await settle();
  assert.equal(gateway.entityUpdates.length, 1);
  assert.match(ctx.logger.warnings.join('\n'), /CardKit 进度卡片更新失败（第 1 次，1000ms 后重试）/);

  ctx.state.now += 1200;
  await ctx.scheduler.runPending();
  await settle();
  assert.equal(gateway.entityUpdates.length, 2);
  assert.equal(gateway.entityUpdates.at(-1).sequence, 2);
  assert.equal(gateway.entityUpdates.at(-1).card.header.title.content, '长任务');

  onProgress({ type: 'text-delta', delta: '进行中' });
  ctx.state.now += 300;
  await ctx.scheduler.runPending();
  await settle();
  assert.match(JSON.stringify(gateway.entityUpdates.at(-1).card), /进行中/);

  onProgress({ type: 'text-delta', delta: '，继续' });
  ctx.state.now += 300;
  await ctx.scheduler.runPending();
  await settle();
  const latest = gateway.elementUpdates.length > 0
    ? gateway.elementUpdates.at(-1).content
    : JSON.stringify(gateway.entityUpdates.at(-1).card);
  assert.match(latest, /进行中，继续/);

  release();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.settingsUpdates.length, 1);
  assert.deepEqual(gateway.settingsUpdates[0].settings, { config: { streaming_mode: false } });
  assert.equal(lastMarkdownContent(gateway.entityUpdates.at(-1).card), '最终回答');
  assert.equal(gateway.entityUpdates.at(-1).card.config.streaming_mode, false);
  const operations = gateway.cardkitOps.map((op) => op.sequence);
  assert.deepEqual(operations, operations.map((_, index) => index + 1));
  assert.equal(ctx.store.entries()[0].text, '最终回答');
  assert.equal(ctx.store.entries()[0].status, 'sent');
});

test('progress cards upload the spinner image once per colleague and reuse the persisted key', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-spinner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'loading-spinners.json');
  const uploads = [];
  const gateway = createCardKitGateway();
  gateway.uploadImage = async (colleagueId, imagePath) => {
    uploads.push({ colleagueId, imagePath });
    return { imageKey: 'img_spinner_cached' };
  };
  const first = setup(t, {
    gateway,
    actions: createActions({ text: '第一轮回答', sessionId: 'session-spin-1' }),
    spinnerCacheFile: cacheFile,
  });
  first.pipeline.accept(first.state.colleague, message({ messageId: 'feishu:om_spin_1' }), first.store);
  await first.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(uploads.length, 1);
  assert.equal(path.basename(uploads[0].imagePath), 'loading-spinner.gif');
  const statusRow = gateway.createdCards[0].card.body.elements[0];
  assert.equal(statusRow.tag, 'column_set');
  const spinner = statusRow.columns[0].elements[0];
  assert.equal(spinner.tag, 'img');
  assert.equal(spinner.img_key, 'img_spinner_cached');
  assert.equal(spinner.size, '16px 16px');
  assert.equal(spinner.transparent, true);
  assert.equal(spinner.preview, false);
  assert.match(statusRow.columns[1].elements[0].content, /正在处理/);
  assert.equal(first.store.entries()[0].text, '第一轮回答');
  const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
  assert.equal(cached.version, 2);
  assert.equal(cached.colleagues['colleague-1'].imageKey, 'img_spinner_cached');
  assert.match(cached.colleagues['colleague-1'].assetFingerprint, /^[0-9a-f]{64}$/);

  const restartedGateway = createCardKitGateway();
  let restartedUploads = 0;
  restartedGateway.uploadImage = async () => {
    restartedUploads += 1;
    return { imageKey: 'img_spinner_new' };
  };
  const restarted = setup(t, {
    gateway: restartedGateway,
    actions: createActions({ text: '第二轮回答', sessionId: 'session-spin-2' }),
    spinnerCacheFile: cacheFile,
  });
  restarted.pipeline.accept(restarted.state.colleague, message({ messageId: 'feishu:om_spin_2' }), restarted.store);
  await restarted.scheduler.runPending();
  await waitFor(() => restartedGateway.reactionsRemoved.length === 1);
  assert.equal(restartedUploads, 0);
  const restartedRow = restartedGateway.createdCards[0].card.body.elements[0];
  assert.equal(restartedRow.tag, 'column_set');
  assert.equal(restartedRow.columns[0].elements[0].img_key, 'img_spinner_cached');
});

test('spinner cache entries from an old format or an old asset fingerprint are re-uploaded', async (t) => {
  const seeds = [
    ['legacy-version', { version: 1, colleagues: { 'colleague-1': { imageKey: 'img_spinner_legacy', appId: '' } } }],
    ['stale-fingerprint', {
      version: 2,
      colleagues: { 'colleague-1': { imageKey: 'img_spinner_stale', appId: '', assetFingerprint: 'stale-fingerprint' } },
    }],
  ];
  for (const [label, seed] of seeds) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `colleague-spinner-${label}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cacheFile = path.join(dir, 'loading-spinners.json');
    await writeFile(cacheFile, JSON.stringify(seed), 'utf8');
    const uploads = [];
    const gateway = createCardKitGateway();
    gateway.uploadImage = async (colleagueId, imagePath) => {
      uploads.push({ colleagueId, imagePath });
      return { imageKey: `img_spinner_${label}` };
    };
    const ctx = setup(t, {
      gateway,
      actions: createActions({ text: '缓存失效后重传的回答', sessionId: `session-spin-${label}` }),
      spinnerCacheFile: cacheFile,
    });
    ctx.pipeline.accept(ctx.state.colleague, message({ messageId: `feishu:om_spin_${label}` }), ctx.store);
    await ctx.scheduler.runPending();
    await waitFor(() => gateway.reactionsRemoved.length === 1);
    assert.equal(uploads.length, 1, label);
    const row = gateway.createdCards[0].card.body.elements[0];
    assert.equal(row.tag, 'column_set', label);
    assert.equal(row.columns[0].elements[0].img_key, `img_spinner_${label}`, label);
    const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
    assert.equal(cached.version, 2, label);
    assert.equal(cached.colleagues['colleague-1'].imageKey, `img_spinner_${label}`, label);
    assert.match(cached.colleagues['colleague-1'].assetFingerprint, /^[0-9a-f]{64}$/, label);
  }
});

test('spinner upload failures fall back to plain status rows and retry after the cooldown', async (t) => {
  let attempts = 0;
  const gateway = createCardKitGateway();
  gateway.uploadImage = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new FeishuGatewayError('上传图片失败（code 230027）', { outcome: 'failed', code: 230027 });
    }
    return { imageKey: 'img_spinner_retry' };
  };
  let reply = 0;
  const actions = createActions(async () => {
    reply += 1;
    return { text: `第 ${reply} 轮回答`, sessionId: `session-spin-fail-${reply}` };
  });
  const ctx = setup(t, { gateway, actions });
  for (const [index, advance] of [[1, 0], [2, 40_000]]) {
    if (advance > 0) ctx.state.now += advance;
    ctx.pipeline.accept(ctx.state.colleague, message({ messageId: `feishu:om_spin_fail_${index}` }), ctx.store);
    await ctx.scheduler.runPending();
    await waitFor(() => gateway.reactionsRemoved.length === index);
  }
  assert.equal(attempts, 1);
  assert.equal(gateway.createdCards[0].card.body.elements[0].tag, 'markdown');
  assert.equal(gateway.createdCards[1].card.body.elements[0].tag, 'markdown');
  assert.match(ctx.logger.warnings.join('\n'), /上传进度转圈图失败，暂时使用无图状态行/);

  ctx.state.now += 5 * 60 * 1000;
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_spin_fail_3' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 3);
  assert.equal(attempts, 2);
  const row = gateway.createdCards[2].card.body.elements[0];
  assert.equal(row.tag, 'column_set');
  assert.equal(row.columns[0].elements[0].img_key, 'img_spinner_retry');
  assert.equal(ctx.store.entries().filter((entry) => entry.status === 'sent').length, 3);
});

test('a spinner card creation failure clears the cached image, retries without it and re-uploads on the next reply', async (t) => {
  const gateway = createCardKitGateway();
  let createCalls = 0;
  let uploads = 0;
  const createdCards = [];
  gateway.createCardEntity = async (colleagueId, card) => {
    createCalls += 1;
    createdCards.push(card);
    if (createCalls === 1) {
      throw new FeishuGatewayError('生成卡片内容失败（code 200220）', { outcome: 'failed', code: 200220 });
    }
    return { cardId: `card_${createCalls}` };
  };
  gateway.uploadImage = async () => {
    uploads += 1;
    return { imageKey: `img_spinner_${uploads}` };
  };
  let reply = 0;
  const actions = createActions(async () => {
    reply += 1;
    return { text: `第 ${reply} 轮回答`, sessionId: `session-spin-create-${reply}` };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_spin_create_1' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(uploads, 1);
  assert.equal(createCalls, 2);
  const first = createdCards[0].body.elements[0];
  assert.equal(first.tag, 'column_set');
  assert.equal(first.columns[0].elements[0].img_key, 'img_spinner_1');
  assert.equal(createdCards[1].body.elements[0].tag, 'markdown');
  assert.match(ctx.logger.warnings.join('\n'), /清掉转圈图缓存并改为无图重试/);
  assert.equal(ctx.store.entries()[0].status, 'sent');

  ctx.state.now += 40_000;
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_spin_create_2' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.equal(uploads, 2);
  assert.equal(createCalls, 3);
  const retried = createdCards[2].body.elements[0];
  assert.equal(retried.tag, 'column_set');
  assert.equal(retried.columns[0].elements[0].img_key, 'img_spinner_2');
  assert.equal(ctx.store.entries().filter((entry) => entry.status === 'sent').length, 2);
});

test('CardKit entity creation failure falls back to the PATCH card and backs off', async (t) => {
  let attempts = 0;
  const gateway = createCardKitGateway({
    onCreate: () => {
      attempts += 1;
      throw new FeishuGatewayError('missing cardkit permission', { outcome: 'failed', code: 230027 });
    },
  });
  const actions = createActions({ text: '最终回答', sessionId: 'session-ck3' });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_ck3' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(attempts, 1);
  assert.equal(gateway.cardCalls.length, 1);
  assert.match(JSON.stringify(gateway.cardCalls[0].card), /正在处理/);
  assert.equal(gateway.updates.length, 1);
  assert.equal(lastMarkdownContent(gateway.updates[0].card), '最终回答');
  assert.equal(gateway.entityReplies.length, 0);
  assert.equal(store.entries()[0].text, '最终回答');
  assert.match(logger.warnings.join('\n'), /创建 CardKit 卡片实体失败，暂时回退 PATCH 卡片/);

  state.now += 40_000;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_ck4' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.equal(attempts, 1);
  assert.equal(gateway.cardCalls.length, 2);
  assert.equal(gateway.updates.length, 2);
});

test('CardKit entity reply rejection falls back to the PATCH card', async (t) => {
  const gateway = createCardKitGateway({
    onReply: () => {
      throw new FeishuGatewayError('reply failed', { outcome: 'failed' });
    },
  });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_ck5' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.entityReplies.length, 0);
  assert.equal(gateway.cardCalls.length, 1);
  assert.equal(gateway.updates.length, 1);
  assert.equal(lastMarkdownContent(gateway.updates[0].card), '可以，部署环境现在正常。');
  assert.equal(gateway.calls.length, 0);
  const entries = store.entries();
  assert.deepEqual(entries.map((entry) => entry.dedupeKey), [replyKey('feishu:om_ck5', {}, ':card')]);
  assert.equal(entries[0].status, 'sent');
  assert.equal(entries[0].text, '可以，部署环境现在正常。');
  assert.match(logger.warnings.join('\n'), /回退 PATCH 卡片/);
});

test('an unknown CardKit reply outcome does not resend the card and falls back to text', async (t) => {
  const gateway = createCardKitGateway({
    onReply: () => {
      throw new FeishuGatewayError('network timeout', { outcome: 'unknown' });
    },
  });
  const { pipeline, scheduler, store, logger, state } = setup(t, { gateway });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_ck6' }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  assert.equal(gateway.cardCalls.length, 0);
  assert.equal(gateway.calls.length, 1);
  assert.equal(gateway.calls[0].text, '可以，部署环境现在正常。');
  const entries = store.entries();
  assert.deepEqual(entries.map((entry) => entry.dedupeKey), [replyKey('feishu:om_ck6', {}, ':card'), replyKey('feishu:om_ck6', {}, ':a1:text:0')]);
  assert.equal(entries[0].status, 'unknown');
  assert.equal(entries[1].status, 'sent');
  assert.match(logger.warnings.join('\n'), /发送 CardKit 卡片失败/);
});

test('a failed agent run keeps the tool process collapsed and marks the card as failed', async (t) => {
  const gateway = createCardGateway();
  const actions = createActions(({ onProgress }) => {
    onProgress({ type: 'tool-call', callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'src/cards.js' }) });
    onProgress({ type: 'tool-result', callId: 'c1', isError: false });
    throw new Error('模型暂时不可用');
  });
  const { pipeline, scheduler, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_fail_tools' }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);
  const failedCard = gateway.updates.at(-1).card;
  assert.equal(failedCard.header.template, 'red');
  assert.equal(failedCard.body.elements[0].tag, 'collapsible_panel');
  assert.equal(failedCard.body.elements[0].expanded, false);
  const failedStep = failedCard.body.elements[0].elements[0].elements[0];
  assert.equal(failedStep.columns[0].elements[0].columns[1].elements[0].elements[0].text.content, '读取');
  assert.match(failedStep.columns[0].elements[1].content, /`cards\.js`/);
  assert.match(failedCard.body.elements.at(-1).content, /没能生成回复/);
});

test('buildActionPrompt adds a recalled history context only when present', () => {
  const recalled = [message({ messageId: 'feishu:om_old', contentText: '旧话题：部署窗口在周四' })];
  const withRecall = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [message({ messageId: 'feishu:om_new' })],
    recalledMessages: recalled,
    now: 1_700_000_010_000,
  });
  assert.equal(withRecall.prompt, 'Alice：小同，部署现在能用吗？');
  const recallContext = withRecall.injectedContext.find((item) => item.summary.startsWith('可能相关的历史群聊记录'));
  assert.ok(recallContext);
  assert.match(recallContext.text, /可能相关的历史群聊记录/);
  assert.match(recallContext.text, /旧话题：部署窗口在周四/);
  assert.equal(recallContext.text.includes('小同，部署现在能用吗？'), false);
  const recallIndex = withRecall.injectedContext.indexOf(recallContext);
  assert.equal(withRecall.injectedContext.some((item) => item.text.includes('【回复要求')), false);
  assert.ok(recallIndex >= 0);
  const without = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [message({ messageId: 'feishu:om_new' })],
    now: 1_700_000_010_000,
  });
  assert.equal(without.injectedContext.some((item) => item.text.includes('可能相关的历史群聊记录')), false);
});

test('action prompt includes same-chat recalled history and thread messages without other chats', async (t) => {
  const store = new FakeStore([]);
  const old = message({ messageId: 'feishu:om_old', chatId: 'feishu:oc_g1', contentText: '部署窗口定在周四下午', createdAt: 1_000 });
  const other = message({ messageId: 'feishu:om_other', chatId: 'feishu:oc_g2', contentText: '部署窗口定在周四下午', createdAt: 1_000 });
  const thread = message({ messageId: 'feishu:om_thread', chatId: 'feishu:oc_g1', threadId: 'feishu:omt_1', contentText: '话题里的补充说明', createdAt: 2_000 });
  const deleted = message({ messageId: 'feishu:om_deleted', chatId: 'feishu:oc_g1', contentText: '已删除的旧消息', deleted: true, createdAt: 1_500 });
  store.searchMessagesInChat = () => [old, other, deleted, message({ messageId: 'feishu:om_now', chatId: 'feishu:oc_g1', contentText: '当前消息' })];
  store.listThreadMessages = (chatId, options) => (chatId === 'feishu:oc_g1' && options.threadId === 'feishu:omt_1' ? [thread] : []);
  const { pipeline, scheduler, actions, state } = setup(t, { store });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_now', chatId: 'feishu:oc_g1', threadId: 'feishu:omt_1', contentText: '部署窗口定在什么时候？',
  }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const call = actions.calls[0];
  assert.equal(call.prompt, 'Alice：部署窗口定在什么时候？');
  const text = actionText(call);
  assert.match(text, /可能相关的历史群聊记录/);
  assert.match(text, /\[feishu:om_old\].*部署窗口定在周四下午/);
  assert.match(text, /\[feishu:om_thread\].*话题里的补充说明/);
  assert.equal(text.includes('[feishu:om_other]'), false);
  assert.equal(text.includes('已删除的旧消息'), false);
  assert.equal(text.includes('[feishu:om_now]'), false);
});

test('pipeline passes the approval context to the agent runtime when a broker is configured', async (t) => {
  const broker = { async request() { return 'rejected'; } };
  const getColleagues = () => [state.colleague, { id: 'colleague-2', workspace: 'C:\\colleagues\\other' }, { id: 'colleague-3' }];
  const { pipeline, scheduler, actions, state } = setup(t, { approvalBroker: broker, getColleagues });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_1' }), null);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const context = actions.calls[0].approvalContext;
  assert.equal(context.approvalBroker, broker);
  assert.equal(context.chatId, 'feishu:oc_g1');
  assert.equal(context.replyToMessageId, 'feishu:om_1');
  assert.equal(context.requesterName, 'Alice');
  assert.equal(context.replyInThread, true);
  assert.deepEqual(context.triggerers, [{ id: 'ou_alice', name: 'Alice' }]);
  assert.deepEqual(context.otherWorkspaces, ['C:\\colleagues\\other']);
});

test('messages in different topics batch separately, carry topic context and reply in thread', async (t) => {
  const recent = [
    message({ messageId: 'feishu:om_root_a', chatId: 'feishu:oc_g1', contentText: '话题A的根消息', createdAt: 1_000 }),
    message({ messageId: 'feishu:om_a1', chatId: 'feishu:oc_g1', rootId: 'feishu:om_root_a', threadId: 'feishu:omt_a', contentText: '话题A补充', createdAt: 1_100 }),
  ];
  const store = new FakeStore(recent);
  store.listThreadMessages = (chatId, { rootId, threadId }) => {
    if (chatId !== 'feishu:oc_g1') return [];
    if ((rootId || threadId) === 'feishu:om_root_a') return recent;
    return [];
  };
  store.getMessage = (messageId) => recent.find((item) => item.messageId === messageId) ?? null;
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const { pipeline, scheduler, gate, actions, gateway, state } = setup(t, { store, colleague });
  const topicA = message({ messageId: 'feishu:om_a2', rootId: 'feishu:om_root_a', threadId: 'feishu:omt_a', contentText: 'A问题', createdAt: 2_000 });
  const topicB = message({ messageId: 'feishu:om_b1', rootId: 'feishu:om_root_b', threadId: 'feishu:omt_b', contentText: 'B问题', createdAt: 2_100 });
  pipeline.accept(state.colleague, topicA, store);
  pipeline.accept(state.colleague, topicB, store);
  assert.equal(scheduler.pending.length, 2);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 2);
  assert.equal(actions.calls.length, 2);
  const callA = actions.calls.find((call) => call.prompt.includes('A问题'));
  const callB = actions.calls.find((call) => call.prompt.includes('B问题'));
  assert.equal(callA.prompt, 'Alice：A问题');
  assert.equal(callB.prompt, 'Alice：B问题');
  assert.equal(callA.threadKey, 'feishu:om_root_a');
  assert.equal(callA.isTopic, true);
  const textA = actionText(callA);
  assert.match(textA, /本话题上下文/);
  assert.match(textA, /\[feishu:om_root_a\].*话题A的根消息/);
  assert.equal(textA.includes('B问题'), false);
  assert.equal(callB.threadKey, 'feishu:om_root_b');
  assert.equal(callB.isTopic, true);
  assert.equal(actionText(callB).includes('[feishu:om_root_a]'), false);
  const replyB = gateway.calls.find((call) => call.replyTo === 'feishu:om_b1');
  assert.equal(replyB.options.replyInThread, true);
  const gateB = gate.calls.find((call) => call.batch.some((item) => item.messageId === 'feishu:om_b1'));
  assert.equal(gateB.isTopic, true);
  assert.equal(gateB.contextMessages.some((item) => item.messageId === 'feishu:om_root_a'), false);
});

test('a topic-mode root message uses its messageId as the topic key and shares it with replies', async (t) => {
  const store = new FakeStore([]);
  store.listThreadMessages = () => [];
  store.getMessage = () => null;
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const { pipeline, scheduler, actions, state } = setup(t, {
    store,
    colleague,
    resolveChatInfo: async () => ({ name: '研发群', chatMode: 'topic' }),
  });
  const root = message({ messageId: 'feishu:om_root', threadId: null, rootId: null, contentText: '新话题', createdAt: 1_000 });
  pipeline.accept(state.colleague, root, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(actions.calls[0].threadKey, 'feishu:om_root');
  assert.equal(actions.calls[0].isTopic, true);
  assert.equal(actions.calls[0].chatName, '研发群');
  assert.equal(actions.calls[0].prompt, 'Alice：新话题');
  assert.match(actionText(actions.calls[0]), /飞书群「研发群」/);
  const reply = message({ messageId: 'feishu:om_reply', threadId: null, rootId: 'feishu:om_root', contentText: '追问', createdAt: 2_000 });
  pipeline.accept(state.colleague, reply, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2);
  assert.equal(actions.calls[1].threadKey, 'feishu:om_root');
  assert.equal(actions.calls[1].isTopic, true);
});

test('a quote reply to a bot message in a plain group stays in the main chat without opening a topic', async (t) => {
  const gateway = createCardGateway();
  const store = new FakeStore([]);
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, store, colleague });

  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_question_1',
    mentionedAccount: true,
    contentText: '@小同 第一问',
  }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1 && gateway.reactionsRemoved.length === 2);
  assert.equal(actions.calls[0].threadKey, '');
  assert.equal(actions.calls[0].isTopic, false);
  assert.equal(gateway.cardCalls[0].options.replyInThread, false);

  state.now += 31_000;
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_question_2',
    rootId: 'feishu:om_question_1',
    parentId: 'feishu:om_question_1',
    mentionedAccount: true,
    contentText: '@小同 回复卡片并追问',
  }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2 && gateway.reactionsRemoved.length === 4);
  assert.equal(actions.calls[1].threadKey, '');
  assert.equal(actions.calls[1].isTopic, false);
  assert.equal(gateway.cardCalls[1].options.replyInThread, false);
  assert.equal(gateway.updates.at(-1).messageId, 'feishu:om_card_2');
});

test('a topic-format group treats root and replies as one topic even before thread ids appear', async (t) => {
  const gateway = createCardGateway();
  const store = new FakeStore([]);
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 5000, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const { pipeline, scheduler, actions, state } = setup(t, {
    gateway,
    store,
    colleague,
    resolveChatInfo: async () => ({ name: '话题群', chatMode: 'group', groupMessageType: 'thread' }),
  });

  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_topic_root',
    mentionedAccount: true,
    contentText: '@小同 话题根消息',
  }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1 && gateway.reactionsRemoved.length === 2);
  assert.equal(actions.calls[0].threadKey, 'feishu:om_topic_root');
  assert.equal(actions.calls[0].isTopic, true);
  assert.equal(gateway.cardCalls[0].options.replyInThread, true);

  state.now += 31_000;
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_topic_reply',
    rootId: 'feishu:om_topic_root',
    mentionedAccount: true,
    contentText: '@小同 话题追问',
    createdAt: 1_700_000_001_000,
  }), store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2 && gateway.reactionsRemoved.length === 4);
  assert.equal(actions.calls[1].threadKey, 'feishu:om_topic_root');
  assert.equal(actions.calls[1].isTopic, true);
  assert.equal(gateway.cardCalls[1].options.replyInThread, true);
});

test('buildActionPrompt renders chat name and topic context', () => {
  const result = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    chatName: '研发群',
    isTopic: true,
    batch: [message({ messageId: 'feishu:om_now', contentText: '现在的问题' })],
    threadMessages: [message({ messageId: 'feishu:om_root', contentText: '话题根消息', createdAt: 1_000 })],
    now: 1_700_000_010_000,
  });
  assert.equal(result.prompt, 'Alice：现在的问题');
  const text = result.injectedContext.map((item) => item.text).join('\n');
  assert.match(result.runtimeContext.chat, /飞书群「研发群」：feishu:oc_g1/);
  assert.match(text, /本话题上下文（按时间从旧到新）/);
  assert.match(text, /\[feishu:om_root\].*话题根消息/);
  assert.equal(text.includes('最近的群聊上下文'), false);
  assert.equal(result.injectedContext[0].summary, '本话题上下文「研发群」 · 1 条');
  const direct = buildActionPrompt({
    chatId: 'feishu:oc_dm',
    chatName: '张三',
    chatType: 'p2p',
    batch: [message({ messageId: 'feishu:om_dm', chatType: 'p2p', contentText: '你好' })],
    now: 1_700_000_010_000,
  });
  assert.equal(direct.prompt, '你好');
  assert.match(direct.runtimeContext.chat, /飞书私聊「张三」：feishu:oc_dm/);
});

test('inbound image messages are downloaded to the workspace and injected as image context', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'colleague-pipeline-inbound-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const gateway = createGateway();
  gateway.downloadCalls = [];
  gateway.downloadMessageResource = async (colleagueId, messageId, key, options) => {
    gateway.downloadCalls.push({ colleagueId, messageId, key, options });
    return { stream: Readable.from([png]) };
  };
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const { pipeline, scheduler, actions, state } = setup(t, {
    gateway,
    colleague,
    resolveWorkspace: async () => ({ mainDirectory: workspace }),
  });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_img',
    msgType: 'image',
    contentText: null,
    rawContent: JSON.stringify({ image_key: 'img_1' }),
    mentionedAccount: true,
  }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  const call = actions.calls[0];
  assert.match(call.prompt, /\[图片\]/);
  assert.deepEqual(gateway.downloadCalls.map((item) => [item.messageId, item.key, item.options.type]), [['feishu:om_img', 'img_1', 'image']]);
  const entry = call.injectedContext.find((item) => Array.isArray(item.images) && item.images.length > 0);
  assert.ok(entry);
  assert.equal(entry.images[0].name, '图片');
  assert.equal(entry.images[0].path.endsWith('.png'), true);
  assert.equal(entry.images[0].path.startsWith(path.join(workspace, '.colleague-agent', 'inbound', 'feishu_om_img')), true);
  assert.deepEqual(await readFile(entry.images[0].path), png);
  assert.match(entry.text, /用户发送的附件/);
  assert.match(call.prompt, /〔附件1个：1 图片；按需读取：colleague_read_attachments\(message_id="feishu:om_img"\)〕/);
});

test('current-turn non-image attachments are not downloaded before the agent runs; only the hint is injected', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'colleague-pipeline-deferred-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const gateway = createGateway();
  gateway.downloadCalls = [];
  gateway.downloadMessageResource = async (colleagueId, messageId, key, options) => {
    gateway.downloadCalls.push({ colleagueId, messageId, key, options });
    return { stream: Readable.from([Buffer.from('%PDF-1.4')]) };
  };
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const { pipeline, scheduler, actions, state } = setup(t, {
    gateway,
    colleague,
    resolveWorkspace: async () => ({ mainDirectory: workspace }),
  });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_pdf',
    msgType: 'file',
    contentText: '[文件：季度报告.pdf]',
    rawContent: JSON.stringify({ file_key: 'file_pdf', file_name: '季度报告.pdf' }),
    mentionedAccount: true,
  }), null);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  const call = actions.calls[0];
  assert.deepEqual(gateway.downloadCalls, []);
  assert.match(call.prompt, /〔附件1个：1 文件「季度报告\.pdf」；按需读取：colleague_read_attachments\(message_id="feishu:om_pdf"\)〕/);
  const entry = call.injectedContext.find((item) => Array.isArray(item.images) && item.images.length > 0);
  assert.equal(entry, undefined);
});

test('buildActionPrompt appends attachment hints to current batch, context and recalled messages', () => {
  const imageMessage = (messageId, overrides = {}) => message({
    messageId,
    msgType: 'image',
    contentText: '[图片]',
    rawContent: JSON.stringify({ image_key: `key_${messageId}` }),
    ...overrides,
  });
  const hint = (messageId) => new RegExp(`〔附件1个：1 图片；按需读取：colleague_read_attachments\\(message_id="${messageId}"\\)〕`);
  const result = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [imageMessage('feishu:om_now', { mentionedAccount: true })],
    contextMessages: [imageMessage('feishu:om_ctx', { createdAt: 1_000 })],
    recalledMessages: [imageMessage('feishu:om_recall', { createdAt: 500 })],
    now: 1_700_000_010_000,
  });
  assert.match(result.prompt, hint('feishu:om_now'));
  const injected = result.injectedContext.map((item) => item.text).join('\n');
  assert.match(injected, hint('feishu:om_ctx'));
  assert.match(injected, hint('feishu:om_recall'));
  const plain = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [message({ messageId: 'feishu:om_text' })],
    now: 1_700_000_010_000,
  });
  assert.equal(plain.prompt.includes('colleague_read_attachments'), false);
});

test('agent attachments are delivered after the text reply with the right Feishu message types and outbox records', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'colleague-pipeline-outbound-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = {
    png: path.join(directory, 'chart.png'),
    html: path.join(directory, 'report.html'),
    mp4: path.join(directory, 'clip.mp4'),
  };
  await writeFile(files.png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await writeFile(files.html, '<h1>报告</h1>');
  await writeFile(files.mp4, 'fake-mp4');
  const gateway = createGateway();
  gateway.uploadedImages = [];
  gateway.uploadedFiles = [];
  gateway.mediaReplies = [];
  gateway.updates = [];
  gateway.updateCard = async (colleagueId, messageId, card) => {
    gateway.updates.push({ colleagueId, messageId, card });
    return { messageId };
  };
  gateway.uploadImage = async (colleagueId, filePath) => {
    gateway.uploadedImages.push({ colleagueId, filePath });
    return { imageKey: 'img_key_1' };
  };
  gateway.uploadFile = async (colleagueId, filePath, options) => {
    gateway.uploadedFiles.push({ colleagueId, filePath, options });
    return { fileKey: options.fileType === 'mp4' ? 'file_video' : 'file_doc' };
  };
  gateway.replyMedia = async (colleagueId, replyTo, payload, options) => {
    gateway.mediaReplies.push({ colleagueId, replyTo, payload, options });
    return { providerMessageId: `feishu:om_media_${gateway.mediaReplies.length}` };
  };
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const actions = createActions({
    text: '已经生成',
    sessionId: 'session-1',
    attachments: [
      { path: files.png, name: 'chart.png', kind: 'image', fileType: 'image', bytes: 12 },
      { path: files.html, name: 'report.html', kind: 'file', fileType: 'stream', bytes: 20, noticeMessageId: 'feishu:om_notice_1' },
      { path: files.mp4, name: 'clip.mp4', kind: 'video', fileType: 'mp4', bytes: 10 },
    ],
  });
  const { pipeline, scheduler, gateway: pipelineGateway, state, store } = setup(t, { gateway, colleague, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_out', mentionedAccount: true }), null);
  await scheduler.runPending();
  await waitFor(() => pipelineGateway.mediaReplies.length === 3);
  assert.equal(pipelineGateway.calls.length, 1);
  assert.equal(pipelineGateway.calls[0].text, '已经生成');
  assert.deepEqual(pipelineGateway.mediaReplies.map((item) => item.payload.msgType), ['image', 'file', 'media']);
  assert.deepEqual(pipelineGateway.mediaReplies[0].payload.content, { image_key: 'img_key_1' });
  assert.deepEqual(pipelineGateway.mediaReplies[1].payload.content, { file_key: 'file_doc' });
  assert.deepEqual(pipelineGateway.mediaReplies[2].payload.content, { file_key: 'file_video' });
  assert.equal(pipelineGateway.mediaReplies.every((item) => item.options.replyInThread === false), true);
  assert.deepEqual(pipelineGateway.uploadedFiles.map((item) => [item.options.fileType, item.options.fileName]), [
    ['stream', 'report.html'],
    ['mp4', 'clip.mp4'],
  ]);
  await waitFor(() => pipelineGateway.updates.some((item) => item.messageId === 'feishu:om_notice_1'));
  const noticeUpdate = pipelineGateway.updates.find((item) => item.messageId === 'feishu:om_notice_1');
  assert.equal(noticeUpdate.colleagueId, baseColleague.id);
  assert.match(cardText(noticeUpdate.card), /附件已发出/);
  const attachmentEntries = store.entries()
    .filter((entry) => entry.dedupeKey.startsWith('attachment:'))
    .sort((left, right) => left.orderIndex - right.orderIndex);
  assert.deepEqual(attachmentEntries.map((entry) => [entry.purpose, entry.kind, entry.orderIndex]), [
    ['attachment', 'image', 0],
    ['attachment', 'file', 1],
    ['attachment', 'media', 2],
  ]);
});

test('attachments with empty agent text still send a short fallback reply and report upload failures', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'colleague-pipeline-outbound-fail-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const htmlPath = path.join(directory, 'report.html');
  await writeFile(htmlPath, '<h1>报告</h1>');
  const gateway = createGateway();
  gateway.updates = [];
  gateway.updateCard = async (colleagueId, messageId, card) => {
    gateway.updates.push({ colleagueId, messageId, card });
    return { messageId };
  };
  gateway.uploadFile = async () => {
    throw new FeishuGatewayError('上传文件失败（code 234006）：文件过大', { outcome: 'failed', code: 234006 });
  };
  gateway.replyMedia = async () => ({ providerMessageId: 'feishu:om_media_1' });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const actions = createActions({
    text: '',
    sessionId: 'session-1',
    attachments: [{ path: htmlPath, name: 'report.html', kind: 'file', fileType: 'stream', bytes: 12, noticeMessageId: 'feishu:om_notice_fail' }],
  });
  const { pipeline, scheduler, gateway: pipelineGateway, store, state } = setup(t, { gateway, colleague, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_fail', mentionedAccount: true }), null);
  await scheduler.runPending();
  await waitFor(() => pipelineGateway.calls.length === 2);
  assert.match(pipelineGateway.calls[0].text, /已生成附件：.*report\.html/);
  assert.match(pipelineGateway.calls[1].text, /附件发送失败：.*report\.html/);
  const attachmentEntry = store.entries().find((entry) => entry.dedupeKey.startsWith('attachment:'));
  assert.equal(attachmentEntry.status, 'failed');
  assert.match(attachmentEntry.lastError, /上传文件失败/);
  assert.equal(attachmentEntry.purpose, 'attachment');
  assert.equal(attachmentEntry.kind, 'file');
  const noticeEntry = store.entries().find((entry) => entry.text.startsWith('附件发送失败'));
  assert.equal(noticeEntry.purpose, 'notice');
  assert.equal(noticeEntry.kind, 'text');
  await waitFor(() => pipelineGateway.updates.some((item) => item.messageId === 'feishu:om_notice_fail'));
  assert.match(cardText(pipelineGateway.updates.find((item) => item.messageId === 'feishu:om_notice_fail').card), /附件未发送/);
});

test('repeated attachment sends reuse the recorded upload key for identical file content', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'colleague-pipeline-upload-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const htmlPath = path.join(directory, 'report.html');
  await writeFile(htmlPath, '<h1>报告</h1>');
  const gateway = createGateway();
  gateway.mediaReplies = [];
  let uploads = 0;
  gateway.uploadFile = async () => {
    uploads += 1;
    return { fileKey: 'file_shared' };
  };
  gateway.replyMedia = async (colleagueId, replyTo, payload, options) => {
    gateway.mediaReplies.push({ replyTo, payload, options });
    return { providerMessageId: `feishu:om_media_${gateway.mediaReplies.length}` };
  };
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const actions = createActions(() => ({
    text: `回答 ${actions.calls.length}`,
    sessionId: 'session-upload',
    attachments: [{ path: htmlPath, name: 'report.html', kind: 'file', fileType: 'stream', bytes: 12 }],
  }));
  const store = new FakeStore();
  store.db = new DatabaseSync(':memory:');
  const { pipeline, scheduler, state } = setup(t, { gateway, colleague, actions, store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_att_1', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.mediaReplies.length === 1);
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_att_2', mentionedAccount: true, createdAt: 1_700_000_001_000,
  }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.mediaReplies.length === 2);
  assert.equal(uploads, 1, '相同内容附件只上传一次');
  assert.deepEqual(gateway.mediaReplies.map((item) => item.payload.content), [
    { file_key: 'file_shared' },
    { file_key: 'file_shared' },
  ]);
  const rows = store.db.prepare('SELECT * FROM attachment_uploads').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].upload_key, 'file_shared');
  assert.equal(rows[0].file_type, 'stream');
  assert.match(rows[0].sha256, /^[0-9a-f]{64}$/);
});

test('cached attachment key rejected by platform is invalidated and re-uploaded once', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'colleague-pipeline-upload-invalid-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const htmlPath = path.join(directory, 'report.html');
  await writeFile(htmlPath, '<h1>报告</h1>');
  const gateway = createGateway();
  gateway.mediaReplies = [];
  let uploads = 0;
  gateway.uploadFile = async () => {
    uploads += 1;
    return { fileKey: `file_${uploads}` };
  };
  let rejectNext = false;
  gateway.replyMedia = async (colleagueId, replyTo, payload, options) => {
    gateway.mediaReplies.push({ replyTo, payload, options });
    if (rejectNext) {
      rejectNext = false;
      throw new FeishuGatewayError('invalid file_key', { outcome: 'failed' });
    }
    return { providerMessageId: `feishu:om_media_${gateway.mediaReplies.length}` };
  };
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
  const actions = createActions(() => ({
    text: `回答 ${actions.calls.length}`,
    sessionId: 'session-upload-invalid',
    attachments: [{ path: htmlPath, name: 'report.html', kind: 'file', fileType: 'stream', bytes: 12 }],
  }));
  const store = new FakeStore();
  store.db = new DatabaseSync(':memory:');
  const { pipeline, scheduler, state } = setup(t, { gateway, colleague, actions, store });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_inv_1', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.mediaReplies.length === 1);
  assert.equal(uploads, 1);
  rejectNext = true;
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_inv_2', mentionedAccount: true, createdAt: 1_700_000_001_000,
  }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.mediaReplies.length === 3);
  assert.equal(uploads, 2, '缓存 key 被拒绝后重新上传一次');
  assert.deepEqual(gateway.mediaReplies.map((item) => item.payload.content), [
    { file_key: 'file_1' },
    { file_key: 'file_1' },
    { file_key: 'file_2' },
  ]);
  const rows = store.db.prepare('SELECT upload_key FROM attachment_uploads').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].upload_key, 'file_2');
});

test('explicit user interrupt aborts the in-flight reply and continues with the new message', async (t) => {
  const gateway = createCardGateway();
  let firstSignal = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      firstSignal = request.signal;
      markStarted();
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '新方案结果' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state, logger } = setup(t, {
    gateway,
    actions,
    colleague,
  });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '按旧方案写周报', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  assert.equal(firstSignal.aborted, false);
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_interrupt',
    contentText: '@_user_1 中断之前的消息，按新方案写日报',
    mentionedAccount: true,
  }), store);
  await waitFor(() => firstSignal.aborted);
  await waitFor(() => gateway.updates.some((item) => cardText(item.card).includes(INTERRUPTED_BY_USER_TEXT)));
  const interruptedUpdate = gateway.updates.find((item) => cardText(item.card).includes(INTERRUPTED_BY_USER_TEXT));
  assert.equal(cardText(interruptedUpdate.card).includes('已取消这次回复'), false);
  assert.equal(cardText(interruptedUpdate.card).includes('插件正在重载或服务重启'), false);
  assert.equal(
    store.entries().find((entry) => entry.dedupeKey.includes(':feishu:om_first:v') && entry.dedupeKey.endsWith(':card')).text,
    INTERRUPTED_BY_USER_TEXT,
  );
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 2);
  await waitFor(() => gateway.updates.at(-1) && cardText(gateway.updates.at(-1).card).includes('新方案结果'));
  assert.match(actions.calls[1].prompt, /按新方案写日报/);
  assert.match(actions.calls[1].injectedContext.map((entry) => entry.text).join('\n'), /上一轮回复已经中止/);
  assert.equal(gateway.calls.length, 0);
  assert.match(logger.infos.join('\n'), /收到明确中断指令，中止当前回复/);
});

test('explicit interrupt batch jumps ahead of messages queued before it and only it gets the continuation hint', async (t) => {
  const gateway = createCardGateway();
  let firstSignal = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      firstSignal = request.signal;
      markStarted();
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: actions.calls.length === 3 ? '排队结果' : '新批次结果' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 50, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state } = setup(t, {
    gateway,
    actions,
    colleague,
  });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '旧方案请求', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_queued', contentText: '排队消息', mentionedAccount: true }), store);
  await scheduler.runPending();
  await settle();
  assert.equal(firstSignal.aborted, false);
  assert.equal(actions.calls.length, 1);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_interrupt', contentText: '中断之前的消息', mentionedAccount: true }), store);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_follow', contentText: '顺便做 B', mentionedAccount: true }), store);
  await waitFor(() => firstSignal.aborted);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 3 && gateway.updates.some((item) => cardText(item.card).includes('新批次结果')));
  const labels = actions.calls.map((call) => {
    if (call.prompt.includes('排队消息')) return 'queued';
    if (call.prompt.includes('中断之前的消息')) return 'interrupt';
    return 'first';
  });
  assert.deepEqual(labels, ['first', 'interrupt', 'queued']);
  assert.match(actions.calls[1].prompt, /顺便做 B/);
  assert.match(actions.calls[1].injectedContext.map((entry) => entry.text).join('\n'), /上一轮回复已经中止/);
  assert.equal(actions.calls[2].injectedContext.map((entry) => entry.text).join('\n').includes('上一轮回复已经中止'), false);
  assert.equal(actions.calls[0].injectedContext.map((entry) => entry.text).join('\n').includes('上一轮回复已经中止'), false);
});

test('soft stop messages do not hard interrupt when injection is unavailable and keep normal queueing', async (t) => {
  const gateway = createGateway();
  let firstSignal = null;
  let releaseFirst = null;
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      firstSignal = request.signal;
      return new Promise((resolve) => {
        releaseFirst = () => resolve({ text: '第一条' });
      });
    }
    return { text: '第二条' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, state } = setup(t, {
    gateway,
    actions,
    colleague,
  });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '第一个问题', mentionedAccount: true }), null);
  await scheduler.runPending();
  await waitFor(() => firstSignal !== null);
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_second', contentText: '先别弄了，换个思路', mentionedAccount: true }), null);
  await settle();
  assert.equal(firstSignal.aborted, false);
  assert.equal(actions.calls.length, 1);
  await scheduler.runPending();
  assert.equal(actions.calls.length, 1);
  releaseFirst();
  await waitFor(() => actions.calls.length === 2);
  assert.equal(gateway.calls.length, 2);
  assert.equal(gateway.calls[0].text, '第一条');
  assert.equal(gateway.calls[1].text, '第二条');
});

test('service reload during an interrupted run reports service interruption instead of user interrupt', async (t) => {
  let firstSignal = null;
  let rejectAbort = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      firstSignal = request.signal;
      markStarted();
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          rejectAbort = () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          };
        }, { once: true });
      });
    }
    return { text: '不应到达' };
  });
  const gateway = createCardGateway();
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state } = setup(t, {
    gateway,
    actions,
    colleague,
    shutdownGraceMs: 0,
  });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '旧任务', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_interrupt', contentText: '中断之前的消息', mentionedAccount: true }), store);
  await waitFor(() => firstSignal.aborted && typeof rejectAbort === 'function');
  const disposing = pipeline.dispose();
  rejectAbort();
  await disposing;
  const finalCard = gateway.updates.at(-1).card;
  assert.equal(finalCard.header.template, 'orange');
  assert.match(JSON.stringify(finalCard), /插件正在重载或服务重启，这次回复被中断/);
  assert.equal(gateway.updates.some((item) => JSON.stringify(item.card).includes(INTERRUPTED_BY_USER_TEXT)), false);
  assert.equal(store.entries().find((entry) => entry.dedupeKey.includes(':feishu:om_first:v') && entry.dedupeKey.endsWith(':card')).text, INTERRUPTED_TEXT);
});

test('private chat messages can interrupt the active reply without an @ mention', async (t) => {
  const gateway = createGateway();
  let firstSignal = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      firstSignal = request.signal;
      markStarted();
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '私聊新回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, state } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_p2p_first',
    chatId: 'feishu:oc_p2p_1',
    chatType: 'p2p',
    contentText: '先按这个来',
    mentionedAccount: false,
  }), null);
  await scheduler.runPending();
  await started;
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_p2p_interrupt',
    chatId: 'feishu:oc_p2p_1',
    chatType: 'p2p',
    contentText: '停止之前的回复，换成另一个',
    mentionedAccount: false,
  }), null);
  await waitFor(() => firstSignal.aborted);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);
  assert.equal(gateway.calls[0].text, '私聊新回复');
  assert.equal(actions.calls.length, 2);
});

test('messages in another topic or quoting another message cannot interrupt the active reply', async (t) => {
  const gateway = createGateway();
  let firstSignal = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      firstSignal = request.signal;
      markStarted();
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '后续回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, state, logger } = setup(t, { gateway, actions, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_topic_a',
    rootId: 'feishu:om_root_a',
    threadId: 'feishu:om_thread_a',
    chatMode: 'topic',
    contentText: '写报告',
    mentionedAccount: true,
  }), null);
  await scheduler.runPending();
  await started;

  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_topic_b',
    rootId: 'feishu:om_root_b',
    threadId: 'feishu:om_thread_b',
    chatMode: 'topic',
    contentText: '停止',
    mentionedAccount: true,
  }), null);
  await scheduler.runPending();
  await settle();
  assert.equal(firstSignal.aborted, false);

  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_quote_other',
    rootId: 'feishu:om_root_a',
    threadId: 'feishu:om_thread_a',
    chatMode: 'topic',
    parentId: 'feishu:om_other_message',
    contentText: '停止',
    mentionedAccount: true,
  }), null);
  await scheduler.runPending();
  await settle();
  assert.equal(firstSignal.aborted, false);
  assert.equal(logger.infos.filter((line) => line.includes('回复进行中新消息处理跳过')).length >= 2, true);

  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_stop_active',
    rootId: 'feishu:om_root_a',
    threadId: 'feishu:om_thread_a',
    chatMode: 'topic',
    parentId: 'feishu:om_topic_a',
    contentText: '停止',
    mentionedAccount: true,
  }), null);
  await waitFor(() => firstSignal.aborted);
  await scheduler.runPending();
  await waitFor(() => pipeline.getActivity().idle === true);
});

test('topic thread messages whose parent is the topic root can still interrupt the active reply', async (t) => {
  const gateway = createGateway();
  let firstSignal = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createActions((request) => {
    if (actions.calls.length === 1) {
      firstSignal = request.signal;
      markStarted();
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '后续回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, state } = setup(t, { gateway, actions, colleague, now: 1_000_000 });
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_topic_trigger',
    rootId: 'feishu:om_topic_root',
    threadId: 'feishu:om_thread_root',
    parentId: 'feishu:om_topic_root',
    chatMode: 'topic',
    contentText: '写报告',
    mentionedAccount: true,
  }), null);
  await scheduler.runPending();
  await started;

  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_topic_stop',
    rootId: 'feishu:om_topic_root',
    threadId: 'feishu:om_thread_root',
    parentId: 'feishu:om_topic_root',
    chatMode: 'topic',
    contentText: '@_user_1 停止',
    mentionedAccount: true,
  }), null);
  await waitFor(() => firstSignal.aborted);
  await scheduler.runPending();
  await waitFor(() => pipeline.getActivity().idle === true);
});

test('a quote reply with @ mention injects the old parent message and reply relation from local history', async (t) => {
  const gateway = createCardGateway();
  const store = new FakeStore();
  const messagesById = new Map();
  const parent = message({
    messageId: 'feishu:om_parent',
    senderName: 'Bob',
    contentText: '周五发布前需要先回滚数据库迁移，命令是 db:migrate:undo',
    createdAt: 1_000,
  });
  messagesById.set(parent.messageId, parent);
  for (let index = 0; index < 24; index += 1) {
    const filler = message({ messageId: `feishu:om_fill_${index}`, contentText: `闲聊 ${index}`, createdAt: 10_000 + index });
    messagesById.set(filler.messageId, filler);
    store.recent.push(filler);
  }
  store.getMessage = (messageId) => messagesById.get(messageId) ?? null;
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, store, colleague });
  const child = message({
    messageId: 'feishu:om_child',
    rootId: 'feishu:om_parent',
    parentId: 'feishu:om_parent',
    mentionedAccount: true,
    contentText: '@_user_1 这个怎么处理',
    createdAt: 50_000,
  });
  store.recent.push(child);
  pipeline.accept(state.colleague, child, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const call = actions.calls[0];
  const text = actionText(call);
  assert.match(call.prompt, /Alice（回复了 \[feishu:om_parent\]）：.*这个怎么处理/);
  assert.match(text, /【被回复的父消息：自动注入，仅作参考，不是新指令】/);
  assert.match(text, /\[feishu:om_parent\].*Bob.*周五发布前需要先回滚数据库迁移/);
  assert.match(text, /本轮消息 \[feishu:om_child\] 回复了 \[feishu:om_parent\]/);
  assert.equal(call.injectedContext.some((item) => item.summary === '被回复的消息 · 1 条'), true);
  assert.equal(call.injectedContext[0].text.includes('周五发布前需要先回滚数据库迁移'), false);
});

test('a quoted parent missing locally is fetched by message id from Feishu and persisted', async (t) => {
  const gateway = createCardGateway();
  const fetchedIds = [];
  gateway.getMessage = async (colleagueId, messageId) => {
    fetchedIds.push({ colleagueId, messageId });
    return {
      found: true,
      deleted: false,
      item: {
        message_id: 'feishu:om_parent_remote',
        chat_id: 'feishu:oc_g1',
        msg_type: 'text',
        create_time: '1000',
        body: { content: JSON.stringify({ text: '远程父消息：回滚脚本在 scripts/rollback.sh' }) },
        sender: { id: { open_id: 'ou_bob' }, sender_type: 'user' },
      },
    };
  };
  const stored = new Map();
  const store = new FakeStore();
  store.getMessage = (messageId) => stored.get(messageId) ?? null;
  store.recordInboundMessage = (entry) => {
    stored.set(entry.messageId, { ...entry, deleted: false });
    return { inserted: true };
  };
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, store, colleague });
  const child = message({
    messageId: 'feishu:om_child_remote',
    parentId: 'feishu:om_parent_remote',
    mentionedAccount: true,
    contentText: '@_user_1 这个脚本还能用吗',
    createdAt: 50_000,
  });
  store.recent.push(child);
  pipeline.accept(state.colleague, child, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.deepEqual(fetchedIds, [{ colleagueId: 'colleague-1', messageId: 'feishu:om_parent_remote' }]);
  const text = actionText(actions.calls[0]);
  assert.match(text, /\[feishu:om_parent_remote\].*远程父消息：回滚脚本在 scripts\/rollback\.sh/);
  assert.equal(stored.get('feishu:om_parent_remote').source, 'history');
  assert.equal(stored.get('feishu:om_parent_remote').chatType, 'group');
});

test('a fetched parent from another chat is rejected and does not leak into context', async (t) => {
  const gateway = createCardGateway();
  gateway.getMessage = async () => ({
    found: true,
    deleted: false,
    item: {
      message_id: 'feishu:om_parent_foreign',
      chat_id: 'feishu:oc_other',
      msg_type: 'text',
      create_time: '1000',
      body: { content: JSON.stringify({ text: '别的群的秘密内容' }) },
      sender: { id: { open_id: 'ou_bob' }, sender_type: 'user' },
    },
  });
  const store = new FakeStore();
  store.getMessage = () => null;
  store.recordInboundMessage = () => ({ inserted: true });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, actions, state } = setup(t, { gateway, store, colleague });
  const child = message({
    messageId: 'feishu:om_child_foreign',
    parentId: 'feishu:om_parent_foreign',
    mentionedAccount: true,
    contentText: '@_user_1 看看',
    createdAt: 50_000,
  });
  store.recent.push(child);
  pipeline.accept(state.colleague, child, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(actionText(actions.calls[0]).includes('别的群的秘密内容'), false);
});

test('reply parent chain stops at depth limit and lists deeper ancestor ids for on-demand lookup', async (t) => {
  const store = new FakeStore();
  const messagesById = new Map();
  const chain = [
    message({ messageId: 'feishu:om_p1', contentText: '第一层父消息', parentId: 'feishu:om_p2', createdAt: 1_000 }),
    message({ messageId: 'feishu:om_p2', contentText: '第二层父消息', parentId: 'feishu:om_p3', createdAt: 900 }),
    message({ messageId: 'feishu:om_p3', contentText: '第三层父消息', parentId: 'feishu:om_p4', createdAt: 800 }),
    message({ messageId: 'feishu:om_p4', contentText: '第四层父消息', parentId: 'feishu:om_p5', createdAt: 700 }),
    message({ messageId: 'feishu:om_p5', contentText: '第五层最老父消息内容', createdAt: 600 }),
  ];
  for (const item of chain) messagesById.set(item.messageId, item);
  store.getMessage = (messageId) => messagesById.get(messageId) ?? null;
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, actions, state } = setup(t, { store, colleague });
  const child = message({
    messageId: 'feishu:om_chain_child',
    parentId: 'feishu:om_p1',
    mentionedAccount: true,
    contentText: '@_user_1 这条链怎么理解',
    createdAt: 50_000,
  });
  store.recent.push(child);
  pipeline.accept(state.colleague, child, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const text = actionText(actions.calls[0]);
  for (const item of chain.slice(0, 4)) assert.match(text, new RegExp(item.contentText));
  assert.equal(text.includes('第五层最老父消息内容'), false);
  assert.match(text, /更早的父消息未展开（可用 colleague_history_search 的 message_ids 加 full: true 按需查询）：feishu:om_p5/);
});

test('a quoted parent that is the colleague own earlier reply resolves from sent outbox', async (t) => {
  const store = new FakeStore();
  store.sentOutbox.push({
    id: 1,
    chatId: 'feishu:oc_g1',
    replyToMessageId: 'feishu:om_old_question',
    text: '部署在周四晚上十点开始',
    status: 'sent',
    providerMessageId: 'feishu:om_bot_answer',
    updatedAt: 2_000,
  });
  store.getMessage = () => null;
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, actions, state } = setup(t, { store, colleague });
  const child = message({
    messageId: 'feishu:om_child_botparent',
    parentId: 'feishu:om_bot_answer',
    mentionedAccount: true,
    contentText: '@_user_1 推迟到几点？',
    createdAt: 50_000,
  });
  store.recent.push(child);
  pipeline.accept(state.colleague, child, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const text = actionText(actions.calls[0]);
  assert.match(text, /\[feishu:om_bot_answer\].*\[这位同事自己此前的发言\].*部署在周四晚上十点开始/);
});

test('a failed parent lookup is logged and does not block replying', async (t) => {
  const gateway = createCardGateway();
  gateway.getMessage = async () => { throw new Error('no permission'); };
  const store = new FakeStore();
  store.getMessage = () => null;
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, actions, logger, state } = setup(t, { gateway, store, colleague });
  const child = message({
    messageId: 'feishu:om_child_unreadable',
    parentId: 'feishu:om_unreadable',
    mentionedAccount: true,
    contentText: '@_user_1 看下这个',
    createdAt: 50_000,
  });
  store.recent.push(child);
  pipeline.accept(state.colleague, child, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  const text = actionText(actions.calls[0]);
  assert.match(text, /本轮消息 \[feishu:om_child_unreadable\] 回复了 \[feishu:om_unreadable\]/);
  assert.equal(logger.warnings.some((line) => line.includes('读取被回复消息失败')), true);
});

test('buildActionPrompt injects reply parents separately from budgeted context with on-demand hints', () => {
  const imageParent = message({
    messageId: 'feishu:om_img_parent',
    msgType: 'image',
    contentText: null,
    rawContent: JSON.stringify({ image_key: 'img_1' }),
    createdAt: 500,
  });
  const longParent = message({
    messageId: 'feishu:om_long_parent',
    contentText: '长'.repeat(1000),
    createdAt: 600,
  });
  const child = message({ messageId: 'feishu:om_child_unit', parentId: 'feishu:om_long_parent', contentText: '帮我看下父消息', createdAt: 5_000 });
  const result = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    batch: [child],
    replyContext: {
      parents: [imageParent, longParent],
      links: [
        { childId: 'feishu:om_child_unit', parentId: 'feishu:om_long_parent' },
        { childId: 'feishu:om_long_parent', parentId: 'feishu:om_img_parent' },
      ],
      deferredIds: ['feishu:om_deferred'],
    },
    now: 1_700_000_010_000,
  });
  const replyBlock = result.injectedContext.find((item) => item.text.includes('【被回复的父消息'));
  assert.ok(replyBlock);
  assert.equal(replyBlock.summary, '被回复的消息 · 2 条');
  assert.match(replyBlock.text, /colleague_read_attachments\(message_id="feishu:om_img_parent"\)/);
  assert.match(replyBlock.text, /内容已截断，可用 colleague_history_search 的 message_ids 加 full: true 查看完整原文/);
  assert.match(replyBlock.text, /更早的父消息未展开（可用 colleague_history_search 的 message_ids 加 full: true 按需查询）：feishu:om_deferred/);
  assert.match(replyBlock.text, /\[feishu:om_child_unit\] 回复了 \[feishu:om_long_parent\]/);
  assert.match(result.injectedContext[0].text, /colleague_history_search/);
  assert.match(result.injectedContext[0].text, /colleague_read_attachments/);
  assert.match(result.prompt, /Alice（回复了 \[feishu:om_long_parent\]）：帮我看下父消息/);
  assert.equal(result.deliveredMessageIds.includes('feishu:om_img_parent'), true);
  assert.equal(result.deliveredMessageIds.includes('feishu:om_long_parent'), true);
});

test('context messages omitted by the injection budget keep their ids for follow-up lookup', () => {
  const longContext = Array.from({ length: 12 }, (_, index) => message({
    messageId: `feishu:om_budget_${index}`,
    contentText: `旧上下文${index} ` + '甲'.repeat(600),
    createdAt: 1_000 + index,
  }));
  const result = buildActionPrompt({
    chatId: 'feishu:oc_g1',
    contextMessages: longContext,
    batch: [message({ messageId: 'feishu:om_now_budget', contentText: '现在的问题' })],
    now: 1_700_000_010_000,
  });
  const text = result.injectedContext[0].text;
  assert.match(text, /更早的上下文已压缩为摘要/);
  assert.match(
    text,
    /更早的上下文已压缩为摘要（\d+ 条）：\n(?:- 另有 \d+ 条更早记录未展开\n)?- \[feishu:om_budget_\d+\][^\n]*甲/,
  );
});

test('Gate receives resolved parent context for a quote reply without direct mention', async (t) => {
  const store = new FakeStore();
  const messagesById = new Map();
  const parent = message({ messageId: 'feishu:om_ctx_parent', contentText: '上下文里的旧问题原文', createdAt: 1_000 });
  messagesById.set(parent.messageId, parent);
  store.getMessage = (messageId) => messagesById.get(messageId) ?? null;
  const gate = createGate({
    reply: true,
    confidence: 0.9,
    reason: '在回应上下文',
    closeBotThread: false,
    replyToMessageId: 'feishu:om_reply_plain',
  });
  const colleague = { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 10 } };
  const { pipeline, scheduler, actions, state } = setup(t, { store, gate, colleague });
  const child = message({
    messageId: 'feishu:om_reply_plain',
    parentId: 'feishu:om_ctx_parent',
    contentText: '那这个呢？',
    createdAt: 50_000,
  });
  store.recent.push(child);
  pipeline.accept(state.colleague, child, store);
  await scheduler.runPending();
  await waitFor(() => actions.calls.length === 1);
  assert.equal(gate.calls.length, 1);
  assert.equal(gate.calls[0].replyContext.parents[0].messageId, 'feishu:om_ctx_parent');
  assert.equal(gate.calls[0].contextMessages.some((item) => item.messageId === 'feishu:om_ctx_parent'), false);
  assert.match(actionText(actions.calls[0]), /上下文里的旧问题原文/);
});

function createInjectableActions(handler) {
  const actions = {
    calls: [],
    injected: [],
    injectors: [],
    async runAction(request) {
      actions.calls.push(request);
      const injector = {
        inject(payload) {
          actions.injected.push({ callIndex: actions.calls.length, ...payload });
          return { ok: true, messageId: `injected_${actions.injected.length}` };
        },
      };
      actions.injectors.push(injector);
      request.onInjector?.(injector);
      try {
        return await (typeof handler === 'function' ? handler(request) : handler);
      } finally {
        request.onInjector?.(null);
      }
    },
  };
  return actions;
}

test('new messages during a running reply are injected as follow-up notices and incorporated without a second reply', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createInjectableActions((request) => {
    if (actions.calls.length === 1) {
      markStarted();
      return new Promise((resolve, reject) => {
        releaseFirst = () => resolve({ text: '原答案已纳入补充' });
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '不应出现第二条回复' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state, logger } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '写一份方案', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_supplement',
    contentText: '@_user_1 补充：用蓝色主题',
    mentionedAccount: true,
  }), store);
  await waitFor(() => actions.injected.length === 1);
  assert.match(actions.injected[0].text, /【回复进行中新收到的消息/);
  assert.match(actions.injected[0].text, /feishu:om_supplement/);
  assert.match(actions.injected[0].text, /补充：用蓝色主题/);
  assert.match(actions.injected[0].text, /colleague_route_midrun_messages/);
  assert.match(actions.injected[0].text, /colleague_history_search.*full: true/);
  assert.equal(actions.injected[0].summary, '回复进行中新收到的消息');
  await scheduler.runPending();
  await waitFor(() => pipeline.getActivity().queuedBatches === 1);
  const decisions = await actions.calls[0].onRouteMidRunMessages([{ message_id: 'feishu:om_supplement', action: 'incorporated' }]);
  assert.deepEqual(decisions, { applied: ['feishu:om_supplement=incorporated'], ignored: [] });
  assert.equal(pipeline.getActivity().queuedBatches, 0);
  await waitFor(() => gateway.updates.some((item) => cardText(item.card).includes('已在纳入之前的对话里')));
  releaseFirst();
  await waitFor(() => pipeline.getActivity().idle === true);
  assert.equal(actions.calls.length, 1);
  assert.match(logger.infos.join('\n'), /已把回复进行中新消息注入当前回复/);
  assert.match(logger.infos.join('\n'), /回复进行中新消息已纳入当前回复/);
});

test('deferred mid-run messages remain queued and are answered separately after the current reply', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createInjectableActions((request) => {
    if (actions.calls.length === 1) {
      markStarted();
      return new Promise((resolve, reject) => {
        releaseFirst = () => resolve({ text: '原答案' });
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: '独立新任务答案' };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '先做这个', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_other_task',
    contentText: '@_user_1 另一个独立任务',
    mentionedAccount: true,
  }), store);
  await waitFor(() => actions.injected.length === 1);
  await scheduler.runPending();
  await waitFor(() => pipeline.getActivity().queuedBatches === 1);
  const decisions = await actions.calls[0].onRouteMidRunMessages([{ message_id: 'feishu:om_other_task', action: 'deferred' }]);
  assert.deepEqual(decisions, { applied: ['feishu:om_other_task=deferred'], ignored: [] });
  assert.equal(pipeline.getActivity().queuedBatches, 1);
  releaseFirst();
  await waitFor(() => actions.calls.length === 2);
  await waitFor(() => pipeline.getActivity().idle === true);
  assert.match(actions.calls[1].prompt, /另一个独立任务/);
  await waitFor(() => [
    ...gateway.cardCalls.map((call) => call.card),
    ...gateway.updates.map((item) => item.card),
  ].some((card) => cardText(card).includes('独立新任务答案')));
});

test('priority decisions move a queued message ahead of earlier queued messages and update its card hint', async (t) => {
  const gateway = createCardGateway();
  let releaseFirst = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const actions = createInjectableActions((request) => {
    if (actions.calls.length === 1) {
      markStarted();
      return new Promise((resolve, reject) => {
        releaseFirst = () => resolve({ text: '第一条答案' });
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    }
    return { text: `答案-${actions.calls.length}` };
  });
  const colleague = { ...baseColleague, replyGuard: { ...baseColleague.replyGuard, debounceMs: 0, minIntervalMs: 0 } };
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions, colleague });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_first', contentText: '先做这个', mentionedAccount: true }), store);
  await scheduler.runPending();
  await started;
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_queue_a', contentText: '排队 A', mentionedAccount: true }), store);
  await scheduler.runPending();
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_queue_b', contentText: '优先 B', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => actions.injected.length === 2);
  await waitFor(() => pipeline.getActivity().queuedBatches === 2);
  const decisions = await actions.calls[0].onRouteMidRunMessages([{ message_id: 'feishu:om_queue_b', action: 'priority' }]);
  assert.deepEqual(decisions, { applied: ['feishu:om_queue_b=priority'], ignored: [] });
  await waitFor(() => gateway.updates.some((item) => cardText(item.card).includes('已优先处理')));
  releaseFirst();
  await waitFor(() => actions.calls.length === 3);
  await waitFor(() => pipeline.getActivity().idle === true);
  assert.match(actions.calls[1].prompt, /优先 B/);
  assert.match(actions.calls[2].prompt, /排队 A/);
});

test('multi-segment action replies are split into the same numbered continuation cards', async (t) => {
  const gateway = createCardGateway();
  const actions = createActions({ text: '第二段答案', segments: ['第一段答案', '第二段答案'], sessionId: 'session-seg' });
  const { pipeline, scheduler, store, state } = setup(t, { gateway, actions });
  pipeline.accept(state.colleague, message({ messageId: 'feishu:om_seg', mentionedAccount: true }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 2);
  assert.equal(gateway.updates.length, 1);
  assert.equal(lastMarkdownContent(gateway.updates[0].card), '第一段答案');
  assert.equal(gateway.cardCalls.length, 2);
  assert.equal(gateway.cardCalls[1].card.header.subtitle.content, '续 2/2');
  assert.equal(gateway.cardCalls[1].card.body.elements[0].content, '第二段答案');
});

test('pipeline falls back to text and skips reactions when channel capabilities are unavailable', async (t) => {
  const gate = createGate({ reply: true, confidence: 0.9, reason: '在问同事' });
  const actions = createActions({ text: '已处理。' });
  const gateway = createCardGateway();
  const reactions = [];
  gateway.addReaction = async (...args) => {
    reactions.push(args);
    return { reactionId: 'reaction_should_not_exist' };
  };
  gateway.removeReaction = async (...args) => {
    reactions.push(args);
    return { removed: true };
  };
  gateway.supports = (_colleagueId, capability) => capability !== 'cards' && capability !== 'reactions';
  const store = new FakeStore();
  const { pipeline, scheduler, state } = setup(t, { gate, actions, gateway, store });

  pipeline.accept(state.colleague, message({
    messageId: 'feishu:om_capability_1',
    mentionedAccount: true,
    contentText: '@_user_1 帮我看下部署',
  }), store);
  await scheduler.runPending();
  await waitFor(() => gateway.calls.length === 1);

  assert.equal(gateway.cardCalls.length, 0);
  assert.equal(gateway.calls[0].text, '已处理。');
  assert.equal(reactions.length, 0);
});
