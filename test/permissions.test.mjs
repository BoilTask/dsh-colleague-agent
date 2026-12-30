import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractPermissionScopes,
  PERMISSION_DENIED_CODE,
  REGISTRATION_SCOPES,
} from '../src/host/permissions.js';

test('registration scopes use current scope names without the legacy chat readonly scope', () => {
  assert.equal(REGISTRATION_SCOPES.includes('im:chat:readonly'), false);
  assert.equal(REGISTRATION_SCOPES.includes('im:chat:read'), true);
  assert.equal(REGISTRATION_SCOPES.includes('im:chat.members:read'), true);
  assert.equal(new Set(REGISTRATION_SCOPES).size, REGISTRATION_SCOPES.length);
});

test('permission helpers extract the acceptable scopes from Feishu denial messages', () => {
  const message = '发送消息失败（code 99991672）：Access denied. One of the following scopes is required: '
    + '[im:message:send_as_bot, im:message]. 应用尚未开通所需的应用身份权限：[im:message:send_as_bot, im:message]';
  assert.equal(PERMISSION_DENIED_CODE, 99991672);
  assert.deepEqual(extractPermissionScopes(message), ['im:message:send_as_bot', 'im:message']);
  assert.deepEqual(extractPermissionScopes('plain denial without a scope list'), []);
  assert.deepEqual(extractPermissionScopes(null), []);
});
