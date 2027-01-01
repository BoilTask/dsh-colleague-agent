import { LANGUAGE_MODES, normalizeLanguageMode } from './language.js';
import { canonicalChatId } from './platform-ids.js';

export { LANGUAGE_MODES };

export const CONFIG_VERSION = 1;
export const DEFAULT_CODING_TIMEOUT_MINUTES = 30;
export const MAX_CODING_TIMEOUT_MINUTES = 240;
export const MAX_COLLEAGUES = 50;
export const MAX_GROUPS_PER_COLLEAGUE = 200;
export const MAX_APPROVERS_PER_COLLEAGUE = 200;
export const MAX_SWITCHABLE_WORKSPACES = 50;
export const MAX_SHARED_KNOWLEDGE = 100;
const MAX_METHODOLOGY_LENGTH = 12000;

export const COLLEAGUE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const APP_ID_PATTERN = /^cli_[A-Za-z0-9_-]{1,124}$/;
export const GROUP_ID_PATTERN = /^(?:feishu:)?oc_[A-Za-z0-9_-]{1,124}$/;
export const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{1,124}$/;
export const QQ_APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const QQ_GROUP_ID_PATTERN = /^(?:qq:)?(?!ou_|oc_|om_)[A-Za-z0-9_-]{1,128}$/;
export const QQ_OPEN_ID_PATTERN = /^(?:qq:)?(?!ou_|oc_|om_)[A-Za-z0-9_-]{1,128}$/;
export const SUPPORTED_CHANNELS = Object.freeze(['feishu', 'qq']);
export const WORKSPACE_PATTERN = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/;
export const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const KNOWLEDGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const DEFAULT_REPLY_GUARD = Object.freeze({
  debounceMs: 5000,
  minIntervalMs: 30000,
});

export const DEFAULT_CONTEXT = Object.freeze({
  initialBackfill: 100,
  historyMode: 'on-demand',
  originalRetentionDays: 30,
});

export const DEFAULT_APPROVALS = Object.freeze({
  whitelist: [],
});

export class ConfigValidationError extends Error {
  constructor(field, message) {
    super(`${field}: ${message}`);
    this.name = 'ConfigValidationError';
    this.field = field;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value, field) {
  if (!isRecord(value)) throw new ConfigValidationError(field, '应为对象');
  return value;
}

function optionalString(raw, field, { max = 8000, pattern } = {}) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new ConfigValidationError(field, '应为字符串');
  const value = raw.trim();
  if (value.length > max) throw new ConfigValidationError(field, `长度不能超过 ${max}`);
  if (pattern && value !== '' && !pattern.test(value)) {
    throw new ConfigValidationError(field, '格式不正确');
  }
  return value;
}

function requiredString(raw, field, { max = 128, pattern } = {}) {
  const value = optionalString(raw, field, { max, pattern });
  if (value === '') throw new ConfigValidationError(field, '不能为空');
  return value;
}

function integerInRange(raw, field, fallback, min, max) {
  const value = raw === undefined || raw === null ? fallback : raw;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigValidationError(field, `应为 ${min} 到 ${max} 的整数`);
  }
  return value;
}

function booleanValue(raw, field, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'boolean') throw new ConfigValidationError(field, '应为布尔值');
  return raw;
}

function normalizedIdList(raw, field, { maxItems, pattern, label }) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ConfigValidationError(field, '应为数组');
  if (raw.length > maxItems) throw new ConfigValidationError(field, `最多 ${maxItems} 项`);
  const seen = new Set();
  const values = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new ConfigValidationError(field, `${label}应为字符串`);
    const value = item.trim();
    if (!pattern.test(value)) throw new ConfigValidationError(field, `${label}格式不正确：${value || '（空）'}`);
    if (!seen.has(value)) {
      seen.add(value);
      values.push(value);
    }
  }
  return values;
}

export function makeAppSecretRef(colleagueId) {
  if (typeof colleagueId !== 'string' || !COLLEAGUE_ID_PATTERN.test(colleagueId)) {
    throw new ConfigValidationError('id', '格式不正确');
  }
  return `DSH_COLLEAGUE_${colleagueId.replaceAll('-', '_').toUpperCase()}_APP_SECRET`;
}

export function appSecretRefVersion(colleagueId, ref) {
  const base = makeAppSecretRef(colleagueId);
  if (typeof ref !== 'string') return null;
  if (ref === base) return 1;
  const match = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:v([1-9][0-9]*)$`).exec(ref);
  return match ? Number(match[1]) : null;
}

export function nextAppSecretRef(colleagueId, currentRef) {
  const base = makeAppSecretRef(colleagueId);
  const version = appSecretRefVersion(colleagueId, currentRef) ?? 1;
  return `${base}:v${version + 1}`;
}

export function makeQqAppSecretRef(colleagueId) {
  if (typeof colleagueId !== 'string' || !COLLEAGUE_ID_PATTERN.test(colleagueId)) {
    throw new ConfigValidationError('id', '格式不正确');
  }
  return `DSH_COLLEAGUE_${colleagueId.replaceAll('-', '_').toUpperCase()}_QQ_APP_SECRET`;
}

export function qqAppSecretRefVersion(colleagueId, ref) {
  const base = makeQqAppSecretRef(colleagueId);
  if (typeof ref !== 'string') return null;
  if (ref === base) return 1;
  const match = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:v([1-9][0-9]*)$`).exec(ref);
  return match ? Number(match[1]) : null;
}

export function nextQqAppSecretRef(colleagueId, currentRef) {
  const base = makeQqAppSecretRef(colleagueId);
  const version = qqAppSecretRefVersion(colleagueId, currentRef) ?? 1;
  return `${base}:v${version + 1}`;
}

/** 读取同事当前渠道对应的应用凭据配置，飞书与 QQ 的字段形状不同，对上层统一成同一组。 */
export function channelCredentials(colleague) {
  if (!isRecord(colleague)) return { channel: 'feishu', appId: '', appSecretRef: '', brand: 'feishu' };
  const channel = colleague.channel === 'qq' ? 'qq' : 'feishu';
  if (channel === 'qq') {
    return {
      channel,
      appId: typeof colleague.qq?.appId === 'string' ? colleague.qq.appId.trim() : '',
      appSecretRef: typeof colleague.qq?.appSecretRef === 'string' ? colleague.qq.appSecretRef : '',
      brand: 'qq',
    };
  }
  return {
    channel,
    appId: typeof colleague.feishu?.appId === 'string' ? colleague.feishu.appId.trim() : '',
    appSecretRef: typeof colleague.feishu?.appSecretRef === 'string' ? colleague.feishu.appSecretRef : '',
    brand: colleague.feishu?.brand === 'lark' ? 'lark' : 'feishu',
  };
}

export function generateColleagueId(existingIds = []) {
  const taken = new Set(existingIds);
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const bytes = new Uint8Array(4);
    globalThis.crypto.getRandomValues(bytes);
    const suffix = Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0'))
      .join('')
      .slice(0, 6);
    const id = `colleague-${suffix}`;
    if (!taken.has(id)) return id;
  }
  throw new ConfigValidationError('id', '无法生成唯一同事 ID，请稍后重试');
}

export function generateKnowledgeId(existingIds = []) {
  const taken = new Set(existingIds);
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const bytes = new Uint8Array(4);
    globalThis.crypto.getRandomValues(bytes);
    const suffix = Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0')).join('').slice(0, 6);
    const id = `kb_${suffix}`;
    if (!taken.has(id)) return id;
  }
  throw new ConfigValidationError('sharedKnowledge.id', '无法生成唯一资料 ID，请稍后重试');
}

export function normalizeSharedKnowledge(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ConfigValidationError('sharedKnowledge', '应为数组');
  if (raw.length > MAX_SHARED_KNOWLEDGE) {
    throw new ConfigValidationError('sharedKnowledge', `最多 ${MAX_SHARED_KNOWLEDGE} 条`);
  }
  const seen = new Set();
  const result = [];
  for (let index = 0; index < raw.length; index += 1) {
    const field = `sharedKnowledge[${index}]`;
    const item = raw[index];
    if (!isRecord(item)) throw new ConfigValidationError(field, '应为对象');
    let id = optionalString(item.id, `${field}.id`, { max: 64, pattern: KNOWLEDGE_ID_PATTERN });
    if (id === '') id = generateKnowledgeId([...seen]);
    if (seen.has(id)) throw new ConfigValidationError(`${field}.id`, `资料 ID 重复：${id}`);
    seen.add(id);
    const title = requiredString(item.title, `${field}.title`, { max: 100 });
    const content = requiredString(item.content, `${field}.content`, { max: 4000 });
    const updatedAt = Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0
      ? Math.trunc(Number(item.updatedAt))
      : Date.now();
    result.push({ id, title, content, updatedAt });
  }
  return result;
}

function normalizeDefaults(raw) {
  if (raw === undefined || raw === null) return { methodology: '' };
  if (!isRecord(raw)) throw new ConfigValidationError('defaults', '应为对象');
  return {
    methodology: optionalString(raw.methodology, 'defaults.methodology', { max: MAX_METHODOLOGY_LENGTH }),
  };
}

export const MODEL_ROLES = Object.freeze(['primary', 'auxiliary']);

export function normalizeModelSelection(raw, field = 'model') {
  const input = requireRecord(raw, field);
  const unknown = Object.keys(input).filter((key) => !['provider', 'model', 'reasoningEffort'].includes(key));
  if (unknown.length > 0) {
    throw new ConfigValidationError(field, `不支持字段：${unknown.join('、')}`);
  }
  const provider = requiredString(input.provider, `${field}.provider`, { max: 200 });
  const model = requiredString(input.model, `${field}.model`, { max: 256 });
  const effort = input.reasoningEffort === undefined || input.reasoningEffort === null
    ? ''
    : requiredString(input.reasoningEffort, `${field}.reasoningEffort`, { max: 64 });
  return effort === '' ? { provider, model } : { provider, model, reasoningEffort: effort };
}

function normalizeModels(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new ConfigValidationError('models', '应为对象');
  const unknown = Object.keys(raw).filter((key) => !MODEL_ROLES.includes(key));
  if (unknown.length > 0) {
    throw new ConfigValidationError('models', `不支持字段：${unknown.join('、')}`);
  }
  const models = {};
  for (const role of MODEL_ROLES) {
    const value = raw[role];
    if (value === undefined || value === null) continue;
    models[role] = normalizeModelSelection(value, `models.${role}`);
  }
  return Object.keys(models).length > 0 ? models : undefined;
}

function mergeModelsPatch(current, patch) {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  if (!isRecord(patch)) return patch;
  const merged = isRecord(current) ? { ...current } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (MODEL_ROLES.includes(key)) {
      if (value === undefined) continue;
      if (value === null) delete merged[key];
      else merged[key] = value;
    } else {
      merged[key] = value;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function normalizeColleague(raw, { defaultWorkspace = '' } = {}) {
  const input = requireRecord(raw, 'colleague');
  const id = optionalString(input.id, 'id', { max: 32, pattern: COLLEAGUE_ID_PATTERN })
    || generateColleagueId();
  if (!COLLEAGUE_ID_PATTERN.test(id)) throw new ConfigValidationError('id', '格式不正确');
  const label = requiredString(input.label, 'label', { max: 40 });
  const channel = optionalString(input.channel, 'channel', { max: 32 }) || 'feishu';
  if (!SUPPORTED_CHANNELS.includes(channel)) {
    throw new ConfigValidationError('channel', `只支持 ${SUPPORTED_CHANNELS.join('、')}`);
  }
  const fallbackWorkspace = typeof defaultWorkspace === 'function'
    ? defaultWorkspace(id)
    : defaultWorkspace;
  const workspaceInput = optionalString(input.workspace, 'workspace', { max: 500 });
  const workspace = workspaceInput === '' ? optionalString(fallbackWorkspace, 'workspace', { max: 500 }) : workspaceInput;
  if (workspace === '') throw new ConfigValidationError('workspace', '不能为空');
  if (!WORKSPACE_PATTERN.test(workspace)) {
    throw new ConfigValidationError('workspace', '应为绝对路径');
  }

  const groups = isRecord(input.groups) ? input.groups : {};
  const approvals = isRecord(input.approvals) ? input.approvals : {};
  const guard = isRecord(input.replyGuard) ? input.replyGuard : {};
  const context = isRecord(input.context) ? input.context : {};
  const allow = normalizedIdList(groups.allow, 'groups.allow', {
    maxItems: MAX_GROUPS_PER_COLLEAGUE,
    pattern: channel === 'qq' ? QQ_GROUP_ID_PATTERN : GROUP_ID_PATTERN,
    label: '群 ID ',
  }).map((entry) => canonicalChatId(entry, channel));
  const workspaceId = optionalString(input.workspaceId, 'workspaceId', { max: 128, pattern: WORKSPACE_ID_PATTERN });
  const switchableWorkspaceIds = normalizedIdList(input.switchableWorkspaceIds, 'switchableWorkspaceIds', {
    maxItems: MAX_SWITCHABLE_WORKSPACES,
    pattern: WORKSPACE_ID_PATTERN,
    label: '工作区 ID ',
  }).filter((id) => id !== workspaceId);

  const historyMode = context.historyMode === undefined ? 'on-demand' : context.historyMode;
  if (historyMode !== 'on-demand') {
    throw new ConfigValidationError('context.historyMode', '首版只支持 on-demand');
  }

  let language;
  try {
    language = normalizeLanguageMode(input.language);
  } catch (error) {
    throw new ConfigValidationError('language', '只能是 auto、zh-CN 或 en-US');
  }
  let channelConfig;
  if (channel === 'qq') {
    const qq = requireRecord(input.qq, 'qq');
    const appId = requiredString(qq.appId, 'qq.appId', { max: 128, pattern: QQ_APP_ID_PATTERN });
    const baseSecretRef = makeQqAppSecretRef(id);
    const candidateSecretRef = qq.appSecretRef;
    const secretRef = qqAppSecretRefVersion(id, candidateSecretRef) !== null ? candidateSecretRef : baseSecretRef;
    channelConfig = { qq: { appId, appSecretRef: secretRef } };
  } else {
    const feishu = requireRecord(input.feishu, 'feishu');
    const brand = feishu.brand === undefined ? 'feishu' : feishu.brand;
    if (brand !== 'feishu' && brand !== 'lark') {
      throw new ConfigValidationError('feishu.brand', '只能是 feishu 或 lark');
    }
    const appId = requiredString(feishu.appId, 'feishu.appId', { max: 128, pattern: APP_ID_PATTERN });
    const baseSecretRef = makeAppSecretRef(id);
    const candidateSecretRef = feishu.appSecretRef;
    const secretRef = appSecretRefVersion(id, candidateSecretRef) !== null ? candidateSecretRef : baseSecretRef;
    channelConfig = { feishu: { brand, appId, appSecretRef: secretRef } };
  }
  const result = {
    id,
    label,
    channel,
    enabled: booleanValue(input.enabled, 'enabled', true),
    language,
    ...channelConfig,
    persona: optionalString(input.persona, 'persona', { max: 6000 }),
    methodology: optionalString(input.methodology, 'methodology', { max: MAX_METHODOLOGY_LENGTH }),
    workspace,
    workspaceId,
    switchableWorkspaceIds,
    groups: {
      allow,
      requireAddedByToEnable: booleanValue(groups.requireAddedByToEnable, 'groups.requireAddedByToEnable', true),
    },
    approvals: {
      whitelist: normalizedIdList(approvals.whitelist, 'approvals.whitelist', {
        maxItems: MAX_APPROVERS_PER_COLLEAGUE,
        pattern: channel === 'qq' ? QQ_OPEN_ID_PATTERN : OPEN_ID_PATTERN,
        label: channel === 'qq' ? '审批人 QQ openid ' : '审批人 open_id ',
      }).map((entry) => (channel === 'qq' && entry.startsWith('qq:') ? entry.slice(3) : entry)),
    },
    replyGuard: {
      debounceMs: integerInRange(guard.debounceMs, 'replyGuard.debounceMs', DEFAULT_REPLY_GUARD.debounceMs, 0, 60000),
      minIntervalMs: integerInRange(guard.minIntervalMs, 'replyGuard.minIntervalMs', DEFAULT_REPLY_GUARD.minIntervalMs, 0, 3600000),
    },
    context: {
      initialBackfill: integerInRange(context.initialBackfill, 'context.initialBackfill', DEFAULT_CONTEXT.initialBackfill, 0, 100),
      historyMode,
      originalRetentionDays: integerInRange(
        context.originalRetentionDays,
        'context.originalRetentionDays',
        DEFAULT_CONTEXT.originalRetentionDays,
        1,
        365,
      ),
    },
    diagnosticEcho: booleanValue(input.diagnosticEcho, 'diagnosticEcho', false),
    allowAgentSend: booleanValue(input.allowAgentSend, 'allowAgentSend', false),
  };
  const models = normalizeModels(input.models);
  if (models !== undefined) result.models = models;
  return result;
}

export function mergeColleaguePatch(base, patch) {
  const current = requireRecord(base, 'colleague');
  const update = requireRecord(patch, 'colleague patch');
  const merged = {
    ...current,
    ...update,
    id: current.id,
    feishu: {
      ...(isRecord(current.feishu) ? current.feishu : {}),
      ...(isRecord(update.feishu) ? update.feishu : {}),
    },
    qq: {
      ...(isRecord(current.qq) ? current.qq : {}),
      ...(isRecord(update.qq) ? update.qq : {}),
    },
    groups: {
      ...(isRecord(current.groups) ? current.groups : {}),
      ...(isRecord(update.groups) ? update.groups : {}),
    },
    approvals: {
      ...(isRecord(current.approvals) ? current.approvals : {}),
      ...(isRecord(update.approvals) ? update.approvals : {}),
    },
    replyGuard: {
      ...(isRecord(current.replyGuard) ? current.replyGuard : {}),
      ...(isRecord(update.replyGuard) ? update.replyGuard : {}),
    },
    context: {
      ...(isRecord(current.context) ? current.context : {}),
      ...(isRecord(update.context) ? update.context : {}),
    },
  };
  const models = mergeModelsPatch(current.models, update.models);
  if (models === undefined) delete merged.models;
  else merged.models = models;
  return merged;
}

export function normalizeConfig(raw, { defaultWorkspace = '' } = {}) {
  if (raw === undefined || raw === null) return { version: CONFIG_VERSION, colleagues: [] };
  if (!isRecord(raw)) throw new ConfigValidationError('config', '应为对象');
  const version = raw.version === undefined ? CONFIG_VERSION : raw.version;
  if (version !== CONFIG_VERSION) {
    throw new ConfigValidationError('version', `只支持配置版本 ${CONFIG_VERSION}`);
  }
  if (raw.unrestrictedAccess !== undefined && typeof raw.unrestrictedAccess !== 'boolean') {
    throw new ConfigValidationError('unrestrictedAccess', '应为布尔值');
  }
  if (raw.codingDelegation !== undefined && typeof raw.codingDelegation !== 'boolean') {
    throw new ConfigValidationError('codingDelegation', '应为布尔值');
  }
  if (raw.codingTimeoutMinutes !== undefined) {
    if (!Number.isInteger(raw.codingTimeoutMinutes)
      || raw.codingTimeoutMinutes < 1
      || raw.codingTimeoutMinutes > MAX_CODING_TIMEOUT_MINUTES) {
      throw new ConfigValidationError('codingTimeoutMinutes', `应为 1 到 ${MAX_CODING_TIMEOUT_MINUTES} 的整数`);
    }
  }
  const colleaguesInput = raw.colleagues === undefined ? [] : raw.colleagues;
  if (!Array.isArray(colleaguesInput)) throw new ConfigValidationError('colleagues', '应为数组');
  if (colleaguesInput.length > MAX_COLLEAGUES) {
    throw new ConfigValidationError('colleagues', `最多 ${MAX_COLLEAGUES} 位同事`);
  }
  const seen = new Set();
  const colleagues = colleaguesInput.map((entry, index) => {
    let normalized;
    try {
      normalized = normalizeColleague(entry, { defaultWorkspace });
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        throw new ConfigValidationError(`colleagues[${index}].${error.field}`, error.message.slice(error.message.indexOf(': ') + 2));
      }
      throw error;
    }
    if (seen.has(normalized.id)) {
      throw new ConfigValidationError(`colleagues[${index}].id`, `同事 ID 重复：${normalized.id}`);
    }
    seen.add(normalized.id);
    return normalized;
  });
  const sharedKnowledge = normalizeSharedKnowledge(raw.sharedKnowledge);
  const defaults = normalizeDefaults(raw.defaults);
  const config = { version: CONFIG_VERSION, colleagues };
  if (defaults.methodology !== '') config.defaults = defaults;
  if (sharedKnowledge.length > 0) config.sharedKnowledge = sharedKnowledge;
  if (raw.unrestrictedAccess === true) config.unrestrictedAccess = true;
  if (raw.codingDelegation === false) config.codingDelegation = false;
  if (raw.codingTimeoutMinutes !== undefined) config.codingTimeoutMinutes = raw.codingTimeoutMinutes;
  return config;
}
