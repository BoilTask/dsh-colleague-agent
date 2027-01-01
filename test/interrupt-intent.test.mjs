import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractInterruptText,
  matchExplicitInterrupt,
  resolveExplicitInterrupt,
} from '../src/host/interrupt-intent.js';

function message(overrides = {}) {
  return {
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_g1',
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

test('explicit interrupt instructions are matched by rules only', () => {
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

test('rule hits resolve the active reply target without any model call', () => {
  const decision = resolveExplicitInterrupt({
    message: message(),
    activeReply: { triggerMessageId: 'feishu:om_prev', triggerMessageIds: ['feishu:om_prev'] },
  });
  assert.equal(decision.interrupt, true);
  assert.equal(decision.source, 'rule');
  assert.equal(decision.confidence, 1);
  assert.equal(decision.targetMessageId, 'feishu:om_prev');

  const unlocated = resolveExplicitInterrupt({ message: message() });
  assert.equal(unlocated.interrupt, false);
  assert.equal(unlocated.reason, '无法定位当前正在处理的回复');

  const nonStop = resolveExplicitInterrupt({
    message: message({ contentText: '不对，换个思路' }),
    activeReply: { triggerMessageId: 'feishu:om_prev' },
  });
  assert.equal(nonStop.interrupt, false);
  assert.equal(nonStop.source, 'rule');

  const nonText = resolveExplicitInterrupt({
    message: message({ msgType: 'image', contentText: '[图片]' }),
    activeReply: { triggerMessageId: 'feishu:om_prev' },
  });
  assert.equal(nonText.interrupt, false);
  assert.equal(nonText.source, 'none');
});

test('batch trigger ids fall back to the first active message when the trigger id is absent', () => {
  const decision = resolveExplicitInterrupt({
    message: message({ contentText: '停止' }),
    activeReply: { triggerMessageId: '', triggerMessageIds: ['feishu:om_a', 'feishu:om_b'] },
  });
  assert.equal(decision.interrupt, true);
  assert.equal(decision.targetMessageId, 'feishu:om_a');
});
