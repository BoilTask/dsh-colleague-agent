import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCodingDelegationPrompt,
  CODING_DELEGATION_SECTION,
  CODING_DELEGATION_TOOL_NAME,
  createCodingDelegationController,
  detectCodingExpertMentions,
  getAvailableCodingExperts,
} from '../src/host/coding-delegation.js';

function createLogger() {
  const warnings = [];
  return { warnings, warn(text) { warnings.push(text); }, info() {} };
}

function createTools() {
  const tools = new Map();
  const disposers = [];
  return {
    tools,
    disposers,
    register(tool) {
      tools.set(tool.name, tool);
      let active = true;
      const dispose = () => {
        if (!active) return;
        active = false;
        disposers.push(tool.name);
        if (tools.get(tool.name) === tool) tools.delete(tool.name);
      };
      return dispose;
    },
  };
}

function createRoot() {
  const listeners = new Map();
  return {
    on(name, handler) {
      const list = listeners.get(name) ?? [];
      list.push(handler);
      listeners.set(name, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    emit(name, ...args) {
      for (const handler of [...(listeners.get(name) ?? [])]) handler(...args);
    },
    count(name) { return listeners.get(name)?.length ?? 0; },
  };
}

function createSubagents(providers = []) {
  const available = new Set(providers);
  const calls = [];
  return {
    calls,
    available,
    getProvider(name) { return available.has(name) ? { name } : undefined; },
    async startActivation(spec) {
      calls.push(spec);
      return { childId: 'child-1', name: 'agent-1' };
    },
  };
}

function createAgent() {
  const tools = createTools();
  const agent = { id: 'agent-1', ctx: { tools } };
  return { agent, tools };
}

test('coding expert prompt distinguishes disabled, no providers, available and unavailable mentions', () => {
  const disabled = buildCodingDelegationPrompt({ enabled: false, experts: [], toolReady: false });
  assert.match(disabled, /管理员已关闭/);
  assert.match(disabled, /不要调用/);

  const none = buildCodingDelegationPrompt({ enabled: true, experts: [], toolReady: false, userText: '用 Codex 修一下' });
  assert.match(none, /当前没有可用的外部编码专家/);
  assert.match(none, /本轮用户提到了外部编码专家/);
  assert.match(none, /不要假装自己就是该专家/);

  const codex = getAvailableCodingExperts(createSubagents(['codex']));
  assert.deepEqual(codex.map((expert) => expert.id), ['codex']);
  const available = buildCodingDelegationPrompt({ enabled: true, experts: codex, toolReady: true, userText: '用 Codex 看测试' });
  assert.match(available, /当前可用的外部编码专家：Codex/);
  assert.match(available, /本轮用户明确提到了 Codex/);

  const missing = buildCodingDelegationPrompt({ enabled: true, experts: codex, toolReady: true, userText: '让 Claude Code 来' });
  assert.match(missing, /本轮用户提到了 Claude Code，但当前不可用/);
  assert.match(missing, /不要静默替换/);

  const notReady = buildCodingDelegationPrompt({ enabled: true, experts: codex, toolReady: false });
  assert.match(notReady, /委派工具当前未能注册/);
  assert.equal(CODING_DELEGATION_SECTION, 'colleague:coding-delegation');
});

test('coding expert mention detection matches names without matching ordinary words', () => {
  assert.deepEqual(detectCodingExpertMentions('请用 Codex 修复这个 bug'), ['codex']);
  assert.deepEqual(detectCodingExpertMentions('让 claude-code 看一下'), ['claude-code']);
  assert.deepEqual(detectCodingExpertMentions('Claude Code 和 Codex 各看一遍'), ['codex', 'claude-code']);
  assert.deepEqual(detectCodingExpertMentions('不要用 codex2 或 claudex'), []);
  assert.deepEqual(detectCodingExpertMentions('普通讨论'), []);
});

test('coding expert provider lookup degrades when service or provider is missing', () => {
  assert.deepEqual(getAvailableCodingExperts(null), []);
  assert.deepEqual(getAvailableCodingExperts({}), []);
  assert.deepEqual(getAvailableCodingExperts({ getProvider() { throw new Error('boom'); } }), []);
  assert.deepEqual(getAvailableCodingExperts(createSubagents(['codex'])).map((expert) => expert.id), ['codex']);
});

test('coding delegation tool mounts, updates and unmounts with available providers and enabled state', () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const logger = createLogger();
  const subagents = createSubagents();
  let enabled = true;
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger,
    getEnabled: () => enabled,
    getSubagents: () => subagents,
  });

  assert.equal(controller.sync().toolReady, false);
  assert.equal(tools.tools.has(CODING_DELEGATION_TOOL_NAME), false);

  subagents.available.add('codex');
  const codexState = controller.sync();
  assert.equal(codexState.toolReady, true);
  assert.deepEqual(tools.tools.get(CODING_DELEGATION_TOOL_NAME).parameters.properties.expert.enum, ['codex']);

  subagents.available.add('claude-code');
  const bothState = controller.sync();
  assert.equal(bothState.toolReady, true);
  assert.deepEqual(tools.tools.get(CODING_DELEGATION_TOOL_NAME).parameters.properties.expert.enum, ['codex', 'claude-code']);

  subagents.available.delete('codex');
  controller.sync();
  assert.deepEqual(tools.tools.get(CODING_DELEGATION_TOOL_NAME).parameters.properties.expert.enum, ['claude-code']);

  enabled = false;
  const disabled = controller.sync();
  assert.equal(disabled.toolReady, false);
  assert.equal(tools.tools.has(CODING_DELEGATION_TOOL_NAME), false);

  enabled = true;
  controller.sync();
  assert.equal(tools.tools.has(CODING_DELEGATION_TOOL_NAME), true);
  controller.dispose();
  assert.equal(tools.tools.has(CODING_DELEGATION_TOOL_NAME), false);
  assert.equal(rootCtx.count('subagent/start'), 0);
  assert.equal(rootCtx.count('subagent/end'), 0);
});

test('coding delegation tool starts the selected official provider with a self-contained text task', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex', 'claude-code']);
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
  });
  controller.sync();
  const tool = tools.tools.get(CODING_DELEGATION_TOOL_NAME);
  const signal = new AbortController().signal;
  const result = await tool.execute({ expert: 'codex', task: '检查并修复测试失败，只改必要文件。', label: '修复测试' }, { agent, signal });

  assert.deepEqual(result, {
    started: true,
    expert: 'codex',
    name: 'agent-1',
    message: '已启动 Codex 子任务 agent-1；完成后会收到通知。',
  });
  assert.equal(subagents.calls.length, 1);
  assert.equal(subagents.calls[0].provider, 'codex');
  assert.equal(subagents.calls[0].label, '修复测试');
  assert.deepEqual(subagents.calls[0].prompt, [{ type: 'text', text: '检查并修复测试失败，只改必要文件。' }]);
  assert.equal(subagents.calls[0].parent, agent);
  assert.equal(subagents.calls[0].signal, signal);
  assert.equal(subagents.calls[0].delivery, 'parent');
});

test('coding delegation tool rejects unavailable experts, empty tasks, cancellation and disabled state', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  let enabled = true;
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getEnabled: () => enabled,
    getSubagents: () => subagents,
  });
  controller.sync();
  const tool = tools.tools.get(CODING_DELEGATION_TOOL_NAME);
  const signal = new AbortController().signal;

  const unavailable = await tool.execute({ expert: 'claude-code', task: '修复测试' }, { agent, signal });
  assert.equal(unavailable.started, false);
  assert.match(unavailable.message, /Claude Code当前不可用/);
  assert.match(unavailable.message, /当前可用：Codex/);
  assert.equal(subagents.calls.length, 0);

  const empty = await tool.execute({ expert: 'codex', task: '   ' }, { agent, signal });
  assert.equal(empty.started, false);
  assert.match(empty.message, /委派任务不能为空/);

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await tool.execute({ expert: 'codex', task: '修复测试' }, { agent, signal: aborted.signal });
  assert.equal(cancelled.started, false);
  assert.match(cancelled.message, /已取消/);

  enabled = false;
  const disabled = await tool.execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(disabled.started, false);
  assert.match(disabled.message, /管理员已关闭/);
});

test('coding delegation tool serializes external runs and reports provider startup failures', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
  });
  controller.sync();
  const tool = tools.tools.get(CODING_DELEGATION_TOOL_NAME);
  const signal = new AbortController().signal;

  rootCtx.emit('subagent/start', { id: 'child-1', parentSessionId: agent.id, provider: 'codex', local: false });
  const busy = await tool.execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(busy.started, false);
  assert.match(busy.message, /已有外部编码专家任务在运行/);
  rootCtx.emit('subagent/end', { id: 'child-1' });

  subagents.startActivation = async () => { throw new Error('initialize failed'); };
  const failed = await tool.execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(failed.started, false);
  assert.match(failed.message, /启动 Codex 失败：initialize failed/);
  assert.match(failed.message, /不会自动改用其他专家/);
});
