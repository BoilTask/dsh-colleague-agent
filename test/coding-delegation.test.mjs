import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCodingDelegationPrompt,
  CODING_CHANGES_TOOL_NAME,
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
  const interrupts = [];
  return {
    calls,
    interrupts,
    available,
    getProvider(name) { return available.has(name) ? { name } : undefined; },
    interrupt(id, authority) { interrupts.push({ id, authority }); },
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

function createWorktrees() {
  const calls = [];
  const record = {
    path: '/tmp/colleague-worktrees/wt-1',
    branch: 'colleague-wt-1',
    baseCommit: 'abc123',
    repositoryRoot: '/tmp/repo',
  };
  return {
    calls,
    record,
    async create(agent) {
      calls.push(['create', agent.id]);
      return { ...record };
    },
    async exit(agent) {
      calls.push(['exit', agent.id]);
      return { ...record };
    },
  };
}

function createFakeGit() {
  const calls = [];
  const git = async (args) => {
    calls.push(args);
    const joined = args.join(' ');
    if (joined.includes('rev-parse --show-toplevel')) return { ok: true, stdout: '/tmp/repo\n', stderr: '', error: null };
    if (joined.includes('status --porcelain=v1')) return { ok: true, stdout: '', stderr: '', error: null };
    if (joined.includes('add -N')) return { ok: true, stdout: '', stderr: '', error: null };
    if (joined.includes('status --short')) return { ok: true, stdout: ' M a.txt\n', stderr: '', error: null };
    if (joined.includes('diff HEAD --stat')) return { ok: true, stdout: ' a.txt | 2 +-\n', stderr: '', error: null };
    if (joined.includes('diff HEAD --binary')) return { ok: true, stdout: 'diff --git a/a.txt b/a.txt\n+changed\n', stderr: '', error: null };
    if (joined.includes('apply --check')) return { ok: true, stdout: '', stderr: '', error: null };
    if (joined.includes('apply --binary')) return { ok: true, stdout: '', stderr: '', error: null };
    return { ok: true, stdout: '', stderr: '', error: null };
  };
  git.calls = calls;
  return git;
}

function createMetaStore() {
  const meta = new Map();
  return {
    meta,
    getMeta(key, fallback = null) { return meta.has(key) ? meta.get(key) : fallback; },
    setMeta(key, value) { meta.set(key, value); },
  };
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
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const restored = [];
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    restoreCwd: async (_agent, cwd) => { restored.push(cwd); },
    git,
  });
  controller.sync();
  const tool = tools.tools.get(CODING_DELEGATION_TOOL_NAME);
  const signal = new AbortController().signal;
  const result = await tool.execute({ expert: 'codex', task: '检查并修复测试失败，只改必要文件。', label: '修复测试' }, { agent, signal });

  assert.deepEqual(result, {
    started: true,
    expert: 'codex',
    name: 'agent-1',
    workspace: '/tmp/colleague-worktrees/wt-1',
    branch: 'colleague-wt-1',
    message: '已启动 Codex 子任务 agent-1；隔离工作树：/tmp/colleague-worktrees/wt-1（分支 colleague-wt-1）。完成后会收到通知；超过 30 分钟会自动中断。',
  });
  assert.equal(subagents.calls.length, 1);
  assert.equal(subagents.calls[0].provider, 'codex');
  assert.equal(subagents.calls[0].label, '修复测试');
  assert.deepEqual(subagents.calls[0].prompt, [{ type: 'text', text: '检查并修复测试失败，只改必要文件。' }]);
  assert.equal(subagents.calls[0].parent, agent);
  assert.equal(subagents.calls[0].signal instanceof AbortSignal, true);
  assert.equal(subagents.calls[0].signal.aborted, false);
  assert.equal(subagents.calls[0].cwd, '/tmp/colleague-worktrees/wt-1');
  assert.equal(subagents.calls[0].delivery, 'parent');
  assert.deepEqual(worktrees.calls, [['create', 'agent-1'], ['exit', 'agent-1']]);
  assert.deepEqual(restored, ['/tmp/repo']);
  assert.equal(tools.tools.has(CODING_CHANGES_TOOL_NAME), true);
  assert.equal(controller.sync().changesReady, true);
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
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    git,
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
  assert.equal(git.calls.some((args) => args.includes('worktree') && args.includes('remove')), true);
});

test('coding delegation requires an isolated clean git worktree and does not start when it is unavailable', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  const worktrees = createWorktrees();
  const signal = new AbortController().signal;

  const noService = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getCwd: () => '/tmp/repo',
    git: createFakeGit(),
  });
  noService.sync();
  const noServiceResult = await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(noServiceResult.started, false);
  assert.match(noServiceResult.message, /未启用工作树服务/);
  assert.equal(subagents.calls.length, 0);

  const dirtyGit = async (args) => {
    if (args.join(' ').includes('rev-parse --show-toplevel')) return { ok: true, stdout: '/tmp/repo\n', stderr: '', error: null };
    if (args.join(' ').includes('status --porcelain=v1')) return { ok: true, stdout: ' M dirty.txt\n', stderr: '', error: null };
    return { ok: true, stdout: '', stderr: '', error: null };
  };
  const dirty = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    git: dirtyGit,
  });
  dirty.sync();
  const dirtyResult = await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(dirtyResult.started, false);
  assert.match(dirtyResult.message, /未提交改动/);
  assert.equal(subagents.calls.length, 0);
  assert.equal(worktrees.calls.length, 0);
});

test('coding changes tool reviews and applies changes from the latest isolated worktree', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    git,
  });
  controller.sync();
  const signal = new AbortController().signal;
  const started = await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(started.started, true);
  rootCtx.emit('subagent/end', { id: 'child-1' });

  const changesTool = tools.tools.get(CODING_CHANGES_TOOL_NAME);
  assert.ok(changesTool);
  const review = await changesTool.execute({ action: 'review' }, { agent, signal });
  assert.equal(review.ok, true);
  assert.equal(review.workspace, '/tmp/colleague-worktrees/wt-1');
  assert.equal(review.branch, 'colleague-wt-1');
  assert.deepEqual(review.changedFiles, ['M a.txt']);
  assert.match(review.diffStat, /a\.txt/);
  assert.match(review.diff, /changed/);

  const applied = await changesTool.execute({ action: 'apply', confirm: true }, { agent, signal });
  assert.equal(applied.ok, true);
  assert.match(applied.message, /尚未提交/);
  assert.deepEqual(applied.changedFiles, ['M a.txt']);

  const missing = await changesTool.execute({ action: 'review', workspace: '/tmp/not-found' }, { agent, signal });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /没有找到对应的隔离编码工作树/);
});

test('coding worktree records survive a controller restart through the colleague store', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const store = createMetaStore();
  const signal = new AbortController().signal;

  const first = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
  });
  first.sync();
  const started = await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(started.started, true);
  assert.equal(store.meta.has('coding.worktrees:agent-1'), true);
  first.dispose();
  rootCtx.emit('subagent/end', { id: 'child-1' });

  const second = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
  });
  const restored = second.sync();
  assert.equal(restored.changesReady, true);
  const changesTool = tools.tools.get(CODING_CHANGES_TOOL_NAME);
  assert.ok(changesTool);
  const review = await changesTool.execute({ action: 'review' }, { agent, signal });
  assert.equal(review.ok, true);
  assert.equal(review.workspace, '/tmp/colleague-worktrees/wt-1');
  const applied = await changesTool.execute({ action: 'apply', confirm: true }, { agent, signal });
  assert.equal(applied.ok, true);
  const stored = JSON.parse(store.meta.get('coding.worktrees:agent-1'));
  assert.equal(stored.length, 1);
  assert.equal(typeof stored[0].appliedAt, 'number');
  assert.equal(tools.tools.has(CODING_CHANGES_TOOL_NAME), true);
  const discarded = await changesTool.execute({ action: 'discard', confirm: true }, { agent, signal });
  assert.equal(discarded.ok, true);
  assert.deepEqual(JSON.parse(store.meta.get('coding.worktrees:agent-1')), []);
  assert.equal(tools.tools.has(CODING_CHANGES_TOOL_NAME), false);
});

test('coding changes tool can discard an unapplied worktree and remove its record', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const store = createMetaStore();
  const signal = new AbortController().signal;
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
  });
  controller.sync();
  await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  rootCtx.emit('subagent/end', { id: 'child-1' });
  const changesTool = tools.tools.get(CODING_CHANGES_TOOL_NAME);
  const discarded = await changesTool.execute({ action: 'discard' }, { agent, signal });
  assert.equal(discarded.ok, true);
  assert.match(discarded.message, /已移除隔离工作树/);
  assert.equal(git.calls.some((args) => args.includes('remove') && args.includes('--force')), true);
  assert.equal(git.calls.some((args) => args.includes('branch') && args.includes('-D')), true);
  assert.equal(tools.tools.has(CODING_CHANGES_TOOL_NAME), false);
  assert.deepEqual(JSON.parse(store.meta.get('coding.worktrees:agent-1')), []);
});

test('coding delegation timeout aborts the provider, marks timed_out and requires confirmation to apply', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const store = createMetaStore();
  const timers = new Map();
  let timerId = 0;
  const controller = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
    getTimeoutMs: () => 1000,
    setTimer: (fn, delay) => {
      timerId += 1;
      timers.set(timerId, { fn, delay });
      return timerId;
    },
    clearTimer: (id) => { timers.delete(id); },
  });
  controller.sync();
  const signal = new AbortController().signal;
  const started = await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  assert.equal(started.started, true);
  assert.equal(subagents.calls[0].signal.aborted, false);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 1000);

  [...timers.values()][0].fn();
  assert.equal(subagents.calls[0].signal.aborted, true);
  assert.deepEqual(subagents.interrupts.map((item) => item.id), ['child-1']);
  const stored = JSON.parse(store.meta.get('coding.worktrees:agent-1'))[0];
  assert.equal(stored.status, 'timed_out');
  assert.equal(stored.stopReason, 'timeout');
  assert.equal(typeof stored.finishedAt, 'number');

  const changesTool = tools.tools.get(CODING_CHANGES_TOOL_NAME);
  const refused = await changesTool.execute({ action: 'apply' }, { agent, signal });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /已超时中断/);
  assert.match(refused.message, /confirm: true/);
  const applied = await changesTool.execute({ action: 'apply', confirm: true }, { agent, signal });
  assert.equal(applied.ok, true);
  controller.dispose();
});

test('coding delegation reconciles a running task after reload and blocks concurrent delegation', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  subagents.listDescendants = async () => [{ id: 'child-1', kind: 'child', activity: 'running', mode: 'external' }];
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const store = createMetaStore();
  const signal = new AbortController().signal;

  const first = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
  });
  first.sync();
  await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  first.dispose();

  const second = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
  });
  second.sync();
  await new Promise((resolve) => setImmediate(resolve));
  const stored = JSON.parse(store.meta.get('coding.worktrees:agent-1'))[0];
  assert.equal(stored.status, 'running');
  const busy = await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '另一个任务' }, { agent, signal });
  assert.equal(busy.started, false);
  assert.match(busy.message, /已有外部编码专家任务在运行/);

  rootCtx.emit('subagent/end', { id: 'child-1', stopReason: 'completed' });
  assert.equal(JSON.parse(store.meta.get('coding.worktrees:agent-1'))[0].status, 'completed');
  second.dispose();
});

test('coding delegation marks an unreconciled task unknown after reload', async () => {
  const { agent, tools } = createAgent();
  const rootCtx = createRoot();
  const subagents = createSubagents(['codex']);
  subagents.listDescendants = async () => [];
  const worktrees = createWorktrees();
  const git = createFakeGit();
  const store = createMetaStore();
  const signal = new AbortController().signal;
  const first = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
  });
  first.sync();
  await tools.tools.get(CODING_DELEGATION_TOOL_NAME).execute({ expert: 'codex', task: '修复测试' }, { agent, signal });
  first.dispose();

  const second = createCodingDelegationController({
    agent,
    rootCtx,
    logger: createLogger(),
    getSubagents: () => subagents,
    getWorktrees: () => worktrees,
    getCwd: () => '/tmp/repo',
    getStore: () => store,
    git,
  });
  second.sync();
  await new Promise((resolve) => setImmediate(resolve));
  const stored = JSON.parse(store.meta.get('coding.worktrees:agent-1'))[0];
  assert.equal(stored.status, 'unknown');
  assert.equal(stored.stopReason, 'unreconciled');
  const changesTool = tools.tools.get(CODING_CHANGES_TOOL_NAME);
  const refused = await changesTool.execute({ action: 'discard' }, { agent, signal });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /状态未知/);
  second.dispose();
});
