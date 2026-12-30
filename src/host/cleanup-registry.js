import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const REGISTRY_VERSION = 1;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const CHANGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export class CleanupRegistryError extends Error {}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function configFingerprint(colleague) {
  return createHash('sha256').update(stableStringify(colleague ?? null)).digest('hex');
}

async function writeJsonAtomic(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  let renamed = false;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(tempPath, filePath);
      renamed = true;
      break;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  if (!renamed) throw lastError;
}

function assertChangeId(changeId) {
  if (typeof changeId !== 'string' || !CHANGE_ID_PATTERN.test(changeId)) {
    throw new CleanupRegistryError('清理登记 changeId 非法');
  }
}

export class CleanupRegistry {
  constructor({ dataDir, now = Date.now, logger = console } = {}) {
    if (typeof dataDir !== 'string' || dataDir === '') throw new TypeError('CleanupRegistry 需要 dataDir');
    this.dataDir = dataDir;
    this.registryPath = path.join(dataDir, 'cleanup-registry.json');
    this.commitsDir = path.join(dataDir, 'cleanup-commits');
    this.now = typeof now === 'function' ? now : Date.now;
    this.logger = logger;
    this.entries = [];
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return this.list();
    let raw;
    try {
      raw = await readFile(this.registryPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.entries = [];
        this.loaded = true;
        return [];
      }
      throw new CleanupRegistryError(`读取清理登记失败：${error instanceof Error ? error.message : String(error)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new CleanupRegistryError(`清理登记损坏：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== REGISTRY_VERSION || !Array.isArray(parsed.entries)) {
      throw new CleanupRegistryError('清理登记结构非法');
    }
    this.entries = parsed.entries.filter((entry) => entry && typeof entry.changeId === 'string');
    this.loaded = true;
    return this.list();
  }

  async save() {
    await writeJsonAtomic(this.registryPath, {
      version: REGISTRY_VERSION,
      updatedAt: this.now(),
      entries: this.entries,
    });
  }

  list() {
    return this.entries.map((entry) => ({ ...entry }));
  }

  get(changeId) {
    const hit = this.entries.find((entry) => entry.changeId === changeId);
    return hit ? { ...hit } : null;
  }

  async #replace(entry) {
    const index = this.entries.findIndex((item) => item.changeId === entry.changeId);
    if (index >= 0) this.entries[index] = entry;
    else this.entries.push(entry);
    await this.save();
    return { ...entry };
  }

  async beginDelete({
    colleagueId, appId = '', brand = 'feishu', credentialRef = '', identityEpoch = 0,
    configFingerprintBefore = null, dbInstanceId = null, deletingLifecycleEpoch = 1, retentionDays = 30,
  }) {
    const at = this.now();
    const days = Math.min(Math.max(Math.trunc(Number(retentionDays) || 30), 1), 365);
    const entry = {
      changeId: randomUUID(),
      colleagueId,
      appId,
      brand,
      credentialRef,
      identity_epoch_at_delete: Math.trunc(Number(identityEpoch) || 0),
      config_fingerprint_before: configFingerprintBefore,
      db_instance_id: dbInstanceId,
      deleting_lifecycle_epoch: Math.max(1, Math.trunc(Number(deletingLifecycleEpoch) || 1)),
      deletedAt: null,
      status: 'preparing',
      pending_cleanup: [],
      retain_until: at + days * ONE_DAY_MS,
      retention_days: days,
      createdAt: at,
      updatedAt: at,
    };
    return await this.#replace(entry);
  }

  async markCommitted(changeId, { configFingerprintAfter = undefined } = {}) {
    assertChangeId(changeId);
    const entry = this.entries.find((item) => item.changeId === changeId);
    if (!entry) throw new CleanupRegistryError(`清理登记不存在：${changeId}`);
    if (entry.status === 'preparing') {
      entry.status = 'committed';
      entry.deletedAt = entry.deletedAt ?? this.now();
    }
    if (configFingerprintAfter !== undefined) entry.config_fingerprint_after = configFingerprintAfter;
    entry.updatedAt = this.now();
    return await this.#replace(entry);
  }

  async markCleaning(changeId) {
    assertChangeId(changeId);
    const entry = this.entries.find((item) => item.changeId === changeId);
    if (!entry) throw new CleanupRegistryError(`清理登记不存在：${changeId}`);
    if (entry.status !== 'finished') {
      entry.status = 'cleaning';
      entry.updatedAt = this.now();
    }
    return await this.#replace(entry);
  }

  async markFinished(changeId, { pendingCleanup = [] } = {}) {
    assertChangeId(changeId);
    const entry = this.entries.find((item) => item.changeId === changeId);
    if (!entry) throw new CleanupRegistryError(`清理登记不存在：${changeId}`);
    entry.status = 'finished';
    entry.pending_cleanup = Array.isArray(pendingCleanup) ? pendingCleanup : [];
    entry.finishedAt = this.now();
    entry.updatedAt = this.now();
    return await this.#replace(entry);
  }

  async markPendingCleanup(changeId, pendingCleanup = []) {
    assertChangeId(changeId);
    const entry = this.entries.find((item) => item.changeId === changeId);
    if (!entry) throw new CleanupRegistryError(`清理登记不存在：${changeId}`);
    if (entry.status !== 'finished') {
      entry.status = 'cleaning';
      entry.pending_cleanup = Array.isArray(pendingCleanup) ? [...pendingCleanup] : [];
      entry.updatedAt = this.now();
    }
    return await this.#replace(entry);
  }

  async remove(changeId) {
    assertChangeId(changeId);
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => entry.changeId !== changeId);
    if (this.entries.length !== before) await this.save();
  }

  async writeCommitMarker({
    changeId, colleagueId, dbInstanceId = null, configFingerprintBefore = null,
    configFingerprintAfter = null, deletedAt = this.now(),
  }) {
    assertChangeId(changeId);
    const payload = {
      version: 1,
      changeId,
      colleagueId,
      db_instance_id: dbInstanceId,
      config_fingerprint_before: configFingerprintBefore,
      config_fingerprint_after: configFingerprintAfter,
      deletedAt,
    };
    await writeJsonAtomic(path.join(this.commitsDir, `${changeId}.json`), payload);
    return payload;
  }

  async readCommitMarker(changeId) {
    assertChangeId(changeId);
    let raw;
    try {
      raw = await readFile(path.join(this.commitsDir, `${changeId}.json`), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new CleanupRegistryError(`读取删除提交标记失败：${error instanceof Error ? error.message : String(error)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new CleanupRegistryError(`删除提交标记损坏：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== 'object' || parsed.changeId !== changeId) {
      throw new CleanupRegistryError('删除提交标记结构非法');
    }
    return parsed;
  }
}
