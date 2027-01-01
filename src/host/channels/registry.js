import { DEFAULT_CHANNEL_PLATFORM } from './contract.js';
import {
  CHANNEL_METHOD_SPECS,
  CHANNEL_OUTBOUND_METHODS,
} from './feishu-adapter.js';
import { FEISHU_PRESENTATION } from './presentation.js';

export class ChannelRegistry {
  #adapters = new Map();
  #defaultPlatform;
  #resolvePlatform;
  #logger;
  #methodsInstalled = false;

  constructor({
    adapters = {},
    defaultPlatform = DEFAULT_CHANNEL_PLATFORM,
    resolvePlatform = null,
    logger = console,
  } = {}) {
    this.#defaultPlatform = defaultPlatform;
    this.#resolvePlatform = typeof resolvePlatform === 'function' ? resolvePlatform : () => defaultPlatform;
    this.#logger = logger;
    for (const [platform, adapter] of Object.entries(adapters)) this.register(platform, adapter);
    this.#installMethods();
  }

  register(platform, adapter) {
    if (typeof platform !== 'string' || platform === '') throw new TypeError('聊天平台名称不能为空');
    if (!adapter || typeof adapter !== 'object') throw new TypeError(`聊天平台 ${platform} 的适配器无效`);
    this.#adapters.set(platform, adapter);
    if (this.#methodsInstalled) this.#installMethods();
    return this;
  }

  platformFor(colleagueId) {
    let platform = null;
    try {
      platform = this.#resolvePlatform(colleagueId);
    } catch (error) {
      this.#logger.warn?.(`[colleague-agent] 解析聊天平台失败（${colleagueId ?? '未知'}）：${error instanceof Error ? error.message : String(error)}`);
    }
    return typeof platform === 'string' && platform !== '' ? platform : this.#defaultPlatform;
  }

  adapterFor(colleagueId) {
    const platform = this.platformFor(colleagueId);
    const adapter = this.#adapters.get(platform);
    if (!adapter) throw new Error(`不支持的聊天平台：${platform}`);
    return adapter;
  }

  capabilitiesFor(colleagueId) {
    return this.adapterFor(colleagueId).capabilities ?? {};
  }

  supports(colleagueId, capability) {
    return this.capabilitiesFor(colleagueId)[capability] === true;
  }

  presentationFor(colleagueId) {
    const adapter = this.adapterFor(colleagueId);
    return adapter.presentation ?? FEISHU_PRESENTATION;
  }

  #adapterForColleagueObject(colleague) {
    const channel = colleague && typeof colleague.channel === 'string' ? colleague.channel : '';
    if (channel !== '' && this.#adapters.has(channel)) return this.#adapters.get(channel);
    const id = colleague && typeof colleague.id === 'string' ? colleague.id : '';
    return this.adapterFor(id);
  }

  #call(adapter, name, args) {
    if (typeof adapter[name] !== 'function') {
      throw new Error(`聊天平台 ${adapter.platform ?? '未知'} 不支持 ${name}`);
    }
    return adapter[name](...args);
  }

  #installMethods() {
    this.#methodsInstalled = true;
    const define = (name, spec) => {
      const available = [...this.#adapters.values()].some((adapter) => typeof adapter[name] === 'function');
      if (!available) return;
      if (spec === 'colleagueId') {
        this[name] = (...args) => this.#call(this.adapterFor(args[0]), name, args);
      } else if (spec === 'colleagueObject') {
        this[name] = (...args) => this.#call(this.#adapterForColleagueObject(args[0]), name, args);
      } else if (spec === 'all') {
        this[name] = async (...args) => {
          const results = [];
          for (const adapter of this.#adapters.values()) {
            if (typeof adapter[name] !== 'function') continue;
            results.push(await adapter[name](...args));
          }
          return results;
        };
      } else if (name === 'getStatuses') {
        this[name] = async (...args) => {
          const statuses = {};
          for (const adapter of this.#adapters.values()) {
            if (typeof adapter.getStatuses !== 'function') continue;
            Object.assign(statuses, await adapter.getStatuses(...args));
          }
          return statuses;
        };
      } else {
        this[name] = (...args) => this.#call(this.adapterFor(this.#defaultPlatform), name, args);
      }
    };
    for (const [spec, names] of Object.entries(CHANNEL_METHOD_SPECS)) {
      for (const name of names) define(name, spec);
    }
    this.#installOutbound();
  }

  #installOutbound() {
    const adapters = [...this.#adapters.values()];
    const hasOutbound = adapters.some((adapter) => adapter.outbound && typeof adapter.outbound === 'object');
    if (!hasOutbound) {
      delete this.outbound;
      return;
    }
    const outbound = {};
    for (const name of CHANNEL_OUTBOUND_METHODS) {
      const available = adapters.some((adapter) => typeof adapter.outbound?.[name] === 'function');
      if (!available) continue;
      outbound[name] = (...args) => {
        const adapter = this.adapterFor(args[0]);
        const fn = adapter.outbound?.[name];
        if (typeof fn !== 'function') throw new Error(`聊天平台 ${adapter.platform ?? '未知'} 不支持 outbound.${name}`);
        return fn(...args);
      };
    }
    this.outbound = outbound;
  }
}
