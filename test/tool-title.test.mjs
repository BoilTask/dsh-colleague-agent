import assert from 'node:assert/strict';
import test from 'node:test';
import { describeToolCall, describeToolHint } from '../src/host/tool-title.js';

function describe(name, args) {
  const result = describeToolCall(name, JSON.stringify(args));
  return { action: result.action, known: result.known, target: result.target };
}

test('MCP tools map to server actions and pick semantic argument summaries', () => {
  assert.deepEqual(describe('mcp__datapro__dataPro_search', { query: '新能源汽车销量' }), {
    action: '检索数据',
    known: true,
    target: 'dataPro_search · 新能源汽车销量',
  });
  assert.deepEqual(describe('mcp__dbx__dbx_query', { connection_name: 'prod', sql: 'select 1', limit: 10 }), {
    action: '查询数据库',
    known: true,
    target: 'dbx_query · select 1',
  });
  assert.deepEqual(describe('mcp__tdesign-mcp-server__get-component-docs', { framework: 'vue-next', names: ['Button', 'Dialog'] }), {
    action: '查组件文档',
    known: true,
    target: 'get-component-docs · Button, Dialog',
  });
  assert.deepEqual(describe('mcp__deja__deja', { mode: 'recall', q: 'tool-title.js' }), {
    action: '检索历史',
    known: true,
    target: 'deja · tool-title.js',
  });
  const unknown = describeToolCall('mcp__demo__lookup', JSON.stringify({ mode: 'fast', id: 42 }));
  assert.equal(unknown.action, '工具调用');
  assert.equal(unknown.known, false);
  assert.equal(unknown.target, 'demo · lookup');
  assert.equal(unknown.targetAsCode, true);
});

test('newer tools get static titles and no longer render raw JSON or empty braces', () => {
  assert.deepEqual(describe('timeline_tree', { action: 'start', title: '排查', description: '对比方案' }), {
    action: '查看任务树',
    known: true,
    target: '对比方案',
  });
  assert.deepEqual(describe('timeline_tasks', { tasks: [{ id: 'a' }, { id: 'b' }] }), {
    action: '更新任务树',
    known: true,
    target: '2 个任务',
  });
  assert.deepEqual(describe('render_ui', { spec: { title: '对比', items: [{ type: 'callout' }, { type: 'table' }] } }), {
    action: '渲染卡片',
    known: true,
    target: '对比 · 2 个元素',
  });
  assert.deepEqual(describe('validate_dsh_ui', { spec: '{"items":[1,2]}' }), {
    action: '校验卡片',
    known: true,
    target: '2 个元素',
  });
  assert.deepEqual(describe('write_visual_file', { content: '<div>hi</div>' }), {
    action: '写入可视化',
    known: true,
    target: '13 字符',
  });
  assert.deepEqual(describe('deja_blame', { path: 'src/host/cards.js' }), {
    action: '查改动原因',
    known: true,
    target: 'cards.js',
  });
  assert.deepEqual(describe('exit_worktree', {}), { action: '退出工作树', known: true, target: '' });
  assert.deepEqual(describe('colleague_activity', {}), { action: '查看运行状态', known: true, target: '' });
  assert.deepEqual(describe('unknown_tool', { x: 1 }), { action: '工具调用', known: false, target: 'unknown_tool' });
  assert.deepEqual(describe('unknown_tool', {}), { action: '工具调用', known: false, target: 'unknown_tool' });
});

test('present steps summarize file name and count', () => {
  assert.deepEqual(describe('present', { files: [{ path: 'out/report.html', description: '报告' }] }), {
    action: '交付文件',
    known: true,
    target: 'report.html',
  });
  const many = describeToolCall('present', JSON.stringify({ files: [{ path: 'a.html' }, { path: 'b.html' }] }));
  assert.equal(many.target, 'a.html');
  assert.equal(many.targetExtra, '等 2 个文件');
});

test('runtime presentCall hints fill the title for tools without a static title', () => {
  const definition = { presentCall: (args) => ({ card: 'generic', title: `Read ${args.topic}` }) };
  const rawArguments = JSON.stringify({ topic: 'Timeline' });
  const hint = describeToolHint(definition, rawArguments);
  assert.deepEqual(hint, { title: 'Read Timeline' });
  const described = describeToolCall('future_tool', rawArguments, hint);
  assert.equal(described.action, 'Read Timeline');
  assert.equal(described.known, true);
  assert.equal(described.target, 'Timeline');

  const staticTitle = describeToolCall('read', JSON.stringify({ file_path: 'src/a.js' }), { title: 'Hint' });
  assert.equal(staticTitle.action, '读取');
  assert.equal(describeToolHint({ presentCall: () => { throw new Error('boom'); } }, rawArguments), null);
  assert.equal(describeToolHint({ presentCall: () => ({ title: '  ' }) }, rawArguments), null);
  assert.equal(describeToolHint(definition, 'not json'), null);
  assert.equal(describeToolHint(null, rawArguments), null);
  const withoutHint = describeToolCall('future_tool', rawArguments);
  assert.equal(withoutHint.action, '工具调用');
  assert.equal(withoutHint.target, 'future_tool · Timeline');
});
