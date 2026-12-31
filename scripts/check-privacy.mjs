#!/usr/bin/env node
// 公开仓库隐私/敏感信息兜底扫描：扫描所有 git tracked 文件与当前 HEAD 提交信息。
// 规则只做模式匹配，不能替代人工判断；内部命名列表请按需追加，且不要把真实值写进注释或文档。
import { execSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

const BINARY_EXT = /\.(gif|png|jpe?g|webp|ico|pdf|zip|gz|tgz|jar|exe|dll|so|dylib|woff2?|ttf|mp4|mp3|wav|sqlite)$/i;
const ALLOWED_LOCAL_USERS = new Set(['example', 'demo', 'test', 'user', 'public', 'runner', 'default']);
const FAKE_WINDOWS_USERS = new Set(['example']);

const INTERNAL_TERMS = [
  'byte' + 'dance',
  'b' + 'npm',
  'byted' + '.org',
  '\u5b57\u8282\u8df3\u52a8',
];

function isAllowedFeishuId(value) {
  return /(?:demo|example|test|placeholder)/i.test(value)
    || /^[a-z]+_x{4,}$/i.test(value)
    || /0{10,}/.test(value);
}

function isAllowedEmail(value) {
  const domain = value.slice(value.lastIndexOf('@') + 1).toLowerCase();
  return domain === 'example.com'
    || domain === 'example.org'
    || domain === 'example.net'
    || domain.endsWith('.example')
    || domain.endsWith('.invalid');
}

function isAllowedLocalPath(value, kind) {
  if (kind === 'windows') {
    const name = value.split('\\')[2] ?? '';
    return FAKE_WINDOWS_USERS.has(name.toLowerCase());
  }
  const name = value.split('/').pop() ?? '';
  return ALLOWED_LOCAL_USERS.has(name.toLowerCase());
}

function isFakeSecretFixture(line, match) {
  if (line.includes('abcdefghijklmnopqrstuvwx') || line.includes('MIIsecretdata')) return true;
  if (/example\.com|EXAMPLE|fixture/i.test(line)) return true;
  return false;
}

const RULES = [
  {
    name: 'feishu-id',
    re: /(?<![A-Za-z0-9_])(?:oc|om|ou|on|cli)_[A-Za-z0-9]{16,}/g,
    allow: (m) => isAllowedFeishuId(m[0]),
  },
  {
    name: 'email',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    allow: (m) => isAllowedEmail(m[0]),
  },
  {
    name: 'local-user-path',
    re: /[A-Za-z]:\\Users\\([^\\\s`'"）)】,，。；;]+)/g,
    allow: (m) => isAllowedLocalPath(m[0], 'windows'),
  },
  {
    name: 'local-user-path',
    re: /(?:\/Users|\/home)\/([A-Za-z0-9_.-]+)/g,
    allow: (m) => isAllowedLocalPath(m[0], 'unix'),
  },
  {
    name: 'secret',
    re: /(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g,
    allow: (m, line) => isFakeSecretFixture(line, m[0]),
  },
  {
    name: 'internal-term',
    re: new RegExp(INTERNAL_TERMS.join('|'), 'gi'),
    allow: () => false,
  },
];

function mask(value) {
  const text = String(value);
  if (text.length <= 6) return '***';
  return `${text.slice(0, 4)}***${text.slice(-2)}`;
}

function scanText(label, text, findings) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(line)) !== null) {
        if (rule.allow(match, line)) continue;
        findings.push({ label, line: i + 1, rule: rule.name, sample: mask(match[0]) });
      }
    }
  }
}

const tracked = execSync('git -c core.quotepath=false ls-files', { encoding: 'utf8' })
  .trim()
  .split(/\r?\n/)
  .filter(Boolean);

const findings = [];
let scanned = 0;
for (const file of tracked) {
  if (BINARY_EXT.test(file)) continue;
  let text;
  try {
    if (statSync(file).size > 8 * 1024 * 1024) continue;
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\u0000')) continue;
  scanned += 1;
  scanText(file, text, findings);
}

try {
  const message = execSync('git log -1 --format=%B', { encoding: 'utf8' });
  scanText('[HEAD commit message]', message, findings);
} catch {
  // 没有 git 历史时只扫描工作树文件。
}

if (findings.length > 0) {
  console.error('隐私/敏感信息检查未通过：');
  for (const item of findings) {
    console.error(`  ${item.label}:${item.line} [${item.rule}] ${item.sample}`);
  }
  console.error('请改用占位符或把证据放到 docs/agent/evidence/（已忽略）；规则见 docs/agent/privacy-policy.md。');
  process.exit(1);
}

console.log(`隐私/敏感信息检查通过（扫描 ${scanned} 个文件与当前提交信息）。`);
