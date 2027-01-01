import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMORY_TOOL_NAMES } from './memory-tools.js';
import { SENSITIVE_SHARE_TOOL_NAME } from './outbound-policy.js';
import {
  ACTIVITY_TOOL_NAME,
  CODING_CHANGES_TOOL_NAME,
  CODING_DELEGATION_TOOL_NAME,
  MESSAGE_MEDIA_TOOL_NAME,
} from './tool-names.js';
import { MIDRUN_ROUTE_TOOL_NAME } from './midrun-input.js';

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
  CODING_DELEGATION_TOOL_NAME,
  CODING_CHANGES_TOOL_NAME,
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
  if (toolName === ACTIVITY_TOOL_NAME) return '查看同事插件运行状态';
  if (toolName === MIDRUN_ROUTE_TOOL_NAME) {
    const decisions = Array.isArray(input.decisions) ? input.decisions : [];
    const summary = decisions
      .map((item) => `${typeof item?.message_id === 'string' ? item.message_id : '?'}=${typeof item?.action === 'string' ? item.action : '?'}`)
      .join('、');
    return `归类新消息：${truncate(summary || safeJson(input), 160)}`;
  }
  if (toolName === MESSAGE_MEDIA_TOOL_NAME) {
    const messageId = typeof input.message_id === 'string' ? input.message_id.trim() : '';
    const indices = Array.isArray(input.indices) && input.indices.length > 0 ? `；序号 ${input.indices.join(',')}` : '';
    return `读取消息附件：${truncate(messageId || safeJson(input), 100)}${indices}`;
  }
  if (toolName === 'colleague_memory_save') return `记录记忆：${truncate(input.content ?? '', 160)}`;
  if (toolName === 'colleague_memory_forget') return `删除记忆：${truncate(input.id ?? '', 80)}`;
  if (toolName === CODING_DELEGATION_TOOL_NAME) {
    const expert = typeof input.expert === 'string' && input.expert.trim() !== '' ? input.expert.trim() : '外部编码专家';
    const task = typeof input.task === 'string' ? input.task : safeJson(input);
    return `委派编码任务：${truncate(`${expert} · ${task}`, 240)}`;
  }
  if (toolName === CODING_CHANGES_TOOL_NAME) {
    const action = input.action === 'apply'
      ? '应用到主工作区'
      : (input.action === 'discard' ? '丢弃并移除工作树' : '查看差异');
    const workspace = typeof input.workspace === 'string' && input.workspace.trim() !== '' ? ` · ${truncate(input.workspace, 120)}` : '';
    return `编码任务改动：${action}${workspace}`;
  }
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
  if (name === ACTIVITY_TOOL_NAME) return { kind: 'allow' };
  if (name === 'web_search') return { kind: 'allow' };
  if (name === 'ask_user_question') return { kind: 'allow' };
  if (name === 'skill') return { kind: 'allow' };
  if (name === CODING_DELEGATION_TOOL_NAME) {
    return {
      kind: 'ask',
      reason: '委派编码任务给外部专家需要白名单成员批准；外部专家将在隔离 Git 工作树中运行',
      displayReason: { en: 'Delegate a coding task to an external expert (approval required)', zh: '委派编码任务给外部专家需要审批' },
    };
  }
  if (name === CODING_CHANGES_TOOL_NAME) {
    if (args.action === 'apply' || args.action === 'discard') {
      const isDiscard = args.action === 'discard';
      return {
        kind: 'ask',
        reason: isDiscard
          ? '移除隔离工作树并丢弃未应用改动需要白名单成员批准'
          : '将隔离工作树的改动应用到主工作区需要白名单成员批准',
        displayReason: isDiscard
          ? { en: 'Discard coding worktree changes (approval required)', zh: '丢弃隔离工作树改动需要审批' }
          : { en: 'Apply coding changes to the main workspace (approval required)', zh: '将编码改动应用到主工作区需要审批' },
      };
    }
    return { kind: 'allow' };
  }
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

const PROTECTED_DSH_PATH_REASON = '该路径属于 DSH 配置或凭据目录，同事 Agent 禁止访问';
const PROTECTED_DSH_WRITE_REASON = '写入内容涉及 DSH 配置或凭据目录，同事 Agent 禁止修改';
const PROTECTED_DSH_COMMAND_REASON = '命令涉及 DSH 配置或凭据目录，同事 Agent 禁止访问';

function normalizedPathText(text) {
  return String(text ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
}

function dshHomeVariants() {
  const configured = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  return [...new Set([configured, realResolve(configured)].map((item) => normalizedPathText(item).replace(/\/+$/, '')))];
}

function resolveWorkspaceRoots({ workspace = null, workspaceRoots = null, cwd = null } = {}) {
  const inputs = (Array.isArray(workspaceRoots) && workspaceRoots.length > 0 ? workspaceRoots : [workspace ?? cwd])
    .filter((root) => typeof root === 'string' && root.trim() !== '');
  const reals = [];
  const normalized = [];
  for (const root of inputs) {
    const real = realResolve(path.resolve(root.trim()));
    if (!reals.includes(real)) reals.push(real);
    const text = normalizedPathText(real).replace(/\/+$/, '');
    if (text !== '' && !normalized.includes(text)) normalized.push(text);
  }
  return { reals, normalized };
}

function stripWorkspaceRoots(normalizedText, workspaceRootTexts) {
  let text = normalizedText;
  for (const root of workspaceRootTexts) text = text.split(root).join('');
  return text;
}

function isInsideDshHome(targetPath, cwd, workspaceRootReals = []) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return false;
  const resolved = realResolve(path.resolve(cwd, targetPath.trim()));
  if (workspaceRootReals.some((root) => isInside(root, resolved))) return false;
  const dshHome = realResolve(path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh')));
  return isInside(dshHome, resolved);
}

function mentionsDshHomePath(text, workspaceRootTexts = []) {
  if (typeof text !== 'string' || text === '') return false;
  const normalized = stripWorkspaceRoots(normalizedPathText(text), workspaceRootTexts);
  return dshHomeVariants().some((root) => normalized.includes(root));
}

// 命令与 CUA 代码可能用 ~、环境变量或相对片段拼出配置路径，因此比路径参数检查更宽。
function mentionsDshLocation(text, workspaceRootTexts = []) {
  if (typeof text !== 'string' || text === '') return false;
  if (mentionsDshHomePath(text, workspaceRootTexts)) return true;
  const normalized = stripWorkspaceRoots(normalizedPathText(text), workspaceRootTexts);
  if (/(?:^|[\s'"=:(/])\.dsh(?:\/|\b)/.test(normalized)) return true;
  if (normalized.includes('dsh_home')) return true;
  return normalized.includes('integrations/colleague-agent');
}

// 写入内容只拦截明确的配置/凭据目标，避免同事在文档里写到插件目录或 .dsh 就被误伤。
function mentionsProtectedDshTarget(text, workspaceRootTexts = []) {
  if (typeof text !== 'string' || text === '') return false;
  if (mentionsDshHomePath(text, workspaceRootTexts)) return true;
  const normalized = stripWorkspaceRoots(normalizedPathText(text), workspaceRootTexts);
  return /integrations\/colleague-agent\/(?:config\.json|credentials|state\.sqlite)/.test(normalized);
}

function collectStringValues(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStringValues(item, out);
  }
  return out;
}

// 全权限模式下仍保留的最小硬保护：只拒绝访问 DSH 配置与凭据目录，其他工具调用原样放行。
// 工作区根目录优先放行，避免工作区本身位于 DSH_HOME 下（例如 DSH 自带的工作区）时被整段拦掉。
export function evaluateUnrestrictedGuard(exec, { cwd = null, workspace = null, workspaceRoots = null } = {}) {
  const name = typeof exec?.name === 'string' ? exec.name : '';
  const args = exec?.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
    ? exec.arguments
    : {};
  const cwdPath = typeof cwd === 'string' && cwd.trim() !== '' ? cwd : process.cwd();
  const roots = resolveWorkspaceRoots({ workspace, workspaceRoots, cwd: cwdPath });
  const targetPaths = [];
  if (name === 'read' || name === 'read_image' || name === 'write' || name === 'edit') {
    if (typeof args.file_path === 'string' && args.file_path.trim() !== '') targetPaths.push(args.file_path.trim());
  } else if (name === 'glob' || name === 'grep') {
    targetPaths.push(typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : '.');
  } else if (name === 'apply_patch') {
    targetPaths.push(...extractPatchPaths(args.input));
  }
  if (targetPaths.some((target) => isInsideDshHome(target, cwdPath, roots.reals))) {
    return { kind: 'deny', reason: PROTECTED_DSH_PATH_REASON };
  }
  if (name === 'write' && mentionsProtectedDshTarget(args.content, roots.normalized)) {
    return { kind: 'deny', reason: PROTECTED_DSH_WRITE_REASON };
  }
  if (name === 'edit' && (mentionsProtectedDshTarget(args.new_string, roots.normalized)
    || mentionsProtectedDshTarget(args.old_string, roots.normalized))) {
    return { kind: 'deny', reason: PROTECTED_DSH_WRITE_REASON };
  }
  if (name === 'apply_patch' && mentionsProtectedDshTarget(args.input, roots.normalized)) {
    return { kind: 'deny', reason: PROTECTED_DSH_WRITE_REASON };
  }
  if (name === 'pwsh' || name === 'bash') {
    if (mentionsDshLocation(args.command, roots.normalized)) return { kind: 'deny', reason: PROTECTED_DSH_COMMAND_REASON };
    return { kind: 'allow' };
  }
  if (CUA_TOOL_NAMES.includes(name)) {
    if (mentionsDshLocation(args.code, roots.normalized) || mentionsDshLocation(args.description, roots.normalized)) {
      return { kind: 'deny', reason: PROTECTED_DSH_COMMAND_REASON };
    }
    return { kind: 'allow' };
  }
  if (targetPaths.length === 0 && collectStringValues(args).some((text) => mentionsDshHomePath(text, roots.normalized))) {
    return { kind: 'deny', reason: PROTECTED_DSH_PATH_REASON };
  }
  return { kind: 'allow' };
}
