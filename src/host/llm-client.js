export class LlmError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'LlmError';
  }
}

export class DirectLlm {
  constructor({ llm, defaultModel }) {
    if (!llm || typeof llm.stream !== 'function') throw new TypeError('DSH llm 服务不可用');
    if (!defaultModel || typeof defaultModel.currentSelection !== 'function') {
      throw new TypeError('DSH 默认模型服务不可用');
    }
    this.llm = llm;
    this.defaultModel = defaultModel;
  }

  selection() {
    const selection = this.defaultModel.currentSelection();
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
      throw new LlmError('没有可用的默认模型');
    }
    return selection;
  }

  async complete({ system, prompt, signal, maxTokens = 800 }) {
    const selection = this.selection();
    const options = {
      provider: selection.provider,
      model: selection.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      system,
      maxTokens,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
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
      const detail = finish.kind === 'error' || finish.kind === 'aborted'
        ? finish.failure?.message ?? finish.failure?.code
        : finish.kind;
      throw new LlmError(`模型调用未正常结束：${detail ?? finish.kind}`);
    }
    return text.trim();
  }
}
