const AUXILIARY_TASK = Object.freeze({
  id: 'colleague-agent-auxiliary',
  label: '同事辅助模型',
  defaultModel: 'auxiliary',
  defaultEffort: 'lowest',
});

export class LlmError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'LlmError';
  }
}

function messageOf(error) {
  return (error instanceof Error ? error.message : String(error ?? '未知错误'))
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

function validSelection(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.provider === 'string' && value.provider !== ''
    && typeof value.model === 'string' && value.model !== '',
  );
}

export class DirectLlm {
  #effortCache = new Map();
  #infoCache = new Map();
  #auxService = null;
  #auxSlot = null;
  #auxPreferenceDispose = null;

  constructor({
    llm,
    defaultModel,
    logger = null,
    rootCtx = null,
    resolveAuxiliary = null,
    resolvePrimary = null,
  }) {
    if (!llm || typeof llm.stream !== 'function') throw new TypeError('DSH llm 服务不可用');
    if (!defaultModel || typeof defaultModel.currentSelection !== 'function') {
      throw new TypeError('DSH 默认模型服务不可用');
    }
    this.llm = llm;
    this.defaultModel = defaultModel;
    this.logger = logger;
    this.rootCtx = rootCtx;
    this.resolveAuxiliary = typeof resolveAuxiliary === 'function' ? resolveAuxiliary : null;
    this.resolvePrimary = typeof resolvePrimary === 'function' ? resolvePrimary : null;
  }

  selection() {
    const selection = this.defaultModel.currentSelection();
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
      throw new LlmError('没有可用的默认模型');
    }
    return selection;
  }

  listProviders() {
    return this.llm.listProviders?.();
  }

  listModels(provider) {
    return this.llm.listModels?.(provider);
  }

  resolveModelInfo(provider, model, signal) {
    return this.llm.resolveModelInfo?.(provider, model, signal);
  }

  async #modelInfo(selection, signal) {
    const key = `${selection.provider}/${selection.model}`;
    if (this.#infoCache.has(key)) return this.#infoCache.get(key);
    if (typeof this.llm.resolveModelInfo !== 'function') return null;
    try {
      const info = await this.llm.resolveModelInfo(selection.provider, selection.model, signal);
      if (info) {
        this.#infoCache.set(key, info);
        return info;
      }
      return null;
    } catch (error) {
      if (signal?.aborted) throw error;
      this.logger?.warn?.(`[colleague-agent] 读取模型信息失败，轻量调用使用适配器默认思考等级：${messageOf(error)}`);
      return null;
    }
  }

  async #leastReasoningEffort(selection, signal) {
    const key = `${selection.provider}/${selection.model}`;
    if (this.#effortCache.has(key)) return this.#effortCache.get(key);
    const info = await this.#modelInfo(selection, signal);
    const effort = info?.reasoning?.efforts?.[0]?.id;
    if (typeof effort === 'string' && effort !== '') {
      this.#effortCache.set(key, effort);
      return effort;
    }
    return undefined;
  }

  async #withLowestEffort(selection, signal) {
    const base = { provider: selection.provider, model: selection.model };
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '') {
      return { ...base, reasoningEffort: selection.reasoningEffort };
    }
    const effort = await this.#leastReasoningEffort(base, signal);
    return effort ? { ...base, reasoningEffort: effort } : base;
  }

  async #atLowestEffort(selection, signal) {
    const base = { provider: selection.provider, model: selection.model };
    const effort = await this.#leastReasoningEffort(base, signal);
    return effort ? { ...base, reasoningEffort: effort } : base;
  }

  #bindAuxiliarySlot() {
    const ctx = this.rootCtx;
    if (!ctx || typeof ctx.get !== 'function') return null;
    let service = null;
    try {
      service = ctx.get('auxiliaryModel');
    } catch {
      return null;
    }
    if (!service) return null;
    if (this.#auxService === service) return this.#auxSlot;
    this.#releaseAuxiliaryPreference();
    let slot = null;
    try {
      const ctor = service.constructor;
      if (typeof ctor?.bindSlot === 'function') {
        if (typeof service.registerPreference === 'function') {
          try {
            const dispose = service.registerPreference(AUXILIARY_TASK.id, () => ({ model: 'auxiliary' }));
            if (typeof dispose === 'function') this.#auxPreferenceDispose = dispose;
          } catch {
            // 已有声明或偏好行时沿用现有声明。
          }
        }
        slot = ctor.bindSlot(ctx, AUXILIARY_TASK, 'bundle');
      }
    } catch (error) {
      this.logger?.warn?.(`[colleague-agent] 接入 DSH 共享辅助模型失败，回退主模型最低档：${messageOf(error)}`);
    }
    this.#auxService = service;
    this.#auxSlot = slot;
    return slot;
  }

  #releaseAuxiliaryPreference() {
    const dispose = this.#auxPreferenceDispose;
    this.#auxPreferenceDispose = null;
    if (typeof dispose !== 'function') return;
    try {
      dispose();
    } catch {
      // 服务替换时旧偏好已随旧实例失效。
    }
  }

  #primarySelection(scope) {
    if (this.resolvePrimary) {
      try {
        const resolved = this.resolvePrimary(scope ?? null);
        if (validSelection(resolved)) {
          return {
            provider: resolved.provider,
            model: resolved.model,
            ...(typeof resolved.reasoningEffort === 'string' && resolved.reasoningEffort !== ''
              ? { reasoningEffort: resolved.reasoningEffort }
              : {}),
          };
        }
      } catch (error) {
        this.logger?.warn?.(`[colleague-agent] 解析当前会话主模型失败，回退 DSH 默认模型：${messageOf(error)}`);
      }
    }
    return this.selection();
  }

  async #resolveAuxiliarySelection(scope, signal) {
    let requested = null;
    if (this.resolveAuxiliary) {
      try {
        requested = this.resolveAuxiliary(scope ?? null);
      } catch (error) {
        this.logger?.warn?.(`[colleague-agent] 解析辅助模型配置失败：${messageOf(error)}`);
      }
    }
    if (validSelection(requested)) {
      return await this.#withLowestEffort(requested, signal);
    }
    const primary = this.#primarySelection(scope);
    const slot = this.#bindAuxiliarySlot();
    if (slot && typeof slot.resolve === 'function') {
      try {
        const resolved = await slot.resolve(primary, signal);
        const route = resolved?.route;
        if (validSelection(route)) {
          let reasoningEffort;
          if (typeof resolved.configure === 'function') {
            const info = await this.#modelInfo(route, signal);
            if (info) {
              try {
                const controls = resolved.configure({}, info);
                if (typeof controls?.reasoningEffort === 'string' && controls.reasoningEffort !== '') {
                  reasoningEffort = controls.reasoningEffort;
                }
              } catch (error) {
                if (signal?.aborted) throw error;
                this.logger?.warn?.(`[colleague-agent] 应用共享辅助模型思考等级失败，使用适配器默认值：${messageOf(error)}`);
              }
            }
          }
          return {
            provider: route.provider,
            model: route.model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          };
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        this.logger?.warn?.(`[colleague-agent] 解析 DSH 共享辅助模型失败，回退当前会话主模型最低档：${messageOf(error)}`);
      }
    }
    return await this.#atLowestEffort(primary, signal);
  }

  async describeAuxiliary(scope, signal = null) {
    return this.#resolveAuxiliarySelection(scope, signal);
  }

  dispose() {
    this.#releaseAuxiliaryPreference();
    this.#auxSlot = null;
    this.#auxService = null;
  }

  async complete({ system, prompt, signal, maxTokens = 2048, lightweight = false, scope = null }) {
    const selection = lightweight
      ? await this.#resolveAuxiliarySelection(scope, signal)
      : this.selection();
    const reasoningEffort = selection.reasoningEffort;
    const options = {
      provider: selection.provider,
      model: selection.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      system,
      maxTokens,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(signal ? { signal } : {}),
    };
    let text = '';
    let finish = null;
    try {
      for await (const chunk of this.llm.stream(options)) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text;
        } else if (chunk?.type === 'finish') {
          finish = chunk.reason ?? null;
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new LlmError(`模型调用失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (finish && finish.kind !== 'stop') {
      // 输出达到上限但已有文本时交给调用方解析；判断 JSON 不完整会按不回复处理。
      if (finish.kind === 'max-tokens' && text.trim() !== '') return text.trim();
      const detail = finish.kind === 'error' || finish.kind === 'aborted'
        ? finish.failure?.message ?? finish.failure?.code
        : finish.kind;
      throw new LlmError(`模型调用未正常结束：${detail ?? finish.kind}`);
    }
    return text.trim();
  }
}
