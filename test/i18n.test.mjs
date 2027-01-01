import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  detectMessagesLocale,
  detectTextLocale,
  normalizeLanguageMode,
  resolveLanguage,
} from '../src/shared/language.js';
import { normalizeColleague, mergeColleaguePatch } from '../src/shared/config.js';
import {
  createTranslator,
  currentLocale,
  formatMessage,
  missingTranslations,
  registerTranslations,
  translationKeys,
  withLocale,
} from '../src/host/i18n.js';
import {
  buildApprovalCard,
  buildAttachmentReviewCard,
  buildFailureCard,
  buildQuestionCard,
  buildQueuedCard,
  buildThinkingCard,
  localizedCardText,
} from '../src/host/cards.js';
import { buildActionSystemPrompt } from '../src/host/agent-runtime.js';
import { createConfigToolDefinitions, sanitizeConfigState } from '../src/host/config-tools.js';
import { API_LOCALE_HEADER, localizeApiErrorMessage, translateApiMessage } from '../src/host/api-messages.js';
import { ApiError } from '../src/host/admin-api.js';
import { resolveServiceLocale } from '../src/host/index.js';
import '../src/host/tool-title.js';
import '../src/host/approval-broker.js';
import '../src/host/question-broker.js';
import '../src/host/registration.js';
import '../src/host/index.js';

function cardText(card) {
  return JSON.stringify(card);
}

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

test('language detection picks the dominant script and falls back to DSH preference', () => {
  assert.equal(detectTextLocale('帮我看看这个错误'), 'zh-CN');
  assert.equal(detectTextLocale('Please review this pull request'), 'en-US');
  assert.equal(detectTextLocale('帮我看下 README 里的 install 步骤'), 'zh-CN');
  assert.equal(detectTextLocale('12345 !!!'), null);
  assert.equal(detectMessagesLocale(['请问怎么配置', 'ok thanks']), 'zh-CN');
  assert.equal(detectMessagesLocale(['hello world please', '请问']), 'en-US');
  assert.equal(resolveLanguage({ mode: 'auto', text: '你好', hostPreference: 'en-US' }), 'zh-CN');
  assert.equal(resolveLanguage({ mode: 'auto', text: '', hostPreference: 'en-US' }), 'en-US');
  assert.equal(resolveLanguage({ mode: 'auto', text: '', hostPreference: '', fallback: 'en-GB' }), 'en-US');
  assert.equal(resolveLanguage({ mode: 'en-US', text: '你好' }), 'en-US');
  assert.equal(resolveLanguage({ mode: 'zh-CN', text: 'hello' }), 'zh-CN');
  assert.equal(resolveLanguage({ mode: 'auto', messages: [{ contentText: 'hi' }] }), 'en-US');
});

test('language mode validation and colleague patch preservation', () => {
  assert.equal(normalizeLanguageMode(undefined), 'auto');
  assert.equal(normalizeLanguageMode('zh'), 'zh-CN');
  assert.equal(normalizeLanguageMode('en'), 'en-US');
  assert.throws(() => normalizeLanguageMode('fr'), /language/);
  const colleague = normalizeColleague(baseColleague());
  assert.equal(colleague.language, 'auto');
  const english = normalizeColleague(baseColleague({ language: 'en-US' }));
  assert.equal(english.language, 'en-US');
  const merged = mergeColleaguePatch(english, { persona: 'hello' });
  assert.equal(normalizeColleague(merged).language, 'en-US');
  assert.throws(() => normalizeColleague(baseColleague({ language: 'fr' })), /language/);
});

test('translator handles interpolation, fallback and async locale isolation', async () => {
  registerTranslations('i18n-test', {
    greet: { zh: '你好，{name}', en: 'Hello, {name}' },
  });
  assert.equal(formatMessage('x={x} y={y}', { x: 1 }), 'x=1 y={y}');
  assert.equal(currentLocale(), 'zh-CN');
  assert.equal(createTranslator('i18n-test')('greet', { name: 'A' }), '你好，A');
  assert.equal(createTranslator('i18n-test')('greet', { name: 'A' }, 'en-US'), 'Hello, A');
  assert.equal(createTranslator('i18n-test')('missing'), 'missing');
  const [first, second] = await Promise.all([
    withLocale('en-US', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return currentLocale();
    }),
    withLocale('zh-CN', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentLocale();
    }),
  ]);
  assert.equal(first, 'en-US');
  assert.equal(second, 'zh-CN');
  assert.equal(currentLocale(), 'zh-CN');
  assert.ok(translationKeys('i18n-test').includes('greet'));
});

test('all built-in translation namespaces have complete English dictionaries', () => {
  for (const namespace of ['cards', 'tool-title', 'approval-broker', 'question-broker', 'registration', 'service']) {
    assert.ok(translationKeys(namespace).length > 0, `${namespace} should be registered`);
    assert.deepEqual(missingTranslations(namespace), [], `${namespace} has missing translations`);
  }
});

test('cards render English in an English locale and keep Chinese by default', () => {
  const thinking = buildThinkingCard({ label: '小同' });
  assert.match(cardText(thinking), /正在处理/);
  assert.doesNotMatch(cardText(thinking), /Working/);
  withLocale('en-US', () => {
    assert.match(cardText(buildThinkingCard({ label: '小同' })), /Working/);
    assert.match(cardText(buildQueuedCard({ label: '小同', hint: '1 reply ahead', elapsedMs: 5000 })), /Queued/);
    assert.match(cardText(buildQueuedCard({ label: '小同', elapsedMs: 65000 })), /Elapsed 1m 5s/);
    assert.match(cardText(buildFailureCard({ label: '小同' })), /could not generate a reply/);
    assert.match(cardText(buildApprovalCard({
      label: '小同',
      requester: 'Alice',
      toolName: 'pwsh',
      summary: 'ls',
      code: 'ABC123',
      expiresAt: Date.now(),
      adminsOnly: true,
      authorizedPeople: [{ id: 'ou_user1', name: 'Alice', role: 'admin' }],
    })), /Approve once/);
    assert.match(cardText(buildQuestionCard({
      label: '小同',
      code: 'ABC123',
      questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }], kind: 'question', displayQuestion: 'Pick one', displayDetail: '', multiSelect: true }],
      questionId: 'q-1',
    })), /Submit answer/);
    assert.match(cardText(buildAttachmentReviewCard({ label: '小同', fileName: 'a.txt', status: 'checking' })), /Checking attachment/);
    assert.equal(localizedCardText('outcome.cancelled'), 'This reply was cancelled.');
  });
  assert.equal(localizedCardText('outcome.cancelled'), '已取消这次回复。');
});

test('system prompt asks the model to reply in the other party language', () => {
  const prompt = buildActionSystemPrompt({ label: '小同', persona: '' }, 'group');
  assert.match(prompt, /始终使用对方本轮消息所用的语言回复/);
});

test('config tool and sanitized state expose the per-colleague language', async () => {
  const saved = [];
  const colleague = { ...baseColleague(), enabled: true, language: 'auto' };
  const service = {
    async getState() { return { colleagues: [colleague], dshWorkspaces: [] }; },
    async saveColleague(payload) {
      saved.push(payload);
      return { colleagues: [{ ...colleague, ...payload }], dshWorkspaces: [] };
    },
  };
  const tools = createConfigToolDefinitions({ service });
  const configTool = tools.find((tool) => tool.name === 'colleague_config');
  assert.ok(configTool.parameters.properties.language);
  assert.deepEqual(configTool.parameters.properties.language.enum, ['auto', 'zh-CN', 'en-US']);
  await configTool.execute({ action: 'update', id: 'xiaotong', language: 'en-US' }, {});
  assert.equal(saved[0].language, 'en-US');
  const state = sanitizeConfigState({ colleagues: [{ ...colleague, language: 'en-US' }], dshWorkspaces: [] });
  assert.equal(state.colleagues[0].language, 'en-US');
  assert.equal(sanitizeConfigState({ colleagues: [colleague], dshWorkspaces: [] }).colleagues[0].language, 'auto');
});

test('DSH detail metadata points each locale at its own packaged README', () => {
  const root = new URL('../', import.meta.url);
  const zh = JSON.parse(readFileSync(new URL('locale/zh.json', root), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('locale/en.json', root), 'utf8'));
  assert.equal(zh.meta.detail, 'README.md');
  assert.equal(en.meta.detail, 'README.en.md');
  for (const detail of [zh.meta.detail, en.meta.detail]) {
    assert.equal(existsSync(new URL(detail, root)), true, `${detail} should exist`);
  }
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.ok(pkg.files.includes('README.md'));
  assert.ok(pkg.files.includes('README.en.md'));
  assert.ok(pkg.files.includes('locale/*.json'));
});

test('authorized people roles render in the active language', () => {
  const card = (locale) => withLocale(locale, () => buildApprovalCard({
    label: '小同',
    requester: 'Alice',
    toolName: 'pwsh',
    summary: 'ls',
    code: 'ABC123',
    expiresAt: Date.now(),
    authorizedPeople: [
      { id: 'ou_a', name: 'Alice', role: 'admin+triggerer' },
      { id: 'ou_b', name: 'Bob', role: 'triggerer' },
    ],
  }));
  const en = cardText(card('en-US'));
  assert.match(en, /administrator \/ triggerer/);
  assert.match(en, /triggerer/);
  assert.doesNotMatch(en, /管理员|触发者/);
  const zh = cardText(card('zh-CN'));
  assert.match(zh, /管理员\/触发者/);
  assert.match(zh, /触发者/);
});

test('admin API messages translate known validation and service errors', () => {
  assert.equal(API_LOCALE_HEADER, 'x-colleague-locale');
  assert.equal(translateApiMessage('不能为空', 'en-US'), 'must not be empty');
  assert.equal(translateApiMessage('不能为空', 'zh-CN'), '不能为空');
  assert.equal(translateApiMessage('长度不能超过 40', 'en-US'), 'must be at most 40 characters');
  assert.equal(translateApiMessage('群 ID 格式不正确：bad', 'en-US'), 'group ID has an invalid format: bad');
  assert.equal(translateApiMessage('不支持字段：foo、bar', 'en-US'), 'Unsupported fields: foo, bar');
  assert.equal(translateApiMessage('找不到同事：xiaotong', 'en-US'), 'Colleague not found: xiaotong');
  assert.equal(translateApiMessage('默认工作区 指向的工作区不存在：ws-x', 'en-US'), 'The default workspace does not exist: ws-x');
  assert.equal(translateApiMessage('找不到记忆：mem_1', 'en-US'), 'Memory not found: mem_1');
  assert.equal(translateApiMessage('未知错误', 'en-US'), 'Unknown error');
  assert.equal(
    localizeApiErrorMessage(new ApiError(400, '模型配置无效：models.primary.provider: 不能为空'), 'en-US'),
    'Invalid model configuration: models.primary.provider: must not be empty',
  );
  assert.equal(
    localizeApiErrorMessage(new Error('无法读取配置文件 C:/x/config.json：boom'), 'en-US'),
    'Could not read the configuration file C:/x/config.json: boom',
  );
});

test('service locale without a DSH resolver keeps a deterministic Chinese default', () => {
  assert.equal(resolveServiceLocale({ language: 'auto' }, null, null), 'zh-CN');
  assert.equal(resolveServiceLocale({ language: 'auto' }, null, () => 'en-US'), 'en-US');
  assert.equal(resolveServiceLocale({ language: 'auto' }, { contentText: '你好' }, () => 'en-US'), 'zh-CN');
  assert.equal(resolveServiceLocale({ language: 'en-US' }, { contentText: '你好' }, null), 'en-US');
  assert.ok(['zh-CN', 'en-US'].includes(
    resolveServiceLocale({ language: 'auto' }, null, () => { throw new Error('unavailable'); }),
  ));
});
