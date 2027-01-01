import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MEMORY_TOOL_NAMES } from '../src/host/memory-tools.js';
import { MESSAGE_MEDIA_TOOL_NAME } from '../src/host/message-media-tools.js';
import { SENSITIVE_SHARE_TOOL_NAME } from '../src/host/outbound-policy.js';
import { CODING_CHANGES_TOOL_NAME, CODING_DELEGATION_TOOL_NAME } from '../src/host/tool-names.js';
import { COLLEAGUE_DENIED_TOOL_NAMES } from '../src/host/config-tools.js';
import {
  ALLOWED_TOOL_NAMES,
  ATTACHMENT_TOOL_NAME,
  CUA_TOOL_NAMES,
  PRESET_TOOL_NAMES,
  evaluateToolPolicy,
  evaluateUnrestrictedGuard,
  extractPatchPaths,
  summarizeToolCall,
} from '../src/host/tool-policy.js';

async function withWorkspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-tool-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspace');
  await mkdir(workspace, { recursive: true });
  return { dir, workspace };
}

test('only the curated tool set is exposed to colleagues', () => {
  assert.deepEqual([...PRESET_TOOL_NAMES], ['read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'pwsh', 'web_search', 'ask_user_question', 'skill']);
  assert.deepEqual([...CUA_TOOL_NAMES], ['cua_run_code', 'cua']);
  assert.equal(ATTACHMENT_TOOL_NAME, 'colleague_send_attachment');
  assert.deepEqual([...ALLOWED_TOOL_NAMES], [...PRESET_TOOL_NAMES, ...CUA_TOOL_NAMES, ATTACHMENT_TOOL_NAME, SENSITIVE_SHARE_TOOL_NAME, MESSAGE_MEDIA_TOOL_NAME, CODING_DELEGATION_TOOL_NAME, CODING_CHANGES_TOOL_NAME, ...MEMORY_TOOL_NAMES]);
  assert.ok(COLLEAGUE_DENIED_TOOL_NAMES.includes('subagent_codex'));
  assert.ok(COLLEAGUE_DENIED_TOOL_NAMES.includes('subagent_claude_code'));
});

test('workspace file tools and web_search are allowed, commands and outside paths ask, sensitive paths deny', async (t) => {
  const { dir, workspace } = await withWorkspace(t);
  const policy = (name, args) => evaluateToolPolicy({ name, arguments: args }, { workspace });
  assert.deepEqual(policy('read', { file_path: 'notes.txt' }), { kind: 'allow' });
  assert.deepEqual(policy('read_image', { file_path: 'images/screenshot.png' }), { kind: 'allow' });
  assert.deepEqual(policy('write', { file_path: path.join(workspace, 'sub', 'new.md') }), { kind: 'allow' });
  assert.deepEqual(policy('edit', { file_path: 'sub/old.md' }), { kind: 'allow' });
  assert.deepEqual(policy('glob', {}), { kind: 'allow' });
  assert.deepEqual(policy('grep', { path: '.' }), { kind: 'allow' });
  assert.deepEqual(policy('web_search', { queries: ['部署'] }), { kind: 'allow' });
  assert.deepEqual(policy('ask_user_question', { questions: [{ id: 'q1', question: '继续吗？' }] }), { kind: 'allow' });
  assert.deepEqual(policy('skill', { name: 'coding-standards' }), { kind: 'allow' });
  assert.deepEqual(policy('colleague_send_attachment', { path: 'report.html' }), { kind: 'allow' });
  assert.deepEqual(policy(SENSITIVE_SHARE_TOOL_NAME, { category: '内部财务数据', purpose: '核对' }), { kind: 'allow' });
  assert.deepEqual(policy(MESSAGE_MEDIA_TOOL_NAME, { message_id: 'feishu:om_1', indices: [1] }), { kind: 'allow' });
  assert.deepEqual(policy('colleague_activity', {}), { kind: 'allow' });
  const coding = policy(CODING_DELEGATION_TOOL_NAME, { expert: 'codex', task: '检查测试失败原因' });
  assert.equal(coding.kind, 'ask');
  assert.match(coding.reason, /委派编码任务/);
  assert.equal(coding.displayReason.zh, '委派编码任务给外部专家需要审批');
  assert.deepEqual(policy(CODING_CHANGES_TOOL_NAME, { action: 'review' }), { kind: 'allow' });
  const applyChanges = policy(CODING_CHANGES_TOOL_NAME, { action: 'apply' });
  assert.equal(applyChanges.kind, 'ask');
  assert.match(applyChanges.reason, /应用到主工作区/);
  const discardChanges = policy(CODING_CHANGES_TOOL_NAME, { action: 'discard' });
  assert.equal(discardChanges.kind, 'ask');
  assert.match(discardChanges.reason, /移除隔离工作树/);
  for (const name of MEMORY_TOOL_NAMES) {
    assert.deepEqual(policy(name, {}), { kind: 'allow' });
  }
  // 附件是否可发送由工具执行器统一做路径校验、自动审核与管理员审批，前置策略不重复拦截。
  assert.deepEqual(policy('colleague_send_attachment', { path: path.join(dir, 'outside.html') }), { kind: 'allow' });

  const pwsh = policy('pwsh', { command: 'npm test' });
  assert.equal(pwsh.kind, 'ask');
  assert.match(pwsh.reason, /运行命令/);
  assert.equal(pwsh.displayReason.zh, '运行命令需要审批');

  const outside = policy('read', { file_path: path.join(dir, 'outside.txt') });
  assert.equal(outside.kind, 'ask');
  assert.equal(policy('read_image', { file_path: path.join(dir, 'outside.png') }).kind, 'ask');
  assert.match(outside.reason, /工作区外路径/);
  assert.equal(policy('write', { file_path: '../outside.txt' }).kind, 'ask');
  assert.equal(policy('glob', { path: '../' }).kind, 'ask');
  assert.equal(policy('grep', { path: path.join(dir, 'outside') }).kind, 'ask');

  const dshPath = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'config.json');
  const dsh = policy('read', { file_path: dshPath });
  assert.equal(dsh.kind, 'deny');
  assert.match(dsh.reason, /DSH 配置或凭据目录/);
  const otherColleague = path.join(os.homedir(), 'dsh-colleagues', 'colleague-other', 'notes.txt');
  const other = policy('read', { file_path: otherColleague });
  assert.equal(other.kind, 'deny');
  assert.match(other.reason, /其他同事的工作区/);

  const cua = policy('cua_run_code', { description: '查看浏览器', code: 'const app = await cua.getApp("chrome");' });
  assert.equal(cua.kind, 'ask');
  assert.match(cua.reason, /桌面应用/);
  assert.equal(cua.displayReason.zh, '操作本机桌面应用需要审批');
  assert.equal(policy('cua', {}).kind, 'ask');
  assert.equal(policy('mcp__dbx__dbx_list_tables', {}).kind, 'deny');
  assert.equal(policy('read', {}).kind, 'deny');
});

test('apply_patch checks every touched path', async (t) => {
  const { dir, workspace } = await withWorkspace(t);
  const policy = (input) => evaluateToolPolicy({ name: 'apply_patch', arguments: { input } }, { workspace });
  const inside = '*** Begin Patch\n*** Update File: notes.md\n@@\n-a\n+b\n*** Add File: sub/new.md\n+hello\n*** End Patch';
  assert.equal(policy(inside).kind, 'allow');
  const outside = `*** Begin Patch\n*** Update File: notes.md\n@@\n-a\n+b\n*** Update File: ${path.join(dir, 'outside.md')}\n@@\n-a\n+b\n*** End Patch`;
  assert.equal(policy(outside).kind, 'ask');
  const sensitive = `*** Begin Patch\n*** Update File: ${path.join(os.homedir(), '.dsh', 'config.json')}\n@@\n-a\n+b\n*** End Patch`;
  assert.equal(policy(sensitive).kind, 'deny');
  assert.equal(policy('not a patch').kind, 'deny');
  assert.deepEqual(extractPatchPaths('*** Begin Patch\n*** Add File: a.txt\n*** Update File: b.txt\n*** Move to: c.txt\n*** End Patch'), ['a.txt', 'b.txt', 'c.txt']);
});

test('symlinks escaping the workspace are treated as outside paths', async (t) => {
  const { dir, workspace } = await withWorkspace(t);
  const outsideDir = path.join(dir, 'outside-dir');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(path.join(outsideDir, 'secret.txt'), 'secret');
  try {
    await symlink(outsideDir, path.join(workspace, 'link'), 'dir');
  } catch {
    t.skip('当前环境无法创建符号链接');
    return;
  }
  const decision = evaluateToolPolicy({ name: 'read', arguments: { file_path: 'link/secret.txt' } }, { workspace });
  assert.equal(decision.kind, 'ask');
});

test('other configured colleague workspaces are denied even outside the default colleagues root', async (t) => {
  const { dir, workspace } = await withWorkspace(t);
  const otherWorkspace = path.join(dir, 'custom-colleague-workspace');
  await mkdir(otherWorkspace, { recursive: true });
  const evaluate = (name, args) => evaluateToolPolicy({ name, arguments: args }, {
    workspace,
    otherWorkspaces: [otherWorkspace, ''],
  });
  const read = evaluate('read', { file_path: path.join(otherWorkspace, 'notes.txt') });
  assert.equal(read.kind, 'deny');
  assert.match(read.reason, /其他同事的工作区/);
  assert.equal(evaluate('glob', { path: otherWorkspace }).kind, 'deny');
  const patch = `*** Begin Patch\n*** Update File: ${path.join(otherWorkspace, 'notes.md')}\n@@\n-a\n+b\n*** End Patch`;
  assert.equal(evaluate('apply_patch', { input: patch }).kind, 'deny');
  assert.equal(evaluate('read', { file_path: 'notes.txt' }).kind, 'allow');
});

test('relative paths resolve against the session cwd and all workspace environment roots are allowed', async (t) => {
  const { dir, workspace } = await withWorkspace(t);
  const extraRoot = path.join(dir, 'shared-docs');
  const subdir = path.join(workspace, 'projects', 'main');
  await mkdir(extraRoot, { recursive: true });
  await mkdir(subdir, { recursive: true });
  const evaluate = (name, args) => evaluateToolPolicy({ name, arguments: args }, {
    workspace,
    workspaceRoots: [workspace, extraRoot],
    cwd: subdir,
    otherWorkspaces: [path.join(dir, 'other-workspace')],
  });
  assert.equal(evaluate('read', { file_path: 'notes.txt' }).kind, 'allow');
  assert.equal(evaluate('read', { file_path: path.join(extraRoot, 'guide.md') }).kind, 'allow');
  assert.equal(evaluate('read', { file_path: path.join(workspace, 'root.md') }).kind, 'allow');
  assert.equal(evaluate('glob', {}).kind, 'allow');
  assert.equal(evaluate('read', { file_path: '../../../outside.txt' }).kind, 'ask');
  assert.equal(evaluate('read', { file_path: path.join(dir, 'other-workspace', 'secret.txt') }).kind, 'deny');
  assert.equal(evaluate('colleague_switch_workspace', { workspace: 'SS', subdir: 'Projects/main' }).kind, 'allow');
});

test('unrestricted guard only denies the DSH config and credential directory', async (t) => {
  const { dir, workspace } = await withWorkspace(t);
  const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const guard = (name, args) => evaluateUnrestrictedGuard({ name, arguments: args }, { cwd: workspace });

  assert.deepEqual(guard('read', { file_path: 'notes.txt' }), { kind: 'allow' });
  assert.deepEqual(guard('write', { file_path: path.join(workspace, 'out.md'), content: '提到 ~/.dsh 与 integrations/colleague-agent 的文档' }), { kind: 'allow' });
  assert.deepEqual(guard('edit', { file_path: 'notes.md', old_string: 'a', new_string: 'b' }), { kind: 'allow' });
  assert.deepEqual(guard('glob', {}), { kind: 'allow' });
  assert.deepEqual(guard('pwsh', { command: 'npm test' }), { kind: 'allow' });
  assert.deepEqual(guard('pwsh', { command: 'Get-ChildItem C:\\work\\colleague-agent' }), { kind: 'allow' });
  assert.deepEqual(guard('cua_run_code', { description: '查看浏览器', code: 'const app = await cua.getApp("chrome");' }), { kind: 'allow' });
  assert.deepEqual(guard('mcp__dbx__dbx_list_tables', { database: 'app' }), { kind: 'allow' });

  const configPath = path.join(dshHome, 'integrations', 'colleague-agent', 'config.json');
  for (const name of ['read', 'read_image', 'write', 'edit']) {
    const decision = guard(name, { file_path: configPath, content: '{}', new_string: 'x' });
    assert.equal(decision.kind, 'deny', name);
    assert.match(decision.reason, /DSH 配置或凭据目录/);
  }
  assert.equal(guard('glob', { path: dshHome }).kind, 'deny');
  assert.equal(guard('grep', { path: path.join(dshHome, 'integrations') }).kind, 'deny');
  assert.equal(guard('write', { file_path: 'apply-config.mjs', content: `const target = ${JSON.stringify(configPath)};` }).kind, 'deny');
  const relativeConfig = 'integrations/colleague-agent/config.json';
  assert.equal(guard('write', { file_path: 'script.mjs', content: `const p = "${relativeConfig}";` }).kind, 'deny');
  const patch = `*** Begin Patch\n*** Update File: ${configPath}\n@@\n-a\n+b\n*** End Patch`;
  assert.equal(guard('apply_patch', { input: patch }).kind, 'deny');
  assert.equal(guard('write', { file_path: 'notes.md', content: `*** Update File: ${configPath}` }).kind, 'deny');
  assert.equal(guard('pwsh', { command: `Get-Content ${configPath}` }).kind, 'deny');
  assert.equal(guard('pwsh', { command: 'Get-Content "$env:DSH_HOME/integrations/colleague-agent/config.json"' }).kind, 'deny');
  assert.equal(guard('pwsh', { command: 'Get-ChildItem ~/.dsh' }).kind, 'deny');
  assert.equal(guard('pwsh', { command: 'node apply-config.mjs && Get-Content ../../.dsh/config.json' }).kind, 'deny');
  assert.equal(guard('cua_run_code', { code: `await fs.readFile(${JSON.stringify(configPath)});` }).kind, 'deny');
  assert.equal(guard('document_read', { path: path.join(dir, 'out.docx'), note: configPath }).kind, 'deny');

  // 工作区本身位于 DSH_HOME 下（如 DSH 自带工作区）时，工作区内的正常操作不被拦截。
  const botWorkspace = path.join(dshHome, 'bot', 'workspace');
  const inBotWorkspace = (name, args) => evaluateUnrestrictedGuard({ name, arguments: args }, {
    cwd: botWorkspace,
    workspace: botWorkspace,
    workspaceRoots: [botWorkspace],
  });
  assert.deepEqual(inBotWorkspace('read', { file_path: path.join(botWorkspace, 'notes.txt') }), { kind: 'allow' });
  assert.deepEqual(inBotWorkspace('write', {
    file_path: path.join(botWorkspace, 'script.mjs'),
    content: `const p = ${JSON.stringify(path.join(botWorkspace, 'notes.txt'))};`,
  }), { kind: 'allow' });
  assert.deepEqual(inBotWorkspace('pwsh', { command: `Get-ChildItem ${botWorkspace}` }), { kind: 'allow' });
  assert.equal(inBotWorkspace('read', { file_path: configPath }).kind, 'deny');
  assert.equal(inBotWorkspace('pwsh', { command: `Get-Content ${configPath}` }).kind, 'deny');
});

test('summarizeToolCall produces short safe action summaries', () => {
  assert.match(summarizeToolCall('pwsh', { command: 'npm   test' }), /^命令：npm test$/);
  assert.match(summarizeToolCall('read', { file_path: 'notes.md' }), /^路径：notes\.md$/);
  assert.equal(summarizeToolCall('skill', { name: 'coding-standards' }), '加载技能：coding-standards');
  assert.equal(summarizeToolCall('colleague_send_attachment', { path: 'out/report.html' }), '发送附件：out/report.html');
  assert.equal(summarizeToolCall(MESSAGE_MEDIA_TOOL_NAME, { message_id: 'feishu:om_1', indices: [1, 3] }), '读取消息附件：feishu:om_1；序号 1,3');
  assert.equal(summarizeToolCall('colleague_activity', {}), '查看同事插件运行状态');
  assert.match(summarizeToolCall(CODING_DELEGATION_TOOL_NAME, { expert: 'codex', task: '修复测试失败' }), /^委派编码任务：codex · 修复测试失败/);
  assert.equal(summarizeToolCall(CODING_CHANGES_TOOL_NAME, { action: 'review' }), '编码任务改动：查看差异');
  assert.match(summarizeToolCall(CODING_CHANGES_TOOL_NAME, { action: 'apply' }), /^编码任务改动：应用到主工作区/);
  assert.equal(summarizeToolCall(CODING_CHANGES_TOOL_NAME, { action: 'discard' }), '编码任务改动：丢弃并移除工作树');
  assert.match(summarizeToolCall('grep', { path: 'src', pattern: 'TODO' }), /路径：src；模式：TODO/);
  assert.match(summarizeToolCall('apply_patch', { input: '*** Begin Patch\n*** Update File: a.md\n*** End Patch' }), /修改文件：a\.md/);
  assert.match(summarizeToolCall('web_search', { queries: ['部署', '回滚'] }), /搜索：部署；回滚/);
  assert.equal(
    summarizeToolCall('subagent', { name: 'reviewer', description: '审查卡片改动' }),
    '委派子任务：reviewer · 审查卡片改动',
  );
  assert.equal(summarizeToolCall('send_message', { agent: 'reviewer', message: '补充测试' }), '给子任务发消息：reviewer');
  assert.equal(summarizeToolCall('wait_agent', {}), '等待子任务完成');
  assert.equal(summarizeToolCall('team_task_update', { task_id: 'task-1', action: 'complete' }), '更新任务：task-1（complete）');
  assert.match(
    summarizeToolCall('cua_run_code', { description: '打开设置页', code: 'const app = await cua.getApp("设置");\nawait app.activate();' }),
    /^电脑操作：打开设置页；代码：const app = await cua\.getApp\("设置"\);…（\d+ 字）$/,
  );
  assert.match(summarizeToolCall('cua_run_code', { code: 'const app = await cua.getApp("设置");' }), /^代码：/);
  assert.ok(summarizeToolCall('pwsh', { command: 'x'.repeat(1000) }).length <= 320);
});
