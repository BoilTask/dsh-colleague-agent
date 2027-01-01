import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { prepareInboundAttachments, buildInboundContextEntries, sanitizeFileName } from '../src/host/inbound-media.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function mediaMessage(overrides = {}) {
  return {
    messageId: 'feishu:om_1',
    senderId: 'ou_alice',
    senderName: 'Alice',
    msgType: 'image',
    rawContent: JSON.stringify({ image_key: 'img_1' }),
    ...overrides,
  };
}

function fakeGateway(resources = {}) {
  const calls = [];
  return {
    calls,
    async downloadMessageResource(colleagueId, messageId, key, options) {
      calls.push({ colleagueId, messageId, key, options });
      const value = resources[key];
      if (value instanceof Error) throw value;
      const bytes = value ?? PNG_BYTES;
      return { stream: Readable.from([bytes]) };
    },
  };
}

test('prepareInboundAttachments saves images, files, videos and video covers into the workspace', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'colleague-inbound-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const html = Buffer.from('<!doctype html><h1>报告</h1>');
  const video = Buffer.from('fake-mp4-bytes');
  const gateway = fakeGateway({
    img_1: PNG_BYTES,
    file_html: html,
    file_video: video,
    img_cover: PNG_BYTES,
  });
  const messages = [
    mediaMessage(),
    mediaMessage({
      messageId: 'feishu:om_file',
      msgType: 'file',
      rawContent: JSON.stringify({ file_key: 'file_html', file_name: '报告.html' }),
    }),
    mediaMessage({
      messageId: 'feishu:om_video',
      msgType: 'media',
      rawContent: JSON.stringify({ file_key: 'file_video', image_key: 'img_cover', file_name: '演示.mp4', duration: 5000 }),
    }),
  ];
  const attachments = await prepareInboundAttachments({
    gateway,
    colleague: { id: 'colleague-1' },
    workspaceRoot: workspace,
    messages,
    logger: { warn() {} },
  });
  assert.equal(attachments.length, 4);
  const image = attachments.find((item) => item.messageId === 'feishu:om_1');
  const file = attachments.find((item) => item.messageId === 'feishu:om_file');
  const videoItem = attachments.find((item) => item.messageId === 'feishu:om_video' && item.kind === 'video');
  const cover = attachments.find((item) => item.messageId === 'feishu:om_video' && item.role === 'video-cover');
  assert.equal(image.mediaType, 'image/png');
  assert.equal(image.path.endsWith('.png'), true);
  assert.equal(image.path.startsWith(path.join(workspace, '.colleague-agent', 'inbound', 'feishu_om_1')), true);
  assert.deepEqual(await readFile(file.path), html);
  assert.deepEqual(await readFile(videoItem.path), video);
  assert.equal(cover.mediaType, 'image/png');
  assert.deepEqual(await readFile(cover.path), PNG_BYTES);
  assert.deepEqual(gateway.calls.map((call) => [call.key, call.options.type]), [
    ['img_1', 'image'],
    ['file_html', 'file'],
    ['file_video', 'file'],
    ['img_cover', 'image'],
  ]);

  const entries = buildInboundContextEntries({ messages, attachments });
  assert.equal(entries.length, 3);
  assert.match(entries[0].text, /图片「图片」/);
  assert.equal(entries[0].images.length, 1);
  assert.equal(entries[0].images[0].path, image.path);
  assert.match(entries[1].text, /报告\.html/);
  assert.match(entries[1].text, /read 等工具/);
  assert.equal(entries[1].images, undefined);
  assert.match(entries[2].text, /视频「演示\.mp4」/);
  assert.equal(entries[2].images.length, 1);
  assert.equal(entries[2].images[0].path, cover.path);
});

test('prepareInboundAttachments records per-file failures and sanitizes file names', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'colleague-inbound-fail-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const gateway = fakeGateway({ file_bad: new Error('飞书返回 403') });
  const warnings = [];
  const messages = [mediaMessage({
    messageId: 'feishu:om_bad',
    msgType: 'file',
    rawContent: JSON.stringify({ file_key: 'file_bad', file_name: '../../秘密.html' }),
  })];
  const attachments = await prepareInboundAttachments({
    gateway,
    colleague: { id: 'colleague-1' },
    workspaceRoot: workspace,
    messages,
    logger: { warn: (text) => warnings.push(text) },
  });
  assert.equal(attachments.length, 1);
  assert.match(attachments[0].error, /飞书返回 403/);
  assert.equal(warnings.length, 1);
  const entries = buildInboundContextEntries({ messages, attachments });
  assert.match(entries[0].text, /下载失败：飞书返回 403/);
  await assert.rejects(() => access(path.join(workspace, '.colleague-agent', 'inbound', 'feishu_om_bad', '1-秘密.html')));
  assert.equal(sanitizeFileName('../../秘密.html', 'fallback'), '秘密.html');
  assert.equal(sanitizeFileName('a/b\\c.txt', 'fallback'), 'c.txt');
  assert.equal(sanitizeFileName('   ', 'fallback'), 'fallback');
});

test('prepareInboundAttachments stops with AbortError when the turn is cancelled', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'colleague-inbound-abort-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => prepareInboundAttachments({
      gateway: fakeGateway(),
      colleague: { id: 'colleague-1' },
      workspaceRoot: workspace,
      messages: [mediaMessage()],
      signal: controller.signal,
      logger: { warn() {} },
    }),
    (error) => error.name === 'AbortError',
  );
});
