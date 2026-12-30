// 飞书权限点按最小权限维护：只列当前功能实际用到的 scope，宽权限（如 im:chat）不替代多个窄权限。
// 增删或替换这里时，补齐/创建扫码会把当前清单记为同事的权限基线，缺失项由服务提示去“补齐权限”。
export const REGISTRATION_SCOPES = Object.freeze([
  'im:message.group_msg',
  'im:message.group_msg.include_bot:read',
  'im:message.p2p_msg:readonly',
  'im:message.reactions:write_only',
  'im:message:readonly',
  'im:message:send_as_bot',
  'im:chat:read',
  'im:chat.members:read',
  'contact:user.base:readonly',
  'cardkit:card:write',
  'im:resource',
]);

export const PERMISSION_DENIED_CODE = 99991672;

// 飞书权限错误的 msg 形如 "One of the following scopes is required: [im:chat:readonly, im:chat, ...]"。
export function extractPermissionScopes(message) {
  if (typeof message !== 'string') return [];
  const match = message.match(/\[([a-z0-9_.:,\-\s]+)\]/i);
  if (!match) return [];
  return match[1]
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => /^[a-z0-9_.-]+:[a-z0-9_.:-]+$/i.test(scope));
}
