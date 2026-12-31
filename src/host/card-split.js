export const CARD_PAYLOAD_BUDGET_BYTES = 29000;
export const CARD_SPLIT_TIMEOUT_MS = 60000;

const MAX_CARD_PARTS = 999;
const MAX_MODEL_EXPANSION_RATIO = 1.4;
const MAX_MODEL_EXPANSION_CHARS = 120;

const SPLIT_SYSTEM_PROMPT = [
  '你是飞书回复卡片排版助手。用户会给你一段已经写好的最终回答，请把它按语义拆分到多张飞书卡片中。',
  '只输出一个 JSON 对象，格式为 {"cards":["第一张卡片的正文","第二张卡片的正文"]}，不要输出 Markdown 代码围栏或任何解释。',
  '规则：',
  '1. 按需拆成 2 张或多张，按语义、段落、小节划分，保持原有顺序，不要把一句话、列表项、表格或代码块从中间切断。',
  '2. 完整保留原文内容与 Markdown 格式；除可在第 2 张及后续卡片开头添加不超过 40 字的承接语或小标题外，不要删减、改写、概括或重排原文，数字、链接、代码和 @提及必须原样保留。',
  '3. 正文按下方给出的中文字符数预算控制；英文、数字或代码字符占用字节更少，可相应更长，但每张卡片完整 JSON 不得超过给定字节预算。',
  '4. cards 数组中每个元素都是非空字符串。',
].join('\n');

function abortError() {
  const error = new Error('会话已取消');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误');
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || '未知错误';
}

function cardBytes(card) {
  return Buffer.byteLength(JSON.stringify(card), 'utf8');
}

function normalizeForCoverage(text) {
  return String(text ?? '').replace(/\s+/gu, '');
}

function isSubsequence(needle, haystack) {
  let cursor = 0;
  for (let index = 0; index < haystack.length && cursor < needle.length; index += 1) {
    if (haystack[index] === needle[cursor]) cursor += 1;
  }
  return cursor === needle.length;
}

function hasBalancedFences(text) {
  let marker = '';
  for (const line of String(text).split('\n')) {
    const match = line.match(/^\s*(```+|~~~+)/);
    if (!match) continue;
    const char = match[1][0];
    if (marker === '') marker = char;
    else if (char === marker) marker = '';
  }
  return marker === '';
}

function parseModelCards(raw) {
  const value = String(raw ?? '').trim();
  if (value === '') return null;
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const body = fenced ? fenced[1] : value;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      parsed = JSON.parse(body.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  const cards = Array.isArray(parsed) ? parsed : parsed?.cards;
  if (!Array.isArray(cards) || cards.length === 0) return null;
  if (!cards.every((item) => typeof item === 'string' && item.trim() !== '')) return null;
  return cards.map((item) => item.trim());
}

function validateModelParts(parts, { original, buildCard, budgetBytes }) {
  const total = parts.length;
  for (let index = 0; index < total; index += 1) {
    const bytes = cardBytes(buildCard(parts[index], { index, total }));
    if (bytes > budgetBytes) {
      return { ok: false, reason: `第 ${index + 1} 张卡片超过体积预算（${bytes} > ${budgetBytes} 字节）` };
    }
  }
  const originalNorm = normalizeForCoverage(original);
  const joinedNorm = normalizeForCoverage(parts.join(''));
  if (!isSubsequence(originalNorm, joinedNorm)) {
    return { ok: false, reason: '分卡后正文缺失、改写或顺序变化' };
  }
  if (joinedNorm.length > Math.floor(originalNorm.length * MAX_MODEL_EXPANSION_RATIO) + MAX_MODEL_EXPANSION_CHARS) {
    return { ok: false, reason: '分卡后新增内容过多' };
  }
  if (hasBalancedFences(original) && parts.some((part) => !hasBalancedFences(part))) {
    return { ok: false, reason: '代码块被从中间拆开' };
  }
  return { ok: true };
}

function findFenceSpans(text) {
  const spans = [];
  let open = null;
  let offset = 0;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const match = line.match(/^\s*(```+|~~~+)/);
    if (match) {
      const char = match[1][0];
      if (!open) open = { start: offset, char };
      else if (char === open.char) {
        spans.push({ start: open.start, end: offset + line.length });
        open = null;
      }
    }
    offset += rawLine.length + 1;
  }
  if (open) spans.push({ start: open.start, end: text.length });
  return spans;
}

function pickSafeCut(text, maxCut) {
  const spans = findFenceSpans(text);
  const isInsideFence = (position) => spans.some((span) => position > span.start && position < span.end);
  const minCut = Math.max(1, Math.floor(maxCut / 2));
  const head = text.slice(0, maxCut);
  const isValid = (position) => position >= minCut && position <= maxCut && !isInsideFence(position);
  const lastMatchCut = (pattern) => {
    let found = -1;
    for (const match of head.matchAll(pattern)) {
      const position = match.index;
      if (isValid(position)) found = position;
    }
    return found;
  };

  const paragraph = lastMatchCut(/\n[ \t]*\n/g);
  if (paragraph !== -1) return paragraph;
  const heading = lastMatchCut(/\n(?=#{1,6}[ \t])/g);
  if (heading !== -1) return heading;
  const singleLine = head.lastIndexOf('\n');
  if (isValid(singleLine)) return singleLine;
  let sentence = -1;
  for (const match of head.matchAll(/[。！？!?；;]|\.(?=\s)/g)) {
    const position = match.index + match[0].length;
    if (isValid(position)) sentence = position;
  }
  if (sentence !== -1) return sentence;
  for (let position = maxCut; position >= minCut; position -= 1) {
    if (/\s/u.test(text[position - 1]) && !isInsideFence(position)) return position;
  }
  const containingFence = spans.find((span) => maxCut > span.start && maxCut < span.end);
  if (containingFence) {
    if (containingFence.start > 0) return containingFence.start;
    const newlineInFence = head.lastIndexOf('\n');
    if (newlineInFence >= 1) return newlineInFence;
  }
  return maxCut;
}

function splitBySize(text, { buildCard, budgetBytes }) {
  const parts = [];
  let rest = text.trim();
  while (rest !== '') {
    const index = parts.length;
    const measure = (part) => cardBytes(buildCard(part, { index, total: MAX_CARD_PARTS }));
    if (measure(rest) <= budgetBytes) {
      parts.push(rest);
      break;
    }
    let low = 1;
    let high = rest.length;
    let best = 0;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = rest.slice(0, middle).trimEnd();
      if (candidate !== '' && measure(candidate) <= budgetBytes) {
        best = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (best === 0) throw new Error('卡片体积预算不足，无法容纳正文');
    const cut = pickSafeCut(rest, best);
    let part = rest.slice(0, cut).trimEnd();
    let next = rest.slice(cut).trimStart();
    if (part === '' || next === rest) {
      part = rest.slice(0, best).trimEnd();
      next = rest.slice(best).trimStart();
    }
    parts.push(part);
    rest = next;
    if (parts.length >= MAX_CARD_PARTS) throw new Error('长回答分段数量超过上限');
  }
  return parts;
}

function buildSplitPrompt(original, { buildCard, budgetBytes }) {
  const firstOverhead = cardBytes(buildCard('', { index: 0, total: 2 }));
  const nextOverhead = cardBytes(buildCard('', { index: 1, total: 2 }));
  const firstHint = Math.max(200, Math.floor(Math.max(0, budgetBytes - firstOverhead - 300) / 3 * 0.85));
  const nextHint = Math.max(200, Math.floor(Math.max(0, budgetBytes - nextOverhead - 300) / 3 * 0.85));
  return [
    `每张卡片完整 JSON 的 UTF-8 字节预算为 ${budgetBytes}；首张卡正文约不超过 ${firstHint} 个中文字符，第 2 张及之后每张约不超过 ${nextHint} 个中文字符。`,
    '请输出 JSON：',
    '<回答>',
    original,
    '</回答>',
  ].join('\n');
}

async function splitWithModel({ original, buildCard, llm, signal, budgetBytes, timeoutMs, scope = null }) {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.trunc(timeoutMs)));
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const raw = await llm.complete({
    system: SPLIT_SYSTEM_PROMPT,
    prompt: buildSplitPrompt(original, { buildCard, budgetBytes }),
    signal: requestSignal,
    maxTokens: Math.min(8192, Math.max(1024, Math.ceil(original.length * 1.5) + 256)),
    lightweight: true,
    scope,
  });
  const parts = parseModelCards(raw);
  if (!parts) throw new Error('模型输出不是合法的卡片 JSON');
  const validation = validateModelParts(parts, { original, buildCard, budgetBytes });
  if (!validation.ok) throw new Error(validation.reason);
  return parts;
}

export async function planCardParts({
  text,
  buildCard,
  llm = null,
  signal = null,
  logger = null,
  budgetBytes = CARD_PAYLOAD_BUDGET_BYTES,
  timeoutMs = CARD_SPLIT_TIMEOUT_MS,
  now = Date.now,
  scope = null,
}) {
  if (typeof buildCard !== 'function') throw new TypeError('planCardParts 需要 buildCard');
  throwIfAborted(signal);
  const original = typeof text === 'string' ? text.trim() : '';
  if (original === '') return { parts: [], source: 'single' };
  if (cardBytes(buildCard(original, { index: 0, total: 1 })) <= budgetBytes) {
    return { parts: [original], source: 'single' };
  }
  const startedAt = now();
  if (llm && typeof llm.complete === 'function') {
    try {
      const parts = await splitWithModel({ original, buildCard, llm, signal, budgetBytes, timeoutMs, scope });
      throwIfAborted(signal);
      logger?.info?.(`[colleague-agent] 长回答由模型拆成 ${parts.length} 张卡片（${now() - startedAt}ms）`);
      return { parts, source: 'model' };
    } catch (error) {
      if (signal?.aborted) throw abortError();
      logger?.warn?.(`[colleague-agent] 长回答模型拆分不可用，改用规则拆卡：${errorMessage(error)}`);
    }
  }
  const parts = splitBySize(original, { buildCard, budgetBytes });
  throwIfAborted(signal);
  logger?.info?.(`[colleague-agent] 长回答按卡片体积拆成 ${parts.length} 张卡片（规则拆分，${now() - startedAt}ms）`);
  return { parts, source: 'rule' };
}
