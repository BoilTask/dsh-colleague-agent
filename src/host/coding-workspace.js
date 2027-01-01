import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const DIFF_REVIEW_LIMIT = 60_000;
const INTERNAL_WORKSPACE_PATHS = ['.colleague-agent', '.agents/worktrees'];

function isInternalWorkspacePath(value) {
  const normalized = value.replace(/^"|"$/g, '').replace(/\\/g, '/');
  return INTERNAL_WORKSPACE_PATHS.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

function dirtyStatusEntries(output) {
  return output
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .filter((line) => {
      const paths = line.slice(3).trim().replace(/^"|"$/g, '').replace(/\\/g, '/').split(' -> ');
      return !paths.some(isInternalWorkspacePath);
    });
}

function cleanGitError(result) {
  const text = [result?.stderr, result?.stdout, result?.error?.message]
    .filter((part) => typeof part === 'string' && part.trim() !== '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text === '' ? 'git 命令失败' : text.slice(0, 300);
}

export function runGit(args, { cwd = null, timeoutMs = GIT_TIMEOUT_MS, maxBuffer = GIT_MAX_BUFFER } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: cwd ?? undefined,
      timeout: timeoutMs,
      maxBuffer,
      windowsHide: true,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: typeof error?.code === 'number' ? error.code : 0,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        error: error ?? null,
      });
    });
  });
}

export async function inspectGitWorkspace(cwd, { git = runGit } = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { ok: false, reason: 'missing-cwd', message: '当前工作目录不可用，无法创建隔离工作树。' };
  }
  const top = await git(['-C', cwd, 'rev-parse', '--show-toplevel']);
  if (!top.ok) {
    return { ok: false, reason: 'not-git', message: '当前工作区不是 Git 仓库，无法创建隔离工作树；请让同事自己处理，或切换到 Git 工作区后再委派。' };
  }
  const repositoryRoot = path.resolve(top.stdout.trim());
  if (repositoryRoot === '') {
    return { ok: false, reason: 'not-git', message: '当前工作区不是 Git 仓库，无法创建隔离工作树。' };
  }
  const status = await git(['-C', repositoryRoot, 'status', '--porcelain=v1', '--untracked-files=normal']);
  if (!status.ok) {
    return { ok: false, reason: 'git-error', repositoryRoot, message: `无法检查工作区状态：${cleanGitError(status)}` };
  }
  if (dirtyStatusEntries(status.stdout).length > 0) {
    return {
      ok: false,
      reason: 'dirty',
      repositoryRoot,
      message: '当前工作区有未提交改动；隔离工作树从当前 HEAD 创建，看不到这些改动。请先提交或暂存，再委派外部编码专家。',
    };
  }
  return { ok: true, repositoryRoot };
}

export async function reviewWorktreeChanges(record, { git = runGit, maxDiffChars = DIFF_REVIEW_LIMIT } = {}) {
  const worktree = typeof record?.path === 'string' ? record.path : '';
  if (worktree === '') return { ok: false, message: '找不到隔离工作树路径。' };
  const intent = await git(['-C', worktree, 'add', '-N', '.']);
  if (!intent.ok) return { ok: false, message: `无法读取隔离工作树改动：${cleanGitError(intent)}` };
  const status = await git(['-C', worktree, 'status', '--short']);
  if (!status.ok) return { ok: false, message: `无法读取隔离工作树状态：${cleanGitError(status)}` };
  const stat = await git(['-C', worktree, 'diff', 'HEAD', '--stat', '--', '.']);
  if (!stat.ok) return { ok: false, message: `无法读取隔离工作树差异统计：${cleanGitError(stat)}` };
  const diff = await git(['-C', worktree, 'diff', 'HEAD', '--binary', '--', '.']);
  if (!diff.ok) return { ok: false, message: `无法读取隔离工作树差异：${cleanGitError(diff)}` };
  const fullDiff = diff.stdout;
  const changedFiles = dirtyStatusEntries(status.stdout).map((line) => line.trim());
  const truncated = fullDiff.length > maxDiffChars;
  return {
    ok: true,
    workspace: worktree,
    branch: typeof record.branch === 'string' ? record.branch : '',
    repositoryRoot: typeof record.repositoryRoot === 'string' ? record.repositoryRoot : '',
    changedFiles,
    diffStat: stat.stdout.trim(),
    diff: truncated ? `${fullDiff.slice(0, maxDiffChars)}\n…（差异过长，已截断）` : fullDiff,
    truncated,
  };
}

export async function applyWorktreeChanges(record, { git = runGit } = {}) {
  const worktree = typeof record?.path === 'string' ? record.path : '';
  const repositoryRoot = typeof record?.repositoryRoot === 'string' ? record.repositoryRoot : '';
  if (worktree === '' || repositoryRoot === '') return { ok: false, message: '找不到隔离工作树或主工作区。' };
  const mainStatus = await git(['-C', repositoryRoot, 'status', '--porcelain=v1', '--untracked-files=normal']);
  if (!mainStatus.ok) return { ok: false, message: `无法检查主工作区状态：${cleanGitError(mainStatus)}` };
  if (dirtyStatusEntries(mainStatus.stdout).length > 0) {
    return { ok: false, message: '主工作区有未提交改动，无法安全应用隔离工作树的改动；请先提交或暂存后再应用。' };
  }
  const intent = await git(['-C', worktree, 'add', '-N', '.']);
  if (!intent.ok) return { ok: false, message: `无法准备隔离工作树差异：${cleanGitError(intent)}` };
  const diff = await git(['-C', worktree, 'diff', 'HEAD', '--binary', '--', '.']);
  if (!diff.ok) return { ok: false, message: `无法生成隔离工作树差异：${cleanGitError(diff)}` };
  if (diff.stdout.trim() === '') return { ok: false, message: '隔离工作树没有可应用的改动。' };

  const directory = await mkdtemp(path.join(os.tmpdir(), 'colleague-coding-patch-'));
  const patchPath = path.join(directory, `${randomUUID()}.patch`);
  try {
    await writeFile(patchPath, diff.stdout, 'utf8');
    const check = await git(['-C', repositoryRoot, 'apply', '--check', '--binary', patchPath]);
    if (!check.ok) return { ok: false, message: `应用前检查失败：${cleanGitError(check)}` };
    const applied = await git(['-C', repositoryRoot, 'apply', '--binary', patchPath]);
    if (!applied.ok) return { ok: false, message: `应用隔离工作树改动失败：${cleanGitError(applied)}` };
    const status = await git(['-C', repositoryRoot, 'status', '--short']);
    return {
      ok: true,
      workspace: worktree,
      branch: typeof record.branch === 'string' ? record.branch : '',
      repositoryRoot,
      changedFiles: status.ok ? dirtyStatusEntries(status.stdout).map((line) => line.trim()) : [],
      message: '已将隔离工作树的改动应用到主工作区；改动尚未提交，请先检查差异和测试，再决定是否提交。',
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

export async function discardWorktree(record, { git = runGit } = {}) {
  const worktree = typeof record?.path === 'string' ? record.path : '';
  const repositoryRoot = typeof record?.repositoryRoot === 'string' ? record.repositoryRoot : '';
  const branch = typeof record?.branch === 'string' ? record.branch : '';
  if (worktree === '' || repositoryRoot === '') return { ok: false, message: '找不到隔离工作树或主工作区。' };
  const removed = await git(['-C', repositoryRoot, 'worktree', 'remove', '--force', worktree]);
  if (!removed.ok) return { ok: false, message: `移除隔离工作树失败：${cleanGitError(removed)}` };
  let branchNote = '';
  if (branch !== '') {
    const deleted = await git(['-C', repositoryRoot, 'branch', '-D', branch]);
    if (!deleted.ok) branchNote = `；分支 ${branch} 未能删除：${cleanGitError(deleted)}`;
  }
  return { ok: true, message: `已移除隔离工作树${branchNote}` };
}
