export class LlmError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'LlmError';
  }
}

export class DirectLlm {
  #effortCache = new Map();

  constructor({ llm, defaultModel, logger = null }) {
    if (!llm || typeof llm.stream !== 'function') throw new TypeError('DSH llm 服务不可用');
    if (!defaultModel || typeof defaultModel.currentSelection !== 'function') {
      throw new TypeError('DSH 默认模型服务不可用');
    }
    this.llm = llm;
    this.defaultModel = defaultModel;
    this.logger = logger;
  }

  selection() {
    const selection = this.defaultModel.currentSelection();
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
      throw new LlmError('没有可用的默认模型');
    }
    return selection;
  }

  async #leastReasoningEffort(selection, signal) {
    const key = `${selection.provider}/${selection.model}`;
    if (this.#effortCache.has(key)) return this.#effortCache.get(key);
    if (typeof this.llm.resolveModelInfo !== 'function') return undefined;
    try {
      const info = await this.llm.resolveModelInfo(selection.provider, selection.model, signal);
      const effort = info?.reasoning?.efforts?.[0]?.id;
      if (typeof effort === 'string' && effort !== '') {
        this.#effortCache.set(key, effort);
        return effort;
      }
      return undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 200);
      this.logger?.warn?.(`[colleague-agent] 读取模型推理档位失败，轻量判断改用适配器默认值：${message}`);
      return undefined;
    }
  }

  async complete({ system, prompt, signal, maxTokens = 2048, lightweight = false }) {
    const selection = this.selection();
    // 轻量判断（Gate）选该模型最低推理档，避免继承默认的 max 档耗尽输出预算。
    const reasoningEffort = lightweight
      ? await this.#leastReasoningEffort(selection, signal)
      : selection.reasoningEffort;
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
