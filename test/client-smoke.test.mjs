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
  assert.equal(registeredLocales[0].dicts.zh['qr.open'], '扫码创建机器人');
  assert.equal(registeredLocales[0].dicts.en['qr.open'], 'Create with QR code');
  assert.equal(registeredLocales[0].dicts.zh['qr.updateOpen'], '补齐权限');
  assert.equal(registeredLocales[0].dicts.en['qr.updateOpen'], 'Add permissions');
  assert.match(registeredLocales[0].dicts.zh['qr.updateNote'], /不能删除已有权限/);
  assert.match(registeredLocales[0].dicts.en['qr.updateNote'], /cannot remove existing/);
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
