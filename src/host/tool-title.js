// Mirrors the collapsed tool row DSH Web Client renders
// (@deepseek-ai/dsh-client-ui-conversation tool.title.* and
// @deepseek-ai/dsh-client-ui-tool tool-call-model, DSH 0.4.0-rc.1):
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

// Plugin-owned tools have no DSH title, so the card keeps its own short labels.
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
  // CUA 顶层调用在 DSH 里按“操作电脑”活动行展示，摘要取程序描述。
  cua: '操作电脑',
  cua_run_code: '操作电脑',
});

const TOOL_TITLES = Object.freeze({ ...DSH_TOOL_TITLES, ...PLUGIN_TOOL_TITLES });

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

function pickString(args, keys) {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return { value, key };
  }
  return null;
}

function firstStringValue(args) {
  for (const value of Object.values(args)) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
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

function genericValueSummary(args, rawText) {
  const first = firstStringValue(args);
  if (first !== '') {
    const text = sanitizeSummary(first);
    if (text !== '') return { target: text, asCode: false };
  }
  return rawFallback(rawText);
}

function specializedSummary(name, args, rawText) {
  if (name === 'apply_patch') {
    const patch = patchFileSummary(args.input ?? args.patch);
    return patch ? { target: patch.target, asCode: true, extra: patch.extra } : null;
  }
  if (name === 'read' || name === 'read_image' || name === 'write' || name === 'edit') {
    return pathSummary(args) ?? descriptionSummary(args) ?? genericValueSummary(args, rawText);
  }
  if (name === 'skill') {
    const skill = pickString(args, ['name']);
    if (skill) {
      const text = sanitizeSummary(skill.value);
      if (text !== '') return { target: text, asCode: true };
    }
    return descriptionSummary(args) ?? genericValueSummary(args, rawText);
  }
  if (name === 'ask_user_question') {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const question = questions.find((item) => item && typeof item.question === 'string' && item.question.trim() !== '');
    if (question) {
      const text = sanitizeSummary(question.question);
      if (text !== '') return { target: text, asCode: false };
    }
    return descriptionSummary(args) ?? genericValueSummary(args, rawText);
  }
  if (name === 'pwsh' || name === 'bash') {
    return descriptionSummary(args)
      ?? pickStringSummary(args, ['command'], true)
      ?? genericValueSummary(args, rawText);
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
    return pickStringSummary(args, ['query'], true) ?? genericValueSummary(args, rawText);
  }
  if (name === 'web_fetch') {
    return descriptionSummary(args) ?? pickStringSummary(args, ['url'], true) ?? genericValueSummary(args, rawText);
  }
  if (name === 'grep' || name === 'glob') {
    return descriptionSummary(args)
      ?? pickStringSummary(args, ['pattern', 'query'], true)
      ?? genericValueSummary(args, rawText);
  }
  if (name === 'subagent' || name === 'subagent_fork') {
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
    return pickStringSummary(args, ['agent'], true) ?? descriptionSummary(args) ?? genericValueSummary(args, rawText);
  }
  if (name === 'wait_agent' || name === 'list_agents' || name === 'list_subagent_models') {
    return descriptionSummary(args) ?? null;
  }
  if (name === 'team_task_create') {
    return pickStringSummary(args, ['subject'], false) ?? descriptionSummary(args) ?? genericValueSummary(args, rawText);
  }
  if (name === 'team_task_get') {
    return pickStringSummary(args, ['task_id'], true) ?? descriptionSummary(args) ?? genericValueSummary(args, rawText);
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
    return descriptionSummary(args) ?? genericValueSummary(args, rawText);
  }
  if (name === 'colleague_switch_workspace') {
    const target = [args.workspace, args.subdir].filter((value) => typeof value === 'string' && value.trim() !== '').join(' / ');
    const text = sanitizeSummary(target);
    return text === '' ? null : { target: text, asCode: true };
  }
  if (name === 'colleague_send_attachment') {
    return pickStringSummary(args, ['path'], true) ?? genericValueSummary(args, rawText);
  }
  if (name === 'colleague_memory_search' || name === 'colleague_history_search') {
    return pickStringSummary(args, ['query'], true) ?? pickStringSummary(args, ['message_ids'], true) ?? genericValueSummary(args, rawText);
  }
  if (name === 'colleague_route_midrun_messages') {
    const count = Array.isArray(args.decisions) ? args.decisions.length : 0;
    return count > 0 ? { target: `${count} 条`, asCode: false } : genericValueSummary(args, rawText);
  }
  if (name === 'colleague_read_attachments') {
    return pickStringSummary(args, ['message_id'], true) ?? genericValueSummary(args, rawText);
  }
  if (name === 'colleague_memory_save') {
    return pickStringSummary(args, ['content'], false) ?? genericValueSummary(args, rawText);
  }
  if (name === 'colleague_memory_forget') {
    return pickStringSummary(args, ['id'], true) ?? genericValueSummary(args, rawText);
  }
  return descriptionSummary(args) ?? genericValueSummary(args, rawText);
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

export function describeToolCall(nameRaw, rawArguments) {
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  const { args, rawText } = parseArguments(rawArguments);
  const title = titleFor(name, args);
  if (title === '') {
    // DSH's generic row: “工具调用 · <wire name> · <summary>”.
    const summary = args
      ? (descriptionSummary(args) ?? genericValueSummary(args, rawText))
      : rawFallback(rawText);
    const parts = [name || '工具', summary?.target ?? ''].filter((part) => part !== '');
    return {
      action: '工具调用',
      known: false,
      target: parts.join(' · '),
      targetExtra: '',
      targetAsCode: summary?.asCode ?? false,
    };
  }
  const summary = args ? (specializedSummary(name, args, rawText) ?? descriptionSummary(args)) : rawFallback(rawText);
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
