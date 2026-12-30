import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMORY_TOOL_NAMES } from './memory-tools.js';
import { MESSAGE_MEDIA_TOOL_NAME } from './message-media-tools.js';
import { SENSITIVE_SHARE_TOOL_NAME } from './outbound-policy.js';

// standard 预设里向飞书同事开放的继承工具；tools.restrict 只接受继承工具。
export const PRESET_TOOL_NAMES = Object.freeze([
  'read',
  'read_image',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'pwsh',
  'web_search',
  'ask_user_question',
  'skill',
]);

// CUA 由 DSH 直接注册在 Agent 作用域，tools.restrict 遮不住也列不进 allow；
// 这些名字由前置策略逐次审批，不能依赖预设裁剪。
export const CUA_TOOL_NAMES = Object.freeze(['cua_run_code', 'cua']);
export const ATTACHMENT_TOOL_NAME = 'colleague_send_attachment';
export const ALLOWED_TOOL_NAMES = Object.freeze([
  ...PRESET_TOOL_NAMES,
  ...CUA_TOOL_NAMES,
  ATTACHMENT_TOOL_NAME,
  SENSITIVE_SHARE_TOOL_NAME,
  MESSAGE_MEDIA_TOOL_NAME,
  ...MEMORY_TOOL_NAMES,
]);

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realResolve(target) {
  let current = target;
  const suffix = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return suffix.length === 0 ? real : path.join(real, ...suffix.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function truncate(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function extractPatchPaths(input) {
  if (typeof input !== 'string') return [];
  const paths = [];
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line);
    if (match && match[1]) paths.push(match[1]);
  }
  return [...new Set(paths)];
}

export function summarizeToolCall(toolName, args) {
  const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (toolName === 'pwsh' || toolName === 'bash') {
    const command = typeof input.command === 'string' ? input.command : safeJson(input);
    return `命令：${truncate(command, 300)}`;
  }
  if (toolName === 'read' || toolName === 'read_image' || toolName === 'write' || toolName === 'edit') {
    const file = typeof input.file_path === 'string' ? input.file_path : safeJson(input);
    return `路径：${truncate(file, 240)}`;
  }
  if (toolName === 'glob' || toolName === 'grep') {
    const target = typeof input.path === 'string' && input.path.trim() !== '' ? input.path : '工作区';
    const pattern = typeof input.pattern === 'string' ? `；模式：${truncate(input.pattern, 120)}` : '';
    return `路径：${truncate(target, 200)}${pattern}`;
  }
  if (toolName === 'apply_patch') {
    const files = extractPatchPaths(input.input);
    if (files.length === 0) return '补丁修改（未识别到文件路径）';
    const shown = files.slice(0, 5).join('、');
    return `修改文件：${truncate(shown, 240)}${files.length > 5 ? ` 等 ${files.length} 个` : ''}`;
  }
  if (toolName === 'web_search') {
    const queries = Array.isArray(input.queries) ? input.queries.join('；') : '';
    return `搜索：${truncate(queries || safeJson(input), 200)}`;
  }
  if (toolName === 'skill') {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    return `加载技能：${truncate(name || safeJson(input), 120)}`;
  }
  if (CUA_TOOL_NAMES.includes(toolName)) {
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    const code = typeof input.code === 'string' ? input.code.trim() : '';
    const parts = [];
    if (description !== '') parts.push(`电脑操作：${description}`);
    if (code !== '') {
      const firstLine = code.split(/\r?\n/)[0] ?? '';
      parts.push(`代码：${truncate(firstLine, 120)}${code.includes('\n') ? '…' : ''}（${code.length} 字）`);
    }
    return truncate(parts.join('；') || '电脑操作', 300);
  }
  if (toolName === 'colleague_switch_workspace') {
    const target = [input.workspace, input.subdir].filter((value) => typeof value === 'string' && value.trim() !== '').join(' / ');
    return `切换工作区：${truncate(target || safeJson(input), 200)}`;
  }
  if (toolName === ATTACHMENT_TOOL_NAME) {
    const file = typeof input.path === 'string' ? input.path : safeJson(input);
    return `发送附件：${truncate(file, 240)}`;
  }
  if (toolName === SENSITIVE_SHARE_TOOL_NAME) {
    const category = typeof input.category === 'string' ? input.category.trim() : '';
    const purpose = typeof input.purpose === 'string' ? input.purpose.trim() : '';
    const detail = [category, purpose ? `用途：${purpose}` : ''].filter(Boolean).join('；') || safeJson(input);
    return `申请敏感信息分享：${truncate(detail, 160)}`;
  }
  if (toolName === 'colleague_memory_search') return `检索记忆：${truncate(input.query ?? '', 120)}`;
  if (toolName === 'colleague_history_search') return `检索历史消息：${truncate(input.query ?? input.message_ids ?? '', 120)}`;
  if (toolName === MESSAGE_MEDIA_TOOL_NAME) {
    const messageId = typeof input.message_id === 'string' ? input.message_id.trim() : '';
    const indices = Array.isArray(input.indices) && input.indices.length > 0 ? `；序号 ${input.indices.join(',')}` : '';
    return `读取消息附件：${truncate(messageId || safeJson(input), 100)}${indices}`;
  }
  if (toolName === 'colleague_memory_save') return `记录记忆：${truncate(input.content ?? '', 160)}`;
  if (toolName === 'colleague_memory_forget') return `删除记忆：${truncate(input.id ?? '', 80)}`;
  if (toolName === 'subagent' || toolName === 'subagent_fork') {
    const name = typeof input.name === 'string' && input.name.trim() !== '' ? `${input.name.trim()} · ` : '';
    const detail = name + truncate(input.description ?? input.prompt ?? safeJson(input), 200);
    return `委派子任务：${truncate(detail, 240)}`;
  }
  if (toolName === 'send_message') return `给子任务发消息：${truncate(input.agent ?? '', 80)}`;
  if (toolName === 'wait_agent') return '等待子任务完成';
  if (toolName === 'list_agents') return '查看子任务列表';
  if (toolName === 'interrupt_agent') return `中断子任务：${truncate(input.agent ?? '', 80)}`;
  if (toolName === 'list_subagent_models') return '查看可用子任务模型';
  if (toolName === 'team_task_create') return `新建任务：${truncate(input.subject ?? '', 160)}`;
  if (toolName === 'team_task_list') return '查看任务板';
  if (toolName === 'team_task_get') return `查看任务：${truncate(input.task_id ?? '', 80)}`;
  if (toolName === 'team_task_update') {
    const taskId = truncate(input.task_id ?? '', 80);
    const action = typeof input.action === 'string' && input.action !== '' ? `（${truncate(input.action, 40)}）` : '';
    return `更新任务：${taskId}${action}`;
  }
  return truncate(safeJson(input), 200);
}

function classifyPath(targetPath, cwdReal, workspaceRootReals, otherWorkspaceReals = []) {
  const resolved = realResolve(path.resolve(cwdReal, String(targetPath)));
  if (workspaceRootReals.some((root) => isInside(root, resolved))) return { kind: 'inside', path: resolved };
  const dshHome = realResolve(path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh')));
  if (isInside(dshHome, resolved)) {
    return { kind: 'deny', reason: '该路径属于 DSH 配置或凭据目录，禁止访问' };
  }
  if (otherWorkspaceReals.some((other) => isInside(other, resolved))) {
    return { kind: 'deny', reason: '该路径属于其他同事的工作区，禁止访问' };
  }
  const colleaguesRoot = realResolve(path.join(os.homedir(), 'dsh-colleagues'));
  if (isInside(colleaguesRoot, resolved)) {
    return { kind: 'deny', reason: '该路径属于其他同事的工作区，禁止访问' };
  }
  return { kind: 'outside', path: resolved };
}

const OUTSIDE_APPROVAL = Object.freeze({
  en: 'Access or modify a path outside the colleague workspace (approval required)',
  zh: '访问或修改工作区外路径需要审批',
});

const CUA_APPROVAL = Object.freeze({
  en: 'Control desktop applications (approval required)',
  zh: '操作本机桌面应用需要审批',
});

function resolvePathOptions({ workspace, workspaceRoots = null, cwd = null, otherWorkspaces = [] } = {}) {
  const rootInputs = (Array.isArray(workspaceRoots) && workspaceRoots.length > 0 ? workspaceRoots : [workspace])
    .filter((root) => typeof root === 'string' && root.trim() !== '');
  const workspaceRootReals = [...new Set((rootInputs.length > 0 ? rootInputs : ['.']).map((root) => realResolve(path.resolve(root))))];
  const cwdReal = realResolve(path.resolve(String(cwd || rootInputs[0] || '.')));
  const otherWorkspaceReals = (Array.isArray(otherWorkspaces) ? otherWorkspaces : [])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => realResolve(path.resolve(item)));
  return { cwdReal, workspaceRootReals, otherWorkspaceReals };
}

export function classifyWorkspacePath(targetPath, options = {}) {
  const { cwdReal, workspaceRootReals, otherWorkspaceReals } = resolvePathOptions(options);
  return classifyPath(targetPath, cwdReal, workspaceRootReals, otherWorkspaceReals);
}

export function evaluateToolPolicy(exec, { workspace, workspaceRoots = null, cwd = null, otherWorkspaces = [] } = {}) {
  const name = typeof exec?.name === 'string' ? exec.name : '';
  const args = exec?.arguments !== null && typeof exec?.arguments === 'object' && !Array.isArray(exec.arguments)
    ? exec.arguments
    : {};
  if (name === 'colleague_switch_workspace') return { kind: 'allow' };
  const pathOptions = { workspace, workspaceRoots, cwd, otherWorkspaces };
  if (MEMORY_TOOL_NAMES.includes(name)) return { kind: 'allow' };
  if (name === ATTACHMENT_TOOL_NAME) return { kind: 'allow' };
  if (name === SENSITIVE_SHARE_TOOL_NAME) return { kind: 'allow' };
  if (name === MESSAGE_MEDIA_TOOL_NAME) return { kind: 'allow' };
  if (name === 'web_search') return { kind: 'allow' };
  if (name === 'ask_user_question') return { kind: 'allow' };
  if (name === 'skill') return { kind: 'allow' };
  if (CUA_TOOL_NAMES.includes(name)) {
    return {
      kind: 'ask',
      reason: '操作本机桌面应用需要白名单成员批准一次；批准后仍会按应用请求授权',
      displayReason: CUA_APPROVAL,
    };
  }
  if (name === 'pwsh') {
    return {
      kind: 'ask',
      reason: '运行命令需要白名单成员批准一次',
      displayReason: { en: 'Run a command (approval required)', zh: '运行命令需要审批' },
    };
  }
  if (name === 'read' || name === 'read_image' || name === 'write' || name === 'edit') {
    const file = typeof args.file_path === 'string' ? args.file_path.trim() : '';
    if (file === '') return { kind: 'deny', reason: '缺少文件路径参数' };
    const decision = classifyWorkspacePath(file, pathOptions);
    if (decision.kind === 'inside') return { kind: 'allow' };
    if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason };
    return { kind: 'ask', reason: `访问工作区外路径需要审批：${truncate(file, 160)}`, displayReason: OUTSIDE_APPROVAL };
  }
  if (name === 'glob' || name === 'grep') {
    const target = typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : '.';
    const decision = classifyWorkspacePath(target, pathOptions);
    if (decision.kind === 'inside') return { kind: 'allow' };
    if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason };
    return { kind: 'ask', reason: `搜索工作区外路径需要审批：${truncate(target, 160)}`, displayReason: OUTSIDE_APPROVAL };
  }
  if (name === 'apply_patch') {
    const files = extractPatchPaths(args.input);
    if (files.length === 0) return { kind: 'deny', reason: '无法识别补丁涉及的文件路径' };
    let outside = null;
    for (const file of files) {
      const decision = classifyWorkspacePath(file, pathOptions);
      if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason };
      if (decision.kind === 'outside' && outside === null) outside = file;
    }
    if (outside === null) return { kind: 'allow' };
    return { kind: 'ask', reason: `修改工作区外路径需要审批：${truncate(outside, 160)}`, displayReason: OUTSIDE_APPROVAL };
  }
  return { kind: 'deny', reason: `工具 ${name || '未知'} 未在授权范围内` };
}
