import { createHash } from 'node:crypto';
import { MESSAGE_MEDIA_TOOL_NAME } from './tool-names.js';

const SUPPORTED_CONTENT_TYPES = new Set(['text', 'post', 'image', 'file', 'media', 'audio', 'sticker', 'interactive']);

const CARD_MAX_CHARS = 6000;
const EXPLICIT_MENTION_SCAN_CHARS = 6000;
const MENTION_CANDIDATE_LIMIT = 20;
const ID_PREFIX = /^(?:ou_|cli_|on_)/;
const PLACEHOLDER_PATTERN = /\[(?:图片|表情|视频[^\]]*|语音|文件[^\]]*|卡片消息|富文本消息|[^\]]*消息，内容未展开)\]/g;

const CARD_CONTAINER_KEYS = new Set([
  'header', 'body', 'title', 'subtitle', 'elements', 'columns', 'rows', 'cells',
  'actions', 'fields', 'options', 'items', 'note', 'form', 'table', 'text',
]);
const CARD_KEY_ORDER = [
  'header', 'title', 'subtitle', 'body', 'elements', 'columns', 'rows', 'cells',
  'fields', 'actions', 'options', 'items', 'note', 'form', 'table', 'text', 'content', 'placeholder',
];

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : '';
}

function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAllMentionValue(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase().replace(/^@/, '');
  return normalized === 'all' || normalized === '_all' || normalized === '所有人' || normalized === 'everyone';
}

function pickIdFromValue(value, idType = '') {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const order = [];
  const preferred = typeof idType === 'string' ? idType.trim().toLowerCase() : '';
  if (preferred !== '') order.push(preferred);
  for (const key of ['open_id', 'union_id', 'user_id', 'app_id']) {
    if (!order.includes(key)) order.push(key);
  }
  for (const key of order) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return '';
}

export function normalizeMention(item) {
  if (!item || typeof item !== 'object') return null;
  const idType = typeof item.id_type === 'string' ? item.id_type.trim().toLowerCase() : '';
  const id = pickIdFromValue(item.id, idType) || pickIdFromValue(item, idType);
  if (id === '' || isAllMentionValue(id)) return null;
  const key = trimmedString(item.key);
  if (isAllMentionValue(key)) return null;
  const mention = { id };
  if (key !== '') mention.key = key;
  const name = trimmedString(item.name);
  if (name !== '') mention.name = name;
  return mention;
}

export function normalizeMentions(mentions) {
  if (!Array.isArray(mentions)) return [];
  const result = [];
  for (const item of mentions) {
    const mention = normalizeMention(item);
    if (mention) result.push(mention);
  }
  return result;
}

function normalizeSelfIds(selfIds) {
  const ids = new Set();
  const names = new Set();
  const addId = (value) => {
    const id = trimmedString(value);
    if (id !== '') ids.add(id);
  };
  const addName = (value) => {
    const name = trimmedString(value).replace(/^@/, '');
    if (name !== '') names.add(name);
  };
  const addString = (value) => {
    const text = trimmedString(value);
    if (text === '') return;
    if (ID_PREFIX.test(text)) addId(text);
    else addName(text);
  };
  if (typeof selfIds === 'string') addString(selfIds);
  else if (Array.isArray(selfIds)) {
    for (const value of selfIds) if (typeof value === 'string') addString(value);
  } else if (selfIds instanceof Set) {
    for (const value of selfIds) if (typeof value === 'string') addString(value);
  } else if (selfIds && typeof selfIds === 'object') {
    const idList = selfIds.ids ?? selfIds.idList;
    if (typeof idList === 'string') addId(idList);
    else if (Array.isArray(idList) || idList instanceof Set) {
      for (const value of idList) addId(value);
    }
    const nameList = selfIds.names ?? selfIds.nameList;
    if (typeof nameList === 'string') addName(nameList);
    else if (Array.isArray(nameList) || nameList instanceof Set) {
      for (const value of nameList) addName(value);
    }
  }
  return { ids, names };
}

function splitCodeRegions(text) {
  if (typeof text !== 'string' || text === '') return [];
  const segments = [];
  let plain = '';
  const push = (value, code) => {
    if (value === '') return;
    const last = segments[segments.length - 1];
    if (last && last.code === code) last.text += value;
    else segments.push({ text: value, code });
  };
  const flushPlain = () => {
    if (plain !== '') {
      push(plain, false);
      plain = '';
    }
  };
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let fence = null;
  for (const line of lines) {
    if (fence) {
      push(line, true);
      const closePattern = new RegExp(`^[ \\t]*${fence.char}{${fence.length},}[ \\t]*\\r?\\n?$`);
      if (closePattern.test(line)) fence = null;
      continue;
    }
    const openMatch = /^[ \t]*(`{3,}|~{3,})[^\n]*\n?$/.exec(line);
    if (openMatch) {
      flushPlain();
      fence = { char: openMatch[1][0], length: openMatch[1].length };
      push(line, true);
      continue;
    }
    let index = 0;
    while (index < line.length) {
      const start = line.indexOf('`', index);
      if (start === -1) {
        plain += line.slice(index);
        break;
      }
      let runEnd = start;
      while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
      const runLength = runEnd - start;
      let search = runEnd;
      let closeStart = -1;
      let closeEnd = -1;
      while (search < line.length) {
        const next = line.indexOf('`', search);
        if (next === -1) break;
        let nextEnd = next;
        while (nextEnd < line.length && line[nextEnd] === '`') nextEnd += 1;
        if (nextEnd - next === runLength) {
          closeStart = next;
          closeEnd = nextEnd;
          break;
        }
        search = nextEnd;
      }
      if (closeStart === -1) {
        plain += line.slice(index, runEnd);
        index = runEnd;
        continue;
      }
      plain += line.slice(index, start);
      flushPlain();
      push(line.slice(start, closeEnd), true);
      index = closeEnd;
    }
  }
  flushPlain();
  return segments;
}

function transformNonCode(text, transform) {
  if (typeof text !== 'string' || text === '') return '';
  return splitCodeRegions(text).map((segment) => (segment.code ? segment.text : transform(segment.text))).join('');
}

function extractAtIdFromAttrs(attrs) {
  const match = /\b(?:user_id|id|open_id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/i.exec(attrs);
  if (!match) return '';
  return trimmedString(match[1] ?? match[2] ?? match[3] ?? '');
}

function extractAtNameFromAttrs(attrs) {
  const match = /\b(?:user_name|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/i.exec(attrs);
  if (!match) return '';
  return trimmedString(match[1] ?? match[2] ?? match[3] ?? '');
}

function formatAtId(id) {
  if (id === '') return '';
  return id.startsWith('@') ? id : `@${id}`;
}

function formatAtToken(attrs, inner = '') {
  const id = extractAtIdFromAttrs(attrs);
  if (id !== '') return formatAtId(id);
  const userName = extractAtNameFromAttrs(attrs);
  if (userName !== '') return `@${userName}`;
  const text = inner.replace(/<[^>]*>/g, '').trim();
  if (text !== '') return `@${text}`;
  return '@成员';
}

function normalizeMarkdownSegment(segment) {
  let result = segment.replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]');
  result = result.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  result = result.replace(/<at\b([^>]*?)(?<!\/)>([\s\S]*?)<\/at>/gi, (_, attrs, inner) => formatAtToken(attrs, inner));
  result = result.replace(/<at\b([^>]*?)\/?>/gi, (_, attrs) => formatAtToken(attrs, ''));
  return result;
}

function normalizeMarkdownText(text) {
  return transformNonCode(text, normalizeMarkdownSegment);
}

function createCardTextBuffer() {
  const lines = [];
  let current = '';
  const flush = () => {
    const line = current.replace(/^[ \t]+|[ \t]+$/g, '');
    if (line !== '') lines.push(line);
    current = '';
  };
  return {
    append(text) {
      if (typeof text === 'string' && text !== '') current += text;
    },
    appendLines(text) {
      if (typeof text !== 'string' || text === '') return;
      const parts = text.split(/\r?\n/);
      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) flush();
        current += parts[i];
      }
    },
    newline() {
      flush();
    },
    finish() {
      flush();
      return lines.join('\n');
    },
  };
}

function normalizeTag(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function cardAtId(node) {
  return pickIdFromValue(node.user_id)
    || pickIdFromValue(node.id)
    || pickIdFromValue(node.open_id);
}

function formatCardAt(node) {
  const id = cardAtId(node);
  if (id !== '') return formatAtId(id);
  const userName = trimmedString(node.user_name) || trimmedString(node.name);
  if (userName !== '') return `@${userName}`;
  return '@成员';
}

function cardInlineText(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map((item) => cardInlineText(item)).join('');
  if (!node || typeof node !== 'object') return '';
  const tag = normalizeTag(node.tag);
  if (tag === 'img') return '[图片]';
  if (tag === 'hr') return '';
  if (tag === 'at') return formatCardAt(node);
  if (tag === 'button' || tag === 'a') {
    return cardInlineText(node.text) || cardInlineText(node.content) || cardInlineText(node.title);
  }
  if (tag === 'markdown' || tag === 'lark_md') {
    const raw = typeof node.content === 'string' ? node.content : (typeof node.text === 'string' ? node.text : '');
    return normalizeMarkdownText(raw);
  }
  if (tag === 'plain_text' || tag === 'text') {
    if (typeof node.content === 'string') return node.content;
    if (typeof node.text === 'string') return node.text;
  }
  let output = '';
  for (const key of ['content', 'text', 'title', 'subtitle', 'placeholder']) {
    if (typeof node[key] !== 'string') continue;
    output += key === 'content' ? normalizeMarkdownText(node[key]) : node[key];
  }
  return output;
}

function appendCardValue(buffer, text, context) {
  if (context.inline === true) buffer.append(text);
  else buffer.appendLines(text);
}

function collectCardNode(node, buffer, context = {}) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string') {
    appendCardValue(buffer, node, context);
    return;
  }
  if (Array.isArray(node)) {
    if (context.inline === true) {
      for (const child of node) collectCardNode(child, buffer, context);
    } else {
      for (const child of node) {
        buffer.newline();
        collectCardNode(child, buffer, context);
        buffer.newline();
      }
    }
    return;
  }
  if (typeof node !== 'object') return;
  const tag = normalizeTag(node.tag);
  if (tag === 'img') {
    buffer.append('[图片]');
    return;
  }
  if (tag === 'hr') return;
  if (tag === 'at') {
    buffer.append(formatCardAt(node));
    return;
  }
  if (tag === 'button' || tag === 'a') {
    buffer.append(cardInlineText(node));
    return;
  }
  if (tag === 'markdown' || tag === 'lark_md') {
    const raw = typeof node.content === 'string' ? node.content : (typeof node.text === 'string' ? node.text : '');
    buffer.appendLines(normalizeMarkdownText(raw));
    return;
  }
  if (tag === 'plain_text' || tag === 'text') {
    const raw = typeof node.content === 'string' ? node.content : (typeof node.text === 'string' ? node.text : '');
    buffer.appendLines(raw);
    return;
  }
  for (const key of CARD_KEY_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
    const value = node[key];
    if (value === null || value === undefined) continue;
    if (key === 'content') {
      if (typeof value === 'string') buffer.appendLines(normalizeMarkdownText(value));
      continue;
    }
    if (key === 'placeholder') {
      if (typeof value === 'string') buffer.appendLines(value);
      else if (typeof value === 'object') {
        buffer.newline();
        collectCardNode(value, buffer, context);
        buffer.newline();
      }
      continue;
    }
    if (key === 'title' || key === 'subtitle') {
      if (typeof value === 'string') {
        buffer.newline();
        buffer.appendLines(value);
        buffer.newline();
      } else if (typeof value === 'object') {
        buffer.newline();
        collectCardNode(value, buffer, context);
        buffer.newline();
      }
      continue;
    }
    if (key === 'text') {
      if (typeof value === 'string') appendCardValue(buffer, value, context);
      else if (typeof value === 'object') {
        if (context.inline !== true) buffer.newline();
        collectCardNode(value, buffer, context);
        if (context.inline !== true) buffer.newline();
      }
      continue;
    }
    if (CARD_CONTAINER_KEYS.has(key)) {
      if (typeof value === 'string') {
        buffer.newline();
        buffer.appendLines(value);
        buffer.newline();
        continue;
      }
      const inline = context.inline === true
        && (key === 'elements' || key === 'columns' || key === 'fields' || key === 'actions' || key === 'options' || key === 'items');
      if (!inline) buffer.newline();
      collectCardNode(value, buffer, { inline });
      if (!inline) buffer.newline();
    }
  }
}

function cleanupCardText(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const chars = Array.from(lines.join('\n'));
  return chars.length > CARD_MAX_CHARS ? chars.slice(0, CARD_MAX_CHARS).join('') : chars.join('');
}

export function collectCardText(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  let card = parsed;
  if ((parsed.type === 'card' || parsed.type === 'raw' || parsed.type === 'template')
    && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
    const data = parsed.data;
    if (data.schema || data.header || data.body || typeof data.title === 'string' || Array.isArray(data.elements)) {
      card = data;
    }
  }
  const buffer = createCardTextBuffer();
  const elements = card.elements;
  const isDefaultRows = Array.isArray(elements) && elements.some((item) => Array.isArray(item));
  if (isDefaultRows) {
    for (const key of ['title', 'subtitle']) {
      const value = card[key];
      if (typeof value === 'string' && value.trim() !== '') {
        buffer.appendLines(value);
        buffer.newline();
      } else if (value && typeof value === 'object') {
        collectCardNode(value, buffer, { inline: false });
        buffer.newline();
      }
    }
    for (const row of elements) {
      if (Array.isArray(row)) {
        collectCardNode(row, buffer, { inline: true });
        buffer.newline();
      } else {
        buffer.newline();
        collectCardNode(row, buffer, { inline: false });
        buffer.newline();
      }
    }
    return cleanupCardText(buffer.finish());
  }
  collectCardNode(card, buffer, { inline: false });
  return cleanupCardText(buffer.finish());
}

export function parseInteractive(rawContent) {
  const parsed = parseJsonObject(rawContent);
  if (!parsed) return { text: '', attachments: [] };
  return { text: collectCardText(parsed), attachments: [] };
}

function addMentionCandidate(candidates, seen, raw) {
  if (candidates.length >= MENTION_CANDIDATE_LIMIT) return;
  let id = typeof raw === 'string' ? raw.trim() : '';
  if (id.startsWith('@')) id = id.slice(1);
  if (id === '' || isAllMentionValue(id) || !ID_PREFIX.test(id)) return;
  if (seen.has(id)) return;
  seen.add(id);
  candidates.push(id);
}

function scanAtTagsInText(text, candidates, seen, budget) {
  if (candidates.length >= MENTION_CANDIDATE_LIMIT) return;
  const allowed = Math.max(0, Math.min(text.length, budget.remaining));
  if (allowed <= 0) return;
  const limited = text.slice(0, allowed);
  budget.remaining -= allowed;
  for (const segment of splitCodeRegions(limited)) {
    if (segment.code || candidates.length >= MENTION_CANDIDATE_LIMIT) continue;
    const regex = /<at\b([^>]*)>/gi;
    let match;
    while ((match = regex.exec(segment.text)) !== null && candidates.length < MENTION_CANDIDATE_LIMIT) {
      const attrs = match[1];
      for (const name of ['user_id', 'id', 'open_id']) {
        const attrMatch = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>/]+))`, 'i').exec(attrs);
        if (attrMatch) addMentionCandidate(candidates, seen, attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '');
      }
    }
  }
}

export function extractExplicitMentionIds(msgType, rawContent) {
  if (msgType !== 'interactive') return [];
  const parsed = parseJsonObject(rawContent);
  if (!parsed) return [];
  const candidates = [];
  const seen = new Set();
  const budget = { remaining: EXPLICIT_MENTION_SCAN_CHARS };
  const stack = [{ value: parsed, depth: 0 }];
  while (stack.length > 0 && candidates.length < MENTION_CANDIDATE_LIMIT) {
    const { value, depth } = stack.pop();
    if (value === null || typeof value !== 'object' || depth > 64) continue;
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) stack.push({ value: value[i], depth: depth + 1 });
      continue;
    }
    const tag = normalizeTag(value.tag);
    if (tag === 'at') {
      addMentionCandidate(candidates, seen, pickIdFromValue(value.user_id));
      addMentionCandidate(candidates, seen, pickIdFromValue(value.id));
      addMentionCandidate(candidates, seen, pickIdFromValue(value.open_id));
    }
    if (typeof value.content === 'string' && (tag === 'markdown' || tag === 'lark_md' || tag === '')) {
      scanAtTagsInText(value.content, candidates, seen, budget);
    }
    const entries = Object.entries(value);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [key, child] = entries[i];
      if (key === 'content' && typeof child === 'string') continue;
      if (child !== null && typeof child === 'object') stack.push({ value: child, depth: depth + 1 });
    }
  }
  return candidates;
}

function stripPlaceholders(text) {
  return typeof text === 'string' ? text.replace(PLACEHOLDER_PATTERN, '') : '';
}

function stripMentionsFromPlain(segment, names) {
  let result = segment;
  result = result.replace(/<at\b([^>]*?)(?<!\/)>([\s\S]*?)<\/at>/gi, ' ');
  result = result.replace(/<at\b([^>]*?)\/?>/gi, ' ');
  result = result.replace(/(?<![A-Za-z0-9._%+-])@_user_\d+/g, ' ');
  result = result.replace(/(?<![A-Za-z0-9._%+-])@(?:ou_|cli_|on_)[A-Za-z0-9_-]+/g, ' ');
  result = result.replace(/(?<![A-Za-z0-9._%+-])@all(?![A-Za-z0-9_])/gi, ' ');
  for (const name of names) {
    const pattern = new RegExp(`(?<![A-Za-z0-9._%+-])@${escapeRegExp(name)}`, 'g');
    result = result.replace(pattern, ' ');
  }
  return result;
}

export function stripMentionAndPlaceholderText(text, mentions = [], selfIds = null) {
  if (typeof text !== 'string' || text === '') return '';
  const normalized = normalizeMentions(mentions);
  const self = normalizeSelfIds(selfIds);
  const nameSet = new Set(self.names);
  for (const mention of normalized) {
    if (typeof mention.name === 'string' && mention.name !== '') nameSet.add(mention.name);
  }
  const names = [...nameSet].sort((a, b) => b.length - a.length);
  const stripped = transformNonCode(text, (segment) => stripMentionsFromPlain(segment, names));
  return stripped
    .replace(PLACEHOLDER_PATTERN, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function mentionLabel(mention, self) {
  const id = typeof mention?.id === 'string' ? mention.id : '';
  const name = typeof mention?.name === 'string' && mention.name.trim() !== '' ? mention.name.trim() : id;
  const display = name || '某成员';
  if (self.ids.size === 0 && self.names.size === 0) return `@${display}`;
  const isSelf = (id !== '' && self.ids.has(id))
    || (typeof mention?.name === 'string' && self.names.has(mention.name));
  return `@${display}（${isSelf ? '本同事' : '其他人'}）`;
}

export function renderMentionText(text, mentions = [], selfIds = null) {
  if (typeof text !== 'string' || text === '') return '';
  const normalized = normalizeMentions(mentions);
  const self = normalizeSelfIds(selfIds);
  const byKey = new Map();
  const byId = new Map();
  const byName = new Map();
  const names = [];
  for (const mention of normalized) {
    if (mention.key) byKey.set(mention.key, mention);
    if (mention.id) byId.set(mention.id, mention);
    if (mention.name) {
      if (!byName.has(mention.name)) {
        byName.set(mention.name, mention);
        names.push(mention.name);
      }
    }
  }
  for (const name of self.names) {
    if (!names.includes(name)) names.push(name);
  }
  names.sort((a, b) => b.length - a.length);
  const parts = [
    '<at\\b([^>]*?)(?<!\\/)>([\\s\\S]*?)<\\/at>',
    '<at\\b([^>]*?)\\/?>',
    '(?<![A-Za-z0-9._%+-])@_user_\\d+',
    '(?<![A-Za-z0-9._%+-])@(?:ou_|cli_|on_)[A-Za-z0-9_-]+',
  ];
  if (names.length > 0) {
    parts.push(`(?<![A-Za-z0-9._%+-])@(?:${names.map((name) => escapeRegExp(name)).join('|')})`);
  }
  const combined = new RegExp(parts.join('|'), 'gi');
  const renderPlain = (segment) => segment.replace(combined, (match, pairedAttrs, pairedInner, selfAttrs) => {
    if (pairedAttrs !== undefined || selfAttrs !== undefined) {
      const attrs = pairedAttrs !== undefined ? pairedAttrs : selfAttrs;
      const inner = pairedAttrs !== undefined ? String(pairedInner ?? '') : '';
      const id = extractAtIdFromAttrs(attrs);
      const userName = extractAtNameFromAttrs(attrs);
      const innerText = inner.replace(/<[^>]*>/g, '').trim();
      const mention = (id !== '' && byId.get(id))
        || (userName !== '' && byName.get(userName))
        || (innerText !== '' && byName.get(innerText))
        || null;
      if (mention) return mentionLabel(mention, self);
      if (id !== '' && self.ids.has(id)) return `@${id}（本同事）`;
      if (id !== '') return formatAtId(id);
      if (userName !== '') return `@${userName}`;
      if (innerText !== '') return `@${innerText}`;
      return '@成员';
    }
    if (match.startsWith('@_user_')) {
      const mention = byKey.get(match);
      return mention ? mentionLabel(mention, self) : match;
    }
    if (/^@(?:ou_|cli_|on_)/i.test(match)) {
      const id = match.slice(1);
      const mention = byId.get(id);
      if (mention) return mentionLabel(mention, self);
      if (self.ids.has(id)) return `@${id}（本同事）`;
      return match;
    }
    const name = match.slice(1);
    const mention = byName.get(name);
    if (mention) return mentionLabel(mention, self);
    if (self.names.has(name)) return `@${name}（本同事）`;
    return match;
  });
  return transformNonCode(text, renderPlain);
}

function hashVersion(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 12);
}

export const vEmpty = 'vEmpty';

export function contentVersion(message) {
  if (!message || typeof message !== 'object') return vEmpty;
  if (message.sourceReadable === false || message.source_readable === 0) return vEmpty;
  const msgType = typeof message.msgType === 'string'
    ? message.msgType
    : (typeof message.msg_type === 'string' ? message.msg_type : '');
  const display = describeFeishuMessage(message).trim();
  if (stripPlaceholders(display).trim() === '') return vEmpty;
  const mentions = normalizeMentions(message.mentions);
  const ids = new Set(mentions.map((mention) => mention.id));
  for (const id of extractExplicitMentionIds(message.msgType ?? message.msg_type, message.rawContent ?? message.raw_content)) {
    ids.add(id);
  }
  return hashVersion(`${msgType}\n${display}\n${[...ids].sort().join(',')}`);
}

export function canonicalizeInboundMessage(message, { botOpenId = null, appId = null, selfIds = null } = {}) {
  if (!message || typeof message !== 'object') return message;
  const msgType = message.msgType ?? message.msg_type;
  const rawContent = message.rawContent ?? message.raw_content;
  const mentions = normalizeMentions(message.mentions);
  const explicitIds = extractExplicitMentionIds(msgType, rawContent);
  const mergedMentions = [...mentions];
  const mentionIdSet = new Set(mentions.map((mention) => mention.id));
  for (const id of explicitIds) {
    if (mentionIdSet.has(id)) continue;
    mentionIdSet.add(id);
    mergedMentions.push({ id });
  }
  const self = normalizeSelfIds(selfIds);
  const selfIdSet = new Set(self.ids);
  const botId = trimmedString(botOpenId);
  const app = trimmedString(appId);
  if (botId !== '') selfIdSet.add(botId);
  if (app !== '') selfIdSet.add(app);
  const mentionIds = new Set([...mentionIdSet, ...explicitIds]);
  const mentionedAccount = selfIdSet.size > 0
    ? [...mentionIds].some((id) => selfIdSet.has(id))
    : (message.mentionedAccount === true || message.mentioned_account === true);
  const display = describeFeishuMessage(message).trim();
  const contentText = stripPlaceholders(display).trim() !== '' ? display : null;
  const base = {
    ...message,
    contentText,
    mentions: mergedMentions,
    mentionedAccount,
  };
  const version = contentVersion(base);
  const existingSourceVersion = typeof base.sourceVersion === 'string' && base.sourceVersion !== ''
    ? base.sourceVersion
    : null;
  return {
    ...base,
    contentVersion: version,
    sourceVersion: existingSourceVersion ?? version,
  };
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
      if (name === '') return '@成员';
      return name.startsWith('@') ? name : `@${name}`;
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
    case 'interactive':
      return parseInteractive(parsed);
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
  if (message?.sourceReadable === false || message?.source_readable === 0) return '[卡片消息]';
  const existing = typeof message?.contentText === 'string' ? message.contentText.trim() : '';
  if (existing !== '') return existing;
  const msgType = message?.msgType ?? message?.msg_type;
  const rawContent = message?.rawContent ?? message?.raw_content;
  const parsed = parseFeishuContent(msgType, rawContent);
  if (parsed.text.trim() !== '') return parsed.text.trim();
  const typeLabel = {
    image: '[图片]',
    file: '[文件]',
    media: '[视频]',
    audio: '[语音]',
    sticker: '[表情]',
    post: '[富文本消息]',
    interactive: '[卡片消息]',
  }[msgType];
  if (typeLabel) return typeLabel;
  return `[${msgType ?? '未知类型'} 消息，内容未展开]`;
}

export function extractMessageAttachments(message) {
  return parseFeishuContent(message?.msgType ?? message?.msg_type, message?.rawContent ?? message?.raw_content).attachments;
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
