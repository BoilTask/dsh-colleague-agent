#!/usr/bin/env node
// 检查当前提交的 GitHub Actions CI；失败时打印失败日志并以非零状态退出。
import { execFileSync } from 'node:child_process';

function parseArgs(argv) {
  const options = {
    commit: '',
    workflow: 'CI',
    timeoutSeconds: 600,
    pollSeconds: 5,
    maxLogLines: 160,
    wait: true,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--no-wait') options.wait = false;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--commit' || arg === '--workflow' || arg === '--timeout' || arg === '--poll' || arg === '--max-log-lines') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} 需要一个值`);
      index += 1;
      if (arg === '--commit') options.commit = value;
      else if (arg === '--workflow') options.workflow = value;
      else if (arg === '--timeout') options.timeoutSeconds = Number(value);
      else if (arg === '--poll') options.pollSeconds = Number(value);
      else options.maxLogLines = Number(value);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0) throw new Error('--timeout 必须是正数');
  if (!Number.isFinite(options.pollSeconds) || options.pollSeconds <= 0) throw new Error('--poll 必须是正数');
  if (!Number.isInteger(options.maxLogLines) || options.maxLogLines <= 0) throw new Error('--max-log-lines 必须是正整数');
  return options;
}

function run(command, args) {
  try {
    return {
      ok: true,
      output: execFileSync(command, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim(),
    };
  } catch (error) {
    return {
      ok: false,
      output: [error?.stdout, error?.stderr, error?.message].filter(Boolean).join('\n').trim(),
    };
  }
}

function resolveCommit(input) {
  const ref = input !== '' ? input : 'HEAD';
  const result = run('git', ['rev-parse', ref]);
  if (result.ok && result.output !== '') return result.output;
  if (input !== '') return input;
  throw new Error(`无法读取当前提交：${result.output || '未知错误'}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('用法：npm run check:ci -- [--commit <sha>] [--workflow <name>] [--timeout <秒>] [--poll <秒>] [--no-wait]');
    return 0;
  }
  const commit = resolveCommit(options.commit);
  const deadline = Date.now() + options.timeoutSeconds * 1000;
  let lastRun = null;
  for (;;) {
    const listed = run('gh', [
      'run', 'list',
      '--workflow', options.workflow,
      '--commit', commit,
      '--limit', '5',
      '--json', 'databaseId,status,conclusion,headSha,url,name,workflowName',
    ]);
    if (!listed.ok) {
      console.error(`读取 GitHub Actions 运行失败：${listed.output || '请确认已安装并登录 gh'}`);
      return 1;
    }
    let runs = [];
    try {
      const parsed = JSON.parse(listed.output);
      runs = Array.isArray(parsed) ? parsed : [];
    } catch {
      console.error('GitHub Actions 返回了无法解析的结果');
      return 1;
    }
    const runInfo = runs.find((entry) => (
      entry.headSha === commit
      && (entry.workflowName === options.workflow || entry.name === options.workflow)
    )) ?? null;
    if (runInfo) {
      lastRun = runInfo;
      if (runInfo.status === 'completed') {
        if (runInfo.conclusion === 'success') {
          console.log(`CI 通过：${runInfo.url}`);
          return 0;
        }
        console.error(`CI 未通过（${runInfo.conclusion ?? 'unknown'}）：${runInfo.url}`);
        const logs = run('gh', ['run', 'view', String(runInfo.databaseId), '--log-failed']);
        if (!logs.ok || logs.output === '') {
          console.error(`无法读取失败日志：${logs.output || '没有失败日志'}`);
        } else {
          const lines = logs.output.split(/\r?\n/);
          const shown = lines.slice(-options.maxLogLines).join('\n');
          console.error(shown);
          if (lines.length > options.maxLogLines) {
            console.error(`（仅显示最后 ${options.maxLogLines} 行，完整日志请运行 gh run view ${runInfo.databaseId} --log-failed）`);
          }
        }
        return 1;
      }
      if (!options.wait) {
        console.log(`CI 仍在运行（${runInfo.status}）：${runInfo.url}`);
        return 2;
      }
    } else if (!options.wait) {
      console.log(`没有找到提交 ${commit.slice(0, 12)} 的 ${options.workflow} 运行`);
      return 2;
    }
    if (Date.now() >= deadline) {
      console.error(lastRun
        ? `等待 CI 超时（${lastRun.status}）：${lastRun.url}`
        : `等待提交 ${commit.slice(0, 12)} 的 ${options.workflow} 运行超时`);
      return 1;
    }
    await sleep(options.pollSeconds * 1000);
  }
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
