import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { extractMessageAttachments } from './feishu-content.js';
import {
  MAX_INBOUND_FILE_BYTES,
  MAX_INBOUND_IMAGES,
  imageExtensionFor,
  sniffImageMediaType,
} from './attachments.js';

const INBOUND_IMAGE_EXTENSIONS = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  .map(imageExtensionFor)
  .filter((extension) => extension !== '');

function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误');
  const compact = message.replace(/\s+/g, ' ').trim();
  return compact.length > 200 ? `${compact.slice(0, 200)}…` : (compact || '未知错误');
}

function abortError() {
  const error = new Error('会话已取消');
  error.name = 'AbortError';
  return error;
}

export function sanitizeFileName(name, fallback) {
  const raw = typeof name === 'string' ? name.normalize('NFC') : '';
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const chars = Array.from(cleaned);
  const limited = chars.length > 120 ? chars.slice(0, 120).join('') : cleaned;
  return limited !== '' ? limited : fallback;
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function readFileHead(filePath, length) {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function existingFileBytes(filePath) {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0 ? info.size : 0;
  } catch {
    return 0;
  }
}

async function findExistingAttachment(targetPath, kind) {
  const candidates = kind === 'image'
    ? [targetPath, ...INBOUND_IMAGE_EXTENSIONS.map((extension) => `${targetPath}${extension}`)]
    : [targetPath];
  for (const candidate of candidates) {
    const bytes = await existingFileBytes(candidate);
    if (bytes > 0) return { path: candidate, bytes };
  }
  return null;
}

function attachmentTargetPath(workspaceRoot, messageId, index, name) {
  const safeMessageId = messageId.replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(workspaceRoot, '.colleague-agent', 'inbound', safeMessageId, `${index + 1}-${name}`);
}

async function downloadToFile({
  gateway,
  colleagueId,
  messageId,
  resourceKey,
  resourceType,
  targetPath,
  maxBytes,
  signal,
}) {
  if (signal?.aborted) throw abortError();
  const downloaded = await gateway.downloadMessageResource(colleagueId, messageId, resourceKey, { type: resourceType });
  const stream = downloaded?.stream ?? downloaded;
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new Error('飞书资源下载未返回可读流');
  }
  const handle = await open(targetPath, 'w');
  let bytes = 0;
  let failed = false;
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw abortError();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        throw new Error(`附件超过 ${Math.floor(maxBytes / (1024 * 1024))}MB 下载上限`);
      }
      await handle.write(buffer);
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await handle.close();
    if (failed) await unlink(targetPath).catch(() => {});
  }
  return bytes;
}

async function storeImage({ gateway, colleagueId, messageId, resourceKey, resourceType, targetPath, signal }) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const bytes = await downloadToFile({
    gateway,
    colleagueId,
    messageId,
    resourceKey,
    resourceType,
    targetPath,
    maxBytes: MAX_INBOUND_FILE_BYTES,
    signal,
  });
  let finalPath = targetPath;
  let mediaType = null;
  const head = await readFileHead(targetPath, 16);
  mediaType = sniffImageMediaType(head);
  const extension = imageExtensionFor(mediaType);
  if (extension !== '' && path.extname(finalPath) === '') {
    finalPath = `${finalPath}${extension}`;
    await rename(targetPath, finalPath);
  }
  return { path: finalPath, bytes, mediaType };
}

export async function downloadMessageAttachments({
  gateway,
  colleague,
  workspaceRoot,
  message,
  indices = null,
  kinds = null,
  signal,
  logger = console,
  reuseExisting = false,
}) {
  const messageId = typeof message?.messageId === 'string' ? message.messageId : '';
  if (messageId === '') return [];
  const attachments = extractMessageAttachments(message).filter((item) => item && item.resourceKey !== '');
  if (attachments.length === 0) return [];
  const selected = Array.isArray(indices) ? new Set(indices) : null;
  const allowedKinds = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;
  const results = [];
  let imageCount = 0;
  for (let index = 0; index < attachments.length; index += 1) {
    const position = index + 1;
    if (selected && !selected.has(position)) continue;
    if (signal?.aborted) throw abortError();
    const attachment = attachments[index];
    if (allowedKinds && !allowedKinds.has(attachment.kind)) continue;
    const fallback = attachment.kind === 'image'
      ? `image-${position}`
      : attachment.kind === 'video'
        ? `video-${position}.mp4`
        : attachment.kind === 'audio'
          ? `audio-${position}.opus`
          : `file-${position}`;
    let name = sanitizeFileName(attachment.name, fallback);
    if (attachment.kind === 'video' && path.extname(name) === '') name = `${name}.mp4`;
    if (attachment.kind === 'audio' && path.extname(name) === '') name = `${name}.opus`;
    const base = { messageId, index: position, kind: attachment.kind, name, role: 'attachment' };
    const targetPath = attachmentTargetPath(workspaceRoot, messageId, index, name);
    const directory = path.dirname(targetPath);
    if (attachment.kind === 'image' && imageCount >= MAX_INBOUND_IMAGES) {
      results.push({ ...base, error: `单条消息最多下载 ${MAX_INBOUND_IMAGES} 张图片` });
      continue;
    }
    try {
      if (attachment.kind === 'image') {
        imageCount += 1;
        if (reuseExisting) {
          const existing = await findExistingAttachment(targetPath, 'image');
          if (existing) {
            const mediaType = sniffImageMediaType(await readFileHead(existing.path, 16));
            results.push({ ...base, path: existing.path, bytes: existing.bytes, mediaType });
            continue;
          }
        }
        const stored = await storeImage({
          gateway,
          colleagueId: colleague.id,
          messageId,
          resourceKey: attachment.resourceKey,
          resourceType: 'image',
          targetPath,
          signal,
        });
        results.push({ ...base, ...stored });
        continue;
      }
      await mkdir(directory, { recursive: true });
      let bytes = reuseExisting ? await existingFileBytes(targetPath) : 0;
      if (bytes === 0) {
        bytes = await downloadToFile({
          gateway,
          colleagueId: colleague.id,
          messageId,
          resourceKey: attachment.resourceKey,
          resourceType: attachment.resourceType,
          targetPath,
          maxBytes: MAX_INBOUND_FILE_BYTES,
          signal,
        });
      }
      results.push({ ...base, path: targetPath, bytes });
      if (attachment.kind === 'video' && attachment.coverKey) {
        const coverName = `${attachment.name} 封面`;
        try {
          if (imageCount >= MAX_INBOUND_IMAGES) {
            results.push({ messageId, index: position, kind: 'image', name: coverName, role: 'video-cover', error: `单条消息最多下载 ${MAX_INBOUND_IMAGES} 张图片` });
            continue;
          }
          imageCount += 1;
          const coverTarget = attachmentTargetPath(workspaceRoot, messageId, index, 'cover');
          let stored = null;
          if (reuseExisting) {
            const existing = await findExistingAttachment(coverTarget, 'image');
            if (existing) {
              stored = {
                path: existing.path,
                bytes: existing.bytes,
                mediaType: sniffImageMediaType(await readFileHead(existing.path, 16)),
              };
            }
          }
          if (!stored) {
            stored = await storeImage({
              gateway,
              colleagueId: colleague.id,
              messageId,
              resourceKey: attachment.coverKey,
              resourceType: 'image',
              targetPath: coverTarget,
              signal,
            });
          }
          results.push({ messageId, index: position, kind: 'image', name: coverName, role: 'video-cover', ...stored });
        } catch (error) {
          if (error?.name === 'AbortError' || signal?.aborted) throw error;
          results.push({ messageId, index: position, kind: 'image', name: coverName, role: 'video-cover', error: safeErrorMessage(error) });
        }
      }
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      logger.warn?.(`[colleague-agent] 下载入站附件失败（${colleague.id} / ${messageId} / ${attachment.kind}）：${safeErrorMessage(error)}`);
      results.push({ ...base, error: safeErrorMessage(error) });
    }
  }
  return results;
}

export async function prepareInboundAttachments({
  gateway,
  colleague,
  workspaceRoot,
  messages,
  kinds = null,
  signal,
  logger = console,
  reuseExisting = false,
}) {
  if (!gateway || typeof gateway.downloadMessageResource !== 'function') return [];
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') return [];
  if (typeof colleague?.id !== 'string' || colleague.id === '') return [];
  const results = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const items = await downloadMessageAttachments({
      gateway,
      colleague,
      workspaceRoot,
      message,
      kinds,
      signal,
      logger,
      reuseExisting,
    });
    results.push(...items);
  }
  return results;
}

export function buildInboundContextEntries({ messages, attachments }) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const byMessage = new Map();
  for (const item of attachments) {
    if (!item || typeof item.messageId !== 'string') continue;
    const list = byMessage.get(item.messageId) ?? [];
    list.push(item);
    byMessage.set(item.messageId, list);
  }
  const entries = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const items = byMessage.get(message?.messageId);
    if (!items || items.length === 0) continue;
    const sender = message.senderName || message.senderId || '未知发送者';
    const lines = ['【用户发送的图片/文件附件】', `- 消息 ${message.messageId}（${sender}）：`];
    const images = [];
    for (const item of items) {
      const label = item.kind === 'image'
        ? (item.role === 'video-cover' ? '视频封面' : '图片')
        : item.kind === 'video'
          ? '视频'
          : item.kind === 'audio'
            ? '语音'
            : '文件';
      if (item.error) {
        lines.push(`  - ${label}「${item.name}」下载失败：${item.error}`);
        continue;
      }
      let hint;
      if (item.kind === 'image') {
        if (item.mediaType) {
          hint = '已作为图片附件提供，可直接查看；也可以用 read_image 读取该路径';
          images.push({ path: item.path, name: item.name });
        } else {
          hint = '已保存到该路径；图片格式可能不支持直接查看，可尝试转换后查看';
        }
      } else if (item.kind === 'video') {
        hint = '已保存到该路径；无法直接观看视频，可用工具查看或处理该文件';
      } else if (item.kind === 'audio') {
        hint = '已保存到该路径；无法直接听音频，可用工具处理或转写';
      } else {
        hint = '已保存到该路径，可用 read 等工具读取内容';
      }
      lines.push(`  - ${label}「${item.name}」（${formatBytes(item.bytes)}）：${item.path}；${hint}`);
    }
    entries.push({
      summary: `用户发送的附件（${items.length} 个）`,
      text: lines.join('\n'),
      ...(images.length > 0 ? { images } : {}),
    });
  }
  return entries;
}
