import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkspaceBindingError, WorkspaceResolver } from '../src/host/workspace-resolver.js';

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-workspace-resolver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ss = path.join(dir, 'SS');
  const docs = path.join(dir, 'docs');
  const other = path.join(dir, 'Other');
  const onlyOther = path.join(dir, 'OnlyOther');
  const missing = path.join(dir, 'missing');
  await mkdir(path.join(ss, 'Projects', 'main'), { recursive: true });
  await mkdir(path.join(docs, 'guides'), { recursive: true });
  await mkdir(other, { recursive: true });
  await mkdir(onlyOther, { recursive: true });
  const workspaces = new Map();
  const environments = new Map();
  const add = (id, title, resources) => {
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
    environments.set(entity.defaultEnvironmentId, {
      resources: resources.map((resourcePath) => ({ kind: 'dir', path: resourcePath })),
    });
  };
  add('ws-ss', 'SS', [ss, docs]);
  add('ws-other', 'Other', [other]);
  add('ws-only-other', 'Only Other', [onlyOther]);
  add('ws-missing', 'Missing', [missing]);
  const registry = {
    list: () => [...workspaces.values()],
    get: (id) => workspaces.get(id),
    environments: {
      require: (id) => environments.get(id),
      mainDirectory: (id) => environments.get(id)?.resources?.[0]?.path,
    },
  };
  const resolver = new WorkspaceResolver({ registry, logger: { warn() {} } });
  return { dir, ss, docs, other, onlyOther, missing, resolver, workspaces };
}

test('lists DSH workspaces with their environment directories and availability', async (t) => {
  const { resolver, ss, docs, missing } = await setup(t);
  assert.equal(resolver.available, true);
  const list = resolver.listWorkspaces();
  assert.deepEqual(list.map((item) => item.id), ['ws-ss', 'ws-other', 'ws-only-other', 'ws-missing']);
  const ssWorkspace = list[0];
  assert.equal(ssWorkspace.title, 'SS');
  assert.equal(ssWorkspace.mainDirectory, ss);
  assert.deepEqual(ssWorkspace.directories, [ss, docs]);
  assert.equal(ssWorkspace.available, true);
  const missingWorkspace = list.find((item) => item.id === 'ws-missing');
  assert.equal(missingWorkspace.mainDirectory, missing);
  assert.equal(missingWorkspace.available, false);
});

test('resolves configured workspace, per-group override, sticky active workspace and config reset', async (t) => {
  const { resolver, other } = await setup(t);
  const colleague = {
    id: 'colleague-1',
    workspace: 'C:/legacy',
    workspaceId: 'ws-ss',
    switchableWorkspaceIds: ['ws-other'],
    groups: {
      allow: ['oc_g1', 'oc_g2'],
      workspaceOverrides: { oc_g1: 'ws-other' },
    },
  };
  const override = resolver.resolveChat(colleague, 'oc_g1');
  assert.equal(override.mode, 'dsh');
  assert.equal(override.workspaceId, 'ws-other');
  assert.equal(override.configuredWorkspaceId, 'ws-other');
  assert.equal(override.mainDirectory, other);
  assert.deepEqual(override.allowedIds, ['ws-ss', 'ws-other', 'ws-only-other']);
  const groupDefault = resolver.resolveChat(colleague, 'oc_g2');
  assert.equal(groupDefault.workspaceId, 'ws-ss');
  assert.equal(groupDefault.configBinding, 'ws-ss');
  const sticky = resolver.resolveChat(colleague, 'oc_g2', { workspaceId: 'ws-other', configBinding: 'ws-ss' });
  assert.equal(sticky.workspaceId, 'ws-other');
  const stale = resolver.resolveChat(colleague, 'oc_g2', { workspaceId: 'ws-other', configBinding: 'ws-other' });
  assert.equal(stale.workspaceId, 'ws-ss');
  const disallowed = resolver.resolveChat(colleague, 'oc_g2', { workspaceId: 'ws-missing', configBinding: 'ws-ss' });
  assert.equal(disallowed.workspaceId, 'ws-ss');
  const otherColleague = { id: 'colleague-2', workspaceId: 'ws-only-other', groups: { allow: [], workspaceOverrides: {} } };
  const scoped = resolver.resolveChat(colleague, 'oc_g2', null, [colleague, otherColleague]);
  assert.equal(scoped.allowedIds.includes('ws-only-other'), false);
  const shared = resolver.resolveChat({ ...colleague, switchableWorkspaceIds: ['ws-other', 'ws-only-other'] }, 'oc_g2', null, [colleague, otherColleague]);
  assert.equal(shared.allowedIds.includes('ws-only-other'), true);
  assert.throws(() => resolver.resolveChat({ ...colleague, workspaceId: 'ws-missing' }, 'oc_g2'), /不可用/);
  assert.throws(() => resolver.resolveChat({ ...colleague, workspaceId: 'ws-nope' }, 'oc_g2'), /不存在/);
});

test('legacy path mode and unavailable registry fail safely', async (t) => {
  const { resolver } = await setup(t);
  const legacyColleague = { id: 'colleague-1', workspace: 'C:/legacy' };
  const legacy = resolver.resolveChat(legacyColleague, 'oc_g1');
  assert.equal(legacy.mode, 'legacy');
  assert.equal(legacy.workspaceId, '');
  assert.equal(legacy.mainDirectory, 'C:/legacy');
  assert.deepEqual(legacy.directories, ['C:/legacy']);
  assert.equal(legacy.configBinding, 'legacy');
  assert.deepEqual(legacy.allowedIds, ['', 'ws-ss', 'ws-other', 'ws-only-other']);
  const switched = resolver.resolveChat(legacyColleague, 'oc_g1', { workspaceId: 'ws-other', configBinding: 'legacy' });
  assert.equal(switched.mode, 'dsh');
  assert.equal(switched.workspaceId, 'ws-other');
  assert.equal(switched.configBinding, 'legacy');
  const stale = resolver.resolveChat(legacyColleague, 'oc_g1', { workspaceId: 'ws-other', configBinding: 'ws-ss' });
  assert.equal(stale.mode, 'legacy');
  assert.equal(stale.workspaceId, '');
  const overridden = resolver.resolveChat({
    id: 'colleague-1',
    workspace: 'C:/legacy',
    groups: { allow: ['oc_g1'], workspaceOverrides: { oc_g1: 'ws-other' } },
  }, 'oc_g1');
  assert.equal(overridden.mode, 'dsh');
  assert.equal(overridden.workspaceId, 'ws-other');
  assert.equal(overridden.configBinding, 'ws-other');
  const unavailable = new WorkspaceResolver({ registry: null });
  assert.equal(unavailable.available, false);
  assert.deepEqual(unavailable.listWorkspaces(), []);
  assert.equal(unavailable.resolveChat({ id: 'c', workspace: 'C:/legacy' }, 'oc_g1').mode, 'legacy');
  assert.throws(() => unavailable.resolveChat({ id: 'c', workspaceId: 'ws-ss' }, 'oc_g1'), /服务不可用/);
});

test('resolves subdirectories inside workspace environments and rejects escapes or missing paths', async (t) => {
  const { resolver, ss, docs, other } = await setup(t);
  const ssWorkspace = resolver.getWorkspace('ws-ss');
  const main = await realpath(path.join(ss, 'Projects', 'main'));
  assert.equal(resolver.resolveSubdirectory(ssWorkspace, ''), ss);
  assert.equal(resolver.resolveSubdirectory(ssWorkspace, 'Projects/main'), main);
  const guide = await realpath(path.join(docs, 'guides'));
  assert.equal(resolver.resolveSubdirectory(ssWorkspace, guide), guide);
  assert.throws(() => resolver.resolveSubdirectory(ssWorkspace, path.join(other)), /不在工作区内/);
  assert.throws(() => resolver.resolveSubdirectory(ssWorkspace, '../Other'), /不在工作区内/);
  assert.throws(() => resolver.resolveSubdirectory(ssWorkspace, 'Projects/missing'), /不存在/);
});

test('computes exclusive roots of other colleagues while sharing common workspaces', async (t) => {
  const { resolver, ss, docs, other, onlyOther } = await setup(t);
  const current = {
    id: 'colleague-1',
    workspaceId: 'ws-ss',
    switchableWorkspaceIds: ['ws-other'],
    groups: { allow: [], workspaceOverrides: {} },
  };
  const all = [
    current,
    { id: 'colleague-2', workspaceId: 'ws-ss', switchableWorkspaceIds: ['ws-other'], groups: { allow: [], workspaceOverrides: {} } },
    { id: 'colleague-3', workspaceId: 'ws-only-other', groups: { allow: [], workspaceOverrides: {} } },
    { id: 'colleague-4', workspace: 'C:/legacy-other', groups: { allow: [], workspaceOverrides: {} } },
  ];
  const roots = resolver.otherExclusiveWorkspaceRoots(current, all);
  assert.ok(roots.includes(onlyOther));
  assert.ok(roots.includes('C:/legacy-other'));
  assert.equal(roots.includes(ss), false);
  assert.equal(roots.includes(other), false);
  assert.equal(roots.includes(docs), false);
});

test('attaches sessions idempotently and rejects moving a session owned by another workspace', async (t) => {
  const { resolver } = await setup(t);
  assert.equal(resolver.isAttached('ws-ss', 'session-1'), false);
  await resolver.attachSession('ws-ss', 'session-1');
  await resolver.attachSession('ws-ss', 'session-1');
  assert.equal(resolver.isAttached('ws-ss', 'session-1'), true);
  await assert.rejects(() => resolver.attachSession('ws-other', 'session-1'), /already owned/);
  await assert.rejects(() => resolver.attachSession('ws-nope', 'session-2'), WorkspaceBindingError);
});
