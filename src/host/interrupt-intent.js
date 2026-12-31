import { parseFeishuContent } from './feishu-content.js';

const INTERRUPT_TYPES = new Set(['text', 'post']);
const QUESTION_OR_EXAMPLE = /[?？]|怎么|如何|为什么|为何|能不能|能否|可不可以|是否|什么|假如|假设|如果|比如|例如|譬如/;
const NEGATED_STOP = /(?:不要|不用|无需|不必|不需要|不能|不可以|别|先别|没|没有|并不|不是|并非)[^，。！？,.!?]{0,4}(?:中断|停止|停掉|取消|终止|放弃)/;
const PREVIOUS_TARGET_STOP = /(?:中断|停止|停掉|取消|终止|放弃)(?:掉|一下)?\s*(?:之前|刚才|上面|前面|上一条|上轮|当前|现在)的?\s*(?:消息|回复|任务|回答|生成|输出|处理|请求|对话|事情|工作|内容)/;
const PREVIOUS_NOT_NEEDED = /(?:之前|刚才|上面|前面|上一条|上轮|当前|现在)的?\s*(?:消息|回复|任务|回答|生成|输出|处理|请求|对话|事情|工作|内容)\s*(?:不用|不要|别再|先别)(?:再)?(?:回|回复|做|继续|管|处理)/;
const STOP_CURRENT = /(?:停止|中断|停掉|取消|终止|放弃)(?:掉|一下)?\s*(?:当前|现在)?的?\s*(?:生成|回复|回答|输出|任务|处理)(?:吧)?\s*[。！!，,~～\s]*$/;
const LEADING_COMMAND = /^(?:请|你先|先|麻烦)?\s*(?:中断|停止|停|停掉|停下|终止|暂停|取消|别做了|别继续了|别生成了|不要继续了|不要做了)(?:一下|掉|吧|了)?\s*[，,。.!！;；:：]\s*\S/;
const SHORT_COMMAND = /^(?:请|你先|先|麻烦)?\s*(?:中断|停止|停|停掉|停下|终止|暂停|取消|别做了|别继续了|别生成了|不要继续了|不要做了)(?:一下|掉|吧|了)?[。！!，,~～\s]*$/;
const OTHER_TARGET = /(?:别的|其他|另外的?|另一个|他人|别人|他的|她的|他们的)(?:人|同事|机器人|群|聊天|对话|群聊|私聊|任务|回复|消息|请求|工作|事情)/;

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

/**
 * 判断新消息是否命中零成本的明确停止规则，并定位当前正在进行的回复。
 * 只返回结论，不修改任何运行态；由调用方拿到结论后显式执行中断。
 */
export function resolveExplicitInterrupt({ message, activeReply = null } = {}) {
  const text = extractInterruptText(message);
  if (text === '') {
    return { interrupt: false, confidence: 0, reason: '没有可判断的文字', source: 'none', targetMessageId: null };
  }
  if (!matchExplicitInterrupt(text)) {
    return { interrupt: false, confidence: 0, reason: '非明确停止指令', source: 'rule', targetMessageId: null };
  }
  const targetIds = activeReplyMessageIds(activeReply);
  if (targetIds.size === 0) {
    return { interrupt: false, confidence: 0, reason: '无法定位当前正在处理的回复', source: 'rule', targetMessageId: null };
  }
  const triggerId = typeof activeReply?.triggerMessageId === 'string' ? activeReply.triggerMessageId.trim() : '';
  const targetMessageId = triggerId !== '' && targetIds.has(triggerId) ? triggerId : [...targetIds][0];
  return { interrupt: true, confidence: 1, reason: '明确的停止/中断指令', source: 'rule', targetMessageId };
}
