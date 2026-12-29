import { formatPerson } from './interaction-auth.js';
import { redactSensitiveText } from './outbound-policy.js';

export const THINKING_TEXT = '正在处理…';
export const FAILURE_TEXT = '抱歉，这次没能生成回复，请稍后再试。';
export const CANCELLED_TEXT = '已取消这次回复。';
export const INTERRUPTED_TEXT = '插件正在重载或服务重启，这次回复被中断；请稍后重新发送。';
export const INTERRUPTED_BY_USER_TEXT = '已按你的要求中断这次回复，接下来按新消息继续。';
export const CARDKIT_ELEMENT_IDS = Object.freeze({
  status: 'status',
  process: 'process_panel',
  thinking: 'thinking_panel',
  answer: 'answer',
});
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
const STATUS_SHORT_LABELS = Object.freeze({
  thinking: '正在处理',
  answering: '正在整理回答',
  tool: '正在调用工具',
  'waiting-approval': '等待审批',
  finalizing: '正在整理回答',
});
const TOOL_ACTIONS = Object.freeze({
  read: '读取',
  write: '写入',
  edit: '修改',
  apply_patch: '修改',
  glob: '查找文件',
  grep: '搜索内容',
  pwsh: '运行命令',
  bash: '运行命令',
  web_search: '联网搜索',
  skill: '加载技能',
  colleague_switch_workspace: '切换工作区',
  colleague_send_attachment: '发送附件',
  colleague_request_sensitive_share: '申请敏感信息分享',
  colleague_memory_search: '检索记忆',
  colleague_history_search: '检索历史消息',
  colleague_memory_save: '记录记忆',
  colleague_memory_forget: '删除记忆',
  ask_user_question: '向你提问',
  cua_run_code: '操作电脑',
  cua: '操作电脑',
  subagent: '委派子任务',
  subagent_fork: '委派子任务',
  send_message: '给子任务发消息',
  wait_agent: '等待子任务',
  list_agents: '查看子任务',
  interrupt_agent: '中断子任务',
  list_subagent_models: '查看子任务模型',
  team_task_create: '新建子任务',
  team_task_list: '查看任务板',
  team_task_get: '查看子任务',
  team_task_update: '更新子任务',
});
const TOOL_TARGET_FIELDS = Object.freeze({
  read: ['file_path', 'path'],
  write: ['file_path', 'path'],
  edit: ['file_path', 'path'],
  glob: ['pattern', 'path'],
  grep: ['pattern', 'query'],
  // 命令参数通常很长且会被截断，优先展示模型生成的简述说明。
  pwsh: ['description', 'command'],
  bash: ['description', 'command'],
  web_search: ['query'],
  skill: ['name'],
  colleague_switch_workspace: ['workspace', 'subdir'],
  colleague_send_attachment: ['path'],
  colleague_memory_search: ['query'],
  colleague_history_search: ['query'],
  colleague_memory_save: ['content'],
  colleague_memory_forget: ['id'],
  cua_run_code: ['description'],
  cua: ['description'],
  subagent: ['name', 'description'],
  subagent_fork: ['name', 'description'],
  send_message: ['agent'],
  interrupt_agent: ['agent'],
  team_task_create: ['subject'],
  team_task_get: ['task_id'],
  team_task_update: ['task_id', 'subject'],
});
const PATH_TARGET_FIELDS = new Set(['file_path', 'path', 'subdir']);
const TOOL_TARGET_MAX_CHARS = 28;
const PROCESS_PANEL_VISIBLE_STEPS = 20;
const PROCESS_PANEL_VISIBLE_PROGRESS_NOTES = 6;
const PROGRESS_NOTE_STORED_MAX_CHARS = 2000;
const PROGRESS_NOTE_EXCERPT_MAX_CHARS = 300;
// 卡片 JSON 与可读性都有限：保留完整任务总数，只展示少量子任务的最新状态。
const SUBTASK_VISIBLE_IN_PANEL = 4;
const SUBTASK_LIST_LIMIT = 12;
const SUBTASK_STEP_HISTORY = 6;
const WAIT_SUBTASK_TOOL_NAMES = new Set(['wait_agent']);
const TEAM_TASK_ACTION_LABELS = Object.freeze({
  claim: '认领',
  release: '释放',
  edit: '编辑',
  set_dependencies: '设置依赖',
  complete: '完成',
  reopen: '重开',
  reassign: '改派',
  delete: '删除',
});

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
    elements: [buildStatusRow({ content: `**${THINKING_TEXT}**`, spinnerImageKey })],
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

export function buildInterruptedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: INTERRUPTED_TEXT });
}

export function buildInterruptedByUserCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: INTERRUPTED_BY_USER_TEXT });
}

function sanitizeToolName(name) {
  const value = String(name ?? '').replace(/[`\n\r]/g, ' ').trim().slice(0, 60);
  return value === '' ? '工具' : value;
}

function redactToolTarget(text) {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:t|sk|pk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9._-]{8,}\b/gi, '[已隐藏]')
    .replace(/(--?(?:token|secret|password|passwd|api[_-]?key))(?:\s+|=)(\S+)/gi, '$1 [已隐藏]')
    .replace(/\b(token|secret|password|passwd|api[_-]?key)\b\s*[=:]\s*("[^"]*"|'[^']*'|\S+)/gi, '$1=[已隐藏]');
}

function sanitizeToolTarget(value, { path = false } = {}) {
  let text = String(value ?? '').split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? '';
  if (text === '') return '';
  text = redactToolTarget(text).replace(/`/g, '｀').replace(/\s+/g, ' ').trim();
  if (path) {
    const parts = text.split(/[\\/]+/).filter((part) => part !== '');
    if (parts.length > 0) text = parts.at(-1);
  }
  const chars = Array.from(text);
  if (chars.length > TOOL_TARGET_MAX_CHARS) text = `${chars.slice(0, TOOL_TARGET_MAX_CHARS).join('')}…`;
  return text;
}

function parseToolTarget(name, rawArguments) {
  let args = rawArguments;
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (trimmed === '') return null;
    try {
      args = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  if (name === 'team_task_update') {
    const taskId = typeof args.task_id === 'string' ? sanitizeToolTarget(args.task_id) : '';
    if (taskId === '') return null;
    const action = typeof args.action === 'string' ? (TEAM_TASK_ACTION_LABELS[args.action] ?? sanitizeToolTarget(args.action)) : '';
    return { target: taskId, extra: action === '' ? '' : `（${action}）` };
  }
  if (name === 'wait_agent' || name === 'list_agents') return null;
  if (name === 'apply_patch') {
    const patch = typeof args.input === 'string' ? args.input : (typeof args.patch === 'string' ? args.patch : '');
    const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
      .map((match) => sanitizeToolTarget(match[1], { path: true }))
      .filter((file) => file !== '');
    if (files.length > 0) {
      return { target: files[0], extra: files.length > 1 ? `等 ${files.length} 个文件` : '' };
    }
  }
  for (const field of TOOL_TARGET_FIELDS[name] ?? []) {
    const value = args[field];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const target = sanitizeToolTarget(value, { path: PATH_TARGET_FIELDS.has(field) });
    if (target !== '') return { target, extra: '' };
  }
  return null;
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
    this.subtasks = [];
    this.subtaskTotal = 0;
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
        this.#recomputeStatus();
        break;
      case 'text-delta':
        if (this.suppressText) break;
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        if (typeof event.delta === 'string' && event.delta !== '') {
          this.currentText += event.delta;
          if (this.waiting === 0) this.status = 'answering';
        }
        break;
      case 'tool-call-streaming': {
        const step = this.#stepOf(event);
        if (this.currentText.trim() !== '') this.#keepDraftProgressNote(this.currentText, step);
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
          if (text.trim() !== '') this.#foldProgressNote(text, step);
          this.currentText = '';
          this.suppressText = true;
          this.status = this.waiting > 0 ? 'waiting-approval' : 'tool';
        } else if (typeof event.text === 'string' && event.text.trim() !== '') {
          this.currentText = event.text;
          this.suppressText = false;
          if (this.waiting === 0) this.status = 'finalizing';
        }
        break;
      }
      case 'tool-call': {
        const callId = typeof event.callId === 'string' ? event.callId : '';
        const name = sanitizeToolName(event.name);
        const target = parseToolTarget(name, event.arguments);
        this.suppressText = true;
        this.steps.push({
          callId,
          name,
          action: TOOL_ACTIONS[name] ?? `工具 \`${name}\``,
          known: Boolean(TOOL_ACTIONS[name]),
          target: target?.target ?? '',
          targetExtra: target?.extra ?? '',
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
        if (this.waiting === 0 && this.status !== 'tool') this.status = 'finalizing';
        break;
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
        const target = parseToolTarget(name, event.arguments);
        const step = {
          callId: typeof event.callId === 'string' ? event.callId : '',
          name,
          action: TOOL_ACTIONS[name] ?? `工具 \`${name}\``,
          known: Boolean(TOOL_ACTIONS[name]),
          target: target?.target ?? '',
          targetExtra: target?.extra ?? '',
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
    if (step?.known) return `正在${step.action}…`;
    if (step) return STATUS_LABELS.tool;
  }
  return STATUS_LABELS[state.status] ?? STATUS_LABELS.thinking;
}

function currentStatusShort(state) {
  if (isWaitingForSubtasks(state)) return '等待子任务';
  if (state.status === 'tool') {
    const step = runningStep(state);
    if (step?.known) return `正在${step.action}`;
    return STATUS_SHORT_LABELS.tool;
  }
  return STATUS_SHORT_LABELS[state.status] ?? STATUS_SHORT_LABELS.thinking;
}

function statusMarkup(status) {
  if (status === 'failed') return "<font color='red'>失败</font>";
  if (status === 'done') return "<font color='grey'>完成</font>";
  if (status === 'aborted') return "<font color='grey'>已中断</font>";
  return '**进行中**';
}

function visibleSubtasks(state) {
  const subtasks = Array.isArray(state?.subtasks) ? state.subtasks : [];
  const running = subtasks.filter((item) => item.status === 'running');
  const ended = subtasks
    .filter((item) => item.status !== 'running')
    .sort((left, right) => (right.touchedAt ?? 0) - (left.touchedAt ?? 0));
  return [...running, ...ended].slice(0, SUBTASK_VISIBLE_IN_PANEL);
}

function subtaskLine(subtask) {
  const name = safeInline(subtask.name || subtask.id.slice(0, 12), 24);
  const label = safeInline(subtask.label, 24);
  const head = label === '' ? `\`${name}\`` : `\`${name}\` ${label}`;
  if (subtask.status === 'running') {
    const step = subtask.currentStep;
    if (step && step.status === 'running') {
      if (!step.known) return `- ${head} · 正在调用工具 · **进行中**`;
      const target = step.target ? ` \`${step.target}\`${step.targetExtra ? ` ${step.targetExtra}` : ''}` : '';
      return `- ${head} · 正在${step.action}${target} · **进行中**`;
    }
    return `- ${head} · 正在处理 · **进行中**`;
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

function buildCollapsibleProcessPanel({ elementId, title, expanded = false, content }) {
  return {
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
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '4px',
    padding: '8px 8px 8px 8px',
    elements: [{ tag: 'markdown', content: neutralizeMentions(content) }],
  };
}

function buildProgressNotesPanel(state) {
  const progressNotes = Array.isArray(state?.progressNotes) ? state.progressNotes : [];
  if (progressNotes.length === 0) return null;
  return buildCollapsibleProcessPanel({
    elementId: CARDKIT_ELEMENT_IDS.thinking,
    title: `**思考过程** · <font color='grey'>${progressNotes.length} 条</font>`,
    expanded: true,
    content: buildProgressNoteLines(progressNotes).join('\n'),
  });
}

function buildProcessPanel(state, { final = false } = {}) {
  const progressNotes = Array.isArray(state.progressNotes) ? state.progressNotes : [];
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const includesProgressNotes = final && progressNotes.length > 0;
  if (state.steps.length === 0 && subtasks.length === 0 && state.notes.length === 0 && !includesProgressNotes) return null;
  const done = state.steps.filter((step) => step.status === 'done').length;
  const failed = state.steps.filter((step) => step.status === 'failed').length;
  const running = state.steps.filter((step) => step.status === 'running').length;
  const summary = [];
  if (done > 0) summary.push(`${done} 步已完成`);
  if (running > 0) summary.push(`${running} 步进行中`);
  if (failed > 0) summary.push(`${failed} 步未成功`);
  if (subtaskTotal > 0) {
    const active = activeSubtaskCount(state);
    const ended = Math.max(0, subtaskTotal - active);
    const parts = [];
    if (active > 0) parts.push(`${active} 个进行中`);
    if (ended > 0) parts.push(`${ended} 个已结束`);
    if (parts.length > 0) summary.push(`子任务 ${parts.join('、')}`);
  }
  if (includesProgressNotes) summary.push(`思考 ${progressNotes.length} 条`);
  if (final) {
    const elapsed = formatDuration((state.finishedAt ?? state.now()) - state.startedAt);
    if (elapsed !== '') summary.push(`用时 ${elapsed}`);
  }
  const summaryText = summary.join(' · ');
  const headerContent = summaryText === ''
    ? '**执行过程**'
    : `**执行过程** · <font color='grey'>${summaryText}</font>`;
  const lines = [];
  if (subtasks.length > 0) {
    lines.push('**子任务**');
    const shownSubtasks = visibleSubtasks(state);
    const omittedSubtasks = Math.max(0, subtaskTotal - shownSubtasks.length);
    if (omittedSubtasks > 0) lines.push(`<font color='grey'>另有 ${omittedSubtasks} 个子任务已省略</font>`);
    for (const subtask of shownSubtasks) lines.push(subtaskLine(subtask));
    if (state.steps.length > 0 || includesProgressNotes) lines.push('');
  }
  const hasBothSections = includesProgressNotes && state.steps.length > 0;
  if (hasBothSections || (subtasks.length > 0 && state.steps.length > 0)) lines.push('**工具步骤**');
  const shown = state.steps.slice(-PROCESS_PANEL_VISIBLE_STEPS);
  const omitted = state.steps.length - shown.length;
  if (omitted > 0) lines.push(`<font color='grey'>另有 ${omitted} 步已省略</font>`);
  for (const step of shown) {
    const target = step.target ? ` \`${step.target}\`${step.targetExtra ? ` ${step.targetExtra}` : ''}` : '';
    lines.push(`- ${step.action}${target} · ${statusMarkup(step.status)}`);
  }
  if (includesProgressNotes) {
    if (hasBothSections) lines.push('');
    lines.push('**思考过程**');
    for (const line of buildProgressNoteLines(progressNotes)) lines.push(line);
  }
  for (const note of state.notes.slice(-3)) {
    lines.push(`> ${note.slice(0, 240)}`);
  }
  return buildCollapsibleProcessPanel({
    elementId: CARDKIT_ELEMENT_IDS.process,
    title: headerContent,
    expanded: false,
    content: lines.join('\n'),
  });
}

function buildStatusLine(state) {
  const elapsed = Math.max(0, state.now() - state.startedAt);
  const base = currentStatusText(state).replace(/…$/, '');
  // 固定三个点，只移动加粗位置，保证后续命令文字的水平位置不随动画跳动。
  const lit = 1 + (Math.floor(elapsed / 700) % 3);
  const pulse = lit === 3
    ? `**${base}···**`
    : `**${base}${'·'.repeat(lit)}**<font color='grey'>${'·'.repeat(3 - lit)}</font>`;
  const running = state.status === 'tool' ? runningStep(state) : null;
  const target = running?.target
    ? ` \`${running.target}\`${running.targetExtra ? ` ${running.targetExtra}` : ''}`
    : '';
  const done = state.steps.filter((step) => step.status === 'done').length;
  const activeSubtasks = activeSubtaskCount(state);
  const meta = [];
  if (done > 0) meta.push(`已完成 ${done} 步`);
  if (activeSubtasks > 0) meta.push(`子任务 ${activeSubtasks} 个进行中`);
  meta.push(`已用时 ${formatElapsed(elapsed)}`);
  return `${pulse}${target}\n<font color='grey'>${meta.join(' · ')}</font>`;
}

function buildStatusRow({ content, spinnerImageKey = '', markdownId = null }) {
  const markdown = { tag: 'markdown', content };
  if (typeof markdownId === 'string' && markdownId !== '') markdown.element_id = markdownId;
  const imageKey = typeof spinnerImageKey === 'string' ? spinnerImageKey.trim() : '';
  if (imageKey === '') return markdown;
  return {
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
  };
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
  const panel = state ? buildProcessPanel(state, { final: true }) : null;
  if (panel) elements.push(panel);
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
  const progressNotesPanel = buildProgressNotesPanel(state);
  if (progressNotesPanel) elements.push(progressNotesPanel);
  elements.push(buildStatusRow({ content: buildStatusLine(state), spinnerImageKey }));
  const current = state.currentText.trim();
  if (current !== '') {
    elements.push({ tag: 'markdown', content: neutralizeMentions(truncateForCard(current, 3500)) });
  }
  const shortStatus = currentStatusShort(state);
  const activeSubtasks = activeSubtaskCount(state);
  const withSubtasks = activeSubtasks > 0 && !isWaitingForSubtasks(state)
    ? `${shortStatus} · 子任务 ${activeSubtasks}`
    : shortStatus;
  const subtitle = normalizeText(colleague) !== '' && normalizeText(colleague) !== normalizeText(title)
    ? `${colleague} · ${withSubtasks}`
    : withSubtasks;
  return buildCardWithElements({
    label: title,
    subtitle,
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
    elements: [
      buildStatusRow({
        content: `**${THINKING_TEXT}**`,
        spinnerImageKey,
        markdownId: CARDKIT_ELEMENT_IDS.status,
      }),
    ],
  });
}

export function buildCardKitProgressCard({ label, state, colleagueLabel = '', spinnerImageKey = '' }) {
  const title = label || state.sessionTitle || state.label || '';
  const colleague = colleagueLabel || state.label || '';
  const elements = [];
  const panel = buildProcessPanel(state);
  if (panel) elements.push(panel);
  const progressNotesPanel = buildProgressNotesPanel(state);
  if (progressNotesPanel) elements.push(progressNotesPanel);
  elements.push(buildStatusRow({
    content: buildStatusLine(state),
    spinnerImageKey,
    markdownId: CARDKIT_ELEMENT_IDS.status,
  }));
  const current = state.currentText.trim();
  if (current !== '') {
    elements.push({
      tag: 'markdown',
      element_id: CARDKIT_ELEMENT_IDS.answer,
      content: neutralizeMentions(truncateForCard(current, 3500)),
    });
  }
  const shortStatus = currentStatusShort(state);
  const activeSubtasks = activeSubtaskCount(state);
  const withSubtasks = activeSubtasks > 0 && !isWaitingForSubtasks(state)
    ? `${shortStatus} · 子任务 ${activeSubtasks}`
    : shortStatus;
  const subtitle = normalizeText(colleague) !== '' && normalizeText(colleague) !== normalizeText(title)
    ? `${colleague} · ${withSubtasks}`
    : withSubtasks;
  return buildCardKitCard({
    label: title,
    subtitle,
    template: state.status === 'waiting-approval' ? 'orange' : 'wathet',
    elements,
  });
}

export function buildFinalCard({ label, state, text, colleagueLabel = '' }) {
  const elements = [];
  const panel = state ? buildProcessPanel(state, { final: true }) : null;
  if (panel) elements.push(panel);
  const body = preserveValidatedMentions(String(text ?? '').trim());
  elements.push({ tag: 'markdown', content: body === '' ? '…' : body });
  const denial = buildDenialNotice(state);
  if (denial) elements.push(denial);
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
    `**请求人**：${safeInline(requester || '未知', 80)}`,
    `**工具**：\`${safeInline(toolName || '未知工具', 60)}\``,
    `**操作**：${safeInline(redactSensitiveText(summary || '（无参数摘要）').text, 320)}`,
  ];
  if (adminsOnly) lines.push('**审批类型**：敏感外发（仅管理员可审批）');
  if (reason) lines.push(`**原因**：${safeInline(redactSensitiveText(reason).text, 200)}`);
  if (status === 'pending' && Array.isArray(authorizedPeople) && authorizedPeople.length > 0) {
    lines.push(`**可操作人**：${safeInline(authorizedPeople.map(formatPerson).join('、'), 400)}`);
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
      content: `**状态**：${statusLine}${decidedBy ? `\n**操作者**：${safeInline(decidedBy, 80)}` : ''}`,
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

export function buildQuestionCard({
  label,
  requester = '',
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
    `**请求人**：${safeInline(requester || '未知', 80)}`,
  ];
  if (isApproval) headerLines.push('**类型**：需要审批（批准后才会继续执行）');
  else if (isNotice) headerLines.push('**类型**：自动电脑操作说明');
  if (status === 'pending') headerLines.push(`**回答码**：**${safeInline(code, 12)}**`);
  elements.push({ tag: 'markdown', content: headerLines.join('\n') });

  const needsSubmit = status === 'pending' && questions.some((question) => question.multiSelect === true);
  questions.forEach((question, questionIndex) => {
    const answer = answerById.get(question.id) ?? null;
    const selected = new Set(Array.isArray(answer?.selected) ? answer.selected : []);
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
    const current = answerText(answer, question);
    if (current !== '') lines.push(`<font color='grey'>当前回答：${safeInline(current, 200)}</font>`);
    if (question.multiSelect === true && (question.options?.length ?? 0) > 0) {
      lines.push("<font color='grey'>可多选，选完后点击“提交回答”。</font>");
    }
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
        content: `**可操作人**：${safeInline(authorizedPeople.map(formatPerson).join('、'), 400)}`,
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
    if (answeredBy) lines.push(`**操作者**：${safeInline(answeredBy, 80)}`);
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
