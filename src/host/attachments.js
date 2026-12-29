import path from 'node:path';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 30 * 1024 * 1024;
export const MAX_INBOUND_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_OUTBOUND_ATTACHMENTS = 5;
export const MAX_INBOUND_IMAGES = 6;

const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.tif', '.tiff', '.heic',
]);

const EXTENSION_BY_MEDIA_TYPE = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

export function sniffImageMediaType(data) {
  const bytes = data instanceof Uint8Array ? data : null;
  if (!bytes || bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const signature = Buffer.from(bytes.subarray(0, 6)).toString('ascii');
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12) {
    const riff = Buffer.from(bytes.subarray(0, 4)).toString('ascii');
    const format = Buffer.from(bytes.subarray(8, 12)).toString('ascii');
    if (riff === 'RIFF' && format === 'WEBP') return 'image/webp';
  }
  return null;
}

export function imageExtensionFor(mediaType) {
  return EXTENSION_BY_MEDIA_TYPE.get(mediaType) ?? '';
}

export function classifyOutboundAttachment(filePath, size) {
  const bytes = Number(size);
  if (!Number.isFinite(bytes) || bytes <= 0) throw new Error('不能发送空文件');
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.mp4') {
    if (bytes > MAX_FILE_BYTES) throw new Error('MP4 视频超过飞书 30MB 上传限制，请压缩或截取后再发送');
    return { kind: 'video', fileType: 'mp4', extension };
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    if (bytes <= MAX_IMAGE_BYTES) return { kind: 'image', fileType: 'image', extension };
    if (bytes <= MAX_FILE_BYTES) return { kind: 'file', fileType: 'stream', extension };
    throw new Error('图片超过飞书 30MB 上传限制，请压缩后再发送');
  }
  if (bytes > MAX_FILE_BYTES) throw new Error('文件超过飞书 30MB 上传限制，请压缩或拆分后再发送');
  return { kind: 'file', fileType: 'stream', extension };
}
