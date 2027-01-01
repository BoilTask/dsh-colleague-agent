import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConfigValidationError,
  mergeColleaguePatch,
  normalizeColleague,
} from '../src/shared/config.js';
import { DirectLlm } from '../src/host/llm-client.js';
import {
  ModelCatalog,
  ModelSelectionError,
  resolveAuxiliaryModelState,
  resolveLivePrimarySelection,
  resolvePrimaryModelState,
  resolvePrimarySwitch,
  selectionFromChatState,
  validateColleagueModels,
  validateModelSelection,
} from '../src/host/model-selection.js';

function baseColleague(overrides = {}) {
  return {
    id: 'xiaotong',
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_abc123' },
    workspace: 'C:/dsh-colleagues/xiaotong',
    groups: { allow: ['feishu:oc_group1'] },
    approvals: { whitelist: ['ou_user1'] },
    ...overrides,
  };
}

function modelInfo(provider, model, efforts = ['off', 'low', 'high'], defaultEffort = 'high') {
  return {
    provider,
    id: model,
    name: model,
    reasoning: {
      efforts: efforts.map((id) => ({ id, name: id.toUpperCase() })),
      defaultEffort,
    },
  };
}

function fakeCatalogLlm({ infos = {}, providers = ['p1', 'p2'], models = {}, listModelsError = null } = {}) {
  const calls = [];
  return {
    calls,
    async listProviders() {
      calls.push(['listProviders']);
      return providers.map((id) => ({ id, displayName: `Provider ${id}` }));
    },
    async listModels(provider) {
      calls.push(['listModels', provider]);
      if (listModelsError?.[provider]) throw new Error(listModelsError[provider]);
      return (models[provider] ?? []).map((id) => ({ id, name: `Model ${id}` }));
    },
    async resolveModelInfo(provider, model) {
      calls.push(['resolveModelInfo', provider, model]);
      const info = infos[`${provider}/${model}`];
      if (!info) throw new Error('missing model info');
      return info;
    },
  };
}

function fakeStreamLlm(infos = {}, providers = ['p1', 'p2']) {
  const calls = [];
  return {
    calls,
    async listProviders() {
      return providers.map((id) => ({ id }));
    },
    async resolveModelInfo(provider, model) {
      calls.push(['resolveModelInfo', provider, model]);
      const info = infos[`${provider}/${model}`];
      if (!info) throw new Error('missing model info');
      return info;
    },
    stream(options) {
      calls.push(['stream', options]);
      return (async function* generate() {
        yield { type: 'text-delta', text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

test('config normalizes per-role models, merges roles and clears with null', () => {
  const colleague = normalizeColleague(baseColleague({
    models: {
      primary: { provider: ' p1 ', model: ' m1 ', reasoningEffort: ' high ' },
      auxiliary: { provider: 'p2', model: 'm2' },
    },
  }));
  assert.deepEqual(colleague.models, {
    primary: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
    auxiliary: { provider: 'p2', model: 'm2' },
  });
  assert.throws(() => normalizeColleague(baseColleague({ models: [] })), /models/);
  assert.throws(() => normalizeColleague(baseColleague({
    models: { primary: { provider: 'p1', model: 'm1', extra: true } },
  })), /models\.primary/);
  assert.throws(() => normalizeColleague(baseColleague({
    models: { auxiliary: { provider: '', model: 'm2' } },
  })), /models\.auxiliary\.provider/);
  assert.throws(() => normalizeColleague(baseColleague({
    models: { primary: { provider: 'p1', model: 'm1', reasoningEffort: 3 } },
  })), /models\.primary\.reasoningEffort/);

  const mergedPrimary = mergeColleaguePatch(colleague, {
    models: { primary: { provider: 'p3', model: 'm3' } },
  });
  assert.deepEqual(mergedPrimary.models, {
    primary: { provider: 'p3', model: 'm3' },
    auxiliary: { provider: 'p2', model: 'm2' },
  });
  const mergedClearAux = mergeColleaguePatch(mergedPrimary, { models: { auxiliary: null } });
  assert.deepEqual(mergedClearAux.models, { primary: { provider: 'p3', model: 'm3' } });
  const mergedClearAll = mergeColleaguePatch(mergedClearAux, { models: null });
  assert.equal('models' in mergedClearAll, false);
  const mergedEmpty = mergeColleaguePatch(mergedClearAux, { models: {} });
  assert.deepEqual(mergedEmpty.models, { primary: { provider: 'p3', model: 'm3' } });
  assert.throws(() => normalizeColleague(baseColleague({ models: { other: {} } })), ConfigValidationError);
});

test('primary and auxiliary state resolution follows override, colleague default and global default', () => {
  const globalDefault = { provider: 'g1', model: 'gm1', reasoningEffort: 'high' };
  const colleagueDefault = { provider: 'p1', model: 'm1', reasoningEffort: 'low' };
  const override = { followingDefault: false, provider: 'p2', model: 'm2', reasoningEffort: 'off' };

  assert.deepEqual(resolvePrimaryModelState({ state: override, colleagueDefault, globalDefault }), {
    selection: { provider: 'p2', model: 'm2', reasoningEffort: 'off' }, source: 'override', following: false,
  });
  assert.deepEqual(resolvePrimaryModelState({ state: { followingDefault: true }, colleagueDefault, globalDefault }), {
    selection: colleagueDefault, source: 'colleague', following: true,
  });
  assert.deepEqual(resolvePrimaryModelState({ state: { followingDefault: true }, colleagueDefault: null, globalDefault }), {
    selection: globalDefault, source: 'global', following: true,
  });
  assert.deepEqual(resolvePrimaryModelState({ state: null, colleagueDefault: null, globalDefault }), {
    selection: null, source: 'unset', following: false,
  });
  assert.deepEqual(resolvePrimaryModelState({
    state: { followingDefault: false, provider: '', model: 'm' }, colleagueDefault: null, globalDefault,
  }), { selection: null, source: 'unset', following: false });
  assert.deepEqual(selectionFromChatState(override), {
    provider: 'p2', model: 'm2', reasoningEffort: 'off',
  });
  assert.equal(selectionFromChatState({ followingDefault: true, provider: 'p2', model: 'm2' }), null);

  assert.deepEqual(resolveAuxiliaryModelState({ state: override, colleagueDefault }), {
    selection: { provider: 'p2', model: 'm2', reasoningEffort: 'off' }, source: 'override',
  });
  assert.deepEqual(resolveAuxiliaryModelState({ state: null, colleagueDefault }), {
    selection: colleagueDefault, source: 'colleague',
  });
  assert.deepEqual(resolveAuxiliaryModelState({ state: null, colleagueDefault: null }), {
    selection: null, source: 'unset',
  });
});

test('primary switch inherits a supported effort, drops an unsupported one and validates explicit efforts', async () => {
  const llm = fakeCatalogLlm({
    infos: {
      'p1/m1': modelInfo('p1', 'm1', ['off', 'low', 'high']),
      'p2/m2': modelInfo('p2', 'm2', ['off', 'high']),
      'p3/m3': modelInfo('p3', 'm3', [], 'none'),
    },
    providers: ['p1', 'p2', 'p3'],
  });
  assert.deepEqual(await resolvePrimarySwitch(llm, { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, {
    provider: 'p2', model: 'm2',
  }), { provider: 'p2', model: 'm2', reasoningEffort: 'high' });
  assert.deepEqual(await resolvePrimarySwitch(llm, { provider: 'p1', model: 'm1', reasoningEffort: 'low' }, {
    provider: 'p2', model: 'm2',
  }), { provider: 'p2', model: 'm2' });
  assert.deepEqual(await resolvePrimarySwitch(llm, { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, {
    provider: 'p2', model: 'm2', reasoningEffort: 'off',
  }), { provider: 'p2', model: 'm2', reasoningEffort: 'off' });
  await assert.rejects(
    () => resolvePrimarySwitch(llm, null, { provider: 'p2', model: 'm2', reasoningEffort: 'low' }),
    (error) => error instanceof ModelSelectionError && /可选：off、high/.test(error.message),
  );
  await assert.rejects(
    () => validateModelSelection(llm, { provider: 'p3', model: 'm3', reasoningEffort: 'off' }, { role: 'primary' }),
    /主模型不支持思考等级设置/,
  );
});

test('colleague model validation skips unchanged roles and rejects unknown providers', async () => {
  const llm = fakeCatalogLlm({
    infos: { 'p1/m1': modelInfo('p1', 'm1'), 'p2/m2': modelInfo('p2', 'm2') },
  });
  const previous = {
    primary: { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
    auxiliary: { provider: 'p1', model: 'm1' },
  };
  const unchanged = await validateColleagueModels(llm, previous, previous);
  assert.deepEqual(unchanged, previous);
  assert.equal(llm.calls.length, 0);

  const changed = await validateColleagueModels(llm, {
    ...previous,
    auxiliary: { provider: 'p2', model: 'm2' },
  }, previous);
  assert.deepEqual(changed, {
    primary: previous.primary,
    auxiliary: { provider: 'p2', model: 'm2' },
  });
  assert.deepEqual(llm.calls, [['listProviders'], ['resolveModelInfo', 'p2', 'm2']]);
  await assert.rejects(
    () => validateColleagueModels(llm, { primary: { provider: 'missing', model: 'm' } }, null),
    /模型提供方不存在或未启用：missing/,
  );
});

test('ModelCatalog builds provider models and efforts with cache, refresh and partial failures', async () => {
  const llm = fakeCatalogLlm({
    infos: {
      'p1/m1': modelInfo('p1', 'm1', ['off', 'high'], 'high'),
      'p2/m2': modelInfo('p2', 'm2', ['low'], 'low'),
    },
    models: { p1: ['m1'], p2: ['m2'] },
  });
  let clock = 1000;
  const warnings = [];
  const catalog = new ModelCatalog({
    llm,
    ttlMs: 100,
    now: () => clock,
    logger: { warn(message) { warnings.push(message); } },
  });
  const first = await catalog.getCatalog();
  assert.deepEqual(first, {
    fetchedAt: 1000,
    providers: [
      {
        provider: 'p1',
        name: 'Provider p1',
        models: [{ id: 'm1', name: 'Model m1', efforts: [{ id: 'off', name: 'OFF' }, { id: 'high', name: 'HIGH' }], defaultEffort: 'high' }],
      },
      {
        provider: 'p2',
        name: 'Provider p2',
        models: [{ id: 'm2', name: 'Model m2', efforts: [{ id: 'low', name: 'LOW' }], defaultEffort: 'low' }],
      },
    ],
  });
  const cached = await catalog.getCatalog();
  assert.equal(cached, first);
  assert.equal(llm.calls.filter(([name]) => name === 'listProviders').length, 1);

  clock = 1200;
  const refreshed = await catalog.getCatalog();
  assert.equal(llm.calls.filter(([name]) => name === 'listProviders').length, 2);
  assert.equal(refreshed.fetchedAt, 1200);

  const partial = new ModelCatalog({
    llm: fakeCatalogLlm({
      providers: ['p1', 'p2'],
      models: { p1: ['m1'], p2: ['m2'] },
      infos: { 'p1/m1': modelInfo('p1', 'm1') },
      listModelsError: { p2: 'provider down' },
    }),
    logger: { warn(message) { warnings.push(message); } },
  });
  const partialCatalog = await partial.getCatalog();
  assert.equal(partialCatalog.providers[0].models[0].id, 'm1');
  assert.equal(partialCatalog.providers[1].models.length, 0);
  assert.match(partialCatalog.providers[1].error, /provider down/);

  let fail = false;
  const flakyLlm = fakeCatalogLlm({ infos: { 'p1/m1': modelInfo('p1', 'm1') }, models: { p1: ['m1'] } });
  const flaky = new ModelCatalog({ llm: flakyLlm, ttlMs: 1, now: () => clock, logger: { warn(message) { warnings.push(message); } } });
  await flaky.getCatalog();
  flakyLlm.listProviders = async () => { if (fail) throw new Error('catalog unavailable'); return [{ id: 'p1' }]; };
  fail = true;
  clock = 5000;
  const stale = await flaky.getCatalog();
  assert.equal(stale.providers[0].models[0].id, 'm1');
  assert.equal(stale.error, 'catalog unavailable');
});

test('DirectLlm resolves auxiliary selection from explicit config, shared slot and primary fallback', async () => {
  const infos = {
    'p1/m1': modelInfo('p1', 'm1', ['off', 'high'], 'high'),
    'p2/m2': modelInfo('p2', 'm2', ['low', 'high'], 'high'),
    'p7/m7': modelInfo('p7', 'm7', ['low', 'high'], 'high'),
  };
  const defaultSelection = { provider: 'p1', model: 'm1', reasoningEffort: 'high' };
  const defaultModel = { currentSelection: () => defaultSelection };

  const explicitLlm = fakeStreamLlm(infos);
  const explicit = new DirectLlm({
    llm: explicitLlm,
    defaultModel,
    resolveAuxiliary: () => ({ provider: 'p2', model: 'm2' }),
  });
  assert.equal(await explicit.complete({ prompt: 'x', lightweight: true }), 'ok');
  assert.deepEqual(explicitLlm.calls.at(-1)[1].provider, 'p2');
  assert.equal(explicitLlm.calls.at(-1)[1].reasoningEffort, 'low');

  const explicitEffortLlm = fakeStreamLlm(infos);
  const explicitEffort = new DirectLlm({
    llm: explicitEffortLlm,
    defaultModel,
    resolveAuxiliary: () => ({ provider: 'p2', model: 'm2', reasoningEffort: 'high' }),
  });
  await explicitEffort.complete({ prompt: 'x', lightweight: true });
  assert.equal(explicitEffortLlm.calls.at(-1)[1].reasoningEffort, 'high');

  const fallbackLlm = fakeStreamLlm(infos);
  const fallback = new DirectLlm({ llm: fallbackLlm, defaultModel });
  await fallback.complete({ prompt: 'x', lightweight: true });
  assert.equal(fallbackLlm.calls.at(-1)[1].provider, 'p1');
  assert.equal(fallbackLlm.calls.at(-1)[1].reasoningEffort, 'off');

  const slotLlm = fakeStreamLlm(infos);
  class AuxiliaryService {
    static bindSlot() {
      return {
        async resolve() {
          return {
            route: { provider: 'p7', model: 'm7' },
            configure() { return { reasoningEffort: 'low' }; },
          };
        },
      };
    }
  }
  const slot = new DirectLlm({
    llm: slotLlm,
    defaultModel,
    rootCtx: { get: (name) => (name === 'auxiliaryModel' ? new AuxiliaryService() : undefined) },
  });
  await slot.complete({ prompt: 'x', lightweight: true });
  assert.equal(slotLlm.calls.at(-1)[1].provider, 'p7');
  assert.equal(slotLlm.calls.at(-1)[1].reasoningEffort, 'low');
  slot.dispose();
});

test('resolveLivePrimarySelection reads the recorded model of a loaded session for the active workspace', () => {
  const sessions = new Map([
    ['colleague-1:feishu:oc_g1:ws-1', 'session-1'],
    ['colleague-1:feishu:oc_g1:ws-1:thread:feishu:thread-1', 'session-2'],
    ['colleague-1:feishu:oc_g1', 'session-legacy'],
  ]);
  const workspaces = new Map([
    ['colleague-1:feishu:oc_g1', { workspaceId: 'ws-1', configBinding: 'chat' }],
    ['colleague-1:feishu:oc_g1:thread:feishu:thread-1', { workspaceId: 'ws-1', configBinding: 'chat' }],
  ]);
  const agents = {
    calls: [],
    get(id) {
      this.calls.push(id);
      if (id === 'session-1') return { model: { current: () => ({ provider: 'p2', model: 'm2', reasoningEffort: 'high' }) } };
      if (id === 'session-2') return { model: { current: () => ({ provider: 'p3', model: 'm3' }) } };
      if (id === 'session-legacy') return { model: { current: () => ({ provider: 'p4', model: 'm4' }) } };
      return null;
    },
  };
  const store = {
    getChatWorkspace(chatKey) { return workspaces.get(chatKey) ?? null; },
    getAgentSession(sessionKey) { return sessions.get(sessionKey) ?? null; },
  };
  assert.deepEqual(resolveLivePrimarySelection({
    agents, store, colleagueId: 'colleague-1', chatId: 'feishu:oc_g1',
  }), { provider: 'p2', model: 'm2', reasoningEffort: 'high' });
  assert.deepEqual(resolveLivePrimarySelection({
    agents, store, colleagueId: 'colleague-1', chatId: 'feishu:oc_g1', threadKey: 'thread-1',
  }), { provider: 'p3', model: 'm3' });
  workspaces.delete('colleague-1:feishu:oc_g1');
  assert.deepEqual(resolveLivePrimarySelection({
    agents, store, colleagueId: 'colleague-1', chatId: 'feishu:oc_g1',
  }), { provider: 'p4', model: 'm4' });
  assert.equal(resolveLivePrimarySelection({
    agents, store, colleagueId: 'colleague-1', chatId: 'feishu:oc_unknown',
  }), null);
  assert.equal(resolveLivePrimarySelection({
    agents: null, store, colleagueId: 'colleague-1', chatId: 'feishu:oc_g1',
  }), null);
});
