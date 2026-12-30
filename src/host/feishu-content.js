import { MESSAGE_MEDIA_TOOL_NAME } from './tool-names.js';

const SUPPORTED_CONTENT_TYPES = new Set(['text', 'post', 'image', 'file', 'media', 'audio', 'sticker']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : '';
}

function parseJsonObject(rawContent) {
  if (rawContent !== null && typeof rawContent === 'object' && !Array.isArray(rawContent)) return rawContent;
  if (typeof rawContent !== 'string' || rawContent.trim() === '') return null;
  try {
    const parsed = JSON.parse(rawContent);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function postBody(parsed) {
  if (Array.isArray(parsed.content)) return parsed;
  for (const key of ['zh_cn', 'en_us']) {
    if (parsed[key] && typeof parsed[key] === 'object') return parsed[key];
  }
  return Object.values(parsed).find((value) => value && typeof value === 'object' && Array.isArray(value.content)) ?? null;
}

function renderPostTag(tag, attachments) {
  if (!tag || typeof tag !== 'object') return '';
  switch (tag.tag) {
    case 'text':
      return typeof tag.text === 'string' ? tag.text : '';
    case 'a': {
      const text = typeof tag.text === 'string' && tag.text !== '' ? tag.text : (typeof tag.href === 'string' ? tag.href : '');
      const href = typeof tag.href === 'string' && tag.href !== '' ? tag.href : '';
      return href !== '' && text !== href ? `${text} (${href})` : text;
    }
    case 'at': {
      const name = nonEmptyString(tag.user_name) || nonEmptyString(tag.user_id);
      return name === '' ? '@成员' : `@${name}`;
    }
    case 'img': {
      const key = nonEmptyString(tag.image_key);
      if (key !== '') attachments.push({ kind: 'image', resourceKey: key, resourceType: 'image', name: '图片' });
      return '[图片]';
    }
    case 'media': {
      const key = nonEmptyString(tag.file_key);
      if (key !== '') {
        attachments.push({
          kind: 'video',
          resourceKey: key,
          resourceType: 'file',
          name: '视频',
          coverKey: nonEmptyString(tag.image_key) || null,
        });
      }
      return '[视频]';
    }
    case 'emotion':
      return '[表情]';
    default:
      return typeof tag.text === 'string' ? tag.text : '';
  }
}

function parsePost(parsed) {
  const body = postBody(parsed);
  if (!body) return { text: '', attachments: [] };
  const attachments = [];
  const lines = [];
  const title = nonEmptyString(body.title);
  if (title !== '') lines.push(title);
  for (const row of Array.isArray(body.content) ? body.content : []) {
    if (!Array.isArray(row)) continue;
    const line = row.map((tag) => renderPostTag(tag, attachments)).join('');
    if (line.trim() !== '') lines.push(line);
  }
  return { text: lines.join('\n'), attachments };
}

export function parseFeishuContent(msgType, rawContent) {
  const parsed = parseJsonObject(rawContent);
  if (!parsed) return { text: '', attachments: [] };
  switch (msgType) {
    case 'text':
      return { text: typeof parsed.text === 'string' ? parsed.text : '', attachments: [] };
    case 'post':
      return parsePost(parsed);
    case 'image': {
      const key = nonEmptyString(parsed.image_key);
      return {
        text: '[图片]',
        attachments: key === '' ? [] : [{ kind: 'image', resourceKey: key, resourceType: 'image', name: '图片' }],
      };
    }
    case 'file': {
      const key = nonEmptyString(parsed.file_key);
      const name = nonEmptyString(parsed.file_name) || '未命名文件';
      return {
        text: key === '' ? '[文件]' : `[文件：${name}]`,
        attachments: key === '' ? [] : [{ kind: 'file', resourceKey: key, resourceType: 'file', name }],
      };
    }
    case 'media': {
      const key = nonEmptyString(parsed.file_key);
      const name = nonEmptyString(parsed.file_name) || '视频';
      const duration = Number(parsed.duration);
      return {
        text: key === '' ? '[视频]' : `[视频：${name}]`,
        attachments: key === '' ? [] : [{
          kind: 'video',
          resourceKey: key,
          resourceType: 'file',
          name,
          coverKey: nonEmptyString(parsed.image_key) || null,
          ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
        }],
      };
    }
    case 'audio': {
      const key = nonEmptyString(parsed.file_key);
      const duration = Number(parsed.duration);
      return {
        text: '[语音]',
        attachments: key === '' ? [] : [{
          kind: 'audio',
          resourceKey: key,
          resourceType: 'file',
          name: '语音',
          ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
        }],
      };
    }
    case 'sticker': {
      const key = nonEmptyString(parsed.file_key) || nonEmptyString(parsed.image_key);
      return {
        text: '[表情]',
        attachments: key === '' ? [] : [{ kind: 'file', resourceKey: key, resourceType: 'file', name: '表情' }],
      };
    }
    default:
      return { text: '', attachments: [] };
  }
}

export function isSupportedMessageType(msgType) {
  return SUPPORTED_CONTENT_TYPES.has(msgType);
}

export function describeFeishuMessage(message) {
  const existing = typeof message?.contentText === 'string' ? message.contentText.trim() : '';
  if (existing !== '') return existing;
  const parsed = parseFeishuContent(message?.msgType, message?.rawContent);
  if (parsed.text.trim() !== '') return parsed.text.trim();
  const typeLabel = {
    image: '[图片]',
    file: '[文件]',
    media: '[视频]',
    audio: '[语音]',
    sticker: '[表情]',
    post: '[富文本消息]',
  }[message?.msgType];
  if (typeLabel) return typeLabel;
  return `[${message?.msgType ?? '未知类型'} 消息，内容未展开]`;
}

export function extractMessageAttachments(message) {
  return parseFeishuContent(message?.msgType, message?.rawContent).attachments;
}

const ATTACHMENT_KIND_LABELS = Object.freeze({
  image: '图片',
  video: '视频',
  audio: '语音',
  file: '文件',
});

export function describeMessageAttachments(message) {
  const attachments = extractMessageAttachments(message);
  const messageId = typeof message?.messageId === 'string' ? message.messageId.trim() : '';
  if (attachments.length === 0 || messageId === '') return '';
  const items = attachments.map((attachment, index) => {
    const label = ATTACHMENT_KIND_LABELS[attachment.kind] ?? '附件';
    const rawName = typeof attachment.name === 'string' ? attachment.name.trim() : '';
    const chars = Array.from(rawName);
    const name = rawName !== '' && rawName !== label
      ? `「${chars.length > 20 ? `${chars.slice(0, 19).join('')}…` : rawName}」`
      : '';
    return `${index + 1} ${label}${name}`;
  });
  return `〔附件${attachments.length}个：${items.join('、')}；按需读取：${MESSAGE_MEDIA_TOOL_NAME}(message_id="${messageId}")〕`;
}
