import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_SEND_TOOL_NAME,
  CONFIG_TOOL_NAMES,
  createConfigToolDefinitions,
  installConfigTools,
  sanitizeConfigState,
} from '../src/host/config-tools.js';

const silentLogger = { info() {}, warn() {}, error() {} };
const QR_ORIGIN = 'http://127.0.0.1:10431/';
const QR_LINK = 'http://127.0.0.1:10431/api/colleague-agent/registration/qr.png?attempt=qr-1';

function baseColleague(overrides = {}) {
  return {
    id: 'colleague-1',
    label: '小同',
    enabled: true,
    feishu: { brand: 'feishu', appId: 'cli_a1', appSecretRef: 'colleague-agent/colleague-1/app-secret' },
    persona: '人设',
    methodology: '方法',
    workspace: 'C:\\old-workspace',
    workspaceId: 'ws-1',
    switchableWorkspaceIds: ['ws-2'],
    groups: { allow: ['feishu:oc_g1'], requireAddedByToEnable: true },
    approvals: { whitelist: ['ou_admin'] },
    replyGuard: { debounceMs: 5000, minIntervalMs: 30000 },
    context: { initialBackfill: 100, historyMode: 'on-demand', originalRetentionDays: 30 },
    diagnosticEcho: false,
    secretConfigured: true,
    secretSource: 'keychain',
    status: { state: 'connected', error: null },
    pendingGroups: [{ chatId: 'feishu:oc_g2', addedBy: 'ou_member', firstSeenAt: 1, lastSeenAt: 2 }],
    recentMessages: [{ messageId: 'm1', contentText: '私密聊天内容' }],
    ...overrides,
  };
}

function baseState(overrides = {}) {
  return {
    version: 1,
    loadError: null,
    activity: { idle: true },
    dshWorkspaces: [
      { id: 'ws-1', title: '工作区一', mainDirectory: 'C:\\work\\one', directories: ['C:\\work\\one'], available: true },
      { id: 'ws-2', title: '工作区二', mainDirectory: 'C:\\work\\two', directories: ['C:\\work\\two'], available: true },
      { id: 'ws-missing', title: '离线工作区', mainDirectory: '', directories: [], available: false },
    ],
    sharedKnowledge: [{ id: 'kb_1', title: '资料', content: '内容' }],
    colleagues: [baseColleague()],
    ...overrides,
  };
}

function registration(overrides = {}) {
  return {
    attemptId: 'qr-1',
    state: 'qr_ready',
    mode: 'create',
    brand: 'feishu',
    qrSvg: '<svg></svg>',
    expiresAt: null,
    remainingSeconds: 300,
    error: null,
    colleagueId: null,
    appId: null,
    label: null,
    ...overrides,
  };
}

function createService({ state = baseState(), currentRegistration = registration() } = {}) {
  const calls = {
    saveColleague: [],
    sendAsColleague: [],
    setGroupAllowed: [],
    testColleague: [],
    startRegistration: [],
    cancelRegistration: [],
    getRegistration: 0,
  };
  let currentState = state;
  let current = currentRegistration;
  const service = {
    calls,
    setState(next) {
      currentState = next;
    },
    setRegistration(next) {
      current = typeof next === 'function' ? next(current) : next;
    },
    async getState() {
      return currentState;
    },
    async saveColleague(payload) {
      calls.saveColleague.push(payload);
      currentState = {
        ...currentState,
        colleagues: currentState.colleagues.map((colleague) => (colleague.id === payload.id
          ? {
            ...colleague,
            ...payload,
            groups: { ...colleague.groups, ...(payload.groups ?? {}) },
            approvals: { ...colleague.approvals, ...(payload.approvals ?? {}) },
            replyGuard: { ...colleague.replyGuard, ...(payload.replyGuard ?? {}) },
            context: { ...colleague.context, ...(payload.context ?? {}) },
          }
          : colleague)),
      };
      return currentState;
    },
    async setGroupAllowed(payload) {
      calls.setGroupAllowed.push(payload);
      currentState = {
        ...currentState,
        colleagues: currentState.colleagues.map((colleague) => {
          if (colleague.id !== payload.id) return colleague;
          const allow = payload.allowed
            ? [...new Set([...colleague.groups.allow, payload.chatId])]
            : colleague.groups.allow.filter((chatId) => chatId !== payload.chatId);
          return { ...colleague, groups: { ...colleague.groups, allow } };
        }),
      };
      return currentState;
    },
    async testColleague(payload) {
      calls.testColleague.push(payload);
      return currentState;
    },
    async sendAsColleague(payload) {
      calls.sendAsColleague.push(payload);
      return { ok: true, message: `已代发：${payload.colleague}` };
    },
    startRegistration(payload) {
      calls.startRegistration.push(payload);
      current = { ...current, state: 'starting', qrSvg: null };
      return current;
    },
    getRegistration() {
      calls.getRegistration += 1;
      return current;
    },
    cancelRegistration() {
      calls.cancelRegistration.push(true);
      current = { ...current, state: 'cancelled', qrSvg: null };
      return current;
    },
  };
  return service;
}

function createClock() {
  let value = 0;
  return {
    now: () => value,
    sleep: async (ms) => {
      value += ms;
    },
  };
}

function definitionsFor(service, overrides = {}) {
  return createConfigToolDefinitions({
    service,
    getOrigin: () => QR_ORIGIN,
    logger: silentLogger,
    ...overrides,
  });
}

function parseMessage(result) {
  assert.equal(result.ok, true);
  const separator = result.message.indexOf('\n');
  if (separator === -1) return null;
  return JSON.parse(result.message.slice(separator + 1));
}

test('config tools expose the expected names, actions, and rendered text', async () => {
  const service = createService();
  const definitions = definitionsFor(service);
  assert.deepEqual(definitions.map((definition) => definition.name), [...CONFIG_TOOL_NAMES, AGENT_SEND_TOOL_NAME]);
  assert.deepEqual(definitions[0].parameters.properties.action.enum, ['state', 'update', 'set_group_allowed', 'test']);
  assert.deepEqual(definitions[1].parameters.properties.action.enum, ['start', 'status', 'cancel']);
  assert.equal(definitions[0].parameters.additionalProperties, false);
  assert.equal(definitions[0].parameters.properties.groups.properties.allow, undefined);

  const result = await definitions[0].execute({ action: 'state' }, {});
  const rendered = definitions[0].output.render({ action: 'state' }, result);
  assert.deepEqual(rendered, [{ type: 'text', text: result.message }]);
});

test('state returns a sanitized config view without messages, credential references, or QR SVG', async () => {
  const service = createService({ currentRegistration: registration({ state: 'polling', qrSvg: '<svg>secret</svg>' }) });
  const [configTool] = definitionsFor(service);
  const result = await configTool.execute({ action: 'state' }, {});
  const view = parseMessage(result);

  assert.equal(view.colleagues.length, 1);
  const colleague = view.colleagues[0];
  assert.equal(colleague.id, 'colleague-1');
  assert.equal(colleague.label, '小同');
  assert.equal(colleague.brand, 'feishu');
  assert.equal(colleague.appId, 'cli_a1');
  assert.equal(colleague.secretConfigured, true);
  assert.equal(colleague.connection, 'connected');
  assert.deepEqual(colleague.groups.allow, ['feishu:oc_g1']);
  assert.deepEqual(colleague.pendingGroups, [{ chatId: 'feishu:oc_g2', addedBy: 'ou_member', lastSeenAt: 2 }]);
  assert.deepEqual(view.dshWorkspaces.map((workspace) => [workspace.id, workspace.available]), [
    ['ws-1', true],
    ['ws-2', true],
    ['ws-missing', false],
  ]);
  assert.equal(view.registration.state, 'polling');

  const serialized = JSON.stringify(view);
  for (const forbidden of ['recentMessages', '私密聊天内容', 'appSecretRef', 'secretSource', 'qrSvg', 'sharedKnowledge', 'activity']) {
    assert.equal(serialized.includes(forbidden), false, `state view should not include ${forbidden}`);
  }
  assert.equal(result.message.includes('<svg>secret</svg>'), false);
});

test('update whitelists fields, syncs the workspace path, and returns the saved colleague', async () => {
  const service = createService();
  const [configTool] = definitionsFor(service);
  const result = await configTool.execute({
    action: 'update',
    id: 'colleague-1',
    label: '新名字',
    persona: '新人设',
    methodology: '新方法',
    workspaceId: 'ws-2',
    switchableWorkspaceIds: ['ws-1'],
    groups: { requireAddedByToEnable: false },
    replyGuard: { debounceMs: 1200 },
    context: { originalRetentionDays: 7 },
    approvals: { whitelist: ['ou_next'] },
    enabled: false,
    diagnosticEcho: true,
    appSecret: 'should-not-be-accepted',
  }, {}).then(
    () => assert.fail('update must reject appSecret'),
    (error) => error,
  );
  assert.match(result.message, /不能在对话中提交 App Secret/);

  const saved = await configTool.execute({
    action: 'update',
    id: 'colleague-1',
    label: '新名字',
    persona: '新人设',
    methodology: '新方法',
    workspaceId: 'ws-2',
    switchableWorkspaceIds: ['ws-1'],
    groups: { requireAddedByToEnable: false },
    replyGuard: { debounceMs: 1200 },
    context: { originalRetentionDays: 7 },
    approvals: { whitelist: ['ou_next'] },
    enabled: false,
    diagnosticEcho: true,
  }, {});
  assert.equal(saved.ok, true);
  assert.deepEqual(service.calls.saveColleague, [{
    id: 'colleague-1',
    label: '新名字',
    persona: '新人设',
    methodology: '新方法',
    enabled: false,
    diagnosticEcho: true,
    workspaceId: 'ws-2',
    workspace: 'C:\\work\\two',
    switchableWorkspaceIds: ['ws-1'],
    groups: { requireAddedByToEnable: false },
    replyGuard: { debounceMs: 1200 },
    context: { originalRetentionDays: 7 },
    approvals: { whitelist: ['ou_next'] },
  }]);
  const updated = parseMessage(saved);
  assert.equal(updated.label, '新名字');
  assert.equal(updated.workspace, 'C:\\work\\two');
});

test('update rejects invalid targets, missing fields, and unsafe group edits', async () => {
  const service = createService();
  const [configTool] = definitionsFor(service);
  const run = (args) => configTool.execute({ action: 'update', ...args }, {});

  await assert.rejects(() => run({ label: 'x' }), /需要提供同事 id/);
  await assert.rejects(() => run({ id: 'colleague-missing', label: 'x' }), /找不到同事 colleague-missing/);
  await assert.rejects(() => run({ id: 'colleague-1' }), /没有可保存的字段/);
  await assert.rejects(() => run({ id: 'colleague-1', groups: { allow: ['feishu:oc_g1'] } }), /set_group_allowed/);
  await assert.rejects(() => run({ id: 'colleague-1', workspaceId: 'ws-unknown' }), /找不到 DSH 工作区/);
  await assert.rejects(() => run({ id: 'colleague-1', workspaceId: 'ws-missing' }), /主目录不可用/);
  await assert.rejects(() => run({ id: 'colleague-1', switchableWorkspaceIds: 'ws-1' }), /应为工作区 id 数组/);
  await assert.rejects(() => run({ id: 'colleague-1', replyGuard: { unknown: 1 } }), /replyGuard 不支持字段/);
  await assert.rejects(() => run({ id: 'colleague-1', context: 'x' }), /context 应为对象/);

  const cleared = await run({ id: 'colleague-1', workspaceId: '' });
  assert.equal(cleared.ok, true);
  const clearedPayload = service.calls.saveColleague.at(-1);
  assert.equal(clearedPayload.workspaceId, '');
  assert.match(clearedPayload.workspace, /dsh-colleagues[\\/]colleague-1$/);

  service.setState(baseState({ colleagues: [baseColleague({ workspaceId: '', switchableWorkspaceIds: [] })] }));
  const legacySaved = await run({
    id: 'colleague-1',
    switchableWorkspaceIds: ['ws-1'],
  });
  assert.equal(legacySaved.ok, true);
  const legacyPayload = service.calls.saveColleague.at(-1);
  assert.deepEqual(legacyPayload.switchableWorkspaceIds, ['ws-1']);
  await assert.rejects(
    () => run({ id: 'colleague-1', groups: { workspaceOverrides: { 'feishu:oc_g1': 'ws-1' } } }),
    /groups 不支持字段：workspaceOverrides/,
  );
  service.setState(baseState());

  service.saveColleague = async () => {
    throw new Error('label: 不能为空');
  };
  await assert.rejects(() => run({ id: 'colleague-1', label: '' }), /保存同事配置失败：label: 不能为空/);
});

test('set_group_allowed and test delegate to the service and report readable results', async () => {
  const service = createService();
  const [configTool] = definitionsFor(service);

  const allowed = await configTool.execute({ action: 'set_group_allowed', id: 'colleague-1', chatId: 'feishu:oc_g2' }, {});
  assert.equal(allowed.ok, true);
  assert.match(allowed.message, /已允许群 feishu:oc_g2/);
  assert.match(allowed.message, /feishu:oc_g1、feishu:oc_g2/);
  assert.deepEqual(service.calls.setGroupAllowed[0], { id: 'colleague-1', chatId: 'feishu:oc_g2', allowed: true });

  const revoked = await configTool.execute({ action: 'set_group_allowed', id: 'colleague-1', chatId: 'feishu:oc_g1', allowed: false }, {});
  assert.match(revoked.message, /已取消允许群 feishu:oc_g1/);
  assert.deepEqual(service.calls.setGroupAllowed[1], { id: 'colleague-1', chatId: 'feishu:oc_g1', allowed: false });

  await assert.rejects(() => configTool.execute({ action: 'set_group_allowed', id: 'colleague-1' }, {}), /需要提供 chatId/);
  await assert.rejects(() => configTool.execute({ action: 'set_group_allowed', id: 'colleague-1', chatId: 'feishu:oc_g1', allowed: 'yes' }, {}), /allowed 应为布尔值/);

  const tested = await configTool.execute({ action: 'test', id: 'colleague-1' }, {});
  assert.match(tested.message, /连接测试通过/);
  assert.match(tested.message, /connected/);
  assert.deepEqual(service.calls.testColleague, [{ id: 'colleague-1' }]);

  service.setState(baseState({
    colleagues: [baseColleague({ enabled: false, status: { state: 'stopped' } })],
  }));
  const paused = await configTool.execute({ action: 'test', id: 'colleague-1' }, {});
  assert.match(paused.message, /已暂停，凭据验证通过，未建立长连接/);
});

test('managed Feishu colleague agents are blocked from config tools and agent send', async () => {
  const service = createService();
  const definitions = definitionsFor(service, { isBlockedAgent: (agent) => agent?.managed === true });
  for (const definition of definitions) {
    const args = definition.name === 'colleague_config'
      ? { action: 'state' }
      : definition.name === 'colleague_register_app'
        ? { action: 'status' }
        : { colleague: '小同', chatId: 'feishu:oc_g1', kind: 'text', text: 'hi' };
    await assert.rejects(
      () => definition.execute(args, { agent: { id: 'managed-1', managed: true } }),
      definition.name === AGENT_SEND_TOOL_NAME
        ? /飞书同事会话不能调用代发工具/
        : /飞书同事会话不能读取或修改插件配置/,
    );
  }
  const allowed = await definitions[0].execute({ action: 'state' }, { agent: { id: 'user-agent' } });
  assert.equal(allowed.ok, true);
});

test('registration start waits for QR readiness and returns a clickable QR image link', async () => {
  const service = createService();
  const clock = createClock();
  const definitions = definitionsFor(service, { now: clock.now, sleep: clock.sleep, qrWaitMs: 1000, pollMs: 200 });
  const sequence = [
    registration({ state: 'starting', qrSvg: null }),
    registration({ state: 'qr_ready', qrSvg: '<svg></svg>', remainingSeconds: 299 }),
  ];
  let index = 0;
  service.getRegistration = () => {
    service.calls.getRegistration += 1;
    const value = sequence[Math.min(index, sequence.length - 1)];
    index += 1;
    return value;
  };

  const result = await definitions[1].execute({ action: 'start', brand: 'lark' }, {});
  assert.deepEqual(service.calls.startRegistration, [{ brand: 'lark' }]);
  assert.equal(result.ok, true);
  assert.match(result.message, /扫码二维码已就绪/);
  assert.ok(result.message.includes(QR_LINK));
  assert.match(result.message, /约 299 秒后过期/);
  assert.equal(service.calls.getRegistration, 2);
});

test('registration start supports permission updates and explains app_exists', async () => {
  const service = createService();
  const clock = createClock();
  const definitions = definitionsFor(service, { now: clock.now, sleep: clock.sleep, qrWaitMs: 1000, pollMs: 200 });

  service.getRegistration = () => registration({ state: 'succeeded', mode: 'update', colleagueId: 'colleague-1', label: '小同', appId: 'cli_a1', qrSvg: null });
  const updated = await definitions[1].execute({ action: 'start', colleagueId: 'colleague-1', brand: 'feishu' }, {});
  assert.deepEqual(service.calls.startRegistration, [{ colleagueId: 'colleague-1' }]);
  assert.match(updated.message, /已补齐权限并更新同事「小同」/);

  service.getRegistration = () => registration({
    state: 'error',
    qrSvg: null,
    error: { code: 'app_exists', message: '该应用已在同事列表中' },
  });
  const exists = await definitions[1].execute({ action: 'start' }, {});
  assert.match(exists.message, /扫码流程失败/);
  assert.match(exists.message, /传入该同事的 colleagueId 来补齐权限/);

  service.getRegistration = () => registration({
    state: 'error',
    qrSvg: null,
    error: { code: 'access_denied', message: '飞书创建授权被拒绝或取消。' },
  });
  const denied = await definitions[1].execute({ action: 'start' }, {});
  assert.match(denied.message, /重新调用 start/);
});

test('registration start reports a still-generating QR after its bounded wait', async () => {
  const service = createService();
  const clock = createClock();
  const definitions = definitionsFor(service, { now: clock.now, sleep: clock.sleep, qrWaitMs: 600, pollMs: 200 });
  service.getRegistration = () => registration({ state: 'starting', qrSvg: null });
  const result = await definitions[1].execute({ action: 'start' }, {});
  assert.match(result.message, /二维码还在生成中/);
  assert.equal(clock.now(), 600);
});

test('registration status waits for a terminal state and reports timeout without faking success', async () => {
  const service = createService();
  const clock = createClock();
  const definitions = definitionsFor(service, { now: clock.now, sleep: clock.sleep, qrWaitMs: 600, pollMs: 200 });
  const sequence = [
    registration({ state: 'polling' }),
    registration({ state: 'polling' }),
    registration({ state: 'succeeded', colleagueId: 'colleague-9', label: '新同事', appId: 'cli_new', qrSvg: null }),
  ];
  let index = 0;
  service.getRegistration = () => {
    service.calls.getRegistration += 1;
    const value = sequence[Math.min(index, sequence.length - 1)];
    index += 1;
    return value;
  };
  const succeeded = await definitions[1].execute({ action: 'status', waitSeconds: 5 }, {});
  assert.match(succeeded.message, /扫码流程已完成/);
  assert.match(succeeded.message, /colleague-9/);
  assert.match(succeeded.message, /接下来用 colleague_config 的 update 动作/);
  assert.equal(service.calls.getRegistration, 3);

  service.getRegistration = () => registration({ state: 'polling', remainingSeconds: 120 });
  const timedOut = await definitions[1].execute({ action: 'status', waitSeconds: 1 }, {});
  assert.match(timedOut.message, /已等待 1 秒，流程仍未结束/);
  assert.match(timedOut.message, /"state": "polling"/);

  const immediate = await definitions[1].execute({ action: 'status' }, {});
  assert.match(immediate.message, /用户已扫码，等待在飞书中确认/);

  await assert.rejects(() => definitions[1].execute({ action: 'status', waitSeconds: 31 }, {}), /waitSeconds 应为 0 到 30 的整数/);
  await assert.rejects(() => definitions[1].execute({ action: 'status', waitSeconds: 1.5 }, {}), /waitSeconds 应为 0 到 30 的整数/);
});

test('registration cancel and missing-origin fallback produce actionable messages', async () => {
  const service = createService();
  const definitions = definitionsFor(service, { getOrigin: () => '' });
  const [configTool, registerTool] = definitions;

  const ready = await registerTool.execute({ action: 'status' }, {});
  assert.match(ready.message, /当前无法生成二维码图片链接/);
  assert.match(ready.message, /DSH 设置 → AI 同事 → 扫码添加应用/);

  const cancelled = await registerTool.execute({ action: 'cancel' }, {});
  assert.match(cancelled.message, /已取消当前扫码流程/);
  assert.equal(service.calls.cancelRegistration.length, 1);

  await assert.rejects(() => configTool.execute({ action: 'unknown' }, {}), /action 只能是/);
  await assert.rejects(() => registerTool.execute({ action: 'unknown' }, {}), /action 只能是/);
});

test('installConfigTools registers all tools on the tools service and wires managed-agent checks', async () => {
  const service = createService();
  const registered = [];
  const disposers = [];
  const ctx = {
    get() {
      return undefined;
    },
    inject(names, callback) {
      assert.deepEqual(names, ['tools']);
      callback({
        tools: {
          register(definition) {
            registered.push(definition);
            return () => {};
          },
        },
        effect(factory, label) {
          assert.match(label, /^colleague-agent: tool /);
          disposers.push(factory());
        },
      });
    },
  };
  installConfigTools(ctx, service, {
    logger: silentLogger,
    agentRuntime: { isManagedAgent: (agent) => agent?.managed === true },
  });
  assert.deepEqual(registered.map((definition) => definition.name), [...CONFIG_TOOL_NAMES, AGENT_SEND_TOOL_NAME]);
  assert.equal(disposers.length, 3);
  await assert.rejects(
    () => registered[0].execute({ action: 'state' }, { agent: { managed: true } }),
    /飞书同事会话不能读取或修改插件配置/,
  );
  const ok = await registered[0].execute({ action: 'state' }, { agent: { managed: false } });
  assert.equal(ok.ok, true);
  await assert.rejects(
    () => registered[2].execute({ colleague: '小同', chatId: 'feishu:oc_g1', kind: 'text', text: 'hi' }, { agent: { managed: true } }),
    /飞书同事会话不能调用代发工具/,
  );
});

test('colleague_send_message forwards caller-authored content and rejects colleague sessions', async () => {
  const service = createService();
  const definitions = definitionsFor(service, {
    isBlockedAgent: (agent) => agent?.managed === true,
  });
  const sendTool = definitions.find((definition) => definition.name === AGENT_SEND_TOOL_NAME);
  assert.ok(sendTool);
  assert.deepEqual(sendTool.parameters.required, ['colleague', 'chatId', 'kind']);
  const card = { schema: '2.0', body: { elements: [] } };
  const result = await sendTool.execute(
    { colleague: '小同', chatId: 'feishu:oc_g1', kind: 'card', card, idempotencyKey: 'k1' },
    { agent: { id: 'lead-1', managed: false } },
  );
  assert.equal(result.ok, true);
  assert.match(result.message, /已代发：小同/);
  assert.equal(service.calls.sendAsColleague.length, 1);
  assert.deepEqual(service.calls.sendAsColleague[0], {
    colleague: '小同',
    chatId: 'feishu:oc_g1',
    kind: 'card',
    card,
    idempotencyKey: 'k1',
    origin: 'agent:lead-1',
  });
  await assert.rejects(
    () => sendTool.execute(
      { colleague: '小同', chatId: 'feishu:oc_g1', kind: 'text', text: 'hi' },
      { agent: { id: 'colleague-session', managed: true } },
    ),
    /飞书同事会话不能调用代发工具/,
  );
});

test('update accepts allowAgentSend and state exposes it', async () => {
  const service = createService();
  const definitions = definitionsFor(service);
  const stateResult = await definitions[0].execute({ action: 'state' }, {});
  const view = parseMessage(stateResult);
  assert.equal(view.colleagues[0].allowAgentSend, false);
  const result = await definitions[0].execute({ action: 'update', id: 'colleague-1', allowAgentSend: true }, {});
  assert.equal(result.ok, true);
  assert.equal(service.calls.saveColleague.at(-1).allowAgentSend, true);
});

test('update passes per-role models to the service, supports clearing, and state exposes them', async () => {
  const service = createService({
    state: baseState({
      colleagues: [baseColleague({
        models: {
          primary: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
          auxiliary: { provider: 'p2', model: 'm2' },
        },
      })],
    }),
  });
  const [configTool] = definitionsFor(service);
  const stateView = parseMessage(await configTool.execute({ action: 'state' }, {}));
  assert.deepEqual(stateView.colleagues[0].models, {
    primary: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
    auxiliary: { provider: 'p2', model: 'm2' },
  });

  const updated = await configTool.execute({
    action: 'update',
    id: 'colleague-1',
    models: { primary: { provider: 'p3', model: 'm3' }, auxiliary: null },
  }, {});
  assert.equal(updated.ok, true);
  assert.deepEqual(service.calls.saveColleague.at(-1).models, {
    primary: { provider: 'p3', model: 'm3' },
    auxiliary: null,
  });

  const cleared = await configTool.execute({ action: 'update', id: 'colleague-1', models: null }, {});
  assert.equal(cleared.ok, true);
  assert.equal(service.calls.saveColleague.at(-1).models, null);

  const run = (models) => configTool.execute({ action: 'update', id: 'colleague-1', models }, {});
  await assert.rejects(() => run({ unknown: { provider: 'p1', model: 'm1' } }), /models 不支持字段/);
  await assert.rejects(() => run({ primary: { provider: 'p1' } }), /models\.primary 需要提供 provider 和 model/);
  await assert.rejects(() => run({ primary: { provider: 'p1', model: 'm1', extra: true } }), /models\.primary 不支持字段/);
  await assert.rejects(() => run({}), /models 至少需要包含 primary 或 auxiliary/);
  await assert.rejects(() => run('p1/m1'), /models 应为对象或 null/);
});

test('sanitizeConfigState tolerates sparse state payloads', () => {
  const view = sanitizeConfigState({ colleagues: [{ id: 'c1', label: '空配置' }] }, null);
  assert.equal(view.colleagues[0].id, 'c1');
  assert.equal(view.colleagues[0].brand, 'feishu');
  assert.equal(view.colleagues[0].secretConfigured, false);
  assert.equal(view.colleagues[0].connection, 'stopped');
  assert.deepEqual(view.colleagues[0].pendingGroups, []);
  assert.deepEqual(view.dshWorkspaces, []);
  assert.equal(view.loadError, null);
  assert.equal(view.registration.state, 'idle');
});
