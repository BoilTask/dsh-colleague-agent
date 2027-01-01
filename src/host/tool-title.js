// Mirrors the collapsed tool row DSH Web Client renders
// (@deepseek-ai/dsh-client-ui-conversation tool.title.* and
// @deepseek-ai/dsh-client-ui-tool tool-call-model, DSH 0.4.0-rc.2):
// a fixed localized title plus the first-line argument summary.
import { createTranslator, currentLocale, registerTranslations } from './i18n.js';

export const TOOL_TITLE_I18N_NAMESPACE = 'tool-title';
const t = createTranslator(TOOL_TITLE_I18N_NAMESPACE);

const DSH_TOOL_TITLES = Object.freeze({
  ask_user_question: '提问',
  apply_patch: '编辑',
  bash: '运行命令',
  cordis_inspect: '查询 Cordis 环境',
  cordis_inspect_list: '检查提供方',
  cordis_inspect_query: '查询运行时',
  cordis_inspect_self: '检查动态插件',
  cordis_package_inspect: '查询 Cordis 环境',
  cordis_run: '运行 Cordis 插件',
  cordis_runtime_inspect: '查询 Cordis 环境',
  cordis_stop: '停止 Cordis 插件',
  cordis_undefine: '移除 Cordis 插件',
  create_goal: '创建目标',
  document_convert: '转换文档',
  document_recalculate: '重算工作簿',
  document_render: '渲染文档',
  edit: '编辑',
  get_goal: '查看目标',
  glob: '查找文件',
  grep: '搜索文件内容',
  interrupt_agent: '中断智能体',
  job_kill: '取消后台任务',
  job_list: '查看后台任务',
  job_output: '读取任务输出',
  list_agents: '查看智能体',
  list_subagent_models: '查看可用模型',
  lsp: '查询代码符号',
  office_convert: '转换文档',
  office_recalculate: '重算工作簿',
  office_render: '渲染文档',
  present: '交付文件',
  pwsh: '运行命令',
  read: '读取',
  read_image: '读取图片',
  run_code: '源代码',
  schedule_create: '创建自动化任务',
  schedule_delete: '删除自动化任务',
  schedule_edit: '编辑自动化任务',
  schedule_list: '查看自动化任务',
  schedule_update: '修改自动化任务',
  schedule_view: '查看自动化任务详情',
  send_message: '发送消息',
  session_event_read: '读取事件',
  session_event_search: '搜索事件',
  session_event_trace: '追踪事件',
  session_search: '搜索会话',
  session_send_message: '发送消息',
  session_trace: '追踪会话',
  skill: '加载技能',
  spawn_teammate: '创建队友',
  subagent: '创建子智能体',
  subagent_fork: '派生子智能体',
  team_task_create: '创建团队任务',
  team_task_get: '读取团队任务',
  team_task_list: '查看团队任务',
  team_task_update: '更新团队任务',
  terminal_close: '关闭终端',
  terminal_list: '查看终端',
  terminal_open: '创建终端',
  terminal_read: '读取终端',
  terminal_signal: '发送终端信号',
  todo_write: '更新任务清单',
  update_goal: '更新目标',
  wait_agent: '等待消息…',
  web_fetch: '网页获取',
  web_search: '网页搜索',
  write: '写入',
});

const DSH_TOOL_TITLES_EN = Object.freeze({
  ask_user_question: 'Ask user',
  apply_patch: 'Edit',
  bash: 'Run command',
  cordis_inspect: 'Inspect Cordis environment',
  cordis_inspect_list: 'Inspect providers',
  cordis_inspect_query: 'Query runtime',
  cordis_inspect_self: 'Inspect dynamic plugins',
  cordis_package_inspect: 'Inspect Cordis environment',
  cordis_run: 'Run Cordis plugin',
  cordis_runtime_inspect: 'Inspect Cordis environment',
  cordis_stop: 'Stop Cordis plugin',
  cordis_undefine: 'Remove Cordis plugin',
  create_goal: 'Create goal',
  document_convert: 'Convert document',
  document_recalculate: 'Recalculate workbook',
  document_render: 'Render document',
  edit: 'Edit',
  get_goal: 'View goal',
  glob: 'Find files',
  grep: 'Search file contents',
  interrupt_agent: 'Interrupt agent',
  job_kill: 'Cancel background task',
  job_list: 'View background tasks',
  job_output: 'Read task output',
  list_agents: 'View agents',
  list_subagent_models: 'View available models',
  lsp: 'Query code symbols',
  office_convert: 'Convert document',
  office_recalculate: 'Recalculate workbook',
  office_render: 'Render document',
  present: 'Deliver files',
  pwsh: 'Run command',
  read: 'Read',
  read_image: 'Read image',
  run_code: 'Source code',
  schedule_create: 'Create scheduled task',
  schedule_delete: 'Delete scheduled task',
  schedule_edit: 'Edit scheduled task',
  schedule_list: 'View scheduled tasks',
  schedule_update: 'Update scheduled task',
  schedule_view: 'View scheduled task',
  send_message: 'Send message',
  session_event_read: 'Read event',
  session_event_search: 'Search events',
  session_event_trace: 'Trace event',
  session_search: 'Search sessions',
  session_send_message: 'Send message',
  session_trace: 'Trace session',
  skill: 'Load skill',
  spawn_teammate: 'Create teammate',
  subagent: 'Create subagent',
  subagent_fork: 'Fork subagent',
  team_task_create: 'Create team task',
  team_task_get: 'Read team task',
  team_task_list: 'View team tasks',
  team_task_update: 'Update team task',
  terminal_close: 'Close terminal',
  terminal_list: 'View terminals',
  terminal_open: 'Create terminal',
  terminal_read: 'Read terminal',
  terminal_signal: 'Send terminal signal',
  todo_write: 'Update task list',
  update_goal: 'Update goal',
  wait_agent: 'Wait for message…',
  web_fetch: 'Fetch web page',
  web_search: 'Search web',
  write: 'Write',
});

const LSP_TITLES = Object.freeze({
  goToDefinition: '查找定义',
  findReferences: '查找引用',
  goToImplementation: '查找实现',
  hover: '查看符号信息',
});

const LSP_TITLES_EN = Object.freeze({
  goToDefinition: 'Find definition',
  findReferences: 'Find references',
  goToImplementation: 'Find implementation',
  hover: 'View symbol info',
});

// Plugin-owned tools and tools newer than the DSH client title table keep short labels here.
const PLUGIN_TOOL_TITLES = Object.freeze({
  colleague_switch_workspace: '切换工作区',
  colleague_send_attachment: '发送附件',
  colleague_request_sensitive_share: '申请敏感信息分享',
  colleague_memory_search: '检索记忆',
  colleague_history_search: '检索历史消息',
  colleague_route_midrun_messages: '归类新消息',
  colleague_read_attachments: '读取消息附件',
  colleague_memory_save: '记录记忆',
  colleague_memory_forget: '删除记忆',
  colleague_config: '配置同事',
  colleague_register_app: '接入飞书应用',
  colleague_send_message: '代发消息',
  colleague_activity: '查看运行状态',
  colleague_delegate_coding: '委派编码任务',
  colleague_coding_changes: '编码任务改动',
  // CUA 顶层调用在 DSH 里按“操作电脑”活动行展示，摘要取程序描述。
  cua: '操作电脑',
  cua_run_code: '操作电脑',
  deja_blame: '查改动原因',
  deja_fix: '查失败处理',
  deja_how: '查命令用法',
  deja_recall: '检索历史会话',
  deja_remember: '记录约定',
  deja_session: '查看历史会话',
  dsh_im_group_file: '读取群文件',
  dsh_im_group_history: '查看群消息',
  dsh_im_return_file: '发送文件',
  enter_worktree: '进入工作树',
  exit_worktree: '退出工作树',
  list_mcp_resource_templates: '查看 MCP 资源模板',
  list_mcp_resources: '查看 MCP 资源',
  load_workspace_dependencies: '加载工作区依赖',
  read_mcp_resource: '读取 MCP 资源',
  render_ui: '渲染卡片',
  sidebar_open: '打开侧栏',
  subagent_claude_code: '创建子智能体',
  subagent_codex: '创建子智能体',
  terminal_send: '发送终端输入',
  timeline_pull: '查看下一步',
  timeline_read: '读取时间线',
  timeline_reply: '回复批注',
  timeline_tasks: '更新任务树',
  timeline_tree: '查看任务树',
  user_terminal_list: '查看用户终端',
  user_terminal_read: '读取用户终端',
  validate_dsh_ui: '校验卡片',
  write_visual_file: '写入可视化',
});

const PLUGIN_TOOL_TITLES_EN = Object.freeze({
  colleague_switch_workspace: 'Switch workspace',
  colleague_send_attachment: 'Send attachment',
  colleague_request_sensitive_share: 'Request sensitive info sharing',
  colleague_memory_search: 'Search memories',
  colleague_history_search: 'Search message history',
  colleague_route_midrun_messages: 'Classify new messages',
  colleague_read_attachments: 'Read message attachments',
  colleague_memory_save: 'Save memory',
  colleague_memory_forget: 'Delete memory',
  colleague_config: 'Configure colleague',
  colleague_register_app: 'Connect Feishu app',
  colleague_send_message: 'Send message as colleague',
  colleague_activity: 'View runtime status',
  colleague_delegate_coding: 'Delegate coding task',
  colleague_coding_changes: 'Coding task changes',
  cua: 'Use computer',
  cua_run_code: 'Use computer',
  deja_blame: 'Trace file changes',
  deja_fix: 'Look up error fixes',
  deja_how: 'Look up command usage',
  deja_recall: 'Search past sessions',
  deja_remember: 'Save convention',
  deja_session: 'View past session',
  dsh_im_group_file: 'Read group file',
  dsh_im_group_history: 'View group messages',
  dsh_im_return_file: 'Send file',
  enter_worktree: 'Enter worktree',
  exit_worktree: 'Exit worktree',
  list_mcp_resource_templates: 'View MCP resource templates',
  list_mcp_resources: 'View MCP resources',
  load_workspace_dependencies: 'Load workspace dependencies',
  read_mcp_resource: 'Read MCP resource',
  render_ui: 'Render UI',
  sidebar_open: 'Open sidebar',
  subagent_claude_code: 'Create subagent',
  subagent_codex: 'Create subagent',
  terminal_send: 'Send terminal input',
  timeline_pull: 'View next steps',
  timeline_read: 'Read timeline',
  timeline_reply: 'Reply to annotation',
  timeline_tasks: 'Update task tree',
  timeline_tree: 'View task tree',
  user_terminal_list: 'View user terminals',
  user_terminal_read: 'Read user terminal',
  validate_dsh_ui: 'Validate UI',
  write_visual_file: 'Write visual',
});

const TOOL_TITLES = Object.freeze({ ...DSH_TOOL_TITLES, ...PLUGIN_TOOL_TITLES });
const TOOL_TITLES_EN = Object.freeze({ ...DSH_TOOL_TITLES_EN, ...PLUGIN_TOOL_TITLES_EN });

// MCP 工具线名为 mcp__<server>__<tool>；常用服务映射成中文动作，未登记服务仍走通用兜底。
const MCP_SERVER_TITLES = Object.freeze({
  datapro: '检索数据',
  dbx: '查询数据库',
  rea: '逆向分析',
  'tdesign-mcp-server': '查组件文档',
  'unity-control': '操作 Unity',
  unreal: '操作 UE',
  deja: '检索历史',
  'mcp-askecho-search-infinity': '联网搜索',
});

const MCP_SERVER_TITLES_EN = Object.freeze({
  datapro: 'Search data',
  dbx: 'Query database',
  rea: 'Reverse engineer',
  'tdesign-mcp-server': 'Look up component docs',
  'unity-control': 'Operate Unity',
  unreal: 'Operate Unreal Engine',
  deja: 'Search history',
  'mcp-askecho-search-infinity': 'Search web',
});

function parseMcpName(name) {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice(5);
  const separator = rest.indexOf('__');
  if (separator <= 0 || separator + 2 >= rest.length) return null;
  return { server: rest.slice(0, separator), tool: rest.slice(separator + 2) };
}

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

const TEAM_TASK_ACTION_LABELS_EN = Object.freeze({
  claim: 'Claim',
  release: 'Release',
  edit: 'Edit',
  set_dependencies: 'Set dependencies',
  complete: 'Complete',
  reopen: 'Reopen',
  reassign: 'Reassign',
  delete: 'Delete',
});

function bilingualEntries(prefix, zhMap, enMap) {
  const zhKeys = Object.keys(zhMap);
  const enKeys = Object.keys(enMap);
  if (zhKeys.length !== enKeys.length || zhKeys.some((key) => !Object.hasOwn(enMap, key))) {
    throw new Error(`tool-title 英文文案与中文 map 不一致：${prefix}`);
  }
  return Object.fromEntries(zhKeys.map((key) => [
    `${prefix}.${key}`,
    { zh: zhMap[key], en: enMap[key] },
  ]));
}

registerTranslations(TOOL_TITLE_I18N_NAMESPACE, {
  ...bilingualEntries('tool', TOOL_TITLES, TOOL_TITLES_EN),
  ...bilingualEntries('lsp', LSP_TITLES, LSP_TITLES_EN),
  ...bilingualEntries('mcp', MCP_SERVER_TITLES, MCP_SERVER_TITLES_EN),
  ...bilingualEntries('team_task', TEAM_TASK_ACTION_LABELS, TEAM_TASK_ACTION_LABELS_EN),
  'fallback.tool_call': { zh: '工具调用', en: 'Tool call' },
  'fallback.tool': { zh: '工具', en: 'Tool' },
  'summary.more_files': { zh: '等 {count} 个文件', en: '({count} files)' },
  'summary.more_items': { zh: ' 等 {count} 项', en: ' ({count} items)' },
  'summary.element_count': { zh: '{count} 个元素', en: '{count} elements' },
  'summary.decision_count': { zh: '{count} 条', en: '{count} items' },
  'summary.task_count': { zh: '{count} 个任务', en: '{count} tasks' },
  'summary.character_count': { zh: '{count} 字符', en: '{count} characters' },
  'summary.team_task_action': { zh: '（{action}）', en: '({action})' },
  'redaction.hidden': { zh: '[已隐藏]', en: '[hidden]' },
});

// 过程区折叠面板默认收起，摘要放宽到 160 字减少正常描述被过早截断；仍保留上限避免卡片体积失控。
const SUMMARY_MAX_CHARS = 160;
const PATH_FIELDS = new Set(['file_path', 'path']);
const HINT_TITLE_MAX_CHARS = 40;
// 优先取能表达“这一步在查什么/做什么”的参数；description 由调用方模型撰写，命中率最高。
const SUMMARY_KEY_PRIORITY = Object.freeze([
  'description', 'query', 'q', 'prompt', 'sql', 'statement', 'command', 'path', 'file_path', 'filepath',
  'url', 'uri', 'name', 'title', 'subject', 'keyword', 'pattern', 'procedure', 'address', 'text', 'error',
  'what', 'names', 'message', 'task', 'objective', 'purpose', 'category', 'reason', 'message_id', 'task_id',
  'id', 'input', 'target', 'from', 'to', 'server',
]);
// 枚举、分页、连接标识不表达调用意图；参数里只剩它们时宁可留空，也不拿它们当摘要。
const SUMMARY_NOISE_KEYS = new Set([
  'action', 'mode', 'kind', 'status', 'framework', 'visibility', 'share_candidate', 'submit',
  'run_in_background', 'multi_select', 'instance_id', 'connection_id', 'connection_name', 'database',
  'limit', 'offset', 'cursor', 'page', 'count', 'max_rows', 'max_edge', 'timeout_secs', 'timeoutms',
]);

function pickString(args, keys) {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return { value, key };
  }
  return null;
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? '';
}

function redactSensitiveSummary(text, locale) {
  const hidden = t('redaction.hidden', {}, locale);
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, `Bearer ${hidden}`)
    .replace(/\b(?:t|sk|pk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9._-]{8,}\b/gi, hidden)
    .replace(/(--?(?:token|secret|password|passwd|api[_-]?key))(?:\s+|=)(\S+)/gi, `$1 ${hidden}`)
    .replace(/\b(token|secret|password|passwd|api[_-]?key)\b\s*[=:]\s*("[^"]*"|'[^']*'|\S+)/gi, `$1=${hidden}`);
}

function sanitizeSummary(value, { basename = false, locale = currentLocale() } = {}) {
  let text = firstLine(value);
  if (text === '') return '';
  text = redactSensitiveSummary(text, locale).replace(/`/g, '｀').replace(/\s+/g, ' ').trim();
  if (basename) {
    const parts = text.split(/[\\/]+/).filter((part) => part !== '');
    if (parts.length > 0) text = parts.at(-1);
  }
  const chars = Array.from(text);
  if (chars.length > SUMMARY_MAX_CHARS) text = `${chars.slice(0, SUMMARY_MAX_CHARS).join('')}…`;
  return text;
}

function patchFileSummary(input, locale = currentLocale()) {
  if (typeof input !== 'string') return null;
  const files = [];
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File):\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const file = sanitizeSummary(match[1], { basename: true, locale });
    if (file !== '') files.push(file);
  }
  if (files.length === 0) return null;
  return {
    target: files[0],
    extra: files.length > 1 ? t('summary.more_files', { count: files.length }, locale) : '',
  };
}

function parseArguments(rawArguments) {
  if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return { args: rawArguments, rawText: '' };
  }
  if (typeof rawArguments !== 'string') return { args: null, rawText: '' };
  const rawText = rawArguments.trim();
  if (rawText === '') return { args: null, rawText: '' };
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { args: parsed, rawText };
  } catch {
    // Streaming or invalid argument JSON falls back to its first raw line, as DSH does.
  }
  return { args: null, rawText };
}

function rawFallback(rawText, locale = currentLocale()) {
  const text = sanitizeSummary(firstLine(rawText), { locale });
  return text === '' ? null : { target: text, asCode: true };
}

function descriptionSummary(args, locale = currentLocale()) {
  const description = pickString(args, ['description']);
  if (!description) return null;
  const text = sanitizeSummary(description.value, { locale });
  return text === '' ? null : { target: text, asCode: true };
}

function pathSummary(args, locale = currentLocale()) {
  for (const field of ['file_path', 'path']) {
    const value = args[field];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const text = sanitizeSummary(value, { basename: PATH_FIELDS.has(field), locale });
    if (text !== '') return { target: text, asCode: true };
  }
  return null;
}

function stringValueSummary(value, locale = currentLocale()) {
  if (typeof value === 'string') {
    const text = sanitizeSummary(value, { locale });
    return text === '' ? null : text;
  }
  if (!Array.isArray(value)) return null;
  const items = value.filter((item) => typeof item === 'string' && item.trim() !== '');
  if (items.length === 0) return null;
  const shown = items.slice(0, 3).map(firstLine).join(', ');
  const more = items.length > 3 ? t('summary.more_items', { count: items.length }, locale) : '';
  const text = sanitizeSummary(`${shown}${more}`, { locale });
  return text === '' ? null : text;
}

function genericValueSummary(args, locale = currentLocale()) {
  const entries = Object.entries(args).map(([key, value]) => ({ key: key.toLowerCase(), value }));
  for (const wanted of SUMMARY_KEY_PRIORITY) {
    const hit = entries.find((entry) => entry.key === wanted);
    if (!hit) continue;
    const text = stringValueSummary(hit.value, locale);
    if (text !== null) return { target: text, asCode: false };
  }
  for (const entry of entries) {
    if (SUMMARY_NOISE_KEYS.has(entry.key)) continue;
    const text = stringValueSummary(entry.value, locale);
    if (text !== null) return { target: text, asCode: false };
  }
  return null;
}

function genUiSpecSummary(spec, locale = currentLocale()) {
  let value = spec;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const title = typeof value.title === 'string' ? sanitizeSummary(value.title, { locale }) : '';
  const count = Array.isArray(value.items) ? value.items.length : 0;
  if (title !== '' && count > 0) {
    return { target: `${title} · ${t('summary.element_count', { count }, locale)}`, asCode: false };
  }
  if (title !== '') return { target: title, asCode: false };
  if (count > 0) return { target: t('summary.element_count', { count }, locale), asCode: false };
  return null;
}

function specializedSummary(name, args, locale = currentLocale()) {
  if (name === 'apply_patch') {
    const patch = patchFileSummary(args.input ?? args.patch, locale);
    return patch ? { target: patch.target, asCode: true, extra: patch.extra } : null;
  }
  if (name === 'read' || name === 'read_image' || name === 'write' || name === 'edit') {
    return pathSummary(args, locale) ?? descriptionSummary(args, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'skill') {
    const skill = pickString(args, ['name']);
    if (skill) {
      const text = sanitizeSummary(skill.value, { locale });
      if (text !== '') return { target: text, asCode: true };
    }
    return descriptionSummary(args, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'ask_user_question') {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const question = questions.find((item) => item && typeof item.question === 'string' && item.question.trim() !== '');
    if (question) {
      const text = sanitizeSummary(question.question, { locale });
      if (text !== '') return { target: text, asCode: false };
    }
    return descriptionSummary(args, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'pwsh' || name === 'bash') {
    return descriptionSummary(args, locale)
      ?? pickStringSummary(args, ['command'], true, locale)
      ?? genericValueSummary(args, locale);
  }
  if (name === 'web_search') {
    const fromDescription = descriptionSummary(args, locale);
    if (fromDescription) return fromDescription;
    if (Array.isArray(args.queries)) {
      const queries = args.queries.filter((item) => typeof item === 'string' && item.trim() !== '');
      if (queries.length > 0) {
        const text = sanitizeSummary(queries.map(firstLine).join(', '), { locale });
        if (text !== '') return { target: text, asCode: true };
      }
    }
    return pickStringSummary(args, ['query'], true, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'web_fetch') {
    return descriptionSummary(args, locale)
      ?? pickStringSummary(args, ['url'], true, locale)
      ?? genericValueSummary(args, locale);
  }
  if (name === 'grep' || name === 'glob') {
    return descriptionSummary(args, locale)
      ?? pickStringSummary(args, ['pattern', 'query'], true, locale)
      ?? genericValueSummary(args, locale);
  }
  if (name === 'subagent' || name === 'subagent_fork' || name === 'subagent_claude_code' || name === 'subagent_codex') {
    const description = descriptionSummary(args, locale);
    if (description) return description;
    const prompt = pickString(args, ['prompt']);
    if (prompt) {
      const text = sanitizeSummary(prompt.value, { locale });
      if (text !== '') return { target: text, asCode: false };
    }
    return null;
  }
  if (name === 'colleague_delegate_coding') {
    const description = descriptionSummary(args, locale);
    if (description) return description;
    const task = pickString(args, ['task']);
    if (task) {
      const text = sanitizeSummary(task.value, { locale });
      if (text !== '') return { target: text, asCode: false };
    }
    return null;
  }
  if (name === 'colleague_coding_changes') {
    const action = args?.action === 'apply'
      ? '应用改动'
      : (args?.action === 'discard' ? '丢弃工作树改动' : '查看差异');
    return { target: action, asCode: false };
  }
  if (name === 'cua' || name === 'cua_run_code') {
    return descriptionSummary(args, locale);
  }
  if (name === 'send_message' || name === 'interrupt_agent') {
    return pickStringSummary(args, ['agent'], true, locale)
      ?? descriptionSummary(args, locale)
      ?? genericValueSummary(args, locale);
  }
  if (name === 'wait_agent' || name === 'list_agents' || name === 'list_subagent_models') {
    return descriptionSummary(args, locale) ?? null;
  }
  if (name === 'team_task_create') {
    return pickStringSummary(args, ['subject'], false, locale)
      ?? descriptionSummary(args, locale)
      ?? genericValueSummary(args, locale);
  }
  if (name === 'team_task_get') {
    return pickStringSummary(args, ['task_id'], true, locale)
      ?? descriptionSummary(args, locale)
      ?? genericValueSummary(args, locale);
  }
  if (name === 'team_task_update') {
    const taskId = pickString(args, ['task_id']);
    if (taskId) {
      const target = sanitizeSummary(taskId.value, { locale });
      if (target !== '') {
        const actionLabel = typeof args.action === 'string' && args.action !== ''
          ? (Object.hasOwn(TEAM_TASK_ACTION_LABELS, args.action)
            ? t(`team_task.${args.action}`, {}, locale)
            : sanitizeSummary(args.action, { locale }))
          : '';
        return {
          target,
          asCode: true,
          extra: actionLabel === '' ? '' : t('summary.team_task_action', { action: actionLabel }, locale),
        };
      }
    }
    return descriptionSummary(args, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'colleague_switch_workspace') {
    const target = [args.workspace, args.subdir].filter((value) => typeof value === 'string' && value.trim() !== '').join(' / ');
    const text = sanitizeSummary(target, { locale });
    return text === '' ? null : { target: text, asCode: true };
  }
  if (name === 'colleague_send_attachment') {
    return pickStringSummary(args, ['path'], true, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'colleague_memory_search' || name === 'colleague_history_search') {
    return pickStringSummary(args, ['query'], true, locale)
      ?? pickStringSummary(args, ['message_ids'], true, locale)
      ?? genericValueSummary(args, locale);
  }
  if (name === 'colleague_route_midrun_messages') {
    const count = Array.isArray(args.decisions) ? args.decisions.length : 0;
    return count > 0
      ? { target: t('summary.decision_count', { count }, locale), asCode: false }
      : genericValueSummary(args, locale);
  }
  if (name === 'colleague_read_attachments') {
    return pickStringSummary(args, ['message_id'], true, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'colleague_memory_save') {
    return pickStringSummary(args, ['content'], false, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'colleague_memory_forget') {
    return pickStringSummary(args, ['id'], true, locale) ?? genericValueSummary(args, locale);
  }
  if (name === 'colleague_request_sensitive_share') {
    const parts = [
      pickStringSummary(args, ['category'], false, locale)?.target,
      pickStringSummary(args, ['purpose'], false, locale)?.target,
    ].filter(Boolean);
    const text = sanitizeSummary(parts.join(' · '), { locale });
    return text === '' ? null : { target: text, asCode: false };
  }
  if (name === 'present') {
    const files = Array.isArray(args.files)
      ? args.files.filter((item) => item && typeof item.path === 'string' && item.path.trim() !== '')
      : [];
    if (files.length === 0) return null;
    const first = sanitizeSummary(files[0].path, { basename: true, locale });
    if (first === '') return null;
    return {
      target: first,
      asCode: true,
      extra: files.length > 1 ? t('summary.more_files', { count: files.length }, locale) : '',
    };
  }
  if (name === 'deja_blame' || name === 'dsh_im_return_file') return pathSummary(args, locale);
  if (name === 'timeline_tree') {
    return descriptionSummary(args, locale) ?? pickStringSummary(args, ['title', 'id'], true, locale);
  }
  if (name === 'timeline_tasks') {
    const tasks = Array.isArray(args.tasks) ? args.tasks : [];
    if (tasks.length > 0) return { target: t('summary.task_count', { count: tasks.length }, locale), asCode: false };
    return pickStringSummary(args, ['tree'], true, locale);
  }
  if (name === 'timeline_read') {
    return pickStringSummary(args, ['task'], true, locale)
      ?? pickStringSummary(args, ['report', 'annotation'], false, locale)
      ?? pickStringSummary(args, ['tree'], true, locale);
  }
  if (name === 'timeline_pull') return pickStringSummary(args, ['tree'], true, locale);
  if (name === 'timeline_reply') {
    return pickStringSummary(args, ['text'], false, locale) ?? pickStringSummary(args, ['id'], true, locale);
  }
  if (name === 'render_ui' || name === 'validate_dsh_ui') return genUiSpecSummary(args.spec, locale);
  if (name === 'write_visual_file') {
    return pickStringSummary(args, ['name'], true, locale)
      ?? (typeof args.content === 'string' && args.content.trim() !== ''
        ? { target: t('summary.character_count', { count: args.content.length }, locale), asCode: false }
        : null);
  }
  if (name === 'terminal_send') {
    return pickStringSummary(args, ['text'], false, locale) ?? pickStringSummary(args, ['sessionId'], true, locale);
  }
  return descriptionSummary(args, locale) ?? genericValueSummary(args, locale);
}

function pickStringSummary(args, keys, asCode, locale = currentLocale()) {
  const picked = pickString(args, keys);
  if (!picked) return null;
  const text = sanitizeSummary(picked.value, { locale });
  if (text === '') return null;
  return { target: text, asCode };
}

function titleFor(name, args, locale = currentLocale()) {
  if (name === 'lsp' && args && typeof args.operation === 'string' && Object.hasOwn(LSP_TITLES, args.operation)) {
    return t(`lsp.${args.operation}`, {}, locale);
  }
  return Object.hasOwn(TOOL_TITLES, name) ? t(`tool.${name}`, {}, locale) : '';
}

function sanitizeHintTitle(value, locale = currentLocale()) {
  const text = sanitizeSummary(value, { locale });
  const chars = Array.from(text);
  return chars.length > HINT_TITLE_MAX_CHARS ? `${chars.slice(0, HINT_TITLE_MAX_CHARS).join('')}…` : text;
}

// 工具定义自带的 presentCall 标题（DSH 新工具常见，如 timeline/goal/terminal）作为静态标题表之外的补充。
export function describeToolHint(definition, rawArguments, locale = currentLocale()) {
  if (!definition || typeof definition !== 'object' || typeof definition.presentCall !== 'function') return null;
  const { args } = parseArguments(rawArguments);
  if (!args) return null;
  try {
    const view = definition.presentCall(args);
    const title = sanitizeHintTitle(view?.title, locale);
    return title === '' ? null : { title };
  } catch {
    // 工具自带的展示标题只是补充信息，失败时退回静态标题和参数摘要。
    return null;
  }
}

export function describeToolCall(nameRaw, rawArguments, hint = null, locale = currentLocale()) {
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  const { args, rawText } = parseArguments(rawArguments);
  const title = titleFor(name, args, locale);
  if (title === '') {
    const summary = args
      ? (descriptionSummary(args, locale) ?? genericValueSummary(args, locale))
      : rawFallback(rawText, locale);
    const mcp = parseMcpName(name);
    if (mcp) {
      const serverTitle = Object.hasOwn(MCP_SERVER_TITLES, mcp.server)
        ? t(`mcp.${mcp.server}`, {}, locale)
        : '';
      const head = serverTitle === '' ? `${mcp.server} · ${mcp.tool}` : mcp.tool;
      return {
        action: serverTitle === '' ? t('fallback.tool_call', {}, locale) : serverTitle,
        known: serverTitle !== '',
        target: [head, summary?.target ?? ''].filter((part) => part !== '').join(' · '),
        targetExtra: '',
        targetAsCode: true,
      };
    }
    const hintTitle = sanitizeHintTitle(hint?.title, locale);
    if (hintTitle !== '') {
      return {
        action: hintTitle,
        known: true,
        target: summary?.target ?? '',
        targetExtra: '',
        targetAsCode: summary?.asCode ?? false,
      };
    }
    // DSH's generic row: “工具调用 · <wire name> · <summary>”.
    const parts = [name || t('fallback.tool', {}, locale), summary?.target ?? ''].filter((part) => part !== '');
    return {
      action: t('fallback.tool_call', {}, locale),
      known: false,
      target: parts.join(' · '),
      targetExtra: '',
      targetAsCode: summary?.asCode ?? false,
    };
  }
  const summary = args
    ? (specializedSummary(name, args, locale) ?? descriptionSummary(args, locale))
    : rawFallback(rawText, locale);
  return {
    action: title,
    known: true,
    target: summary?.target ?? '',
    targetExtra: summary?.extra ?? '',
    targetAsCode: summary?.asCode ?? false,
  };
}

export function stripActionEllipsis(action) {
  return String(action ?? '').replace(/…+$/, '');
}
