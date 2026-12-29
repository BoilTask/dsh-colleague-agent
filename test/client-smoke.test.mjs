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
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale']);

  const registeredLocales = [];
  const registeredSlots = [];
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
  assert.match(registeredLocales[0].dicts.zh['qr.updateNote'], /不能删除已有权限/);
  assert.match(registeredLocales[0].dicts.en['qr.updateNote'], /cannot remove existing/);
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
});

test('client polls the host revision and reloads its own module without a page refresh', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  const intervals = [];
  const fetchResponses = [];
  const reloads = [];
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { loaded = definition; } } },
    console,
    document: { visibilityState: 'visible' },
    fetch: async (url) => {
      assert.equal(url, 'api/colleague-agent/client-revision');
      const rev = fetchResponses.shift();
      return { ok: true, json: async () => ({ rev }) };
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
  };
  plugin.apply(ctx);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 2000);
  const tick = async (rev) => {
    fetchResponses.push(rev);
    await intervals[0].fn();
  };
  await tick('rev-1');
  assert.deepEqual(reloads, []);
  await tick('rev-1');
  assert.deepEqual(reloads, []);
  await tick('rev-2');
  assert.deepEqual(reloads, [['dsh-colleague-agent', 'rev-2']]);
  for (const dispose of disposers) dispose();
  assert.equal(intervals[0].cleared, true);
});
