import { CODING_DELEGATION_TOOL_NAME } from './tool-names.js';

export { CODING_DELEGATION_TOOL_NAME };

export const CODING_DELEGATION_SECTION = 'colleague:coding-delegation';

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
    '委派后等待完成通知，核对结果和工作区，再向用户汇报；不要冒充专家，不要编造内部步骤、token 用量或文件变更。受控模式下委派需要白名单成员批准；外部专家的模型、思考强度和进度由官方插件配置决定。',
    '外部专家在同事当前工作区运行，可能修改文件；委派前确认任务范围和可接受的影响，写入型任务应格外谨慎。',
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
} = {}) {
  if (!agent || typeof agent !== 'object') throw new TypeError('编码专家委派需要同事 Agent');
  const tools = agent.ctx?.tools;
  const active = new Set();
  const ended = new Set();
  const disposers = [];
  let registration = null;
  let signature = '';
  let disposed = false;
  let starting = false;
  let lastUserText = '';
  let warnedNoRegister = false;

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
    }
  });
  bind('subagent/end', (info) => {
    if (typeof info?.id === 'string') {
      active.delete(info.id);
      ended.add(info.id);
    }
  });

  const readEnabled = () => {
    try {
      return getEnabled() !== false;
    } catch (error) {
      logger.warn?.(`[colleague-agent] 读取编码专家开关失败，按关闭处理：${safeErrorMessage(error)}`);
      return false;
    }
  };

  const disposeRegistration = () => {
    if (!registration) return;
    try {
      registration();
    } catch (error) {
      logger.warn?.(`[colleague-agent] 卸载编码专家委派工具失败：${safeErrorMessage(error)}`);
    }
    registration = null;
    signature = '';
  };

  const failure = (expert, message) => ({
    started: false,
    expert: typeof expert === 'string' ? expert : '',
    name: '',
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
    if (starting || active.size > 0) {
      return failure(expert.id, '已有外部编码专家任务在运行，请等待它完成或停止当前任务后再委派下一个。');
    }
    const parent = exec?.agent ?? agent;
    const signal = exec?.signal;
    if (signal?.aborted) return failure(expert.id, '本次委派已取消。');
    const rawLabel = typeof input.label === 'string' ? input.label.trim() : '';
    const label = (rawLabel || task.split(/\r?\n/, 1)[0] || task).slice(0, 80);
    starting = true;
    try {
      const started = await subagents.startActivation({
        provider: expert.provider,
        label,
        prompt: [{ type: 'text', text: task }],
        parent,
        signal: signal ?? new AbortController().signal,
        delivery: 'parent',
      });
      if (typeof started?.childId === 'string' && started.childId !== '' && !ended.has(started.childId)) {
        active.add(started.childId);
      }
      const name = typeof started?.name === 'string' ? started.name : '';
      return {
        started: true,
        expert: expert.id,
        name,
        message: `已启动 ${expert.label}${name === '' ? '' : ` 子任务 ${name}`}；完成后会收到通知。`,
      };
    } catch (error) {
      logger.warn?.(`[colleague-agent] 启动编码专家 ${expert.id} 失败：${safeErrorMessage(error)}`);
      return failure(expert.id, `启动 ${expert.label} 失败：${safeErrorMessage(error)}。请管理员检查 DSH 官方插件是否已启用并登录；不会自动改用其他专家。`);
    } finally {
      starting = false;
    }
  };

  const buildTool = (experts) => {
    const list = experts.map((expert) => `${expert.label}（${expert.id}）`).join('、');
    return {
      name: CODING_DELEGATION_TOOL_NAME,
      description: `把聚焦的编码任务交给外部编码专家执行。当前可用：${list}。用户明确点名时按点名专家处理；没有点名时可按任务与可用性自行判断，不要为了委派而委派。专家不可用时说明原因和选项，不静默替换。外部专家在同事当前工作区运行，可能修改文件；task 必须是完整、自包含的任务说明，委派后等待完成通知并核对结果。`,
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
            message: { type: 'string' },
          },
          required: ['started', 'expert', 'name', 'message'],
          additionalProperties: false,
        },
        render(_args, value) {
          return [{ type: 'text', text: typeof value?.message === 'string' ? value.message : '已处理编码专家委派请求' }];
        },
      },
      execute,
    };
  };

  const snapshot = () => ({
    enabled: readEnabled(),
    experts: typeof getSubagents === 'function' ? getAvailableCodingExperts(getSubagents()) : [],
    toolReady: registration !== null,
  });

  const sync = ({ userText = lastUserText } = {}) => {
    lastUserText = typeof userText === 'string' ? userText : '';
    if (disposed) return { enabled: false, experts: [], toolReady: false };
    const enabled = readEnabled();
    const subagents = typeof getSubagents === 'function' ? getSubagents() : null;
    const experts = getAvailableCodingExperts(subagents);
    if (!enabled || experts.length === 0) {
      disposeRegistration();
      return { enabled, experts, toolReady: false };
    }
    const nextSignature = experts.map((expert) => expert.id).join(',');
    if (registration && signature === nextSignature) {
      return { enabled, experts, toolReady: true };
    }
    disposeRegistration();
    if (!tools || typeof tools.register !== 'function') {
      if (!warnedNoRegister) {
        warnedNoRegister = true;
        logger.warn?.('[colleague-agent] Agent 缺少工具注册能力，无法提供编码专家委派工具');
      }
      return { enabled, experts, toolReady: false };
    }
    try {
      const dispose = tools.register(buildTool(experts));
      registration = typeof dispose === 'function' ? dispose : () => {};
      signature = nextSignature;
      return { enabled, experts, toolReady: true };
    } catch (error) {
      logger.warn?.(`[colleague-agent] 注册编码专家委派工具失败：${safeErrorMessage(error)}`);
      return { enabled, experts, toolReady: false };
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    disposeRegistration();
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
