import os from 'node:os';
import path from 'node:path';
import { REGISTRATION_QR_PATH } from './admin-api.js';
import { channelCredentials } from '../shared/config.js';

const CONFIG_TOOL_NAME = 'colleague_config';
const REGISTER_TOOL_NAME = 'colleague_register_app';
export const AGENT_SEND_TOOL_NAME = 'colleague_send_message';
const RAW_CODING_EXPERT_TOOL_NAMES = ['subagent_codex', 'subagent_claude_code'];

export const CONFIG_TOOL_NAMES = Object.freeze([CONFIG_TOOL_NAME, REGISTER_TOOL_NAME]);
export const COLLEAGUE_DENIED_TOOL_NAMES = Object.freeze([
  ...CONFIG_TOOL_NAMES,
  AGENT_SEND_TOOL_NAME,
  ...RAW_CODING_EXPERT_TOOL_NAMES,
]);

const QR_READY_WAIT_MS = 12_000;
const REGISTRATION_POLL_MS = 120;
const MAX_STATUS_WAIT_SECONDS = 30;
const TERMINAL_REGISTRATION_STATES = new Set(['idle', 'succeeded', 'error', 'expired', 'cancelled']);
const QR_VISIBLE_STATES = new Set(['qr_ready', 'polling', 'slow_down', 'domain_switched']);
const CONFIG_ACTIONS = ['state', 'update', 'set_group_allowed', 'test'];
const REGISTER_ACTIONS = ['start', 'status', 'cancel'];

const CONFIG_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: CONFIG_ACTIONS,
description: 'state：读取当前配置；update：更新已有同事的配置；set_group_allowed：允许或取消允许一个群；test：测试同事连接（飞书或 QQ）。',
    },
    id: {
      type: 'string',
      description: '同事 id（update、set_group_allowed、test 必填）。可从 state 返回的 colleagues[].id 获取。',
    },
    label: { type: 'string', description: 'update 可选：同事显示名，1–40 字。' },
    persona: { type: 'string', description: 'update 可选：同事人设，最多 6000 字；传空字符串清空。' },
    methodology: { type: 'string', description: 'update 可选：工作方法，最多 12000 字；传空字符串清空。' },
    workspaceId: {
      type: 'string',
      description: 'update 可选：默认 DSH 工作区 id，从 state 返回的 dshWorkspaces 中 available=true 的项选择；传空字符串改用插件默认工作区 dsh-colleagues/<id>。',
    },
    switchableWorkspaceIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'update 可选：额外显式允许切换的工作区 id 列表。所有可用 DSH 工作区默认都允许切换（其他同事独占的除外），通常无需填写；其他同事独占的工作区需在这里显式允许。',
    },
    groups: {
      type: 'object',
      properties: {
        requireAddedByToEnable: {
          type: 'boolean',
          description: 'update 可选：未启用的新群是否只能由拉机器人入群的人发消息自助启用；默认 true。',
        },
      },
      additionalProperties: false,
    },
    replyGuard: {
      type: 'object',
      properties: {
        debounceMs: {
          type: 'integer',
          minimum: 0,
          maximum: 60000,
          description: 'update 可选：合并窗口毫秒数，默认 5000。',
        },
        minIntervalMs: {
          type: 'integer',
          minimum: 0,
          maximum: 3600000,
          description: 'update 可选：同聊天最小间隔毫秒数，默认 30000。',
        },
      },
      additionalProperties: false,
    },
    context: {
      type: 'object',
      properties: {
        initialBackfill: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          description: 'update 可选：连上群后最多补读多少条最近历史，默认 100。',
        },
        originalRetentionDays: {
          type: 'integer',
          minimum: 1,
          maximum: 365,
          description: 'update 可选：原文保留天数，默认 30。',
        },
      },
      additionalProperties: false,
    },
    approvals: {
      type: 'object',
      properties: {
        whitelist: {
          type: 'array',
          items: { type: 'string' },
          description: 'update 可选：审批人 open_id 列表，每项以 ou_ 开头；传空数组清空。',
        },
      },
      additionalProperties: false,
    },
    enabled: { type: 'boolean', description: 'update 可选：启用或暂停同事连接。' },
    language: { type: 'string', enum: ['auto', 'zh-CN', 'en-US'], description: 'update 可选：卡片与提示语言（QQ 文本提示同样遵循）。auto 优先识别当前消息语言，无法判断时跟随 DSH 界面语言；默认 auto。' },
    diagnosticEcho: { type: 'boolean', description: 'update 可选：是否开启诊断回声。' },
    allowAgentSend: { type: 'boolean', description: 'update 可选：是否允许其他 DSH Agent 通过 colleague_send_message 以该同事机器人身份代发消息（默认关闭）。' },
    models: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          properties: {
            primary: {
              anyOf: [
                { type: 'null' },
                {
                  type: 'object',
                  properties: {
                    provider: { type: 'string', description: '模型提供方 id，必须来自当前 DSH 模型目录。' },
                    model: { type: 'string', description: '模型 id，必须来自当前 DSH 模型目录。' },
                    reasoningEffort: { type: 'string', description: '可选。思考等级 id；省略时主模型使用模型默认档位。' },
                  },
                  required: ['provider', 'model'],
                  additionalProperties: false,
                },
              ],
            },
            auxiliary: {
              anyOf: [
                { type: 'null' },
                {
                  type: 'object',
                  properties: {
                    provider: { type: 'string', description: '模型提供方 id，必须来自当前 DSH 模型目录。' },
                    model: { type: 'string', description: '模型 id，必须来自当前 DSH 模型目录。' },
                    reasoningEffort: { type: 'string', description: '可选。思考等级 id；省略时辅助模型使用该模型最低支持档。' },
                  },
                  required: ['provider', 'model'],
                  additionalProperties: false,
                },
              ],
            },
          },
          additionalProperties: false,
        },
      ],
      description: 'update 可选：同事默认模型。primary 为主模型（未配置时跟随 DSH 全局默认），auxiliary 为辅助模型（未配置时跟随 DSH 共享辅助模型）。传 null 清除对应角色或全部 models；省略字段保持原值。',
    },
    chatId: {
      type: 'string',
description: 'set_group_allowed 必填：群 chatId（飞书 oc_ 开头，或 QQ 群 openid，可带平台前缀），可来自 state 返回的 pendingGroups[].chatId 或用户提供。',
    },
    allowed: {
      type: 'boolean',
      description: 'set_group_allowed 可选：true 允许该群（默认），false 取消允许。',
    },
  },
  required: ['action'],
  additionalProperties: false,
};

const REGISTER_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: REGISTER_ACTIONS,
      description: 'start：发起扫码授权；status：查询扫码进度与结果；cancel：取消当前扫码流程。',
    },
    brand: {
      type: 'string',
      enum: ['feishu', 'lark'],
      description: 'start 可选：新建同事时使用的平台，默认 feishu；传 colleagueId 时忽略。',
    },
    colleagueId: {
      type: 'string',
      description: 'start 可选：给已有同事补齐权限；省略则新建同事。',
    },
    waitSeconds: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_STATUS_WAIT_SECONDS,
      description: 'status 可选：最多等待多少秒直到扫码成功或失败，默认 0；仍未结束时返回当前状态。',
    },
  },
  required: ['action'],
  additionalProperties: false,
};

const SEND_MESSAGE_PARAMETERS = {
  type: 'object',
  properties: {
    colleague: {
      type: 'string',
      description: '同事 id 或显示名（如 colleague-demo01 或 小同的机器人）。',
    },
    chatId: {
      type: 'string',
      description: '目标群 chat_id（oc_ 开头），必须在该同事的 groups.allow 中。',
    },
    kind: {
      type: 'string',
      enum: ['text', 'card'],
      description: '代发内容类型：text 或 card。',
    },
    text: {
      type: 'string',
      description: 'kind=text 时必填，调用方写好的纯文本（最多 4000 字，含来源标注）。',
    },
    card: {
      type: 'object',
      additionalProperties: true,
      description: 'kind=card 时必填，飞书互动卡片 JSON 对象（原始卡片结构，最多 30KB）。',
    },
    attribution: {
      type: 'string',
      description: '可选来源标注，如“由 Lead Agent 代发”；text 会追加“—— 来源”，Card 2.0 会追加一行灰色小字。',
    },
    idempotencyKey: {
      type: 'string',
      description: '可选幂等键（最多 100 字符）；相同键重试时已发送则返回原 message_id，不重复发送。',
    },
  },
  required: ['colleague', 'chatId', 'kind'],
  additionalProperties: false,
};

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function callService(label, operation) {
  try {
    return await operation();
  } catch (error) {
    throw new Error(`${label}：${messageOf(error)}`);
  }
}

function textOutput(fallbackLabel) {
  return {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        message: { type: 'string' },
      },
      required: ['ok', 'message'],
      additionalProperties: false,
    },
    render(_args, value) {
      return [{ type: 'text', text: typeof value?.message === 'string' && value.message !== '' ? value.message : fallbackLabel }];
    },
  };
}

function registrationSummary(registration) {
  if (!isRecord(registration)) {
    return {
      attemptId: null,
      state: 'idle',
      mode: null,
      brand: null,
      colleagueId: null,
      appId: null,
      label: null,
      remainingSeconds: null,
      error: null,
    };
  }
  const error = isRecord(registration.error)
    ? { code: typeof registration.error.code === 'string' ? registration.error.code : '', message: typeof registration.error.message === 'string' ? registration.error.message : '' }
    : null;
  return {
    attemptId: typeof registration.attemptId === 'string' ? registration.attemptId : null,
    state: typeof registration.state === 'string' ? registration.state : 'idle',
    mode: typeof registration.mode === 'string' ? registration.mode : null,
    brand: typeof registration.brand === 'string' ? registration.brand : null,
    colleagueId: typeof registration.colleagueId === 'string' ? registration.colleagueId : null,
    appId: typeof registration.appId === 'string' ? registration.appId : null,
    label: typeof registration.label === 'string' ? registration.label : null,
    remainingSeconds: Number.isFinite(registration.remainingSeconds) ? registration.remainingSeconds : null,
    error,
  };
}

function sanitizeColleague(colleague) {
  const groups = isRecord(colleague?.groups) ? colleague.groups : {};
  const approvals = isRecord(colleague?.approvals) ? colleague.approvals : {};
  const replyGuard = isRecord(colleague?.replyGuard) ? colleague.replyGuard : {};
  const context = isRecord(colleague?.context) ? colleague.context : {};
  const pendingGroups = Array.isArray(colleague?.pendingGroups) ? colleague.pendingGroups : [];
  const notice = isRecord(colleague?.permissionNotice) ? colleague.permissionNotice : null;
  const creds = channelCredentials(colleague);
  const sanitized = {
    id: colleague.id,
    label: colleague.label,
    enabled: colleague.enabled === true,
    channel: creds.channel,
    brand: creds.brand,
    appId: creds.appId,
    secretConfigured: colleague.secretConfigured === true,
    connection: colleague.status?.state ?? 'stopped',
    permissionNotice: notice ? {
      kind: typeof notice.kind === 'string' ? notice.kind : '',
      scopes: Array.isArray(notice.scopes) ? notice.scopes.filter((scope) => typeof scope === 'string') : [],
      detail: typeof notice.detail === 'string' ? notice.detail.slice(0, 300) : '',
    } : null,
    persona: colleague.persona ?? '',
    methodology: colleague.methodology ?? '',
    workspaceId: colleague.workspaceId ?? '',
    switchableWorkspaceIds: Array.isArray(colleague.switchableWorkspaceIds) ? [...colleague.switchableWorkspaceIds] : [],
    workspace: colleague.workspace ?? '',
    groups: {
      allow: Array.isArray(groups.allow) ? [...groups.allow] : [],
      requireAddedByToEnable: groups.requireAddedByToEnable !== false,
    },
    approvals: {
      whitelist: Array.isArray(approvals.whitelist) ? [...approvals.whitelist] : [],
    },
    replyGuard: {
      debounceMs: replyGuard.debounceMs ?? null,
      minIntervalMs: replyGuard.minIntervalMs ?? null,
    },
    context: {
      initialBackfill: context.initialBackfill ?? null,
      originalRetentionDays: context.originalRetentionDays ?? null,
    },
    diagnosticEcho: colleague.diagnosticEcho === true,
    language: colleague.language ?? 'auto',
    allowAgentSend: colleague.allowAgentSend === true,
    pendingGroups: pendingGroups.map((group) => ({
      chatId: group?.chatId ?? '',
      addedBy: group?.addedBy ?? null,
      lastSeenAt: group?.lastSeenAt ?? null,
    })),
  };
  if (isRecord(colleague?.models)) {
    const models = {};
    for (const role of ['primary', 'auxiliary']) {
      const selection = colleague.models[role];
      if (!isRecord(selection)) continue;
      models[role] = {
        provider: typeof selection.provider === 'string' ? selection.provider : '',
        model: typeof selection.model === 'string' ? selection.model : '',
        ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
          ? { reasoningEffort: selection.reasoningEffort }
          : {}),
      };
    }
    sanitized.models = models;
  }
  return sanitized;
}

export function sanitizeConfigState(state, registration = null) {
  const colleagues = Array.isArray(state?.colleagues) ? state.colleagues : [];
  const workspaces = Array.isArray(state?.dshWorkspaces) ? state.dshWorkspaces : [];
  const loadError = isRecord(state?.loadError)
    ? { message: typeof state.loadError.message === 'string' ? state.loadError.message : '', backupPath: state.loadError.backupPath ?? null }
    : null;
  return {
    colleagues: colleagues.map(sanitizeColleague),
    dshWorkspaces: workspaces.map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      mainDirectory: workspace.mainDirectory,
      available: workspace.available === true,
    })),
    loadError,
    registration: registrationSummary(registration),
  };
}

function requireColleagueId(args, action) {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (id === '') throw new Error(`${action} 需要提供同事 id`);
  return id;
}

function buildUpdatePayload(args, state) {
  if (has(args, 'appSecret') || has(args, 'appSecretRef')) {
    throw new Error('不能在对话中提交 App Secret 或凭据引用；请使用扫码授权或在设置页填写 App Secret');
  }
  const id = requireColleagueId(args, 'update');
  const existing = (Array.isArray(state?.colleagues) ? state.colleagues : []).find((colleague) => colleague.id === id);
  if (!existing) {
    throw new Error(`找不到同事 ${id}；新接入飞书应用请先用 ${REGISTER_TOOL_NAME} 扫码，QQ 机器人请在设置页手动添加，不能通过 update 新建`);
  }
  const payload = { id };
  let changed = false;

  for (const field of ['label', 'persona', 'methodology', 'enabled', 'language', 'diagnosticEcho', 'allowAgentSend']) {
    if (has(args, field)) {
      payload[field] = args[field];
      changed = true;
    }
  }

  if (has(args, 'workspaceId')) {
    const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId.trim() : '';
    if (workspaceId === '') {
      payload.workspaceId = '';
      payload.workspace = path.join(os.homedir(), 'dsh-colleagues', id);
    } else {
      const workspaces = Array.isArray(state?.dshWorkspaces) ? state.dshWorkspaces : [];
      const workspace = workspaces.find((item) => item.id === workspaceId);
      if (!workspace) throw new Error(`找不到 DSH 工作区 ${workspaceId}；可用工作区见 state 返回的 dshWorkspaces`);
      if (workspace.available !== true) throw new Error(`工作区「${workspace.title ?? workspaceId}」的主目录不可用，不能绑定`);
      payload.workspaceId = workspaceId;
      payload.workspace = workspace.mainDirectory;
    }
    changed = true;
  }

  if (has(args, 'switchableWorkspaceIds')) {
    if (!Array.isArray(args.switchableWorkspaceIds)) throw new Error('switchableWorkspaceIds 应为工作区 id 数组');
    payload.switchableWorkspaceIds = args.switchableWorkspaceIds;
    changed = true;
  }

  if (has(args, 'models')) {
    const raw = args.models;
    if (raw === null) {
      payload.models = null;
      changed = true;
    } else if (isRecord(raw)) {
      const unknown = Object.keys(raw).filter((name) => !['primary', 'auxiliary'].includes(name));
      if (unknown.length > 0) throw new Error(`models 不支持字段：${unknown.join('、')}`);
      const models = {};
      for (const role of ['primary', 'auxiliary']) {
        if (!has(raw, role)) continue;
        const value = raw[role];
        if (value === null) {
          models[role] = null;
          continue;
        }
        if (!isRecord(value)) throw new Error(`models.${role} 应为对象或 null`);
        const unknownFields = Object.keys(value).filter((name) => !['provider', 'model', 'reasoningEffort'].includes(name));
        if (unknownFields.length > 0) throw new Error(`models.${role} 不支持字段：${unknownFields.join('、')}`);
        const picked = {};
        for (const field of ['provider', 'model', 'reasoningEffort']) {
          if (has(value, field)) picked[field] = value[field];
        }
        if (typeof picked.provider !== 'string' || picked.provider.trim() === ''
          || typeof picked.model !== 'string' || picked.model.trim() === '') {
          throw new Error(`models.${role} 需要提供 provider 和 model`);
        }
        models[role] = picked;
      }
      if (Object.keys(models).length === 0) throw new Error('models 至少需要包含 primary 或 auxiliary');
      payload.models = models;
      changed = true;
    } else {
      throw new Error('models 应为对象或 null');
    }
  }

  if (has(args, 'groups')) {
    const groups = args.groups;
    if (!isRecord(groups)) throw new Error('groups 应为对象');
    if (has(groups, 'allow')) throw new Error('groups.allow 请改用 set_group_allowed 动作修改');
    const unknown = Object.keys(groups).filter((name) => name !== 'requireAddedByToEnable');
    if (unknown.length > 0) throw new Error(`groups 不支持字段：${unknown.join('、')}`);
    const picked = {};
    if (has(groups, 'requireAddedByToEnable')) picked.requireAddedByToEnable = groups.requireAddedByToEnable;
    if (Object.keys(picked).length > 0) {
      payload.groups = picked;
      changed = true;
    }
  }

  for (const [field, allowedKeys] of [
    ['replyGuard', ['debounceMs', 'minIntervalMs']],
    ['context', ['initialBackfill', 'originalRetentionDays']],
    ['approvals', ['whitelist']],
  ]) {
    if (!has(args, field)) continue;
    const value = args[field];
    if (!isRecord(value)) throw new Error(`${field} 应为对象`);
    const unknown = Object.keys(value).filter((name) => !allowedKeys.includes(name));
    if (unknown.length > 0) throw new Error(`${field} 不支持字段：${unknown.join('、')}`);
    const picked = {};
    for (const name of allowedKeys) {
      if (has(value, name)) picked[name] = value[name];
    }
    if (Object.keys(picked).length > 0) {
      payload[field] = picked;
      changed = true;
    }
  }

  if (!changed) throw new Error('update 没有可保存的字段');
  return { id, payload };
}

function buildQrUrl(origin, attemptId) {
  const base = typeof origin === 'string' ? origin.trim().replace(/\/+$/, '') : '';
  if (base === '' || typeof attemptId !== 'string' || attemptId === '') return null;
  return `${base}${REGISTRATION_QR_PATH}?attempt=${encodeURIComponent(attemptId)}`;
}

function formatRegistrationMessage(registration, origin, { waitedSeconds = 0 } = {}) {
  const summary = registrationSummary(registration);
  const lines = [];
  const qrLink = QR_VISIBLE_STATES.has(summary.state) && registration?.qrSvg
    ? buildQrUrl(origin, summary.attemptId)
    : null;

  if (summary.state === 'starting') {
    lines.push('扫码流程已发起，二维码还在生成中。请稍后再次调用 colleague_register_app 的 status 动作。');
  } else if (summary.state === 'qr_ready') {
    lines.push('扫码二维码已就绪。请把下面的二维码图片链接发给用户，让用户在飞书/Lark 里扫码，选择要新建或关联的应用并确认授权。');
    lines.push(qrLink
      ? `二维码图片：${qrLink}`
      : '当前无法生成二维码图片链接，请让用户打开 DSH 设置 → AI 同事 → 扫码添加应用重新发起扫码。');
    if (summary.remainingSeconds !== null) lines.push(`二维码约 ${summary.remainingSeconds} 秒后过期；过期后重新调用 start。`);
    lines.push('用户确认后，调用 colleague_register_app 的 status 动作（可带 waitSeconds，最多 30）查询结果。');
  } else if (summary.state === 'polling' || summary.state === 'slow_down' || summary.state === 'domain_switched') {
    lines.push(`用户已扫码，等待在飞书中确认（状态：${summary.state}）。`);
    if (qrLink) lines.push(`二维码图片：${qrLink}`);
    lines.push('请用户在手机上完成确认；之后再次调用 status 查询结果。');
  } else if (summary.state === 'saving') {
    lines.push('用户已确认，正在保存配置与凭据。请稍后再次调用 status 查询结果。');
  } else if (summary.state === 'succeeded') {
    lines.push(`扫码流程已完成：已${summary.mode === 'update' ? '补齐权限并更新' : '创建或接入'}同事「${summary.label ?? ''}」（colleagueId=${summary.colleagueId ?? ''}，appId=${summary.appId ?? ''}，平台=${summary.brand ?? ''}）。`);
    lines.push(summary.mode === 'update'
      ? '已有配置保持不变；接下来可按需要继续更新同事配置。'
      : '接下来用 colleague_config 的 update 动作补齐显示名、人设、工作方法、工作区等配置。');
  } else if (summary.state === 'error' || summary.state === 'expired') {
    lines.push(`扫码流程失败（状态：${summary.state}）：${summary.error?.message ?? '未知错误'}`);
    if (summary.error?.code === 'app_exists') {
      lines.push('这个应用已经是现有同事，请改用 colleague_register_app 的 start 并传入该同事的 colleagueId 来补齐权限。');
    } else {
      lines.push('如需重试，请重新调用 start。');
    }
  } else if (summary.state === 'cancelled') {
    lines.push('扫码流程已取消。');
  } else {
    lines.push('当前没有进行中的扫码流程。需要接入应用时调用 start。');
  }

  if (waitedSeconds > 0 && !TERMINAL_REGISTRATION_STATES.has(summary.state)) {
    lines.push(`已等待 ${waitedSeconds} 秒，流程仍未结束；请让用户完成操作后再次调用 status。`);
  }
  return `${lines.join('\n')}\n\n当前扫码状态：${JSON.stringify(summary, null, 2)}`;
}

async function waitForRegistration(service, isDone, timeoutMs, { sleep, now, pollMs }) {
  let current = await service.getRegistration();
  if (isDone(current)) return current;
  const deadline = now() + Math.max(0, timeoutMs);
  while (now() < deadline) {
    const remaining = deadline - now();
    await sleep(Math.min(pollMs, Math.max(0, remaining)));
    current = await service.getRegistration();
    if (isDone(current)) return current;
  }
  return current;
}

export function createConfigToolDefinitions({
  service,
  getOrigin = () => '',
  isBlockedAgent = () => false,
  sleep = defaultSleep,
  now = Date.now,
  qrWaitMs = QR_READY_WAIT_MS,
  pollMs = REGISTRATION_POLL_MS,
} = {}) {
  if (!service) throw new TypeError('service 不能为空');

  const ensureAgentAllowed = (exec) => {
    if (isBlockedAgent(exec?.agent)) throw new Error('飞书同事会话不能读取或修改插件配置');
  };
  const ensureSenderAllowed = (exec) => {
    if (isBlockedAgent(exec?.agent)) throw new Error('飞书同事会话不能调用代发工具，避免以同事身份自我触发');
  };
  const originOf = () => {
    try {
      const value = getOrigin();
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  };
  const readRegistration = async () => (typeof service.getRegistration === 'function' ? service.getRegistration() : null);

  async function readState() {
    const state = await callService('读取配置失败', () => service.getState());
    const registration = await callService('读取扫码状态失败', readRegistration);
    return { state, registration };
  }

  async function handleConfig(args) {
    const action = args.action;
    if (!CONFIG_ACTIONS.includes(action)) {
      throw new Error(`action 只能是 ${CONFIG_ACTIONS.join('、')}`);
    }
    if (action === 'state') {
      const { state, registration } = await readState();
      return { ok: true, message: `当前「AI 同事」配置：\n${JSON.stringify(sanitizeConfigState(state, registration), null, 2)}` };
    }
    if (action === 'update') {
      const state = await callService('读取配置失败', () => service.getState());
      const { id, payload } = buildUpdatePayload(args, state);
      const next = await callService('保存同事配置失败', () => service.saveColleague(payload));
      const updated = (Array.isArray(next?.colleagues) ? next.colleagues : []).find((colleague) => colleague.id === id);
      if (!updated) throw new Error(`保存后未找到同事 ${id}`);
      return {
        ok: true,
        message: `已保存同事「${updated.label}」（${id}）。当前配置：\n${JSON.stringify(sanitizeColleague(updated), null, 2)}`,
      };
    }
    if (action === 'set_group_allowed') {
      const id = requireColleagueId(args, 'set_group_allowed');
      const chatId = typeof args.chatId === 'string' ? args.chatId.trim() : '';
      if (chatId === '') throw new Error('set_group_allowed 需要提供 chatId');
      const allowed = args.allowed === undefined ? true : args.allowed;
      if (typeof allowed !== 'boolean') throw new Error('allowed 应为布尔值');
      const next = await callService('设置群允许状态失败', () => service.setGroupAllowed({ id, chatId, allowed }));
      const updated = (Array.isArray(next?.colleagues) ? next.colleagues : []).find((colleague) => colleague.id === id);
      const allowList = Array.isArray(updated?.groups?.allow) ? updated.groups.allow : [];
      return {
        ok: true,
        message: `已${allowed ? '允许' : '取消允许'}群 ${chatId}（同事「${updated?.label ?? id}」）。当前允许的群：${allowList.length > 0 ? allowList.join('、') : '（无）'}`,
      };
    }
    const id = requireColleagueId(args, 'test');
    const next = await callService('连接测试失败', () => service.testColleague({ id }));
    const updated = (Array.isArray(next?.colleagues) ? next.colleagues : []).find((colleague) => colleague.id === id);
    const detail = updated?.enabled === false
      ? '同事当前已暂停，凭据验证通过，未建立长连接'
      : `当前连接状态：${updated?.status?.state ?? 'unknown'}`;
    return { ok: true, message: `连接测试通过：同事「${updated?.label ?? id}」（${id}），${detail}。` };
  }

  async function handleRegister(args) {
    const action = args.action;
    if (!REGISTER_ACTIONS.includes(action)) {
      throw new Error(`action 只能是 ${REGISTER_ACTIONS.join('、')}`);
    }
    if (action === 'start') {
      const colleagueId = typeof args.colleagueId === 'string' ? args.colleagueId.trim() : '';
      const brand = args.brand === undefined ? 'feishu' : args.brand;
      const request = colleagueId === '' ? { brand } : { colleagueId };
      await callService('发起扫码授权失败', () => service.startRegistration(request));
      const registration = await waitForRegistration(
        service,
        (current) => (current?.state ?? 'idle') !== 'starting',
        qrWaitMs,
        { sleep, now, pollMs },
      );
      return { ok: true, message: formatRegistrationMessage(registration, originOf()) };
    }
    if (action === 'status') {
      const waitSeconds = args.waitSeconds === undefined ? 0 : args.waitSeconds;
      if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_STATUS_WAIT_SECONDS) {
        throw new Error(`waitSeconds 应为 0 到 ${MAX_STATUS_WAIT_SECONDS} 的整数`);
      }
      const registration = waitSeconds > 0
        ? await waitForRegistration(
          service,
          (current) => TERMINAL_REGISTRATION_STATES.has(current?.state ?? 'idle'),
          waitSeconds * 1000,
          { sleep, now, pollMs },
        )
        : await service.getRegistration();
      const stillActive = waitSeconds > 0 && !TERMINAL_REGISTRATION_STATES.has(registration?.state ?? 'idle');
      return {
        ok: true,
        message: formatRegistrationMessage(registration, originOf(), { waitedSeconds: stillActive ? waitSeconds : 0 }),
      };
    }
    const registration = await callService('取消扫码失败', () => service.cancelRegistration());
    return { ok: true, message: `已取消当前扫码流程（状态：${registration?.state ?? 'idle'}）。` };
  }

  async function handleSendMessage(args, exec) {
    ensureSenderAllowed(exec);
    const agentId = exec?.agent?.id;
    const origin = typeof agentId === 'string' || typeof agentId === 'number' ? `agent:${agentId}` : 'agent';
    const result = await callService('代发消息失败', () => service.sendAsColleague({ ...args, origin }));
    return { ok: true, message: result.message };
  }

  return [
    {
      name: CONFIG_TOOL_NAME,
      description: '读取并修改「AI 同事」（dsh-colleague-agent）插件配置，修改会直接保存并应用到运行中的飞书连接。先调用 action=state 查看现有同事、可用工作区与待启用群，再根据对话里确认的信息调用其他 action。不能读取或修改 App Secret，也不能修改飞书应用身份（App ID / 平台）；新接入应用或补齐权限请用 colleague_register_app。只能更新已有同事，不能新建或删除同事。',
      parameters: CONFIG_PARAMETERS,
      output: textOutput('已处理「AI 同事」配置请求。'),
      execute: async (args, exec) => {
        ensureAgentAllowed(exec);
        return handleConfig(isRecord(args) ? args : {});
      },
    },
    {
      name: REGISTER_TOOL_NAME,
      description: '通过飞书扫码授权接入飞书/Lark 自建应用：新建一位 AI 同事，或给已有同事补齐权限。start 返回二维码图片链接与当前状态，把链接交给用户，让用户用飞书扫码并确认；之后用 action=status 查询结果（可带 waitSeconds 等待）。凭据由飞书直接交给插件保存，不要向用户索要 App Secret。一次只能有一个进行中的扫码流程。',
      parameters: REGISTER_PARAMETERS,
      output: textOutput('已处理飞书应用扫码授权请求。'),
      execute: async (args, exec) => {
        ensureAgentAllowed(exec);
        return handleRegister(isRecord(args) ? args : {});
      },
    },
    {
      name: AGENT_SEND_TOOL_NAME,
    description: '以指定 AI 同事（飞书或 QQ 机器人）身份，向该同事已允许的群代发一条文本或卡片（QQ 渠道的卡片会降级为纯文本）。只需提供调用方已经写好的内容：同事 AI 不参与生成，代发内容不进入同事的对话上下文，也不会触发它的 Gate/回复流程。代发前该同事必须已开启 allowAgentSend（可用 colleague_config 的 state/update 查询和开启）；目标群必须在 groups.allow 中。发送成功返回 message_id；这是外部副作用，重试时请复用同一个 idempotencyKey。',
      parameters: SEND_MESSAGE_PARAMETERS,
      output: textOutput('已处理 AI 同事代发请求。'),
      execute: async (args, exec) => handleSendMessage(isRecord(args) ? args : {}, exec),
    },
  ];
}

function resolveWebOrigin(ctx, logger) {
  const read = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]);
  for (const [key, pick] of [
    ['webApp', (service) => service?.getAdvertisedUrl?.()],
    ['webServer', (service) => service?.getOrigin?.()],
  ]) {
    try {
      const value = pick(read(key));
      if (typeof value === 'string' && value.trim() !== '') return value.trim().replace(/\/+$/, '');
    } catch (error) {
      logger?.warn?.(`[colleague-agent] 读取 DSH Web 地址失败（${key}）：${messageOf(error)}`);
    }
  }
  return '';
}

export function installConfigTools(ctx, service, { logger = console, agentRuntime = null } = {}) {
  const definitions = createConfigToolDefinitions({
    service,
    getOrigin: () => resolveWebOrigin(ctx, logger),
    isBlockedAgent: (agent) => agentRuntime?.isManagedAgent?.(agent) === true,
  });
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.tools;
    if (!tools || typeof tools.register !== 'function') {
      logger?.warn?.('[colleague-agent] 当前 DSH 缺少工具服务，AI 配置工具不可用');
      return;
    }
    for (const definition of definitions) {
      toolsCtx.effect(
        () => tools.register(definition),
        `colleague-agent: tool ${definition.name}`,
      );
    }
  });
}
