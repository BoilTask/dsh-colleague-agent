import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeFeishuMessage,
  describeMessageAttachments,
  extractMessageAttachments,
  isSupportedMessageType,
  parseFeishuContent,
} from '../src/host/feishu-content.js';

test('parseFeishuContent extracts attachments from image, file, media and audio messages', () => {
  assert.deepEqual(parseFeishuContent('image', JSON.stringify({ image_key: 'img_1' })), {
    text: '[图片]',
    attachments: [{ kind: 'image', resourceKey: 'img_1', resourceType: 'image', name: '图片' }],
  });
  assert.deepEqual(parseFeishuContent('file', JSON.stringify({ file_key: 'file_1', file_name: 'index.html' })), {
    text: '[文件：index.html]',
    attachments: [{ kind: 'file', resourceKey: 'file_1', resourceType: 'file', name: 'index.html' }],
  });
  assert.deepEqual(parseFeishuContent('media', JSON.stringify({
    file_key: 'file_video',
    image_key: 'img_cover',
    file_name: 'clip.mp4',
    duration: 5000,
  })), {
    text: '[视频：clip.mp4]',
    attachments: [{
      kind: 'video',
      resourceKey: 'file_video',
      resourceType: 'file',
      name: 'clip.mp4',
      coverKey: 'img_cover',
      duration: 5000,
    }],
  });
  assert.deepEqual(parseFeishuContent('audio', JSON.stringify({ file_key: 'file_audio', duration: 2000 })), {
    text: '[语音]',
    attachments: [{ kind: 'audio', resourceKey: 'file_audio', resourceType: 'file', name: '语音', duration: 2000 }],
  });
});

test('parseFeishuContent renders rich text and collects inline media', () => {
  const parsed = parseFeishuContent('post', JSON.stringify({
    zh_cn: {
      title: '标题',
      content: [
        [
          { tag: 'text', text: '你好 ' },
          { tag: 'at', user_name: '张三' },
          { tag: 'a', text: '链接', href: 'https://example.com' },
        ],
        [
          { tag: 'img', image_key: 'img_a' },
          { tag: 'media', file_key: 'file_v', image_key: 'img_cover' },
          { tag: 'emotion', emoji_type: 'SMILE' },
        ],
      ],
    },
  }));
  assert.equal(parsed.text, '标题\n你好 @张三链接 (https://example.com)\n[图片][视频][表情]');
  assert.deepEqual(parsed.attachments, [
    { kind: 'image', resourceKey: 'img_a', resourceType: 'image', name: '图片' },
    {
      kind: 'video',
      resourceKey: 'file_v',
      resourceType: 'file',
      name: '视频',
      coverKey: 'img_cover',
    },
  ]);
});

test('describeFeishuMessage falls back for legacy rows and unknown types', () => {
  assert.equal(describeFeishuMessage({ msgType: 'image', rawContent: JSON.stringify({ image_key: 'img_1' }) }), '[图片]');
  assert.equal(describeFeishuMessage({ msgType: 'interactive', contentText: null, rawContent: '{}' }), '[卡片消息]');
  assert.equal(describeFeishuMessage({ msgType: 'text', contentText: '已有正文' }), '已有正文');
  assert.equal(isSupportedMessageType('post'), true);
  assert.equal(isSupportedMessageType('interactive'), true);
  assert.deepEqual(extractMessageAttachments({
    msgType: 'file',
    rawContent: JSON.stringify({ file_key: 'file_1', file_name: 'a.pdf' }),
  }), [{ kind: 'file', resourceKey: 'file_1', resourceType: 'file', name: 'a.pdf' }]);
});

test('describeMessageAttachments lists rich-text, image and file attachments with the read tool hint', () => {
  const post = {
    messageId: 'feishu:om_post',
    msgType: 'post',
    rawContent: JSON.stringify({
      zh_cn: {
        content: [[
          { tag: 'img', image_key: 'img_a' },
          { tag: 'media', file_key: 'file_v', image_key: 'img_cover' },
        ]],
      },
    }),
  };
  assert.equal(
    describeMessageAttachments(post),
    '〔附件2个：1 图片、2 视频；按需读取：colleague_read_attachments(message_id="feishu:om_post")〕',
  );
  const file = {
    messageId: 'feishu:om_file',
    msgType: 'file',
    rawContent: JSON.stringify({ file_key: 'file_1', file_name: '季度报告.pdf' }),
  };
  assert.equal(
    describeMessageAttachments(file),
    '〔附件1个：1 文件「季度报告.pdf」；按需读取：colleague_read_attachments(message_id="feishu:om_file")〕',
  );
  assert.equal(describeMessageAttachments({ messageId: 'feishu:om_text', msgType: 'text', rawContent: JSON.stringify({ text: '你好' }) }), '');
  assert.equal(describeMessageAttachments({ messageId: '', msgType: 'image', rawContent: JSON.stringify({ image_key: 'img_1' }) }), '');
});
