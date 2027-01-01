import {
  CODING_CHANGES_TOOL_NAME,
  CODING_DELEGATION_TOOL_NAME,
} from './tool-names.js';
import {
  applyWorktreeChanges,
  discardWorktree,
  inspectGitWorkspace,
  reviewWorktreeChanges,
  runGit,
} from './coding-workspace.js';
import { setTimeout as defaultSetTimeout, clearTimeout as defaultClearTimeout } from 'node:timers';

export { CODING_CHANGES_TOOL_NAME, CODING_DELEGATION_TOOL_NAME };

export const CODING_DELEGATION_SECTION = 'colleague:coding-delegation';
export const DEFAULT_CODING_TIMEOUT_MS = 30 * 60 * 1000;

export const CODING_EXPERTS = Object.freeze([
  Object.freeze({ id: 'codex', provider: 'codex', label: 'Codex' }),
  Object.freeze({ id: 'claude-code', provider: 'claude-code', label: 'Claude Code' }),
]);

const CODEX_MENTION = /(?:^|[^a-z0-9])codex(?=$|[^a-z0-9])/i;
const CLAUDE_CODE_MENTION = /(?:^|[^a-z0-9])claude[\s_-]*code(?=$|[^a-z0-9])/i;

function safeErrorMessage(error) {
  const text = error instanceof Error ? error.message : String(error ?? '');
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned === '' ? '未知错误' : cleaned.slice(0, 300);
}

function expertLabel(id) {
  return CODING_EXPERTS.find((expert) => expert.id === id)?.label ?? id;
}

export function getAvailableCodingExperts(subagents) {
  if (!subagents || typeof subagents.getProvider !== 'function') return [];
  const available = [];
  for (const expert of CODING_EXPERTS) {
    try {
      if (subagents.getProvider(expert.provider)) available.push(expert);
    } catch {
      // Provider lookup is advisory; an unavailable provider must not break the colleague.
    }
  }
  return available;
}

export function detectCodingExpertMentions(text) {
  const value = typeof text === 'string' ? text : '';
  if (value === '') return [];
  return CODING_EXPERTS
    .filter((expert) => (expert.id === 'codex' ? CODEX_MENTION : CLAUDE_CODE_MENTION).test(value))
    .map((expert) => expert.id);
}

export function buildCodingDelegationPrompt({
  enabled = true,
  experts = [],
  toolReady = false,
  userText = '',
  timeoutMinutes = 30,
} = {}) {
  const available = Array.isArray(experts)
    ? experts.filter((expert) => expert && typeof expert.id === 'string' && expert.id !== '')
    : [];
  const mentions = detectCodingExpertMentions(userText);

  if (!enabled) {
    return [
      '【编码专家委派】管理员已关闭外部编码专家能力。不要调用 `colleague_delegate_coding`；如果用户点名 Codex 或 Claude Code，说明该能力已被管理员关闭，并可用 DSH 自己的工具继续帮助。',
    ].join('\n');
  }

  if (available.length === 0) {
    const prefix = mentions.length > 0 ? '本轮用户提到了外部编码专家，但' : '';
    return [
      `【编码专家委派】${prefix}当前没有可用的外部编码专家（官方 Codex/Claude Code 插件未启用，或 DSH 子代理服务不可用）。不要调用 \`colleague_delegate_coding\`；用 DSH 自己的工具完成任务。`,
      '如果用户点名 Codex 或 Claude Code，说明需要在 DSH 插件页启用并登录对应官方插件；可询问是否由你直接做或改用已可用的专家。不要假装自己就是该专家，也不要偷偷调用命令行。',
    ].join('\n');
  }

  const list = available.map((expert) => `${expert.label}（${expert.id}）`).join('、');
  const lines = [
    `【编码专家委派】当前可用的外部编码专家：${list}。`,
    '你可以在适合时把编码任务交给外部专家，不是必须委派。用户明确点名某个专家时优先按点名处理；点名的专家不在可用列表时，说明它未启用或未注册，并询问是否改用可用专家或由你直接做，不要静默替换。',
    '委派时用 `colleague_delegate_coding`，提供完整、自包含的任务说明：目标、工作目录或仓库、约束、验收标准、不要做什么、输出要求。不要把完整聊天记录或整个记忆库交给它。',
    '委派后等待完成通知，核对结果和隔离工作树，再向用户汇报；不要冒充专家，不要编造内部步骤、token 用量或文件变更。受控模式下委派需要白名单成员批准；外部专家的模型、思考强度和进度由官方插件配置决定。',
    '外部专家在独立 Git 工作树中运行，不会直接改同事主工作区；委派要求当前工作区是干净的 Git 仓库，并且 DSH 工作树服务可用。完成后用 `colleague_coding_changes` 的 review 查看差异；把改动应用到主工作区前必须取得用户确认，再调用 apply；不需要改动时可在用户确认后调用 discard 清理。',
    `单个外部编码任务超过 ${timeoutMinutes} 分钟会自动中断并保留隔离工作树；任务超时或状态未知时，apply / discard 需要用户明确确认并传入 confirm: true。`,
    '已注册只代表官方提供方存在，启动仍可能因未登录、平台载荷或配置问题失败；失败时说明原因和管理员检查建议，不笼统说「不可用」。',
  ];
  if (!toolReady) {
    lines.push('委派工具当前未能注册，暂时不能委派；请用 DSH 自己的工具完成，并告知管理员检查插件日志。');
  }
  if (mentions.length > 0) {
    const unavailable = mentions.filter((id) => !available.some((expert) => expert.id === id));
    if (unavailable.length > 0) {
      lines.push(`本轮用户提到了 ${unavailable.map(expertLabel).join('、')}，但当前不可用；按上述规则说明原因和可用选项，不要静默替换。`);
    } else {
      lines.push(`本轮用户明确提到了 ${mentions.map(expertLabel).join('、')}；若任务适合，优先通过委派工具交给点名专家。`);
    }
  }
  return lines.join('\n');
}

export function createCodingDelegationController({
  agent,
  rootCtx = null,
  logger = console,
  getEnabled = () => true,
  getSubagents = () => null,
  getWorktrees = () => null,
  getCwd = () => '',
  restoreCwd = null,
  getStore = () => null,
  git = runGit,
  getTimeoutMs = () => DEFAULT_CODING_TIMEOUT_MS,
  now = () => Date.now(),
  setTimer = defaultSetTimeout,
  clearTimer = defaultClearTimeout,
} = {}) {
  if (!agent || typeof agent !== 'object') throw new TypeError('编码专家委派需要同事 Agent');
  const tools = agent.ctx?.tools;
  const active = new Set();
  const ended = new Set();
  const disposers = [];
  const registrations = new Map();
  const warnedNoRegister = new Set();
  const workspaces = new Map();
  let latestWorkspacePath = '';
  let loadedStore = null;
  let disposed = false;
  let starting = false;
  let lastUserText = '';
  const taskTimers = new Map();
  const taskControllers = new Map();
  let reconciling = null;
  let reconciledStore = null;

  const bind = (name, handler) => {
    if (!rootCtx || typeof rootCtx.on !== 'function') return;
    try {
      const dispose = rootCtx.on(name, handler, { global: true });
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      logger.warn?.(`[colleague-agent] 订阅 ${name} 失败，编码专家委派状态可能不完整：${safeErrorMessage(error)}`);
    }
  };
  bind('subagent/start', (info) => {
    if (info?.parentSessionId !== agent.id) return;
    if (!CODING_EXPERTS.some((expert) => expert.provider === info.provider)) return;
    if (typeof info.id === 'string' && info.id !== '') {
      ended.delete(info.id);
      active.add(info.id);
      const record = findRecordByChildId(info.id);
      if (record && (record.status === 'starting' || record.status === 'running')) {
        record.status = 'running';
        persistWorkspaces();
      }
    }
  });
  bind('subagent/end', (info) => {
    if (typeof info?.id === 'string') {
      finishTask(info.id, info.stopReason);
    }
  });

  const findRecordByChildId = (childId) => {
    for (const record of workspaces.values()) {
      if (record.childId === childId) return record;
    }
    return null;
  };

  const clearTaskTimer = (childId) => {
    const timer = taskTimers.get(childId);
    if (!timer) return;
    clearTimer(timer);
    taskTimers.delete(childId);
  };

  const clearTaskController = (childId) => {
    taskControllers.delete(childId);
  };

  const finishTask = (childId, stopReason = null, { preserveTimeout = true } = {}) => {
    active.delete(childId);
    ended.add(childId);
    clearTaskTimer(childId);
    clearTaskController(childId);
    const record = findRecordByChildId(childId);
    if (!record) return;
    if (preserveTimeout && record.status === 'timed_out') {
      persistWorkspaces();
      return;
    }
    const reason = typeof stopReason === 'string' ? stopReason : '';
    if (record.status === 'timed_out') {
      record.stopReason = 'timeout';
    } else if (reason === 'completed') {
      record.status = 'completed';
      record.stopReason = 'completed';
    } else if (reason === 'aborted') {
      record.status = 'cancelled';
      record.stopReason = 'aborted';
    } else if (reason === 'error' || reason === 'max-tokens' || reason === 'refusal') {
      record.status = 'failed';
      record.stopReason = reason;
    } else {
      record.status = 'completed';
      record.stopReason = reason || 'completed';
    }
    record.finishedAt = now();
    persistWorkspaces();
    sync({ userText: lastUserText });
  };

  const timeoutTask = (record) => {
    const childId = record.childId;
    if (!childId || !['starting', 'running'].includes(record.status)) return;
    if (!active.has(childId)) active.add(childId);
    const subagents = typeof getSubagents === 'function' ? getSubagents() : null;
    const controller = taskControllers.get(childId);
    if (controller && !controller.signal.aborted) {
      try {
        controller.abort(new Error('编码专家任务超时'));
      } catch {
        // AbortController.abort 不会失败；保留兼容包装。
      }
    }
    if (subagents && typeof subagents.interrupt === 'function') {
      try {
        subagents.interrupt(childId, { kind: 'ancestor', agent });
      } catch (error) {
        logger.warn?.(`[colleague-agent] 超时中断编码专家任务失败（${childId}）：${safeErrorMessage(error)}`);
      }
    }
    record.status = 'timed_out';
    record.stopReason = 'timeout';
    record.finishedAt = now();
    active.delete(childId);
    ended.add(childId);
    clearTaskTimer(childId);
    clearTaskController(childId);
    persistWorkspaces();
    sync({ userText: lastUserText });
    logger.warn?.(`[colleague-agent] 编码专家任务超时：${record.expert ?? ''} / ${childId} / ${record.path}`);
  };

  const scheduleTaskTimeout = (record) => {
    const childId = record.childId;
    if (!childId) return;
    clearTaskTimer(childId);
    const timeoutMs = resolveTimeoutMs();
    const startedAt = Number.isFinite(Number(record.startedAt)) ? Number(record.startedAt) : now();
    const deadlineAt = Number.isFinite(Number(record.deadlineAt))
      ? Number(record.deadlineAt)
      : startedAt + timeoutMs;
    record.deadlineAt = deadlineAt;
    const delay = Math.max(0, deadlineAt - now());
    const timer = setTimer(() => timeoutTask(record), delay);
    if (typeof timer.unref === 'function') timer.unref();
    taskTimers.set(childId, timer);
  };

  const resolveTimeoutMs = () => {
    let value;
    try {
      value = typeof getTimeoutMs === 'function' ? getTimeoutMs() : getTimeoutMs;
    } catch (error) {
      logger.warn?.(`[colleague-agent] 读取编码专家超时配置失败，使用默认值：${safeErrorMessage(error)}`);
      value = DEFAULT_CODING_TIMEOUT_MS;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : DEFAULT_CODING_TIMEOUT_MS;
  };

  const readEnabled = () => {
    try {
      return getEnabled() !== false;
    } catch (error) {
      logger.warn?.(`[colleague-agent] 读取编码专家开关失败，按关闭处理：${safeErrorMessage(error)}`);
      return false;
    }
  };

  const disposeTool = (name) => {
    const entry = registrations.get(name);
    if (!entry) return;
    registrations.delete(name);
    try {
      entry.dispose();
    } catch (error) {
      logger.warn?.(`[colleague-agent] 卸载 ${name} 工具失败：${safeErrorMessage(error)}`);
    }
  };

  const mountTool = (name, definition, nextSignature) => {
    const existing = registrations.get(name);
    if (existing && existing.signature === nextSignature) return true;
    if (existing) disposeTool(name);
    if (!tools || typeof tools.register !== 'function') {
      if (!warnedNoRegister.has(name)) {
        warnedNoRegister.add(name);
        logger.warn?.(`[colleague-agent] Agent 缺少工具注册能力，无法提供 ${name}`);
      }
      return false;
    }
    try {
      const dispose = tools.register(definition);
      registrations.set(name, {
        signature: nextSignature,
        dispose: typeof dispose === 'function' ? dispose : () => {},
      });
      return true;
    } catch (error) {
      logger.warn?.(`[colleague-agent] 注册 ${name} 工具失败：${safeErrorMessage(error)}`);
      return false;
    }
  };

  const workspaceMetaKey = () => `coding.worktrees:${agent.id}`;

  const isValidWorkspaceRecord = (record) => (
    record !== null
    && typeof record === 'object'
    && typeof record.path === 'string'
    && record.path !== ''
    && typeof record.repositoryRoot === 'string'
    && record.repositoryRoot !== ''
  );

  const loadWorkspaces = () => {
    const store = typeof getStore === 'function' ? getStore() : null;
    if (!store || typeof store.getMeta !== 'function' || loadedStore === store) return;
    loadedStore = store;
    try {
      const raw = store.getMeta(workspaceMetaKey(), null);
      if (typeof raw !== 'string' || raw.trim() === '') return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const record of parsed.filter(isValidWorkspaceRecord)) {
        if (workspaces.has(record.path)) continue;
        workspaces.set(record.path, record);
        if (record.path !== latestWorkspacePath) {
          const latest = workspaces.get(latestWorkspacePath);
          if (!latest || (Number(record.createdAt) || 0) >= (Number(latest.createdAt) || 0)) {
            latestWorkspacePath = record.path;
          }
        }
      }
    } catch (error) {
      logger.warn?.(`[colleague-agent] 读取编码工作树记录失败：${safeErrorMessage(error)}`);
    }
  };

  const persistWorkspaces = () => {
    const store = typeof getStore === 'function' ? getStore() : null;
    if (!store || typeof store.setMeta !== 'function') return;
    try {
      store.setMeta(workspaceMetaKey(), JSON.stringify([...workspaces.values()]));
    } catch (error) {
      logger.warn?.(`[colleague-agent] 保存编码工作树记录失败：${safeErrorMessage(error)}`);
    }
  };

  const reconcileTasks = () => {
    const store = typeof getStore === 'function' ? getStore() : null;
    if (!store || reconciledStore === store) return Promise.resolve();
    const pending = [...workspaces.values()].filter((record) => (
      typeof record.childId === 'string' && record.childId !== ''
      && (record.status === 'starting' || record.status === 'running')
    ));
    if (pending.length === 0) {
      reconciledStore = store;
      return Promise.resolve();
    }
    if (reconciling) return reconciling;
    reconciling = (async () => {
      const subagents = typeof getSubagents === 'function' ? getSubagents() : null;
      if (!subagents || typeof subagents.listDescendants !== 'function') {
        for (const record of pending) {
          record.status = 'unknown';
          record.stopReason = 'unreconciled';
          record.finishedAt = now();
        }
        reconciledStore = store;
        persistWorkspaces();
        return;
      }
      let rows;
      try {
        rows = await subagents.listDescendants(agent.id);
      } catch (error) {
        logger.warn?.(`[colleague-agent] 重载后查询编码专家任务状态失败：${safeErrorMessage(error)}`);
        return;
      }
      const byId = new Map(
        (Array.isArray(rows) ? rows : [])
          .filter((row) => row && row.kind !== 'diagnostic' && typeof row.id === 'string')
          .map((row) => [row.id, row]),
      );
      for (const record of pending) {
        const row = byId.get(record.childId);
        if (row && row.activity === 'running') {
          record.status = 'running';
          active.add(record.childId);
          ended.delete(record.childId);
          scheduleTaskTimeout(record);
        } else if (row) {
          record.status = 'completed';
          record.stopReason = 'reconciled';
          record.finishedAt = now();
        } else {
          record.status = 'unknown';
          record.stopReason = 'unreconciled';
          record.finishedAt = now();
        }
      }
      reconciledStore = store;
      persistWorkspaces();
    })().catch((error) => {
      logger.warn?.(`[colleague-agent] 重载后对账编码专家任务失败：${safeErrorMessage(error)}`);
    }).finally(() => {
      reconciling = null;
    });
    return reconciling;
  };

  const hasRunningTask = () => (
    active.size > 0
    || [...workspaces.values()].some((record) => record.status === 'starting' || record.status === 'running')
  );

  const failure = (expert, message) => ({
    started: false,
    expert: typeof expert === 'string' ? expert : '',
    name: '',
    workspace: '',
    branch: '',
    message,
  });

  const execute = async (args, exec) => {
    if (disposed) return failure(args?.expert, '编码专家委派已停止，无法启动新任务。');
    if (!readEnabled()) {
      return failure(args?.expert, '管理员已关闭外部编码专家能力，无法启动委派；可以使用 DSH 自己的工具完成任务。');
    }
    const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const expertId = typeof input.expert === 'string' ? input.expert.trim() : '';
    const subagents = typeof getSubagents === 'function' ? getSubagents() : null;
    const available = getAvailableCodingExperts(subagents);
    const expert = available.find((entry) => entry.id === expertId);
    if (!expert) {
      const requested = expertLabel(expertId);
      const availableText = available.length > 0
        ? `当前可用：${available.map((entry) => entry.label).join('、')}`
        : '当前没有可用的外部编码专家（官方插件未启用或 DSH 子代理服务不可用）';
      return failure(expertId, `${requested}当前不可用；${availableText}。请管理员在 DSH 插件页启用并登录对应官方插件；不会自动改用其他专家。`);
    }
    const task = typeof input.task === 'string' ? input.task.trim() : '';
    if (task === '') return failure(expert.id, '委派任务不能为空：请提供完整、自包含的任务说明。');
    if (!subagents || typeof subagents.startActivation !== 'function') {
      return failure(expert.id, 'DSH 子代理服务不可用，无法启动外部编码专家；请使用 DSH 自己的工具完成。');
    }
    if (starting || hasRunningTask()) {
      return failure(expert.id, '已有外部编码专家任务在运行，请等待它完成或停止当前任务后再委派下一个。');
    }
    const parent = exec?.agent ?? agent;
    const signal = exec?.signal;
    if (signal?.aborted) return failure(expert.id, '本次委派已取消。');
    const worktrees = typeof getWorktrees === 'function' ? getWorktrees() : null;
    if (!worktrees || typeof worktrees.create !== 'function' || typeof worktrees.exit !== 'function') {
      return failure(expert.id, '当前 DSH 未启用工作树服务，无法为外部编码专家创建隔离工作区；请让同事自己处理，或由管理员启用工作树支持。');
    }
    const originalCwd = typeof getCwd === 'function' ? getCwd() : '';
    const gitWorkspace = await inspectGitWorkspace(originalCwd, { git });
    if (!gitWorkspace.ok) return failure(expert.id, gitWorkspace.message);
    const rawLabel = typeof input.label === 'string' ? input.label.trim() : '';
    const label = (rawLabel || task.split(/\r?\n/, 1)[0] || task).slice(0, 80);
    const taskController = new AbortController();
    const forwardAbort = () => taskController.abort(signal?.reason);
    if (signal?.aborted) taskController.abort(signal.reason);
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    const requestSignal = taskController.signal;
    starting = true;
    let created = null;
    try {
      try {
        created = await worktrees.create(parent, {}, requestSignal);
      } catch (error) {
        logger.warn?.(`[colleague-agent] 创建隔离工作树失败：${safeErrorMessage(error)}`);
        return failure(expert.id, `创建隔离工作树失败：${safeErrorMessage(error)}。请确认当前工作区是干净的 Git 仓库，且 DSH 工作树服务可用；不会自动改用主工作区。`);
      }
      let exitError = null;
      try {
        await worktrees.exit(parent, requestSignal);
      } catch (error) {
        exitError = error;
      }
      if (typeof restoreCwd === 'function' && originalCwd !== '') {
        try {
          await restoreCwd(parent, originalCwd, requestSignal);
        } catch (error) {
          logger.warn?.(`[colleague-agent] 恢复同事原始工作目录失败：${safeErrorMessage(error)}`);
        }
      }
      if (exitError) {
        logger.warn?.(`[colleague-agent] 退出隔离工作树失败：${safeErrorMessage(exitError)}`);
        return failure(expert.id, `已创建隔离工作树，但无法恢复同事工作目录：${safeErrorMessage(exitError)}；未启动外部专家。工作树：${typeof created?.path === 'string' ? created.path : '未知'}`);
      }
      const worktreePath = typeof created?.path === 'string' ? created.path : '';
      if (worktreePath === '') {
        return failure(expert.id, '工作树服务没有返回隔离目录，未启动外部专家。');
      }
      const record = {
        path: worktreePath,
        branch: typeof created?.branch === 'string' ? created.branch : '',
        baseCommit: typeof created?.baseCommit === 'string' ? created.baseCommit : '',
        repositoryRoot: typeof created?.repositoryRoot === 'string' && created.repositoryRoot !== ''
          ? created.repositoryRoot
          : gitWorkspace.repositoryRoot,
        expert: expert.id,
        label,
        createdAt: now(),
        childId: '',
        status: 'starting',
        startedAt: null,
        deadlineAt: null,
        finishedAt: null,
        stopReason: null,
      };
      let started;
      try {
        started = await subagents.startActivation({
          provider: expert.provider,
          label,
          prompt: [{ type: 'text', text: task }],
          parent,
          signal: requestSignal,
          cwd: worktreePath,
          delivery: 'parent',
        });
      } catch (error) {
        let cleanupNote = '';
        try {
          const cleanup = await discardWorktree(record, { git });
          if (!cleanup.ok) cleanupNote = `；清理隔离工作树失败：${cleanup.message}`;
        } catch (cleanupError) {
          cleanupNote = `；清理隔离工作树失败：${safeErrorMessage(cleanupError)}`;
        }
        logger.warn?.(`[colleague-agent] 启动编码专家 ${expert.id} 失败：${safeErrorMessage(error)}`);
        return failure(expert.id, `启动 ${expert.label} 失败：${safeErrorMessage(error)}。请管理员检查 DSH 官方插件是否已启用并登录；不会自动改用其他专家${cleanupNote}。`);
      }
      const childId = typeof started?.childId === 'string' ? started.childId : '';
      record.childId = childId;
      record.status = 'running';
      record.startedAt = now();
      record.deadlineAt = record.startedAt + resolveTimeoutMs();
      if (childId !== '' && !ended.has(childId)) active.add(childId);
      if (childId !== '') {
        taskControllers.set(childId, taskController);
        scheduleTaskTimeout(record);
      }
      if (started?.result && typeof started.result.then === 'function') {
        started.result.then(
          (result) => finishTask(childId, result?.stopReason ?? 'completed'),
          () => finishTask(childId, 'error'),
        );
      }
      const name = typeof started?.name === 'string' ? started.name : '';
      workspaces.set(record.path, record);
      latestWorkspacePath = record.path;
      persistWorkspaces();
      sync({ userText: lastUserText });
      return {
        started: true,
        expert: expert.id,
        name,
        workspace: record.path,
        branch: record.branch,
        message: `已启动 ${expert.label}${name === '' ? '' : ` 子任务 ${name}`}；隔离工作树：${record.path}${record.branch === '' ? '' : `（分支 ${record.branch}）`}。完成后会收到通知；超过 ${Math.round(resolveTimeoutMs() / 60000)} 分钟会自动中断。`,
      };
    } catch (error) {
      logger.warn?.(`[colleague-agent] 启动编码专家 ${expert.id} 失败：${safeErrorMessage(error)}`);
      return failure(expert.id, `启动 ${expert.label} 失败：${safeErrorMessage(error)}。请管理员检查 DSH 官方插件是否已启用并登录；不会自动改用其他专家。`);
    } finally {
      starting = false;
    }
  };

  const changesFailure = (action, message, record = null) => ({
    ok: false,
    action: typeof action === 'string' ? action : '',
    workspace: typeof record?.path === 'string' ? record.path : '',
    branch: typeof record?.branch === 'string' ? record.branch : '',
    changedFiles: [],
    diffStat: '',
    diff: '',
    message,
  });

  const executeChanges = async (args) => {
    const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const action = input.action === 'apply' ? 'apply' : (input.action === 'discard' ? 'discard' : 'review');
    if (disposed) return changesFailure(action, '编码专家委派已停止，无法处理隔离工作树改动。');
    if (starting || hasRunningTask()) {
      return changesFailure(action, '外部编码任务仍在运行，请等待完成后再查看或应用改动。');
    }
    const requested = typeof input.workspace === 'string' ? input.workspace.trim() : '';
    const workspacePath = requested || latestWorkspacePath;
    const record = workspaces.get(workspacePath);
    if (!record) {
      return changesFailure(action, '没有找到对应的隔离编码工作树；请提供本次委派返回的工作树路径，或先完成一次编码专家委派。');
    }
    const needsConfirmation = ['unknown', 'timed_out'].includes(record.status)
      && (action === 'apply' || action === 'discard')
      && input.confirm !== true;
    if (needsConfirmation) {
      const statusText = record.status === 'timed_out' ? '已超时中断' : '状态未知';
      return changesFailure(
        action,
        `外部编码任务${statusText}，工作树可能包含不完整改动；请先 review，并在用户明确确认后传入 confirm: true 再执行 ${action}。`,
        record,
      );
    }
    if (action === 'apply' && record.appliedAt) {
      return changesFailure(action, '这个隔离工作树的改动已经应用过；请先确认主工作区状态，或使用 discard 清理。', record);
    }
    try {
      let result;
      if (action === 'apply') result = await applyWorktreeChanges(record, { git });
      else if (action === 'discard') result = await discardWorktree(record, { git });
      else result = await reviewWorktreeChanges(record, { git });
      if (!result.ok) return changesFailure(action, result.message || '处理隔离工作树改动失败。', record);
      if (action === 'apply') {
        record.appliedAt = Date.now();
        persistWorkspaces();
      }
      if (action === 'discard') {
        workspaces.delete(record.path);
        if (latestWorkspacePath === record.path) {
          latestWorkspacePath = [...workspaces.values()]
            .sort((left, right) => (Number(right.createdAt) || 0) - (Number(left.createdAt) || 0))[0]?.path ?? '';
        }
        persistWorkspaces();
        sync({ userText: lastUserText });
      }
      return {
        ok: true,
        action,
        workspace: record.path,
        branch: record.branch || '',
        changedFiles: Array.isArray(result.changedFiles) ? result.changedFiles : [],
        diffStat: typeof result.diffStat === 'string' ? result.diffStat : '',
        diff: typeof result.diff === 'string' ? result.diff : '',
        message: typeof result.message === 'string' && result.message !== ''
          ? result.message
          : (action === 'apply'
            ? '已应用隔离工作树的改动。'
            : (action === 'discard' ? '已移除隔离工作树。' : '已读取隔离工作树差异。')),
      };
    } catch (error) {
      logger.warn?.(`[colleague-agent] 处理隔离工作树改动失败：${safeErrorMessage(error)}`);
      return changesFailure(action, `处理隔离工作树改动失败：${safeErrorMessage(error)}`, record);
    }
  };

  const buildTool = (experts) => {
    const list = experts.map((expert) => `${expert.label}（${expert.id}）`).join('、');
    return {
      name: CODING_DELEGATION_TOOL_NAME,
      description: `把聚焦的编码任务交给外部编码专家执行。当前可用：${list}。用户明确点名时按点名专家处理；没有点名时可按任务与可用性自行判断，不要为了委派而委派。专家不可用时说明原因和选项，不静默替换。外部专家在独立 Git 工作树中运行，要求当前工作区是干净的 Git 仓库且 DSH 工作树服务可用；task 必须是完整、自包含的任务说明，委派后等待完成通知，并用 colleague_coding_changes 查看差异后再汇报。`,
      parameters: {
        type: 'object',
        properties: {
          expert: {
            type: 'string',
            enum: experts.map((expert) => expert.id),
            description: '要使用的编码专家。',
          },
          task: {
            type: 'string',
            description: '完整、自包含的任务说明：目标、工作目录或仓库、约束、验收标准、不要做什么、输出要求。不要只写一句模糊请求。',
          },
          label: {
            type: 'string',
            description: '可选短标题，用于飞书进度卡片和子任务显示。',
          },
        },
        required: ['expert', 'task'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            started: { type: 'boolean' },
            expert: { type: 'string' },
            name: { type: 'string' },
            workspace: { type: 'string' },
            branch: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['started', 'expert', 'name', 'workspace', 'branch', 'message'],
          additionalProperties: false,
        },
        render(_args, value) {
          return [{ type: 'text', text: typeof value?.message === 'string' ? value.message : '已处理编码专家委派请求' }];
        },
      },
      execute,
    };
  };

  const buildChangesTool = () => ({
    name: CODING_CHANGES_TOOL_NAME,
    description: '查看、应用或丢弃隔离工作树中由外部编码专家产生的改动。action=review 查看改动文件、差异统计和补丁；action=apply 把改动应用到同事主工作区；action=discard 移除隔离工作树和分支并丢弃未应用改动。apply 和 discard 都必须先取得用户明确确认；apply 还要求主工作区干净。workspace 可省略，默认最近一次编码任务。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['review', 'apply', 'discard'],
          description: 'review：只查看差异；apply：把改动应用到主工作区（需用户确认）；discard：移除隔离工作树并丢弃改动（需用户确认）。',
        },
        workspace: {
          type: 'string',
          description: '可选，隔离工作树路径；省略时使用最近一次编码任务。',
        },
        confirm: {
          type: 'boolean',
          description: '任务超时或状态未知时，apply / discard 必须显式传 true，表示用户已确认。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          workspace: { type: 'string' },
          branch: { type: 'string' },
          changedFiles: { type: 'array', items: { type: 'string' } },
          diffStat: { type: 'string' },
          diff: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['ok', 'action', 'workspace', 'branch', 'changedFiles', 'diffStat', 'diff', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: typeof value?.message === 'string' ? value.message : '已处理隔离工作树改动请求' }];
      },
    },
    execute: executeChanges,
  });

  const snapshot = () => ({
    enabled: readEnabled(),
    experts: typeof getSubagents === 'function' ? getAvailableCodingExperts(getSubagents()) : [],
    toolReady: registrations.has(CODING_DELEGATION_TOOL_NAME),
    changesReady: registrations.has(CODING_CHANGES_TOOL_NAME),
    timeoutMinutes: Math.round(resolveTimeoutMs() / 60000),
  });

  const sync = ({ userText = lastUserText } = {}) => {
    lastUserText = typeof userText === 'string' ? userText : '';
    if (disposed) return { enabled: false, experts: [], toolReady: false, changesReady: false, timeoutMinutes: 30 };
    loadWorkspaces();
    void reconcileTasks();
    const enabled = readEnabled();
    const subagents = typeof getSubagents === 'function' ? getSubagents() : null;
    const experts = getAvailableCodingExperts(subagents);
    let toolReady = false;
    if (enabled && experts.length > 0) {
      toolReady = mountTool(
        CODING_DELEGATION_TOOL_NAME,
        buildTool(experts),
        `delegate:${experts.map((expert) => expert.id).join(',')}`,
      );
    } else {
      disposeTool(CODING_DELEGATION_TOOL_NAME);
    }
    let changesReady = false;
    if (workspaces.size > 0) {
      changesReady = mountTool(CODING_CHANGES_TOOL_NAME, buildChangesTool(), 'changes');
    } else {
      disposeTool(CODING_CHANGES_TOOL_NAME);
    }
    return { enabled, experts, toolReady, changesReady, timeoutMinutes: Math.round(resolveTimeoutMs() / 60000) };
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const name of [...registrations.keys()]) disposeTool(name);
    workspaces.clear();
    latestWorkspacePath = '';
    for (const timer of taskTimers.values()) clearTimer(timer);
    taskTimers.clear();
    taskControllers.clear();
    active.clear();
    ended.clear();
    for (const disposeListener of disposers.splice(0)) {
      try {
        disposeListener();
      } catch {
        // 释放监听失败不影响 Agent 句柄释放。
      }
    }
  };

  return {
    agent,
    get lastUserText() { return lastUserText; },
    sync,
    dispose,
    snapshot,
  };
}
