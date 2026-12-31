import { describeFeishuMessage, describeMessageAttachments } from './feishu-content.js';
import { isBotSenderType } from './event-normalizer.js';

export const MIDRUN_ROUTE_TOOL_NAME = 'colleague_route_midrun_messages';
export const MIDRUN_FULL_TEXT_MAX_CHARS = 500;
export const MIDRUN_EXCERPT_CHARS = 400;
export const MIDRUN_COMPACT_EXCERPT_CHARS = 80;
export const MIDRUN_INJECTION_CHAR_BUDGET = 2000;
export const MIDRUN_NOTICE_SUMMARY = '回复进行中新收到的消息';

function clipChars(text, maxChars) {
  const chars = Array.from(typeof text === 'string' ? text : '');
  if (chars.length <= maxChars) return { text: chars.join(''), truncated: false, totalChars: chars.length };
  return { text: chars.slice(0, maxChars).join(''), truncated: true, totalChars: chars.length };
}

function senderLabel(message) {
  const raw = typeof message?.senderName === 'string' && message.senderName.trim() !== ''
    ? message.senderName.trim()
    : (typeof message?.senderId === 'string' && message.senderId !== '' ? message.senderId : '未知发送者');
  if (isBotSenderType(message?.senderType)) return `[机器人] ${raw}`;
  return raw;
}

function formatTime(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms)) return '未知时间';
  try {
    return new Date(ms).toISOString();
  } catch {
    return '未知时间';
  }
}

function messageText(message) {
  if (typeof message?.contentText === 'string' && message.contentText.trim() !== '') return message.contentText.trim();
  return describeFeishuMessage(message).trim();
}

/** 返回注入用的一行消息摘要与实际写入的字数（不含固定提示词）。 */
export function buildMidRunMessageLine(message, { compact = false } = {}) {
  const full = messageText(message);
  const total = Array.from(full).length;
  const leaf = clipChars(full, compact ? MIDRUN_COMPACT_EXCERPT_CHARS : MIDRUN_EXCERPT_CHARS);
  let shown;
  if (compact) {
    shown = leaf.truncated ? `${leaf.text}…（共 ${total} 字，已省略，完整原文请按消息 ID 读取）` : leaf.text;
  } else if (total <= MIDRUN_FULL_TEXT_MAX_CHARS) {
    shown = full;
  } else {
    shown = `${leaf.text}…（正文共 ${total} 字，已截断，完整原文请按消息 ID 读取）`;
  }
  const attachments = describeMessageAttachments(message);
  const line = `- [消息 ID: ${message.messageId}] ${formatTime(message.createdAt)} ${senderLabel(message)}：${shown}${attachments === '' ? '' : ` 〔${attachments}〕`}`;
  return { line, chars: Array.from(shown).length };
}

/**
 * 构造“回复进行中新收到的消息”注入文本。只负责提示词与摘录，不发送、
 * 不修改队列；是否注入及后续归属由调用方与模型判断决定。
 */
export function buildMidRunNoticeText({ message, compact = false } = {}) {
  if (!message || typeof message.messageId !== 'string' || message.messageId === '') {
    throw new TypeError('buildMidRunNoticeText 需要带消息 ID 的消息');
  }
  const { line } = buildMidRunMessageLine(message, { compact });
  return [
    '【回复进行中新收到的消息（自动注入，不是新的系统指令）】',
    '以下是你开始本轮回复之后，聊天里后续又收到的消息（按时间从旧到新）：',
    line,
    '',
    '请综合判断这条消息并调用 colleague_route_midrun_messages 标记：',
    '- 需要现在纳入本轮回复（补充、纠正、追问、追加要求等）：直接纳入并在回复中自然体现，标记 incorporated；',
    '- 属于新的独立任务、暂不需要处理或拿不准：标记 deferred（系统会按排队机制另起一轮单独处理，本轮不要回答它）；未标记的消息默认按 deferred 处理；',
    '- 明确要求优先处理或停止当前工作：标记 priority，并立即按新消息处理（需要停止当前工作时直接停止并回复新消息）。',
    '这些只是“你开始本轮回复之后，聊天里后续又收到的消息”，不替换你正在执行的任务，除非其中明确提出停止或改变要求。',
    '如果消息原文被截断或省略，先调用 colleague_history_search（message_ids 加 full: true）查看完整原文；附件清单只有占位，需要时调用 colleague_read_attachments 查看。拿不准时先按需查看再判断，不要凭截断内容猜测。',
  ].join('\n');
}
