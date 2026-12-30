import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FeishuGatewayError } from '../src/host/feishu-gateway.js';
import { contentVersion } from '../src/host/feishu-content.js';
import { ReplyPipeline } from '../src/host/reply-pipeline.js';
import { openColleagueStore } from '../src/host/sqlite.js';

export const baseColleague = {
  id: 'colleague-1',
  label: '小同',
  persona: '冷静、可靠的工程同事',
  enabled: true,
  diagnosticEcho: false,
  groups: { allow: ['oc_g1', 'oc_g2'] },
  replyGuard: { debounceMs: 5000, minIntervalMs: 30000, maxAutoPerHour: 6 },
  workspace: 'C:/colleagues/colleague-1',
};

export function message(overrides = {}) {
  return {
    messageId: 'om_1',
    chatId: 'oc_g1',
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

export function versionOfMessage(record) {
  return contentVersion(record);
}

export function baseKeyFor(record, colleagueId = 'colleague-1') {
  return `reply:${colleagueId}:${record.chatId}:${record.messageId}:v${versionOfMessage(record)}`;
}

export function cardText(card) {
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
  };
  visit(card.header);
  visit(card.body);
  return parts.join('\n');
}

export function lastMarkdownContent(card) {
  for (let index = card.body.elements.length - 1; index >= 0; index -= 1) {
    const element = card.body.elements[index];
    if (element.tag === 'markdown') return element.content;
  }
  return undefined;
}

export class FakeScheduler {
  timers = [];
  intervals = [];
  setTimeout = (fn, delay) => {
    const timer = { fn, delay, cleared: false, unref() {} };
    this.timers.push(timer);
    return timer;
  };
  clearTimeout = (timer) => {
    if (timer) timer.cleared = true;
  };
  setInterval = (fn, delay) => {
    const timer = { fn, delay, cleared: false, unref() {} };
    this.intervals.push(timer);
    return timer;
  };
  clearInterval = (timer) => {
    if (timer) timer.cleared = true;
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

export class FakeStore {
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
  createOutboxIntent({ dedupeKey, chatId, replyToMessageId = null, text }) {
    if (this.outbox.has(dedupeKey)) return { created: false, entry: { ...this.outbox.get(dedupeKey) } };
    const entry = {
      id: this.nextId++, dedupeKey, chatId, replyToMessageId, text,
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

export function createGate(handler = { reply: true, confidence: 0.9, reason: '明确在问我' }) {
  const gate = {
    calls: [],
    async judge(request) {
      gate.calls.push(request);
      return typeof handler === 'function' ? handler(request) : handler;
    },
  };
  return gate;
}

export function createActions(handler = { text: '可以，部署环境现在正常。' }) {
  const actions = {
    calls: [],
    async runAction(request) {
      actions.calls.push(request);
      return typeof handler === 'function' ? handler(request) : handler;
    },
  };
  return actions;
}

export function createLlm(handler) {
  const llm = {
    calls: [],
    async complete(request) {
      llm.calls.push(request);
      return typeof handler === 'function' ? handler(request) : handler;
    },
  };
  return llm;
}

export function createGateway(handler) {
  const gateway = {
    calls: [],
    async replyText(colleagueId, replyTo, text, options) {
      gateway.calls.push({ colleagueId, replyTo, text, options });
      if (typeof handler === 'function') return handler(colleagueId, replyTo, text, options);
      return { providerMessageId: `om_reply_${gateway.calls.length}` };
    },
  };
  return gateway;
}

export function createCardGateway({ onReplyCard, onUpdateCard, onAddReaction, onRemoveReaction } = {}) {
  const gateway = {
    calls: [],
    cardCalls: [],
    updates: [],
    reactionsAdded: [],
    reactionsRemoved: [],
    async replyText(colleagueId, replyTo, text, options) {
      gateway.calls.push({ colleagueId, replyTo, text, options });
      return { providerMessageId: `om_reply_${gateway.calls.length}` };
    },
    async replyCard(colleagueId, replyTo, card, options) {
      gateway.cardCalls.push({ colleagueId, replyTo, card, options });
      if (onReplyCard) return onReplyCard({ colleagueId, replyTo, card, options });
      return { providerMessageId: `om_card_${gateway.cardCalls.length}` };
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

export function createCardKitGateway({ onCreate, onReply, onUpdateEntity, onUpdateContent, onUpdateSettings } = {}) {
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
    return { providerMessageId: 'om_card_1' };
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

export function createLogger() {
  const logger = {
    infos: [],
    warnings: [],
    info(text) { logger.infos.push(text); },
    warn(text) { logger.warnings.push(text); },
    error(text) { logger.warnings.push(text); },
  };
  return logger;
}

export async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

export function setup(t, overrides = {}) {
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
    ...(overrides.interruptDetector ? { interruptDetector: overrides.interruptDetector } : {}),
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
    ...(overrides.answerRenewIntervalMs !== undefined ? { answerRenewIntervalMs: overrides.answerRenewIntervalMs } : {}),
    ...(overrides.shutdownGraceMs !== undefined ? { shutdownGraceMs: overrides.shutdownGraceMs } : {}),
  });
  t.after(() => pipeline.dispose());
  return { pipeline, scheduler, store, gate, actions, gateway, logger, state };
}

export async function createRealStore(t, { now } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'colleague-pipeline-real-'));
  const dbPath = path.join(directory, 'colleague.db');
  const store = openColleagueStore({ dbPath, ...(now ? { now } : {}) });
  t.after(async () => {
    try {
      store.close();
    } catch {
      // ignore
    }
    await rm(directory, { recursive: true, force: true });
  });
  return store;
}

export function recordRows(store, messages) {
  for (const record of messages) {
    const result = store.recordInboundMessage({
      ...record,
      eventId: record.eventId ?? `test:${record.messageId}:${Date.now()}:${Math.random()}`,
      source: record.source ?? 'event',
    });
    assert.equal(result.inserted === true || result.identityCompleted === true || result.reason === 'duplicate_message', true, `recordInboundMessage 失败：${JSON.stringify(result)}`);
  }
}

export { assert, FeishuGatewayError };
