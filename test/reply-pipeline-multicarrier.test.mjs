import test from 'node:test';
import {
  assert,
  baseColleague,
  baseKeyFor,
  createActions,
  createCardGateway,
  createGate,
  createLlm,
  createRealStore,
  FeishuGatewayError,
  message,
  recordRows,
  setup,
  settle,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';

function colleagueFast() {
  return { ...baseColleague, replyGuard: { debounceMs: 0, minIntervalMs: 0, maxAutoPerHour: 6 } };
}

function human(overrides = {}) {
  return message({
    messageId: 'feishu:om_multi_question',
    contentText: '@_user_1 请完整说明方案',
    mentionedAccount: true,
    threadId: null,
    createdAt: 1_700_000_000_000,
    updateTime: 1_700_000_000_000,
    ...overrides,
  });
}

test('main card, successful continuation card and rejected-continuation fallback text all stay visible to later self context', async (t) => {
  const store = await createRealStore(t);
  const first = human();
  recordRows(store, [first]);
  const lineA = '甲'.repeat(4000);
  const lineB = '乙'.repeat(4000);
  const lineC = '丙'.repeat(4000);
  const longText = [lineA, lineB, lineC].join('\n');
  const gateway = createCardGateway();
  let replyCardCalls = 0;
  gateway.replyCard = async (colleagueId, replyTo, card, options) => {
    gateway.cardCalls.push({ colleagueId, replyTo, card, options });
    replyCardCalls += 1;
    if (replyCardCalls === 1) return { providerMessageId: 'feishu:om_main_card' };
    if (replyCardCalls === 2) return { providerMessageId: 'feishu:om_cont_card2' };
    throw new FeishuGatewayError('第三张续卡明确拒绝', { outcome: 'failed' });
  };
  gateway.replyText = async (colleagueId, replyTo, text) => {
    gateway.calls.push({ colleagueId, replyTo, text, options: {} });
    return { providerMessageId: `feishu:om_fallback_text_${gateway.calls.length}` };
  };
  const llm = createLlm(JSON.stringify({ cards: [lineA, lineB, lineC] }));
  const gate = createGate({ reply: true, confidence: 0.9, reason: '回复', closeBotThread: false, waitForMore: false });
  const actions = createActions({ text: longText });
  const ctx = setup(t, { store, gateway, gate, actions, llm, colleague: colleagueFast(), now: 1_700_000_000_000 });
  ctx.pipeline.accept(ctx.state.colleague, first, store);
  await ctx.scheduler.runPending();
  const base = baseKeyFor(first);
  const cont1 = `${base}:card:a1:cont:1`;
  const cont2 = `${base}:card:a1:cont:2`;
  await waitFor(() => store.getAnswerState(base).status === 'sent');
  await waitFor(() => store.listOutbox(100).some((entry) => entry.dedupeKey === `${cont2}:a1:text:1` && entry.status === 'sent'));
  await settle();
  const entries = store.listOutbox(100);
  const byKey = new Map(entries.map((entry) => [entry.dedupeKey, entry]));
  assert.equal(byKey.get(`${base}:card`)?.status, 'sent');
  assert.equal(byKey.get(cont1)?.status, 'sent');
  assert.equal(byKey.get(cont2)?.status, 'failed');
  assert.equal(byKey.get(`${cont2}:a1:text:0`)?.status, 'sent');
  assert.equal(byKey.get(`${cont2}:a1:text:1`)?.status, 'sent');
  assert.equal(store.getAnswerState(base).status, 'sent');
  assert.equal(store.getAnswerState(base).finalCarrier.carrierKey, `${base}:card`);

  // 结构化可见性：主卡、成功续卡与续卡回退文本均进入上下文；控制行不进入。
  const visible = store.listSentOutbox('feishu:oc_g1', 50);
  const visibleProviderIds = visible.map((entry) => entry.providerMessageId);
  assert.equal(visibleProviderIds.includes('feishu:om_main_card'), true);
  assert.equal(visibleProviderIds.includes('feishu:om_cont_card2'), true);
  assert.equal(gateway.calls.length, 2);
  assert.equal(visibleProviderIds.includes('feishu:om_fallback_text_1'), true, '续卡回退文本应进入 self 上下文');
  assert.equal(visibleProviderIds.includes('feishu:om_fallback_text_2'), true, '续卡回退文本应进入 self 上下文');
  assert.equal(visible.some((entry) => entry.dedupeKey.endsWith(':answered') || entry.dedupeKey.endsWith(':final-carrier') || entry.dedupeKey.endsWith(':closed')), false);

  // 下一轮 Gate 上下文应识别这些载体为同事的已回答内容。
  const second = human({ messageId: 'feishu:om_multi_followup', contentText: '@_user_1 刚才第一段再概括一下', createdAt: 1_700_000_002_000, updateTime: 1_700_000_002_000 });
  recordRows(store, [second]);
  ctx.state.now = 1_700_000_080_000;
  ctx.pipeline.accept(ctx.state.colleague, second, store);
  await ctx.scheduler.runPending();
  await waitFor(() => gate.calls.length >= 2);
  const secondContext = gate.calls[1].contextMessages;
  const selfMain = secondContext.find((entry) => entry.messageId === 'feishu:om_main_card');
  const selfCont = secondContext.find((entry) => entry.messageId === 'feishu:om_cont_card2');
  assert.ok(selfMain, '主卡应进入后续上下文');
  assert.ok(selfCont, '成功续卡应按回答组成部分进入后续上下文');
  assert.equal(selfMain.senderType, 'self');
  assert.equal(selfCont.senderType, 'self');
  assert.match(selfCont.contentText, /乙/);
  const selfFallbackIds = ['feishu:om_fallback_text_1', 'feishu:om_fallback_text_2'];
  assert.equal(selfFallbackIds.every((id) => secondContext.some((entry) => entry.messageId === id && entry.senderType === 'self')), true);
  await settle();
});
