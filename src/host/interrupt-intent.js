import { parseFeishuContent } from './feishu-content.js';
import { formatMessageForPrompt } from './gate.js';

const DEFAULT_MIN_CONFIDENCE = 0.7;
const MAX_CONTEXT_MESSAGES = 6;

const INTERRUPT_TYPES = new Set(['text', 'post']);
const QUESTION_OR_EXAMPLE = /[?？]|怎么|如何|为什么|为何|能不能|能否|可不可以|是否|什么|假如|假设|如果|比如|例如|譬如/;
const NEGATED_STOP = /(?:不要|不用|无需|不必|不需要|不能|不可以|别|先别|没|没有|并不|不是|并非)[^，。！？,.!?]{0,4}(?:中断|停止|停掉|取消|终止|放弃)/;
const PREVIOUS_TARGET_STOP = /(?:中断|停止|停掉|取消|终止|放弃)(?:掉|一下)?\s*(?:之前|刚才|上面|前面|上一条|上轮|当前|现在)的?\s*(?:消息|回复|任务|回答|生成|输出|处理|请求|对话|事情|工作|内容)/;
const PREVIOUS_NOT_NEEDED = /(?:之前|刚才|上面|前面|上一条|上轮|当前|现在)的?\s*(?:消息|回复|任务|回答|生成|输出|处理|请求|对话|事情|工作|内容)\s*(?:不用|不要|别再|先别)(?:再)?(?:回|回复|做|继续|管|处理)/;
const STOP_CURRENT = /(?:停止|中断|停掉|取消|终止|放弃)(?:掉|一下)?\s*(?:当前|现在)?的?\s*(?:生成|回复|回答|输出|任务|处理)(?:吧)?\s*[。！!，,~～\s]*$/;
const LEADING_COMMAND = /^(?:请|你先|先|麻烦)?\s*(?:中断|停止|停|停掉|停下|终止|暂停|取消|别做了|别继续了|别生成了|不要继续了|不要做了)(?:一下|掉|吧|了)?\s*[，,。.!！;；:：]\s*\S/;
const SHORT_COMMAND = /^(?:请|你先|先|麻烦)?\s*(?:中断|停止|停|停掉|停下|终止|暂停|取消|别做了|别继续了|别生成了|不要继续了|不要做了)(?:一下|掉|吧|了)?[。！!，,~～\s]*$/;
const OTHER_TARGET = /(?:别的|其他|另外的?|另一个|他人|别人|他的|她的|他们的)(?:人|同事|机器人|群|聊天|对话|群聊|私聊|任务|回复|消息|请求|工作|事情)/;

const INTERRUPT_SYSTEM_PROMPT = [
  '你是飞书聊天中 AI 同事的中断意图判断器。',
  '你只判断新消息是否在明确要求这位 AI 同事立刻停止、中断或取消它当前正在进行的回复或任务，不负责执行，也不负责回答。',
  '严格只输出一个 JSON 对象，不要 Markdown 代码块、不要额外解释。',
  'JSON 格式：{"interrupt": true 或 false, "confidence": 0 到 1 的数字, "reason": "不超过 60 字的简短理由"}。',
].join('\n');

function safeMessage(error) {
  let message = error instanceof Error ? error.message : String(error ?? '未知错误');
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  message = message.replace(/\s+/g, ' ').trim();
  return message.length > 250 ? `${message.slice(0, 250)}…` : (message || '未知错误');
}

function stripMentions(text) {
  return String(text ?? '')
    .replace(/@_user_\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractInterruptText(message) {
  if (!message || typeof message !== 'object') return '';
  if (message.senderType !== 'user') return '';
  if (!INTERRUPT_TYPES.has(message.msgType ?? 'text')) return '';
  const existing = typeof message.contentText === 'string' ? message.contentText.trim() : '';
  const text = existing !== '' ? existing : parseFeishuContent(message.msgType ?? 'text', message.rawContent).text.trim();
  return stripMentions(text);
}

export function matchExplicitInterrupt(text) {
  const normalized = stripMentions(text);
  if (normalized === '') return false;
  if (QUESTION_OR_EXAMPLE.test(normalized)) return false;
  if (NEGATED_STOP.test(normalized)) return false;
  if (OTHER_TARGET.test(normalized)) return false;
  return PREVIOUS_TARGET_STOP.test(normalized)
    || PREVIOUS_NOT_NEEDED.test(normalized)
    || STOP_CURRENT.test(normalized)
    || LEADING_COMMAND.test(normalized)
    || SHORT_COMMAND.test(normalized);
}

function activeReplyMessageIds(activeReply) {
  const ids = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed !== '') ids.add(trimmed);
  };
  if (Array.isArray(activeReply?.triggerMessageIds)) {
    for (const value of activeReply.triggerMessageIds) add(value);
  }
  add(activeReply?.triggerMessageId);
  return ids;
}

export function buildInterruptPrompt({
  colleague,
  chatId,
  message,
  contextMessages = [],
  activeReply = null,
  now = Date.now(),
}) {
  const context = contextMessages.length > 0
    ? contextMessages.map((item) => formatMessageForPrompt(item)).join('\n')
    : '（没有更早的本地记录）';
  const elapsedSeconds = Number.isFinite(activeReply?.elapsedMs)
    ? Math.max(0, Math.round(activeReply.elapsedMs / 1000))
    : null;
  const triggerMessageId = typeof activeReply?.triggerMessageId === 'string' ? activeReply.triggerMessageId.trim() : '';
  const batchIds = [...activeReplyMessageIds(activeReply)];
  const activeLines = [];
  if (triggerMessageId !== '' || batchIds.length > 0) {
    activeLines.push('当前正在进行的回复（唯一可被中断的目标）：');
    if (triggerMessageId !== '') activeLines.push(`- 触发消息 ID：${triggerMessageId}`);
    if (batchIds.length > 0) activeLines.push(`- 本轮批次消息 ID：${batchIds.join(', ')}`);
    if (typeof activeReply?.triggerText === 'string' && activeReply.triggerText.trim() !== '') {
      activeLines.push(`- 触发消息内容：${activeReply.triggerText.trim().slice(0, 300)}`);
    }
    if (typeof activeReply?.triggerSenderName === 'string' && activeReply.triggerSenderName !== '') {
      activeLines.push(`- 请求人：${activeReply.triggerSenderName}`);
    }
    if (typeof activeReply?.threadKey === 'string' && activeReply.threadKey !== '') {
      activeLines.push(`- 所在话题键：${activeReply.threadKey}`);
    }
    if (elapsedSeconds !== null) activeLines.push(`- 已进行 ${elapsedSeconds} 秒`);
    activeLines.push('');
  }
  return [
    `你是飞书聊天中 AI 同事「${colleague?.label || 'AI 同事'}」的中断意图判断器。`,
    `聊天：${chatId}；当前时间：${new Date(now).toISOString()}`,
    ...activeLines,
    '最近的聊天上下文（按时间从旧到新，方括号内为消息 ID）：',
    context,
    '',
    '需要判断的新消息（真人直接对这位同事说的）：',
    formatMessageForPrompt(message),
    '',
    '判断标准：',
    '- 只有新消息明确要求这位同事立刻停止、中断或取消上面这个当前正在进行的回复或任务，才输出 interrupt=true。',
    '- 提出新任务、追问、补充信息、纠正细节、换个方案或按新方向重做，只要没有明确要求停止、取消或放弃当前回复，就属于正常排队处理：interrupt=false。',
    '- 以下情况 interrupt=false：只是追问、补充信息、提出新任务，或让它在完成当前任务后做别的；询问“怎么/为什么/能不能”中断；假设、举例、转述规则；要求停止别的机器人、其他人、其他群或对话、或者以前已完成的任务；没有明确要求停止当前回复；无法确认它指的就是上面这个当前回复。',
    '- 你必须确认新消息明确指向上面列出的当前回复；如果它指向别的消息、别的对话，或者无法判断具体指哪一个，输出 interrupt=false。',
    '- 当 interrupt=true 时，target_message_id 必须是上面“当前正在进行的回复”的触发消息 ID 或本轮批次消息 ID 之一；interrupt=false 时 target_message_id 为 null。',
    '- 拿不准时 interrupt=false。',
    '- 只输出一个合法 JSON 对象：{"interrupt": boolean, "target_message_id": string 或 null, "confidence": 0 到 1 的数字, "reason": "不超过 60 字的简短理由"}。',
  ].join('\n');
}

export function parseInterruptDecision(text) {
  if (typeof text !== 'string') return null;
  let body = text.trim();
  const fence = body.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) body = fence[1].trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.interrupt !== 'boolean') return null;
  const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
    ? Math.min(1, Math.max(0, parsed.confidence))
    : 0.5;
  const reason = typeof parsed.reason === 'string'
    ? parsed.reason.replace(/\s+/g, ' ').trim().slice(0, 200)
    : '';
  const rawTarget = parsed.target_message_id;
  const targetMessageId = typeof rawTarget === 'string' && rawTarget.trim() !== '' ? rawTarget.trim() : null;
  return {
    interrupt: parsed.interrupt,
    confidence,
    reason: reason || '未提供理由',
    targetMessageId,
  };
}

export class InterruptDetector {
  constructor({ llm, logger = console, minConfidence = DEFAULT_MIN_CONFIDENCE }) {
    if (!llm || typeof llm.complete !== 'function') throw new TypeError('InterruptDetector 需要 llm 客户端');
    this.llm = llm;
    this.logger = logger;
    this.minConfidence = Number.isFinite(minConfidence) && minConfidence >= 0 && minConfidence <= 1
      ? minConfidence
      : DEFAULT_MIN_CONFIDENCE;
  }

  async judge({ colleague, chatId, message, contextMessages = [], activeReply = null, signal, now = Date.now() }) {
    const text = extractInterruptText(message);
    if (text === '') return { interrupt: false, confidence: 0, reason: '没有可判断的文字', source: 'none' };
    const targetIds = activeReplyMessageIds(activeReply);
    if (matchExplicitInterrupt(text)) {
      if (targetIds.size === 0) {
        return { interrupt: false, confidence: 0, reason: '无法定位当前正在处理的回复', source: 'rule', targetMessageId: null };
      }
      const triggerId = typeof activeReply?.triggerMessageId === 'string' ? activeReply.triggerMessageId.trim() : '';
      const targetMessageId = triggerId !== '' && targetIds.has(triggerId) ? triggerId : [...targetIds][0];
      return { interrupt: true, confidence: 1, reason: '明确的停止/中断指令', source: 'rule', targetMessageId };
    }
    const recentContext = (Array.isArray(contextMessages) ? contextMessages : []).slice(-MAX_CONTEXT_MESSAGES);
    let raw;
    try {
      raw = await this.llm.complete({
        system: INTERRUPT_SYSTEM_PROMPT,
        prompt: buildInterruptPrompt({ colleague, chatId, message, contextMessages: recentContext, activeReply, now }),
        signal,
        maxTokens: 128,
        lightweight: true,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      this.logger.warn?.(`[colleague-agent] 中断意图模型调用失败（已忽略）：${safeMessage(error)}`);
      return { interrupt: false, confidence: 0, reason: 'interrupt_judge_error', degraded: true, source: 'model' };
    }
    const decision = parseInterruptDecision(raw);
    if (!decision) {
      this.logger.warn?.('[colleague-agent] 中断意图模型输出不是合法 JSON（已忽略）');
      return { interrupt: false, confidence: 0, reason: 'interrupt_judge_invalid_output', degraded: true, source: 'model' };
    }
    const interrupt = decision.interrupt === true && decision.confidence >= this.minConfidence;
    const targetMessageId = typeof decision.targetMessageId === 'string' && targetIds.has(decision.targetMessageId)
      ? decision.targetMessageId
      : null;
    const confirmed = interrupt && targetIds.size > 0 && targetMessageId !== null;
    const claimedInterrupt = decision.interrupt === true;
    let reason = decision.reason;
    if (interrupt && !confirmed) reason = targetIds.size === 0 ? '无法定位当前正在处理的回复' : '中断目标无法确认';
    return {
      interrupt: confirmed,
      confidence: decision.confidence,
      reason,
      source: 'model',
      targetMessageId: confirmed ? targetMessageId : null,
      claimedInterrupt,
    };
  }
}
