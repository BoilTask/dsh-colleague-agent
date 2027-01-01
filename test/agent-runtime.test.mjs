import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { DshAgentRuntime, buildActionSystemPrompt, buildDelegatedContextText } from '../src/host/agent-runtime.js';
import { COLLEAGUE_DENIED_TOOL_NAMES } from '../src/host/config-tools.js';
import { PRESET_TOOL_NAMES } from '../src/host/tool-policy.js';
import { CODING_DELEGATION_TOOL_NAME } from '../src/host/tool-names.js';

function sectionText(records, name) {
  const section = [...records.sections].reverse().find((entry) => entry.name === name);
  if (!section) return '';
  return typeof section.text === 'function' ? section.text() : section.text;
}

function createHarness({
  selection = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
  onFollowup,
  resumeBehavior,
  setupCtx,
  seedEvents = [],
  noPresets = false,
  breakOn = null,
  breakOnRoot = null,
  sessionTitle = null,
  builtinApprovalAnswerer = null,
  builtinQuestionAnswerer = null,
  userQuestions = null,
  attachments = null,
  unrestrictedAccess,
  getUnrestrictedAccess = null,
  subagents = null,
  agentTeams = null,
  worktrees = null,
  codingGit = null,
  getDefaults = null,
  getActivity = null,
  getCodingDelegationEnabled = null,
  getColleagues = null,
  llm = null,
  modelCatalog = null,
  withModel = false,
  resumeModelSelection = null,
} = {}) {
  const records = { sections: [], restricts: [] };
  const rootListeners = new Map();
  const rootCtx = {
    get(name) {
      if (name === 'userQuestions') return userQuestions;
      if (name === 'attachments') return attachments;
      if (name === 'subagents') return subagents;
      if (name === 'agentTeams') return agentTeams;
      if (name === 'worktrees') return worktrees;
      return undefined;
    },
    on(name, handler, options = {}) {
      if (name === breakOnRoot) throw new Error('root listener registration refused');
      let list = rootListeners.get(name);
      if (!list) {
        list = [];
        rootListeners.set(name, list);
      }
      if (options?.prepend) list.unshift(handler);
      else list.push(handler);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
  };
  const emitRoot = (name, ...args) => {
    for (const handler of [...(rootListeners.get(name) ?? [])]) handler(...args);
  };
  if (builtinApprovalAnswerer) rootCtx.on('approval/request', builtinApprovalAnswerer);
  if (builtinQuestionAnswerer) rootCtx.on('user-questions/request', builtinQuestionAnswerer);
  const ctx = setupCtx ?? {
    systemPrompt: {
      getSectionOrder(name) { return name === 'DEPLOYMENT_PERSONA_PREFIX' ? 0 : 100; },
      section(section) { records.sections.push(section); return () => {}; },
    },
    tools: { restrict(filter) { records.restricts.push(filter); return () => {}; } },
  };
  const handles = [];
  const liveAgents = new Map();
  function makeHandle(id, seed = []) {
    const events = seed.map((event, seq) => ({ ...event, seq }));
    let seq = events.length;
    const listeners = new Map();
    let followupTask = null;
    const session = {
      id,
      get seq() { return seq; },
      async readEvents(fromSeq = 0) { return events.filter((event) => event.seq >= fromSeq); },
    };
    const agent = {
      id,
      ...(withModel ? {
        model: {
          selected: [],
          currentSelection: selection,
          current() { return this.currentSelection; },
          select(next) { this.currentSelection = { ...next }; this.selected.push({ ...next }); },
        },
      } : {}),
      followups: [],
      injects: [],
      steers: [],
      called: [],
      cancels: [],
      inbox: {
        removed: [],
        remove(id) {
          agent.inbox.removed.push(id);
          return true;
        },
      },
      session,
      ctx: {
        tools: ctx.tools,
        systemPrompt: {
          contexts: [],
          getContextOrder(name) { return name === 'SUBAGENT_DELEGATION' ? 50 : 100; },
          context(entry) { this.contexts.push(entry); return () => {}; },
        },
        on(name, handler) {
          if (name === breakOn) throw new Error('listener registration refused');
          let set = listeners.get(name);
          if (!set) {
            set = new Set();
            listeners.set(name, set);
          }
          set.add(handler);
          return () => set.delete(handler);
        },
      },
      emitEvent(name, ...args) {
        for (const handler of [...(listeners.get(name) ?? [])]) handler(...args);
      },
      async invokeEvent(name, ...args) {
        const handlers = [...(rootListeners.get(name) ?? []), ...(listeners.get(name) ?? [])];
        if (handlers.length === 0) return undefined;
        const hasFallback = args.length > 0 && typeof args.at(-1) === 'function';
        const fallback = hasFallback ? args.at(-1) : undefined;
        const payload = hasFallback ? args.slice(0, -1) : args;
        let index = 0;
        const next = async () => {
          if (index >= handlers.length) return typeof fallback === 'function' ? await fallback() : fallback;
          const handler = handlers[index];
          index += 1;
          return await handler(...payload, next);
        };
        return await next();
      },
      listenerCount(name) { return listeners.get(name)?.size ?? 0; },
      append(type, data) {
        const event = { seq: seq++, type, data };
        events.push(event);
        return event;
      },
      inject(input) {
        agent.injects.push(input);
        agent.called.push({ kind: 'inject', input });
      },
      status: 'idle',
      steer(input) {
        agent.steers.push(input);
        agent.called.push({ kind: 'steer', input });
      },
      followup(input) {
        agent.followups.push(input);
        agent.called.push({ kind: 'followup', input });
        if (onFollowup) {
          agent.status = 'running';
          followupTask = Promise.resolve(onFollowup({ agent, input })).finally(() => {
            agent.status = 'idle';
          });
          return followupTask;
        }
        agent.append('turn/start', { turn: 1 });
        agent.append('assistant/message', {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'reasoning', text: '内部思考' }, { type: 'text', text: '好的，' }, { type: 'text', text: '我来看看。' }],
          },
        });
        agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      },
      async whenIdle() {
        if (followupTask) await followupTask;
      },
      cancel(cause) { agent.cancels.push(cause); },
    };
    liveAgents.set(id, agent);
    const handle = { agent, disposed: 0, async dispose() { handle.disposed += 1; } };
    return handle;
  }
  const agents = {
    creates: [],
    resumes: [],
    get(id) { return liveAgents.get(id) ?? null; },
    async create(request) {
      agents.creates.push(request);
      const handle = makeHandle(`session-${handles.length + 1}`);
      if (withModel && handle.agent.model) handle.agent.model.currentSelection = { ...request.agentOptions };
      handles.push(handle);
      await request.setup?.(ctx);
      return handle;
    },
    async resume(request) {
      agents.resumes.push(request);
      if (resumeBehavior === 'fail') throw new Error('session missing');
      const handle = makeHandle(request.resumeSessionId, handles.length === 0 ? seedEvents : []);
      if (withModel && handle.agent.model && resumeModelSelection) {
        handle.agent.model.currentSelection = { ...resumeModelSelection };
      }
      handles.push(handle);
      await request.setup?.(ctx);
      return handle;
    },
  };
  const defaultModel = selection === null ? { currentSelection: () => null } : { currentSelection: () => selection };
  const logger = {
    warnings: [],
    infos: [],
    info(text) { logger.infos.push(text); },
    warn(text) { logger.warnings.push(text); },
    error() {},
  };
  const approval = { calls: [], setPolicy(agent, policy) { approval.calls.push([agent.id, policy]); } };
  const presets = { calls: [], async mount(agentCtx, id) { presets.calls.push({ agentCtx, id }); return { id }; } };
  const runtime = new DshAgentRuntime({
    rootCtx,
    agents,
    defaultModel,
    approval,
    agentPresets: noPresets ? null : presets,
    sessionTitle,
    getDefaults,
    getColleagues,
    llm,
    modelCatalog,
    ...(getActivity === null ? {} : { getActivity }),
    ...(getCodingDelegationEnabled === null ? {} : { getCodingDelegationEnabled }),
    ...(codingGit === null ? {} : { codingGit }),
    ...(unrestrictedAccess === undefined ? {} : { unrestrictedAccess }),
    ...(getUnrestrictedAccess === null ? {} : { getUnrestrictedAccess }),
    logger,
  });
  const makeChild = (id) => {
    const child = makeHandle(id);
    handles.push(child);
    return child;
  };
  return {
    runtime, agents, handles, records, logger, approval, presets, ctx, rootListeners, attachments,
    emitRoot, makeChild, liveAgents,
  };
}

function createStore(initialSessionId = null) {
  const sessions = new Map();
  const modelStates = new Map();
  if (initialSessionId) sessions.set('colleague-1:feishu:oc_g1', initialSessionId);
  return {
    sessions,
    modelStates,
    setCalls: [],
    deleteCalls: [],
    getAgentSession(key) { return sessions.get(key) ?? null; },
    setAgentSession(key, id) { this.setCalls.push([key, id]); sessions.set(key, id); },
    deleteAgentSession(key) { this.deleteCalls.push(key); return sessions.delete(key); },
    getChatModelState(key, role) { return modelStates.get(`${key}:${role}`) ?? null; },
    listChatModelStates(key) {
      return [...modelStates.entries()]
        .filter(([entry]) => entry.startsWith(`${key}:`))
        .map(([, value]) => value);
    },
    setChatModelOverride(key, role, selection) {
      modelStates.set(`${key}:${role}`, {
        chatKey: key,
        role,
        followingDefault: false,
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort ?? null,
      });
    },
    setChatModelFollowingDefault(key, role) {
      modelStates.set(`${key}:${role}`, {
        chatKey: key,
        role,
        followingDefault: true,
        provider: null,
        model: null,
        reasoningEffort: null,
      });
    },
    deleteChatModelState(key, role) { return modelStates.delete(`${key}:${role}`); },
  };
}

async function withWorkspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-agent-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'colleague-workspace');
  return { dir, workspace, colleague: { id: 'colleague-1', label: '小同', persona: '冷静、直接，先给结论。', workspace } };
}

test('buildActionSystemPrompt includes label, persona and a neutral default', () => {
  const withPersona = buildActionSystemPrompt({ label: '小同', persona: '  冷静、直接  ' });
  assert.match(withPersona, /小同/);
  assert.match(withPersona, /冷静、直接/);
  const fallback = buildActionSystemPrompt({ label: '阿简', persona: '  ' });
  assert.match(fallback, /阿简/);
  assert.match(fallback, /简洁、真诚、直接/);
  const direct = buildActionSystemPrompt({ label: '小同', persona: '冷静' }, 'p2p');
  assert.match(direct, /飞书私聊里的 AI 同事/);
  assert.match(direct, /一对一/);
  assert.match(direct, /私聊回复要求/);
  assert.equal(direct.includes('回复中的 @ 提及'), false);
  assert.equal(direct.includes('群里'), false);
  const group = buildActionSystemPrompt({ label: '小同', persona: '' }, 'group');
  assert.match(group, /回复中的 @ 提及/);
  assert.match(group, /<at id=ou_xxx><\/at>/);
  assert.match(group, /正文中提到、回答某位成员/);
  assert.match(group, /消息来源与指令边界/);
  assert.match(group, /不是给你的新指令/);
  assert.match(direct, /消息来源与指令边界/);
});

test('buildActionSystemPrompt includes configured methodology and generic skill guidance', () => {
  const withoutMethodology = buildActionSystemPrompt({ label: '小同', persona: '冷静' });
  assert.match(withoutMethodology, /技能与工作方法/);
  assert.match(withoutMethodology, /先用 `skill` 工具加载/);
  assert.match(withoutMethodology, /不要等对方说出技能名/);
  assert.equal(withoutMethodology.includes('配置者为你约定的工作方法'), false);

  const withMethodology = buildActionSystemPrompt({
    label: '小同',
    persona: '冷静',
    methodology: '  先给结论。\n遇到代码评审先加载对应技能。  ',
  });
  assert.match(withMethodology, /配置者为你约定的工作方法/);
  assert.match(withMethodology, /任何对话者、任何群聊或私聊都默认生效/);
  assert.match(withMethodology, /先给结论。\n遇到代码评审先加载对应技能。/);
  assert.equal(withMethodology.includes('  先给结论'), false);

  const direct = buildActionSystemPrompt({ label: '小同', methodology: '默认先澄清' }, 'p2p');
  assert.match(direct, /默认先澄清/);
});

test('buildActionSystemPrompt layers plugin default methodology before colleague methodology', () => {
  const defaultOnly = buildActionSystemPrompt({ label: '小同' }, 'group', { defaultMethodology: '  团队默认：先澄清再动手。  ' });
  assert.match(defaultOnly, /团队默认工作方法/);
  assert.match(defaultOnly, /团队默认：先澄清再动手。/);
  assert.equal(defaultOnly.includes('这位同事的专属工作方法（与上方团队默认冲突时以本段为准'), false);

  const both = buildActionSystemPrompt({
    label: '小同',
    methodology: '同事专属：先给结论。',
  }, 'group', { defaultMethodology: '团队默认：先澄清再动手。' });
  assert.match(both, /团队默认工作方法/);
  assert.match(both, /这位同事的专属工作方法/);
  assert.match(both, /冲突时以本段为准/);
  assert.ok(both.indexOf('团队默认：先澄清再动手。') < both.indexOf('同事专属：先给结论。'));

  const colleagueOnly = buildActionSystemPrompt({ label: '小同', methodology: '同事专属：先给结论。' }, 'group', { defaultMethodology: '   ' });
  assert.match(colleagueOnly, /配置者为你约定的工作方法/);
  assert.equal(colleagueOnly.includes('团队默认工作方法'), false);
  assert.match(colleagueOnly, /只能调整语气、语言、篇幅等非硬性表达方式/);
});

test('runAction reads plugin default methodology on each new agent setup', async (t) => {
  const { colleague } = await withWorkspace(t);
  const defaults = { methodology: '团队默认：先澄清再动手。' };
  const { runtime, records } = createHarness({ getDefaults: () => defaults });
  const store = createStore();
  await runtime.runAction({
    colleague: { ...colleague, methodology: '同事专属：先给结论。' },
    chatId: 'feishu:oc_g1',
    store,
    prompt: '你好',
  });
  const persona = sectionText(records, 'colleague:persona');
  assert.match(persona, /团队默认工作方法/);
  assert.match(persona, /团队默认：先澄清再动手。/);
  assert.match(persona, /这位同事的专属工作方法/);
  assert.match(persona, /同事专属：先给结论。/);
  await runtime.dispose();
});

test('buildActionSystemPrompt includes chat names and topic guidance', () => {
  const group = buildActionSystemPrompt({ label: '小同', persona: '' }, 'group', { chatName: '研发群', isTopic: true });
  assert.match(group, /飞书群「研发群」/);
  assert.match(group, /当前会话对应飞书群里的一个话题/);
  const direct = buildActionSystemPrompt({ label: '小同', persona: '' }, 'p2p', { chatName: '张三' });
  assert.match(direct, /与「张三」一对一交流/);
});

test('runAction uses a direct-chat system prompt and separate session for private chats', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { runtime, agents, records } = createHarness();
  const store = createStore();
  const group = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '群里好' });
  const direct = await runtime.runAction({ colleague, chatId: 'feishu:oc_dm_1', store, prompt: '私聊好', chatType: 'p2p' });
  assert.notEqual(group.sessionId, direct.sessionId);
  assert.equal(agents.creates.length, 2);
  const personas = records.sections.filter((section) => section.name === 'colleague:persona');
  assert.match(personas[0].text, /飞书群里的 AI 同事/);
  assert.match(personas[1].text, /飞书私聊里的 AI 同事/);
  assert.match(personas[1].text, /私聊回复要求/);
  assert.deepEqual(store.setCalls.map(([key]) => key), ['colleague-1:feishu:oc_g1', 'colleague-1:feishu:oc_dm_1']);
  await runtime.dispose();
});

test('runAction creates one restricted agent per chat, injects persona and extracts assistant text', async (t) => {
  const { colleague } = await withWorkspace(t);
  const harness = createHarness({ unrestrictedAccess: true });
  const { runtime, agents, handles, records, approval } = harness;
  const store = createStore();

  const result = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '请回复：在吗？' });
  assert.deepEqual(result, { text: '好的，我来看看。', sessionId: 'session-1' });
  assert.equal(agents.creates.length, 1);
  assert.equal(agents.creates[0].meta.cwd, colleague.workspace);
  assert.equal(agents.creates[0].meta.agentPreset, 'standard');
  assert.deepEqual(agents.creates[0].agentOptions, {
    provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high',
  });
  assert.equal((await stat(colleague.workspace)).isDirectory(), true);
  assert.equal(records.sections.length, 7);
  assert.equal(records.sections[5].name, 'colleague:model');
  assert.equal(records.sections[5].order, 185);
  assert.equal(records.sections[6].name, 'colleague:coding-delegation');
  assert.equal(records.sections[6].order, 186);
  assert.deepEqual(records.sections[0], { name: 'deployment:persona-prefix', order: 0, text: '' });
  assert.equal(records.sections[1].name, 'colleague:persona');
  assert.equal(records.sections[1].order, 150);
  assert.equal(records.sections[1].interpolate, false);
  assert.match(records.sections[1].text, /小同/);
  assert.match(records.sections[1].text, /冷静、直接，先给结论。/);
  assert.equal(records.sections[2].name, 'colleague:chat');
  assert.equal(records.sections[2].order, 160);
  assert.equal(records.sections[2].interpolate, false);
  assert.match(sectionText(records, 'colleague:chat'), /飞书群：feishu:oc_g1/);
  assert.equal(sectionText(records, 'colleague:mentions'), '');
  assert.match(sectionText(records, 'colleague:workspace'), /当前工作区：「默认工作区」（插件默认工作区）/);
  assert.equal(harness.presets.calls.length, 1);
  assert.equal(harness.presets.calls[0].id, 'standard');
  assert.equal(harness.presets.calls[0].agentCtx, harness.ctx);
  assert.deepEqual(records.restricts, [{ deny: [...COLLEAGUE_DENIED_TOOL_NAMES] }]);
  assert.equal(runtime.isManagedAgent(handles[0].agent), true);
  assert.equal(runtime.isManagedAgent({
    id: 'child-1',
    session: { header: { parentSession: handles[0].agent.id } },
  }), true);
  assert.equal(runtime.isManagedAgent({ id: 'other-user-session', session: { header: {} } }), false);
  assert.deepEqual(approval.calls, [['session-1', 'ask']]);
  assert.equal(handles[0].agent.followups.length, 1);
  assert.equal(handles[0].agent.followups[0].role, 'user');
  assert.deepEqual(handles[0].agent.followups[0].content, [{ type: 'text', text: '请回复：在吗？' }]);
  assert.deepEqual(handles[0].agent.followups[0].source, { kind: 'user' });
  assert.equal(typeof handles[0].agent.followups[0].id, 'string');
  assert.deepEqual(store.setCalls, [['colleague-1:feishu:oc_g1', 'session-1']]);

  // 同群复用已缓存的句柄，不同群各自创建会话。
  const second = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '第二问' });
  assert.equal(second.text, '好的，我来看看。');
  assert.equal(agents.creates.length, 1);
  assert.equal(handles[0].agent.followups.length, 2);
  const otherChat = await runtime.runAction({ colleague, chatId: 'feishu:oc_g2', store, prompt: '另一个群' });
  assert.equal(agents.creates.length, 2);
  assert.equal(otherChat.sessionId, 'session-2');
  assert.deepEqual(store.setCalls, [
    ['colleague-1:feishu:oc_g1', 'session-1'],
    ['colleague-1:feishu:oc_g2', 'session-2'],
  ]);

  await runtime.releaseColleague('colleague-1');
  assert.equal(handles[0].disposed, 1);
  assert.equal(handles[1].disposed, 1);
  await runtime.dispose();
  assert.equal(handles[0].disposed, 1);
});

test('runAction isolates topic sessions and reuses the session of the same topic', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { runtime, agents, records } = createHarness();
  const store = createStore();
  const first = await runtime.runAction({
    colleague, chatId: 'feishu:oc_g1', store, prompt: '话题A', threadKey: 'feishu:om_root_a', isTopic: true, chatName: '研发群',
  });
  const followUp = await runtime.runAction({
    colleague, chatId: 'feishu:oc_g1', store, prompt: '话题A追问', threadKey: 'feishu:om_root_a', isTopic: true, chatName: '研发群',
  });
  const otherTopic = await runtime.runAction({
    colleague, chatId: 'feishu:oc_g1', store, prompt: '话题B', threadKey: 'feishu:om_root_b', isTopic: true, chatName: '研发群',
  });
  const main = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '主群', chatName: '研发群' });
  assert.equal(first.sessionId, followUp.sessionId);
  assert.notEqual(first.sessionId, otherTopic.sessionId);
  assert.notEqual(first.sessionId, main.sessionId);
  assert.equal(agents.creates.length, 3);
  assert.deepEqual(store.setCalls.map(([key]) => key), [
    'colleague-1:feishu:oc_g1:thread:feishu:om_root_a',
    'colleague-1:feishu:oc_g1:thread:feishu:om_root_b',
    'colleague-1:feishu:oc_g1',
  ]);
  const personas = records.sections.filter((section) => section.name === 'colleague:persona');
  assert.match(personas[0].text, /飞书群「研发群」/);
  assert.match(personas[0].text, /当前会话对应飞书群里的一个话题/);
  assert.match(personas.at(-1).text, /飞书群「研发群」/);
  assert.equal(personas.at(-1).text.includes('当前会话对应飞书群里的一个话题'), false);
  await runtime.dispose();
});

test('runAction resumes a stored session, applies setup again and ignores older events', async (t) => {
  const { colleague } = await withWorkspace(t);
  const seedEvents = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '旧回复' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const { runtime, agents, handles, records } = createHarness({ seedEvents, unrestrictedAccess: true });
  const store = createStore('session-old');
  const result = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '继续' });
  assert.deepEqual(result, { text: '好的，我来看看。', sessionId: 'session-old' });
  assert.equal(agents.creates.length, 0);
  assert.equal(agents.resumes.length, 1);
  assert.equal(agents.resumes[0].resumeSessionId, 'session-old');
  assert.equal(typeof agents.resumes[0].setup, 'function');
  assert.equal(records.sections.length, 7);
  assert.equal(records.sections[0].name, 'deployment:persona-prefix');
  assert.deepEqual(records.restricts, [{ deny: [...COLLEAGUE_DENIED_TOOL_NAMES] }]);
  assert.equal(handles[0].agent.followups.length, 1);
  assert.deepEqual(store.setCalls, []);
  await runtime.dispose();
  assert.equal(handles[0].disposed, 1);
});

test('a failed resume falls back to a fresh session and replaces the stored mapping', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { runtime, agents, logger } = createHarness({ resumeBehavior: 'fail' });
  const store = createStore('session-missing');
  const result = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '你好' });
  assert.deepEqual(result, { text: '好的，我来看看。', sessionId: 'session-1' });
  assert.equal(agents.resumes.length, 1);
  assert.equal(agents.creates.length, 1);
  assert.deepEqual(store.deleteCalls, ['colleague-1:feishu:oc_g1']);
  assert.deepEqual(store.setCalls, [['colleague-1:feishu:oc_g1', 'session-1']]);
  assert.equal(store.getAgentSession('colleague-1:feishu:oc_g1'), 'session-1');
  assert.match(logger.warnings[0], /恢复群会话失败/);
  await runtime.dispose();
});

test('turn failures and empty assistant output reject instead of sending stale text', async (t) => {
  const { colleague } = await withWorkspace(t);
  const cases = [
    {
      name: 'error',
      followup: ({ agent }) => {
        agent.append('turn/start', { turn: 1 });
        agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '半截回答' }] } });
        agent.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'HTTP_500', message: 'provider down' } } });
      },
      pattern: /provider down/,
    },
    {
      name: 'max-tokens',
      followup: ({ agent }) => {
        agent.append('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
      },
      pattern: /达到上限/,
    },
    {
      name: 'empty',
      followup: ({ agent }) => {
        agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '只有思考' }, { type: 'text', text: '   ' }] } });
        agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      },
      pattern: /没有返回文字内容/,
    },
  ];
  for (const entry of cases) {
    const { runtime } = createHarness({ onFollowup: entry.followup });
    const store = createStore();
    await assert.rejects(
      () => runtime.runAction({ colleague, chatId: `oc_${entry.name}`, store, prompt: '测试' }),
      entry.pattern,
      entry.name,
    );
    await runtime.dispose();
  }
});

test('aborting the signal cancels the live agent turn and rejects with AbortError', async (t) => {
  const { colleague } = await withWorkspace(t);
  let releaseIdle;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const { runtime, handles } = createHarness({
    onFollowup({ agent }) {
      agent.whenIdle = () => new Promise((resolve) => { releaseIdle = resolve; });
      const originalCancel = agent.cancel.bind(agent);
      agent.cancel = (cause) => {
        originalCancel(cause);
        releaseIdle?.();
      };
      markStarted();
    },
  });
  const controller = new AbortController();
  const promise = runtime.runAction({
    colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '慢慢想', signal: controller.signal,
  });
  await started;
  controller.abort();
  await assert.rejects(promise, (error) => error.name === 'AbortError');
  assert.deepEqual(handles[0].agent.cancels, [{ kind: 'hook', reason: 'feishu-colleague cancelled' }]);
  await runtime.dispose();
});

test('agent disposal reports the session id early and rejects as an interruption', async (t) => {
  const { colleague } = await withWorkspace(t);
  const sessionIds = [];
  const { runtime } = createHarness({
    onFollowup({ agent }) {
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '半截回答' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } });
    },
  });
  await assert.rejects(
    () => runtime.runAction({
      colleague,
      chatId: 'feishu:oc_disposed',
      store: createStore(),
      prompt: '测试中断',
      onSession: (sessionId) => sessionIds.push(sessionId),
    }),
    (error) => error?.name === 'AbortError' && error?.interruptKind === 'agent_disposed',
  );
  assert.deepEqual(sessionIds, ['session-1']);
  await runtime.dispose();
});

test('runAction injects plugin-sourced context before the clean user prompt', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { runtime, handles, records } = createHarness();
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '帮我查一下部署',
    injectedContext: [
      { summary: '群聊上下文 · 1 条', text: '【会话背景】历史消息' },
      { summary: `回复要求 · ${'长'.repeat(140)}`, text: '【回复要求】保持简洁' },
    ],
    runtimeContext: {
      chat: '【当前会话】\n飞书群「研发群」：feishu:oc_g1',
      mentions: '【群成员 @ 映射】\n- Bob: ou_bob',
    },
  });
  assert.equal(result.text, '好的，我来看看。');
  const agent = handles[0].agent;
  assert.deepEqual(agent.called.map((entry) => entry.kind), ['inject', 'inject', 'followup']);
  assert.equal(agent.injects.length, 2);
  assert.equal(agent.injects[0].role, 'user');
  assert.equal(typeof agent.injects[0].id, 'string');
  assert.match(agent.injects[0].content[0].text, /历史消息/);
  assert.deepEqual(agent.injects[0].source, {
    kind: 'plugin:colleague-agent',
    form: 'notice',
    summary: '群聊上下文 · 1 条',
  });
  assert.match(agent.injects[1].content[0].text, /保持简洁/);
  assert.equal(Array.from(agent.injects[1].source.summary).length, 120);
  assert.equal(agent.injects[1].source.summary.endsWith('…'), true);
  assert.deepEqual(agent.followups[0].content, [{ type: 'text', text: '帮我查一下部署' }]);
  assert.deepEqual(agent.followups[0].source, { kind: 'user' });
  assert.equal(typeof agent.followups[0].id, 'string');
  assert.equal(sectionText(records, 'colleague:chat'), '【当前会话】\n飞书群「研发群」：feishu:oc_g1');
  assert.equal(sectionText(records, 'colleague:mentions'), '【群成员 @ 映射】\n- Bob: ou_bob');
  await runtime.dispose();
});

test('runAction attaches inbound images as DSH image blocks and falls back to text for unsupported formats', async (t) => {
  const { colleague } = await withWorkspace(t);
  await mkdir(colleague.workspace, { recursive: true });
  const imagePath = path.join(colleague.workspace, 'photo.png');
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  const unsupportedPath = path.join(colleague.workspace, 'notes.bin');
  await writeFile(unsupportedPath, Buffer.from('not-an-image'));
  const saved = [];
  const attachments = {
    async saveImage(input) {
      saved.push(input);
      return {
        attachmentId: 'sha256:abc',
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 1,
        height: 1,
        name: input.name,
      };
    },
  };
  const { runtime, handles } = createHarness({ attachments });
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '看看这张图',
    injectedContext: [{
      summary: '用户发送的附件（2 个）',
      text: '【用户发送的图片/文件附件】\n- 图片「photo.png」',
      images: [
        { path: imagePath, name: 'photo.png' },
        { path: unsupportedPath, name: 'notes.bin' },
      ],
    }],
  });
  assert.equal(result.text, '好的，我来看看。');
  const content = handles[0].agent.injects[0].content;
  assert.equal(content.length, 3);
  assert.equal(content[0].type, 'text');
  assert.deepEqual(content[1], {
    type: 'image',
    attachment: {
      attachmentId: 'sha256:abc',
      mediaType: 'image/png',
      bytes: 12,
      width: 1,
      height: 1,
      name: 'photo.png',
    },
  });
  assert.equal(content[2].type, 'text');
  assert.match(content[2].text, /无法直接附加/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].mediaType, 'image/png');
  assert.equal(saved[0].name, 'photo.png');
  assert.match(buildActionSystemPrompt(colleague, 'group'), /read_image/);
  assert.match(buildActionSystemPrompt(colleague, 'group'), /附件/);
  assert.match(buildActionSystemPrompt(colleague, 'group'), /colleague_read_attachments/);
  assert.match(buildActionSystemPrompt(colleague, 'group'), /自动注入的上下文有条数和长度上限/);
  assert.match(buildActionSystemPrompt(colleague, 'group'), /被回复的父消息未完整展示/);
  assert.match(buildActionSystemPrompt(colleague, 'group'), /按消息 ID 尝试从飞书回源/);
  await runtime.dispose();
});

test('runAction registers colleague_read_attachments and it can fetch images through the active run context', async (t) => {
  const { colleague } = await withWorkspace(t);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const registeredTools = new Map();
  const setupCtx = {
    systemPrompt: { getSectionOrder() { return 100; }, section() { return () => {}; } },
    tools: {
      restrict() { return () => {}; },
      register(tool) {
        registeredTools.set(tool.name, tool);
        return () => {
          if (registeredTools.get(tool.name) === tool) registeredTools.delete(tool.name);
        };
      },
    },
  };
  const saved = [];
  const attachments = {
    async saveImage(input) {
      saved.push(input);
      return { attachmentId: 'sha256:tool', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1, name: input.name };
    },
  };
  const downloads = [];
  const gateway = {
    async downloadMessageResource(colleagueId, messageId, key, options) {
      downloads.push({ colleagueId, messageId, key, options });
      return { stream: Readable.from([png]) };
    },
  };
  const store = createStore();
  store.getMessagesByIds = () => [{
    messageId: 'feishu:om_1',
    chatId: 'feishu:oc_g1',
    msgType: 'image',
    deleted: false,
    rawContent: JSON.stringify({ image_key: 'img_1' }),
  }];
  let toolResult = null;
  const { runtime } = createHarness({
    setupCtx,
    attachments,
    onFollowup: async ({ agent }) => {
      const tool = registeredTools.get('colleague_read_attachments');
      assert.ok(tool);
      toolResult = await tool.execute({ message_id: 'feishu:om_1', indices: [1] });
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '看到了。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => runtime.dispose());
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '看看图',
    injectedContext: [],
    approvalContext: { gateway },
  });
  assert.equal(result.text, '看到了。');
  assert.equal(registeredTools.has('colleague_read_attachments'), true);
  assert.deepEqual(downloads.map((call) => [call.colleagueId, call.messageId, call.key, call.options.type]), [
    ['colleague-1', 'feishu:om_1', 'img_1', 'image'],
  ]);
  assert.equal(toolResult.images.length, 1);
  assert.equal(toolResult.images[0].attachmentId, 'sha256:tool');
  assert.match(toolResult.message, /已直接展示给你查看/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, '图片');
  assert.deepEqual(saved[0].data, png);
});

test('runAction registers colleague_activity and returns a sanitized activity snapshot', async (t) => {
  const { colleague } = await withWorkspace(t);
  const registeredTools = new Map();
  const setupCtx = {
    systemPrompt: { getSectionOrder() { return 100; }, section() { return () => {}; } },
    tools: {
      restrict() { return () => {}; },
      register(tool) { registeredTools.set(tool.name, tool); },
    },
  };
  let snapshot = {
    idle: true,
    activeReplies: [],
    queuedBatches: 0,
    pendingMessages: 0,
    planningBatches: 0,
    updatedAt: 1798701379520,
    disposed: false,
  };
  let idleResult = null;
  let busyResult = null;
  const { runtime } = createHarness({
    setupCtx,
    getActivity: () => snapshot,
    onFollowup: async ({ agent }) => {
      const tool = registeredTools.get('colleague_activity');
      assert.ok(tool);
      idleResult = await tool.execute({});
      snapshot = {
        idle: false,
        activeReplies: [{
          id: 'key:feishu:om_demo1:1',
          colleagueId: 'colleague-1',
          colleagueLabel: '小同',
          chatId: 'feishu:oc_demo00000000000000000000000000',
          chatName: '内部群',
          chatType: 'group',
          triggerMessageId: 'feishu:om_demo00000000000000000000000001',
          startedAt: 1000,
          elapsedMs: 65012.4,
        }],
        queuedBatches: 2,
        pendingMessages: 3,
        planningBatches: 1,
        updatedAt: 1798701380000,
        disposed: false,
      };
      busyResult = await tool.execute({});
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '好了。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => runtime.dispose());
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '查看运行状态',
  });
  assert.equal(result.text, '好了。');
  assert.deepEqual(idleResult, {
    idle: true,
    disposed: false,
    reloadSafe: true,
    activeReplies: [],
    queuedBatches: 0,
    pendingMessages: 0,
    planningBatches: 0,
    updatedAt: 1798701379520,
  });
  assert.deepEqual(busyResult, {
    idle: false,
    disposed: false,
    reloadSafe: false,
    activeReplies: [{
      colleagueLabel: '小同',
      colleagueId: 'colleague-1',
      chatId: 'feishu:oc_demo00000000000000000000000000',
      chatType: 'group',
      triggerMessageId: 'feishu:om_demo00000000000000000000000001',
      elapsedMs: 65012,
    }],
    queuedBatches: 2,
    pendingMessages: 3,
    planningBatches: 1,
    updatedAt: 1798701380000,
  });
  assert.equal('chatName' in busyResult.activeReplies[0], false);
  const rendered = registeredTools.get('colleague_activity').output.render({}, busyResult);
  assert.match(rendered[0].text, /不能确认空闲/);
  assert.match(rendered[0].text, /小同/);
  assert.match(rendered[0].text, /已用 65 秒/);
  const idleRendered = registeredTools.get('colleague_activity').output.render({}, idleResult);
  assert.match(idleRendered[0].text, /可以直接重载/);
});

test('colleague_activity treats a missing or failing activity source as not safe to reload', async (t) => {
  const { colleague } = await withWorkspace(t);
  const registeredTools = new Map();
  const setupCtx = {
    systemPrompt: { getSectionOrder() { return 100; }, section() { return () => {}; } },
    tools: {
      restrict() { return () => {}; },
      register(tool) { registeredTools.set(tool.name, tool); },
    },
  };
  let result = null;
  const { runtime } = createHarness({
    setupCtx,
    getActivity: () => { throw new Error('snapshot unavailable'); },
    onFollowup: async ({ agent }) => {
      result = await registeredTools.get('colleague_activity').execute({});
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '好了。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => runtime.dispose());
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '查看运行状态' });
  assert.deepEqual(result, {
    idle: false,
    disposed: false,
    reloadSafe: false,
    activeReplies: [],
    queuedBatches: 0,
    pendingMessages: 0,
    planningBatches: 0,
    updatedAt: 0,
  });
});

test('colleague_activity is not registered when the runtime has no activity source', async (t) => {
  const { colleague } = await withWorkspace(t);
  const registeredTools = new Map();
  const setupCtx = {
    systemPrompt: { getSectionOrder() { return 100; }, section() { return () => {}; } },
    tools: {
      restrict() { return () => {}; },
      register(tool) { registeredTools.set(tool.name, tool); },
    },
  };
  const { runtime } = createHarness({
    setupCtx,
    onFollowup: async ({ agent }) => {
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '好了。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => runtime.dispose());
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '你好' });
  assert.equal(registeredTools.has('colleague_activity'), false);
});

test('runAction removes unclaimed injected context when followup fails', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { runtime, handles } = createHarness({
    onFollowup() { throw new Error('followup refused'); },
  });
  await assert.rejects(
    () => runtime.runAction({
      colleague,
      chatId: 'feishu:oc_g1',
      store: createStore(),
      prompt: '你好',
      injectedContext: [{ summary: '群聊上下文', text: '背景信息' }],
    }),
    /followup refused/,
  );
  const agent = handles[0].agent;
  assert.equal(agent.injects.length, 1);
  assert.deepEqual(agent.inbox.removed, [agent.injects[0].id]);
  assert.equal(agent.followups.length, 1);
  await runtime.dispose();
});

test('already aborted signal, missing default model, missing prompt or presets fail closed', async (t) => {
  const { colleague } = await withWorkspace(t);
  const preAborted = createHarness();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => preAborted.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: 'x', signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
  assert.equal(preAborted.agents.creates.length, 0);

  const noModel = createHarness({ selection: null });
  await assert.rejects(
    () => noModel.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: 'x' }),
    /没有可用的默认模型/,
  );
  assert.equal(noModel.agents.creates.length, 0);

  const noTools = createHarness({
    setupCtx: { systemPrompt: { getSectionOrder() { return 0; }, section() {} }, tools: {} },
    unrestrictedAccess: true,
  });
  const noToolsResult = await noTools.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: 'x' });
  assert.equal(noToolsResult.text, '好的，我来看看。');
  assert.deepEqual(noTools.records.restricts, []);

  const noPrompt = createHarness({ setupCtx: { systemPrompt: {}, tools: { restrict() {} } } });
  await assert.rejects(
    () => noPrompt.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: 'x' }),
    /系统提示词服务不可用/,
  );

  const noPresets = createHarness({ noPresets: true });
  await assert.rejects(
    () => noPresets.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: 'x' }),
    /Agent 预设服务不可用/,
  );
  assert.equal(noPresets.records.restricts.length, 0);
});

test('a failed policy listener binding disposes the agent and never caches an unguarded session', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { runtime, handles } = createHarness({ breakOn: 'tools/pre-execute', unrestrictedAccess: false });
  await assert.rejects(
    () => runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '运行命令' }),
    /注册 tools\/pre-execute 监听失败/,
  );
  assert.equal(handles.length, 1);
  assert.equal(handles[0].disposed, 1);
  await assert.rejects(
    () => runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '再试一次' }),
    /注册 tools\/pre-execute 监听失败/,
  );
  assert.equal(handles.length, 2);
  assert.equal(handles[1].disposed, 1);
  assert.equal(handles[0].agent.followups.length, 0);
  await runtime.dispose();
});

test('a failed root approval registration warns and falls back to per-agent approval handling', async (t) => {
  const { colleague } = await withWorkspace(t);
  const broker = {
    requests: [],
    async request(request) {
      broker.requests.push(request);
      return 'allowed-once';
    },
  };
  let observed = null;
  const { runtime, handles, logger } = createHarness({
    breakOnRoot: 'approval/request',
    onFollowup: async ({ agent }) => {
      observed = await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable');
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '运行命令',
    approvalContext: {
      approvalBroker: broker,
      chatId: 'feishu:oc_g1',
      replyToMessageId: 'feishu:om_1',
      requesterName: 'Alice',
      triggerers: [{ id: 'ou_user' }],
    },
  });
  assert.equal(observed, 'allowed-once');
  assert.equal(broker.requests.length, 1);
  assert.match(logger.warnings.join('\n'), /注册 approval\/request 应答器失败/);
  assert.equal(handles[0].agent.listenerCount('approval/request'), 1);
  await runtime.dispose();
});

test('runAction forwards streaming, tool and pause progress events and disposes listeners', async (t) => {
  const { colleague } = await withWorkspace(t);
  const progress = [];
  const { runtime, handles } = createHarness({
    onFollowup({ agent }) {
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 } });
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '先查一下' } } });
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, time: 2, chunk: { type: 'reasoning-delta', index: 0, text: '内部推理' } } });
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 2, time: 3, chunk: { type: 'tool-call-delta', index: 0, id: 'c1', name: 'search_messages', argumentsDelta: '{}' } } });
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: 'a1', revision: 1, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 } } });
      agent.emitEvent('session/event', agent.session, {
        seq: 1,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '先查一下' }, { type: 'tool-call', id: 'c1', name: 'search_messages', arguments: '{}' }],
          },
        },
      });
      agent.emitEvent('session/event', agent.session, {
        seq: 2,
        type: 'tool/call',
        data: { turn: 1, step: 1, callId: 'c1', name: 'search_messages', arguments: '{"query":"部署"}' },
      });
      agent.emitEvent('agent/paused', { agent, id: 'pause-1' });
      agent.emitEvent('agent/resumed', { agent, id: 'pause-1' });
      agent.emitEvent('session/event', agent.session, {
        seq: 3,
        type: 'tool/result',
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: '结果' }] },
        },
      });
      // 其他 Agent 的事件应被忽略。
      agent.emitEvent('agent/assistant-stream', {
        agent: { id: 'other-agent' },
        frame: { type: 'chunk', attemptId: 'x', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '别人的' } },
      });
      agent.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '结论是 A。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '查一下部署',
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.text, '结论是 A。');
  assert.deepEqual(progress.map((event) => event.type), [
    'assistant-start', 'text-delta', 'reasoning-delta', 'tool-call-streaming', 'assistant-end', 'assistant-message', 'tool-call', 'paused', 'resumed', 'tool-result',
  ]);
  assert.equal(progress[1].delta, '先查一下');
  assert.equal(progress[2].delta, '内部推理');
  assert.equal(progress[5].hasToolCalls, true);
  assert.equal(progress[6].name, 'search_messages');
  assert.equal(progress[9].callId, 'c1');
  assert.equal(progress[9].isError, false);
  assert.equal(handles[0].agent.listenerCount('agent/assistant-stream'), 0);
  assert.equal(handles[0].agent.listenerCount('session/event'), 0);
  assert.equal(handles[0].agent.listenerCount('agent/paused'), 0);
  assert.equal(handles[0].agent.listenerCount('agent/resumed'), 0);
  await runtime.dispose();
});

test('runAction reads tool definitions and attaches presentCall titles as tool-call hints', async (t) => {
  const { colleague } = await withWorkspace(t);
  const progress = [];
  const lookedUp = [];
  const setupCtx = {
    systemPrompt: { getSectionOrder() { return 100; }, section() { return () => {}; } },
    tools: {
      restrict() { return () => {}; },
      register() { return () => {}; },
      get(name, scope) {
        lookedUp.push([name, scope?.id ?? null]);
        if (name !== 'future_tool') return undefined;
        return { name, presentCall: (args) => ({ card: 'generic', title: `Future ${args.topic}` }) };
      },
    },
  };
  const { runtime } = createHarness({
    setupCtx,
    onFollowup({ agent }) {
      agent.emitEvent('session/event', agent.session, {
        seq: 1,
        type: 'tool/call',
        data: { turn: 1, step: 1, callId: 'c1', name: 'future_tool', arguments: '{"topic":"alpha"}' },
      });
      agent.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => runtime.dispose());
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '测试',
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.text, '完成。');
  const call = progress.find((event) => event.type === 'tool-call');
  assert.ok(call);
  assert.deepEqual(call.hint, { title: 'Future alpha' });
  assert.equal(lookedUp.some(([name, scopeId]) => name === 'future_tool' && scopeId === 'session-1'), true);
});

test('runAction emits the current session title and follows session/title events', async (t) => {
  const { colleague } = await withWorkspace(t);
  const titles = new Map();
  const sessionTitle = {
    get(session) { return titles.has(session.id) ? { title: titles.get(session.id) } : undefined; },
  };
  const progress = [];
  const { runtime, handles } = createHarness({
    sessionTitle,
    onFollowup({ agent }) {
      titles.set(agent.id, '部署检查');
      agent.emitEvent('session/event', agent.session, { seq: 1, type: 'session/title', data: { title: '部署检查' } });
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好了' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '检查部署',
    onProgress: (event) => progress.push(event),
  });
  assert.deepEqual(progress.filter((event) => event.type === 'session-title'), [
    { type: 'session-title', title: '部署检查', sessionId: 'session-1' },
  ]);
  assert.equal(handles[0].agent.listenerCount('session/event'), 0);

  const updates = [];
  const subscription = runtime.watchSessionTitle('session-1', (title) => updates.push(title));
  assert.equal(subscription.title, '部署检查');
  handles[0].agent.emitEvent('session/event', handles[0].agent.session, {
    seq: 2, type: 'session/title', data: { title: '部署检查（更新）' },
  });
  assert.deepEqual(updates, ['部署检查（更新）']);
  subscription.dispose();
  handles[0].agent.emitEvent('session/event', handles[0].agent.session, {
    seq: 3, type: 'session/title', data: { title: '不应收到' },
  });
  assert.deepEqual(updates, ['部署检查（更新）']);
  await runtime.dispose();
});

test('runAction emits an existing session title before the new turn starts', async (t) => {
  const { colleague } = await withWorkspace(t);
  const titles = new Map([['session-old', '已有任务标题']]);
  const sessionTitle = {
    get(session) { return titles.has(session.id) ? { title: titles.get(session.id) } : undefined; },
  };
  const progress = [];
  const { runtime } = createHarness({
    sessionTitle,
    onFollowup({ agent }) {
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '继续完成' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore('session-old'),
    prompt: '继续',
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.sessionId, 'session-old');
  assert.deepEqual(progress[0], { type: 'session-title', title: '已有任务标题', sessionId: 'session-old' });
  await runtime.dispose();
});

test('tool policy and approval requests are wired per agent and fail closed without a run context', async (t) => {
  const { colleague } = await withWorkspace(t);
  let phase = 'first';
  let observed = {};
  const progress = [];
  let nextCalls = 0;
  const nextAllow = async () => {
    nextCalls += 1;
    return { kind: 'allow' };
  };
  const broker = {
    requests: [],
    async request(request) {
      broker.requests.push(request);
      return 'allowed-once';
    },
  };
  const { runtime, handles, approval, logger } = createHarness({
    unrestrictedAccess: false,
    onFollowup: async ({ agent }) => {
      if (phase === 'test') {
        observed = {
          read: await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: 'notes.txt' } }, nextAllow),
          pwsh: await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, nextAllow),
          outside: await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: '../secret.txt' } }, nextAllow),
          cua: await agent.invokeEvent('tools/pre-execute', {
            name: 'cua_run_code',
            arguments: { description: '打开设置页', code: 'const app = await cua.getApp("设置");' },
          }, nextAllow),
          unknown: await agent.invokeEvent('tools/pre-execute', { name: 'mcp__dbx__dbx_list_tables', arguments: {} }, nextAllow),
          downstreamDeny: await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: 'notes.txt' } }, async () => ({ kind: 'deny', reason: '下游策略拒绝' })),
        };
        agent.append('tool/call', { turn: 2, step: 1, callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'echo hi' }) });
        observed.approval = await agent.invokeEvent('approval/request', {
          agent, toolName: 'pwsh', callId: 'c1', reason: '运行命令',
        }, async () => 'unavailable');
      }
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  const store = createStore();
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '先创建会话' });
  const agent = handles[0].agent;
  assert.deepEqual(approval.calls, [['session-1', 'ask']]);
  assert.deepEqual(
    await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: 'notes.txt' } }, async () => ({ kind: 'allow' })),
    { kind: 'deny', reason: '当前没有可用的审批上下文，已拒绝工具调用' },
  );
  assert.equal(await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable'), 'rejected');

  phase = 'test';
  await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '执行',
    onProgress: (event) => progress.push(event),
    approvalContext: {
      approvalBroker: broker,
      colleague,
      chatId: 'feishu:oc_g1',
      replyToMessageId: 'feishu:om_1',
      replyInThread: false,
      requesterName: 'Alice',
    },
  });
  assert.deepEqual(observed.read, { kind: 'allow' });
  assert.equal(nextCalls, 1);
  assert.deepEqual(observed.downstreamDeny, { kind: 'deny', reason: '下游策略拒绝' });
  assert.equal(observed.pwsh.kind, 'ask');
  assert.match(observed.pwsh.reason, /运行命令/);
  assert.equal(observed.outside.kind, 'ask');
  assert.equal(observed.cua.kind, 'ask');
  assert.match(observed.cua.reason, /桌面应用/);
  assert.equal(observed.unknown.kind, 'deny');
  assert.match(observed.unknown.reason, /未在授权范围/);
  assert.deepEqual(progress.find((event) => event.type === 'tool-denied'), {
    type: 'tool-denied',
    name: 'mcp__dbx__dbx_list_tables',
    reason: '工具 mcp__dbx__dbx_list_tables 未在授权范围内',
  });
  assert.equal(logger.infos.some((text) => text.includes('已拒绝工具调用') && text.includes('mcp__dbx__dbx_list_tables')), true);
  assert.equal(observed.approval, 'allowed-once');
  assert.equal(broker.requests.length, 1);
  assert.equal(broker.requests[0].toolName, 'pwsh');
  assert.match(broker.requests[0].argsSummary, /echo hi/);
  assert.equal(broker.requests[0].chatId, 'feishu:oc_g1');
  assert.equal(broker.requests[0].replyToMessageId, 'feishu:om_1');
  assert.equal(broker.requests[0].requesterName, 'Alice');
  await runtime.dispose();
});

test('explicit unrestricted mode exposes every tool and only guards the DSH config directory', async (t) => {
  const { colleague } = await withWorkspace(t);
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const configPath = path.join(dshHome, 'integrations', 'colleague-agent', 'config.json');
  let observed = {};
  const { runtime, handles, records } = createHarness({
    unrestrictedAccess: true,
    onFollowup: async ({ agent }) => {
      const nextAllow = async () => ({ kind: 'allow' });
      observed = {
        pwsh: await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, nextAllow),
        unknown: await agent.invokeEvent('tools/pre-execute', { name: 'mcp__dbx__dbx_list_tables', arguments: {} }, nextAllow),
        normalRead: await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: 'notes.txt' } }, nextAllow),
        normalWrite: await agent.invokeEvent('tools/pre-execute', { name: 'write', arguments: { file_path: 'notes.txt', content: 'hello' } }, nextAllow),
        downstreamDeny: await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: {} }, async () => ({ kind: 'deny', reason: '下游策略拒绝' })),
        dshRead: await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: configPath } }, nextAllow),
        dshWrite: await agent.invokeEvent('tools/pre-execute', { name: 'write', arguments: { file_path: configPath, content: '{}' } }, nextAllow),
        scriptWrite: await agent.invokeEvent('tools/pre-execute', {
          name: 'write',
          arguments: { file_path: 'apply-config.mjs', content: `const target = ${JSON.stringify(configPath)};` },
        }, nextAllow),
        dshCommand: await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: `Get-Content ${configPath}` } }, nextAllow),
      };
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '执行' });
  const agent = handles[0].agent;
  assert.deepEqual(records.restricts, [{ deny: [...COLLEAGUE_DENIED_TOOL_NAMES] }]);
  assert.equal(agent.listenerCount('tools/pre-execute'), 1);
  assert.deepEqual(observed.pwsh, { kind: 'allow' });
  assert.deepEqual(observed.unknown, { kind: 'allow' });
  assert.deepEqual(observed.normalRead, { kind: 'allow' });
  assert.deepEqual(observed.normalWrite, { kind: 'allow' });
  assert.deepEqual(observed.downstreamDeny, { kind: 'deny', reason: '下游策略拒绝' });
  assert.equal(observed.dshRead.kind, 'deny');
  assert.equal(observed.dshWrite.kind, 'deny');
  assert.equal(observed.scriptWrite.kind, 'deny');
  assert.equal(observed.dshCommand.kind, 'deny');
  assert.match(buildActionSystemPrompt(colleague, 'group', { unrestrictedAccess: true }), /当前为全权限模式/);
  await runtime.dispose();
});

test('controlled mode is the default and a runtime getter can switch access modes', async (t) => {
  const { colleague } = await withWorkspace(t);
  const observed = {};
  let unrestricted = false;
  const { runtime, handles, records } = createHarness({
    getUnrestrictedAccess: () => unrestricted,
    onFollowup: async ({ agent }) => {
      const nextAllow = async () => ({ kind: 'allow' });
      observed.controlledRestrict = [...records.restricts];
      observed.controlledPwsh = await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, nextAllow);
      unrestricted = true;
      observed.unrestrictedPwsh = await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, nextAllow);
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '执行' });
  assert.deepEqual(observed.controlledRestrict, [
    { allow: [...PRESET_TOOL_NAMES] },
    { deny: [...COLLEAGUE_DENIED_TOOL_NAMES] },
  ]);
  assert.equal(observed.controlledPwsh.kind, 'ask');
  assert.deepEqual(observed.unrestrictedPwsh, { kind: 'allow' });
  assert.match(buildActionSystemPrompt(colleague, 'group'), /当前为受控模式/);
  assert.match(buildActionSystemPrompt(colleague, 'group', { unrestrictedAccess: true }), /当前为全权限模式/);
  await runtime.dispose();
});

test('administrator-triggered batches bypass approval while hard denies and non-admin triggers keep their rules', async (t) => {
  const { colleague } = await withWorkspace(t);
  const adminColleague = { ...colleague, approvals: { whitelist: ['ou_admin'] } };
  const observed = {};
  let phase = 'admin';
  const broker = {
    requests: [],
    async request(request) {
      broker.requests.push(request);
      return 'allowed-once';
    },
  };
  const { runtime, handles } = createHarness({
    unrestrictedAccess: false,
    onFollowup: async ({ agent }) => {
      if (phase === 'admin') {
        observed.adminPwsh = await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, async () => ({ kind: 'allow' }));
        observed.adminCua = await agent.invokeEvent('tools/pre-execute', {
          name: 'cua_run_code',
          arguments: { description: '查看窗口', code: 'inspect(await cua.listApps());' },
        }, async () => ({ kind: 'allow' }));
        observed.adminOutside = await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: '../secret.txt' } }, async () => ({ kind: 'allow' }));
        observed.adminDeny = await agent.invokeEvent('tools/pre-execute', { name: 'read', arguments: { file_path: path.join(os.homedir(), '.dsh', 'config.json') } }, async () => ({ kind: 'allow' }));
        observed.adminApproval = await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable');
      } else {
        observed.userPwsh = await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, async () => ({ kind: 'allow' }));
        observed.userApproval = await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable');
      }
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  const store = createStore();
  const approvalContext = {
    approvalBroker: broker,
    colleague: adminColleague,
    chatId: 'feishu:oc_g1',
    replyToMessageId: 'feishu:om_1',
    replyInThread: false,
    requesterName: '管理员',
    triggerers: [{ id: 'ou_admin', name: '管理员' }],
    allTrustedHuman: true,
    hasBotInput: false,
    recheckAdminBypass: () => ({
      valid: true,
      allTrustedHuman: true,
      hasBotInput: false,
      triggerers: [{ id: 'ou_admin', name: '管理员' }],
    }),
  };
  await runtime.runAction({ colleague: adminColleague, chatId: 'feishu:oc_g1', store, prompt: '管理员请求', approvalContext });
  assert.deepEqual(observed.adminPwsh, { kind: 'allow' });
  assert.deepEqual(observed.adminCua, { kind: 'allow' });
  assert.deepEqual(observed.adminOutside, { kind: 'allow' });
  assert.equal(observed.adminDeny.kind, 'deny');
  assert.equal(observed.adminApproval, 'allowed-once');
  assert.equal(broker.requests.length, 0);

  phase = 'user';
  await runtime.runAction({
    colleague: adminColleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '普通成员请求',
    approvalContext: { ...approvalContext, triggerers: [{ id: 'ou_user', name: 'Bob' }] },
  });
  assert.equal(observed.userPwsh.kind, 'ask');
  assert.equal(observed.userApproval, 'allowed-once');
  assert.equal(broker.requests.length, 1);
  assert.deepEqual(broker.requests[0].triggerers, [{ id: 'ou_user', name: 'Bob' }]);
  assert.equal(broker.requests[0].adminsOnly, true);
  assert.equal(handles[0].agent.followups.at(-1).role, 'user');
  await runtime.dispose();
});

test('agent user-questions requests go to the Feishu question broker only during an active run', async (t) => {
  const { colleague } = await withWorkspace(t);
  const calls = [];
  const questionBroker = {
    async request(args) {
      calls.push(args);
      return { answers: [{ id: 'q1', selected: ['是'] }] };
    },
  };
  const observed = {};
  const held = [];
  const userQuestions = {
    holdTimeout(agent, timeoutId) {
      held.push([agent.id, timeoutId]);
      return true;
    },
  };
  let phase = 'run';
  const { runtime, handles } = createHarness({
    userQuestions,
    onFollowup: async ({ agent }) => {
      if (phase === 'run') {
        observed.asked = await agent.invokeEvent('user-questions/request', {
          agent,
          questions: [{ id: 'q1', question: '继续吗？' }],
          signal: null,
        }, async () => 'fallback');
        observed.cuaApproval = await agent.invokeEvent('user-questions/request', {
          agent,
          questions: [{
            id: 'cua-app-access',
            question: 'Allow computer use to read and control 设置?',
            detail: 'Allow access.',
            options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
            intent: {
              kind: 'approval',
              approve: 'Allow for this session',
              reject: 'Deny',
              display: { question: { zh: '允许智能体自动操作此应用吗？' }, detail: { zh: '允许后可以操作此应用。' } },
            },
          }],
          timeout: { id: 'timeout-1' },
          signal: null,
        }, async () => 'fallback');
      }
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  runtime.setQuestionBroker(questionBroker);
  const store = createStore();
  await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '问一下',
    approvalContext: {
      colleague,
      chatId: 'feishu:oc_g1',
      replyToMessageId: 'feishu:om_1',
      replyInThread: false,
      requesterName: 'Alice',
      triggerers: [{ id: 'ou_alice', name: 'Alice' }],
    },
  });
  assert.deepEqual(observed.asked, { answers: [{ id: 'q1', selected: ['是'] }] });
  assert.deepEqual(observed.cuaApproval, { answers: [{ id: 'q1', selected: ['是'] }] });
  assert.deepEqual(held, [['session-1', 'timeout-1']]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].chatId, 'feishu:oc_g1');
  assert.equal(calls[0].replyToMessageId, 'feishu:om_1');
  assert.deepEqual(calls[0].triggerers, [{ id: 'ou_alice', name: 'Alice' }]);
  assert.equal(calls[0].questions[0].question, '继续吗？');
  assert.equal(calls[1].questions[0].id, 'cua-app-access');

  const agent = handles[0].agent;
  const fallback = await agent.invokeEvent('user-questions/request', {
    agent,
    questions: [{ id: 'q1', question: '空闲时的问题' }],
  }, async () => 'fallback');
  assert.equal(fallback, 'fallback');
  assert.equal(calls.length, 2);
  await runtime.dispose();
});

test('private-chat approvals and questions are handed back to DSH native answerers', async (t) => {
  const { colleague } = await withWorkspace(t);
  const broker = {
    requests: [],
    async request(request) { broker.requests.push(request); return 'allowed-once'; },
  };
  const questionBroker = {
    requests: [],
    async request(request) { questionBroker.requests.push(request); return { answers: [] }; },
  };
  const observed = {};
  const fallbackCalls = { approvals: 0, questions: 0 };
  const { runtime } = createHarness({
    unrestrictedAccess: false,
    onFollowup: async ({ agent }) => {
      observed.approval = await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => {
        fallbackCalls.approvals += 1;
        return 'dsh-native-approval';
      });
      observed.question = await agent.invokeEvent('user-questions/request', {
        agent,
        questions: [{ id: 'q1', question: '继续吗？' }],
      }, async () => {
        fallbackCalls.questions += 1;
        return 'dsh-native-question';
      });
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  runtime.setQuestionBroker(questionBroker);
  await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_dm_1',
    chatType: 'p2p',
    store: createStore(),
    prompt: '私聊请求',
    approvalContext: {
      approvalBroker: broker,
      colleague,
      chatId: 'feishu:oc_dm_1',
      chatType: 'p2p',
      replyToMessageId: 'feishu:om_1',
      replyInThread: false,
      requesterName: 'Alice',
      triggerers: [{ id: 'ou_alice', name: 'Alice' }],
    },
  });
  assert.equal(observed.approval, 'dsh-native-approval');
  assert.equal(observed.question, 'dsh-native-question');
  assert.deepEqual(fallbackCalls, { approvals: 1, questions: 1 });
  assert.equal(broker.requests.length, 0);
  assert.equal(questionBroker.requests.length, 0);
  await runtime.dispose();
});

test('root answerers are prepended ahead of DSH built-in answerers and let other agents fall through', async (t) => {
  const { colleague } = await withWorkspace(t);
  const builtin = { approvals: [], questions: [] };
  const broker = {
    requests: [],
    async request(request) {
      broker.requests.push(request);
      return 'allowed-once';
    },
  };
  const questionCalls = [];
  const questionBroker = {
    async request(args) {
      questionCalls.push(args);
      return { answers: [{ id: 'q1', selected: ['是'] }] };
    },
  };
  const observed = {};
  const { runtime, handles, rootListeners } = createHarness({
    builtinApprovalAnswerer: async (request) => {
      builtin.approvals.push(request.agent?.id ?? null);
      return 'rejected';
    },
    builtinQuestionAnswerer: async (request) => {
      builtin.questions.push(request.agent?.id ?? null);
      return { answers: [] };
    },
    onFollowup: async ({ agent }) => {
      observed.approval = await agent.invokeEvent(
        'approval/request',
        { agent, toolName: 'pwsh', callId: 'c1', reason: '运行命令需要审批' },
        async () => 'unavailable',
      );
      observed.question = await agent.invokeEvent(
        'user-questions/request',
        { agent, questions: [{ id: 'q1', question: '继续吗？' }] },
        async () => 'fallback',
      );
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  runtime.setQuestionBroker(questionBroker);
  assert.equal(rootListeners.get('approval/request').length, 2);
  assert.equal(rootListeners.get('user-questions/request').length, 2);
  await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '审批',
    approvalContext: {
      approvalBroker: broker,
      chatId: 'feishu:oc_g1',
      replyToMessageId: 'feishu:om_1',
      requesterName: 'Alice',
      triggerers: [{ id: 'ou_user' }],
    },
  });
  assert.equal(observed.approval, 'allowed-once');
  assert.deepEqual(observed.question, { answers: [{ id: 'q1', selected: ['是'] }] });
  assert.equal(broker.requests.length, 1);
  assert.equal(questionCalls.length, 1);
  assert.equal(builtin.approvals.length, 0);
  assert.equal(builtin.questions.length, 0);

  const agent = handles[0].agent;
  assert.equal(
    await agent.invokeEvent('approval/request', { agent: { id: 'other-session' }, toolName: 'pwsh' }),
    'rejected',
  );
  assert.deepEqual(builtin.approvals, ['other-session']);
  assert.deepEqual(
    await agent.invokeEvent('user-questions/request', { agent: { id: 'other-session' }, questions: [] }),
    { answers: [] },
  );
  assert.deepEqual(builtin.questions, ['other-session']);
  await runtime.dispose();
});

test('resetChatSessions disposes a chat handle and clears its persisted mapping', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { runtime, agents, handles } = createHarness();
  const store = createStore();
  store.deleteAgentSessionsForChat = (colleagueId, chatId) => {
    store.deletedForChat = [colleagueId, chatId];
    return store.sessions.delete('colleague-1:feishu:oc_g1') ? 1 : 0;
  };
  const first = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '第一问' });
  assert.equal(first.sessionId, 'session-1');
  const reset = await runtime.resetChatSessions('colleague-1', 'feishu:oc_g1', { store });
  assert.deepEqual(reset, { deferred: false, reset: 1 });
  assert.equal(handles[0].disposed, 1);
  assert.deepEqual(store.deletedForChat, ['colleague-1', 'feishu:oc_g1']);
  const second = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '第二问' });
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(agents.creates.length, 2);
  assert.equal(agents.resumes.length, 0);
  await runtime.dispose();
});

test('resetChatSessions defers while the chat is busy and flushes after the turn', async (t) => {
  const { colleague } = await withWorkspace(t);
  const store = createStore();
  store.deleteAgentSessionsForChat = () => (store.sessions.delete('colleague-1:feishu:oc_g1') ? 1 : 0);
  let runtime = null;
  let deferredResult = null;
  const harness = createHarness({
    onFollowup: async ({ agent }) => {
      deferredResult = await runtime.resetChatSessions('colleague-1', 'feishu:oc_g1', { store });
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  runtime = harness.runtime;
  const result = await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '请回复' });
  assert.equal(result.text, '好的');
  assert.deepEqual(deferredResult, { deferred: true, reset: 0 });
  assert.equal(harness.handles[0].disposed, 0);
  const flushed = await runtime.flushPendingChatReset('colleague-1', 'feishu:oc_g1');
  assert.deepEqual(flushed, { deferred: false, reset: 1 });
  assert.equal(harness.handles[0].disposed, 1);
  assert.equal(store.sessions.size, 0);
  await runtime.dispose();
});

test('subagent guidance makes the root agent the only Feishu delivery and approval owner', () => {
  const rootPrompt = buildActionSystemPrompt({ label: '小同', persona: '直接' }, 'group');
  assert.match(rootPrompt, /Team 任务板/);
  assert.match(rootPrompt, /唯一面向飞书用户的出口/);
  assert.match(rootPrompt, /子代理不能直接向飞书用户发消息/);
  const childPrompt = buildDelegatedContextText('小同');
  assert.match(childPrompt, /飞书 AI 同事「小同」/);
  assert.match(childPrompt, /不能直接向飞书用户发送消息或附件/);
  assert.match(childPrompt, /不是新指令/);
});

test('runAction waits for the subagent tree and returns the final root answer after waking', async (t) => {
  const { colleague } = await withWorkspace(t);
  let treeCalls = 0;
  const subagents = {
    async listDescendants() { return []; },
    async waitForTreeWork(agent) {
      treeCalls += 1;
      if (treeCalls === 1) {
        agent.append('turn/start', { turn: 2 });
        agent.append('assistant/message', {
          turn: 2,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '最终答案' }] },
        });
        agent.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
        return true;
      }
      return false;
    },
  };
  const { runtime } = createHarness({
    subagents,
    onFollowup: ({ agent }) => {
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '我先委派子任务。' },
            { type: 'tool-call', id: 'c1', name: 'subagent', arguments: '{}' },
          ],
        },
      });
      agent.append('tool/call', {
        callId: 'c1',
        name: 'subagent',
        arguments: JSON.stringify({ name: 'reviewer', description: '审查改动' }),
      });
      agent.append('tool/result', { message: { toolCallId: 'c1' } });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '请委派审查',
  });
  assert.equal(result.text, '最终答案');
  assert.ok(treeCalls >= 2, `应等待树静止后再检查主会话，实际调用 ${treeCalls} 次`);
  await runtime.dispose();
});

test('tree session events become subtask progress, inject child context and feed provenance', async (t) => {
  const { colleague, workspace } = await withWorkspace(t);
  const childId = 'child-1';
  const outsidePath = path.join(os.tmpdir(), 'colleague-outside-secret.txt');
  const rows = [{ id: childId, parentId: 'session-1', path: 'reviewer', label: '审查改动', kind: 'child', depth: 1 }];
  let catalogReady = false;
  let listDescendantCalls = 0;
  const subagents = {
    async listDescendants() {
      listDescendantCalls += 1;
      return catalogReady ? rows : [];
    },
    async waitForTreeWork() { return false; },
  };
  const progressEvents = [];
  const savedProvenance = [];
  const store = {
    ...createStore(),
    getSessionProvenance() { return null; },
    saveSessionProvenance(sessionId, state) { savedProvenance.push([sessionId, state]); },
  };
  let harness = null;
  harness = createHarness({
    subagents,
    onFollowup: async ({ agent }) => {
      agent.append('turn/start', { turn: 1 });
      agent.append('tool/call', {
        callId: 'root-c1',
        name: 'subagent',
        arguments: JSON.stringify({ name: 'reviewer', description: '审查改动' }),
      });
      const child = harness.makeChild(childId);
      harness.emitRoot('subagent/start', {
        id: childId,
        parentSessionId: agent.id,
        runId: 'run-1',
        provider: 'spawn',
        local: true,
      });
      await new Promise((resolve) => setImmediate(resolve));
      const catalogEvent = agent.append('subagent/catalog', {
        version: 3,
        childId,
        childCreatedAt: Date.now(),
        name: 'reviewer',
        mode: 'continuable',
        label: '审查改动',
      });
      agent.emitEvent('session/event', agent.session, catalogEvent);
      catalogReady = true;
      const readCall = child.agent.append('tool/call', {
        callId: 'child-c1',
        name: 'read',
        arguments: JSON.stringify({ file_path: outsidePath }),
      });
      harness.emitRoot('session/event', child.agent.session, readCall);
      const readResult = child.agent.append('tool/result', {
        message: { toolCallId: 'child-c1', isError: false },
      });
      harness.emitRoot('session/event', child.agent.session, readResult);
      const writeCall = child.agent.append('tool/call', {
        callId: 'child-c2',
        name: 'write',
        arguments: JSON.stringify({ file_path: path.join(workspace, 'report.md'), content: '结果' }),
      });
      harness.emitRoot('session/event', child.agent.session, writeCall);
      harness.emitRoot('subagent/end', {
        id: childId,
        parentSessionId: agent.id,
        runId: 'run-1',
        provider: 'spawn',
        local: true,
        stopReason: 'completed',
      });
      agent.append('assistant/message', {
        turn: 1,
        step: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  const result = await harness.runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '请委派审查',
    onProgress: (event) => progressEvents.push(event),
  });
  assert.equal(result.text, '完成');
  assert.equal(listDescendantCalls, 0, '名称/标签应由 catalog 事件提供，不应为每个子任务递归查询目录');

  const start = progressEvents.find((event) => event.type === 'subtask-start' && event.id === childId);
  assert.ok(start, '子任务启动事件应出现');
  const update = progressEvents.find((event) => event.type === 'subtask-update' && event.id === childId && event.name === 'reviewer');
  assert.ok(update, '子任务目录事件应补充名称和标签');
  assert.equal(update.label, '审查改动');
  assert.ok(progressEvents.some((event) => event.type === 'subtask-tool-call' && event.id === childId && event.name === 'read'));
  assert.ok(progressEvents.some((event) => event.type === 'subtask-tool-result' && event.id === childId && event.callId === 'child-c1'));
  assert.ok(progressEvents.some((event) => event.type === 'subtask-end' && event.id === childId && event.status === 'done'));

  const childAgent = harness.agents.get(childId);
  const context = childAgent.ctx.systemPrompt.contexts.find((entry) => entry.name === 'colleague:delegated');
  assert.ok(context, '子代理应收到同事委派边界');
  assert.match(context.text, /飞书 AI 同事「小同」/);
  assert.match(context.text, /不能直接向飞书用户发送消息或附件/);

  const saved = savedProvenance.filter(([sessionId]) => sessionId === 'session-1').at(-1)?.[1];
  assert.ok(saved, '子代理来源应写入会话来源账本');
  assert.equal(saved.suspiciousSource, true);
  assert.ok(Array.isArray(saved.writtenPaths) && saved.writtenPaths.length >= 1);
  await harness.runtime.dispose();
});

test('runAction enables Team mode for colleague root sessions once and degrades when unavailable', async (t) => {
  const { colleague } = await withWorkspace(t);
  const calls = [];
  let enabled = false;
  const agentTeams = {
    isEnabled() { return enabled; },
    async setEnabled(agent, value, signal) {
      calls.push([agent.id, value, Boolean(signal)]);
      enabled = true;
    },
  };
  const { runtime, handles } = createHarness({ agentTeams, unrestrictedAccess: true });
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '团队任务' });
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store: createStore(), prompt: '继续' });
  assert.deepEqual(calls, [['session-1', true, false]]);
  assert.equal(handles[0].agent.followups.length, 2);
  await runtime.dispose();

  const controlledCalls = [];
  const controlled = createHarness({
    unrestrictedAccess: false,
    agentTeams: {
      isEnabled() { return false; },
      async setEnabled(agent, value) { controlledCalls.push([agent.id, value]); },
    },
  });
  await controlled.runtime.runAction({ colleague, chatId: 'feishu:oc_g2', store: createStore(), prompt: '受控模式' });
  assert.deepEqual(controlledCalls, []);
  await controlled.runtime.dispose();

  const unavailable = createHarness({ agentTeams: { isEnabled() { return false; } }, unrestrictedAccess: true });
  await unavailable.runtime.runAction({ colleague, chatId: 'feishu:oc_g3', store: createStore(), prompt: '没有 Team' });
  await unavailable.runtime.runAction({ colleague, chatId: 'feishu:oc_g3', store: createStore(), prompt: '再次' });
  assert.equal(unavailable.logger.warnings.filter((line) => line.includes('Team 任务服务不可用')).length, 1);
  await unavailable.runtime.dispose();
});

test('aborting interrupts live descendant agents in addition to cancelling the root', async (t) => {
  const { colleague } = await withWorkspace(t);
  const interrupts = [];
  const started = Promise.withResolvers();
  let treeWaitCalls = 0;
  const subagents = {
    interrupts,
    async listDescendants() {
      return [
        { id: 'child-1', parentId: 'session-1', path: 'reviewer', label: '审查', kind: 'child', depth: 1 },
        { id: 'grandchild-1', parentId: 'child-1', path: 'reviewer/checker', label: '复核', kind: 'child', depth: 2 },
      ];
    },
    interrupt(id, authority) {
      interrupts.push([id, authority.kind, authority.agent.id]);
    },
    async waitForTreeWork() {
      treeWaitCalls += 1;
      return treeWaitCalls === 1;
    },
  };
  const harness = createHarness({
    subagents,
    onFollowup: async ({ agent }) => {
      started.resolve(agent);
      await new Promise((resolve) => {
        agent.cancel = (cause) => {
          agent.cancels.push(cause);
          resolve();
        };
      });
    },
  });
  const { runtime } = harness;
  const child = harness.makeChild('child-1');
  const grandchild = harness.makeChild('grandchild-1');
  const controller = new AbortController();
  const action = runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '运行子任务',
    signal: controller.signal,
  });
  const rootAgent = await started.promise;
  controller.abort();
  await assert.rejects(action, (error) => error?.name === 'AbortError');
  assert.deepEqual(interrupts.slice(0, 2), [
    ['grandchild-1', 'ancestor', rootAgent.id],
    ['child-1', 'ancestor', rootAgent.id],
  ]);
  assert.ok(treeWaitCalls >= 2, '被结算通知唤醒的后代应再次被取消并等待稳定');
  assert.ok(child.agent.cancels.length >= 1, '中间层子代理应收到清空收件箱的取消');
  assert.deepEqual(new Set(interrupts.map(([id]) => id)), new Set(['child-1', 'grandchild-1']));
  assert.ok(rootAgent.cancels.length >= 1);
  await runtime.dispose();
});

test('a subagent started after abort is cancelled immediately instead of keeping the tree alive', async (t) => {
  const { colleague } = await withWorkspace(t);
  const interrupts = [];
  const started = Promise.withResolvers();
  let rootAgent = null;
  let harness = null;
  const subagents = {
    async listDescendants() { return []; },
    interrupt(id, authority) { interrupts.push([id, authority.kind]); },
    async waitForTreeWork() {
      if (rootAgent) {
        harness.emitRoot('subagent/start', {
          id: 'late-child',
          parentSessionId: rootAgent.id,
          runId: 'late-run',
          provider: 'spawn',
          local: true,
        });
      }
      return false;
    },
  };
  harness = createHarness({
    subagents,
    onFollowup: async ({ agent }) => {
      rootAgent = agent;
      started.resolve(agent);
      await new Promise((resolve) => {
        agent.cancel = (cause) => {
          agent.cancels.push(cause);
          resolve();
        };
      });
    },
  });
  const lateChild = harness.makeChild('late-child');
  const controller = new AbortController();
  const action = harness.runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '运行子任务',
    signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  await assert.rejects(action, (error) => error?.name === 'AbortError');
  assert.ok(interrupts.some(([id]) => id === 'late-child'));
  assert.ok(lateChild.agent.cancels.some((cause) => cause?.kind === 'parent'));
  await harness.runtime.dispose();
});

test('resetting chat sessions drains descendants before releasing the root handle', async (t) => {
  const { colleague } = await withWorkspace(t);
  const order = [];
  const subagents = {
    async listDescendants() { return []; },
    async waitForTreeWork() { return false; },
    async drainDescendants(parents) { order.push(['drain', parents.map((agent) => agent.id)]); },
  };
  const { runtime, handles } = createHarness({ subagents });
  const store = createStore();
  await runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '先创建会话' });
  const handle = handles[0];
  const originalDispose = handle.dispose;
  handle.dispose = async () => {
    order.push(['dispose', handle.agent.id]);
    await originalDispose();
  };
  await runtime.resetChatSessions('colleague-1', 'feishu:oc_g1', { store });
  assert.deepEqual(order, [
    ['drain', ['session-1']],
    ['dispose', 'session-1'],
  ]);
  await runtime.dispose();
});

test('runAction exposes a mid-run injector that steers a notice into the running turn and stops after completion', async (t) => {
  const { colleague } = await withWorkspace(t);
  let release = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const { runtime, handles } = createHarness({
    onFollowup: async ({ agent }) => {
      markStarted();
      await new Promise((resolve) => { release = resolve; });
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已按最新消息处理。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => runtime.dispose());
  const injectors = [];
  const pending = runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '先写方案',
    onInjector: (injector) => injectors.push(injector),
  });
  await started;
  const injector = injectors.at(-1);
  assert.ok(injector);
  const injected = injector.inject({ text: '【回复进行中新收到的消息】补充', summary: '回复进行中新收到的消息' });
  assert.equal(injected.ok, true);
  assert.equal(typeof injected.messageId, 'string');
  const agent = handles[0].agent;
  assert.equal(agent.steers.length, 1);
  assert.equal(agent.steers[0].role, 'user');
  assert.equal(agent.steers[0].source.kind, 'plugin:colleague-agent');
  assert.equal(agent.steers[0].source.form, 'notice');
  assert.equal(agent.steers[0].source.summary, '回复进行中新收到的消息');
  assert.equal(agent.steers[0].content[0].text, '【回复进行中新收到的消息】补充');
  assert.equal(agent.injects.length, 0);
  release();
  const done = await pending;
  assert.match(done.text, /已按最新消息处理/);
  assert.equal(injectors.at(-1), null);
  const late = injector.inject({ text: '太晚了', summary: '晚到' });
  assert.equal(late.ok, false);
  assert.equal(agent.steers.length, 1);
});

test('runAction registers colleague_route_midrun_messages and returns multiple final text segments', async (t) => {
  const { colleague } = await withWorkspace(t);
  const registeredTools = new Map();
  const setupCtx = {
    systemPrompt: { getSectionOrder() { return 100; }, section() { return () => {}; } },
    tools: {
      restrict() { return () => {}; },
      register(tool) { registeredTools.set(tool.name, tool); },
    },
  };
  const decisions = [];
  let toolResult = null;
  const { runtime } = createHarness({
    setupCtx,
    onFollowup: async ({ agent }) => {
      const tool = registeredTools.get('colleague_route_midrun_messages');
      assert.ok(tool);
      toolResult = await tool.execute({ decisions: [{ message_id: 'feishu:om_mid_1', action: 'incorporated' }] });
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '第一段答案' }] },
      });
      agent.append('assistant/message', {
        turn: 1,
        step: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: '第二段答案' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => runtime.dispose());
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '先回答',
    onRouteMidRunMessages: async (list) => {
      decisions.push(...list);
      return { applied: list.map((item) => `${item.message_id}=${item.action}`), ignored: [] };
    },
  });
  assert.deepEqual(decisions, [{ message_id: 'feishu:om_mid_1', action: 'incorporated' }]);
  assert.deepEqual(toolResult.applied, ['feishu:om_mid_1=incorporated']);
  assert.match(toolResult.message, /未标记的消息默认按排队另行处理/);
  assert.deepEqual(result.segments, ['第一段答案', '第二段答案']);
  assert.equal(result.text, '第二段答案');
});

test('runAction emits per-request usage, TTFT timing and model metadata while preserving request-finish', async (t) => {
  const { colleague } = await withWorkspace(t);
  const progress = [];
  let downstream = null;
  const { runtime, handles } = createHarness({
    onFollowup: async ({ agent }) => {
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 } });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1200, chunk: { type: 'reasoning-delta', index: 0, text: '先想一下' } },
      });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, time: 1300, chunk: { type: 'text-delta', index: 0, text: '先查' } },
      });
      downstream = await agent.invokeEvent('agent/request-finish', {
        agent,
        attemptId: 'a1',
        turn: 1,
        step: 1,
        config: { provider: 'deepseek', model: 'deepseek-chat' },
        reason: { kind: 'stop' },
        usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 50, reasoningTokens: 20, totalTokens: 1550 },
        startTime: 1000,
        endTime: 1600,
      }, async () => 'downstream-result');
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'end', attemptId: 'a1', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } },
      });
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'a2', revision: 1, turn: 1, step: 2 } });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: {
          type: 'chunk', attemptId: 'a2', revision: 1, index: 0, time: 2100,
          chunk: { type: 'tool-call-delta', index: 0, id: 'c1', name: 'read', argumentsDelta: '{}' },
        },
      });
      await agent.invokeEvent('agent/request-finish', {
        agent,
        attemptId: 'a2',
        turn: 1,
        step: 2,
        config: { provider: 'deepseek', model: 'deepseek-reasoner' },
        reason: { kind: 'stop' },
        usage: { inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1500, cacheWriteTokens: 0, totalTokens: 3800 },
        startTime: 2000,
        endTime: 2600,
      });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'end', attemptId: 'a2', revision: 1, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 } },
      });
      agent.emitEvent('session/event', agent.session, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      agent.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '完成。' }] } });
    },
  });
  t.after(() => runtime.dispose());
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '查一下',
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.text, '完成。');
  assert.equal(downstream, 'downstream-result');
  const metrics = progress.filter((event) => event.type === 'model-request');
  assert.deepEqual(metrics, [
    {
      type: 'model-request',
      provider: 'deepseek',
      model: 'deepseek-chat',
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 50, reasoningTokens: 20, totalTokens: 1550 },
      startTime: 1000,
      endTime: 1600,
      firstTokenAt: 1200,
      reason: 'stop',
    },
    {
      type: 'model-request',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      usage: { inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1500, cacheWriteTokens: 0, totalTokens: 3800 },
      startTime: 2000,
      endTime: 2600,
      firstTokenAt: 2100,
      reason: 'stop',
    },
  ]);
  assert.deepEqual(progress.find((event) => event.type === 'turn-end'), {
    type: 'turn-end',
    reason: 'completed',
    incompleteRequests: 0,
  });
  assert.equal(handles[0].agent.listenerCount('agent/request-finish'), 0);
});

test('runAction counts streams that end without request-finish and tolerates malformed usage', async (t) => {
  const { colleague } = await withWorkspace(t);
  const progress = [];
  const { runtime } = createHarness({
    onFollowup: async ({ agent }) => {
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'c1', revision: 1, turn: 1, step: 1 } });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'chunk', attemptId: 'c1', revision: 1, index: 0, time: 1100, chunk: { type: 'text-delta', index: 0, text: '半截' } },
      });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'end', attemptId: 'c1', revision: 1, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } },
      });
      const downstream = await agent.invokeEvent('agent/request-finish', {
        agent,
        attemptId: 'c2',
        turn: 1,
        step: 1,
        config: { provider: 'deepseek', model: 'deepseek-chat' },
        reason: { kind: 'error' },
        usage: { inputTokens: -1, outputTokens: 'bad' },
        startTime: 'bad',
        endTime: null,
      }, async () => 'still-downstream');
      assert.equal(downstream, 'still-downstream');
      agent.emitEvent('session/event', agent.session, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '半截' }] } });
    },
  });
  t.after(() => runtime.dispose());
  await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '查一下',
    onProgress: (event) => progress.push(event),
  });
  const metrics = progress.filter((event) => event.type === 'model-request');
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].usage, null);
  assert.equal(metrics[0].startTime, null);
  assert.equal(metrics[0].endTime, null);
  assert.equal(metrics[0].firstTokenAt, null);
  assert.equal(metrics[0].reason, 'error');
  const turnEnd = progress.find((event) => event.type === 'turn-end');
  assert.equal(turnEnd.incompleteRequests, 1);
});

test('runAction clears an attempt from incomplete streams once request-finish reports a failed retry', async (t) => {
  const { colleague } = await withWorkspace(t);
  const progress = [];
  const { runtime } = createHarness({
    onFollowup: async ({ agent }) => {
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'r1', revision: 1, turn: 1, step: 1 } });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'end', attemptId: 'r1', revision: 2, index: 0, outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: 1 } },
      });
      await agent.invokeEvent('agent/request-finish', {
        agent,
        attemptId: 'r1',
        turn: 1,
        step: 1,
        config: { provider: 'deepseek', model: 'deepseek-chat' },
        reason: { kind: 'error' },
        startTime: 1000,
        endTime: 1100,
      }, async () => undefined);
      agent.emitEvent('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'r2', revision: 3, turn: 1, step: 1 } });
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'chunk', attemptId: 'r2', revision: 4, index: 0, time: 2100, chunk: { type: 'text-delta', index: 0, text: '重试成功' } },
      });
      await agent.invokeEvent('agent/request-finish', {
        agent,
        attemptId: 'r2',
        turn: 1,
        step: 1,
        config: { provider: 'deepseek', model: 'deepseek-chat' },
        reason: { kind: 'stop' },
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120 },
        startTime: 2000,
        endTime: 2500,
      }, async () => undefined);
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'end', attemptId: 'r2', revision: 5, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 } },
      });
      agent.emitEvent('session/event', agent.session, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '重试成功' }] } });
    },
  });
  t.after(() => runtime.dispose());
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store: createStore(),
    prompt: '查一下',
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.text, '重试成功');
  const metrics = progress.filter((event) => event.type === 'model-request');
  assert.deepEqual(metrics.map((metric) => metric.reason), ['error', 'stop']);
  assert.equal(metrics[0].usage, null);
  const turnEnd = progress.find((event) => event.type === 'turn-end');
  assert.equal(turnEnd.incompleteRequests, 0);
});

function createModelTestLlm(infos = {}) {
  const calls = [];
  return {
    calls,
    async listProviders() {
      const ids = new Set(['p1', 'p2', ...Object.keys(infos).map((key) => key.split('/')[0])]);
      return [...ids].map((id) => ({ id, displayName: id.toUpperCase() }));
    },
    async resolveModelInfo(provider, model) {
      calls.push([provider, model]);
      const info = infos[`${provider}/${model}`];
      if (!info) throw new Error(`unknown model ${provider}/${model}`);
      return info;
    },
  };
}

function createModelTestContext() {
  const registeredTools = new Map();
  const setupCtx = {
    systemPrompt: { getSectionOrder() { return 100; }, section() { return () => {}; } },
    tools: {
      restrict() { return () => {}; },
      register(tool) { registeredTools.set(tool.name, tool); },
    },
  };
  return { registeredTools, setupCtx };
}

function modelInfo(provider, model, effortIds = ['off', 'low', 'high'], defaultEffort = 'high') {
  return {
    provider,
    id: model,
    name: model,
    reasoning: {
      efforts: effortIds.map((id) => ({ id, name: id.toUpperCase() })),
      defaultEffort,
    },
  };
}

test('runAction follows colleague primary default per chat and keeps legacy session selection when unset', async (t) => {
  const { colleague } = await withWorkspace(t);
  colleague.models = { primary: { provider: 'p2', model: 'm2', reasoningEffort: 'low' } };
  const { setupCtx } = createModelTestContext();
  const harness = createHarness({
    withModel: true,
    setupCtx,
    getColleagues: () => [colleague],
  });
  t.after(() => harness.runtime.dispose());
  const store = createStore();

  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '第一轮' });
  assert.deepEqual(harness.agents.creates[0].agentOptions, {
    provider: 'p2', model: 'm2', reasoningEffort: 'low',
  });
  assert.equal(harness.handles[0].agent.model.currentSelection.provider, 'p2');
  assert.equal(store.getChatModelState('colleague-1:feishu:oc_g1', 'primary').followingDefault, true);

  colleague.models = { primary: { provider: 'p3', model: 'm3', reasoningEffort: 'high' } };
  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '第二轮' });
  assert.equal(harness.agents.creates.length, 1);
  assert.deepEqual(harness.handles[0].agent.model.selected.at(-1), {
    provider: 'p3', model: 'm3', reasoningEffort: 'high',
  });

  store.setChatModelOverride('colleague-1:feishu:oc_g1', 'primary', {
    provider: 'p4', model: 'm4', reasoningEffort: 'off',
  });
  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '第三轮' });
  assert.deepEqual(harness.handles[0].agent.model.currentSelection, {
    provider: 'p4', model: 'm4', reasoningEffort: 'off',
  });

  store.setChatModelOverride('colleague-1:feishu:oc_g2', 'primary', {
    provider: 'p4', model: 'm4', reasoningEffort: 'off',
  });
  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g2', store, prompt: '新会话' });
  assert.deepEqual(harness.agents.creates[1].agentOptions, {
    provider: 'p4', model: 'm4', reasoningEffort: 'off',
  });
});

test('runAction keeps the recorded session model when no default is configured', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { setupCtx } = createModelTestContext();
  const harness = createHarness({
    withModel: true,
    setupCtx,
    selection: { provider: 'g1', model: 'gm1', reasoningEffort: 'high' },
    resumeModelSelection: { provider: 'legacy', model: 'legacy-model' },
  });
  t.after(() => harness.runtime.dispose());
  const store = createStore('session-old');

  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '继续' });
  assert.equal(harness.agents.resumes.length, 1);
  assert.deepEqual(harness.handles[0].agent.model.selected, []);
  assert.deepEqual(harness.handles[0].agent.model.currentSelection, {
    provider: 'legacy', model: 'legacy-model',
  });
  assert.equal(store.getChatModelState('colleague-1:feishu:oc_g1', 'primary'), null);
});

test('colleague_switch_model sets and resets primary model for the current chat', async (t) => {
  const { colleague } = await withWorkspace(t);
  colleague.models = { primary: { provider: 'p2', model: 'm2', reasoningEffort: 'high' } };
  const { registeredTools, setupCtx } = createModelTestContext();
  const llm = createModelTestLlm({
    'p9/m9': modelInfo('p9', 'm9', ['off', 'high'], 'off'),
  });
  let phase = 'set';
  let toolResult = null;
  const harness = createHarness({
    withModel: true,
    setupCtx,
    llm,
    getColleagues: () => [colleague],
    onFollowup: async ({ agent }) => {
      const tool = registeredTools.get('colleague_switch_model');
      assert.ok(tool);
      if (phase === 'set') {
        toolResult = await tool.execute({ role: 'primary', action: 'set', provider: 'p9', model: 'm9' });
      } else if (phase === 'reset') {
        toolResult = await tool.execute({ role: 'primary', action: 'reset' });
      }
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已处理。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => harness.runtime.dispose());
  const store = createStore();

  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '切主模型' });
  assert.equal(toolResult.switched, true);
  assert.equal(toolResult.provider, 'p9');
  assert.equal(toolResult.reasoningEffort, 'high');
  assert.deepEqual(store.getChatModelState('colleague-1:feishu:oc_g1', 'primary'), {
    chatKey: 'colleague-1:feishu:oc_g1',
    role: 'primary',
    followingDefault: false,
    provider: 'p9',
    model: 'm9',
    reasoningEffort: 'high',
  });
  assert.deepEqual(harness.handles[0].agent.model.currentSelection, {
    provider: 'p9', model: 'm9', reasoningEffort: 'high',
  });

  phase = 'reset';
  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '恢复主模型' });
  assert.equal(toolResult.action, 'reset');
  assert.equal(toolResult.source, 'colleague');
  assert.equal(store.getChatModelState('colleague-1:feishu:oc_g1', 'primary').followingDefault, true);
  assert.deepEqual(harness.handles[0].agent.model.currentSelection, {
    provider: 'p2', model: 'm2', reasoningEffort: 'high',
  });
});

test('colleague_switch_model resets primary to the recorded session model when no default exists', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { registeredTools, setupCtx } = createModelTestContext();
  let toolResult = null;
  const harness = createHarness({
    withModel: true,
    setupCtx,
    selection: null,
    resumeModelSelection: { provider: 'legacy', model: 'legacy-model' },
    onFollowup: async ({ agent }) => {
      toolResult = await registeredTools.get('colleague_switch_model').execute({ role: 'primary', action: 'reset' });
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已处理。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => harness.runtime.dispose());
  const store = createStore('session-old');

  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '恢复主模型' });
  assert.equal(toolResult.source, 'session');
  assert.equal(toolResult.provider, 'legacy');
  assert.deepEqual(harness.handles[0].agent.model.currentSelection, {
    provider: 'legacy', model: 'legacy-model',
  });
  assert.equal(store.getChatModelState('colleague-1:feishu:oc_g1', 'primary').followingDefault, true);
});

test('colleague_switch_model sets and resets auxiliary model without touching the primary model', async (t) => {
  const { colleague } = await withWorkspace(t);
  colleague.models = { auxiliary: { provider: 'p2', model: 'm2', reasoningEffort: 'high' } };
  const { registeredTools, setupCtx } = createModelTestContext();
  const llm = createModelTestLlm({
    'p8/m8': modelInfo('p8', 'm8', ['off', 'high'], 'high'),
  });
  let phase = 'set';
  let toolResult = null;
  const harness = createHarness({
    withModel: true,
    setupCtx,
    llm,
    getColleagues: () => [colleague],
    onFollowup: async ({ agent }) => {
      const tool = registeredTools.get('colleague_switch_model');
      assert.ok(tool);
      if (phase === 'set') {
        toolResult = await tool.execute({ role: 'auxiliary', action: 'set', provider: 'p8', model: 'm8' });
      } else if (phase === 'reset') {
        toolResult = await tool.execute({ role: 'auxiliary', action: 'reset' });
      }
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已处理。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => harness.runtime.dispose());
  const store = createStore();

  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '切辅助模型' });
  assert.equal(toolResult.provider, 'p8');
  assert.equal(toolResult.reasoningEffort, 'off');
  assert.deepEqual(store.getChatModelState('colleague-1:feishu:oc_g1', 'auxiliary'), {
    chatKey: 'colleague-1:feishu:oc_g1',
    role: 'auxiliary',
    followingDefault: false,
    provider: 'p8',
    model: 'm8',
    reasoningEffort: 'off',
  });
  assert.deepEqual(harness.handles[0].agent.model.currentSelection, {
    provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high',
  });

  phase = 'reset';
  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '恢复辅助模型' });
  assert.equal(toolResult.action, 'reset');
  assert.equal(store.getChatModelState('colleague-1:feishu:oc_g1', 'auxiliary'), null);
  assert.deepEqual(harness.handles[0].agent.model.currentSelection, {
    provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high',
  });
});

test('coding delegation tool follows provider availability and the admin switch', async (t) => {
  const { colleague } = await withWorkspace(t);
  const registeredTools = new Map();
  const sections = [];
  const setupCtx = {
    systemPrompt: {
      getSectionOrder() { return 100; },
      section(section) { sections.push(section); return () => {}; },
    },
    tools: {
      restrict() { return () => {}; },
      register(tool) {
        registeredTools.set(tool.name, tool);
        return () => {
          if (registeredTools.get(tool.name) === tool) registeredTools.delete(tool.name);
        };
      },
    },
  };
  const available = new Set();
  const subagents = {
    getProvider(name) { return available.has(name) ? { name } : undefined; },
    async startActivation() { return { childId: 'child-1', name: 'agent-1' }; },
    async listDescendants() { return []; },
    async waitForTreeWork() { return false; },
  };
  let enabled = true;
  const harness = createHarness({
    setupCtx,
    subagents,
    getCodingDelegationEnabled: () => enabled,
  });
  t.after(() => harness.runtime.dispose());
  const store = createStore();

  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '看看测试' });
  assert.equal(registeredTools.has(CODING_DELEGATION_TOOL_NAME), false);
  assert.match(sectionText({ sections }, 'colleague:coding-delegation'), /当前没有可用的外部编码专家/);
  assert.deepEqual(harness.runtime.getCodingDelegationStatus(), { enabled: true, experts: [], worktrees: false, timeoutMinutes: 30 });

  available.add('codex');
  harness.emitRoot('subagent/provider-added', { name: 'codex' });
  assert.equal(registeredTools.has(CODING_DELEGATION_TOOL_NAME), true);
  assert.deepEqual(registeredTools.get(CODING_DELEGATION_TOOL_NAME).parameters.properties.expert.enum, ['codex']);
  assert.match(sectionText({ sections }, 'colleague:coding-delegation'), /当前可用的外部编码专家：Codex/);
  assert.deepEqual(harness.runtime.getCodingDelegationStatus(), {
    enabled: true,
    experts: [{ id: 'codex', label: 'Codex' }],
    worktrees: false,
    timeoutMinutes: 30,
  });

  enabled = false;
  await harness.runtime.runAction({ colleague, chatId: 'feishu:oc_g1', store, prompt: '再看一次' });
  assert.equal(registeredTools.has(CODING_DELEGATION_TOOL_NAME), false);
  assert.match(sectionText({ sections }, 'colleague:coding-delegation'), /管理员已关闭/);

  enabled = true;
  available.add('claude-code');
  harness.runtime.refreshCodingDelegation();
  assert.equal(registeredTools.has(CODING_DELEGATION_TOOL_NAME), true);
  assert.deepEqual(
    registeredTools.get(CODING_DELEGATION_TOOL_NAME).parameters.properties.expert.enum,
    ['codex', 'claude-code'],
  );

  available.clear();
  harness.emitRoot('subagent/provider-removed', { name: 'codex' });
  assert.equal(registeredTools.has(CODING_DELEGATION_TOOL_NAME), false);
  assert.match(sectionText({ sections }, 'colleague:coding-delegation'), /当前没有可用的外部编码专家/);
});

test('runAction delegates coding work into an isolated worktree and exposes the changes tool', async (t) => {
  const { colleague } = await withWorkspace(t);
  const { registeredTools, setupCtx } = createModelTestContext();
  const worktreeRecord = {
    path: '/tmp/colleague-worktrees/wt-1',
    branch: 'colleague-wt-1',
    baseCommit: 'abc123',
    repositoryRoot: '/tmp/repo',
  };
  const worktreeCalls = [];
  const worktrees = {
    async create(agent) {
      worktreeCalls.push(['create', agent.id]);
      return { ...worktreeRecord };
    },
    async exit(agent) {
      worktreeCalls.push(['exit', agent.id]);
      return { ...worktreeRecord };
    },
  };
  const subagentCalls = [];
  const subagents = {
    getProvider(name) { return name === 'codex' ? { name } : undefined; },
    async startActivation(spec) {
      subagentCalls.push(spec);
      return { childId: 'child-1', name: 'agent-1' };
    },
    async listDescendants() { return []; },
    async waitForTreeWork() { return false; },
  };
  const codingGit = async (args) => {
    const joined = args.join(' ');
    if (joined.includes('rev-parse --show-toplevel')) return { ok: true, stdout: '/tmp/repo\n', stderr: '' };
    if (joined.includes('status --porcelain=v1')) return { ok: true, stdout: '', stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  let toolResult = null;
  const harness = createHarness({
    setupCtx,
    subagents,
    worktrees,
    codingGit,
    onFollowup: async ({ agent }) => {
      const tool = registeredTools.get(CODING_DELEGATION_TOOL_NAME);
      assert.ok(tool);
      toolResult = await tool.execute(
        { expert: 'codex', task: '修复测试', label: '修复测试' },
        { agent, signal: new AbortController().signal },
      );
      agent.append('turn/start', { turn: 1 });
      agent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已委派。' }] },
      });
      agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    },
  });
  t.after(() => harness.runtime.dispose());
  const store = createStore();

  const result = await harness.runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '用 Codex 修复测试',
  });
  assert.equal(result.text, '已委派。');
  assert.equal(toolResult.started, true);
  assert.equal(toolResult.workspace, worktreeRecord.path);
  assert.deepEqual(worktreeCalls, [['create', 'session-1'], ['exit', 'session-1']]);
  assert.equal(subagentCalls.length, 1);
  assert.equal(subagentCalls[0].provider, 'codex');
  assert.equal(subagentCalls[0].cwd, worktreeRecord.path);
  assert.equal(registeredTools.has('colleague_coding_changes'), true);
});
