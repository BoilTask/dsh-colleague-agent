import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { registerMessageMediaTools, MESSAGE_MEDIA_TOOL_NAME } from '../src/host/message-media-tools.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const VIDEO_BYTES = Buffer.from('fake-mp4-bytes');
const PDF_BYTES = Buffer.from('%PDF-1.4 fake');

function postMessage(overrides = {}) {
  return {
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_a',
    senderId: 'ou_alice',
    senderName: 'Alice',
    msgType: 'post',
    deleted: false,
    rawContent: JSON.stringify({
      zh_cn: {
        title: '',
        content: [[
          { tag: 'text', text: '看这些附件' },
          { tag: 'img', image_key: 'img_1' },
          { tag: 'img', image_key: 'img_2' },
          { tag: 'media', file_key: 'file_v', image_key: 'img_cover' },
        ]],
      },
    }),
    ...overrides,
  };
}

function fileMessage(overrides = {}) {
  return {
    messageId: 'feishu:om_file',
    chatId: 'feishu:oc_a',
    senderId: 'ou_alice',
    senderName: 'Alice',
    msgType: 'file',
    deleted: false,
    rawContent: JSON.stringify({ file_key: 'file_doc', file_name: '报告.pdf' }),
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
      return { stream: Readable.from([value ?? PNG_BYTES]) };
    },
  };
}

async function setup(t, { messages = [], resources = {}, saveImage = null } = {}) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'colleague-media-tool-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const gateway = fakeGateway(resources);
  const context = {
    chatId: 'feishu:oc_a',
    colleague: { id: 'colleague-1' },
    workspace: { mainDirectory: workspace },
    gateway,
    store: {
      getMessagesByIds(ids, chatId) {
        return messages.filter((message) => ids.includes(message.messageId) && message.chatId === chatId);
      },
    },
  };
  const saved = [];
  const defaultSaveImage = async (filePath, name) => {
    const data = await readFile(filePath);
    const ref = {
      attachmentId: `att_${saved.length + 1}`,
      mediaType: 'image/png',
      bytes: data.length,
      width: 1,
      height: 1,
      name,
    };
    saved.push({ filePath, name, ref, data });
    return ref;
  };
  const tools = new Map();
  const agent = { ctx: { tools: { register(tool) { tools.set(tool.name, tool); } } } };
  const registered = registerMessageMediaTools(agent, {
    getContext: () => context,
    saveImage: saveImage ?? defaultSaveImage,
    logger: { info() {}, warn() {} },
  });
  assert.equal(registered, true);
  return { workspace, gateway, context, tools, saved, tool: tools.get(MESSAGE_MEDIA_TOOL_NAME) };
}

test('colleague_read_attachments lists rich-text attachments without downloading', async (t) => {
  const { gateway, tool } = await setup(t, { messages: [postMessage()] });
  const value = await tool.execute({ message_id: 'feishu:om_1' });
  assert.equal(gateway.calls.length, 0);
  assert.deepEqual(value.images, []);
  assert.match(value.message, /消息 feishu:om_1 共 3 个附件（仅清单，尚未下载）/);
  assert.match(value.message, /1\. 图片/);
  assert.match(value.message, /2\. 图片/);
  assert.match(value.message, /3\. 视频/);
  assert.match(value.message, /尚未下载|再次调用本工具/);
  const content = tool.output.render({ message_id: 'feishu:om_1' }, value);
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
});

test('colleague_read_attachments downloads selected images and returns them as image blocks', async (t) => {
  const { workspace, gateway, saved, tool } = await setup(t, { messages: [postMessage()] });
  const value = await tool.execute({ message_id: 'feishu:om_1', indices: [1] });
  assert.deepEqual(gateway.calls.map((call) => [call.messageId, call.key, call.options.type]), [
    ['feishu:om_1', 'img_1', 'image'],
  ]);
  assert.equal(value.images.length, 1);
  assert.equal(value.images[0].attachmentId, 'att_1');
  assert.equal(value.images[0].mediaType, 'image/png');
  assert.equal(value.images[0].width, 1);
  assert.match(value.message, /图片「图片」：已直接展示给你查看/);
  assert.deepEqual(saved[0].data, PNG_BYTES);
  const expectedPath = path.join(workspace, '.colleague-agent', 'inbound', 'feishu_om_1', '1-图片.png');
  assert.equal(saved[0].filePath, expectedPath);
  assert.deepEqual(await readFile(expectedPath), PNG_BYTES);
  const content = tool.output.render({ message_id: 'feishu:om_1', indices: [1] }, value);
  assert.equal(content.length, 2);
  assert.equal(content[0].type, 'text');
  assert.equal(content[1].type, 'image');
  assert.equal(content[1].attachment.attachmentId, 'att_1');
});

test('colleague_read_attachments fetches video with cover, multiple images, and reuses cached files', async (t) => {
  const { workspace, gateway, tool } = await setup(t, {
    messages: [postMessage()],
    resources: { img_1: PNG_BYTES, img_2: PNG_BYTES, file_v: VIDEO_BYTES, img_cover: PNG_BYTES },
  });
  const value = await tool.execute({ message_id: 'feishu:om_1', indices: [3, 1, 2, 1] });
  assert.deepEqual(gateway.calls.map((call) => [call.key, call.options.type]), [
    ['img_1', 'image'],
    ['img_2', 'image'],
    ['file_v', 'file'],
    ['img_cover', 'image'],
  ]);
  assert.equal(value.images.length, 3);
  assert.match(value.message, /视频封面「视频 封面」：已直接展示给你查看/);
  assert.match(value.message, /视频「视频\.mp4」/);
  const videoPath = path.join(workspace, '.colleague-agent', 'inbound', 'feishu_om_1', '3-视频.mp4');
  assert.deepEqual(await readFile(videoPath), VIDEO_BYTES);
  assert.match(value.message, new RegExp(videoPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const coverPath = path.join(workspace, '.colleague-agent', 'inbound', 'feishu_om_1', '3-cover.png');
  assert.deepEqual(await readFile(coverPath), PNG_BYTES);

  const before = gateway.calls.length;
  const cached = await tool.execute({ message_id: 'feishu:om_1', indices: [1, 3] });
  assert.equal(gateway.calls.length, before);
  assert.equal(cached.images.length, 2);
  assert.match(cached.message, /1-图片\.png/);
});

test('colleague_read_attachments saves files to the workspace and returns their paths', async (t) => {
  const { workspace, gateway, tool } = await setup(t, {
    messages: [fileMessage()],
    resources: { file_doc: PDF_BYTES },
  });
  const value = await tool.execute({ message_id: 'feishu:om_file', indices: [1] });
  assert.deepEqual(gateway.calls.map((call) => [call.key, call.options.type]), [['file_doc', 'file']]);
  assert.deepEqual(value.images, []);
  const expectedPath = path.join(workspace, '.colleague-agent', 'inbound', 'feishu_om_file', '1-报告.pdf');
  assert.deepEqual(await readFile(expectedPath), PDF_BYTES);
  assert.match(value.message, /文件「报告\.pdf」/);
  assert.match(value.message, /可用 read 等工具读取内容/);
  assert.match(value.message, new RegExp(expectedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('colleague_read_attachments reports per-attachment failures and degrades when images cannot be saved', async (t) => {
  const gatewayResources = { img_1: new Error('飞书返回 403'), img_2: PNG_BYTES };
  const failing = await setup(t, { messages: [postMessage()], resources: gatewayResources });
  const partial = await failing.tool.execute({ message_id: 'feishu:om_1', indices: [1, 2] });
  assert.match(partial.message, /读取失败：飞书返回 403/);
  assert.equal(partial.images.length, 1);
  await assert.rejects(() => access(path.join(failing.workspace, '.colleague-agent', 'inbound', 'feishu_om_1', '1-图片.png')));

  const unsavable = await setup(t, {
    messages: [postMessage()],
    resources: { img_1: PNG_BYTES },
    saveImage: async () => {
      throw new Error('附件服务不可用');
    },
  });
  const degraded = await unsavable.tool.execute({ message_id: 'feishu:om_1', indices: [1] });
  assert.deepEqual(degraded.images, []);
  assert.match(degraded.message, /无法直接展示给模型/);
  assert.match(degraded.message, /read_image/);
  assert.equal(unsavable.tool.output.render({}, degraded).length, 1);
});

test('colleague_read_attachments rejects other chats, deleted or purged messages and invalid selections', async (t) => {
  const sevenImages = JSON.stringify({
    zh_cn: {
      content: [Array.from({ length: 7 }, (_, index) => ({ tag: 'img', image_key: `img_${index + 1}` }))],
    },
  });
  const { tool, gateway } = await setup(t, {
    messages: [
      postMessage(),
      postMessage({ messageId: 'feishu:om_other', chatId: 'feishu:oc_b' }),
      postMessage({ messageId: 'feishu:om_deleted', deleted: true }),
      postMessage({ messageId: 'feishu:om_purged', rawContent: null }),
      postMessage({ messageId: 'feishu:om_text', msgType: 'text', rawContent: JSON.stringify({ text: '纯文本' }) }),
      postMessage({ messageId: 'feishu:om_seven', rawContent: sevenImages }),
    ],
  });
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_other' }), /当前聊天里找不到消息/);
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_deleted' }), /已撤回/);
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_purged' }), /缺少原始内容/);
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_missing' }), /当前聊天里找不到消息/);
  await assert.rejects(() => tool.execute({ message_id: '' }), /需要提供 message_id/);
  const empty = await tool.execute({ message_id: 'feishu:om_text' });
  assert.deepEqual(empty, { message: '消息 feishu:om_text 没有可读取的附件。', images: [] });
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_1', indices: [0] }), /序号超出范围/);
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_1', indices: [4] }), /序号超出范围/);
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_1', indices: ['1'] }), /只能包含整数序号/);
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_1', indices: 1 }), /必须是附件序号数组/);
  await assert.rejects(() => tool.execute({ message_id: 'feishu:om_seven', indices: [1, 2, 3, 4, 5, 6, 7] }), /一次最多获取 6 张图片/);
  assert.equal(gateway.calls.length, 0);
});

test('registerMessageMediaTools handles missing tool registration gracefully', () => {
  const warnings = [];
  const registered = registerMessageMediaTools({ ctx: {} }, { getContext: () => null, logger: { warn: (text) => warnings.push(text) } });
  assert.equal(registered, false);
  assert.equal(warnings.length, 1);
});
