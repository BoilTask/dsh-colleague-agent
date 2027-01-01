import { makeAppSecretRef, makeQqAppSecretRef } from '../shared/config.js';

function assertProvider(provider) {
  const missing = ['resolve', 'describe', 'set', 'unset']
    .filter((method) => typeof provider?.[method] !== 'function');
  if (missing.length > 0) {
    throw new TypeError(`DSH 凭据服务缺少方法：${missing.join(', ')}`);
  }
}

function normalizeSecret(secret) {
  if (typeof secret !== 'string' || secret.trim() === '') {
    throw new TypeError('App Secret 不能为空');
  }
  return secret.trim();
}

export class CredentialStore {
  constructor(provider) {
    assertProvider(provider);
    this.provider = provider;
  }

  refFor(colleagueId, channel = 'feishu') {
    return channel === 'qq' ? makeQqAppSecretRef(colleagueId) : makeAppSecretRef(colleagueId);
  }

  async resolve(ref) {
    const hit = await this.provider.resolve(ref);
    return hit?.value ?? null;
  }

  async save(ref, secret) {
    await this.provider.set(ref, normalizeSecret(secret));
  }

  async remove(ref) {
    await this.provider.unset(ref);
  }

  async describe(ref) {
    const info = await this.provider.describe(ref);
    return {
      configured: info?.configured === true,
      source: info?.source ?? null,
      writable: info?.writable === true,
      masked: info?.masked ?? null,
    };
  }
}
