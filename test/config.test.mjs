import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appSecretRefVersion,
  ConfigValidationError,
  channelCredentials,
  generateColleagueId,
  makeAppSecretRef,
  makeQqAppSecretRef,
  mergeColleaguePatch,
  nextAppSecretRef,
  nextQqAppSecretRef,
  normalizeColleague,
  normalizeConfig,
  qqAppSecretRefVersion,
} from '../src/shared/config.js';
import { ConfigStore } from '../src/host/config-store.js';
import { CredentialStore } from '../src/host/credentials.js';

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

test('normalizeColleague trims values, deduplicates lists and fills defaults', () => {
  const colleague = normalizeColleague(baseColleague({
    label: '  小同  ',
    groups: { allow: [' feishu:oc_group1 ', 'feishu:oc_group1', 'feishu:oc_group2'] },
    replyGuard: { debounceMs: 3000 },
    diagnosticEcho: true,
  }));
  assert.equal(colleague.label, '小同');
  assert.equal(colleague.enabled, true);
  assert.equal(colleague.feishu.brand, 'feishu');
  assert.equal(colleague.feishu.appSecretRef, 'DSH_COLLEAGUE_XIAOTONG_APP_SECRET');
  assert.deepEqual(colleague.groups.allow, ['feishu:oc_group1', 'feishu:oc_group2']);
  assert.deepEqual(colleague.approvals.whitelist, ['ou_user1']);
  assert.deepEqual(colleague.replyGuard, { debounceMs: 3000, minIntervalMs: 30000 });
  assert.deepEqual(colleague.context, { initialBackfill: 100, historyMode: 'on-demand', originalRetentionDays: 30 });
  assert.equal(colleague.diagnosticEcho, true);
  assert.equal(colleague.persona, '');
  assert.equal(colleague.methodology, '');
  assert.equal(colleague.groups.requireAddedByToEnable, true);
});

test('normalizeColleague accepts and trims methodology, rejects invalid values and keeps it across patches', () => {
  const colleague = normalizeColleague(baseColleague({
    methodology: '  先给结论。\n遇到评审先加载技能。  ',
  }));
  assert.equal(colleague.methodology, '先给结论。\n遇到评审先加载技能。');
  assert.throws(() => normalizeColleague(baseColleague({ methodology: 123 })), /methodology/);
  assert.throws(() => normalizeColleague(baseColleague({ methodology: 'x'.repeat(12001) })), /methodology/);
  const merged = mergeColleaguePatch(colleague, { persona: '新的人设' });
  assert.equal(normalizeColleague(merged).methodology, colleague.methodology);
});

test('normalizeColleague keeps requireAddedByToEnable off and rejects non-boolean values', () => {
  const disabled = normalizeColleague(baseColleague({
    groups: { allow: ['feishu:oc_group1'], requireAddedByToEnable: false },
  }));
  assert.equal(disabled.groups.requireAddedByToEnable, false);
  assert.throws(
    () => normalizeColleague(baseColleague({ groups: { allow: ['feishu:oc_group1'], requireAddedByToEnable: 'no' } })),
    /groups\.requireAddedByToEnable/,
  );
  const merged = mergeColleaguePatch(disabled, { groups: { allow: ['feishu:oc_group1', 'feishu:oc_group2'] } });
  assert.equal(normalizeColleague(merged).groups.requireAddedByToEnable, false);
});

test('normalizeColleague defaults allowAgentSend off and keeps explicit enabling across patches', () => {
  const off = normalizeColleague(baseColleague());
  assert.equal(off.allowAgentSend, false);
  const on = normalizeColleague(baseColleague({ allowAgentSend: true }));
  assert.equal(on.allowAgentSend, true);
  assert.throws(() => normalizeColleague(baseColleague({ allowAgentSend: 'yes' })), /allowAgentSend/);
  const merged = mergeColleaguePatch(on, { persona: '新的人设' });
  assert.equal(normalizeColleague(merged).allowAgentSend, true);
});

test('normalizeColleague applies the default workspace and never trusts a supplied secret ref', () => {
  const raw = baseColleague({ feishu: { appId: 'cli_abc123', appSecretRef: 'OTHER_SECRET' } });
  delete raw.workspace;
  const colleague = normalizeColleague(raw, { defaultWorkspace: (id) => `C:/colleagues/${id}` });
  assert.equal(colleague.workspace, 'C:/colleagues/xiaotong');
  assert.equal(colleague.feishu.appSecretRef, 'DSH_COLLEAGUE_XIAOTONG_APP_SECRET');
});

test('normalizeColleague rejects malformed values with a field-specific error', () => {
  assert.throws(() => normalizeColleague(baseColleague({ label: '   ' })), (error) => {
    assert.ok(error instanceof ConfigValidationError);
    assert.equal(error.field, 'label');
    return true;
  });
  assert.throws(() => normalizeColleague(baseColleague({ feishu: { appId: 'not-an-app-id' } })), /feishu\.appId/);
  assert.throws(() => normalizeColleague(baseColleague({ feishu: { brand: 'slack', appId: 'cli_abc123' } })), /feishu\.brand/);
  assert.throws(() => normalizeColleague(baseColleague({ groups: { allow: ['not-a-chat'] } })), /groups\.allow/);
  assert.throws(() => normalizeColleague(baseColleague({ approvals: { whitelist: ['alice'] } })), /approvals\.whitelist/);
  assert.throws(() => normalizeColleague(baseColleague({ workspace: 'relative/path' })), /workspace/);
  assert.throws(() => normalizeColleague(baseColleague({ context: { initialBackfill: 101 } })), /context\.initialBackfill/);
  assert.throws(() => normalizeColleague(baseColleague({ context: { historyMode: 'time-window' } })), /context\.historyMode/);
  assert.equal(normalizeColleague(baseColleague({ context: { originalRetentionDays: 7 } })).context.originalRetentionDays, 7);
  assert.throws(() => normalizeColleague(baseColleague({ context: { originalRetentionDays: 0 } })), /context\.originalRetentionDays/);
  assert.throws(() => normalizeColleague(baseColleague({ context: { originalRetentionDays: 366 } })), /context\.originalRetentionDays/);
  assert.throws(() => normalizeColleague(baseColleague({ replyGuard: { minIntervalMs: -1 } })), /replyGuard\.minIntervalMs/);
  assert.throws(() => normalizeColleague(baseColleague({ diagnosticEcho: 'yes' })), /diagnosticEcho/);
});

test('normalizeColleague supports DSH workspace binding and switchable workspaces', () => {
  const colleague = normalizeColleague(baseColleague({
    workspaceId: ' ws-ss ',
    switchableWorkspaceIds: ['ws-ss', 'ws-b', 'ws-b'],
  }));
  assert.equal(colleague.workspaceId, 'ws-ss');
  assert.deepEqual(colleague.switchableWorkspaceIds, ['ws-b']);
});

test('legacy path mode keeps switchable workspaces, and invalid workspace ids are rejected', () => {
  const legacy = normalizeColleague(baseColleague({
    switchableWorkspaceIds: ['ws-b'],
  }));
  assert.equal(legacy.workspaceId, '');
  assert.deepEqual(legacy.switchableWorkspaceIds, ['ws-b']);
  assert.throws(() => normalizeColleague(baseColleague({ workspaceId: 'bad id' })), /workspaceId/);
  assert.throws(() => normalizeColleague(baseColleague({ switchableWorkspaceIds: ['bad id'] })), /switchableWorkspaceIds/);
});

test('legacy group workspace overrides are ignored when normalizing', () => {
  const colleague = normalizeColleague(baseColleague({
    groups: { allow: ['feishu:oc_group1'], workspaceOverrides: { 'feishu:oc_group1': 'ws-b', 'feishu:oc_stale': 'ws-c' } },
  }));
  assert.deepEqual(colleague.groups.allow, ['feishu:oc_group1']);
  assert.equal(colleague.groups.workspaceOverrides, undefined);
});

test('makeAppSecretRef and generateColleagueId produce usable identifiers', () => {
  assert.equal(makeAppSecretRef('colleague-abc'), 'DSH_COLLEAGUE_COLLEAGUE_ABC_APP_SECRET');
  assert.throws(() => makeAppSecretRef('Bad Id'), /id/);
  const existing = ['colleague-aaa'];
  const id = generateColleagueId(existing);
  assert.match(id, /^[a-z0-9][a-z0-9-]{0,31}$/);
  assert.equal(existing.includes(id), false);
});

test('versioned app secret refs are kept only for the same colleague', () => {
  const base = 'DSH_COLLEAGUE_XIAOTONG_APP_SECRET';
  assert.equal(appSecretRefVersion('xiaotong', base), 1);
  assert.equal(appSecretRefVersion('xiaotong', `${base}:v2`), 2);
  assert.equal(appSecretRefVersion('xiaotong', `${base}:v0`), null);
  assert.equal(appSecretRefVersion('xiaotong', `${base}:v01`), null);
  assert.equal(appSecretRefVersion('xiaotong', 'OTHER_SECRET'), null);
  assert.equal(appSecretRefVersion('other', `${base}:v2`), null);
  assert.equal(nextAppSecretRef('xiaotong', base), `${base}:v2`);
  assert.equal(nextAppSecretRef('xiaotong', `${base}:v2`), `${base}:v3`);
  assert.equal(nextAppSecretRef('xiaotong', 'OTHER_SECRET'), `${base}:v2`);

  const kept = normalizeColleague(baseColleague({ feishu: { appId: 'cli_abc123', appSecretRef: `${base}:v2` } }));
  assert.equal(kept.feishu.appSecretRef, `${base}:v2`);
  const foreign = normalizeColleague(baseColleague({ feishu: { appId: 'cli_abc123', appSecretRef: 'DSH_COLLEAGUE_OTHER_APP_SECRET:v2' } }));
  assert.equal(foreign.feishu.appSecretRef, base);
  const merged = mergeColleaguePatch(kept, { persona: '新的人设' });
  assert.equal(normalizeColleague(merged).feishu.appSecretRef, `${base}:v2`, '保存其他配置不应回退到旧引用');
});

test('QQ app secret refs are namespaced separately from Feishu and channelCredentials unifies both', () => {
  const base = makeQqAppSecretRef('xiaotong');
  assert.equal(base, 'DSH_COLLEAGUE_XIAOTONG_QQ_APP_SECRET');
  assert.notEqual(base, makeAppSecretRef('xiaotong'));
  assert.throws(() => makeQqAppSecretRef('Bad Id'), /id/);
  assert.equal(qqAppSecretRefVersion('xiaotong', base), 1);
  assert.equal(qqAppSecretRefVersion('xiaotong', `${base}:v2`), 2);
  assert.equal(qqAppSecretRefVersion('xiaotong', makeAppSecretRef('xiaotong')), null);
  assert.equal(nextQqAppSecretRef('xiaotong', base), `${base}:v2`);
  assert.equal(nextQqAppSecretRef('xiaotong', 'OTHER_SECRET'), `${base}:v2`);

  assert.deepEqual(channelCredentials({
    channel: 'feishu',
    feishu: { brand: 'lark', appId: 'cli_abc123', appSecretRef: 'REF' },
  }), { channel: 'feishu', appId: 'cli_abc123', appSecretRef: 'REF', brand: 'lark' });
  assert.deepEqual(channelCredentials({
    channel: 'qq',
    qq: { appId: '190000001', appSecretRef: base },
  }), { channel: 'qq', appId: '190000001', appSecretRef: base, brand: 'qq' });
  assert.equal(channelCredentials({}).appId, '');
});

test('mergeColleaguePatch preserves identity and nested settings while allowing partial updates', () => {
  const current = normalizeColleague(baseColleague({ replyGuard: { debounceMs: 3000 } }));
  const merged = mergeColleaguePatch(current, { id: 'ignored', enabled: false, replyGuard: { minIntervalMs: 45000 } });
  const next = normalizeColleague(merged);
  assert.equal(next.id, 'xiaotong');
  assert.equal(next.enabled, false);
  assert.deepEqual(next.replyGuard, { debounceMs: 3000, minIntervalMs: 45000 });
  const legacy = normalizeColleague(baseColleague({ replyGuard: { debounceMs: 2000, maxAutoPerHour: 6 } }));
  assert.deepEqual(legacy.replyGuard, { debounceMs: 2000, minIntervalMs: 30000 });
  assert.deepEqual(next.groups.allow, ['feishu:oc_group1']);
});

test('normalizeConfig rejects duplicate colleague ids and reports the failing entry', () => {
  const config = normalizeConfig({ version: 1, colleagues: [baseColleague(), baseColleague({ id: 'xiaolan', label: '小蓝' })] });
  assert.equal(config.colleagues.length, 2);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [baseColleague(), baseColleague()] }), /colleagues\[1\]\.id/);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [baseColleague({ label: '' })] }), /colleagues\[0\]\.label/);
  assert.throws(() => normalizeConfig({ version: 2, colleagues: [] }), /version/);
  assert.deepEqual(normalizeConfig(undefined), { version: 1, colleagues: [] });
});

test('ConfigStore persists normalized config, keeps default workspace and backs up corrupt files', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-config-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new ConfigStore({ dataDir, defaultWorkspace: (id) => `C:/colleagues/${id}` });
  await store.load();
  assert.deepEqual(store.snapshot().colleagues, []);

  const raw = baseColleague();
  delete raw.workspace;
  await store.upsertColleague(raw);
  const saved = store.findColleague('xiaotong');
  assert.equal(saved.workspace, 'C:/colleagues/xiaotong');
  const persisted = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(persisted.colleagues[0].feishu.appSecretRef, 'DSH_COLLEAGUE_XIAOTONG_APP_SECRET');
  assert.equal(JSON.stringify(persisted).includes('appSecret"'), false);

  await store.upsertColleague({ ...saved, label: '小同改' });
  assert.equal(store.findColleague('xiaotong').label, '小同改');
  assert.equal(await store.removeColleague('missing'), false);
  assert.equal(await store.removeColleague('xiaotong'), true);
  assert.deepEqual(store.snapshot().colleagues, []);

  const brokenDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-config-broken-'));
  t.after(() => rm(brokenDir, { recursive: true, force: true }));
  await writeFile(path.join(brokenDir, 'config.json'), '{not json', 'utf8');
  const broken = new ConfigStore({ dataDir: brokenDir });
  await broken.load();
  assert.ok(broken.loadError);
  assert.match(broken.loadError.message, /备份/);
  assert.ok(broken.loadError.backupPath);
  assert.equal(await readFile(broken.loadError.backupPath, 'utf8'), '{not json');
  assert.deepEqual(broken.snapshot().colleagues, []);
  const rewritten = JSON.parse(await readFile(path.join(brokenDir, 'config.json'), 'utf8'));
  assert.deepEqual(rewritten, { version: 1, colleagues: [] });
});

test('CredentialStore stores, describes and removes secrets without exposing them', async () => {
  const entries = new Map();
  const provider = {
    async resolve(ref) { return entries.has(ref) ? { value: entries.get(ref), source: 'stored' } : undefined; },
    async describe(ref) { return entries.has(ref) ? { configured: true, source: 'stored', writable: true, masked: '****' } : { configured: false, writable: true }; },
    async set(ref, value) { entries.set(ref, value); },
    async unset(ref) { entries.delete(ref); },
  };
  const credentials = new CredentialStore(provider);
  const ref = credentials.refFor('xiaotong');
  await credentials.save(ref, '  super-secret-value  ');
  assert.equal(await credentials.resolve(ref), 'super-secret-value');
  const info = await credentials.describe(ref);
  assert.deepEqual(info, { configured: true, source: 'stored', writable: true, masked: '****' });
  assert.equal(JSON.stringify(info).includes('super-secret-value'), false);
  await credentials.remove(ref);
  assert.equal(await credentials.resolve(ref), null);
  await assert.rejects(() => credentials.save(ref, '   '), /App Secret 不能为空/);
  assert.throws(() => new CredentialStore({}), /DSH 凭据服务缺少方法/);
});

test('sharedKnowledge entries are normalized and survive colleague updates', async (t) => {
  const normalized = normalizeConfig({
    version: 1,
    colleagues: [],
    sharedKnowledge: [{ id: 'kb_1', title: '发布流程', content: '发布前完成回归测试。', updatedAt: 1000 }],
  });
  assert.deepEqual(normalized.sharedKnowledge, [
    { id: 'kb_1', title: '发布流程', content: '发布前完成回归测试。', updatedAt: 1000 },
  ]);
  assert.throws(() => normalizeConfig({
    version: 1,
    colleagues: [],
    sharedKnowledge: [{ id: 'kb_1', title: '', content: 'x' }],
  }), /sharedKnowledge\[0\]\.title/);
  assert.throws(() => normalizeConfig({
    version: 1,
    colleagues: [],
    sharedKnowledge: [
      { id: 'kb_1', title: 'a', content: 'x' },
      { id: 'kb_1', title: 'b', content: 'y' },
    ],
  }), /共享|重复/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-shared-knowledge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ dataDir: dir, defaultWorkspace: (id) => path.join(dir, id) });
  await store.load();
  const entry = await store.upsertSharedKnowledge({ title: '发布流程', content: '发布前完成回归测试。' });
  assert.match(entry.id, /^kb_/);
  assert.equal(entry.title, '发布流程');
  const updated = await store.upsertSharedKnowledge({ id: entry.id, title: '发布流程 v2', content: '发布前完成回归并通知测试群。' });
  assert.equal(updated.id, entry.id);
  assert.equal(updated.title, '发布流程 v2');
  await store.upsertColleague({ id: 'xiaotong', label: '小同', feishu: { brand: 'feishu', appId: 'cli_shared' } });
  assert.equal(store.snapshot().sharedKnowledge.length, 1);
  assert.equal(store.findColleague('xiaotong').label, '小同');
  await store.upsertColleague({ ...store.findColleague('xiaotong'), label: '小同改' });
  assert.equal(store.snapshot().sharedKnowledge.length, 1);
  assert.equal(await store.removeSharedKnowledge(entry.id), true);
  assert.equal(await store.removeSharedKnowledge(entry.id), false);
  assert.deepEqual(store.snapshot().sharedKnowledge ?? [], []);
});

test('normalizeConfig accepts plugin defaults and ConfigStore preserves them across other writes', async (t) => {
  const legacy = normalizeConfig({ version: 1, colleagues: [] });
  assert.deepEqual(legacy, { version: 1, colleagues: [] });
  const normalized = normalizeConfig({ version: 1, colleagues: [], defaults: { methodology: '  先给结论。  ' } });
  assert.equal(normalized.defaults.methodology, '先给结论。');
  assert.equal('defaults' in normalizeConfig({ version: 1, colleagues: [], defaults: { methodology: '   ' } }), false);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [], defaults: 'bad' }), /defaults/);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [], defaults: { methodology: 123 } }), /defaults\.methodology/);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [], defaults: { methodology: 'x'.repeat(12001) } }), /defaults\.methodology/);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-defaults-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ dataDir: dir, defaultWorkspace: (id) => path.join(dir, id) });
  await store.load();
  const saved = await store.upsertDefaults({ methodology: '  团队默认工作方法  ' });
  assert.equal(saved.methodology, '团队默认工作方法');
  assert.equal(store.snapshot().defaults.methodology, '团队默认工作方法');
  await store.upsertColleague(baseColleague({ workspace: path.join(dir, 'xiaotong') }));
  assert.equal(store.snapshot().defaults.methodology, '团队默认工作方法');
  await store.upsertSharedKnowledge({ title: '发布流程', content: '发布前完成回归测试。' });
  assert.equal(store.snapshot().defaults.methodology, '团队默认工作方法');
  assert.equal(JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')).defaults.methodology, '团队默认工作方法');
  assert.equal(await store.removeColleague('xiaotong'), true);
  assert.equal(store.snapshot().defaults.methodology, '团队默认工作方法');
  await store.upsertDefaults({ methodology: '   ' });
  assert.equal('defaults' in store.snapshot(), false);
  assert.equal('defaults' in JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')), false);
});

test('normalizeConfig accepts explicit unrestrictedAccess and ConfigStore preserves and toggles it', async (t) => {
  assert.equal('unrestrictedAccess' in normalizeConfig({ version: 1, colleagues: [] }), false);
  const normalized = normalizeConfig({ version: 1, colleagues: [], unrestrictedAccess: true });
  assert.equal(normalized.unrestrictedAccess, true);
  assert.equal('unrestrictedAccess' in normalizeConfig({ version: 1, colleagues: [], unrestrictedAccess: false }), false);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [], unrestrictedAccess: 'yes' }), /unrestrictedAccess/);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-access-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ dataDir: dir, defaultWorkspace: (id) => path.join(dir, id) });
  await store.load();
  assert.equal(store.snapshot().unrestrictedAccess, undefined);
  assert.equal(await store.setUnrestrictedAccess(true), true);
  assert.equal(store.snapshot().unrestrictedAccess, true);
  await store.upsertDefaults({ methodology: '保持权限模式' });
  await store.upsertColleague(baseColleague({ workspace: path.join(dir, 'xiaotong') }));
  assert.equal(store.snapshot().unrestrictedAccess, true);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')).unrestrictedAccess, true);
  assert.equal(await store.setUnrestrictedAccess(false), false);
  assert.equal('unrestrictedAccess' in store.snapshot(), false);
  await assert.rejects(() => store.setUnrestrictedAccess('yes'), /unrestrictedAccess/);
});

test('normalizeConfig accepts codingDelegation and ConfigStore preserves and toggles it', async (t) => {
  assert.equal('codingDelegation' in normalizeConfig({ version: 1, colleagues: [] }), false);
  assert.equal('codingDelegation' in normalizeConfig({ version: 1, colleagues: [], codingDelegation: true }), false);
  assert.equal(normalizeConfig({ version: 1, colleagues: [], codingDelegation: false }).codingDelegation, false);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [], codingDelegation: 'no' }), /codingDelegation/);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-coding-delegation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ dataDir: dir, defaultWorkspace: (id) => path.join(dir, id) });
  await store.load();
  assert.equal(store.snapshot().codingDelegation, undefined);
  assert.equal(await store.setCodingDelegation(false), false);
  assert.equal(store.snapshot().codingDelegation, false);
  await store.upsertDefaults({ methodology: '保持委派设置' });
  await store.upsertColleague(baseColleague({ workspace: path.join(dir, 'xiaotong') }));
  assert.equal(store.snapshot().codingDelegation, false);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')).codingDelegation, false);
  assert.equal(await store.setCodingDelegation(true), true);
  assert.equal('codingDelegation' in store.snapshot(), false);
  await assert.rejects(() => store.setCodingDelegation('no'), /codingDelegation/);
  assert.equal(store.codingTimeoutMinutes(), 30);
  assert.equal(await store.setCodingTimeoutMinutes(45), 45);
  assert.equal(store.codingTimeoutMinutes(), 45);
  await store.upsertDefaults({ methodology: '保留超时设置' });
  assert.equal(store.codingTimeoutMinutes(), 45);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')).codingTimeoutMinutes, 45);
  await assert.rejects(() => store.setCodingTimeoutMinutes(0), /codingTimeoutMinutes/);
  await assert.rejects(() => store.setCodingTimeoutMinutes(241), /codingTimeoutMinutes/);
  await assert.rejects(() => store.setCodingTimeoutMinutes(1.5), /codingTimeoutMinutes/);
  assert.throws(() => normalizeConfig({ version: 1, colleagues: [], codingTimeoutMinutes: 0 }), /codingTimeoutMinutes/);
});

test('ConfigStore compareAndWriteColleague applies only when the colleague fingerprint matches', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feishu-config-cas-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ dataDir: dir, defaultWorkspace: (id) => `C:/colleagues/${id}` });
  await store.load();
  const initial = normalizeColleague(baseColleague({ persona: '旧人设' }));
  await store.upsertColleague(initial);
  const fp = store.colleagueFingerprint(initial.id);
  const applied = await store.compareAndWriteColleague(initial.id, fp, (current) => ({ ...current, persona: '新人设' }));
  assert.equal(applied.applied, true);
  assert.notEqual(applied.fingerprint, fp);
  assert.equal(store.findColleague(initial.id).persona, '新人设');
  const stale = await store.compareAndWriteColleague(initial.id, fp, (current) => ({ ...current, persona: '旧人设' }));
  assert.equal(stale.applied, false);
  assert.equal(stale.reason, 'fingerprint_changed');
  assert.equal(store.findColleague(initial.id).persona, '新人设');
  const removed = await store.compareAndWriteColleague(initial.id, store.colleagueFingerprint(initial.id), () => null);
  assert.equal(removed.applied, true);
  assert.equal(store.findColleague(initial.id), null);
});
