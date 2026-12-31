import { roleLabel } from './interaction-auth.js';
import { redactSensitiveText } from './outbound-policy.js';
import { describeToolCall, stripActionEllipsis } from './tool-title.js';

export const THINKING_TEXT = '正在处理…';
export const QUEUED_TEXT = '已排队';
export const FAILURE_TEXT = '抱歉，这次没能生成回复，请稍后再试。';
export const CANCELLED_TEXT = '已取消这次回复。';
export const INTERRUPTED_TEXT = '插件正在重载或服务重启，这次回复被中断；请稍后重新发送。';
export const AGENT_INTERRUPTED_TEXT = '这次回复被中断；发送「继续」可接着做，或稍后重新发送。';
export const INTERRUPTED_BY_USER_TEXT = '已按你的要求中断这次回复，接下来按新消息继续。';
export const MERGED_TEXT = '已并入这条回复';
export const INCORPORATED_TEXT = '已在纳入之前的对话里';
export const SILENT_TEXT = '本轮未回复';
export const CARDKIT_ELEMENT_IDS = Object.freeze({
  status: 'status',
  statusDetail: 'status_detail',
  statusMeta: 'status_meta',
  process: 'process_panel',
  performance: 'performance_panel',
  subtasks: 'subtasks_panel',
  steps: 'steps_panel',
  notes: 'notes_panel',
  answer: 'answer',
});
// 旧版卡片里圆角胶囊和指标块带过 value.action=noop 的回调；保留标识用于静默忽略这些历史卡片。
export const CARD_NOOP_ACTION = 'noop';
export const CARDKIT_STREAMING_CONFIG = Object.freeze({
  print_frequency_ms: Object.freeze({ default: 70, android: 70, ios: 70, pc: 70 }),
  print_step: Object.freeze({ default: 1, android: 1, ios: 1, pc: 1 }),
  print_strategy: 'fast',
});
export const STATUS_LABELS = Object.freeze({
  thinking: '正在处理…',
  answering: '正在整理回答…',
  tool: '正在调用工具…',
  'waiting-approval': '等待你的审批…',
  finalizing: '正在整理回答…',
});
const PROCESS_PANEL_VISIBLE_STEPS = 10;
const PROCESS_PANEL_VISIBLE_PROGRESS_NOTES = 6;
const PROGRESS_NOTE_STORED_MAX_CHARS = 2000;
const PROGRESS_NOTE_EXCERPT_MAX_CHARS = 300;
const STATUS_MIN_VISIBLE_MS = 1500;
const STATUS_DETAIL_MAX_WIDTH = 48;
const PROCESS_ENTRY_TITLE_MAX_WIDTH = 48;
const REASONING_BUFFER_MAX_CHARS = 1200;
const REASONING_PREVIEW_MIN_WIDTH = 16;
const REASONING_PREVIEW_PREFIX = '思考：';
const RECENT_NOTE_EXCERPT_MAX_WIDTH = 80;
const STATUS_DETAIL_HINTS = Object.freeze({
  thinking: '正在理解问题，规划下一步…',
  tool: '正在准备工具调用…',
  toolRunning: '正在执行这一步…',
  answering: '正在组织回答…',
  finalizing: '正在整理回答…',
  'waiting-approval': '等待你的确认后继续',
});
// 卡片 JSON 与可读性都有限：保留完整任务总数，只展示少量子任务的最新状态。
const SUBTASK_VISIBLE_IN_PANEL = 4;
const SUBTASK_LIST_LIMIT = 12;
const SUBTASK_STEP_HISTORY = 6;
const WAIT_SUBTASK_TOOL_NAMES = new Set(['wait_agent']);

// 过程区步骤行的轻量样式：图标区分工具类别，标签色沿用飞书卡片 text_tag 的枚举。
const TOOL_STYLES = Object.freeze({
  skill: { icon: '📚', label: '技能', color: 'wathet' },
  read: { icon: '📄', label: '文件', color: 'blue' },
  read_image: { icon: '🖼️', label: '图片', color: 'blue' },
  write: { icon: '✏️', label: '文件', color: 'blue' },
  edit: { icon: '✏️', label: '文件', color: 'blue' },
  apply_patch: { icon: '✏️', label: '文件', color: 'blue' },
  grep: { icon: '🔍', label: '搜索', color: 'turquoise' },
  glob: { icon: '🔍', label: '搜索', color: 'turquoise' },
  pwsh: { icon: '⚡', label: '命令', color: 'orange' },
  bash: { icon: '⚡', label: '命令', color: 'orange' },
  web_search: { icon: '🌐', label: '网页', color: 'indigo' },
  web_fetch: { icon: '🌐', label: '网页', color: 'indigo' },
  ask_user_question: { icon: '❓', label: '提问', color: 'yellow' },
  subagent: { icon: '🤖', label: '智能体', color: 'violet' },
  subagent_fork: { icon: '🤖', label: '智能体', color: 'violet' },
  spawn_teammate: { icon: '🤖', label: '智能体', color: 'violet' },
  list_agents: { icon: '🤖', label: '智能体', color: 'violet' },
  send_message: { icon: '✉️', label: '消息', color: 'violet' },
  wait_agent: { icon: '⏳', label: '等待', color: 'violet' },
  team_task_create: { icon: '📋', label: '团队', color: 'violet' },
  team_task_get: { icon: '📋', label: '团队', color: 'violet' },
  team_task_list: { icon: '📋', label: '团队', color: 'violet' },
  team_task_update: { icon: '📋', label: '团队', color: 'violet' },
  cua: { icon: '🖱️', label: '电脑', color: 'purple' },
  cua_run_code: { icon: '🖱️', label: '电脑', color: 'purple' },
  present: { icon: '📦', label: '交付', color: 'green' },
  colleague_send_attachment: { icon: '📎', label: '附件', color: 'green' },
  colleague_read_attachments: { icon: '📎', label: '附件', color: 'green' },
  colleague_memory_search: { icon: '🧠', label: '记忆', color: 'green' },
  colleague_memory_save: { icon: '🧠', label: '记忆', color: 'green' },
  colleague_memory_forget: { icon: '🧠', label: '记忆', color: 'green' },
  colleague_history_search: { icon: '🗂️', label: '历史', color: 'green' },
  colleague_route_midrun_messages: { icon: '🧭', label: '新消息', color: 'green' },
  colleague_switch_workspace: { icon: '📁', label: '工作区', color: 'green' },
  render_ui: { icon: '🧩', label: '插件', color: 'green' },
  validate_dsh_ui: { icon: '🧩', label: '插件', color: 'green' },
  write_visual_file: { icon: '🧩', label: '插件', color: 'green' },
  sidebar_open: { icon: '🧩', label: '插件', color: 'green' },
  enter_worktree: { icon: '📁', label: '工作区', color: 'green' },
  exit_worktree: { icon: '📁', label: '工作区', color: 'green' },
});
const DEFAULT_TOOL_STYLE = Object.freeze({ icon: '🔧', label: '工具', color: 'neutral' });
const TOOL_STYLE_PREFIXES = Object.freeze([
  ['terminal_', { icon: '⚡', label: '命令', color: 'orange' }],
  ['schedule_', { icon: '⏰', label: '自动化', color: 'indigo' }],
  ['job_', { icon: '⚙️', label: '任务', color: 'orange' }],
  ['colleague_', { icon: '🧩', label: '插件', color: 'green' }],
  ['mcp__', { icon: '🧩', label: 'MCP', color: 'green' }],
  ['timeline_', { icon: '📋', label: '时间线', color: 'indigo' }],
  ['deja_', { icon: '🗂️', label: '历史', color: 'green' }],
  ['dsh_im_', { icon: '✉️', label: '消息', color: 'violet' }],
  ['user_terminal_', { icon: '💻', label: '终端', color: 'orange' }],
  ['team_task_', { icon: '📋', label: '团队', color: 'violet' }],
  ['subagent', { icon: '🤖', label: '智能体', color: 'violet' }],
]);

function toolStyle(name) {
  const key = typeof name === 'string' ? name : '';
  if (Object.hasOwn(TOOL_STYLES, key)) return TOOL_STYLES[key];
  for (const [prefix, style] of TOOL_STYLE_PREFIXES) {
    if (key.startsWith(prefix)) return style;
  }
  return DEFAULT_TOOL_STYLE;
}

// 胶囊里的前缀图标：飞书卡片标准图标 token（线性、灰色），比 emoji 更接近原生智能体卡片的观感。
const TOOL_ICON_TOKENS = Object.freeze({
  skill: 'plugin_outlined',
  read: 'doc_outlined',
  read_image: 'image_outlined',
  write: 'edit_outlined',
  edit: 'edit_outlined',
  apply_patch: 'edit_outlined',
  grep: 'search_outlined',
  glob: 'search_outlined',
  pwsh: 'command_outlined',
  bash: 'command_outlined',
  web_search: 'internet_outlined',
  web_fetch: 'internet_outlined',
  ask_user_question: 'maybe_outlined',
  subagent: 'robot_outlined',
  subagent_fork: 'robot_outlined',
  spawn_teammate: 'robot_outlined',
  list_agents: 'robot_outlined',
  send_message: 'mail_outlined',
  wait_agent: 'time_outlined',
  team_task_create: 'list-check_outlined',
  team_task_get: 'list-check_outlined',
  team_task_list: 'list-check_outlined',
  team_task_update: 'list-check_outlined',
  cua: 'mouse_outlined',
  cua_run_code: 'mouse_outlined',
  present: 'attachment_outlined',
  colleague_send_attachment: 'attachment_outlined',
  colleague_read_attachments: 'attachment_outlined',
  colleague_memory_search: 'label-custom_outlined',
  colleague_memory_save: 'label-custom_outlined',
  colleague_memory_forget: 'label-custom_outlined',
  colleague_history_search: 'history_outlined',
  colleague_route_midrun_messages: 'forward_outlined',
  colleague_switch_workspace: 'folder_outlined',
  render_ui: 'plugin_outlined',
  validate_dsh_ui: 'plugin_outlined',
  write_visual_file: 'plugin_outlined',
  sidebar_open: 'plugin_outlined',
  enter_worktree: 'folder_outlined',
  exit_worktree: 'folder_outlined',
  list_mcp_resources: 'plugin_outlined',
  list_mcp_resource_templates: 'plugin_outlined',
  read_mcp_resource: 'plugin_outlined',
});
const TOOL_ICON_PREFIXES = Object.freeze([
  ['terminal_', 'command_outlined'],
  ['schedule_', 'alarm-clock_outlined'],
  ['job_', 'setting_outlined'],
  ['colleague_', 'plugin_outlined'],
  ['mcp__', 'plugin_outlined'],
  ['timeline_', 'list-check_outlined'],
  ['deja_', 'history_outlined'],
  ['dsh_im_', 'mail_outlined'],
  ['user_terminal_', 'command_outlined'],
  ['team_task_', 'list-check_outlined'],
  ['subagent', 'robot_outlined'],
]);
const DEFAULT_TOOL_ICON_TOKEN = 'tool-addblock_outlined';

function toolIconToken(name) {
  const key = typeof name === 'string' ? name : '';
  if (Object.hasOwn(TOOL_ICON_TOKENS, key)) return TOOL_ICON_TOKENS[key];
  for (const [prefix, token] of TOOL_ICON_PREFIXES) {
    if (key.startsWith(prefix)) return token;
  }
  return DEFAULT_TOOL_ICON_TOKEN;
}

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function clampChars(text, maxChars) {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : text;
}

function normalizeProgressNote(value) {
  return clampChars(normalizeText(value), PROGRESS_NOTE_STORED_MAX_CHARS);
}

function charDisplayWidth(ch) {
  const code = ch.codePointAt(0) ?? 0;
  if (code > 0xffff) return 2;
  return /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(ch) ? 2 : 1;
}

function displayWidth(text) {
  let width = 0;
  for (const ch of Array.from(String(text ?? ''))) width += charDisplayWidth(ch);
  return width;
}

function clampDisplayWidth(text, maxWidth) {
  const chars = Array.from(String(text ?? ''));
  const totalWidth = chars.reduce((sum, ch) => sum + charDisplayWidth(ch), 0);
  if (totalWidth <= maxWidth) return chars.join('');
  const ellipsis = '…';
  const limit = Math.max(0, maxWidth - charDisplayWidth(ellipsis));
  let width = 0;
  let kept = '';
  for (const ch of chars) {
    const next = charDisplayWidth(ch);
    if (width + next > limit) break;
    kept += ch;
    width += next;
  }
  return `${kept}${ellipsis}`;
}

function appendRecentText(buffer, delta, maxChars) {
  const combined = `${buffer}${delta}`;
  const chars = Array.from(combined);
  return chars.length > maxChars ? chars.slice(-maxChars).join('') : combined;
}

function mutedDetail(text) {
  return `<font color='grey'>${text}</font>`;
}

function sanitizeStatusText(value) {
  return neutralizeMentions(String(value ?? ''))
    .replace(/`/g, '｀')
    .replace(/</g, '＜')
    .replace(/>/g, '＞');
}

function neutralizeMentions(text) {
  // 模型输出可能带用户内容里的 <at> 标签，避免在卡片里意外 @ 人。
  return text.replace(/<at\b/gi, '＜at').replace(/<\/at>/gi, '＜/at>');
}

function preserveValidatedMentions(text) {
  const placeholders = [];
  const protectedText = String(text ?? '').replace(/<at id=ou_[A-Za-z0-9_]+><\/at>/g, (match) => {
    const token = `\u0000MENTION${placeholders.length}\u0000`;
    placeholders.push(match);
    return token;
  });
  return neutralizeMentions(protectedText)
    .replace(/\u0000MENTION(\d+)\u0000/g, (_, index) => placeholders[Number(index)] ?? '');
}

function buildCardWithElements({ label, elements, template = 'blue', subtitle = '' }) {
  const normalized = normalizeText(label);
  const title = normalized !== '' ? [...normalized].slice(0, 60).join('') : 'AI 同事';
  const subtitleText = normalizeText(subtitle);
  const header = {
    title: { tag: 'plain_text', content: title },
    template,
  };
  if (subtitleText !== '') {
    header.subtitle = { tag: 'plain_text', content: [...subtitleText].slice(0, 80).join('') };
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    header,
    body: {
      elements,
    },
  };
}

function colleagueSubtitle(title, colleagueLabel) {
  const colleague = normalizeText(colleagueLabel);
  return colleague !== '' && colleague !== normalizeText(title) ? colleague : '';
}

export function buildCard({ label, content, template = 'blue', subtitle = '', allowMentions = false }) {
  const raw = String(content ?? '').trim();
  const body = allowMentions ? preserveValidatedMentions(raw) : neutralizeMentions(raw);
  return buildCardWithElements({
    label,
    subtitle,
    elements: [{ tag: 'markdown', content: body === '' ? '…' : body }],
    template,
  });
}

export function buildThinkingCard({ label, spinnerImageKey = '' }) {
  return buildCardWithElements({
    label,
    template: 'wathet',
    subtitle: '正在处理',
    elements: initialStatusElements({ spinnerImageKey }),
  });
}

function queuedCardContent(hint, elapsedMs = null) {
  const detail = clampChars(normalizeText(hint), 80);
  const lines = [`**${QUEUED_TEXT}**`];
  if (detail !== '') lines.push(`<font color='grey'>${neutralizeMentions(detail)}</font>`);
  if (Number.isFinite(elapsedMs)) lines.push(`<font color='grey'>已用时 ${formatElapsed(elapsedMs)}</font>`);
  return lines.join('\n');
}

export function buildQueuedCard({ label, hint = '', elapsedMs = null }) {
  return buildCardWithElements({
    label,
    template: 'wathet',
    subtitle: QUEUED_TEXT,
    elements: [{ tag: 'markdown', content: queuedCardContent(hint, elapsedMs) }],
  });
}

export function buildAnswerCard({ label, text, colleagueLabel = '' }) {
  return buildCard({
    label,
    content: text,
    template: 'blue',
    subtitle: colleagueSubtitle(label, colleagueLabel),
    allowMentions: true,
  });
}

export function buildFailureCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'red', notice: FAILURE_TEXT });
}

export function buildCancelledCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: CANCELLED_TEXT });
}

export function buildMergedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: MERGED_TEXT });
}

export function buildIncorporatedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: INCORPORATED_TEXT });
}

export function buildSilentCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: SILENT_TEXT });
}

export function buildInterruptedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: INTERRUPTED_TEXT });
}

export function buildAgentInterruptedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: AGENT_INTERRUPTED_TEXT });
}

export function buildInterruptedByUserCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: INTERRUPTED_BY_USER_TEXT });
}

function sanitizeToolName(name) {
  const value = String(name ?? '').replace(/[`\n\r]/g, ' ').trim().slice(0, 60);
  return value === '' ? '工具' : value;
}

function truncateForCard(text, maxChars) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n…（内容较长，完成后继续发送）`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return '';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`;
}

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`;
}

function isTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function formatCompactTokenCount(value) {
  if (!Number.isFinite(value) || value < 0) return '';
  const scaled = (candidate) => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10));
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${scaled(value / 1000)}k`;
  return `${scaled(value / 1_000_000)}M`;
}

function formatExactCount(value) {
  const digits = String(Math.max(0, Math.trunc(value)));
  let result = '';
  for (let end = digits.length; end > 0; end -= 3) {
    const chunk = digits.slice(Math.max(0, end - 3), end);
    result = result === '' ? chunk : `${chunk},${result}`;
  }
  return result;
}

function formatLatency(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

function formatRate(tps) {
  if (!Number.isFinite(tps) || tps <= 0) return '';
  return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
}

function formatCacheHitPercent(cacheReadTokens, promptTokens) {
  if (!Number.isFinite(cacheReadTokens) || !Number.isFinite(promptTokens) || promptTokens <= 0 || cacheReadTokens < 0) return '';
  if (cacheReadTokens >= promptTokens) return '100%';
  const rounded = Math.round((cacheReadTokens / promptTokens) * 1000) / 10;
  if (rounded >= 100) return '99.9%';
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function normalizeAttemptUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const {
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens,
  } = raw;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens)) return null;
  if (cacheReadTokens !== undefined && !isTokenCount(cacheReadTokens)) return null;
  if (cacheWriteTokens !== undefined && !isTokenCount(cacheWriteTokens)) return null;
  if (reasoningTokens !== undefined && (!isTokenCount(reasoningTokens) || reasoningTokens > outputTokens)) return null;
  const hasCacheBuckets = cacheReadTokens !== undefined && cacheWriteTokens !== undefined;
  const knownPrompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  let total;
  if (totalTokens !== undefined) {
    if (!isTokenCount(totalTokens)) return null;
    const prompt = totalTokens - outputTokens;
    if (!isTokenCount(prompt) || prompt < knownPrompt) return null;
    if (hasCacheBuckets && prompt !== knownPrompt) return null;
    total = totalTokens;
  } else if (hasCacheBuckets) {
    total = knownPrompt + outputTokens;
  } else {
    return null;
  }
  return {
    promptTokens: total - outputTokens,
    totalTokens: total,
    outputTokens,
    cacheReadTokens: cacheReadTokens ?? null,
    cacheWriteTokens: cacheWriteTokens ?? null,
    reasoningTokens: reasoningTokens ?? null,
  };
}

function summarizeModelRequests(requests) {
  const list = Array.isArray(requests) ? requests : [];
  if (list.length === 0) return null;
  let usageComplete = true;
  let promptTokens = 0;
  let totalTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let cacheReadComplete = true;
  let cacheWriteComplete = true;
  let reasoningComplete = true;
  let llmMs = 0;
  let llmMsComplete = true;
  let ttftMs = 0;
  let ttftSamples = 0;
  let decodeMs = 0;
  let decodeTokens = 0;
  const routes = [];
  let routesComplete = true;
  for (const request of list) {
    const usage = normalizeAttemptUsage(request?.usage);
    if (!usage) {
      usageComplete = false;
    } else {
      promptTokens += usage.promptTokens;
      totalTokens += usage.totalTokens;
      outputTokens += usage.outputTokens;
      if (usage.cacheReadTokens === null) cacheReadComplete = false;
      else cacheReadTokens += usage.cacheReadTokens;
      if (usage.cacheWriteTokens === null) cacheWriteComplete = false;
      else cacheWriteTokens += usage.cacheWriteTokens;
      if (usage.reasoningTokens === null) reasoningComplete = false;
      else reasoningTokens += usage.reasoningTokens;
    }
    const provider = typeof request?.provider === 'string' ? request.provider : '';
    const model = typeof request?.model === 'string' ? request.model : '';
    if (provider !== '' && model !== '') {
      const route = `${provider}/${model}`;
      if (!routes.includes(route)) routes.push(route);
    } else {
      routesComplete = false;
    }
    const start = Number.isFinite(request?.startTime) ? request.startTime : null;
    const end = Number.isFinite(request?.endTime) ? request.endTime : null;
    if (start !== null && end !== null && end >= start) llmMs += end - start;
    else llmMsComplete = false;
    const first = Number.isFinite(request?.firstTokenAt) ? request.firstTokenAt : null;
    if (start !== null && first !== null && first >= start) {
      ttftMs += first - start;
      ttftSamples += 1;
      if (end !== null && end >= first && usage) {
        decodeMs += end - first;
        decodeTokens += usage.outputTokens;
      }
    }
  }
  const usageAvailable = usageComplete;
  return {
    attempts: list.length,
    usageAvailable,
    totalTokens: usageAvailable ? totalTokens : null,
    promptTokens: usageAvailable ? promptTokens : null,
    outputTokens: usageAvailable ? outputTokens : null,
    cacheReadTokens: usageAvailable && cacheReadComplete ? cacheReadTokens : null,
    cacheWriteTokens: usageAvailable && cacheWriteComplete ? cacheWriteTokens : null,
    reasoningTokens: usageAvailable && reasoningComplete ? reasoningTokens : null,
    cacheHitPercent: usageAvailable && cacheReadComplete && promptTokens > 0
      ? formatCacheHitPercent(cacheReadTokens, promptTokens)
      : '',
    ttftMs: ttftSamples > 0 ? ttftMs / ttftSamples : null,
    tps: usageAvailable && decodeMs > 0 && decodeTokens > 0 ? decodeTokens / (decodeMs / 1000) : null,
    llmMs: llmMsComplete ? llmMs : null,
    routes: routesComplete ? routes : [],
  };
}

function performanceSummaryText(summary) {
  const parts = [];
  if (summary.usageAvailable) parts.push(`${formatCompactTokenCount(summary.totalTokens)} tokens`);
  if (summary.tps !== null) parts.push(`${formatRate(summary.tps)} tok/s`);
  if (parts.length === 0 && summary.ttftMs !== null) parts.push(`首字 ${formatLatency(summary.ttftMs)}`);
  return parts.join(' · ');
}

function plainTextDiv(content, textSize, textColor) {
  return {
    tag: 'div',
    text: {
      tag: 'plain_text',
      content,
      text_size: textSize,
      text_color: textColor,
      text_align: 'left',
    },
  };
}

function performanceMetricColumn({ label, value }) {
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    vertical_align: 'top',
    elements: [{
      tag: 'interactive_container',
      width: 'fill',
      background_style: 'grey',
      has_border: false,
      corner_radius: '8px',
      padding: '8px',
      vertical_spacing: '4px',
      // 回调不带 value：客户端不会把它当可点击目标，文字也能正常选中。
      behaviors: [{ type: 'callback' }],
      elements: [
        plainTextDiv(label, 'notation', 'grey'),
        plainTextDiv(value, 'heading', 'default'),
      ],
    }],
  };
}

function performanceMetricTiles(summary) {
  const tiles = [];
  if (summary.usageAvailable) {
    tiles.push({ label: '输入 tokens', value: formatExactCount(summary.promptTokens) });
    tiles.push({ label: '输出 tokens', value: formatExactCount(summary.outputTokens) });
    if (summary.cacheReadTokens !== null) {
      tiles.push({ label: '缓存读取', value: formatExactCount(summary.cacheReadTokens) });
    }
    if (summary.cacheHitPercent !== '') {
      tiles.push({ label: '缓存命中', value: summary.cacheHitPercent });
    }
  }
  return tiles;
}

function performanceMetricColumns(tiles) {
  if (tiles.length === 0) return null;
  return {
    tag: 'column_set',
    horizontal_spacing: '8px',
    horizontal_align: 'left',
    // 宽屏四块等宽一行；窄屏由飞书按 flow 自动换行，避免四列被挤压。
    flex_mode: 'flow',
    columns: tiles.map((tile) => performanceMetricColumn(tile)),
  };
}

function performanceFooterLines(summary, { hasSubtasks = false } = {}) {
  const parts = [];
  if (summary.routes.length > 0) parts.push(`模型 ${safeInline(summary.routes.join('、'), 80)}`);
  if (summary.ttftMs !== null) parts.push(`首字延迟 ${formatLatency(summary.ttftMs)}`);
  if (summary.llmMs !== null && summary.llmMs > 0) parts.push(`模型耗时 ${formatLatency(summary.llmMs)}`);
  if (summary.cacheWriteTokens !== null && summary.cacheWriteTokens > 0) parts.push(`缓存写入 ${formatExactCount(summary.cacheWriteTokens)}`);
  if (summary.reasoningTokens !== null && summary.reasoningTokens > 0) parts.push(`含推理 ${formatExactCount(summary.reasoningTokens)} tokens`);
  if (hasSubtasks) parts.push('不含子任务用量');
  return parts.length > 0 ? [parts.join(' · ')] : [];
}

function performanceBodyElements(summary, { hasSubtasks = false } = {}) {
  const tiles = performanceMetricTiles(summary);
  const elements = [];
  const columns = performanceMetricColumns(tiles);
  if (columns) elements.push(columns);
  for (const line of performanceFooterLines(summary, { hasSubtasks })) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${line}</font>`,
      text_size: 'notation',
      margin: tiles.length > 0 ? '8px 0px 0px 0px' : '0px',
    });
  }
  return elements;
}

function buildPerformancePanel(state, { final = false } = {}) {
  const summary = summarizeModelRequests(state?.modelRequests);
  if (!summary) return null;
  if (!summary.usageAvailable && summary.ttftMs === null && summary.tps === null) return null;
  if (final) {
    if (state.modelRequestsIncomplete === true) return null;
    const reason = typeof state.turnEndReason === 'string' ? state.turnEndReason : '';
    if (reason !== '' && reason !== 'completed' && reason !== 'max-tokens') return null;
    if (!summary.usageAvailable) return null;
  }
  const summaryText = performanceSummaryText(summary);
  const hasSubtasks = Number.isSafeInteger(state.subtaskTotal) && state.subtaskTotal > 0;
  return buildCollapsiblePanel({
    elementId: CARDKIT_ELEMENT_IDS.performance,
    title: summaryText === '' ? '性能用量' : `性能用量 · <font color='grey'>${summaryText}</font>`,
    expanded: false,
    elements: performanceBodyElements(summary, { hasSubtasks }),
    nested: true,
  });
}

export class ProgressState {
  constructor({ label, now = Date.now }) {
    this.label = label;
    this.sessionTitle = '';
    this.status = 'thinking';
    this.steps = [];
    this.notes = [];
    this.progressNotes = [];
    this.denials = [];
    this.currentText = '';
    this.currentStep = null;
    this.waiting = 0;
    this.suppressText = false;
    this.reasoningBuffer = '';
    this.recentNote = '';
    this.statusDisplay = null;
    this.subtasks = [];
    this.subtaskTotal = 0;
    this.modelRequests = [];
    this.modelRequestsIncomplete = false;
    this.turnEndReason = '';
    this.now = typeof now === 'function' ? now : Date.now;
    this.startedAt = this.now();
    this.finishedAt = null;
  }

  #recomputeStatus() {
    if (this.waiting > 0) {
      this.status = 'waiting-approval';
      return;
    }
    if (this.steps.some((step) => step.status === 'running')) {
      this.status = 'tool';
      return;
    }
    if (this.currentText.trim() !== '') {
      this.status = 'answering';
      return;
    }
    this.status = 'thinking';
  }

  #stepOf(event) {
    return Number.isSafeInteger(event?.step) ? event.step : this.currentStep;
  }

  #findDraftProgressNote(step) {
    for (let index = this.progressNotes.length - 1; index >= 0; index -= 1) {
      const note = this.progressNotes[index];
      if (!note.draft) continue;
      if (step === null || note.step === null || note.step === step) return index;
    }
    return -1;
  }

  #rawStatusView() {
    const action = currentStatusText(this).replace(/…$/, '');
    const detail = resolveStatusDetail(this);
    return {
      action,
      detail,
      bypassHold: this.status === 'waiting-approval',
      key: `${action}\u0000${detail}`,
    };
  }

  presentStatus() {
    const now = this.now();
    const raw = this.#rawStatusView();
    const current = this.statusDisplay;
    if (!current) {
      this.statusDisplay = { ...raw, shownAt: now };
      return this.statusDisplay;
    }
    if (raw.key === current.key) return current;
    const canSwitch = raw.bypassHold
      || current.bypassHold
      || now - current.shownAt >= STATUS_MIN_VISIBLE_MS;
    if (canSwitch) this.statusDisplay = { ...raw, shownAt: now };
    return this.statusDisplay;
  }

  #subtaskOf(id) {
    if (typeof id !== 'string' || id === '') return null;
    return this.subtasks.find((item) => item.id === id) ?? null;
  }

  #trimSubtasks() {
    while (this.subtasks.length > SUBTASK_LIST_LIMIT) {
      const endedIndex = this.subtasks.findIndex((item) => item.status !== 'running');
      if (endedIndex < 0) break;
      this.subtasks.splice(endedIndex, 1);
    }
  }

  #keepDraftProgressNote(text, step) {
    const normalized = normalizeProgressNote(text);
    if (normalized === '' || this.#findDraftProgressNote(step) >= 0) return;
    this.progressNotes.push({ step, text: normalized, draft: true });
  }

  #foldProgressNote(text, step) {
    const normalized = normalizeProgressNote(text);
    if (normalized === '') return;
    const draftIndex = this.#findDraftProgressNote(step);
    if (draftIndex >= 0) {
      const draft = this.progressNotes[draftIndex];
      this.progressNotes[draftIndex] = { step: draft.step ?? step, text: normalized, draft: false };
      return;
    }
    const last = this.progressNotes.at(-1);
    if (last && last.text === normalized && (step === null || last.step === null || last.step === step)) {
      last.draft = false;
      return;
    }
    this.progressNotes.push({ step, text: normalized, draft: false });
  }

  apply(event) {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'assistant-start':
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        this.currentText = '';
        this.suppressText = false;
        this.reasoningBuffer = '';
        this.#recomputeStatus();
        break;
      case 'text-delta':
        if (this.suppressText) break;
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        if (typeof event.delta === 'string' && event.delta !== '') {
          this.reasoningBuffer = '';
          if (this.currentText.trim() === '') this.recentNote = '';
          this.currentText += event.delta;
          if (this.waiting === 0) this.status = 'answering';
        }
        break;
      case 'reasoning-delta':
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        if (typeof event.delta === 'string' && event.delta !== '') {
          this.reasoningBuffer = appendRecentText(this.reasoningBuffer, event.delta, REASONING_BUFFER_MAX_CHARS);
        }
        break;
      case 'tool-call-streaming': {
        const step = this.#stepOf(event);
        if (this.currentText.trim() !== '') {
          this.#keepDraftProgressNote(this.currentText, step);
          this.recentNote = normalizeText(this.currentText);
        }
        this.reasoningBuffer = '';
        this.suppressText = true;
        this.currentText = '';
        if (this.waiting === 0) this.#recomputeStatus();
        break;
      }
      case 'assistant-message': {
        const step = this.#stepOf(event);
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        if (event.hasToolCalls) {
          const text = typeof event.text === 'string' && event.text.trim() !== '' ? event.text : this.currentText;
          if (text.trim() !== '') {
            this.#foldProgressNote(text, step);
            this.recentNote = normalizeText(text);
          }
          this.reasoningBuffer = '';
          this.currentText = '';
          this.suppressText = true;
          this.status = this.waiting > 0 ? 'waiting-approval' : 'tool';
        } else if (typeof event.text === 'string' && event.text.trim() !== '') {
          this.reasoningBuffer = '';
          this.recentNote = '';
          this.currentText = event.text;
          this.suppressText = false;
          if (this.waiting === 0) this.status = 'finalizing';
        }
        break;
      }
      case 'tool-call': {
        const callId = typeof event.callId === 'string' ? event.callId : '';
        const name = sanitizeToolName(event.name);
        const described = describeToolCall(name, event.arguments, event.hint ?? null);
        this.reasoningBuffer = '';
        this.suppressText = true;
        this.steps.push({
          callId,
          name,
          action: described.action,
          known: described.known,
          target: described.target,
          targetExtra: described.targetExtra,
          targetAsCode: described.targetAsCode,
          status: 'running',
        });
        if (this.waiting === 0) this.status = 'tool';
        break;
      }
      case 'tool-result': {
        const callId = typeof event.callId === 'string' ? event.callId : '';
        let step = callId ? this.steps.find((item) => item.callId === callId && item.status === 'running') : null;
        if (!step) step = [...this.steps].reverse().find((item) => item.status === 'running');
        if (step) step.status = event.isError ? 'failed' : 'done';
        if (!this.steps.some((item) => item.status === 'running')) this.reasoningBuffer = '';
        if (this.waiting === 0) {
          this.status = this.steps.some((item) => item.status === 'running')
            ? 'tool'
            : (this.currentText.trim() !== '' ? 'answering' : 'thinking');
        }
        break;
      }
      case 'tool-denied': {
        const name = sanitizeToolName(event.name);
        const reason = normalizeText(event.reason).slice(0, 200);
        if (!this.denials.some((item) => item.name === name && item.reason === reason)) {
          this.denials.push({ name, reason });
        }
        break;
      }
      case 'paused':
        this.waiting += 1;
        this.status = 'waiting-approval';
        break;
      case 'resumed':
        this.waiting = Math.max(0, this.waiting - 1);
        if (this.waiting === 0) this.#recomputeStatus();
        else this.status = 'waiting-approval';
        break;
      case 'session-title':
        this.sessionTitle = typeof event.title === 'string' ? event.title.replace(/\s+/g, ' ').trim() : '';
        break;
      case 'workspace-switch': {
        this.sessionTitle = '';
        this.currentText = '';
        this.currentStep = null;
        this.suppressText = false;
        this.reasoningBuffer = '';
        this.recentNote = '';
        this.statusDisplay = null;
        for (const step of this.steps) {
          if (step.name === 'colleague_switch_workspace' && step.status === 'running') step.status = 'done';
        }
        const title = typeof event.title === 'string' && event.title.trim() !== '' ? event.title.trim() : '新工作区';
        const targetCwd = typeof event.cwd === 'string' ? event.cwd.trim() : '';
        const note = `已切换到工作区「${title}」${targetCwd ? `（${targetCwd}）` : ''}`;
        this.notes.push(note.slice(0, 500));
        if (this.notes.length > 3) this.notes = this.notes.slice(-3);
        this.status = this.waiting > 0 ? 'waiting-approval' : 'thinking';
        break;
      }
      case 'turn-end':
        this.finishedAt = this.now();
        this.turnEndReason = typeof event.reason === 'string' ? event.reason : '';
        if (Number.isSafeInteger(event.incompleteRequests) && event.incompleteRequests > 0) {
          this.modelRequestsIncomplete = true;
        }
        this.reasoningBuffer = '';
        if (this.waiting === 0 && this.status !== 'tool') this.status = 'finalizing';
        break;
      case 'model-request': {
        this.modelRequests.push({
          provider: typeof event.provider === 'string' ? event.provider.trim() : '',
          model: typeof event.model === 'string' ? event.model.trim() : '',
          usage: event.usage && typeof event.usage === 'object' ? { ...event.usage } : null,
          startTime: Number.isFinite(event.startTime) ? event.startTime : null,
          endTime: Number.isFinite(event.endTime) ? event.endTime : null,
          firstTokenAt: Number.isFinite(event.firstTokenAt) ? event.firstTokenAt : null,
          reason: typeof event.reason === 'string' ? event.reason : '',
        });
        break;
      }
      case 'subtask-start': {
        if (typeof event.id !== 'string' || event.id === '') break;
        let subtask = this.#subtaskOf(event.id);
        if (!subtask) {
          subtask = {
            id: event.id,
            name: '',
            label: '',
            status: 'running',
            startedAt: this.now(),
            finishedAt: null,
            touchedAt: this.now(),
            steps: [],
            stepCount: 0,
            currentStep: null,
          };
          this.subtasks.push(subtask);
          this.subtaskTotal += 1;
          this.#trimSubtasks();
        }
        const name = normalizeText(event.name).slice(0, 60);
        const label = normalizeText(event.label).slice(0, 120);
        if (name !== '') subtask.name = name;
        if (label !== '') subtask.label = label;
        subtask.status = 'running';
        subtask.finishedAt = null;
        subtask.touchedAt = this.now();
        break;
      }
      case 'subtask-update': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        const name = normalizeText(event.name).slice(0, 60);
        const label = normalizeText(event.label).slice(0, 120);
        if (name !== '') subtask.name = name;
        if (label !== '') subtask.label = label;
        break;
      }
      case 'subtask-tool-call': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        const name = sanitizeToolName(event.name);
        const described = describeToolCall(name, event.arguments, event.hint ?? null);
        const step = {
          callId: typeof event.callId === 'string' ? event.callId : '',
          name,
          action: described.action,
          known: described.known,
          target: described.target,
          targetExtra: described.targetExtra,
          targetAsCode: described.targetAsCode,
          status: 'running',
        };
        subtask.steps.push(step);
        if (subtask.steps.length > SUBTASK_STEP_HISTORY) subtask.steps.shift();
        subtask.stepCount += 1;
        subtask.currentStep = step;
        subtask.status = 'running';
        subtask.finishedAt = null;
        subtask.touchedAt = this.now();
        break;
      }
      case 'subtask-tool-result': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        const callId = typeof event.callId === 'string' ? event.callId : '';
        let step = callId ? subtask.steps.find((item) => item.callId === callId && item.status === 'running') : null;
        if (!step) step = [...subtask.steps].reverse().find((item) => item.status === 'running') ?? null;
        if (step) step.status = event.isError ? 'failed' : 'done';
        if (subtask.currentStep && subtask.currentStep.status !== 'running') subtask.currentStep = null;
        subtask.touchedAt = this.now();
        break;
      }
      case 'subtask-end': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        subtask.status = event.status === 'failed' ? 'failed' : (event.status === 'aborted' ? 'aborted' : 'done');
        subtask.finishedAt = this.now();
        subtask.touchedAt = this.now();
        for (const step of subtask.steps) {
          if (step.status === 'running') step.status = subtask.status === 'done' ? 'done' : subtask.status;
        }
        subtask.currentStep = null;
        this.#trimSubtasks();
        break;
      }
      default:
        break;
    }
  }
}

function runningStep(state) {
  return [...state.steps].reverse().find((step) => step.status === 'running') ?? null;
}

function activeSubtaskCount(state) {
  return (Array.isArray(state?.subtasks) ? state.subtasks : []).filter((item) => item.status === 'running').length;
}

function isWaitingForSubtasks(state) {
  if (activeSubtaskCount(state) === 0) return false;
  if (state.status === 'waiting-approval') return false;
  if (state.status === 'finalizing') return true;
  if (state.status === 'tool') {
    const step = runningStep(state);
    return Boolean(step && WAIT_SUBTASK_TOOL_NAMES.has(step.name));
  }
  return false;
}

function currentStatusText(state) {
  if (isWaitingForSubtasks(state)) return '等待子任务完成…';
  if (state.status === 'tool') {
    const step = runningStep(state);
    if (step?.known) return `正在${stripActionEllipsis(step.action)}…`;
    if (step) return STATUS_LABELS.tool;
  }
  return STATUS_LABELS[state.status] ?? STATUS_LABELS.thinking;
}

function formatStatusDetail(step) {
  const targetRaw = sanitizeStatusText(step?.target ?? '');
  if (targetRaw === '') return '';
  const targetText = clampDisplayWidth(targetRaw, STATUS_DETAIL_MAX_WIDTH);
  let detail = step.targetAsCode ? `\`${targetText}\`` : targetText;
  const extraRaw = sanitizeStatusText(step.targetExtra ?? '');
  if (extraRaw !== '' && !targetText.endsWith('…')) {
    const remaining = STATUS_DETAIL_MAX_WIDTH - displayWidth(targetText) - 1;
    if (remaining > 4) detail += ` ${clampDisplayWidth(extraRaw, remaining)}`;
  }
  return detail;
}

function activeSubtaskDetail(state) {
  const running = visibleSubtasks(state).filter((item) => item.status === 'running');
  if (running.length === 0) return '';
  const parts = running.map((item) => {
    const name = safeInline(item.name || item.id.slice(0, 12), 24);
    const label = safeInline(item.label, 24);
    return label === '' ? name : `${name} · ${label}`;
  });
  return clampDisplayWidth(parts.join('、'), STATUS_DETAIL_MAX_WIDTH);
}

function reasoningPreview(state) {
  const sentences = String(state.reasoningBuffer ?? '')
    .split(/[\r\n。！？!?；;]+/)
    .map(normalizeText)
    .filter((item) => item !== '');
  const latest = sentences.at(-1) ?? '';
  if (latest === '') return '';
  const safe = sanitizeStatusText(latest);
  if (displayWidth(safe) < REASONING_PREVIEW_MIN_WIDTH) return '';
  return `${REASONING_PREVIEW_PREFIX}${clampDisplayWidth(
    safe,
    STATUS_DETAIL_MAX_WIDTH - displayWidth(REASONING_PREVIEW_PREFIX),
  )}`;
}

function resolveStatusDetail(state) {
  if (state.status === 'waiting-approval') {
    const waitingStep = runningStep(state);
    const target = waitingStep ? formatStatusDetail(waitingStep) : '';
    return target !== '' ? target : mutedDetail(STATUS_DETAIL_HINTS['waiting-approval']);
  }
  if (isWaitingForSubtasks(state)) {
    const active = activeSubtaskDetail(state);
    if (active !== '') return active;
  }
  const running = state.status === 'tool' ? runningStep(state) : null;
  const target = running ? formatStatusDetail(running) : '';
  if (target !== '') return target;
  if (state.status === 'tool') {
    return mutedDetail(running ? STATUS_DETAIL_HINTS.toolRunning : STATUS_DETAIL_HINTS.tool);
  }
  if (state.status === 'answering' || state.status === 'finalizing') {
    return mutedDetail(STATUS_DETAIL_HINTS[state.status]);
  }
  const preview = reasoningPreview(state);
  if (preview !== '') return mutedDetail(preview);
  const hint = STATUS_DETAIL_HINTS[state.status] ?? STATUS_DETAIL_HINTS.thinking;
  return mutedDetail(clampDisplayWidth(hint, STATUS_DETAIL_MAX_WIDTH));
}

function formatStepTarget(step) {
  if (!step?.target) return '';
  const target = step.targetAsCode ? `\`${step.target}\`` : step.target;
  return `${target}${step.targetExtra ? ` ${step.targetExtra}` : ''}`;
}

function stepStatusSuffix(status) {
  if (status === 'failed') return "<font color='red'>失败</font>";
  if (status === 'aborted') return "<font color='grey'>已中断</font>";
  if (status === 'running') return '**进行中**';
  return '';
}

function textTag(content, color) {
  const text = String(content ?? '').replace(/[<>&]/g, (ch) => ({ '<': '＜', '>': '＞', '&': '＆' }[ch]));
  return `<text_tag color='${color}'>${text}</text_tag>`;
}

function visibleSubtasks(state) {
  const subtasks = Array.isArray(state?.subtasks) ? state.subtasks : [];
  const running = subtasks.filter((item) => item.status === 'running');
  const ended = subtasks
    .filter((item) => item.status !== 'running')
    .sort((left, right) => (right.touchedAt ?? 0) - (left.touchedAt ?? 0));
  const shown = new Set([...running, ...ended].slice(0, SUBTASK_VISIBLE_IN_PANEL));
  return subtasks.filter((item) => shown.has(item));
}

function subtaskLine(subtask) {
  const name = safeInline(subtask.name || subtask.id.slice(0, 12), 24);
  const label = safeInline(subtask.label, 24);
  const head = label === '' ? `**${name}**` : `**${name}** · ${label}`;
  if (subtask.status === 'running') {
    const step = subtask.currentStep;
    if (step && step.status === 'running') {
      const icon = toolStyle(step.name).icon;
      if (!step.known) return `- ${head} — ${icon} 正在调用工具`;
      const target = formatStepTarget(step);
      return `- ${head} — ${icon} 正在${stripActionEllipsis(step.action)}${target ? ` ${target}` : ''}`;
    }
    return `- ${head} — 正在处理`;
  }
  if (subtask.status === 'failed') return `- ${head} · <font color='red'>未完成</font>`;
  if (subtask.status === 'aborted') return `- ${head} · <font color='grey'>已中断</font>`;
  return `- ${head} · <font color='grey'>完成</font>`;
}

function buildProgressNoteLines(progressNotes) {
  const shown = progressNotes.slice(-PROCESS_PANEL_VISIBLE_PROGRESS_NOTES);
  const omitted = progressNotes.length - shown.length;
  const lines = [];
  if (omitted > 0) lines.push(`<font color='grey'>另有 ${omitted} 条较早的过程说明已省略</font>`);
  for (const note of shown) lines.push(`- ${clampChars(note.text, PROGRESS_NOTE_EXCERPT_MAX_CHARS)}`);
  return lines;
}

function buildCollapsiblePanel({ elementId, title, expanded = false, elements, nested = false }) {
  const panel = {
    tag: 'collapsible_panel',
    element_id: elementId,
    expanded,
    header: {
      title: { tag: 'markdown', content: title },
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        color: 'grey',
        size: '16px 16px',
      },
      icon_position: 'follow_text',
      icon_expanded_angle: -180,
    },
    vertical_spacing: '4px',
    elements,
  };
  if (nested) panel.margin = '0px 0px 0px 12px';
  return panel;
}

function markdownElement(content) {
  return { tag: 'markdown', content: neutralizeMentions(content) };
}

function formatCompletionTime(ms) {
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function buildCompletionNote(completedAt) {
  const time = formatCompletionTime(completedAt);
  if (time === '') return null;
  return {
    tag: 'div',
    text: {
      tag: 'plain_text',
      content: `完成于 ${time}`,
      text_size: 'notation',
      text_color: 'grey',
      text_align: 'right',
    },
  };
}

function stepSummaryText(steps) {
  const done = steps.filter((step) => step.status === 'done').length;
  const failed = steps.filter((step) => step.status === 'failed').length;
  const running = steps.filter((step) => step.status === 'running').length;
  const parts = [];
  if (done > 0) parts.push(`${done} 步已完成`);
  if (running > 0) parts.push(`${running} 步进行中`);
  if (failed > 0) parts.push(`${failed} 步未成功`);
  return parts.join(' · ');
}

function stepTargetMarkup(step, style) {
  if (step.name === 'skill' && step.target !== '') return textTag(step.target, style.color);
  if (step.target === '') return '';
  const extra = step.targetExtra ? ` ${step.targetExtra}` : '';
  return step.targetAsCode ? formatStepTarget(step) : `${textTag(step.target, style.color)}${extra}`;
}

function stepPill(step) {
  return {
    tag: 'interactive_container',
    width: 'auto',
    background_style: 'default',
    has_border: true,
    corner_radius: '16px',
    padding: '2px 8px 2px 8px',
    direction: 'horizontal',
    vertical_align: 'center',
    // 与参考卡片一致：callback 不带 value，客户端按纯展示处理，点不动且可选字。
    behaviors: [{ type: 'callback' }],
    elements: [{
      tag: 'div',
      width: 'auto',
      icon: { tag: 'standard_icon', token: toolIconToken(step.name), color: 'grey' },
      text: {
        tag: 'plain_text',
        content: neutralizeMentions(step.action),
        text_size: 'normal',
        text_color: 'grey',
        text_align: 'left',
      },
    }],
  };
}

function stepNumberCapsule(number) {
  // 序号与工具名同款胶囊：圆角描边、灰字，不带图标。
  return {
    tag: 'interactive_container',
    width: 'auto',
    background_style: 'default',
    has_border: true,
    corner_radius: '16px',
    padding: '2px 8px 2px 8px',
    direction: 'horizontal',
    vertical_align: 'center',
    behaviors: [{ type: 'callback' }],
    elements: [{
      tag: 'div',
      width: 'auto',
      text: {
        tag: 'plain_text',
        content: neutralizeMentions(String(number)),
        text_size: 'normal',
        text_color: 'grey',
        text_align: 'left',
      },
    }],
  };
}

function stepRowElements(step, number) {
  const style = toolStyle(step.name);
  const elements = [{
    tag: 'column_set',
    horizontal_spacing: '4px',
    horizontal_align: 'left',
    flex_mode: 'none',
    vertical_align: 'center',
    columns: [
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [stepNumberCapsule(number)] },
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [stepPill(step)] },
    ],
  }];
  const parts = [];
  const target = stepTargetMarkup(step, style);
  if (target !== '') parts.push(target);
  const status = stepStatusSuffix(step.status);
  if (status !== '') parts.push(status);
  if (parts.length > 0) {
    elements.push({
      tag: 'markdown',
      content: neutralizeMentions(parts.join(' · ')),
      text_size: 'notation',
    });
  }
  // 固定两行式：第一行是序号胶囊 + 工具名胶囊（同一横向 column_set，无额外间距），第二行目标/状态描述。
  return {
    tag: 'column_set',
    horizontal_spacing: '6px',
    horizontal_align: 'left',
    flex_mode: 'none',
    vertical_align: 'top',
    // 整体右缩进，表明这些步骤属于「工具步骤」面板下的内容。
    margin: '0px 0px 0px 12px',
    columns: [{
      tag: 'column',
      width: 'weighted',
      vertical_align: 'top',
      vertical_spacing: '4px',
      elements,
    }],
  };
}

function stepElements(steps) {
  const elements = [];
  const shown = steps.slice(-PROCESS_PANEL_VISIBLE_STEPS);
  const omitted = steps.length - shown.length;
  if (omitted > 0) {
    elements.push({ tag: 'markdown', content: neutralizeMentions(`<font color='grey'>另有 ${omitted} 步已省略</font>`), text_size: 'notation' });
  }
  for (const [offset, step] of shown.entries()) elements.push(stepRowElements(step, omitted + offset + 1));
  return elements;
}

function subtaskSummaryText(state) {
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const active = activeSubtaskCount(state);
  const ended = Math.max(0, subtaskTotal - active);
  const parts = [];
  if (active > 0) parts.push(`${active} 个进行中`);
  if (ended > 0) parts.push(`${ended} 个已结束`);
  return parts.join('、');
}

function compactSubtaskSummaryText(state) {
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const active = activeSubtaskCount(state);
  const ended = Math.max(0, subtaskTotal - active);
  const parts = [];
  if (active > 0) parts.push(`${active} 进行中`);
  if (ended > 0) parts.push(`${ended} 已结束`);
  return parts.join('、');
}

function subtaskLines(state) {
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const shownSubtasks = visibleSubtasks(state);
  const omittedSubtasks = Math.max(0, subtaskTotal - shownSubtasks.length);
  const lines = [];
  if (omittedSubtasks > 0) lines.push(`<font color='grey'>另有 ${omittedSubtasks} 个子任务已省略</font>`);
  for (const subtask of shownSubtasks) lines.push(subtaskLine(subtask));
  return lines;
}

function buildProcessPanel(state, { final = false, showPerformance = true } = {}) {
  const performance = showPerformance ? buildPerformancePanel(state, { final }) : null;
  const progressNotes = Array.isArray(state.progressNotes) ? state.progressNotes : [];
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const hasNotes = Array.isArray(state.notes) && state.notes.length > 0;
  if (state.steps.length === 0 && subtaskTotal === 0 && progressNotes.length === 0 && !hasNotes && !performance) return null;
  const summary = [];
  const stepsSummary = stepSummaryText(state.steps);
  if (stepsSummary !== '') summary.push(stepsSummary);
  if (subtaskTotal > 0) {
    const subtaskSummary = final ? subtaskSummaryText(state) : compactSubtaskSummaryText(state);
    if (subtaskSummary !== '') summary.push(`子任务 ${subtaskSummary}`);
  }
  if (progressNotes.length > 0) summary.push(`思考 ${progressNotes.length} 条`);
  if (final) {
    const elapsed = formatDuration((state.finishedAt ?? state.now()) - state.startedAt);
    if (elapsed !== '') summary.push(`用时 ${elapsed}`);
  }
  const summaryText = summary.join(final ? ' · ' : '·');
  let headerContent = summaryText === ''
    ? '**执行过程**'
    : `**执行过程** · <font color='grey'>${summaryText}</font>`;
  if (!final && summaryText !== '') {
    const prefix = '执行过程 · ';
    const visible = clampDisplayWidth(`${prefix}${summaryText}`, PROCESS_ENTRY_TITLE_MAX_WIDTH);
    headerContent = `**执行过程** · <font color='grey'>${visible.slice(prefix.length)}</font>`;
  }
  const elements = [];
  if (performance) elements.push(performance);
  if (subtasks.length > 0 || subtaskTotal > 0) {
    const subtaskSummary = subtaskSummaryText(state);
    elements.push(buildCollapsiblePanel({
      elementId: CARDKIT_ELEMENT_IDS.subtasks,
      title: subtaskSummary === '' ? '子任务' : `子任务 · <font color='grey'>${subtaskSummary}</font>`,
      expanded: false,
      elements: [markdownElement(subtaskLines(state).join('\n'))],
      nested: true,
    }));
  }
  if (state.steps.length > 0) {
    const summaryLine = stepSummaryText(state.steps);
    elements.push(buildCollapsiblePanel({
      elementId: CARDKIT_ELEMENT_IDS.steps,
      title: summaryLine === '' ? '工具步骤' : `工具步骤 · <font color='grey'>${summaryLine}</font>`,
      expanded: false,
      elements: stepElements(state.steps),
      nested: true,
    }));
  }
  if (progressNotes.length > 0) {
    elements.push(buildCollapsiblePanel({
      elementId: CARDKIT_ELEMENT_IDS.notes,
      title: `思考过程 · <font color='grey'>${progressNotes.length} 条</font>`,
      expanded: false,
      elements: [markdownElement(buildProgressNoteLines(progressNotes).join('\n'))],
      nested: true,
    }));
  }
  if (hasNotes) {
    elements.push(markdownElement(state.notes.slice(-3).map((note) => `> ${note.slice(0, 240)}`).join('\n')));
  }
  return buildCollapsiblePanel({
    elementId: CARDKIT_ELEMENT_IDS.process,
    title: headerContent,
    expanded: false,
    elements,
  });
}

function buildStatusParts(state) {
  const displayed = state.presentStatus();
  const elapsed = Math.max(0, state.now() - state.startedAt);
  const base = displayed.action;
  // 固定三个点，只移动加粗位置，保证后续命令文字的水平位置不随动画跳动。
  const lit = 1 + (Math.floor(elapsed / 700) % 3);
  const pulse = lit === 3
    ? `**${base}···**`
    : `**${base}${'·'.repeat(lit)}**<font color='grey'>${'·'.repeat(3 - lit)}</font>`;
  const done = state.steps.filter((step) => step.status === 'done').length;
  const meta = [];
  if (done > 0) meta.push(`已完成 ${done} 步`);
  meta.push(`已用时 ${formatElapsed(elapsed)}`);
  return {
    action: pulse,
    detail: displayed.detail,
    meta: `<font color='grey'>${meta.join(' · ')}</font>`,
  };
}

function buildStatusElements({
  action,
  detail = '',
  meta = '',
  spinnerImageKey = '',
  markdownId = null,
  detailId = null,
  metaId = null,
}) {
  const elements = [];
  const markdown = { tag: 'markdown', content: action };
  if (typeof markdownId === 'string' && markdownId !== '') markdown.element_id = markdownId;
  const imageKey = typeof spinnerImageKey === 'string' ? spinnerImageKey.trim() : '';
  if (imageKey === '') {
    elements.push(markdown);
  } else {
    elements.push({
      tag: 'column_set',
      element_id: 'status_row',
      horizontal_spacing: '4px',
      columns: [
        {
          tag: 'column',
          element_id: 'spinner_col',
          width: 'auto',
          vertical_align: 'center',
          elements: [{
            tag: 'img',
            element_id: 'spinner',
            img_key: imageKey,
            alt: { tag: 'plain_text', content: '' },
            size: '16px 16px',
            scale_type: 'crop_center',
            transparent: true,
            preview: false,
          }],
        },
        {
          tag: 'column',
          element_id: 'status_col',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [markdown],
        },
      ],
    });
  }
  if (typeof detail === 'string' && detail !== '') {
    const detailElement = { tag: 'markdown', content: detail };
    if (typeof detailId === 'string' && detailId !== '') detailElement.element_id = detailId;
    elements.push(detailElement);
  }
  if (typeof meta === 'string' && meta !== '') {
    const metaElement = { tag: 'markdown', content: meta };
    if (typeof metaId === 'string' && metaId !== '') metaElement.element_id = metaId;
    elements.push(metaElement);
  }
  return elements;
}

function initialStatusElements({ spinnerImageKey = '', markdownId = null, detailId = null, metaId = null } = {}) {
  return buildStatusElements({
    action: `**${THINKING_TEXT}**`,
    detail: mutedDetail(STATUS_DETAIL_HINTS.thinking),
    meta: "<font color='grey'>已用时 0 秒</font>",
    spinnerImageKey,
    markdownId,
    detailId,
    metaId,
  });
}

function buildRecentNoteExcerpt(state) {
  const note = normalizeText(state?.recentNote ?? '');
  if (note === '') return '';
  const excerpt = clampDisplayWidth(sanitizeStatusText(note), RECENT_NOTE_EXCERPT_MAX_WIDTH);
  return mutedDetail(`最近说明：${excerpt}`);
}

function buildDenialNotice(state) {
  const denials = Array.isArray(state?.denials) ? state.denials : [];
  if (denials.length === 0) return null;
  const lines = denials.slice(-3).map((item) => (
    `- 工具 \`${safeInline(item.name, 60)}\` 未执行：${safeInline(item.reason || '未在授权范围内', 160)}`
  ));
  return { tag: 'markdown', content: neutralizeMentions(`**已拒绝的工具调用**\n${lines.join('\n')}`) };
}

function buildOutcomeCard({ label, colleagueLabel, state, template, notice }) {
  const elements = [];
  const panel = state ? buildProcessPanel(state, { final: true, showPerformance: false }) : null;
  if (panel) {
    elements.push(panel);
    elements.push({ tag: 'hr' });
  }
  const denial = buildDenialNotice(state);
  if (denial) elements.push(denial);
  elements.push({ tag: 'markdown', content: notice });
  const title = label || state?.sessionTitle || state?.label || '';
  const colleague = colleagueLabel || state?.label || '';
  return buildCardWithElements({ label: title, subtitle: colleagueSubtitle(title, colleague), elements, template });
}

export function buildProgressCard({ label, state, colleagueLabel = '', spinnerImageKey = '' }) {
  const title = label || state.sessionTitle || state.label || '';
  const colleague = colleagueLabel || state.label || '';
  const elements = [];
  const panel = buildProcessPanel(state);
  if (panel) elements.push(panel);
  elements.push(...buildStatusElements({ ...buildStatusParts(state), spinnerImageKey }));
  const current = state.currentText.trim();
  if (current !== '') {
    elements.push({ tag: 'markdown', content: neutralizeMentions(truncateForCard(current, 3500)) });
  } else {
    const excerpt = buildRecentNoteExcerpt(state);
    if (excerpt !== '') elements.push(markdownElement(excerpt));
  }
  return buildCardWithElements({
    label: title,
    subtitle: colleagueSubtitle(title, colleague),
    elements,
    template: state.status === 'waiting-approval' ? 'orange' : 'wathet',
  });
}

function buildCardKitCard({ label, elements, template = 'blue', subtitle = '', streaming = true }) {
  const card = buildCardWithElements({ label, elements, template, subtitle });
  card.config = streaming
    ? { update_multi: true, streaming_mode: true, streaming_config: CARDKIT_STREAMING_CONFIG }
    : { update_multi: true };
  return card;
}

export function buildCardKitThinkingCard({ label, spinnerImageKey = '' }) {
  return buildCardKitCard({
    label,
    subtitle: '正在处理',
    template: 'wathet',
    elements: initialStatusElements({
      spinnerImageKey,
      markdownId: CARDKIT_ELEMENT_IDS.status,
      detailId: CARDKIT_ELEMENT_IDS.statusDetail,
      metaId: CARDKIT_ELEMENT_IDS.statusMeta,
    }),
  });
}

export function buildCardKitQueuedCard({ label, hint = '', elapsedMs = null }) {
  return buildCardKitCard({
    label,
    subtitle: QUEUED_TEXT,
    template: 'wathet',
    elements: [{
      tag: 'markdown',
      element_id: CARDKIT_ELEMENT_IDS.status,
      content: queuedCardContent(hint, elapsedMs),
    }],
  });
}

export function buildCardKitProgressCard({ label, state, colleagueLabel = '', spinnerImageKey = '' }) {
  const title = label || state.sessionTitle || state.label || '';
  const colleague = colleagueLabel || state.label || '';
  const elements = [];
  const panel = buildProcessPanel(state);
  if (panel) elements.push(panel);
  elements.push(...buildStatusElements({
    ...buildStatusParts(state),
    spinnerImageKey,
    markdownId: CARDKIT_ELEMENT_IDS.status,
    detailId: CARDKIT_ELEMENT_IDS.statusDetail,
    metaId: CARDKIT_ELEMENT_IDS.statusMeta,
  }));
  const current = state.currentText.trim();
  if (current !== '') {
    elements.push({
      tag: 'markdown',
      element_id: CARDKIT_ELEMENT_IDS.answer,
      content: neutralizeMentions(truncateForCard(current, 3500)),
    });
  } else {
    const excerpt = buildRecentNoteExcerpt(state);
    if (excerpt !== '') elements.push(markdownElement(excerpt));
  }
  return buildCardKitCard({
    label: title,
    subtitle: colleagueSubtitle(title, colleague),
    template: state.status === 'waiting-approval' ? 'orange' : 'wathet',
    elements,
  });
}

export function buildFinalCard({ label, state, text, colleagueLabel = '', completedAt = null }) {
  const elements = [];
  const panel = state ? buildProcessPanel(state, { final: true }) : null;
  if (panel) {
    elements.push(panel);
    elements.push({ tag: 'hr' });
  }
  const body = preserveValidatedMentions(String(text ?? '').trim());
  elements.push({ tag: 'markdown', content: body === '' ? '…' : body });
  const denial = buildDenialNotice(state);
  if (denial) elements.push(denial);
  const completionNote = buildCompletionNote(completedAt);
  if (completionNote) elements.push(completionNote);
  const title = label || state?.sessionTitle || state?.label || '';
  const colleague = colleagueLabel || state?.label || '';
  return buildCardWithElements({
    label: title,
    subtitle: colleagueSubtitle(title, colleague),
    elements,
    template: 'blue',
  });
}

export function buildContinuationCard({ label, text, colleagueLabel = '', index, total }) {
  const body = preserveValidatedMentions(String(text ?? '').trim());
  const title = label || '';
  const colleague = colleagueSubtitle(title, colleagueLabel);
  const continuation = `续 ${index + 1}/${total}`;
  const subtitle = colleague === '' ? continuation : `${colleague} · ${continuation}`;
  return buildCardWithElements({
    label: title,
    subtitle,
    elements: [{ tag: 'markdown', content: body === '' ? '…' : body }],
    template: 'blue',
  });
}

function safeInline(value, max = 300) {
  return neutralizeMentions(String(value ?? '').replace(/`/g, '｀').replace(/\s+/g, ' ').trim()).slice(0, max);
}

const MENTION_OPEN_ID = /^ou_[A-Za-z0-9_]+$/;

function mentionMarkup(value) {
  const id = String(value ?? '').trim();
  return MENTION_OPEN_ID.test(id) ? `<at id=${id}></at>` : '';
}

function formatRequesterForCard(requester, requesterId) {
  const mention = mentionMarkup(requesterId) || mentionMarkup(requester);
  if (mention !== '') return mention;
  return safeInline(requester || '未知', 80);
}

function formatActorForCard(value, fallback = '未知') {
  const mention = mentionMarkup(value);
  if (mention !== '') return mention;
  return safeInline(value || fallback, 80);
}

function formatPeopleForCard(people, max = 400) {
  const parts = [];
  for (const person of Array.isArray(people) ? people : []) {
    const id = String(person?.id ?? '').trim();
    const name = String(person?.name ?? '').trim();
    const role = roleLabel(person?.role);
    const mention = mentionMarkup(id);
    const who = mention !== '' ? mention : safeInline(name !== '' && name !== id ? name : id, 60);
    const label = [who, role].filter((part) => part !== '').join(' ');
    if (label !== '') parts.push(label);
  }
  const chars = [...parts.join('、')];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function formatClock(ms) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '未知时间';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const APPROVAL_TEMPLATES = Object.freeze({
  pending: 'orange',
  approved: 'green',
  rejected: 'red',
  expired: 'grey',
  cancelled: 'grey',
});

const APPROVAL_STATUS_TEXT = Object.freeze({
  approved: '已批准（仅本次有效）',
  rejected: '已拒绝',
  expired: '已过期，未执行',
  cancelled: '已取消',
});

export function buildApprovalCard({
  label,
  requester = '',
  requesterId = '',
  toolName = '',
  summary = '',
  reason = '',
  code = '',
  expiresAt = 0,
  status = 'pending',
  decidedBy = null,
  approvalId = '',
  authorizedPeople = [],
  adminsOnly = false,
}) {
  const colleagueLabel = safeInline(label || 'AI 同事', 60);
  const lines = [
    `**同事**：${colleagueLabel}`,
    `**请求人**：${formatRequesterForCard(requester, requesterId)}`,
    `**工具**：\`${safeInline(toolName || '未知工具', 60)}\``,
    `**操作**：${safeInline(redactSensitiveText(summary || '（无参数摘要）').text, 320)}`,
  ];
  if (adminsOnly) lines.push('**审批类型**：敏感外发（仅管理员可审批）');
  if (reason) lines.push(`**原因**：${safeInline(redactSensitiveText(reason).text, 200)}`);
  if (status === 'pending' && Array.isArray(authorizedPeople) && authorizedPeople.length > 0) {
    lines.push(`**可操作人**：${formatPeopleForCard(authorizedPeople)}`);
  }
  if (status === 'pending') {
    lines.push(`**审批码**：**${safeInline(code, 12)}**（${formatClock(expiresAt)} 前有效，仅本次有效）`);
  }
  const elements = [{ tag: 'markdown', content: lines.join('\n') }];
  if (status === 'pending') {
    elements.push(
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '批准一次' },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { action: 'approve_tool', approvalId, decision: 'allow' } }],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '拒绝' },
        type: 'default',
        behaviors: [{ type: 'callback', value: { action: 'deny_tool', approvalId, decision: 'deny' } }],
      },
      {
        tag: 'markdown',
        content: adminsOnly
          ? `仅管理员可操作，其他成员无权限。若按钮无法点击，请在本对话回复：批准 ${safeInline(code, 12)} 或 拒绝 ${safeInline(code, 12)}。`
          : `仅管理员和本次触发消息的发送者可操作。若按钮无法点击，请在本对话回复：批准 ${safeInline(code, 12)} 或 拒绝 ${safeInline(code, 12)}。`,
      },
    );
  } else {
    const statusLine = APPROVAL_STATUS_TEXT[status] ?? '已结束';
    elements.push({
      tag: 'markdown',
      content: `**状态**：${statusLine}${decidedBy ? `\n**操作者**：${formatActorForCard(decidedBy)}` : ''}`,
    });
  }
  return buildCardWithElements({
    label: colleagueLabel,
    elements,
    template: APPROVAL_TEMPLATES[status] ?? 'orange',
  });
}

const QUESTION_TEMPLATES = Object.freeze({
  pending: 'orange',
  answered: 'green',
  cancelled: 'grey',
  expired: 'grey',
});

const QUESTION_STATUS_TEXT = Object.freeze({
  answered: '已回答',
  cancelled: '已取消',
  expired: '已超时',
});

function answerText(answer, question = null) {
  const selected = Array.isArray(answer?.selected) ? answer.selected.filter((item) => typeof item === 'string' && item !== '') : [];
  const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : '';
  const labels = new Map(
    (Array.isArray(question?.options) ? question.options : [])
      .map((option) => [option.label, option.displayLabel ?? option.label]),
  );
  const parts = [];
  if (selected.length > 0) parts.push(selected.map((label) => labels.get(label) ?? label).join('、'));
  if (custom !== '') parts.push(custom);
  return parts.join('；');
}

const QUESTION_FORM_NAME = 'question_form';
const QUESTION_FORM_FIELD_PREFIX = 'q_';

export function questionFormFieldName(questionIndex) {
  return `${QUESTION_FORM_FIELD_PREFIX}${questionIndex}`;
}

function questionPromptLines(question, questionIndex, { current = '', multiSelectHint = false } = {}) {
  const lines = [`**问题 ${questionIndex + 1}**：${safeInline(question.displayQuestion ?? question.question, 300)}`];
  const detail = question.displayDetail ?? question.detail;
  if (detail) lines.push(`> ${safeInline(detail, 300)}`);
  for (const option of question.options ?? []) {
    if (typeof option.description === 'string' && option.description.trim() !== '') {
      lines.push(`<font color='grey'>${safeInline(option.displayLabel ?? option.label, 40)}：${safeInline(option.description, 120)}</font>`);
    }
  }
  if (question.kind === 'approval' && (question.options ?? []).some((option) => option.label === 'Always allow' || option.label === 'Always deny')) {
    lines.push("<font color='grey'>「始终允许/始终拒绝」会保存为持久授权，可在 DSH 插件设置中管理。</font>");
  }
  if (current !== '') lines.push(`<font color='grey'>当前回答：${safeInline(current, 200)}</font>`);
  if (multiSelectHint && question.multiSelect === true && (question.options?.length ?? 0) > 0) {
    lines.push("<font color='grey'>可多选，选完后点击“提交回答”。</font>");
  }
  return lines;
}

function buildQuestionFormField(question, questionIndex, questionId) {
  const options = (Array.isArray(question.options) ? question.options : []).map((option, optionIndex) => ({
    text: { tag: 'plain_text', content: safeInline(option.displayLabel ?? option.label, 40) },
    value: String(optionIndex),
  }));
  return {
    tag: question.multiSelect === true ? 'multi_select_static' : 'select_static',
    name: questionFormFieldName(questionIndex),
    required: true,
    width: 'fill',
    placeholder: { tag: 'plain_text', content: question.multiSelect === true ? '请选择（可多选）' : '请选择' },
    options,
    behaviors: [{ type: 'callback', value: { action: 'form_field', questionId } }],
  };
}

function buildQuestionForm(questions, questionId) {
  const elements = [];
  questions.forEach((question, questionIndex) => {
    elements.push({
      tag: 'markdown',
      content: questionPromptLines(question, questionIndex, { multiSelectHint: true }).join('\n'),
    });
    elements.push(buildQuestionFormField(question, questionIndex, questionId));
  });
  elements.push({
    tag: 'button',
    text: { tag: 'plain_text', content: '提交回答' },
    type: 'primary',
    form_action_type: 'submit',
    name: 'submit_question',
    behaviors: [{ type: 'callback', value: { action: 'submit_question_form', questionId } }],
  });
  return { tag: 'form', name: QUESTION_FORM_NAME, elements };
}

export function buildQuestionCard({
  label,
  requester = '',
  requesterId = '',
  code = '',
  questions = [],
  answers = [],
  authorizedPeople = [],
  status = 'pending',
  answeredBy = null,
  questionId = '',
}) {
  const colleagueLabel = safeInline(label || 'AI 同事', 60);
  const answerById = new Map(
    (Array.isArray(answers) ? answers : [])
      .filter((item) => item && typeof item.id === 'string')
      .map((item) => [item.id, item]),
  );
  const isApproval = questions.some((question) => question?.kind === 'approval');
  const isNotice = questions.length === 1 && questions[0]?.kind === 'notice';
  const elements = [];
  const headerLines = [
    `**同事**：${colleagueLabel}`,
    `**请求人**：${formatRequesterForCard(requester, requesterId)}`,
  ];
  if (isApproval) headerLines.push('**类型**：需要审批（批准后才会继续执行）');
  else if (isNotice) headerLines.push('**类型**：自动电脑操作说明');
  if (status === 'pending') headerLines.push(`**回答码**：**${safeInline(code, 12)}**`);
  elements.push({ tag: 'markdown', content: headerLines.join('\n') });

  const useForm = status === 'pending'
    && questions.length > 0
    && questions.every((question) => Array.isArray(question.options) && question.options.length > 0)
    && (questions.length > 1 || questions.some((question) => question.multiSelect === true));
  const needsSubmit = !useForm && status === 'pending' && questions.some((question) => question.multiSelect === true);
  if (useForm) {
    elements.push(buildQuestionForm(questions, questionId));
  } else {
    questions.forEach((question, questionIndex) => {
      const answer = answerById.get(question.id) ?? null;
      const selected = new Set(Array.isArray(answer?.selected) ? answer.selected : []);
      const lines = questionPromptLines(question, questionIndex, {
        current: answerText(answer, question),
        multiSelectHint: true,
      });
      elements.push({ tag: 'markdown', content: lines.join('\n') });

      if (status !== 'pending' || !Array.isArray(question.options) || question.options.length === 0) return;
      question.options.forEach((option, optionIndex) => {
        const isSelected = selected.has(option.label);
        elements.push({
          tag: 'button',
          text: { tag: 'plain_text', content: `${isSelected ? '✓ ' : ''}${safeInline(option.displayLabel ?? option.label, 30)}` },
          type: isSelected ? 'primary' : 'default',
          behaviors: [{
            type: 'callback',
            value: {
              action: 'answer_question',
              questionId,
              questionIndex,
              optionIndex,
            },
          }],
        });
      });
    });
  }

  if (status === 'pending') {
    if (needsSubmit) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '提交回答' },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { action: 'submit_question', questionId } }],
      });
    }
    if (Array.isArray(authorizedPeople) && authorizedPeople.length > 0) {
      elements.push({
        tag: 'markdown',
        content: `**可操作人**：${formatPeopleForCard(authorizedPeople)}`,
      });
    }
    const multiple = questions.length > 1;
    elements.push({
      tag: 'markdown',
      content: `仅管理员和本次触发消息的发送者可操作。也可在本对话回复：回答 ${safeInline(code, 12)} <答案>${multiple ? '（多个问题用 1=答案 2=答案）' : ''}。`,
    });
  } else {
    const statusText = QUESTION_STATUS_TEXT[status] ?? '已结束';
    const lines = [`**状态**：${statusText}`];
    if (answeredBy) lines.push(`**操作者**：${formatActorForCard(answeredBy)}`);
    if (status === 'answered') {
      questions.forEach((question, questionIndex) => {
        const text = answerText(answerById.get(question.id), question);
        lines.push(`**问题 ${questionIndex + 1}**：${safeInline(text || '未回答', 240)}`);
      });
    }
    elements.push({ tag: 'markdown', content: lines.join('\n') });
  }

  return buildCardWithElements({
    label: colleagueLabel,
    subtitle: status === 'pending'
      ? (isApproval ? '需要你审批' : (isNotice ? '电脑操作说明' : '需要你回答'))
      : (QUESTION_STATUS_TEXT[status] ?? ''),
    elements,
    template: QUESTION_TEMPLATES[status] ?? 'orange',
  });
}

const ATTACHMENT_REVIEW_STATES = Object.freeze({
  checking: {
    title: '正在检查附件',
    detail: '正在检查附件是否包含敏感信息，可能需要一点时间；检查通过后会随回复发出。',
    subtitle: '附件检查中',
    template: 'wathet',
  },
  passed: {
    title: '附件检查通过',
    detail: '检查通过，附件会在本轮回复后发出。',
    subtitle: '附件检查通过',
    template: 'green',
  },
  approval: {
    title: '附件需要管理员确认',
    detail: '检查发现需要管理员确认的内容，已转交管理员审批；批准后会随回复发出。',
    subtitle: '等待管理员确认',
    template: 'orange',
  },
  sent: {
    title: '附件已发出',
    detail: '附件已检查通过，并随本轮回复发出。',
    subtitle: '附件已发出',
    template: 'green',
  },
  failed: {
    title: '附件未发送',
    detail: '附件检查未通过或本轮未发送该附件。',
    subtitle: '附件未发送',
    template: 'grey',
  },
});

export function buildAttachmentReviewCard({ label, fileName = '', status = 'checking', reviewId = '' } = {}) {
  const colleagueLabel = safeInline(label || 'AI 同事', 60);
  const name = safeInline(fileName || '未命名文件', 120);
  const state = ATTACHMENT_REVIEW_STATES[status] ?? ATTACHMENT_REVIEW_STATES.checking;
  const elements = [{
    tag: 'markdown',
    content: `**${state.title}**：「${name}」\n<font color='grey'>${state.detail}</font>`,
  }];
  if (status === 'checking' && typeof reviewId === 'string' && reviewId !== '') {
    elements.push(
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '管理员确认可发送' },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { action: 'approve_attachment_review', reviewId } }],
      },
      {
        tag: 'markdown',
        content: '仅管理员可操作；其他成员点击会提示无权限。',
      },
    );
  }
  return buildCardWithElements({
    label: colleagueLabel,
    subtitle: state.subtitle,
    elements,
    template: state.template,
  });
}
