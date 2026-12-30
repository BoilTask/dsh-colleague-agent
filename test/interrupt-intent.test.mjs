import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InterruptDetector,
  buildInterruptPrompt,
  extractInterruptText,
  matchExplicitInterrupt,
  parseInterruptDecision,
} from '../src/host/interrupt-intent.js';

const colleague = { id: 'xiaotong', label: '小同' };

function message(overrides = {}) {
  return {
    messageId: 'om_1',
    chatId: 'oc_g1',
    senderId: 'ou_alice',
    senderName: 'Alice',
    senderType: 'user',
    msgType: 'text',
    contentText: '@_user_1 中断之前的消息，按新方案重做',
    mentionedAccount: true,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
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

test('explicit interrupt instructions are matched without calling the model', () => {
  const positives = [
    '@_user_1 中断之前的消息，按新方案重做',
    '@_user_1 停止之前回复',
    '@_user_1 停掉刚才的任务，换个做法',
    '@_user_1 取消当前任务',
    '@_user_1 之前的消息不用回了，改做这个',
    '@_user_1 停一下',
    '@_user_1 停止',
    '@_user_1 中断',
    '@_user_1 暂停一下',
    '@_user_1 别做了，换个方向',
    '@_user_1 停止，改做这个',
    '@_user_1 停止生成',
  ];
  for (const text of positives) {
    assert.equal(matchExplicitInterrupt(text), true, text);
  }
});

test('questions, negations and examples are not treated as explicit interrupts', () => {
  const negatives = [
    '@_user_1 怎么中断之前的消息？',
    '@_user_1 如何停止之前的回复',
    '@_user_1 中断之前的消息是什么意思',
    '@_user_1 不要中断之前的消息',
    '@_user_1 我没让你中断之前的消息',
    '@_user_1 别随便中断之前的任务',
    '@_user_1 如果我说中断之前的消息会怎样',
    '@_user_1 比如停止之前回复会怎么样',
    '@_user_1 继续做',
    '@_user_1 先把这个做完，再做那个',
    '@_user_1 这个线程怎么停止',
    '@_user_1 停止别的群里的任务',
    '@_user_1 中断别人的回复',
    '',
  ];
  for (const text of negatives) {
    assert.equal(matchExplicitInterrupt(text), false, text);
  }
});

test('interrupt text extraction only accepts human text or rich-text messages', () => {
  assert.equal(extractInterruptText(message()), '中断之前的消息，按新方案重做');
  assert.equal(extractInterruptText(message({ msgType: 'post', contentText: '中断之前的消息', rawContent: null })), '中断之前的消息');
  assert.equal(extractInterruptText(message({ senderType: 'app' })), '');
  assert.equal(extractInterruptText(message({ msgType: 'image', contentText: '[图片]' })), '');
  assert.equal(extractInterruptText(message({ contentText: '' })), '');
});

test('explicit rule hits return immediately without a model call', async (t) => {
  const llm = createLlm('{"interrupt": false, "confidence": 0, "reason": "不应调用"}');
  const detector = new InterruptDetector({ llm, logger: { warn() {} } });
  const decision = await detector.judge({
    colleague,
    chatId: 'oc_g1',
    message: message(),
    activeReply: { triggerMessageId: 'om_prev', triggerMessageIds: ['om_prev'] },
  });
  assert.equal(decision.interrupt, true);
  assert.equal(decision.source, 'rule');
  assert.equal(decision.confidence, 1);
  assert.equal(decision.targetMessageId, 'om_prev');
  assert.equal(llm.calls.length, 0);

  const unlocated = await detector.judge({ colleague, chatId: 'oc_g1', message: message() });
  assert.equal(unlocated.interrupt, false);
  assert.equal(unlocated.reason, '无法定位当前正在处理的回复');
  assert.equal(llm.calls.length, 0);
});

test('non-text messages do not invoke the model', async () => {
  const llm = createLlm('{"interrupt": true, "confidence": 1, "reason": "不应调用"}');
  const detector = new InterruptDetector({ llm, logger: { warn() {} } });
  const decision = await detector.judge({
    colleague,
    chatId: 'oc_g1',
    message: message({ msgType: 'image', contentText: '[图片]' }),
  });
  assert.equal(decision.interrupt, false);
  assert.equal(decision.source, 'none');
  assert.equal(llm.calls.length, 0);
});

test('model-judged colloquial interrupts require high confidence and pass lightweight flags', async () => {
  const llm = createLlm('{"interrupt": true, "target_message_id": "om_prev", "confidence": 0.86, "reason": "明确要求停掉当前任务"}');
  const detector = new InterruptDetector({ llm, logger: { warn() {} } });
  const decision = await detector.judge({
    colleague,
    chatId: 'oc_g1',
    message: message({ contentText: '@_user_1 这个先别弄了，赶紧停掉' }),
    contextMessages: [],
    activeReply: { triggerMessageId: 'om_prev', triggerMessageIds: ['om_prev'], elapsedMs: 5000 },
    now: 1_700_000_010_000,
  });
  assert.equal(decision.interrupt, true);
  assert.equal(decision.targetMessageId, 'om_prev');
  assert.equal(decision.source, 'model');
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].lightweight, true);
  assert.equal(llm.calls[0].maxTokens, 128);
  assert.match(llm.calls[0].prompt, /om_prev/);
  assert.match(llm.calls[0].prompt, /已进行 5 秒/);

  const low = new InterruptDetector({
    llm: createLlm('{"interrupt": true, "target_message_id": "om_prev", "confidence": 0.5, "reason": "不确定"}'),
    logger: { warn() {} },
  });
  const lowDecision = await low.judge({
    colleague,
    chatId: 'oc_g1',
    message: message({ contentText: '@_user_1 不对，别按刚才的来' }),
    activeReply: { triggerMessageId: 'om_prev', triggerMessageIds: ['om_prev'] },
  });
  assert.equal(lowDecision.interrupt, false);
  assert.equal(lowDecision.confidence, 0.5);
});

test('model interrupt verdicts without a matching target message fail closed', async () => {
  const missing = new InterruptDetector({
    llm: createLlm('{"interrupt": true, "confidence": 0.95, "reason": "没给目标"}'),
    logger: { warn() {} },
  });
  const missingDecision = await missing.judge({
    colleague,
    chatId: 'oc_g1',
    message: message({ contentText: '@_user_1 这个先别弄了，赶紧停掉' }),
    activeReply: { triggerMessageId: 'om_prev', triggerMessageIds: ['om_prev'] },
  });
  assert.equal(missingDecision.interrupt, false);
  assert.equal(missingDecision.targetMessageId, null);
  assert.equal(missingDecision.claimedInterrupt, true);
  assert.match(missingDecision.reason, /目标/);

  const wrong = new InterruptDetector({
    llm: createLlm('{"interrupt": true, "target_message_id": "om_other", "confidence": 0.95, "reason": "指别的任务"}'),
    logger: { warn() {} },
  });
  const wrongDecision = await wrong.judge({
    colleague,
    chatId: 'oc_g1',
    message: message({ contentText: '@_user_1 停掉别的群那个任务' }),
    activeReply: { triggerMessageId: 'om_prev', triggerMessageIds: ['om_prev'] },
  });
  assert.equal(wrongDecision.interrupt, false);
  assert.equal(wrongDecision.targetMessageId, null);
});

test('model failure, invalid output and non-boolean flags fail closed', async (t) => {
  const warnings = [];
  const failing = new InterruptDetector({
    llm: createLlm(() => { throw new Error('model down'); }),
    logger: { warn(text) { warnings.push(text); } },
  });
  const failed = await failing.judge({
    colleague,
    chatId: 'oc_g1',
    message: message({ contentText: '@_user_1 不对，换个思路' }),
  });
  assert.equal(failed.interrupt, false);
  assert.equal(failed.degraded, true);
  assert.equal(failed.reason, 'interrupt_judge_error');
  assert.match(warnings.join('\n'), /中断意图模型调用失败/);

  const invalid = new InterruptDetector({
    llm: createLlm('not json'),
    logger: { warn(text) { warnings.push(text); } },
  });
  const invalidDecision = await invalid.judge({
    colleague,
    chatId: 'oc_g1',
    message: message({ contentText: '@_user_1 不对，换个思路' }),
  });
  assert.equal(invalidDecision.interrupt, false);
  assert.equal(invalidDecision.reason, 'interrupt_judge_invalid_output');
  assert.equal(parseInterruptDecision('{"interrupt": "yes"}'), null);
  assert.deepEqual(parseInterruptDecision('```json\n{"interrupt": true, "target_message_id": "om_prev", "confidence": 2, "reason": "ok"}\n```'), {
    interrupt: true,
    confidence: 1,
    reason: 'ok',
    targetMessageId: 'om_prev',
  });
});

test('model call abort propagates instead of being downgraded', async () => {
  const controller = new AbortController();
  const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const llm = createLlm(() => {
    controller.abort();
    throw abortError;
  });
  const detector = new InterruptDetector({ llm, logger: { warn() {} } });
  await assert.rejects(
    detector.judge({
      colleague,
      chatId: 'oc_g1',
      message: message({ contentText: '@_user_1 不对，换个思路' }),
      signal: controller.signal,
    }),
    (error) => error.name === 'AbortError',
  );
});

test('interrupt prompt includes context, active reply and strict criteria', () => {
  const prompt = buildInterruptPrompt({
    colleague,
    chatId: 'oc_g1',
    message: message({ contentText: '@_user_1 不对，换个思路' }),
    contextMessages: [message({ messageId: 'om_prev', contentText: '帮我写一个周报', senderName: 'Alice' })],
    activeReply: {
      triggerMessageId: 'om_prev',
      triggerMessageIds: ['om_prev'],
      triggerText: '帮我写一个周报',
      triggerSenderName: 'Alice',
      threadKey: 'om_root',
      elapsedMs: 1500,
    },
    now: 1_700_000_010_000,
  });
  assert.match(prompt, /小同/);
  assert.match(prompt, /om_prev/);
  assert.match(prompt, /om_root/);
  assert.match(prompt, /帮我写一个周报/);
  assert.match(prompt, /已进行 2 秒/);
  assert.match(prompt, /interrupt=false/);
  assert.match(prompt, /正常排队/);
  assert.match(prompt, /target_message_id/);
  assert.match(prompt, /拿不准时 interrupt=false/);
});
