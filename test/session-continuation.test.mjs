import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openColleagueStore } from '../src/host/sqlite.js';
import { installCardMappingObserver } from '../src/host/card-mapping-observer.js';
import { AGENT_INTERRUPTED_TEXT } from '../src/host/cards.js';

const logger = { info() {}, warn() {}, error() {} };

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

class FakeGateway {
  constructor() {
    this.cardSends = [];
    this.cardUpdates = [];
  }
  async replyCard(colleagueId, replyTo, card, options) {
    this.cardSends.push({ colleagueId, replyTo, card, options });
    return { providerMessageId: `feishu:om_resume_card_${this.cardSends.length}` };
  }
  async updateCard(colleagueId, messageId, card) {
    this.cardUpdates.push({ colleagueId, messageId, card });
    return { messageId };
  }
  async replyText() {
    return { providerMessageId: 'feishu:om_text' };
  }
}

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-session-resume-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  const gateway = new FakeGateway();
  const listeners = new Set();
  const pipeline = {
    gateway,
    actions: {},
    accept() {},
  };
  const colleague = { id: 'col1', label: '小同', enabled: true, feishu: { appId: 'cli_x' } };
  const observer = installCardMappingObserver({
    pipeline,
    storeFor: () => store,
    getColleague: () => colleague,
    getColleagues: () => [colleague],
    subscribeSessionEvents: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    logger,
    now: () => Date.now(),
  });
  t.after(async () => {
    observer.dispose();
    try { store.close(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  });
  const emit = (session, event) => {
    for (const handler of [...listeners]) handler(session, event);
  };
  return { store, gateway, observer, colleague, emit };
}

function seedRun(mapping, {
  sessionId = 'sess-1',
  state = 'failed',
  cardState = 'failed',
  answerExposure = 'possible',
  triggerMessageId = 'feishu:om_old',
  cardMessageId = 'feishu:om_old_card',
} = {}) {
  const now = Date.now();
  const run = mapping.startRun({
    colleagueId: 'col1',
    chatId: 'feishu:oc_chat1',
    chatType: 'group',
    threadKey: '',
    triggerMessageId,
    requestExcerpt: '整理发布清单',
    state,
    now,
  }).run;
  mapping.updateRun(run.id, {
    state,
    sessionId,
    interruptReason: state === 'replied' ? null : 'agent_disposed',
    finishedAt: now,
  }, now);
  const card = mapping.createCard({
    dedupeKey: `old:${run.id}:progress`,
    runId: run.id,
    colleagueId: 'col1',
    chatId: 'feishu:oc_chat1',
    chatType: 'group',
    threadKey: '',
    triggerMessageId,
    replyToMessageId: triggerMessageId,
    mode: 'patch',
    kind: 'progress',
    messageState: 'confirmed',
    cardMessageId,
    state: cardState,
    answerExposure,
    interruptedAt: state === 'replied' ? null : now,
    continuationUntil: state === 'replied' ? null : now + 24 * 60 * 60 * 1000,
    requestExcerpt: '整理发布清单',
    now,
  }).card;
  return { run, card };
}

test('resumed DSH session creates a linked card and mirrors progress and final answer', async (t) => {
  const { store, gateway, observer, emit } = await setup(t);
  const mapping = observer.mappingFor(store);
  const old = seedRun(mapping);
  const session = { id: 'sess-1', header: {} };
  emit(session, { type: 'turn/start', seq: 10, data: { turn: 2 } });
  await waitFor(() => gateway.cardSends.length === 1);
  const newRun = mapping.listRecentCards({ colleagueId: 'col1', chatId: 'feishu:oc_chat1', threadKey: '', limit: 10 })
    .find((card) => card.runId !== old.run.id);
  assert.ok(newRun);
  assert.equal(newRun.continuedFromRunId, old.run.id);
  assert.equal(newRun.continuedFromCardId, old.card.id);
  assert.equal(newRun.cardMessageId, 'feishu:om_resume_card_1');
  const runRow = mapping.getRun(newRun.runId);
  assert.equal(runRow.state, 'running');
  assert.equal(runRow.sessionId, 'sess-1');
  assert.equal(runRow.continuedFromRunId, old.run.id);
  assert.equal(mapping.getRun(old.run.id).continuationClaimedBy, newRun.runId);
  assert.equal(mapping.getCard(old.card.id).state, 'failed');
  assert.equal(gateway.cardSends[0].replyTo, 'feishu:om_old');

  emit(session, {
    type: 'assistant/message',
    seq: 11,
    data: {
      turn: 2,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '先查一下' }, { type: 'tool-call', id: 'c1' }] },
    },
  });
  emit(session, { type: 'tool/call', seq: 12, data: { callId: 'c1', name: 'read', arguments: '{"file_path":"a.txt"}' } });
  emit(session, { type: 'tool/result', seq: 13, data: { message: { toolCallId: 'c1', isError: false } } });
  await waitFor(() => gateway.cardUpdates.length >= 1);
  const progressCard = gateway.cardUpdates.at(-1).card;
  assert.match(JSON.stringify(progressCard), /先查一下|a\.txt/);
  emit(session, {
    type: 'assistant/message',
    seq: 14,
    data: { turn: 2, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '整理中' }] } },
  });
  await waitFor(() => gateway.cardUpdates.length >= 2);
  assert.equal(mapping.getCard(newRun.id).answerExposure, 'possible');

  emit(session, {
    type: 'assistant/message',
    seq: 15,
    data: { turn: 2, step: 3, message: { role: 'assistant', content: [{ type: 'text', text: '整理完了。' }] } },
  });
  emit(session, { type: 'turn/end', seq: 16, data: { turn: 2, reason: { kind: 'completed' } } });
  await waitFor(() => mapping.getRun(newRun.runId).state === 'replied');
  const finalCard = gateway.cardUpdates.at(-1).card;
  assert.match(JSON.stringify(finalCard), /整理完了/);
  const cardAfter = mapping.getCard(newRun.id);
  assert.equal(cardAfter.state, 'final');
  assert.equal(cardAfter.finalWriteState, 'confirmed');
  assert.equal(cardAfter.answerExposure, 'confirmed');
  assert.equal(mapping.getRun(old.run.id).state, 'failed');
  assert.equal(mapping.getCard(old.card.id).state, 'failed');
});

test('duplicate turn/start for the same session does not send a second card', async (t) => {
  const { store, gateway, observer, emit } = await setup(t);
  const mapping = observer.mappingFor(store);
  seedRun(mapping);
  const session = { id: 'sess-1', header: {} };
  emit(session, { type: 'turn/start', seq: 1, data: { turn: 2 } });
  emit(session, { type: 'turn/start', seq: 1, data: { turn: 2 } });
  await waitFor(() => gateway.cardSends.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gateway.cardSends.length, 1);
  assert.equal(mapping.listContinuationCandidates({ colleagueId: 'col1', chatId: 'feishu:oc_chat1', threadKey: '', now: Date.now() }).length, 0);
});

test('resumed turn interruption and failure are recorded without touching the old card', async (t) => {
  const { store, gateway, observer, emit } = await setup(t);
  const mapping = observer.mappingFor(store);
  const old = seedRun(mapping);
  const session = { id: 'sess-1', header: {} };
  emit(session, { type: 'turn/start', seq: 1, data: { turn: 2 } });
  await waitFor(() => gateway.cardSends.length === 1);
  emit(session, { type: 'assistant/message', seq: 2, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '做到一半' }] } } });
  emit(session, { type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } });
  await waitFor(() => gateway.cardUpdates.length >= 1 && mapping.listCardsForRun(mapping.listRecentCards({ colleagueId: 'col1', chatId: 'feishu:oc_chat1', threadKey: '', limit: 10 }).find((card) => card.runId !== old.run.id).runId)[0]?.state === 'interrupted');
  const newCard = mapping.listRecentCards({ colleagueId: 'col1', chatId: 'feishu:oc_chat1', threadKey: '', limit: 10 }).find((card) => card.runId !== old.run.id);
  assert.equal(newCard.state, 'interrupted');
  assert.ok(newCard.continuationUntil > Date.now());
  assert.match(JSON.stringify(gateway.cardUpdates.at(-1).card), new RegExp(AGENT_INTERRUPTED_TEXT.slice(0, 6)));
  assert.equal(mapping.getRun(old.run.id).state, 'failed');
  assert.equal(mapping.getCard(old.card.id).state, 'failed');
  assert.equal(gateway.cardUpdates.some((entry) => entry.messageId === 'feishu:om_old_card'), false);
});

test('subagent sessions, active runs and completed normal runs do not create resume cards', async (t) => {
  const { store, gateway, observer, emit } = await setup(t);
  const mapping = observer.mappingFor(store);
  seedRun(mapping);
  emit({ id: 'sess-1', header: { parentSession: 'parent' } }, { type: 'turn/start', seq: 1, data: { turn: 2 } });
  emit({ id: 'sess-other', header: {} }, { type: 'turn/start', seq: 1, data: { turn: 1 } });
  const active = seedRun(mapping, { sessionId: 'sess-active', state: 'running', cardState: 'active', answerExposure: 'none', triggerMessageId: 'feishu:om_active', cardMessageId: 'feishu:om_active_card' });
  emit({ id: 'sess-active', header: {} }, { type: 'turn/start', seq: 1, data: { turn: 1 } });
  const replied = seedRun(mapping, { sessionId: 'sess-replied', state: 'replied', cardState: 'final', answerExposure: 'confirmed', triggerMessageId: 'feishu:om_replied', cardMessageId: 'feishu:om_replied_card' });
  emit({ id: 'sess-replied', header: {} }, { type: 'turn/start', seq: 1, data: { turn: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(gateway.cardSends.length, 0);
  assert.equal(mapping.getRun(active.run.id).state, 'running');
  assert.equal(mapping.getRun(replied.run.id).state, 'replied');
});
