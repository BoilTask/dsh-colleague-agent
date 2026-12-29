import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  classifyOutboundAttachment,
  sniffImageMediaType,
} from '../src/host/attachments.js';

test('sniffImageMediaType recognizes PNG, JPEG, GIF and WebP signatures', () => {
  assert.equal(sniffImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(sniffImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMediaType(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(sniffImageMediaType(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImageMediaType(Buffer.from('not-an-image')), null);
});

test('classifyOutboundAttachment maps image, mp4, html and size limits', () => {
  assert.deepEqual(classifyOutboundAttachment('photo.PNG', 1024), { kind: 'image', fileType: 'image', extension: '.png' });
  assert.deepEqual(classifyOutboundAttachment('clip.mp4', MAX_FILE_BYTES), { kind: 'video', fileType: 'mp4', extension: '.mp4' });
  assert.deepEqual(classifyOutboundAttachment('index.html', 2048), { kind: 'file', fileType: 'stream', extension: '.html' });
  assert.deepEqual(classifyOutboundAttachment('big.png', MAX_IMAGE_BYTES + 1), { kind: 'file', fileType: 'stream', extension: '.png' });
  assert.throws(() => classifyOutboundAttachment('big.png', MAX_FILE_BYTES + 1), /30MB/);
  assert.throws(() => classifyOutboundAttachment('clip.mp4', MAX_FILE_BYTES + 1), /30MB/);
  assert.throws(() => classifyOutboundAttachment('empty.txt', 0), /空文件/);
});
