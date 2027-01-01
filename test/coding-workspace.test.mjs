import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyWorktreeChanges,
  discardWorktree,
  inspectGitWorkspace,
  reviewWorktreeChanges,
  runGit,
} from '../src/host/coding-workspace.js';

async function createRepo(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-coding-workspace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await runGit(['init', '-q', dir]);
  await runGit(['-C', dir, 'config', 'user.email', 'test@example.com']);
  await runGit(['-C', dir, 'config', 'user.name', 'Test']);
  await writeFile(path.join(dir, 'a.txt'), 'one\n', 'utf8');
  await runGit(['-C', dir, 'add', 'a.txt']);
  const commit = await runGit(['-C', dir, 'commit', '-q', '-m', 'init']);
  assert.equal(commit.ok, true, commit.stderr);
  return dir;
}

test('inspectGitWorkspace rejects non-git and dirty workspaces', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-coding-inspect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const notGit = await inspectGitWorkspace(dir);
  assert.equal(notGit.ok, false);
  assert.equal(notGit.reason, 'not-git');

  const repo = await createRepo(t);
  const clean = await inspectGitWorkspace(repo);
  assert.equal(clean.ok, true);
  assert.equal(await realpath(clean.repositoryRoot), await realpath(repo));

  await mkdir(path.join(repo, '.colleague-agent', 'inbound', 'msg'), { recursive: true });
  await writeFile(path.join(repo, '.colleague-agent', 'inbound', 'msg', '1-file.txt'), 'plugin data\n', 'utf8');
  const withPluginData = await inspectGitWorkspace(repo);
  assert.equal(withPluginData.ok, true);

  await writeFile(path.join(repo, 'dirty.txt'), 'dirty\n', 'utf8');
  const dirty = await inspectGitWorkspace(repo);
  assert.equal(dirty.ok, false);
  assert.equal(dirty.reason, 'dirty');
  assert.match(dirty.message, /未提交改动/);
});

test('reviewWorktreeChanges reads tracked and untracked changes and applyWorktreeChanges applies them to the main checkout', async (t) => {
  const repo = await createRepo(t);
  const pool = path.join(repo, '.agents', 'worktrees');
  const worktree = path.join(pool, 'test-task');
  await mkdir(pool, { recursive: true });
  await writeFile(path.join(pool, '.gitignore'), '*\n', 'utf8');
  const added = await runGit(['-C', repo, 'worktree', 'add', '-q', '-b', 'test-task-branch', worktree, 'HEAD']);
  assert.equal(added.ok, true, added.stderr);

  await writeFile(path.join(worktree, 'a.txt'), 'two\n', 'utf8');
  await writeFile(path.join(worktree, 'new.txt'), 'new file\n', 'utf8');
  const record = { path: worktree, branch: 'test-task-branch', repositoryRoot: repo };

  const review = await reviewWorktreeChanges(record);
  assert.equal(review.ok, true, review.message);
  assert.equal(review.workspace, worktree);
  assert.equal(review.branch, 'test-task-branch');
  assert.ok(review.changedFiles.some((line) => line.endsWith('a.txt')));
  assert.ok(review.changedFiles.some((line) => line.endsWith('new.txt')));
  assert.match(review.diff, /\+two/);
  assert.match(review.diff, /\+new file/);

  const applied = await applyWorktreeChanges(record);
  assert.equal(applied.ok, true, applied.message);
  assert.match(applied.message, /尚未提交/);
  assert.equal((await readFile(path.join(repo, 'a.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'two\n');
  assert.equal((await readFile(path.join(repo, 'new.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'new file\n');

  const second = await applyWorktreeChanges(record);
  assert.equal(second.ok, false);
  assert.match(second.message, /主工作区有未提交改动/);
});

test('discardWorktree removes an unapplied worktree and its branch', async (t) => {
  const repo = await createRepo(t);
  const pool = path.join(repo, '.agents', 'worktrees');
  const worktree = path.join(pool, 'discard-me');
  await mkdir(pool, { recursive: true });
  await writeFile(path.join(pool, '.gitignore'), '*\n', 'utf8');
  const added = await runGit(['-C', repo, 'worktree', 'add', '-q', '-b', 'discard-branch', worktree, 'HEAD']);
  assert.equal(added.ok, true, added.stderr);
  await writeFile(path.join(worktree, 'a.txt'), 'changed\n', 'utf8');

  const discarded = await discardWorktree({ path: worktree, branch: 'discard-branch', repositoryRoot: repo });
  assert.equal(discarded.ok, true, discarded.message);
  assert.match(discarded.message, /已移除隔离工作树/);
  await assert.rejects(stat(worktree));
  const branches = await runGit(['-C', repo, 'branch', '--list', 'discard-branch']);
  assert.equal(branches.stdout.trim(), '');
});
