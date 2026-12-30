import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const SENSITIVE_SHARE_TOOL_NAME = 'colleague_request_sensitive_share';
export const REVIEW_EXCERPT_CHARS = 24000;
export const MAX_ATTACHMENT_TEXT_BYTES = 5 * 1024 * 1024;

const SECRET_ENV_NAME = /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL)/i;

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.tif', '.tiff', '.heic',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.mp3', '.wav', '.flac', '.m4a', '.ogg',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.gz', '.tar', '.7z', '.rar', '.bz2', '.xz',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.iso', '.img',
  '.ttf', '.otf', '.woff', '.woff2',
  '.sqlite', '.sqlite3', '.db',
]);

const PLACEHOLDER_SECRET = /^(?:\[已脱敏\]|your[_-][A-Za-z0-9_-]*|change[_-]?me[A-Za-z0-9_-]*|example[A-Za-z0-9_-]*|placeholder[A-Za-z0-9_-]*|x{4,}|\*{4,}|<[^>]*>|\$\{[^}]*\}|\$[A-Z_][A-Z0-9_]*)$/i;

const SECRET_PATTERNS = [
  {
    kind: 'private-key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[已脱敏的私钥]',
  },
  {
    kind: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => '[已脱敏令牌]',
  },
  {
    kind: 'bearer-token',
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: () => 'Bearer [已脱敏]',
  },
  {
    kind: 'provider-key',
    regex: /\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replace: () => '[已脱敏密钥]',
  },
  {
    kind: 'provider-key',
    regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    replace: () => '[已脱敏密钥]',
  },
  {
    kind: 'provider-key',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => '[已脱敏令牌]',
  },
  {
    kind: 'provider-key',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => '[已脱敏密钥]',
  },
  {
    kind: 'provider-key',
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => '[已脱敏密钥]',
  },
  {
    kind: 'feishu-token',
    regex: /\b[tTuU]-[A-Za-z0-9_-]{16,}\b/g,
    replace: () => '[已脱敏令牌]',
  },
  {
    kind: 'credential-assignment',
    regex: /(\b(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|app[_-]?secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|private[_-]?key)\b["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
    replace: (match, prefix, value) => (PLACEHOLDER_SECRET.test(value) ? match : `${prefix}[已脱敏]`),
  },
  {
    kind: 'url-credential',
    regex: /(\bhttps?:\/\/[^\s:@/]+:)([^\s@/]+)(@)/gi,
    replace: (_match, prefix, _password, suffix) => `${prefix}[已脱敏]${suffix}`,
  },
];

export function loadKnownSecretValues(env = process.env) {
  const values = new Set();
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!SECRET_ENV_NAME.test(name)) continue;
    const normalized = typeof value === 'string' ? value.trim() : '';
    if (normalized.length >= 8) values.add(normalized);
  }
  return [...values].sort((left, right) => right.length - left.length);
}

export function redactSensitiveText(text, knownSecrets = []) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (source === '') return { text: source, redacted: false, kinds: [] };
  let result = source;
  const kinds = new Set();
  const secrets = Array.isArray(knownSecrets)
    ? [...new Set(knownSecrets.filter((value) => typeof value === 'string' && value.length >= 6))]
      .sort((left, right) => right.length - left.length)
    : [];
  for (const secret of secrets) {
    if (!result.includes(secret)) continue;
    result = result.split(secret).join('[已脱敏]');
    kinds.add('known-secret');
  }
  for (const pattern of SECRET_PATTERNS) {
    const before = result;
    result = result.replace(pattern.regex, pattern.replace);
    if (result !== before) kinds.add(pattern.kind);
  }
  return { text: result, redacted: result !== source, kinds: [...kinds] };
}

export function isCredentialLikeFileName(filePath) {
  const base = path.basename(String(filePath ?? '')).toLowerCase();
  if (base === '') return false;
  if (base === '.env' || base.startsWith('.env.')) {
    return !/\.(?:example|sample|template)$/.test(base);
  }
  if ([
    '.netrc', '.npmrc', '.pypirc', '.git-credentials',
    'credentials', 'credentials.json', 'secrets.json', 'secrets.yml', 'secrets.yaml',
  ].includes(base)) return true;
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(base)) return true;
  const extension = path.extname(base);
  return ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk'].includes(extension);
}

function buildReviewExcerpt(text, maxChars = REVIEW_EXCERPT_CHARS) {
  if (text.length <= maxChars) return { excerpt: text, truncated: false };
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = Math.floor(maxChars * 0.35);
  const omitted = text.length - headChars - tailChars;
  return {
    excerpt: `${text.slice(0, headChars)}\n…（中间省略 ${omitted} 字）…\n${text.slice(-tailChars)}`,
    truncated: true,
  };
}

export async function readAttachmentContent(filePath, { size = null, maxBytes = MAX_ATTACHMENT_TEXT_BYTES } = {}) {
  const extension = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) {
    return { extractable: false, reason: '该文件格式无法自动抽取正文' };
  }
  let byteLength = size;
  if (!Number.isFinite(byteLength)) {
    try {
      byteLength = (await stat(filePath)).size;
    } catch {
      return { extractable: false, reason: '文件无法读取' };
    }
  }
  if (byteLength > maxBytes) {
    return { extractable: false, reason: '文件过大，无法自动审核正文' };
  }
  let buffer;
  try {
    buffer = await readFile(filePath);
  } catch {
    return { extractable: false, reason: '文件无法读取' };
  }
  if (buffer.includes(0)) {
    return { extractable: false, reason: '文件看起来是二进制内容' };
  }
  const text = buffer.toString('utf8');
  if (text !== '' && (text.match(/\uFFFD/g) ?? []).length / text.length > 0.01) {
    return { extractable: false, reason: '文件不是可识别的文本' };
  }
  const { excerpt, truncated } = buildReviewExcerpt(text);
  return { extractable: true, text, excerpt, truncated };
}
