import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CONFIG_VERSION,
  ConfigValidationError,
  generateKnowledgeId,
  normalizeColleague,
  DEFAULT_CODING_TIMEOUT_MINUTES,
  MAX_CODING_TIMEOUT_MINUTES,
  normalizeConfig,
  normalizeSharedKnowledge,
} from '../shared/config.js';
import { configFingerprint } from './cleanup-registry.js';

export class ConfigStoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigStoreError';
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export class ConfigStore {
  #config = { version: CONFIG_VERSION, colleagues: [] };
  #queue = Promise.resolve();

  constructor({
    dataDir,
    filePath = path.join(dataDir, 'config.json'),
    defaultWorkspace = (id) => path.join(os.homedir(), 'dsh-colleagues', id),
  }) {
    if (typeof dataDir !== 'string' || dataDir === '') throw new TypeError('dataDir 不能为空');
    this.dataDir = dataDir;
    this.filePath = filePath;
    this.defaultWorkspace = defaultWorkspace;
    this.loadError = null;
  }

  async load() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    let text;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.#config = { version: CONFIG_VERSION, colleagues: [] };
        this.loadError = null;
        return;
      }
      throw new ConfigStoreError(`无法读取配置文件 ${this.filePath}：${errorMessage(error)}`);
    }

    try {
      const parsed = JSON.parse(text);
      this.#config = normalizeConfig(parsed, { defaultWorkspace: this.defaultWorkspace });
      this.loadError = null;
    } catch (error) {
      const backupPath = path.join(this.dataDir, `config.invalid-${Date.now()}.json`);
      let backedUp = false;
      try {
        await copyFile(this.filePath, backupPath);
        backedUp = true;
      } catch (backupError) {
        this.loadError = {
          message: `配置文件损坏，且备份失败：${errorMessage(backupError)}`,
          backupPath: null,
        };
      }
      if (backedUp) {
        this.loadError = {
          message: `配置文件无法读取，原文件已备份：${errorMessage(error)}`,
          backupPath,
        };
      }
      this.#config = { version: CONFIG_VERSION, colleagues: [] };
      try {
        await this.#writeConfig(this.#config);
      } catch (writeError) {
        this.loadError = {
          message: `${this.loadError?.message ?? '配置文件损坏'}；新空配置也未能写入：${errorMessage(writeError)}`,
          backupPath: this.loadError?.backupPath ?? null,
        };
      }
    }
  }

  snapshot() {
    return structuredClone(this.#config);
  }

  findColleague(id) {
    const colleague = this.#config.colleagues.find((entry) => entry.id === id);
    return colleague ? structuredClone(colleague) : null;
  }

  async upsertColleague(colleague) {
    return this.#enqueue(async () => {
      const normalized = normalizeColleague(colleague, { defaultWorkspace: this.defaultWorkspace });
      const colleagues = [...this.#config.colleagues];
      const index = colleagues.findIndex((entry) => entry.id === normalized.id);
      if (index === -1) colleagues.push(normalized);
      else colleagues[index] = normalized;
      const next = normalizeConfig({ version: CONFIG_VERSION, colleagues, sharedKnowledge: this.#config.sharedKnowledge, defaults: this.#config.defaults, unrestrictedAccess: this.#config.unrestrictedAccess, codingDelegation: this.#config.codingDelegation }, {
        defaultWorkspace: this.defaultWorkspace,
      });
      await this.#writeConfig(next);
      this.#config = next;
      return structuredClone(normalized);
    });
  }

  async removeColleague(id) {
    return this.#enqueue(async () => {
      const colleagues = this.#config.colleagues.filter((entry) => entry.id !== id);
      if (colleagues.length === this.#config.colleagues.length) return false;
      const next = normalizeConfig({ version: CONFIG_VERSION, colleagues, sharedKnowledge: this.#config.sharedKnowledge, defaults: this.#config.defaults, unrestrictedAccess: this.#config.unrestrictedAccess, codingDelegation: this.#config.codingDelegation }, {
        defaultWorkspace: this.defaultWorkspace,
      });
      await this.#writeConfig(next);
      this.#config = next;
      return true;
    });
  }

  async upsertSharedKnowledge(entry) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ConfigValidationError('sharedKnowledge', '应为对象');
    }
    return this.#enqueue(async () => {
      const current = Array.isArray(this.#config.sharedKnowledge) ? [...this.#config.sharedKnowledge] : [];
      const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
      const id = rawId !== '' ? rawId : generateKnowledgeId(current.map((item) => item.id));
      const updatedAt = Date.now();
      const candidate = normalizeSharedKnowledge([{
        id,
        title: entry.title,
        content: entry.content,
        updatedAt,
      }])[0];
      const index = current.findIndex((item) => item.id === id);
      if (index === -1) current.push(candidate);
      else current[index] = candidate;
      const next = normalizeConfig({
        version: CONFIG_VERSION,
        colleagues: this.#config.colleagues,
        sharedKnowledge: current,
        defaults: this.#config.defaults,
        unrestrictedAccess: this.#config.unrestrictedAccess,
        codingDelegation: this.#config.codingDelegation,
        codingTimeoutMinutes: this.#config.codingTimeoutMinutes,
      }, { defaultWorkspace: this.defaultWorkspace });
      await this.#writeConfig(next);
      this.#config = next;
      return structuredClone(candidate);
    });
  }

  async removeSharedKnowledge(id) {
    const target = typeof id === 'string' ? id.trim() : '';
    if (target === '') throw new ConfigValidationError('id', '不能为空');
    return this.#enqueue(async () => {
      const current = Array.isArray(this.#config.sharedKnowledge) ? this.#config.sharedKnowledge : [];
      const remaining = current.filter((item) => item.id !== target);
      if (remaining.length === current.length) return false;
      const next = normalizeConfig({
        version: CONFIG_VERSION,
        colleagues: this.#config.colleagues,
        sharedKnowledge: remaining,
        defaults: this.#config.defaults,
        unrestrictedAccess: this.#config.unrestrictedAccess,
        codingDelegation: this.#config.codingDelegation,
        codingTimeoutMinutes: this.#config.codingTimeoutMinutes,
      }, { defaultWorkspace: this.defaultWorkspace });
      await this.#writeConfig(next);
      this.#config = next;
      return true;
    });
  }

  async upsertDefaults(defaults) {
    return this.#enqueue(async () => {
      const next = normalizeConfig({
        version: CONFIG_VERSION,
        colleagues: this.#config.colleagues,
        sharedKnowledge: this.#config.sharedKnowledge,
        defaults,
        unrestrictedAccess: this.#config.unrestrictedAccess,
        codingDelegation: this.#config.codingDelegation,
        codingTimeoutMinutes: this.#config.codingTimeoutMinutes,
      }, { defaultWorkspace: this.defaultWorkspace });
      await this.#writeConfig(next);
      this.#config = next;
      return structuredClone(next.defaults ?? { methodology: '' });
    });
  }

  async setUnrestrictedAccess(value) {
    if (typeof value !== 'boolean') throw new ConfigValidationError('unrestrictedAccess', '应为布尔值');
    return this.#enqueue(async () => {
      const next = normalizeConfig({
        version: CONFIG_VERSION,
        colleagues: this.#config.colleagues,
        sharedKnowledge: this.#config.sharedKnowledge,
        defaults: this.#config.defaults,
        unrestrictedAccess: value,
        codingDelegation: this.#config.codingDelegation,
        codingTimeoutMinutes: this.#config.codingTimeoutMinutes,
      }, { defaultWorkspace: this.defaultWorkspace });
      await this.#writeConfig(next);
      this.#config = next;
      return next.unrestrictedAccess === true;
    });
  }

  async setCodingDelegation(value) {
    if (typeof value !== 'boolean') throw new ConfigValidationError('codingDelegation', '应为布尔值');
    return this.#enqueue(async () => {
      const next = normalizeConfig({
        version: CONFIG_VERSION,
        colleagues: this.#config.colleagues,
        sharedKnowledge: this.#config.sharedKnowledge,
        defaults: this.#config.defaults,
        unrestrictedAccess: this.#config.unrestrictedAccess,
        codingDelegation: value,
        codingTimeoutMinutes: this.#config.codingTimeoutMinutes,
      }, { defaultWorkspace: this.defaultWorkspace });
      await this.#writeConfig(next);
      this.#config = next;
      return next.codingDelegation !== false;
    });
  }

  async setCodingTimeoutMinutes(value) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_CODING_TIMEOUT_MINUTES) {
      throw new ConfigValidationError('codingTimeoutMinutes', `应为 1 到 ${MAX_CODING_TIMEOUT_MINUTES} 的整数`);
    }
    return this.#enqueue(async () => {
      const next = normalizeConfig({
        version: CONFIG_VERSION,
        colleagues: this.#config.colleagues,
        sharedKnowledge: this.#config.sharedKnowledge,
        defaults: this.#config.defaults,
        unrestrictedAccess: this.#config.unrestrictedAccess,
        codingDelegation: this.#config.codingDelegation,
        codingTimeoutMinutes: value,
      }, { defaultWorkspace: this.defaultWorkspace });
      await this.#writeConfig(next);
      this.#config = next;
      return next.codingTimeoutMinutes;
    });
  }

  codingTimeoutMinutes() {
    return this.#config.codingTimeoutMinutes ?? DEFAULT_CODING_TIMEOUT_MINUTES;
  }

  colleagueFingerprint(id) {
    const colleague = this.#config.colleagues.find((entry) => entry.id === id) ?? null;
    return configFingerprint(colleague);
  }

  async compareAndWriteColleague(id, expectedFingerprint, change) {
    return this.#enqueue(async () => {
      const current = this.#config.colleagues.find((entry) => entry.id === id) ?? null;
      const fingerprint = configFingerprint(current);
      if (fingerprint !== expectedFingerprint) {
        return { applied: false, reason: 'fingerprint_changed', fingerprint };
      }
      const nextValue = typeof change === 'function' ? await change(current ? structuredClone(current) : null) : change;
      const colleagues = [...this.#config.colleagues];
      const index = colleagues.findIndex((entry) => entry.id === id);
      let written = null;
      if (nextValue === null || nextValue === undefined) {
        if (index === -1) return { applied: false, reason: 'not_found', fingerprint };
        colleagues.splice(index, 1);
      } else {
        const normalized = normalizeColleague(nextValue, { defaultWorkspace: this.defaultWorkspace });
        if (normalized.id !== id) throw new ConfigValidationError('id', '不能修改同事 ID');
        if (index === -1) colleagues.push(normalized);
        else colleagues[index] = normalized;
        written = normalized;
      }
      const next = normalizeConfig({
        version: CONFIG_VERSION,
        colleagues,
        sharedKnowledge: this.#config.sharedKnowledge,
        defaults: this.#config.defaults,
        unrestrictedAccess: this.#config.unrestrictedAccess,
        codingDelegation: this.#config.codingDelegation,
        codingTimeoutMinutes: this.#config.codingTimeoutMinutes,
      }, { defaultWorkspace: this.defaultWorkspace });
      await this.#writeConfig(next);
      this.#config = next;
      return { applied: true, fingerprint: configFingerprint(written) };
    });
  }

  #enqueue(job) {
    const run = this.#queue.then(job, job);
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async #writeConfig(config) {
    const directory = path.dirname(this.filePath);
    await mkdir(directory, { recursive: true });
    const temporary = path.join(directory, `.config-${process.pid}-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      let renamed = false;
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await rename(temporary, this.filePath);
          renamed = true;
          break;
        } catch (error) {
          lastError = error;
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
      }
      if (!renamed) throw lastError;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw new ConfigStoreError(`无法保存配置文件 ${this.filePath}：${errorMessage(error)}`);
    }
  }
}
