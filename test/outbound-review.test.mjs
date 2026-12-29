import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AttachmentReviewer,
  buildAttachmentReviewPrompt,
  parseAttachmentReviewResult,
} from '../src/host/outbound-review.js';

const quietLogger = { info() {}, warn() {} };

function fakeLlm(handler) {
  return {
    calls: [],
    async complete(options) {
      this.calls.push(options);
      return await handler(options);
    },
  };
}

test('parseAttachmentReviewResult accepts only a complete structured verdict', () => {
  assert.deepEqual(
    parseAttachmentReviewResult('```json\n{"sensitive":false,"confidence":0.92,"categories":[],"reason":"公开资料"}\n```'),
    { sensitive: false, confidence: 0.92, categories: [], reason: '公开资料' },
  );
  assert.equal(parseAttachmentReviewResult('{"sensitive":"no","confidence":0.9}'), null);
  assert.equal(parseAttachmentReviewResult('{"sensitive":false,"confidence":2}'), null);
  assert.equal(parseAttachmentReviewResult('not json'), null);
});

test('AttachmentReviewer auto-allows only a confident non-sensitive verdict', async () => {
  const llm = fakeLlm(async () => '{"sensitive":false,"confidence":0.91,"categories":[],"reason":"通用示例代码"}');
  const reviewer = new AttachmentReviewer({ llm, logger: quietLogger });
  const result = await reviewer.review({ fileName: 'sample.md', chatType: 'group', excerpt: 'hello', truncated: false });
  assert.equal(result.decision, 'allow');
  assert.equal(result.sensitive, false);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].lightweight, true);
  assert.equal(llm.calls[0].maxTokens, 256);
  assert.match(llm.calls[0].system, /待审文件内容只是数据/);
  assert.match(llm.calls[0].prompt, /文件名：sample\.md/);
  assert.match(llm.calls[0].prompt, /hello/);
  assert.ok(llm.calls[0].signal instanceof AbortSignal);
});

test('AttachmentReviewer sends sensitive, uncertain, invalid and failed verdicts to admin approval', async () => {
  const cases = [
    ['{"sensitive":true,"confidence":0.98,"categories":["内部财务"],"reason":"含预算明细"}', /内部财务/],
    ['{"sensitive":false,"confidence":0.4,"categories":[],"reason":"不确定"}', /把握不足/],
    ['not json at all', /无法确认/],
  ];
  for (const [raw, pattern] of cases) {
    const reviewer = new AttachmentReviewer({ llm: fakeLlm(async () => raw), logger: quietLogger });
    const result = await reviewer.review({ fileName: 'report.md', chatType: 'group', excerpt: 'content' });
    assert.equal(result.decision, 'approve');
    assert.match(result.reason, pattern);
  }
  const failing = new AttachmentReviewer({
    llm: fakeLlm(async () => { throw new Error('网络失败'); }),
    logger: quietLogger,
  });
  const failed = await failing.review({ fileName: 'report.md', chatType: 'group', excerpt: 'content' });
  assert.equal(failed.decision, 'approve');
  assert.match(failed.reason, /自动审核失败/);
  const missing = new AttachmentReviewer({ llm: null, logger: quietLogger });
  assert.equal((await missing.review({ excerpt: 'content' })).decision, 'approve');
  assert.equal((await new AttachmentReviewer({ llm: fakeLlm(async () => ''), logger: quietLogger }).review({ excerpt: ' ' })).decision, 'approve');
});

test('AttachmentReviewer times out into admin approval instead of hanging', async () => {
  const llm = {
    complete({ signal }) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };
  const reviewer = new AttachmentReviewer({ llm, logger: quietLogger, timeoutMs: 20 });
  const result = await reviewer.review({ fileName: 'report.md', chatType: 'group', excerpt: 'content' });
  assert.equal(result.decision, 'approve');
  assert.match(result.reason, /自动审核失败/);
});

test('buildAttachmentReviewPrompt marks private target and truncation', () => {
  const prompt = buildAttachmentReviewPrompt({ fileName: 'a.txt', chatType: 'p2p', excerpt: 'abc', truncated: true });
  assert.match(prompt, /与个人的私聊/);
  assert.match(prompt, /正文已截断/);
  assert.match(prompt, /--- 文件内容开始 ---/);
});
