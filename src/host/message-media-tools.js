import { MAX_INBOUND_IMAGES } from './attachments.js';
import { extractMessageAttachments } from './feishu-content.js';
import { downloadMessageAttachments } from './inbound-media.js';
import { canonicalMessageId } from './channels/conversation.js';
import { MESSAGE_MEDIA_TOOL_NAME } from './tool-names.js';

export { MESSAGE_MEDIA_TOOL_NAME };

const KIND_LABELS = Object.freeze({
  image: '图片',
  video: '视频',
  audio: '语音',
  file: '文件',
});

const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string' },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer' },
        height: { type: 'integer' },
      },
      required: ['width', 'height'],
    },
  },
  required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
};

function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误');
  const compact = message.replace(/\s+/g, ' ').trim();
  return compact.length > 200 ? `${compact.slice(0, 200)}…` : (compact || '未知错误');
}

function truncateChars(text, maxChars) {
  const chars = Array.from(typeof text === 'string' ? text : '');
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : chars.join('');
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function attachmentLabel(kind) {
  return KIND_LABELS[kind] ?? '附件';
}

function attachmentName(name, label) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed !== '' && trimmed !== label ? `「${truncateChars(trimmed, 40)}」` : '';
}

function describeAttachmentList(messageId, attachments) {
  const lines = [`消息 ${messageId} 共 ${attachments.length} 个附件（仅清单，尚未下载）：`];
  for (let index = 0; index < attachments.length; index += 1) {
    const attachment = attachments[index];
    const label = attachmentLabel(attachment.kind);
    lines.push(`  ${index + 1}. ${label}${attachmentName(attachment.name, label)}`);
  }
  lines.push('需要查看或读取时，再次调用本工具并传入 indices（例如 indices: [1]）：图片会直接展示，文件/视频/语音会保存到工作区并返回路径。');
  return lines.join('\n');
}

function readSelectedIndices(input, count) {
  if (input.indices === undefined || input.indices === null) return null;
  if (!Array.isArray(input.indices)) throw new Error('indices 必须是附件序号数组（从 1 开始）');
  if (input.indices.length === 0) return null;
  const selected = new Set();
  for (const value of input.indices) {
    if (!Number.isInteger(value)) throw new Error('indices 只能包含整数序号');
    if (value < 1 || value > count) {
      throw new Error(`附件序号超出范围：消息共有 ${count} 个附件，合法序号为 1-${count}`);
    }
    selected.add(value);
  }
  return [...selected].sort((left, right) => left - right);
}

async function readAttachments(context, args) {
  if (!context || typeof context.chatId !== 'string' || context.chatId === '' || !context.store) {
    throw new Error('当前没有可用的飞书聊天上下文，无法读取消息附件');
  }
  const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const messageId = typeof input.message_id === 'string'
    ? canonicalMessageId(input.message_id.trim(), context.platform ?? 'feishu')
    : '';
  if (messageId === '') throw new Error('需要提供 message_id');
  const store = context.store;
  const found = typeof store.getMessagesByIds === 'function' ? store.getMessagesByIds([messageId], context.chatId) : [];
  const message = Array.isArray(found) ? found.find((item) => item && item.messageId === messageId) : undefined;
  if (!message) throw new Error(`当前聊天里找不到消息 ${messageId}，无法读取附件`);
  if (message.deleted === true) throw new Error(`消息 ${messageId} 已撤回，无法读取附件`);
  if (typeof message.rawContent !== 'string' || message.rawContent === '') {
    throw new Error(`消息 ${messageId} 缺少原始内容或原文已清理，无法读取附件`);
  }
  const attachments = extractMessageAttachments(message).filter((item) => item && item.resourceKey !== '');
  if (attachments.length === 0) return { message: `消息 ${messageId} 没有可读取的附件。`, images: [] };
  const selected = readSelectedIndices(input, attachments.length);
  if (selected === null) {
    return { message: describeAttachmentList(messageId, attachments), images: [] };
  }
  const imageUnits = selected.filter((position) => {
    const attachment = attachments[position - 1];
    return attachment.kind === 'image' || (attachment.kind === 'video' && attachment.coverKey);
  }).length;
  if (imageUnits > MAX_INBOUND_IMAGES) {
    throw new Error(`一次最多获取 ${MAX_INBOUND_IMAGES} 张图片或视频封面，请减少 indices`);
  }
  const gateway = context.gateway;
  if (!gateway || typeof gateway.downloadMessageResource !== 'function') {
    throw new Error('当前飞书网关不支持下载消息附件');
  }
  const colleagueId = typeof context.colleague?.id === 'string' ? context.colleague.id : '';
  if (colleagueId === '') throw new Error('当前没有可用的飞书同事上下文，无法下载消息附件');
  const workspaceRoot = context.workspace?.mainDirectory || context.colleague?.workspace || '';
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
    throw new Error('当前聊天没有可用工作区，无法保存消息附件');
  }
  const results = await downloadMessageAttachments({
    gateway,
    colleague: { id: colleagueId },
    workspaceRoot,
    message,
    indices: selected,
    signal: context.signal,
    logger: context.logger ?? console,
    reuseExisting: true,
  });
  const lines = [`消息 ${messageId} 的附件读取结果：`];
  const images = [];
  for (const result of results) {
    const label = result.role === 'video-cover' ? '视频封面' : attachmentLabel(result.kind);
    const shownName = `「${truncateChars(result.name, 40)}」`;
    if (result.error) {
      lines.push(`- ${label}${shownName}读取失败：${result.error}`);
      continue;
    }
    if (result.kind === 'image') {
      let shown = false;
      if (result.mediaType && typeof context.saveImage === 'function') {
        try {
          const ref = await context.saveImage(result.path, result.name);
          if (ref) {
            images.push(ref);
            shown = true;
          }
        } catch (error) {
          context.logger?.warn?.(`[colleague-agent] 按需读取消息附件时附加图片失败（${result.path}）：${safeErrorMessage(error)}`);
        }
      }
      if (shown) lines.push(`- ${label}${shownName}：已直接展示给你查看，原文件保存在 ${result.path}`);
      else if (result.mediaType) lines.push(`- ${label}${shownName}：保存在 ${result.path}，但当前无法直接展示给模型，可用 read_image 读取该文件（需当前模型支持图片输入）`);
      else lines.push(`- ${label}${shownName}：格式不受支持，无法直接展示；原文件保存在 ${result.path}，可尝试转换后查看`);
      continue;
    }
    const hint = result.kind === 'video'
      ? '已保存到该路径；无法直接观看视频，可用工具查看或处理该文件'
      : result.kind === 'audio'
        ? '已保存到该路径；无法直接听音频，可用工具处理或转写'
        : '已保存到该路径，可用 read 等工具读取内容';
    lines.push(`- ${label}${shownName}（${formatBytes(result.bytes)}）：${result.path}；${hint}`);
  }
  return { message: lines.join('\n'), images };
}

export function registerMessageMediaTools(agent, { getContext, saveImage, logger = console } = {}) {
  const tools = agent?.ctx?.tools;
  if (!tools || typeof tools.register !== 'function') {
    logger.warn?.('[colleague-agent] Agent 缺少工具注册能力，无法提供消息附件读取工具');
    return false;
  }
  const tool = {
    name: MESSAGE_MEDIA_TOOL_NAME,
    description: '查看或获取当前聊天某条飞书消息里的附件（富文本内嵌图片/视频、图片、文件、视频、语音等）。不传 indices 只返回附件清单，不下载；传入 indices（从 1 开始的序号数组）才按需下载所选附件：图片和视频封面会直接展示给你查看，文件、视频、语音会保存到工作区并返回路径与查看提示。只读取当前聊天里的消息；已撤回或原文已清理的消息无法读取。',
    parameters: {
      type: 'object',
      properties: {
      message_id: { type: 'string', description: '要读取附件的消息 ID（例如 feishu:om_xxx），必须是当前聊天里的消息。' },
        indices: {
          type: 'array',
          items: { type: 'integer' },
          description: '要获取的附件序号（清单里从 1 开始的序号）；省略时只列出附件清单，不下载。',
        },
      },
      required: ['message_id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          images: { type: 'array', items: IMAGE_VALUE_SCHEMA },
        },
        required: ['message', 'images'],
        additionalProperties: false,
      },
      render(_args, value) {
        const content = [{ type: 'text', text: typeof value?.message === 'string' ? value.message : '已读取消息附件' }];
        for (const image of Array.isArray(value?.images) ? value.images : []) {
          content.push({ type: 'image', attachment: image });
        }
        return content;
      },
    },
    execute: async (args) => {
      const context = typeof getContext === 'function' ? getContext(agent) : null;
      return readAttachments(context ? { ...context, saveImage, logger } : null, args);
    },
  };
  try {
    tools.register(tool);
    return true;
  } catch (error) {
    logger.warn?.(`[colleague-agent] 注册 ${MESSAGE_MEDIA_TOOL_NAME} 工具失败：${safeErrorMessage(error)}`);
    return false;
  }
}
