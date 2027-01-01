import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

test('client entry registers locale dictionaries and the AI colleagues settings section', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(definition) { loaded = definition; } } },
    console,
  }, { filename: 'client.js' });
  assert.equal(loaded.id, 'dsh-colleague-agent');

  const fakeReact = {
    createElement: () => null,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
  };
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react');
    return fakeReact;
  });
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale', 'uiWorkspace', 'sessions']);

  const registeredLocales = [];
  const registeredSlots = [];
  const startSessionCalls = [];
  const ctx = {
    effect(fn) {
      const disposer = fn();
      assert.equal(typeof disposer, 'function');
    },
    locale: {
      register(namespace, dicts) {
        registeredLocales.push({ namespace, dicts });
        return () => {};
      },
      bind(namespace) {
        return (key) => `${namespace}:${key}`;
      },
    },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'settings.section');
        callback();
      },
      register(definition, component) {
        registeredSlots.push({ definition, component });
        return () => {};
      },
    },
    uiWorkspace: {
      startSession(...args) {
        startSessionCalls.push(args);
      },
    },
  };
  plugin.apply(ctx);

  assert.equal(registeredLocales.length, 1);
  assert.equal(registeredLocales[0].namespace, 'colleague-agent');
  assert.equal(registeredLocales[0].dicts.zh.nav, 'AI 同事');
  assert.equal(registeredLocales[0].dicts.en.nav, 'AI colleagues');
  assert.equal(registeredLocales[0].dicts.zh['status.connected'], '已连接');
  assert.equal(registeredLocales[0].dicts.zh['qr.open'], '扫码添加应用');
  assert.equal(registeredLocales[0].dicts.en['qr.open'], 'Add app with QR code');
  assert.match(registeredLocales[0].dicts.zh['qr.intro'], /已有应用或新建应用/);
  assert.match(registeredLocales[0].dicts.zh['qr.errorExists'], /补齐权限/);
  assert.equal(registeredLocales[0].dicts.zh['qr.updateOpen'], '补齐权限');
  assert.equal(registeredLocales[0].dicts.en['qr.updateOpen'], 'Add permissions');
  assert.equal(registeredLocales[0].dicts.zh['aiConfig.button'], 'AI 配置');
  assert.equal(registeredLocales[0].dicts.en['aiConfig.button'], 'AI setup');
  assert.match(registeredLocales[0].dicts.zh['aiConfig.hint'], /直接保存配置/);
  assert.match(registeredLocales[0].dicts.zh['aiConfig.prompt'], /colleague_config/);
  assert.match(registeredLocales[0].dicts.zh['aiConfig.prompt'], /colleague_register_app/);
  assert.match(registeredLocales[0].dicts.zh['aiConfig.prompt'], /不要让我在对话里发送 App Secret/);
  assert.match(registeredLocales[0].dicts.en['aiConfig.prompt'], /Never ask me to send the App Secret/);
  assert.match(registeredLocales[0].dicts.zh['qr.updateNote'], /不能删除已有权限/);
  assert.match(registeredLocales[0].dicts.en['qr.updateNote'], /cannot remove existing/);
  assert.equal(registeredLocales[0].dicts.zh['defaults.title'], '插件默认工作方法（所有同事共用）');
  assert.match(registeredLocales[0].dicts.zh['defaults.hint'], /同事级为准/);
  assert.match(registeredLocales[0].dicts.en['defaults.hint'], /colleague section wins/);
  assert.match(registeredLocales[0].dicts.zh['codingDelegation.hint'], /独立 Git 工作树/);
  assert.match(registeredLocales[0].dicts.en['codingDelegation.hint'], /isolated Git worktree/);
  assert.match(registeredLocales[0].dicts.zh['codingDelegation.noWorktreeService'], /工作树服务/);
  assert.match(registeredLocales[0].dicts.en['codingDelegation.noWorktreeService'], /worktree service/);
  assert.equal(registeredLocales[0].dicts.zh['form.methodology'], '工作方法（可选）');
  assert.match(registeredLocales[0].dicts.zh['form.methodologyHint'], /任何对话者/);
  assert.match(registeredLocales[0].dicts.en['form.methodologyHint'], /every conversation/);
  assert.equal(registeredLocales[0].dicts.zh['recent.direct'], '私聊');
  assert.equal(registeredLocales[0].dicts.en['recent.direct'], 'Private chat');
  assert.deepEqual(
    Object.keys(registeredLocales[0].dicts.zh).sort(),
    Object.keys(registeredLocales[0].dicts.en).sort(),
  );
  assert.equal(registeredSlots.length, 1);
  assert.equal(registeredSlots[0].definition.name, 'settings.section');
  assert.equal(registeredSlots[0].definition.id, 'colleague-agent');
  assert.equal(registeredSlots[0].definition.order, 22);
  assert.equal(registeredSlots[0].definition.label(), 'colleague-agent:nav');
  assert.equal(registeredSlots[0].definition.locale, 'colleague-agent');
  assert.equal(typeof registeredSlots[0].component, 'function');
  const injected = registeredSlots[0].definition.inject();
  assert.equal(typeof injected.startAiConfig, 'function');
  injected.startAiConfig();
  assert.equal(startSessionCalls.length, 1);
  assert.equal(startSessionCalls[0][0], undefined);
  assert.deepEqual(Object.keys(startSessionCalls[0][1]).sort(), ['prompt', 'whenDraftExists']);
  assert.equal(startSessionCalls[0][1].prompt, 'colleague-agent:aiConfig.prompt');
  assert.equal(startSessionCalls[0][1].whenDraftExists, 'append');
});

test('client exposes the coding expert delegation panel and save endpoint', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(source, /function CodingDelegationPanel/);
  assert.match(source, /apiRequest\('\/coding-delegation\/save'/);
  assert.match(source, /h\(CodingDelegationPanel, \{ t, value: state\?\.codingDelegation, reload \}\)/);
  assert.match(source, /codingDelegation\.noWorktreeService/);
  assert.match(source, /codingDelegation\.timeoutLabel/);
  assert.match(source, /fcol-coding-timeout/);
});

test('colleague form exposes Feishu and QQ channel platforms with channel-specific credentials', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(source, /fcol-channel/);
  assert.match(source, /h\('option', \{ value: 'feishu' \}, t\('channel\.feishu'\)\)/);
  assert.match(source, /h\('option', \{ value: 'qq' \}, t\('channel\.qq'\)\)/);
  assert.match(source, /isQq \? \{ qq: \{ appId: cleanAppId \} \} : \{ feishu: \{ brand, appId: cleanAppId \} \}/);
  assert.match(source, /errors\.qqAppId/);
  assert.match(source, /errors\.qqApprovers/);
  assert.match(source, /channel === 'qq' \? \[\] : \[/);
  assert.match(source, /colleague\.channel === 'qq' \? \(colleague\.qq\?\.appId \?\? ''\) : \(colleague\.feishu\?\.appId \?\? ''\)/);
  assert.match(source, /colleague\.channel === 'qq'\s*\n\s*\? h\('button'[^\n]*openQrPanel\(colleague\)[^\n]*qr\.qqUpdateOpen/);
  assert.match(source, /\/qq-registration\/start/);
  assert.match(source, /\/qq-registration\/status/);
  assert.match(source, /\/qq-registration\/cancel/);
  assert.match(source, /const \[qrChannel, setQrChannel\] = useState\('feishu'\)/);
  assert.match(source, /h\('option', \{ value: 'qq' \}, t\('channel\.qq'\)\)\)/);
  assert.match(source, /qr\.qqTitle/);
  assert.match(source, /qr\.qqErrorExists/);
});

test('client polls the host revision and reloads its own module without a page refresh', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  const intervals = [];
  const fetchResponses = [];
  const reloads = [];
  const refreshes = [];
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { loaded = definition; } } },
    console,
    document: { visibilityState: 'visible' },
    fetch: async (url) => {
      assert.equal(url, 'api/colleague-agent/client-revision');
      const payload = fetchResponses.shift();
      return { ok: true, json: async () => payload };
    },
    setInterval: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      intervals.push(timer);
      return timer;
    },
    clearInterval: (timer) => {
      timer.cleared = true;
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  const fakeReact = {
    createElement: () => null,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
  };
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react');
    return fakeReact;
  });
  const disposers = [];
  const modules = { entries: { reload: async (id, rev) => { reloads.push([id, rev]); } } };
  const ctx = {
    get(name) { return name === 'modules' ? modules : undefined; },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
    locale: { register() { return () => {}; }, bind() { return (key) => key; } },
    slots: { inject(name, callback) { callback(); }, register() { return () => {}; } },
    sessions: { async refresh() { refreshes.push('refresh'); } },
  };
  plugin.apply(ctx);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 2000);
  const tick = async (rev, sessionRev) => {
    fetchResponses.push({ rev, sessionRev });
    await intervals[0].fn();
  };
  await tick('rev-1', 1);
  assert.deepEqual(reloads, []);
  assert.deepEqual(refreshes, []);
  await tick('rev-1', 1);
  assert.deepEqual(reloads, []);
  assert.deepEqual(refreshes, []);
  await tick('rev-1', 2);
  assert.deepEqual(refreshes, ['refresh']);
  await tick('rev-2', 2);
  assert.deepEqual(reloads, [['dsh-colleague-agent', 'rev-2']]);
  for (const dispose of disposers) dispose();
  assert.equal(intervals[0].cleared, true);
});

test('settings header renders the AI setup button and closes settings before starting a prefilled session', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(definition) { loaded = definition; } } },
    console,
  }, { filename: 'client.js' });
  const treeReact = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
  };
  const plugin = loaded.factory(() => treeReact);
  let registered;
  const startSessionCalls = [];
  const ctx = {
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') disposer();
    },
    locale: {
      register() { return () => {}; },
      bind() { return (key) => `colleague-agent:${key}`; },
    },
    slots: {
      inject(name, callback) {
        callback();
      },
      register(definition, component) {
        registered = { definition, component };
        return () => {};
      },
    },
    uiWorkspace: {
      startSession(...args) {
        startSessionCalls.push(args);
      },
    },
  };
  plugin.apply(ctx);
  const injected = registered.definition.inject();
  const order = [];
  const tree = registered.component({
    ...injected,
    close: () => { order.push('close'); },
  });

  const buttons = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'button') buttons.push(node);
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child);
  };
  visit(tree);
  const aiButton = buttons.find((button) => button.children.includes('colleague-agent:aiConfig.button'));
  assert.ok(aiButton, 'AI setup button should be rendered in the settings header');
  assert.equal(aiButton.props.title, 'colleague-agent:aiConfig.hint');

  aiButton.props.onClick();
  assert.deepEqual(order, ['close']);
  assert.equal(startSessionCalls.length, 1);
  assert.equal(startSessionCalls[0][0], undefined);
  assert.equal(startSessionCalls[0][1].prompt, 'colleague-agent:aiConfig.prompt');
  assert.equal(startSessionCalls[0][1].whenDraftExists, 'append');
});

test('client refreshes the sidebar session list when the window returns or gains focus', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  let fakeNow = 1_000_000;
  class FakeDate extends Date {
    static now() { return fakeNow; }
  }
  const documentListeners = new Map();
  const windowListeners = new Map();
  const refreshes = [];
  const sandbox = {
    window: {
      __ModuleLoader__: { load(definition) { loaded = definition; } },
      addEventListener(name, fn) { windowListeners.set(name, fn); },
      removeEventListener(name, fn) { if (windowListeners.get(name) === fn) windowListeners.delete(name); },
    },
    document: {
      visibilityState: 'hidden',
      addEventListener(name, fn) { documentListeners.set(name, fn); },
      removeEventListener(name, fn) { if (documentListeners.get(name) === fn) documentListeners.delete(name); },
    },
    Date: FakeDate,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  const fakeReact = {
    createElement: () => null,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
  };
  const plugin = loaded.factory(() => fakeReact);
  const disposers = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    locale: { register() { return () => {}; }, bind() { return (key) => key; } },
    slots: { inject(name, callback) { callback(); }, register() { return () => {}; } },
    sessions: { async refresh() { refreshes.push('refresh'); } },
  };
  plugin.apply(ctx);
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  documentListeners.get('visibilitychange')();
  assert.deepEqual(refreshes, []);
  sandbox.document.visibilityState = 'visible';
  documentListeners.get('visibilitychange')();
  await flush();
  assert.deepEqual(refreshes, ['refresh']);

  fakeNow += 2000;
  windowListeners.get('focus')();
  await flush();
  assert.deepEqual(refreshes, ['refresh', 'refresh']);

  fakeNow += 200;
  windowListeners.get('focus')();
  await flush();
  assert.deepEqual(refreshes, ['refresh', 'refresh']);

  for (const dispose of disposers) dispose();
  assert.equal(documentListeners.size, 0);
  assert.equal(windowListeners.size, 0);
});
