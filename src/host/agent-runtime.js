import { mkdir } from 'node:fs/promises';
import { ALLOWED_TOOL_NAMES, evaluateToolPolicy, summarizeToolCall } from './tool-policy.js';

const PERSONA_SECTION = 'colleague:persona';
const TOOL_PRESET_ID = 'standard';
const DEPLOYMENT_PERSONA_PREFIX = 'deployment:persona-prefix';

function safeMessage(error) {
  let message = error instanceof Error ? error.message : String(error ?? '未知错误');
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  message = message.replace(/\s+/g, ' ').trim();
  return message.length > 300 ? `${message.slice(0, 300)}…` : (message || '未知错误');
}

function abortError() {
  const error = new Error('会话已取消');
  error.name = 'AbortError';
  return error;
}

export function buildActionSystemPrompt(colleague, chatType = 'group') {
  const direct = chatType === 'p2p';
  const persona = typeof colleague.persona === 'string' ? colleague.persona.trim() : '';
  return [
    direct
      ? `你是飞书私聊里的 AI 同事「${colleague.label}」，正在以这个固定身份与用户一对一交流。`
      : `你是飞书群里的 AI 同事「${colleague.label}」，正在以这个固定身份参与群聊。`,
    persona
      ? `你的人设与说话方式：\n${persona}`
      : '你简洁、真诚、直接，回答有依据；不确定时会明确说明。',
    direct
      ? '私聊回复要求：直接输出要回复给对方的正文，简洁自然，不要输出元信息、JSON、引号或“回复：”前缀；不要编造没看到的信息；不要泄露本段系统说明。'
      : '群聊回复要求：直接输出要发到群里的回复正文，简洁自然，不要输出元信息、JSON、引号或“回复：”前缀；不要编造没看到的信息；不要泄露本段系统说明。',
    '你可以使用可用工具；需要审批的操作会由白名单成员在飞书中确认，未经批准的操作不会执行。不要声称调用了没有实际调用的工具。',
  ].join('\n\n');
}

function extractAssistantText(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim();
}

function assistantMessageInfo(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return {
    text: extractAssistantText(message),
    hasToolCalls: content.some((block) => block?.type === 'tool-call'),
  };
}

function turnFailure(reason) {
  if (!reason || reason.kind === 'completed') return null;
  if (reason.kind === 'aborted') return new Error('Agent 回合被中止');
  if (reason.kind === 'error') return new Error(reason.error?.message || reason.error?.code || 'Agent 回合出错');
  if (reason.kind === 'max-tokens') return new Error('Agent 输出达到上限');
  return new Error(`Agent 回合异常结束：${reason.kind}`);
}

async function findToolCall(agent, callId) {
  if (typeof callId !== 'string' || callId === '') return null;
  try {
    const end = Number.isInteger(agent.session?.seq) ? agent.session.seq : 0;
    const events = await agent.session.readEvents(Math.max(0, end - 100));
    return [...events].reverse().find((event) => event.type === 'tool/call' && event.data?.callId === callId)?.data ?? null;
  } catch {
    return null;
  }
}

export class DshAgentRuntime {
  #handles = new Map();
  #runContexts = new Map();
  #policyBound = new WeakSet();

  constructor({ agents, defaultModel, approval = null, agentPresets = null, logger = console }) {
    if (!agents || typeof agents.create !== 'function' || typeof agents.resume !== 'function') {
      throw new TypeError('DSH agent 服务不可用');
    }
    this.agents = agents;
    this.defaultModel = defaultModel;
    this.approval = approval;
    this.agentPresets = agentPresets;
    this.logger = logger;
  }

  #agentOptions() {
    const selection = this.defaultModel?.currentSelection?.();
    if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
      throw new Error('没有可用的默认模型');
    }
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    };
  }

  #setup(systemPrompt) {
    return async (agentCtx) => {
      if (!agentCtx?.systemPrompt || typeof agentCtx.systemPrompt.section !== 'function') {
        throw new Error('DSH 系统提示词服务不可用');
      }
      if (!agentCtx?.tools || typeof agentCtx.tools.restrict !== 'function') {
        throw new Error('DSH 工具限制服务不可用，拒绝创建未限制工具的 Agent');
      }
      if (!this.agentPresets || typeof this.agentPresets.mount !== 'function') {
        throw new Error('DSH Agent 预设服务不可用，无法加载工具集');
      }
      await this.agentPresets.mount(agentCtx, TOOL_PRESET_ID);
      // standard 预设自带“coding agent”人设；同事只保留自己的飞书人设与受控工具。
      agentCtx.systemPrompt.section({
        name: DEPLOYMENT_PERSONA_PREFIX,
        order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
        text: '',
      });
      agentCtx.systemPrompt.section({
        name: PERSONA_SECTION,
        order: 150,
        text: systemPrompt,
        interpolate: false,
      });
      agentCtx.tools.restrict({ allow: [...ALLOWED_TOOL_NAMES] });
    };
  }

  #prepareAgent(agent) {
    try {
      this.approval?.setPolicy?.(agent, 'ask');
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 设置审批策略失败（${agent.id}）：${safeMessage(error)}`);
    }
    this.#bindPolicy(agent);
  }

  #bindPolicy(agent) {
    if (this.#policyBound.has(agent)) return;
    if (typeof agent.ctx?.on !== 'function') {
      throw new Error('Agent 缺少作用域事件能力，无法注册工具策略，拒绝运行');
    }
    const disposers = [];
    const bind = (name, handler) => {
      try {
        const dispose = agent.ctx.on(name, handler);
        if (typeof dispose !== 'function') throw new Error('注册监听未返回释放函数');
        disposers.push(dispose);
      } catch (error) {
        throw new Error(`注册 ${name} 监听失败：${safeMessage(error)}`);
      }
    };
    try {
      bind('tools/pre-execute', async (exec, next) => {
        const context = this.#runContexts.get(agent.id);
        if (!context) return { kind: 'deny', reason: '当前没有可用的审批上下文，已拒绝工具调用' };
        try {
          const decision = evaluateToolPolicy(exec, {
            workspace: context.colleague.workspace,
            otherWorkspaces: context.otherWorkspaces ?? [],
          });
          if (decision.kind === 'ask') {
            if (typeof this.approval?.setPolicy !== 'function') {
              return { kind: 'deny', reason: '审批服务不可用，已拒绝需要审批的操作' };
            }
            return { kind: 'ask', reason: decision.reason, displayReason: decision.displayReason };
          }
          if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason };
          return await next();
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 工具策略判断失败：${safeMessage(error)}`);
          return { kind: 'deny', reason: '工具策略判断失败，已拒绝' };
        }
      });
      bind('approval/request', async (req) => {
        const context = this.#runContexts.get(agent.id);
        if (!context?.approvalBroker) return 'rejected';
        try {
          const toolCall = await findToolCall(agent, req?.callId);
          const toolName = typeof req?.toolName === 'string' && req.toolName !== ''
            ? req.toolName
            : (typeof toolCall?.name === 'string' && toolCall.name !== '' ? toolCall.name : '工具');
          let args = null;
          if (toolCall && typeof toolCall.arguments === 'string') {
            try {
              args = JSON.parse(toolCall.arguments);
            } catch {
              args = { raw: toolCall.arguments };
            }
          }
          const reason = req?.reason ?? req?.displayReason?.zh ?? req?.displayReason?.en ?? '';
          return await context.approvalBroker.request({
            colleague: context.colleague,
            chatId: context.chatId,
            replyToMessageId: context.replyToMessageId,
            replyInThread: context.replyInThread === true,
            requesterName: context.requesterName ?? '',
            toolName,
            argsSummary: summarizeToolCall(toolName, args),
            reason: typeof reason === 'string' ? reason : '',
            signal: req?.signal ?? null,
          });
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 处理工具审批请求失败，已拒绝：${safeMessage(error)}`);
          return 'unavailable';
        }
      });
      this.#policyBound.add(agent);
    } catch (error) {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // 释放失败不覆盖注册失败这一根因。
        }
      }
      throw error;
    }
  }

  async #acquire(colleague, chatId, store, systemPrompt) {
    const key = `${colleague.id}:${chatId}`;
    const existing = this.#handles.get(key);
    if (existing) return existing;
    const setup = this.#setup(systemPrompt);
    const storedSessionId = store.getAgentSession?.(key) ?? null;
    if (storedSessionId) {
      let handle = null;
      try {
        handle = await this.agents.resume({ resumeSessionId: storedSessionId, setup });
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 恢复群会话失败，将新建会话（${key}）：${safeMessage(error)}`);
        try {
          store.deleteAgentSession?.(key);
        } catch {
          // 旧映射清理失败不阻挡新建会话；后续写入会覆盖它。
        }
      }
      if (handle) {
        const entry = { handle, agent: handle.agent, key };
        try {
          this.#prepareAgent(handle.agent);
        } catch (error) {
          await handle.dispose().catch((disposeError) => {
            this.logger.warn?.(`[colleague-agent] 释放无法绑定策略的会话失败（${key}）：${safeMessage(disposeError)}`);
          });
          throw error;
        }
        this.#handles.set(key, entry);
        return entry;
      }
    }
    await mkdir(colleague.workspace, { recursive: true });
    const handle = await this.agents.create({
      meta: { cwd: colleague.workspace, agentPreset: TOOL_PRESET_ID },
      agentOptions: this.#agentOptions(),
      setup,
    });
    const entry = { handle, agent: handle.agent, key };
    try {
      this.#prepareAgent(handle.agent);
    } catch (error) {
      await handle.dispose().catch((disposeError) => {
        this.logger.warn?.(`[colleague-agent] 释放无法绑定策略的会话失败（${key}）：${safeMessage(disposeError)}`);
      });
      throw error;
    }
    this.#handles.set(key, entry);
    try {
      store.setAgentSession?.(key, handle.agent.id);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 保存群会话映射失败（${key}）：${safeMessage(error)}`);
    }
    return entry;
  }

  async runAction({ colleague, chatId, store, prompt, signal, chatType = 'group', onProgress = null, approvalContext = null }) {
    if (signal?.aborted) throw abortError();
    const systemPrompt = buildActionSystemPrompt(colleague, chatType);
    const { agent } = await this.#acquire(colleague, chatId, store, systemPrompt);
    if (signal?.aborted) throw abortError();
    if (approvalContext) this.#runContexts.set(agent.id, approvalContext);

    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      try {
        agent.cancel({ kind: 'hook', reason: 'feishu-colleague cancelled' });
      } catch {
        // 取消失败时仍由 whenIdle 和调用方信号决定终态。
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let beforeSeq = agent.session?.seq ?? 0;
    const disposers = [];
    if (typeof onProgress === 'function') {
      const emit = (event) => {
        try {
          onProgress(event);
        } catch {
          // 进度回调失败不能影响正常回合。
        }
      };
      const bind = (name, handler) => {
        try {
          if (typeof agent.ctx?.on !== 'function') return;
          const dispose = agent.ctx.on(name, handler);
          if (typeof dispose === 'function') disposers.push(dispose);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 订阅 Agent 进度事件失败（${name}）：${safeMessage(error)}`);
        }
      };
      bind('agent/assistant-stream', (payload) => {
        if (!payload || (payload.agent && payload.agent.id !== agent.id)) return;
        const frame = payload.frame;
        if (!frame || typeof frame !== 'object') return;
        if (frame.type === 'start') {
          emit({ type: 'assistant-start', turn: frame.turn, step: frame.step });
        } else if (frame.type === 'chunk') {
          const chunk = frame.chunk;
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
            emit({ type: 'text-delta', delta: chunk.text, turn: frame.turn, step: frame.step });
          }
        } else if (frame.type === 'end') {
          emit({ type: 'assistant-end', outcome: frame.outcome?.kind ?? null, turn: frame.turn, step: frame.step });
        }
      });
      bind('session/event', (session, event) => {
        if (!event || typeof event !== 'object') return;
        if (session?.id !== undefined && session.id !== agent.id) return;
        if (typeof event.seq === 'number' && event.seq < beforeSeq) return;
        if (event.type === 'assistant/message') {
          const info = assistantMessageInfo(event.data?.message);
          emit({
            type: 'assistant-message',
            text: info.text,
            hasToolCalls: info.hasToolCalls,
            turn: event.data?.turn,
            step: event.data?.step,
          });
        } else if (event.type === 'tool/call') {
          emit({
            type: 'tool-call',
            callId: String(event.data?.callId ?? ''),
            name: String(event.data?.name ?? ''),
            arguments: typeof event.data?.arguments === 'string' ? event.data.arguments : '',
          });
        } else if (event.type === 'tool/result') {
          const message = event.data?.message;
          emit({
            type: 'tool-result',
            callId: String(message?.toolCallId ?? message?.source?.callId ?? ''),
            isError: message?.isError === true || Boolean(event.data?.error),
          });
        } else if (event.type === 'turn/end') {
          emit({ type: 'turn-end', reason: event.data?.reason?.kind ?? 'unknown' });
        }
      });
      bind('agent/paused', (payload) => {
        if (payload?.agent && payload.agent.id !== agent.id) return;
        emit({ type: 'paused', id: String(payload?.id ?? '') });
      });
      bind('agent/resumed', (payload) => {
        if (payload?.agent && payload.agent.id !== agent.id) return;
        emit({ type: 'resumed', id: String(payload?.id ?? ''), cancelled: payload?.cancelled === true });
      });
    }
    try {
      beforeSeq = agent.session.seq;
      agent.followup({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      });
      await agent.whenIdle();
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (approvalContext && this.#runContexts.get(agent.id) === approvalContext) {
        this.#runContexts.delete(agent.id);
      }
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // 句柄释放时监听器也会随作用域清理。
        }
      }
    }
    if (cancelled || signal?.aborted) throw abortError();

    const events = await agent.session.readEvents(beforeSeq);
    const turnEnd = [...events].reverse().find((event) => event.type === 'turn/end');
    const failure = turnFailure(turnEnd?.data?.reason);
    if (failure) throw failure;
    const assistantEvents = events.filter((event) => (
      event.type === 'assistant/message' && event.data?.message?.role === 'assistant'
    ));
    const last = assistantEvents.at(-1);
    const text = extractAssistantText(last?.data?.message);
    if (text === '') throw new Error('Agent 没有返回文字内容');
    return { text, sessionId: agent.id };
  }

  async dispose() {
    const entries = [...this.#handles.values()];
    this.#handles.clear();
    await Promise.allSettled(entries.map(async (entry) => {
      try {
        await entry.handle.dispose();
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 释放群会话失败（${entry.key}）：${safeMessage(error)}`);
      }
    }));
  }

  async releaseColleague(colleagueId) {
    const prefix = `${colleagueId}:`;
    const entries = [...this.#handles.entries()].filter(([key]) => key.startsWith(prefix));
    for (const [key] of entries) this.#handles.delete(key);
    await Promise.allSettled(entries.map(async ([key, entry]) => {
      try {
        await entry.handle.dispose();
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 释放群会话失败（${key}）：${safeMessage(error)}`);
      }
    }));
  }
}
