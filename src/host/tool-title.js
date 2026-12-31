// Mirrors the collapsed tool row DSH Web Client renders
// (@deepseek-ai/dsh-client-ui-conversation tool.title.* and
// @deepseek-ai/dsh-client-ui-tool tool-call-model, DSH 0.4.0-rc.2):
// a fixed localized title plus the first-line argument summary.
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

const LSP_TITLES = Object.freeze({
  goToDefinition: '查找定义',
  findReferences: '查找引用',
  goToImplementation: '查找实现',
  hover: '查看符号信息',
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

const TOOL_TITLES = Object.freeze({ ...DSH_TOOL_TITLES, ...PLUGIN_TOOL_TITLES });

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

function redactSensitiveSummary(text) {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:t|sk|pk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9._-]{8,}\b/gi, '[已隐藏]')
    .replace(/(--?(?:token|secret|password|passwd|api[_-]?key))(?:\s+|=)(\S+)/gi, '$1 [已隐藏]')
    .replace(/\b(token|secret|password|passwd|api[_-]?key)\b\s*[=:]\s*("[^"]*"|'[^']*'|\S+)/gi, '$1=[已隐藏]');
}

function sanitizeSummary(value, { basename = false } = {}) {
  let text = firstLine(value);
  if (text === '') return '';
  text = redactSensitiveSummary(text).replace(/`/g, '｀').replace(/\s+/g, ' ').trim();
  if (basename) {
    const parts = text.split(/[\\/]+/).filter((part) => part !== '');
    if (parts.length > 0) text = parts.at(-1);
  }
  const chars = Array.from(text);
  if (chars.length > SUMMARY_MAX_CHARS) text = `${chars.slice(0, SUMMARY_MAX_CHARS).join('')}…`;
  return text;
}

function patchFileSummary(input) {
  if (typeof input !== 'string') return null;
  const files = [];
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File):\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const file = sanitizeSummary(match[1], { basename: true });
    if (file !== '') files.push(file);
  }
  if (files.length === 0) return null;
  return { target: files[0], extra: files.length > 1 ? `等 ${files.length} 个文件` : '' };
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

function rawFallback(rawText) {
  const text = sanitizeSummary(firstLine(rawText));
  return text === '' ? null : { target: text, asCode: true };
}

function descriptionSummary(args) {
  const description = pickString(args, ['description']);
  if (!description) return null;
  const text = sanitizeSummary(description.value);
  return text === '' ? null : { target: text, asCode: true };
}

function pathSummary(args) {
  for (const field of ['file_path', 'path']) {
    const value = args[field];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const text = sanitizeSummary(value, { basename: PATH_FIELDS.has(field) });
    if (text !== '') return { target: text, asCode: true };
  }
  return null;
}

function stringValueSummary(value) {
  if (typeof value === 'string') {
    const text = sanitizeSummary(value);
    return text === '' ? null : text;
  }
  if (!Array.isArray(value)) return null;
  const items = value.filter((item) => typeof item === 'string' && item.trim() !== '');
  if (items.length === 0) return null;
  const shown = items.slice(0, 3).map(firstLine).join(', ');
  const more = items.length > 3 ? ` 等 ${items.length} 项` : '';
  const text = sanitizeSummary(`${shown}${more}`);
  return text === '' ? null : text;
}

function genericValueSummary(args) {
  const entries = Object.entries(args).map(([key, value]) => ({ key: key.toLowerCase(), value }));
  for (const wanted of SUMMARY_KEY_PRIORITY) {
    const hit = entries.find((entry) => entry.key === wanted);
    if (!hit) continue;
    const text = stringValueSummary(hit.value);
    if (text !== null) return { target: text, asCode: false };
  }
  for (const entry of entries) {
    if (SUMMARY_NOISE_KEYS.has(entry.key)) continue;
    const text = stringValueSummary(entry.value);
    if (text !== null) return { target: text, asCode: false };
  }
  return null;
}

function genUiSpecSummary(spec) {
  let value = spec;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const title = typeof value.title === 'string' ? sanitizeSummary(value.title) : '';
  const count = Array.isArray(value.items) ? value.items.length : 0;
  if (title !== '' && count > 0) return { target: `${title} · ${count} 个元素`, asCode: false };
  if (title !== '') return { target: title, asCode: false };
  if (count > 0) return { target: `${count} 个元素`, asCode: false };
  return null;
}

function specializedSummary(name, args) {
  if (name === 'apply_patch') {
    const patch = patchFileSummary(args.input ?? args.patch);
    return patch ? { target: patch.target, asCode: true, extra: patch.extra } : null;
  }
  if (name === 'read' || name === 'read_image' || name === 'write' || name === 'edit') {
    return pathSummary(args) ?? descriptionSummary(args) ?? genericValueSummary(args);
  }
  if (name === 'skill') {
    const skill = pickString(args, ['name']);
    if (skill) {
      const text = sanitizeSummary(skill.value);
      if (text !== '') return { target: text, asCode: true };
    }
    return descriptionSummary(args) ?? genericValueSummary(args);
  }
  if (name === 'ask_user_question') {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const question = questions.find((item) => item && typeof item.question === 'string' && item.question.trim() !== '');
    if (question) {
      const text = sanitizeSummary(question.question);
      if (text !== '') return { target: text, asCode: false };
    }
    return descriptionSummary(args) ?? genericValueSummary(args);
  }
  if (name === 'pwsh' || name === 'bash') {
    return descriptionSummary(args)
      ?? pickStringSummary(args, ['command'], true)
      ?? genericValueSummary(args);
  }
  if (name === 'web_search') {
    const fromDescription = descriptionSummary(args);
    if (fromDescription) return fromDescription;
    if (Array.isArray(args.queries)) {
      const queries = args.queries.filter((item) => typeof item === 'string' && item.trim() !== '');
      if (queries.length > 0) {
        const text = sanitizeSummary(queries.map(firstLine).join(', '));
        if (text !== '') return { target: text, asCode: true };
      }
    }
    return pickStringSummary(args, ['query'], true) ?? genericValueSummary(args);
  }
  if (name === 'web_fetch') {
    return descriptionSummary(args) ?? pickStringSummary(args, ['url'], true) ?? genericValueSummary(args);
  }
  if (name === 'grep' || name === 'glob') {
    return descriptionSummary(args)
      ?? pickStringSummary(args, ['pattern', 'query'], true)
      ?? genericValueSummary(args);
  }
  if (name === 'subagent' || name === 'subagent_fork' || name === 'subagent_claude_code' || name === 'subagent_codex') {
    const description = descriptionSummary(args);
    if (description) return description;
    const prompt = pickString(args, ['prompt']);
    if (prompt) {
      const text = sanitizeSummary(prompt.value);
      if (text !== '') return { target: text, asCode: false };
    }
    return null;
  }
  if (name === 'cua' || name === 'cua_run_code') {
    return descriptionSummary(args);
  }
  if (name === 'send_message' || name === 'interrupt_agent') {
    return pickStringSummary(args, ['agent'], true) ?? descriptionSummary(args) ?? genericValueSummary(args);
  }
  if (name === 'wait_agent' || name === 'list_agents' || name === 'list_subagent_models') {
    return descriptionSummary(args) ?? null;
  }
  if (name === 'team_task_create') {
    return pickStringSummary(args, ['subject'], false) ?? descriptionSummary(args) ?? genericValueSummary(args);
  }
  if (name === 'team_task_get') {
    return pickStringSummary(args, ['task_id'], true) ?? descriptionSummary(args) ?? genericValueSummary(args);
  }
  if (name === 'team_task_update') {
    const taskId = pickString(args, ['task_id']);
    if (taskId) {
      const target = sanitizeSummary(taskId.value);
      if (target !== '') {
        const action = typeof args.action === 'string' && args.action !== ''
          ? (TEAM_TASK_ACTION_LABELS[args.action] ?? sanitizeSummary(args.action))
          : '';
        return { target, asCode: true, extra: action === '' ? '' : `（${action}）` };
      }
    }
    return descriptionSummary(args) ?? genericValueSummary(args);
  }
  if (name === 'colleague_switch_workspace') {
    const target = [args.workspace, args.subdir].filter((value) => typeof value === 'string' && value.trim() !== '').join(' / ');
    const text = sanitizeSummary(target);
    return text === '' ? null : { target: text, asCode: true };
  }
  if (name === 'colleague_send_attachment') {
    return pickStringSummary(args, ['path'], true) ?? genericValueSummary(args);
  }
  if (name === 'colleague_memory_search' || name === 'colleague_history_search') {
    return pickStringSummary(args, ['query'], true) ?? pickStringSummary(args, ['message_ids'], true) ?? genericValueSummary(args);
  }
  if (name === 'colleague_route_midrun_messages') {
    const count = Array.isArray(args.decisions) ? args.decisions.length : 0;
    return count > 0 ? { target: `${count} 条`, asCode: false } : genericValueSummary(args);
  }
  if (name === 'colleague_read_attachments') {
    return pickStringSummary(args, ['message_id'], true) ?? genericValueSummary(args);
  }
  if (name === 'colleague_memory_save') {
    return pickStringSummary(args, ['content'], false) ?? genericValueSummary(args);
  }
  if (name === 'colleague_memory_forget') {
    return pickStringSummary(args, ['id'], true) ?? genericValueSummary(args);
  }
  if (name === 'colleague_request_sensitive_share') {
    const parts = [
      pickStringSummary(args, ['category'], false)?.target,
      pickStringSummary(args, ['purpose'], false)?.target,
    ].filter(Boolean);
    const text = sanitizeSummary(parts.join(' · '));
    return text === '' ? null : { target: text, asCode: false };
  }
  if (name === 'present') {
    const files = Array.isArray(args.files)
      ? args.files.filter((item) => item && typeof item.path === 'string' && item.path.trim() !== '')
      : [];
    if (files.length === 0) return null;
    const first = sanitizeSummary(files[0].path, { basename: true });
    if (first === '') return null;
    return { target: first, asCode: true, extra: files.length > 1 ? `等 ${files.length} 个文件` : '' };
  }
  if (name === 'deja_blame' || name === 'dsh_im_return_file') return pathSummary(args);
  if (name === 'timeline_tree') {
    return descriptionSummary(args) ?? pickStringSummary(args, ['title', 'id'], true);
  }
  if (name === 'timeline_tasks') {
    const tasks = Array.isArray(args.tasks) ? args.tasks : [];
    if (tasks.length > 0) return { target: `${tasks.length} 个任务`, asCode: false };
    return pickStringSummary(args, ['tree'], true);
  }
  if (name === 'timeline_read') {
    return pickStringSummary(args, ['task'], true)
      ?? pickStringSummary(args, ['report', 'annotation'], false)
      ?? pickStringSummary(args, ['tree'], true);
  }
  if (name === 'timeline_pull') return pickStringSummary(args, ['tree'], true);
  if (name === 'timeline_reply') return pickStringSummary(args, ['text'], false) ?? pickStringSummary(args, ['id'], true);
  if (name === 'render_ui' || name === 'validate_dsh_ui') return genUiSpecSummary(args.spec);
  if (name === 'write_visual_file') {
    return pickStringSummary(args, ['name'], true)
      ?? (typeof args.content === 'string' && args.content.trim() !== ''
        ? { target: `${args.content.length} 字符`, asCode: false }
        : null);
  }
  if (name === 'terminal_send') {
    return pickStringSummary(args, ['text'], false) ?? pickStringSummary(args, ['sessionId'], true);
  }
  return descriptionSummary(args) ?? genericValueSummary(args);
}

function pickStringSummary(args, keys, asCode) {
  const picked = pickString(args, keys);
  if (!picked) return null;
  const text = sanitizeSummary(picked.value);
  if (text === '') return null;
  return { target: text, asCode };
}

function titleFor(name, args) {
  if (name === 'lsp' && args && typeof args.operation === 'string' && Object.hasOwn(LSP_TITLES, args.operation)) {
    return LSP_TITLES[args.operation];
  }
  return TOOL_TITLES[name] ?? '';
}

function sanitizeHintTitle(value) {
  const text = sanitizeSummary(value);
  const chars = Array.from(text);
  return chars.length > HINT_TITLE_MAX_CHARS ? `${chars.slice(0, HINT_TITLE_MAX_CHARS).join('')}…` : text;
}

// 工具定义自带的 presentCall 标题（DSH 新工具常见，如 timeline/goal/terminal）作为静态标题表之外的补充。
export function describeToolHint(definition, rawArguments) {
  if (!definition || typeof definition !== 'object' || typeof definition.presentCall !== 'function') return null;
  const { args } = parseArguments(rawArguments);
  if (!args) return null;
  try {
    const view = definition.presentCall(args);
    const title = sanitizeHintTitle(view?.title);
    return title === '' ? null : { title };
  } catch {
    // 工具自带的展示标题只是补充信息，失败时退回静态标题和参数摘要。
    return null;
  }
}

export function describeToolCall(nameRaw, rawArguments, hint = null) {
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  const { args, rawText } = parseArguments(rawArguments);
  const title = titleFor(name, args);
  if (title === '') {
    const summary = args
      ? (descriptionSummary(args) ?? genericValueSummary(args))
      : rawFallback(rawText);
    const mcp = parseMcpName(name);
    if (mcp) {
      const serverTitle = Object.hasOwn(MCP_SERVER_TITLES, mcp.server) ? MCP_SERVER_TITLES[mcp.server] : '';
      const head = serverTitle === '' ? `${mcp.server} · ${mcp.tool}` : mcp.tool;
      return {
        action: serverTitle === '' ? '工具调用' : serverTitle,
        known: serverTitle !== '',
        target: [head, summary?.target ?? ''].filter((part) => part !== '').join(' · '),
        targetExtra: '',
        targetAsCode: true,
      };
    }
    const hintTitle = sanitizeHintTitle(hint?.title);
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
    const parts = [name || '工具', summary?.target ?? ''].filter((part) => part !== '');
    return {
      action: '工具调用',
      known: false,
      target: parts.join(' · '),
      targetExtra: '',
      targetAsCode: summary?.asCode ?? false,
    };
  }
  const summary = args ? (specializedSummary(name, args) ?? descriptionSummary(args)) : rawFallback(rawText);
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
