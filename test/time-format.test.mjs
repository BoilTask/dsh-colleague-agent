import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatCurrentTimeForModel,
  formatModelTime,
  parseTimeBoundaryMs,
} from '../src/host/time-format.js';
import { buildGatePlanUserPrompt, buildGateUserPrompt } from '../src/host/gate.js';
import { buildActionPrompt } from '../src/host/reply-pipeline.js';
import { buildActionSystemPrompt } from '../src/host/agent-runtime.js';
import { buildMidRunNoticeText } from '../src/host/midrun-input.js';

const EARLY_MORNING_MS = Date.parse('2027-01-01T00:30:00+08:00');

test('model times use local wall clock with UTC offset and zone instead of bare UTC', () => {
  assert.equal(formatModelTime(EARLY_MORNING_MS, { timeZone: 'Asia/Shanghai' }), '2027-01-01 00:30:00 星期五（UTC+08:00，Asia/Shanghai）');
  assert.equal(formatModelTime(EARLY_MORNING_MS, { timeZone: 'UTC' }), '2026-12-31 16:30:00 星期四（UTC+00:00，UTC）');
  assert.equal(formatModelTime(EARLY_MORNING_MS, { timeZone: 'America/New_York' }), '2026-12-31 11:30:00 星期四（UTC-05:00，America/New_York）');
  assert.equal(formatModelTime(undefined, { timeZone: 'Asia/Shanghai' }), '未知时间');
  assert.equal(formatModelTime('not-a-time', { timeZone: 'Asia/Shanghai' }), '未知时间');
});

test('current time carries Unix milliseconds for history range queries', () => {
  const text = formatCurrentTimeForModel(EARLY_MORNING_MS, { timeZone: 'Asia/Shanghai' });
  assert.match(text, /2027-01-01 00:30:00 星期五（UTC\+08:00，Asia\/Shanghai）/);
  assert.match(text, new RegExp(`Unix 毫秒时间戳：${EARLY_MORNING_MS}\\b`));
});

test('history time bounds accept millisecond timestamps, numeric strings and ISO 8601 with offsets', () => {
  assert.equal(parseTimeBoundaryMs(EARLY_MORNING_MS), EARLY_MORNING_MS);
  assert.equal(parseTimeBoundaryMs(String(EARLY_MORNING_MS)), EARLY_MORNING_MS);
  assert.equal(parseTimeBoundaryMs('2027-01-01T00:30:00+08:00'), EARLY_MORNING_MS);
  assert.equal(parseTimeBoundaryMs('2026-12-31T16:30:00Z'), EARLY_MORNING_MS);
  assert.equal(parseTimeBoundaryMs(null), null);
  assert.equal(parseTimeBoundaryMs(''), null);
  assert.throws(() => parseTimeBoundaryMs('今晚'), /时间参数无效/);
  assert.throws(() => parseTimeBoundaryMs({}), /时间参数无效/);
});

test('prompts shown to the model never fall back to bare UTC around midnight', () => {
  const message = {
    messageId: 'feishu:om_early',
    chatId: 'feishu:oc_g1',
    senderId: 'ou_alice',
    senderName: 'Alice',
    senderType: 'user',
    msgType: 'text',
    contentText: '现在几点了？今天几号？',
    mentionedAccount: true,
    createdAt: EARLY_MORNING_MS,
  };
  const colleague = { id: 'xiaotong', label: '小同' };
  const currentTimePrompts = [
    buildGateUserPrompt({ colleague, chatId: 'feishu:oc_g1', batch: [message], now: EARLY_MORNING_MS }),
    buildGatePlanUserPrompt({ colleague, chatId: 'feishu:oc_g1', batch: [message], now: EARLY_MORNING_MS }),
    buildActionPrompt({ chatId: 'feishu:oc_g1', batch: [message], now: EARLY_MORNING_MS }).injectedContext[0].text,
  ];
  for (const prompt of currentTimePrompts) {
    assert.equal(prompt.includes(`当前时间：${formatModelTime(EARLY_MORNING_MS)}`), true, prompt.slice(0, 200));
    assert.equal(prompt.includes('2026-12-31T16:30:00.000Z'), false, '提示词不应再出现 UTC 裸时间');
  }
  const midrun = buildMidRunNoticeText({ message });
  assert.equal(midrun.includes(formatModelTime(EARLY_MORNING_MS)), true);
  assert.equal(midrun.includes('2026-12-31T16:30:00.000Z'), false, '提示词不应再出现 UTC 裸时间');
  assert.match(buildActionSystemPrompt(colleague), /时间口径：.*本机本地时间.*不要自行换算成 UTC/);
});
