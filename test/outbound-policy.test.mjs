import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  REVIEW_EXCERPT_CHARS,
  isCredentialLikeFileName,
  loadKnownSecretValues,
  readAttachmentContent,
  redactSensitiveText,
} from '../src/host/outbound-policy.js';
import { buildAuthorization, isAdminBatchTriggered, isAdminTriggered } from '../src/host/interaction-auth.js';

test('redactSensitiveText masks known secret values and common credential patterns', () => {
  const raw = [
    '已知值 super-secret-value-123 不应出现',
    'OpenAI: sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    'Authorization: Bearer abcdefghijklmnop',
    'APP_SECRET=realvalue12345',
    '私钥：-----BEGIN PRIVATE KEY-----\\nMIIsecretdata\\n-----END PRIVATE KEY-----',
    '链接 https://user:pass123456@example.com/path',
  ].join('\n');
  const result = redactSensitiveText(raw, ['super-secret-value-123']);
  assert.equal(result.redacted, true);
  for (const value of ['super-secret-value-123', 'sk-proj-abcdefghijklmnopqrstuvwxyz123456', 'abcdefghijklmnop', 'realvalue12345', 'MIIsecretdata', 'pass123456']) {
    assert.equal(result.text.includes(value), false, `敏感值不应保留：${value}`);
  }
  assert.match(result.text, /\[已脱敏\]/);
  assert.match(result.text, /\[已脱敏密钥\]/);
  assert.match(result.text, /Bearer \[已脱敏\]/);
  assert.match(result.text, /\[已脱敏的私钥\]/);
  assert.ok(result.kinds.includes('known-secret'));
  assert.ok(result.kinds.includes('credential-assignment'));
  assert.ok(result.kinds.includes('private-key'));
});

test('redactSensitiveText keeps harmless text and placeholder values unchanged', () => {
  const harmless = '这里只有普通说明和示例命令，没有凭据。';
  assert.deepEqual(redactSensitiveText(harmless, ['unused-secret-value']), {
    text: harmless,
    redacted: false,
    kinds: [],
  });
  assert.equal(redactSensitiveText('API_KEY=your_api_key_here').redacted, false);
  assert.equal(redactSensitiveText('password: ${PASSWORD}').redacted, false);
});

test('loadKnownSecretValues only reads credential-like environment values', () => {
  const values = loadKnownSecretValues({
    APP_SECRET: 'abcdefgh12345678',
    OTHER_TOKEN: 'token-value-123',
    PATH: 'C:/not-a-secret',
    SHORT_KEY: 'abc',
  });
  assert.deepEqual(values.sort(), ['abcdefgh12345678', 'token-value-123'].sort());
});

test('credential-like file names are recognized while examples and reports stay allowed', () => {
  for (const name of ['.env', '.env.local', 'server.key', 'id_rsa', 'cert.p12', 'secrets.json', 'credentials']) {
    assert.equal(isCredentialLikeFileName(name), true, name);
  }
  for (const name of ['.env.example', '.env.sample', 'report.html', 'photo.png', 'README.md', 'notes.txt']) {
    assert.equal(isCredentialLikeFileName(name), false, name);
  }
});

test('readAttachmentContent extracts bounded text and rejects binary or oversized files', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-outbound-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const longText = `开头${'a'.repeat(REVIEW_EXCERPT_CHARS + 20)}结尾`;
  const textPath = path.join(dir, 'notes.md');
  await writeFile(textPath, longText);
  const text = await readAttachmentContent(textPath);
  assert.equal(text.extractable, true);
  assert.equal(text.truncated, true);
  assert.ok(text.excerpt.length <= REVIEW_EXCERPT_CHARS);
  assert.equal(text.excerpt.startsWith('开头'), true);
  assert.equal(text.excerpt.endsWith('结尾'), true);
  assert.match(text.excerpt, /中间省略/);
  assert.equal(text.text.length, longText.length);

  const binaryPath = path.join(dir, 'photo.png');
  await writeFile(binaryPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal((await readAttachmentContent(binaryPath)).extractable, false);

  const nulPath = path.join(dir, 'data.txt');
  await writeFile(nulPath, Buffer.from([0x61, 0x00, 0x62]));
  assert.equal((await readAttachmentContent(nulPath)).extractable, false);

  const smallCap = await readAttachmentContent(textPath, { maxBytes: 10 });
  assert.equal(smallCap.extractable, false);
  assert.match(smallCap.reason, /过大/);
});

test('admin authorization helpers treat only the whitelist as admins and require all triggerers to be admins for batch bypass', () => {
  const colleague = { approvals: { whitelist: ['ou_admin'] } };
  assert.equal(isAdminTriggered(colleague, [{ id: 'ou_admin' }, { id: 'ou_guest' }]), true);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin' }, { id: 'ou_guest' }]), false);
  assert.equal(isAdminBatchTriggered(colleague, [{ id: 'ou_admin' }]), true);
  assert.equal(isAdminBatchTriggered(colleague, []), false);
  assert.equal(isAdminBatchTriggered({ approvals: { whitelist: [] } }, [{ id: 'ou_admin' }]), false);
  const strict = buildAuthorization(colleague, [{ id: 'ou_guest', name: '访客' }], { adminsOnly: true });
  assert.deepEqual([...strict.ids], ['ou_admin']);
  assert.deepEqual(strict.list.map((item) => item.role), ['admin']);
  const regular = buildAuthorization(colleague, [{ id: 'ou_guest', name: '访客' }]);
  assert.equal(regular.ids.has('ou_guest'), true);
});
