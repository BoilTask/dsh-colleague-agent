import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CardContinuationJudge,
  buildContinuationContext,
  decideContinuationByRule,
  hasContinuationSignal,
  isContinuableCard,
  isExplicitContinue,
  isNegativeOrSwitch,
  normalizeContinuationText,
  parseJudgeOutput,
} from '../src/host/card-continuation.js';

const NOW = 1_800_000_000_000;

function card(overrides = {}) {
  return {
    id: 'card-a',
    cardMessageId: 'feishu:om_card_a',
    state: 'interrupted',
    messageState: 'confirmed',
    finalWriteState: 'none',
    finalUnknownSeen: 0,
    writeUncertain: 0,
    writeState: 'idle',
    answerExposure: 'none',
    interruptedAt: NOW - 60_000,
    continuationUntil: NOW + 60_000,
    retentionUntil: NOW + 86_400_000,
    requestExcerpt: '帮我把发布清单整理完',
    answerExcerpt: '已完成一半',
    ...overrides,
  };
}

function candidate(overrides = {}) {
  return {
    id: 'candidate_1',
    cardMessageId: 'feishu:om_card_1',
    state: 'interrupted',
    messageState: 'confirmed',
    finalWriteState: 'none',
    finalUnknownSeen: 0,
    writeUncertain: 0,
    writeState: 'idle',
    answerExposure: 'none',
    interruptedAt: NOW - 60_000,
    continuationUntil: NOW + 60_000,
    retentionUntil: NOW + 86_400_000,
    requestExcerpt: '整理发布清单',
    answerExcerpt: '',
    ...overrides,
  };
}

test('continuation text normalization and fixed-rule phrases', () => {
  assert.equal(normalizeContinuationText('@_user_1 继续吧！'), '继续吧');
  assert.equal(isExplicitContinue('继续'), true);
  assert.equal(isExplicitContinue('@_user_1 接着来吧'), true);
  assert.equal(isExplicitContinue('continue'), true);
  assert.equal(isExplicitContinue('不要继续'), false);
  assert.equal(isExplicitContinue('继续别的'), false);
  assert.equal(isNegativeOrSwitch('不要继续了'), true);
  assert.equal(isNegativeOrSwitch('先别继续'), true);
  assert.equal(isNegativeOrSwitch('换个任务'), true);
  assert.equal(isNegativeOrSwitch('为什么失败了'), true);
  assert.equal(hasContinuationSignal('刚才那个还没做完'), true);
  assert.equal(hasContinuationSignal('今天天气怎么样'), false);
});

test('continuable card eligibility enforces run unknown, sealing, exposure and TTL', () => {
  assert.equal(isContinuableCard(card(), NOW), true);
  assert.equal(isContinuableCard(card({ state: 'final' }), NOW), false);
  assert.equal(isContinuableCard(card({ finalUnknownSeen: 1 }), NOW), false);
  assert.equal(isContinuableCard(card({ writeUncertain: 1 }), NOW), false);
  assert.equal(isContinuableCard(card({ writeState: 'inflight' }), NOW), false);
  assert.equal(isContinuableCard(card({ finalWriteState: 'confirmed' }), NOW), false);
  assert.equal(isContinuableCard(card({ answerExposure: 'possible' }), NOW), true);
  assert.equal(isContinuableCard(card({ answerExposure: 'confirmed' }), NOW), false);
  assert.equal(isContinuableCard(card({ messageState: 'unknown' }), NOW), false);
  assert.equal(isContinuableCard(card({ continuationUntil: NOW - 1 }), NOW), false);
  assert.equal(isContinuableCard(card({ interruptedAt: null }), NOW), false);
});

test('rule decision prioritizes negation and quoted card', () => {
  const candidates = [candidate({ id: 'c1' }), candidate({ id: 'c2' })];
  assert.equal(decideContinuationByRule({ text: '不要继续，换个问题', candidates }).action, 'new');
  assert.deepEqual(decideContinuationByRule({ text: '继续', candidates }), {
    action: 'continue', cardId: 'c1', reason: 'explicit_continue', decidedBy: 'rule',
  });
  assert.equal(decideContinuationByRule({ text: '继续', candidates: [candidate({ state: 'final' })] }).action, 'new');

  const quoted = card({ id: 'quoted' });
  assert.deepEqual(decideContinuationByRule({ text: '继续', quotedCard: quoted, candidates }), {
    action: 'continue', cardId: 'quoted', reason: 'quoted_explicit', decidedBy: 'rule',
  });
  const ambiguous = decideContinuationByRule({ text: '这个怎么办', quotedCard: quoted, candidates });
  assert.equal(ambiguous.action, 'judge');
  assert.deepEqual(ambiguous.cards.map((item) => item.id), ['quoted']);
  const badQuoted = decideContinuationByRule({ text: '继续', quotedCard: card({ state: 'final' }), candidates });
  assert.equal(badQuoted.action, 'new');
  assert.equal(decideContinuationByRule({ text: '刚才那个还没做完', candidates }).action, 'judge');
  assert.equal(decideContinuationByRule({ text: '今天吃什么', candidates }).action, 'new');
});

test('strict judge output parsing rejects fences, extra text, extra fields and unknown aliases', () => {
  const aliases = new Map([['candidate_1', 'card-1'], ['candidate_2', 'card-2']]);
  assert.deepEqual(parseJudgeOutput(' {"action":"continue","cardId":"candidate_2","reason":"用户要求继续"} ', aliases), {
    action: 'continue', cardId: 'card-2', reason: '用户要求继续',
  });
  assert.deepEqual(parseJudgeOutput('{"action":"new","cardId":"","reason":"新问题"}', aliases), {
    action: 'new', cardId: null, reason: '新问题',
  });
  for (const bad of [
    '```json\n{"action":"continue","cardId":"candidate_1","reason":"x"}\n```',
    '结果：{"action":"continue","cardId":"candidate_1","reason":"x"}',
    '{"action":"reuse","cardId":"candidate_1","reason":"x"}',
    '{"action":"continue","cardId":"candidate_9","reason":"x"}',
    '{"action":"new","cardId":"candidate_1","reason":"x"}',
    '{"action":"continue","cardId":"candidate_1","reason":"x","extra":1}',
    '{"action":"continue","cardId":1,"reason":"x"}',
    '[]',
    '',
  ]) {
    assert.equal(parseJudgeOutput(bad, aliases), null, bad);
  }
});

test('judge calls lightweight LLM, validates candidate alias, and degrades on bad output or timeout', async () => {
  const candidates = [candidate({ id: 'c1', cardMessageId: 'feishu:om_1' }), candidate({ id: 'c2', cardMessageId: 'feishu:om_2' })];
  const calls = [];
  const judge = new CardContinuationJudge({
    llm: {
      async complete(input) {
        calls.push(input);
        return '{"action":"continue","cardId":"candidate_2","reason":"继续上次未完成任务"}';
      },
    },
    logger: { warn() {} },
    timeoutMs: 100,
  });
  const result = await judge.judge({ candidates, messageText: '刚才那个还没做完' });
  assert.deepEqual(result, { action: 'continue', cardId: 'c2', reason: '继续上次未完成任务', decidedBy: 'llm' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lightweight, true);
  assert.match(calls[0].prompt, /candidate_1/);
  assert.doesNotMatch(calls[0].prompt, /feishu:om_1/);

  const bad = new CardContinuationJudge({ llm: { async complete() { return '不是 JSON'; } }, logger: { warn() {} } });
  assert.deepEqual(await bad.judge({ candidates, messageText: '继续' }), {
    action: 'new', cardId: null, reason: 'invalid_judge_output', decidedBy: 'fallback',
  });

  const slow = new CardContinuationJudge({
    llm: {
      complete({ signal }) {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    },
    logger: { warn() {} },
    timeoutMs: 20,
  });
  const timed = await slow.judge({ candidates, messageText: '刚才那个' });
  assert.equal(timed.action, 'new');
  assert.equal(timed.reason, 'judge_timeout');
});

test('continuation context is labelled as history, includes summaries and does not promise old session', () => {
  const text = buildContinuationContext({ sourceCard: card() });
  assert.match(text, /不是用户当前直接输入/);
  assert.match(text, /原任务摘要：帮我把发布清单整理完/);
  assert.match(text, /最近一次回复摘要：已完成一半/);
  assert.match(text, /接续卡/);
  assert.match(text, /不可逆操作前向用户确认/);
});
