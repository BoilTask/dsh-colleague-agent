import {
  ConfigValidationError,
  MODEL_ROLES,
  normalizeModelSelection,
} from '../shared/config.js';
import { workspaceChatKey } from './workspace-resolver.js';
import { platformChatId, canonicalThreadKey } from './channels/conversation.js';

const DEFAULT_CATALOG_TTL_MS = 60_000;

function messageOf(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误');
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || '未知错误';
}

export class ModelSelectionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelSelectionError';
  }
}

export function modelSelectionsEqual(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null);
}

export function selectionFromChatState(row) {
  if (!row || row.followingDefault === true || typeof row.provider !== 'string' || typeof row.model !== 'string') return null;
  if (row.provider === '' || row.model === '') return null;
  return row.reasoningEffort
    ? { provider: row.provider, model: row.model, reasoningEffort: row.reasoningEffort }
    : { provider: row.provider, model: row.model };
}

export function resolvePrimaryModelState({ state = null, colleagueDefault = null, globalDefault = null } = {}) {
  if (state && state.followingDefault === false) {
    const selection = selectionFromChatState(state);
    if (selection) return { selection, source: 'override', following: false };
  }
  if (colleagueDefault && typeof colleagueDefault.provider === 'string' && typeof colleagueDefault.model === 'string') {
    return { selection: { ...colleagueDefault }, source: 'colleague', following: true };
  }
  if (state?.followingDefault === true) {
    return { selection: globalDefault ?? null, source: 'global', following: true };
  }
  return { selection: null, source: 'unset', following: false };
}

export function resolveAuxiliaryModelState({ state = null, colleagueDefault = null } = {}) {
  if (state && state.followingDefault === false) {
    const selection = selectionFromChatState(state);
    if (selection) return { selection, source: 'override' };
  }
  if (colleagueDefault && typeof colleagueDefault.provider === 'string' && typeof colleagueDefault.model === 'string') {
    return { selection: { ...colleagueDefault }, source: 'colleague' };
  }
  return { selection: null, source: 'unset' };
}

export function resolveLivePrimarySelection({ agents, store, colleagueId, chatId, threadKey = '', platform = 'feishu' } = {}) {
  if (!agents || typeof agents.get !== 'function' || !store || !colleagueId || !chatId) return null;
  const chatKey = workspaceChatKey(colleagueId, chatId, threadKey, platform);
  let workspaceId = '';
  try {
    workspaceId = store.getChatWorkspace?.(chatKey)?.workspaceId ?? '';
  } catch {
    return null;
  }
  const channelChatId = platformChatId(platform, chatId);
  const base = workspaceId !== '' ? `${colleagueId}:${channelChatId}:${workspaceId}` : `${colleagueId}:${channelChatId}`;
  const sessionKey = threadKey ? `${base}:thread:${canonicalThreadKey(threadKey, platform)}` : base;
  let sessionId = null;
  try {
    sessionId = store.getAgentSession?.(sessionKey) ?? null;
  } catch {
    return null;
  }
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  let agent = null;
  try {
    agent = agents.get(sessionId) ?? null;
  } catch {
    return null;
  }
  const current = agent?.model?.current?.();
  if (!current || typeof current.provider !== 'string' || typeof current.model !== 'string') return null;
  return {
    provider: current.provider,
    model: current.model,
    ...(typeof current.reasoningEffort === 'string' && current.reasoningEffort !== ''
      ? { reasoningEffort: current.reasoningEffort }
      : {}),
  };
}

export function lowestReasoningEffort(info) {
  const efforts = info?.reasoning?.efforts;
  return Array.isArray(efforts) && efforts.length > 0 && typeof efforts[0]?.id === 'string'
    ? efforts[0].id
    : undefined;
}

export function supportsReasoningEffort(info, effort) {
  if (typeof effort !== 'string' || effort === '') return false;
  const efforts = info?.reasoning?.efforts;
  return Array.isArray(efforts) && efforts.some((item) => item?.id === effort);
}

export async function resolveModelCapabilities(llm, raw, signal = null) {
  let normalized;
  try {
    normalized = normalizeModelSelection(raw);
  } catch (error) {
    if (error instanceof ConfigValidationError) throw new ModelSelectionError(error.message);
    throw error;
  }
  if (!llm || typeof llm.resolveModelInfo !== 'function') {
    throw new ModelSelectionError('当前 DSH 无法校验模型配置');
  }
  if (typeof llm.listProviders === 'function') {
    let providers = null;
    try {
      providers = await llm.listProviders();
    } catch (error) {
      throw new ModelSelectionError(`无法读取模型提供方列表：${messageOf(error)}`);
    }
    if (Array.isArray(providers) && providers.length > 0) {
      const exists = providers.some((provider) => {
        const id = provider?.id ?? provider?.provider;
        return id === normalized.provider;
      });
      if (!exists) throw new ModelSelectionError(`模型提供方不存在或未启用：${normalized.provider}`);
    }
  }
  let info;
  try {
    info = await llm.resolveModelInfo(normalized.provider, normalized.model, signal ?? undefined);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ModelSelectionError(`模型不可用：${normalized.provider}/${normalized.model}（${messageOf(error)}）`);
  }
  if (!info) throw new ModelSelectionError(`模型不可用：${normalized.provider}/${normalized.model}`);
  return { selection: normalized, info };
}

export function assertEffortSupported(info, effort, label = '该模型') {
  if (effort === undefined) return;
  if (!supportsReasoningEffort(info, effort)) {
    const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [];
    if (efforts.length === 0) throw new ModelSelectionError(`${label}不支持思考等级设置`);
    const names = efforts.map((item) => item?.id).filter((id) => typeof id === 'string' && id !== '');
    throw new ModelSelectionError(`${label}不支持思考等级「${effort}」；可选：${names.join('、')}`);
  }
}

export async function validateModelSelection(llm, raw, { signal = null, role = 'model' } = {}) {
  const { selection, info } = await resolveModelCapabilities(llm, raw, signal);
  const label = role === 'auxiliary' ? '辅助模型' : role === 'primary' ? '主模型' : '模型';
  if (selection.reasoningEffort !== undefined) assertEffortSupported(info, selection.reasoningEffort, label);
  return { selection, info };
}

export async function validateColleagueModels(llm, nextModels, previousModels, { signal = null } = {}) {
  if (!nextModels) return undefined;
  const normalized = {};
  for (const role of MODEL_ROLES) {
    const next = nextModels[role];
    if (!next) continue;
    const previous = previousModels?.[role];
    if (previous && modelSelectionsEqual(previous, next)) {
      normalized[role] = { ...next };
      continue;
    }
    const { selection } = await validateModelSelection(llm, next, { signal, role });
    normalized[role] = selection;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export async function resolvePrimarySwitch(llm, currentSelection, requested, { signal = null } = {}) {
  const { selection, info } = await validateModelSelection(llm, requested, { signal, role: 'primary' });
  if (selection.reasoningEffort !== undefined) return selection;
  const currentEffort = currentSelection?.reasoningEffort;
  if (currentEffort && supportsReasoningEffort(info, currentEffort)) {
    return { provider: selection.provider, model: selection.model, reasoningEffort: currentEffort };
  }
  return { provider: selection.provider, model: selection.model };
}

export class ModelCatalog {
  #cache = null;
  #pending = null;

  constructor({ llm, logger = console, ttlMs = DEFAULT_CATALOG_TTL_MS, now = Date.now } = {}) {
    this.llm = llm;
    this.logger = logger;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_CATALOG_TTL_MS;
    this.now = typeof now === 'function' ? now : Date.now;
  }

  async getCatalog({ refresh = false } = {}) {
    if (!refresh && this.#cache && this.now() - this.#cache.fetchedAt < this.ttlMs) return this.#cache;
    if (this.#pending) return this.#pending;
    this.#pending = this.#load()
      .then((catalog) => {
        this.#cache = catalog;
        return catalog;
      })
      .catch((error) => {
        const message = messageOf(error);
        this.logger?.warn?.(`[colleague-agent] 读取模型目录失败：${message}`);
        if (this.#cache) return { ...this.#cache, error: message };
        return { providers: [], fetchedAt: this.now(), error: message };
      })
      .finally(() => {
        this.#pending = null;
      });
    return this.#pending;
  }

  async #load() {
    const llm = this.llm;
    if (!llm || typeof llm.listProviders !== 'function') {
      return { providers: [], fetchedAt: this.now() };
    }
    const rawProviders = await llm.listProviders();
    const providers = [];
    for (const provider of Array.isArray(rawProviders) ? rawProviders : []) {
      const providerId = typeof provider?.id === 'string'
        ? provider.id
        : typeof provider?.provider === 'string' ? provider.provider : '';
      if (providerId === '') continue;
      let rawModels = [];
      let providerError = null;
      try {
        rawModels = typeof llm.listModels === 'function' ? await llm.listModels(providerId) : [];
      } catch (error) {
        providerError = messageOf(error);
        this.logger?.warn?.(`[colleague-agent] 读取模型提供方目录失败（${providerId}）：${providerError}`);
      }
      const models = [];
      for (const rawModel of Array.isArray(rawModels) ? rawModels : []) {
        const id = typeof rawModel?.id === 'string' ? rawModel.id : '';
        if (id === '') continue;
        let efforts = [];
        let defaultEffort;
        let effortsUnavailable = false;
        try {
          if (typeof llm.resolveModelInfo === 'function') {
            const info = await llm.resolveModelInfo(providerId, id);
            efforts = Array.isArray(info?.reasoning?.efforts)
              ? info.reasoning.efforts
                .filter((item) => typeof item?.id === 'string' && item.id !== '')
                .map((item) => ({ id: item.id, name: typeof item.name === 'string' && item.name !== '' ? item.name : item.id }))
              : [];
            if (typeof info?.reasoning?.defaultEffort === 'string') defaultEffort = info.reasoning.defaultEffort;
          }
        } catch {
          effortsUnavailable = true;
        }
        models.push({
          id,
          name: typeof rawModel?.name === 'string' && rawModel.name !== '' ? rawModel.name : id,
          efforts,
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
          ...(effortsUnavailable ? { effortsUnavailable: true } : {}),
        });
      }
      providers.push({
        provider: providerId,
        ...(typeof provider?.displayName === 'string' && provider.displayName !== ''
          ? { name: provider.displayName }
          : {}),
        models,
        ...(providerError ? { error: providerError } : {}),
      });
    }
    return { providers, fetchedAt: this.now() };
  }
}
