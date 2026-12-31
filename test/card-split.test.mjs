import assert from 'node:assert/strict';
import test from 'node:test';
import { planCardParts } from '../src/host/card-split.js';

const fakeBuild = (part, meta) => ({ index: meta.index, total: meta.total, text: part });
const cardBytes = (card) => Buffer.byteLength(JSON.stringify(card), 'utf8');

function createLogger() {
  return {
    infos: [],
    warnings: [],
    info(text) { this.infos.push(text); },
    warn(text) { this.warnings.push(text); },
  };
}

function sampleParts() {
  return [
    `第一段：${'甲'.repeat(120)}`,
    `第二段：${'乙'.repeat(120)}`,
    `第三段：${'丙'.repeat(120)}`,
  ];
}

function sampleBudget(parts) {
  const firstBytes = cardBytes(fakeBuild(parts[0], { index: 0, total: 2 }));
  const secondBytes = cardBytes(fakeBuild(`（续）\n${parts[1]}\n\n${parts[2]}`, { index: 1, total: 2 }));
  return Math.max(firstBytes, secondBytes) + 20;
}

test('fitting check uses serialized card bytes instead of the old 3800-character cap', async () => {
  const text = 'a'.repeat(12000);
  let calls = 0;
  const llm = { async complete() { calls += 1; throw new Error('不应调用模型'); } };
  const plan = await planCardParts({ text, buildCard: fakeBuild, llm });
  assert.equal(plan.source, 'single');
  assert.deepEqual(plan.parts, [text]);
  assert.equal(calls, 0);
});

test('the model can write multiple continuation cards with short transitions', async () => {
  const [first, second, third] = sampleParts();
  const original = [first, second, third].join('\n\n');
  const continuation = `（续）\n${second}\n\n${third}`;
  const budgetBytes = sampleBudget([first, second, third]);
  assert.ok(cardBytes(fakeBuild(original, { index: 0, total: 1 })) > budgetBytes);
  const llm = {
    calls: [],
    async complete(request) {
      llm.calls.push(request);
      return JSON.stringify({ cards: [first, continuation] });
    },
  };
  const logger = createLogger();
  const plan = await planCardParts({ text: original, buildCard: fakeBuild, llm, budgetBytes, logger, now: () => 1000 });
  assert.equal(plan.source, 'model');
  assert.deepEqual(plan.parts, [first, continuation]);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].lightweight, true);
  assert.equal(llm.calls[0].maxTokens >= 1024, true);
  assert.match(llm.calls[0].system, /JSON/);
  assert.match(llm.calls[0].prompt, /UTF-8 字节预算/);
  assert.match(llm.calls[0].prompt, /第一段/);
  assert.match(logger.infos.join('\n'), /由模型拆成 2 张卡片/);
});

test('model output that drops or rewrites content falls back to rule-based cards', async () => {
  const [first, second, third] = sampleParts();
  const original = [first, second, third].join('\n\n');
  const budgetBytes = sampleBudget([first, second, third]);
  const logger = createLogger();
  const llm = { async complete() { return JSON.stringify({ cards: [first, second] }); } };
  const plan = await planCardParts({ text: original, buildCard: fakeBuild, llm, budgetBytes, logger, now: () => 0 });
  assert.equal(plan.source, 'rule');
  assert.equal(plan.parts.join('').replace(/\s+/gu, ''), original.replace(/\s+/gu, ''));
  assert.equal(plan.parts.every((part) => cardBytes(fakeBuild(part, { index: 0, total: 2 })) <= budgetBytes), true);
  assert.match(logger.warnings.join('\n'), /长回答模型拆分不可用，改用规则拆卡/);
  assert.match(logger.warnings.join('\n'), /分卡后正文缺失、改写或顺序变化/);
});

test('an over-budget model card falls back to rule-based cards', async () => {
  const [first, second, third] = sampleParts();
  const original = [first, second, third].join('\n\n');
  const budgetBytes = sampleBudget([first, second, third]);
  const logger = createLogger();
  const llm = { async complete() { return JSON.stringify({ cards: [original] }); } };
  const plan = await planCardParts({ text: original, buildCard: fakeBuild, llm, budgetBytes, logger, now: () => 0 });
  assert.equal(plan.source, 'rule');
  assert.equal(plan.parts.join('').replace(/\s+/gu, ''), original.replace(/\s+/gu, ''));
  assert.match(logger.warnings.join('\n'), /超过体积预算/);
});

test('model timeout falls back to rule-based cards instead of aborting the reply', async () => {
  const [first, second, third] = sampleParts();
  const original = [first, second, third].join('\n\n');
  const budgetBytes = sampleBudget([first, second, third]);
  const logger = createLogger();
  const llm = {
    complete({ signal }) {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    },
  };
  // Node 22 的 AbortSignal.timeout 内部定时器是 unref 的；这个用例等待超时触发，
  // 需要一个 ref 的定时器保持事件循环，避免 test runner 把等待中的用例误判为 cancelledByParent。
  const keepAlive = setInterval(() => {}, 10);
  let plan;
  try {
    plan = await planCardParts({ text: original, buildCard: fakeBuild, llm, budgetBytes, logger, timeoutMs: 20, now: () => 0 });
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(plan.source, 'rule');
  assert.equal(plan.parts.join('').replace(/\s+/gu, ''), original.replace(/\s+/gu, ''));
  assert.match(logger.warnings.join('\n'), /模型拆分不可用，改用规则拆卡/);
});

test('an aborted reply signal stops planning before card work starts', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    planCardParts({ text: '任何内容', buildCard: fakeBuild, signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  );
});

test('rule-based splitting keeps fenced code blocks intact when another card can hold them', async () => {
  const intro = '前言'.repeat(120);
  const code = `\`\`\`js\n${'const value = "甲";\n'.repeat(20)}\`\`\``;
  const outro = '结尾'.repeat(80);
  const original = [intro, code, outro].join('\n\n');
  const budgetBytes = cardBytes(fakeBuild(`${code}\n\n${outro}`, { index: 1, total: 999 })) + 30;
  assert.ok(cardBytes(fakeBuild(original, { index: 0, total: 999 })) > budgetBytes);
  assert.ok(cardBytes(fakeBuild(`${intro}\n\n${code}`, { index: 0, total: 999 })) > budgetBytes);
  const plan = await planCardParts({ text: original, buildCard: fakeBuild, budgetBytes, now: () => 0 });
  assert.equal(plan.source, 'rule');
  assert.equal(plan.parts.length, 2);
  assert.equal(plan.parts[0], intro);
  assert.equal(plan.parts[1], `${code}\n\n${outro}`);
  assert.equal((plan.parts[1].match(/```/g) ?? []).length, 2);
});
