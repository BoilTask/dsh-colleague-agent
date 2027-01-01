import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MIDRUN_COMPACT_EXCERPT_CHARS,
  MIDRUN_EXCERPT_CHARS,
  MIDRUN_FULL_TEXT_MAX_CHARS,
  buildMidRunMessageLine,
  buildMidRunNoticeText,
} from '../src/host/midrun-input.js';
import { formatModelTime } from '../src/host/time-format.js';

function message(overrides = {}) {
  return {
    messageId: 'feishu:om_mid_1',
    chatId: 'feishu:oc_g1',
    senderId: 'ou_alice',
    senderType: 'user',
    senderName: 'Alice',
    msgType: 'text',
    contentText: '补充一下：用蓝色主题',
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('short mid-run messages are injected in full with id, sender, time and routing instructions', () => {
  const text = buildMidRunNoticeText({ message: message() });
  assert.match(text, /【回复进行中新收到的消息/);
  assert.match(text, /feishu:om_mid_1/);
  assert.match(text, /Alice/);
  assert.equal(text.includes(formatModelTime(1_700_000_000_000)), true);
  assert.match(text, /UTC[+-]\d{2}:\d{2}/);
  assert.match(text, /补充一下：用蓝色主题/);
  assert.match(text, /colleague_route_midrun_messages/);
  assert.match(text, /incorporated/);
  assert.match(text, /deferred/);
  assert.match(text, /priority/);
  assert.match(text, /未标记的消息默认按 deferred 处理/);
  assert.match(text, /colleague_history_search（message_ids 加 full: true）/);
  assert.match(text, /colleague_read_attachments/);
});

test('long mid-run messages are truncated with an on-demand full-text pointer', () => {
  const longText = `开头${'甲'.repeat(MIDRUN_FULL_TEXT_MAX_CHARS + 200)}结尾`;
  const line = buildMidRunMessageLine(message({ contentText: longText }));
  assert.match(line.line, /开头/);
  assert.equal(line.line.includes('结尾'), false);
  assert.match(line.line, new RegExp(`正文共 \\d+ 字，已截断，完整原文请按消息 ID 读取`));
  assert.ok(line.chars <= MIDRUN_EXCERPT_CHARS + 40, `摘录长度应受控：${line.chars}`);
  assert.match(line.line, /feishu:om_mid_1/);
});

test('compact index mode shortens excerpts for later messages in the same run', () => {
  const longText = `${'乙'.repeat(300)}结尾`;
  const normal = buildMidRunMessageLine(message({ contentText: longText }));
  const compact = buildMidRunMessageLine(message({ contentText: longText }), { compact: true });
  assert.ok(compact.chars < normal.chars);
  assert.ok(compact.chars <= MIDRUN_COMPACT_EXCERPT_CHARS + 40);
  assert.match(compact.line, /已省略，完整原文请按消息 ID 读取/);
  assert.match(compact.line, new RegExp(`共 ${Array.from(longText).length} 字`));
});

test('attachment lists are kept as placeholders for on-demand reading', () => {
  const line = buildMidRunMessageLine(message({
    contentText: '[图片]',
    msgType: 'image',
    rawContent: JSON.stringify({ image_key: 'img_1' }),
  }));
  assert.match(line.line, /feishu:om_mid_1/);
  assert.match(line.line, /附件|按需读取/);
  assert.equal(line.line.includes('img_1'), false);
});

test('missing message id is rejected by the notice builder', () => {
  assert.throws(() => buildMidRunNoticeText({ message: { messageId: '', contentText: 'x' } }), /需要带消息 ID/);
});
