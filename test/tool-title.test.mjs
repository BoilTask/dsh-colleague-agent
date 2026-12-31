import assert from 'node:assert/strict';
import test from 'node:test';
import { missingTranslations, translate, translationKeys, withLocale } from '../src/host/i18n.js';
import {
  describeToolCall,
  describeToolHint,
  TOOL_TITLE_I18N_NAMESPACE,
} from '../src/host/tool-title.js';

function describe(name, args) {
  const result = describeToolCall(name, JSON.stringify(args));
  return { action: result.action, known: result.known, target: result.target };
}

function describeIn(locale, name, args) {
  const result = withLocale(locale, () => describeToolCall(name, JSON.stringify(args)));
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

test('English locale localizes common tool titles while preserving argument summaries', () => {
  assert.deepEqual(describeIn('en-US', 'read', { file_path: 'src/host/tool-title.js' }), {
    action: 'Read',
    known: true,
    target: 'tool-title.js',
  });
  assert.deepEqual(describeIn('en-US', 'pwsh', { description: 'Run the i18n tests', command: 'node --test' }), {
    action: 'Run command',
    known: true,
    target: 'Run the i18n tests',
  });
  assert.deepEqual(describeIn('en-US', 'pwsh', { command: 'node --test' }), {
    action: 'Run command',
    known: true,
    target: 'node --test',
  });
  assert.deepEqual(describeIn('en-US', 'web_search', { queries: ['tool title i18n', 'node test runner'] }), {
    action: 'Search web',
    known: true,
    target: 'tool title i18n, node test runner',
  });
  assert.deepEqual(describeIn('en-US', 'colleague_switch_workspace', { workspace: 'project', subdir: 'packages/app' }), {
    action: 'Switch workspace',
    known: true,
    target: 'project / packages/app',
  });
  assert.deepEqual(describeIn('en-US', 'lsp', { operation: 'hover' }), {
    action: 'View symbol info',
    known: true,
    target: 'hover',
  });
});

test('optional locale overrides the ambient locale and defaults to currentLocale()', () => {
  const explicit = describeToolCall('read', JSON.stringify({ file_path: 'src/a.js' }), null, 'en-US');
  assert.equal(explicit.action, 'Read');
  assert.equal(explicit.target, 'a.js');

  const overridden = withLocale('zh-CN', () => (
    describeToolCall('read', JSON.stringify({ file_path: 'src/a.js' }), null, 'en-US')
  ));
  assert.equal(overridden.action, 'Read');

  const ambient = withLocale('en-US', () => (
    describeToolCall('web_search', JSON.stringify({ query: 'i18n' }))
  ));
  assert.equal(ambient.action, 'Search web');
  assert.equal(ambient.target, 'i18n');

  const defaultLocale = describeToolCall('read', JSON.stringify({ file_path: 'src/a.js' }));
  assert.equal(defaultLocale.action, '读取');
  assert.equal(defaultLocale.target, 'a.js');
});

test('English MCP titles keep known and unknown fallback behavior', () => {
  assert.deepEqual(describeIn('en-US', 'mcp__datapro__dataPro_search', { query: 'EV sales' }), {
    action: 'Search data',
    known: true,
    target: 'dataPro_search · EV sales',
  });
  assert.deepEqual(describeIn('en-US', 'mcp__dbx__dbx_query', { connection_name: 'prod', sql: 'select 1', limit: 10 }), {
    action: 'Query database',
    known: true,
    target: 'dbx_query · select 1',
  });
  const unknown = describeToolCall('mcp__demo__lookup', JSON.stringify({ mode: 'fast', id: 42 }), null, 'en-US');
  assert.equal(unknown.action, 'Tool call');
  assert.equal(unknown.known, false);
  assert.equal(unknown.target, 'demo · lookup');
  assert.equal(unknown.targetAsCode, true);
  const unknownChinese = describeToolCall('mcp__demo__lookup', JSON.stringify({ mode: 'fast', id: 42 }));
  assert.equal(unknownChinese.action, '工具调用');
  assert.equal(unknownChinese.known, false);
  assert.equal(unknownChinese.target, 'demo · lookup');
});

test('team task summaries localize every action label', () => {
  const englishActions = {
    claim: 'Claim',
    release: 'Release',
    edit: 'Edit',
    set_dependencies: 'Set dependencies',
    complete: 'Complete',
    reopen: 'Reopen',
    reassign: 'Reassign',
    delete: 'Delete',
  };
  for (const [action, label] of Object.entries(englishActions)) {
    const result = describeToolCall(
      'team_task_update',
      JSON.stringify({ task_id: 'task-7', action }),
      null,
      'en-US',
    );
    assert.equal(result.action, 'Update team task');
    assert.equal(result.target, 'task-7');
    assert.equal(result.targetExtra, `(${label})`);
  }
  const chinese = describeToolCall('team_task_update', JSON.stringify({ task_id: 'task-7', action: 'claim' }));
  assert.equal(chinese.action, '更新团队任务');
  assert.equal(chinese.target, 'task-7');
  assert.equal(chinese.targetExtra, '（认领）');
});

test('English summaries localize file counts and other fixed fragments', () => {
  const patchInput = [
    '*** Begin Patch',
    '*** Add File: a.js',
    '+const a = 1;',
    '*** Update File: nested/b.js',
    '@@',
    '*** End Patch',
  ].join('\n');
  const patch = describeToolCall('apply_patch', JSON.stringify({ input: patchInput }), null, 'en-US');
  assert.equal(patch.action, 'Edit');
  assert.equal(patch.target, 'a.js');
  assert.equal(patch.targetExtra, '(2 files)');

  const patchChinese = describeToolCall('apply_patch', JSON.stringify({ input: patchInput }));
  assert.equal(patchChinese.action, '编辑');
  assert.equal(patchChinese.target, 'a.js');
  assert.equal(patchChinese.targetExtra, '等 2 个文件');

  const present = describeToolCall(
    'present',
    JSON.stringify({ files: [{ path: 'out/a.html' }, { path: 'out/b.html' }] }),
    null,
    'en-US',
  );
  assert.equal(present.action, 'Deliver files');
  assert.equal(present.target, 'a.html');
  assert.equal(present.targetExtra, '(2 files)');

  assert.deepEqual(describeIn('en-US', 'timeline_tasks', { tasks: [{ id: 'a' }, { id: 'b' }] }), {
    action: 'Update task tree',
    known: true,
    target: '2 tasks',
  });
  assert.deepEqual(describeIn('en-US', 'render_ui', { spec: { title: 'Compare', items: [{ type: 'callout' }, { type: 'table' }] } }), {
    action: 'Render UI',
    known: true,
    target: 'Compare · 2 elements',
  });
  assert.deepEqual(describeIn('en-US', 'validate_dsh_ui', { spec: '{"items":[1,2]}' }), {
    action: 'Validate UI',
    known: true,
    target: '2 elements',
  });
  assert.deepEqual(describeIn('en-US', 'write_visual_file', { content: '<div>hi</div>' }), {
    action: 'Write visual',
    known: true,
    target: '13 characters',
  });
  assert.deepEqual(describeIn('en-US', 'colleague_route_midrun_messages', { decisions: [{}, {}] }), {
    action: 'Classify new messages',
    known: true,
    target: '2 items',
  });
  assert.deepEqual(describeIn('en-US', 'future_tool', { names: ['a', 'b', 'c', 'd'] }), {
    action: 'Tool call',
    known: false,
    target: 'future_tool · a, b, c (4 items)',
  });
});

test('redaction logic is preserved and its placeholder follows the locale', () => {
  const rawArguments = JSON.stringify({
    command: 'curl -H "Authorization: Bearer abc.def" https://example.test --token=supersecret',
  });
  const chinese = describeToolCall('pwsh', rawArguments);
  assert.match(chinese.target, /Bearer \[已隐藏\]/);
  assert.match(chinese.target, /--token \[已隐藏\]/);
  assert.doesNotMatch(chinese.target, /supersecret|abc\.def/);

  const english = describeToolCall('pwsh', rawArguments, null, 'en-US');
  assert.match(english.target, /Bearer \[hidden\]/);
  assert.match(english.target, /--token \[hidden\]/);
  assert.doesNotMatch(english.target, /已隐藏|supersecret|abc\.def/);
});

test('English fallbacks and presentCall hints keep existing precedence', () => {
  const definition = { presentCall: (args) => ({ title: `Read ${args.topic}` }) };
  const rawArguments = JSON.stringify({ topic: 'Timeline' });
  const hint = describeToolHint(definition, rawArguments, 'en-US');
  assert.deepEqual(hint, { title: 'Read Timeline' });
  const withHint = describeToolCall('future_tool', rawArguments, hint, 'en-US');
  assert.equal(withHint.action, 'Read Timeline');
  assert.equal(withHint.known, true);
  assert.equal(withHint.target, 'Timeline');
  const withoutHint = describeToolCall('future_tool', rawArguments, null, 'en-US');
  assert.equal(withoutHint.action, 'Tool call');
  assert.equal(withoutHint.known, false);
  assert.equal(withoutHint.target, 'future_tool · Timeline');
  const noName = describeToolCall('', JSON.stringify({ description: 'do something' }), null, 'en-US');
  assert.equal(noName.action, 'Tool call');
  assert.equal(noName.known, false);
  assert.equal(noName.target, 'Tool · do something');
});

test('tool-title dictionary is complete and wired for every fixed label', () => {
  const namespace = TOOL_TITLE_I18N_NAMESPACE;
  assert.equal(namespace, 'tool-title');
  assert.deepEqual(missingTranslations(namespace), []);
  const keys = translationKeys(namespace);
  assert.ok(keys.length > 0);
  for (const key of keys) {
    for (const locale of ['zh-CN', 'en-US']) {
      const value = translate(namespace, key, {}, locale);
      assert.equal(typeof value, 'string', `${locale} ${key}`);
      assert.notEqual(value.trim(), '', `${locale} ${key}`);
      assert.notEqual(value, key, `${locale} ${key}`);
    }
  }
  for (const key of ['tool.read', 'tool.pwsh', 'tool.web_search', 'tool.colleague_switch_workspace', 'lsp.hover', 'mcp.dbx', 'team_task.claim', 'summary.more_files', 'redaction.hidden', 'fallback.tool_call']) {
    assert.ok(keys.includes(key), `missing ${key}`);
  }
  for (const key of keys.filter((item) => item.startsWith('tool.'))) {
    const name = key.slice('tool.'.length);
    for (const locale of ['zh-CN', 'en-US']) {
      assert.equal(
        describeToolCall(name, '{}', null, locale).action,
        translate(namespace, key, {}, locale),
        `${locale} ${key}`,
      );
    }
  }
  for (const key of keys.filter((item) => item.startsWith('lsp.'))) {
    const operation = key.slice('lsp.'.length);
    for (const locale of ['zh-CN', 'en-US']) {
      assert.equal(
        describeToolCall('lsp', JSON.stringify({ operation }), null, locale).action,
        translate(namespace, key, {}, locale),
        `${locale} ${key}`,
      );
    }
  }
  for (const key of keys.filter((item) => item.startsWith('mcp.'))) {
    const server = key.slice('mcp.'.length);
    for (const locale of ['zh-CN', 'en-US']) {
      const result = describeToolCall(`mcp__${server}__demo`, JSON.stringify({ query: 'q' }), null, locale);
      assert.equal(result.action, translate(namespace, key, {}, locale), `${locale} ${key}`);
      assert.equal(result.known, true, `${locale} ${key}`);
    }
  }
  for (const key of keys.filter((item) => item.startsWith('team_task.'))) {
    const action = key.slice('team_task.'.length);
    for (const locale of ['zh-CN', 'en-US']) {
      const result = describeToolCall(
        'team_task_update',
        JSON.stringify({ task_id: 'T1', action }),
        null,
        locale,
      );
      assert.equal(
        result.targetExtra,
        translate(
          namespace,
          'summary.team_task_action',
          { action: translate(namespace, key, {}, locale) },
          locale,
        ),
        `${locale} ${key}`,
      );
    }
  }
});
