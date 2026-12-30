import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DshAgentRuntime } from '../src/host/agent-runtime.js';
import { ProgressState } from '../src/host/cards.js';
import { WorkspaceResolver } from '../src/host/workspace-resolver.js';

const quietLogger = { info() {}, warn() {}, error() {} };

async function createHarness(t, { colleague, others = [], behavior, resumeSessions = {}, unrestrictedAccess }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'colleague-workspace-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeDir = async (...parts) => {
    const target = path.join(root, ...parts);
    await mkdir(target, { recursive: true });
    return realpath(target);
  };
  const ssDir = await makeDir('SS');
  const ssSubdir = await makeDir('SS', 'Projects', 'main');
  const otherDir = await makeDir('Other');
  const otherSubdir = await makeDir('Other', 'sub');
  const onlyOtherDir = await makeDir('OnlyOther');
  const legacyDir = await makeDir('Legacy');

  const workspaces = new Map();
  const environments = new Map();
  const addWorkspace = (id, title, resources) => {
    const entity = {
      id,
      title,
      defaultEnvironmentId: `env-${id}`,
      sessionIds: [],
      async attachSession(sessionId) {
        for (const workspace of workspaces.values()) {
          if (workspace.id !== id && workspace.sessionIds.includes(sessionId)) throw new Error('session already owned');
        }
        if (!entity.sessionIds.includes(sessionId)) entity.sessionIds.push(sessionId);
      },
      async detachSession(sessionId) {
        entity.sessionIds = entity.sessionIds.filter((value) => value !== sessionId);
      },
    };
    workspaces.set(id, entity);
    environments.set(entity.defaultEnvironmentId, { resources: resources.map((resourcePath) => ({ kind: 'dir', path: resourcePath })) });
  };
  addWorkspace('ws-ss', 'SS', [ssDir]);
  addWorkspace('ws-other', 'Other', [otherDir]);
  addWorkspace('ws-only-other', 'Only Other', [onlyOtherDir]);
  const registry = {
    list: () => [...workspaces.values()],
    get: (id) => workspaces.get(id),
    environments: {
      require: (id) => environments.get(id),
      mainDirectory: (id) => environments.get(id)?.resources?.[0]?.path,
    },
  };
  const dirs = { ssDir, ssSubdir, otherDir, otherSubdir, onlyOtherDir, legacyDir };
  const resumeSeeds = typeof resumeSessions === 'function' ? resumeSessions({ dirs }) : resumeSessions;

  const cwdByAgent = new Map();
  const workingDirectory = {
    setCalls: [],
    async ensure(agent) {
      const cwd = cwdByAgent.get(agent.id);
      if (!cwd) throw new Error(`missing cwd for ${agent.id}`);
      return cwd;
    },
    async set(agent, target, signal) {
      assert.equal(signal?.aborted === true, false);
      workingDirectory.setCalls.push({ agentId: agent.id, target });
      cwdByAgent.set(agent.id, target);
      return target;
    },
  };

  const store = {
    sessions: new Map(),
    chatWorkspaces: new Map(),
    getAgentSession(key) { return store.sessions.get(key) ?? null; },
    setAgentSession(key, sessionId) { store.sessions.set(key, sessionId); },
    deleteAgentSession(key) { return store.sessions.delete(key); },
    hasAgentSessionForConversation(colleagueId, chatId, threadKey = '') {
      const base = `${colleagueId}:${chatId}`;
      const keys = [...store.sessions.keys()].filter((key) => key === base || key.startsWith(`${base}:`));
      if (threadKey) {
        const suffix = `:thread:${threadKey}`;
        return keys.some((key) => key === `${base}${suffix}` || key.endsWith(suffix));
      }
      return keys.some((key) => key === base || !key.includes(':thread:'));
    },
    getChatWorkspace(key) { return store.chatWorkspaces.get(key) ?? null; },
    setChatWorkspace(key, workspaceId, configBinding) {
      store.chatWorkspaces.set(key, { workspaceId, configBinding });
    },
    deleteChatWorkspace(key) { return store.chatWorkspaces.delete(key); },
  };

  const handles = [];
  const creates = [];
  const resumes = [];
  let sessionChanges = 0;
  const sections = new Map();
  const setupCtx = {
    systemPrompt: {
      getSectionOrder: () => 0,
      section(section) {
        sections.set(section.name, section);
        return () => sections.delete(section.name);
      },
    },
    tools: { restrict: () => () => {} },
  };

  function makeHandle(id, initialCwd) {
    const events = [];
    let seq = 0;
    const listeners = new Map();
    const tools = new Map();
    const cancelled = [];
    let followupTask = null;
    cwdByAgent.set(id, initialCwd);
    const agent = {
      id,
      injects: [],
      session: {
        id,
        get seq() { return seq; },
        async readEvents(fromSeq = 0) { return events.filter((event) => event.seq >= fromSeq); },
      },
      ctx: {
        on(name, handler) {
          let set = listeners.get(name);
          if (!set) {
            set = new Set();
            listeners.set(name, set);
          }
          set.add(handler);
          return () => set.delete(handler);
        },
        tools: {
          register(tool) {
            tools.set(tool.name, tool);
            return () => tools.delete(tool.name);
          },
        },
      },
      append(type, data) {
        const event = { seq: seq++, type, data };
        events.push(event);
        return event;
      },
      async invoke(name, ...args) {
        const set = listeners.get(name);
        assert.ok(set && set.size > 0, `缺少 ${name} 监听`);
        return await [...set][0](...args);
      },
      inject(input) {
        agent.injects.push(input);
      },
      followup(input) {
        followupTask = Promise.resolve(behavior({ agent, input, tools, cancelled }));
        return followupTask;
      },
      async whenIdle() {
        if (followupTask) await followupTask;
      },
      cancel(cause) {
        cancelled.push(cause);
      },
    };
    const handle = { agent, disposed: 0, async dispose() { handle.disposed += 1; } };
    handles.push(handle);
    return handle;
  }

  const agents = {
    async create(request) {
      creates.push(request);
      const handle = makeHandle(`session-${handles.length + 1}`, request.meta.cwd);
      await request.setup(setupCtx);
      return handle;
    },
    async resume(request) {
      resumes.push(request);
      const seed = resumeSeeds[request.resumeSessionId];
      if (!seed) throw new Error('session missing');
      const handle = makeHandle(request.resumeSessionId, seed.cwd);
      const workspace = workspaces.get(seed.workspaceId);
      if (workspace && !workspace.sessionIds.includes(request.resumeSessionId)) {
        workspace.sessionIds.push(request.resumeSessionId);
      }
      await request.setup(setupCtx);
      return handle;
    },
  };

  const titles = new Map();
  const runtime = new DshAgentRuntime({
    agents,
    defaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    approval: { setPolicy() {} },
    agentPresets: { async mount() { return { id: 'standard' }; } },
    workspaceResolver: new WorkspaceResolver({ registry, logger: quietLogger }),
    workingDirectory,
    sessionTitle: {
      get: (session) => (titles.has(session.id) ? { title: titles.get(session.id) } : undefined),
    },
    getColleagues: () => [colleague, ...others],
    onSessionChange: () => { sessionChanges += 1; },
    ...(unrestrictedAccess === undefined ? {} : { unrestrictedAccess }),
    logger: quietLogger,
  });
  t.after(() => runtime.dispose());
  return {
    runtime,
    store,
    handles,
    creates,
    resumes,
    sessionChanges: () => sessionChanges,
    workspaces,
    workingDirectory,
    dirs,
    titles,
    sections,
  };
}

function finish(agent, text) {
  agent.append('turn/start', { turn: 1 });
  agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
}

const baseColleague = {
  id: 'colleague-1',
  label: '小同',
  workspace: 'C:/legacy',
  workspaceId: 'ws-ss',
  switchableWorkspaceIds: ['ws-other'],
  groups: { allow: ['oc_g1', 'oc_g2'], workspaceOverrides: {} },
};

test('DSH workspace binding sets cwd, attaches sessions and lists allowed workspaces in the prompt', async (t) => {
  const colleague = { ...baseColleague, groups: { allow: ['oc_g1', 'oc_g2'], workspaceOverrides: { oc_g2: 'ws-other' } } };
  const other = { id: 'colleague-2', workspace: 'C:/legacy-2', workspaceId: 'ws-only-other', groups: { allow: [], workspaceOverrides: {} } };
  let capturedPrompt = '';
  let capturedContext = [];
  let capturedWorkspace = '';
  let policyDenyOther = null;
  let policyAllowOwn = null;
  const harness = await createHarness(t, {
    colleague,
    others: [other],
    unrestrictedAccess: false,
    behavior: async ({ agent, input }) => {
      capturedPrompt = input.content[0].text;
      capturedContext = agent.injects.map((item) => item.content[0].text);
      capturedWorkspace = harness.sections.get('colleague:workspace')?.text() ?? '';
      policyDenyOther = await agent.invoke('tools/pre-execute', {
        name: 'read',
        arguments: { file_path: path.join(harness.dirs.onlyOtherDir, 'secret.txt') },
      }, async () => ({ kind: 'allow' }));
      policyAllowOwn = await agent.invoke('tools/pre-execute', {
        name: 'read',
        arguments: { file_path: path.join(harness.dirs.ssDir, 'notes.txt') },
      }, async () => ({ kind: 'allow' }));
      finish(agent, `完成-${agent.id}`);
    },
  });
  const group1 = await harness.runtime.runAction({ colleague, chatId: 'oc_g1', store: harness.store, prompt: '默认群请求' });
  assert.deepEqual(group1, {
    text: '完成-session-1',
    sessionId: 'session-1',
    workspaceId: 'ws-ss',
    workspaceTitle: 'SS',
    cwd: harness.dirs.ssDir,
  });
  assert.equal(harness.creates[0].meta.cwd, harness.dirs.ssDir);
  assert.deepEqual(harness.workspaces.get('ws-ss').sessionIds, ['session-1']);
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-ss'), 'session-1');
  assert.deepEqual(harness.store.chatWorkspaces.get('colleague-1:oc_g1'), { workspaceId: 'ws-ss', configBinding: 'ws-ss' });
  assert.equal(capturedPrompt, '默认群请求');
  const workspaceContext = capturedWorkspace;
  assert.match(workspaceContext, /当前工作区：「SS」（id: ws-ss）/);
  assert.match(workspaceContext, /允许的工作区：/);
  assert.match(workspaceContext, /「Other」id: ws-other/);
  assert.match(workspaceContext, /colleague_switch_workspace/);
  assert.equal(capturedContext.some((text) => text.includes('当前工作区')), false);

  assert.equal(policyDenyOther.kind, 'deny');
  assert.equal(policyAllowOwn.kind, 'allow');
  await harness.runtime.dispose();

  // 群覆盖：oc_g2 默认使用 ws-other
  const second = await createHarness(t, {
    colleague,
    behavior: ({ agent }) => finish(agent, '覆盖完成'),
  });
  const group2 = await second.runtime.runAction({ colleague, chatId: 'oc_g2', store: second.store, prompt: '覆盖群请求' });
  assert.equal(group2.workspaceId, 'ws-other');
  assert.equal(group2.cwd, second.dirs.otherDir);
  assert.equal(second.creates[0].meta.cwd, second.dirs.otherDir);
  assert.deepEqual(second.workspaces.get('ws-other').sessionIds, ['session-1']);
  assert.deepEqual(second.store.chatWorkspaces.get('colleague-1:oc_g2'), { workspaceId: 'ws-other', configBinding: 'ws-other' });
  await second.runtime.dispose();
});

test('colleague_switch_workspace changes cwd inside the same workspace immediately and policy follows the new cwd', async (t) => {
  let toolResult = null;
  let policyAfterSwitch = null;
  let agentRef = null;
  const harness = await createHarness(t, {
    colleague: baseColleague,
    unrestrictedAccess: false,
    behavior: async ({ agent, tools }) => {
      agentRef = agent;
      agent.append('turn/start', { turn: 1 });
      const tool = tools.get('colleague_switch_workspace');
      assert.ok(tool, '应注册 colleague_switch_workspace 工具');
      toolResult = await tool.execute({ subdir: 'Projects/main', reason: '进入子项目' }, { signal: undefined });
      policyAfterSwitch = await agent.invoke('tools/pre-execute', {
        name: 'read',
        arguments: { file_path: 'notes.txt' },
      }, async () => ({ kind: 'allow' }));
      finish(agent, '已进入子项目');
    },
  });
  const result = await harness.runtime.runAction({
    colleague: baseColleague,
    chatId: 'oc_g1',
    store: harness.store,
    prompt: '看子项目',
  });
  assert.equal(result.workspaceId, 'ws-ss');
  assert.equal(result.cwd, harness.dirs.ssSubdir);
  assert.equal(harness.creates.length, 1);
  assert.deepEqual(toolResult, {
    switched: true,
    workspaceId: 'ws-ss',
    title: 'SS',
    cwd: harness.dirs.ssSubdir,
    message: `已切换到当前工作区的目录：${harness.dirs.ssSubdir}`,
  });
  assert.deepEqual(policyAfterSwitch, { kind: 'allow' });
  assert.deepEqual(harness.workingDirectory.setCalls, [{ agentId: 'session-1', target: harness.dirs.ssSubdir }]);
  assert.ok(agentRef);
  await harness.runtime.dispose();
});

test('colleague_switch_workspace to another allowed workspace starts a new attached session and reruns the request', async (t) => {
  const progress = [];
  const prompts = [];
  const workspaceBySession = new Map();
  const harness = await createHarness(t, {
    colleague: baseColleague,
    behavior: async ({ agent, input, tools, cancelled }) => {
      prompts.push(input.content[0].text);
      workspaceBySession.set(agent.id, harness.sections.get('colleague:workspace')?.text() ?? '');
      if (agent.id === 'session-1') {
        agent.append('turn/start', { turn: 1 });
        const tool = tools.get('colleague_switch_workspace');
        await tool.execute({ workspace: 'Other', subdir: 'sub', reason: '用户问的是另一个项目' }, { signal: undefined });
        assert.equal(cancelled.length, 1);
        agent.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
        return;
      }
      finish(agent, '已在 Other 完成');
    },
  });
  harness.titles.set('session-1', '旧任务标题');
  harness.titles.set('session-2', '新任务标题');
  const titleState = new ProgressState({ label: '小同' });
  const result = await harness.runtime.runAction({
    colleague: baseColleague,
    chatId: 'oc_g1',
    store: harness.store,
    prompt: '请处理另一个项目',
    onProgress: (event) => {
      progress.push(event);
      titleState.apply(event);
    },
  });
  assert.deepEqual(result, {
    text: '已在 Other 完成',
    sessionId: 'session-2',
    workspaceId: 'ws-other',
    workspaceTitle: 'Other',
    cwd: harness.dirs.otherSubdir,
  });
  assert.equal(harness.creates.length, 2);
  assert.equal(harness.creates[0].meta.cwd, harness.dirs.ssDir);
  assert.equal(harness.creates[1].meta.cwd, harness.dirs.otherDir);
  assert.deepEqual(harness.workspaces.get('ws-ss').sessionIds, ['session-1']);
  assert.deepEqual(harness.workspaces.get('ws-other').sessionIds, ['session-2']);
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-ss'), 'session-1');
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-other'), 'session-2');
  assert.deepEqual(harness.store.chatWorkspaces.get('colleague-1:oc_g1'), { workspaceId: 'ws-other', configBinding: 'ws-ss' });
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts, ['请处理另一个项目', '请处理另一个项目']);
  const rerunContext = workspaceBySession.get('session-2') ?? '';
  assert.match(rerunContext, /已根据你的判断切换到工作区「Other」/);
  assert.match(rerunContext, new RegExp(harness.dirs.otherSubdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const switchEvent = progress.find((event) => event.type === 'workspace-switch');
  assert.deepEqual(switchEvent, {
    type: 'workspace-switch',
    workspaceId: 'ws-other',
    title: 'Other',
    cwd: harness.dirs.otherSubdir,
    reason: '用户问的是另一个项目',
  });
  assert.deepEqual(
    progress.filter((event) => event.type === 'session-title').map((event) => [event.sessionId, event.title]),
    [['session-1', '旧任务标题'], ['session-2', '新任务标题']],
  );
  assert.equal(titleState.sessionTitle, '新任务标题');
  assert.deepEqual(harness.workingDirectory.setCalls, [{ agentId: 'session-2', target: harness.dirs.otherSubdir }]);
  await harness.runtime.dispose();
});

test('colleague_switch_workspace rejects targets outside the allowlist and subdirectories outside the workspace', async (t) => {
  const errors = [];
  const other = { id: 'colleague-2', workspaceId: 'ws-only-other', groups: { allow: [], workspaceOverrides: {} } };
  const harness = await createHarness(t, {
    colleague: baseColleague,
    others: [other],
    behavior: async ({ agent, tools }) => {
      agent.append('turn/start', { turn: 1 });
      const tool = tools.get('colleague_switch_workspace');
      const attempt = async (args) => {
        try {
          await tool.execute(args, { signal: undefined });
          errors.push(null);
        } catch (error) {
          errors.push(error.message);
        }
      };
      await attempt({ workspace: 'Only Other' });
      await attempt({ subdir: '../Other' });
      await attempt({ subdir: 'missing' });
      await attempt({});
      finish(agent, '参数校验完成');
    },
  });
  const result = await harness.runtime.runAction({ colleague: baseColleague, chatId: 'oc_g1', store: harness.store, prompt: '测试非法切换' });
  assert.equal(result.text, '参数校验完成');
  assert.equal(errors.length, 4);
  assert.match(errors[0], /不在允许列表中/);
  assert.match(errors[1], /不在工作区内/);
  assert.match(errors[2], /不存在/);
  assert.match(errors[3], /需要提供/);
  assert.equal(harness.creates.length, 1);
  await harness.runtime.dispose();
});

test('plugin default workspace switches a chat to a DSH workspace and back', async (t) => {
  let phase = 1;
  const workspaceBySession = new Map();
  const legacyColleague = {
    id: 'colleague-1',
    label: '小同',
    workspace: 'C:/legacy-placeholder',
    workspaceId: '',
    switchableWorkspaceIds: [],
    groups: { allow: ['oc_g1'], workspaceOverrides: {} },
  };
  const other = { id: 'colleague-2', workspaceId: 'ws-only-other', groups: { allow: [], workspaceOverrides: {} } };
  const harness = await createHarness(t, {
    colleague: legacyColleague,
    others: [other],
    behavior: async ({ agent, tools }) => {
      workspaceBySession.set(`${phase}:${agent.id}`, harness.sections.get('colleague:workspace')?.text() ?? '');
      if (phase === 1) {
        if (agent.id === 'session-1') {
          agent.append('turn/start', { turn: 1 });
          const tool = tools.get('colleague_switch_workspace');
          assert.ok(tool, '应注册 colleague_switch_workspace 工具');
          await tool.execute({ workspace: 'Other', reason: '用户要在 Other 讨论' }, { signal: undefined });
          agent.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
          return;
        }
        finish(agent, '已在 Other 完成');
        return;
      }
      if (agent.id === 'session-2') {
        agent.append('turn/start', { turn: 1 });
        const tool = tools.get('colleague_switch_workspace');
        await tool.execute({ workspace: '默认工作区', reason: '回到插件默认工作区' }, { signal: undefined });
        agent.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
        return;
      }
      finish(agent, '已回到默认工作区');
    },
  });
  legacyColleague.workspace = harness.dirs.legacyDir;

  const first = await harness.runtime.runAction({
    colleague: legacyColleague,
    chatId: 'oc_g1',
    store: harness.store,
    prompt: '去 Other 讨论',
  });
  assert.deepEqual(first, {
    text: '已在 Other 完成',
    sessionId: 'session-2',
    workspaceId: 'ws-other',
    workspaceTitle: 'Other',
    cwd: harness.dirs.otherDir,
  });
  assert.equal(harness.creates[0].meta.cwd, harness.dirs.legacyDir);
  assert.equal(harness.creates[1].meta.cwd, harness.dirs.otherDir);
  assert.deepEqual(harness.workspaces.get('ws-other').sessionIds, ['session-2']);
  assert.deepEqual(harness.store.chatWorkspaces.get('colleague-1:oc_g1'), { workspaceId: 'ws-other', configBinding: 'legacy' });
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1'), 'session-1');
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-other'), 'session-2');
  const legacyContext = workspaceBySession.get('1:session-1') ?? '';
  assert.match(legacyContext, /当前工作区：「默认工作区」（插件默认工作区）/);
  assert.match(legacyContext, /允许的工作区：/);
  assert.match(legacyContext, /「Other」id: ws-other/);
  assert.match(legacyContext, /colleague_switch_workspace/);
  assert.match(legacyContext, /正在讨论的内容明显属于另一个允许的工作区/);
  assert.match(legacyContext, /这是本对话的第一次有效交互/);
  assert.equal(legacyContext.includes('Only Other'), false);
  const rerunContext = workspaceBySession.get('1:session-2') ?? '';
  assert.match(rerunContext, /已根据你的判断切换到工作区「Other」/);
  assert.equal(rerunContext.includes('这是本对话的第一次有效交互'), false);

  phase = 2;
  const second = await harness.runtime.runAction({
    colleague: legacyColleague,
    chatId: 'oc_g1',
    store: harness.store,
    prompt: '回默认工作区',
  });
  assert.deepEqual(second, {
    text: '已回到默认工作区',
    sessionId: 'session-3',
  });
  assert.equal(harness.store.chatWorkspaces.has('colleague-1:oc_g1'), false);
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1'), 'session-3');
  assert.equal(harness.handles[0].disposed, 1);
  assert.deepEqual(harness.workingDirectory.setCalls, [
    { agentId: 'session-2', target: harness.dirs.otherDir },
    { agentId: 'session-3', target: harness.dirs.legacyDir },
  ]);
  await harness.runtime.dispose();
});

test('workspace switches are isolated per topic within the same group chat', async (t) => {
  const harness = await createHarness(t, {
    colleague: baseColleague,
    behavior: async ({ agent, tools }) => {
      if (agent.id === 'session-1') {
        agent.append('turn/start', { turn: 1 });
        await tools.get('colleague_switch_workspace').execute({ workspace: 'Other' }, { signal: undefined });
        agent.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
        return;
      }
      finish(agent, `完成-${agent.id}`);
    },
  });

  const topicA = await harness.runtime.runAction({
    colleague: baseColleague,
    chatId: 'oc_g1',
    threadKey: 'thread-a',
    store: harness.store,
    prompt: '话题 A 去 Other 讨论',
  });
  assert.deepEqual(topicA, {
    text: '完成-session-2',
    sessionId: 'session-2',
    workspaceId: 'ws-other',
    workspaceTitle: 'Other',
    cwd: harness.dirs.otherDir,
  });
  assert.deepEqual(harness.store.chatWorkspaces.get('colleague-1:oc_g1:thread:thread-a'), {
    workspaceId: 'ws-other',
    configBinding: 'ws-ss',
  });
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-ss:thread:thread-a'), 'session-1');
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-other:thread:thread-a'), 'session-2');

  const topicB = await harness.runtime.runAction({
    colleague: baseColleague,
    chatId: 'oc_g1',
    threadKey: 'thread-b',
    store: harness.store,
    prompt: '话题 B 留在默认工作区',
  });
  assert.deepEqual(topicB, {
    text: '完成-session-3',
    sessionId: 'session-3',
    workspaceId: 'ws-ss',
    workspaceTitle: 'SS',
    cwd: harness.dirs.ssDir,
  });
  assert.equal(harness.creates.length, 3);
  assert.equal(harness.creates[2].meta.cwd, harness.dirs.ssDir);
  assert.deepEqual(harness.store.chatWorkspaces.get('colleague-1:oc_g1:thread:thread-b'), {
    workspaceId: 'ws-ss',
    configBinding: 'ws-ss',
  });
  assert.equal(harness.store.chatWorkspaces.has('colleague-1:oc_g1'), false);
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-ss:thread:thread-b'), 'session-3');
  assert.deepEqual(harness.workspaces.get('ws-other').sessionIds, ['session-2']);
  assert.deepEqual(harness.workspaces.get('ws-ss').sessionIds, ['session-1', 'session-3']);
  await harness.runtime.dispose();
});

test('switching back to a workspace starts a fresh session instead of resuming the old one', async (t) => {
  let phase = 1;
  const harness = await createHarness(t, {
    colleague: baseColleague,
    behavior: async ({ agent, tools }) => {
      if (phase === 1 && agent.id === 'session-1') {
        agent.append('turn/start', { turn: 1 });
        await tools.get('colleague_switch_workspace').execute({ workspace: 'Other' }, { signal: undefined });
        agent.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
        return;
      }
      if (phase === 1) {
        finish(agent, `已在 Other 完成-${agent.id}`);
        return;
      }
      if (agent.id === 'session-2') {
        agent.append('turn/start', { turn: 1 });
        await tools.get('colleague_switch_workspace').execute({ workspace: 'SS' }, { signal: undefined });
        agent.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
        return;
      }
      finish(agent, `已回到 SS 新会话-${agent.id}`);
    },
  });

  const first = await harness.runtime.runAction({ colleague: baseColleague, chatId: 'oc_g1', store: harness.store, prompt: '切到 Other' });
  assert.equal(first.sessionId, 'session-2');
  assert.equal(first.workspaceId, 'ws-other');
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-ss'), 'session-1');
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-other'), 'session-2');

  phase = 2;
  const second = await harness.runtime.runAction({ colleague: baseColleague, chatId: 'oc_g1', store: harness.store, prompt: '切回 SS' });
  assert.deepEqual(second, {
    text: '已回到 SS 新会话-session-3',
    sessionId: 'session-3',
    workspaceId: 'ws-ss',
    workspaceTitle: 'SS',
    cwd: harness.dirs.ssDir,
  });
  assert.equal(harness.creates.length, 3);
  assert.equal(harness.resumes.length, 0);
  assert.deepEqual(harness.creates.map((request) => request.meta.cwd), [harness.dirs.ssDir, harness.dirs.otherDir, harness.dirs.ssDir]);
  assert.equal(harness.handles[0].disposed, 1);
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-ss'), 'session-3');
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-other'), 'session-2');
  assert.deepEqual(harness.workspaces.get('ws-ss').sessionIds, ['session-1', 'session-3']);
  assert.deepEqual(harness.workspaces.get('ws-other').sessionIds, ['session-2']);
  assert.deepEqual(harness.store.chatWorkspaces.get('colleague-1:oc_g1'), { workspaceId: 'ws-ss', configBinding: 'ws-ss' });
  await harness.runtime.dispose();
});

test('bound default workspace can switch to an available workspace not listed in switchableWorkspaceIds', async (t) => {
  let switched = null;
  const colleague = {
    id: 'colleague-1',
    label: '小同',
    workspace: 'C:/legacy-placeholder',
    workspaceId: 'ws-ss',
    switchableWorkspaceIds: [],
    groups: { allow: ['oc_g1'], workspaceOverrides: {} },
  };
  const other = { id: 'colleague-2', workspaceId: 'ws-only-other', groups: { allow: [], workspaceOverrides: {} } };
  const harness = await createHarness(t, {
    colleague,
    others: [other],
    behavior: async ({ agent, tools }) => {
      if (agent.id === 'session-1') {
        agent.append('turn/start', { turn: 1 });
        const tool = tools.get('colleague_switch_workspace');
        switched = await tool.execute({ workspace: 'Other' }, { signal: undefined });
        agent.append('turn/end', { turn: 1, reason: { kind: 'aborted' } });
        return;
      }
      finish(agent, '已切换');
    },
  });
  const result = await harness.runtime.runAction({ colleague, chatId: 'oc_g1', store: harness.store, prompt: '切到 Other' });
  assert.equal(switched.workspaceId, 'ws-other');
  assert.equal(result.workspaceId, 'ws-other');
  assert.equal(result.cwd, harness.dirs.otherDir);
  await harness.runtime.dispose();
});

test('a stored session for the same chat and workspace resumes with its persisted cwd', async (t) => {
  let resumeInput = null;
  let resumeContext = '';
  const harness = await createHarness(t, {
    colleague: baseColleague,
    resumeSessions: ({ dirs }) => ({ 'session-old': { cwd: dirs.ssSubdir, workspaceId: 'ws-ss' } }),
    behavior: ({ agent, input }) => {
      resumeInput = input;
      resumeContext = harness.sections.get('colleague:workspace')?.text() ?? '';
      finish(agent, `恢复-${agent.id}`);
    },
  });
  harness.store.sessions.set('colleague-1:oc_g1:ws-ss', 'session-old');
  const result = await harness.runtime.runAction({
    colleague: baseColleague,
    chatId: 'oc_g1',
    store: harness.store,
    prompt: '继续子项目',
  });
  assert.equal(harness.resumes.length, 1);
  assert.equal(harness.resumes[0].resumeSessionId, 'session-old');
  assert.equal(harness.creates.length, 0);
  assert.equal(result.sessionId, 'session-old');
  assert.equal(result.cwd, harness.dirs.ssSubdir);
  assert.equal(resumeInput.content[0].text, '继续子项目');
  assert.match(resumeContext, /当前工作目录：/);
  assert.match(resumeContext, new RegExp(harness.dirs.ssSubdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(harness.store.sessions.get('colleague-1:oc_g1:ws-ss'), 'session-old');
  await harness.runtime.dispose();
});

test('colleague_send_attachment queues readable files from any workspace and rejects missing paths or directories', async (t) => {
  const toolResults = [];
  const colleague = { ...baseColleague, approvals: { whitelist: ['ou_admin'] } };
  const harness = await createHarness(t, {
    colleague,
    behavior: async ({ agent, tools }) => {
      const tool = tools.get('colleague_send_attachment');
      assert.ok(tool, '应注册 colleague_send_attachment 工具');
      toolResults.push(await tool.execute({ path: 'report.html' }, {}));
      toolResults.push(await tool.execute({ path: 'photo.png' }, {}));
      toolResults.push(await tool.execute({ path: 'clip.mp4' }, {}));
      toolResults.push(await tool.execute({ path: 'report.html' }, {}));
      toolResults.push(await tool.execute({ path: path.join(harness.dirs.otherDir, 'outside.txt') }, {}));
      await assert.rejects(() => tool.execute({ path: 'missing.html' }, {}), /不存在或无法访问/);
      await assert.rejects(() => tool.execute({ path: harness.dirs.otherDir }, {}), /不是普通文件/);
      await assert.rejects(
        () => tool.execute({ path: path.join(os.homedir(), 'dsh-colleagues', 'colleague-other', 'secret.txt') }, {}),
        /属于其他同事的工作区，禁止访问/,
      );
      finish(agent, '已生成附件');
    },
  });
  await writeFile(path.join(harness.dirs.ssDir, 'report.html'), '<h1>报告</h1>');
  await writeFile(path.join(harness.dirs.ssDir, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await writeFile(path.join(harness.dirs.ssDir, 'clip.mp4'), 'fake-mp4');
  await writeFile(path.join(harness.dirs.otherDir, 'outside.txt'), 'outside');

  const result = await harness.runtime.runAction({
    colleague,
    chatId: 'oc_g1',
    store: harness.store,
    prompt: '把报告、图片和视频发给我',
    approvalContext: {
      chatId: 'oc_g1',
      replyToMessageId: 'om_1',
      requesterName: 'Admin',
      triggerers: [{ id: 'ou_admin', name: 'Admin' }],
      allTrustedHuman: true,
      hasBotInput: false,
      recheckAdminBypass: () => ({
        valid: true,
        allTrustedHuman: true,
        hasBotInput: false,
        triggerers: [{ id: 'ou_admin', name: 'Admin' }],
      }),
    },
  });
  assert.equal(result.text, '已生成附件');
  assert.deepEqual(result.attachments.map((item) => [item.name, item.kind, item.fileType]), [
    ['report.html', 'file', 'stream'],
    ['photo.png', 'image', 'image'],
    ['clip.mp4', 'video', 'mp4'],
    ['outside.txt', 'file', 'stream'],
  ]);
  assert.equal(toolResults[0].queued, true);
  assert.equal(toolResults[1].kind, 'image');
  assert.equal(toolResults[2].kind, 'video');
  assert.equal(toolResults[3].queued, false);
  assert.equal(toolResults[4].queued, true);
  assert.equal(toolResults[4].name, 'outside.txt');
  assert.match(toolResults[0].message, /将在本轮最终回复后发送/);
  await harness.runtime.dispose();
});

test('session creation and reset notify the session-change callback once per change', async (t) => {
  const colleague = { ...baseColleague };
  const harness = await createHarness(t, {
    colleague,
    behavior: async ({ agent }) => { finish(agent, `完成-${agent.id}`); },
  });
  const before = harness.sessionChanges();
  await harness.runtime.runAction({ colleague, chatId: 'oc_g1', store: harness.store, prompt: '第一次' });
  assert.equal(harness.sessionChanges(), before + 1);
  await harness.runtime.runAction({ colleague, chatId: 'oc_g1', store: harness.store, prompt: '第二次' });
  assert.equal(harness.sessionChanges(), before + 1);
  await harness.runtime.resetChatSessions(colleague.id, 'oc_g1', { store: harness.store, deferIfActive: false });
  assert.equal(harness.sessionChanges(), before + 2);
  await harness.runtime.releaseColleague(colleague.id);
  assert.equal(harness.sessionChanges(), before + 2);
});

test('resuming a stored session notifies the session-change callback', async (t) => {
  const harness = await createHarness(t, {
    colleague: baseColleague,
    resumeSessions: ({ dirs }) => ({ 'session-old': { cwd: dirs.ssSubdir, workspaceId: 'ws-ss' } }),
    behavior: async ({ agent }) => { finish(agent, `恢复-${agent.id}`); },
  });
  harness.store.sessions.set('colleague-1:oc_g1:ws-ss', 'session-old');
  const before = harness.sessionChanges();
  await harness.runtime.runAction({ colleague: baseColleague, chatId: 'oc_g1', store: harness.store, prompt: '继续' });
  assert.equal(harness.resumes.length, 1);
  assert.equal(harness.sessionChanges(), before + 1);
});

test('first interaction in a plugin default workspace asks for a concrete workspace and topics are judged separately', async (t) => {
  const legacyColleague = {
    id: 'colleague-1',
    label: '小同',
    workspace: 'C:/legacy-placeholder',
    workspaceId: '',
    switchableWorkspaceIds: [],
    groups: { allow: ['oc_g1', 'oc_g2'], workspaceOverrides: {} },
  };
  const other = { id: 'colleague-2', workspaceId: 'ws-only-other', groups: { allow: [], workspaceOverrides: {} } };
  const contexts = [];
  const harness = await createHarness(t, {
    colleague: legacyColleague,
    others: [other],
    behavior: ({ agent }) => {
      contexts.push(harness.sections.get('colleague:workspace')?.text() ?? '');
      finish(agent, `完成-${agent.id}`);
    },
  });
  legacyColleague.workspace = harness.dirs.legacyDir;

  await harness.runtime.runAction({ colleague: legacyColleague, chatId: 'oc_g1', store: harness.store, prompt: '帮我看看代码' });
  const first = contexts.at(-1);
  assert.match(first, /配置默认工作区：「默认工作区」（插件默认工作区）/);
  assert.match(first, /这是本对话的第一次有效交互/);
  assert.match(first, /先主动问用户想用哪个具体工作区/);
  assert.match(first, /用户不知道有哪些工作区、或表示不指定时，就留在当前默认工作区继续/);
  assert.match(first, /纯闲聊或不需要访问具体项目的问答不必先问/);
  assert.match(first, /其他对话的回忆只作知识参考/);
  assert.match(first, /不要主动提及其他对话的工作区、群名或原话/);
  assert.match(first, /“把默认工作区设为 X”.*意思是把当前对话切换到 X/);
  assert.match(first, /只能在 DSH 设置页由管理员修改/);
  assert.match(first, /若 X 不在可用工作区列表里/);
  assert.match(first, /用户明确说开始新对话或换个话题时/);

  await harness.runtime.runAction({ colleague: legacyColleague, chatId: 'oc_g1', store: harness.store, prompt: '继续' });
  const second = contexts.at(-1);
  assert.equal(second.includes('这是本对话的第一次有效交互'), false);
  assert.match(second, /切换规则：/);

  await harness.runtime.runAction({ colleague: legacyColleague, chatId: 'oc_g2', store: harness.store, prompt: '新群' });
  assert.match(contexts.at(-1), /这是本对话的第一次有效交互/);

  await harness.runtime.runAction({ colleague: legacyColleague, chatId: 'oc_g1', threadKey: 'thread-a', store: harness.store, prompt: '新话题' });
  assert.match(contexts.at(-1), /这是本对话的第一次有效交互/);
  await harness.runtime.runAction({ colleague: legacyColleague, chatId: 'oc_g1', threadKey: 'thread-a', store: harness.store, prompt: '同话题继续' });
  assert.equal(contexts.at(-1).includes('这是本对话的第一次有效交互'), false);
  await harness.runtime.runAction({ colleague: legacyColleague, chatId: 'oc_g1', threadKey: 'thread-b', store: harness.store, prompt: '另一个新话题' });
  assert.match(contexts.at(-1), /这是本对话的第一次有效交互/);
  await harness.runtime.dispose();
});

test('a concrete default workspace skips the first-interaction question', async (t) => {
  const colleague = { ...baseColleague, groups: { allow: ['oc_g1', 'oc_g2'], workspaceOverrides: { oc_g2: 'ws-other' } } };
  const contexts = [];
  const harness = await createHarness(t, {
    colleague,
    behavior: ({ agent }) => {
      contexts.push(harness.sections.get('colleague:workspace')?.text() ?? '');
      finish(agent, `完成-${agent.id}`);
    },
  });
  await harness.runtime.runAction({ colleague, chatId: 'oc_g1', store: harness.store, prompt: '看看 SS' });
  const bound = contexts.at(-1);
  assert.match(bound, /当前工作区：「SS」（id: ws-ss）/);
  assert.match(bound, /配置默认工作区：「SS」（id: ws-ss）/);
  assert.equal(bound.includes('这是本对话的第一次有效交互'), false);
  await harness.runtime.runAction({ colleague, chatId: 'oc_g2', store: harness.store, prompt: '看看 Other' });
  const override = contexts.at(-1);
  assert.match(override, /当前工作区：「Other」（id: ws-other）/);
  assert.match(override, /配置默认工作区：「Other」（id: ws-other）/);
  assert.equal(override.includes('这是本对话的第一次有效交互'), false);
  await harness.runtime.dispose();

  const legacyColleague = {
    id: 'colleague-3',
    label: '小蓝',
    workspace: 'C:/legacy-placeholder',
    workspaceId: '',
    switchableWorkspaceIds: [],
    groups: { allow: ['oc_g3'], workspaceOverrides: { oc_g3: 'ws-other' } },
  };
  const overrideContexts = [];
  const second = await createHarness(t, {
    colleague: legacyColleague,
    behavior: ({ agent }) => {
      overrideContexts.push(second.sections.get('colleague:workspace')?.text() ?? '');
      finish(agent, `完成-${agent.id}`);
    },
  });
  await second.runtime.runAction({ colleague: legacyColleague, chatId: 'oc_g3', store: second.store, prompt: '看看 Other' });
  assert.match(overrideContexts.at(-1), /当前工作区：「Other」（id: ws-other）/);
  assert.equal(overrideContexts.at(-1).includes('这是本对话的第一次有效交互'), false);
  await second.runtime.dispose();
});
