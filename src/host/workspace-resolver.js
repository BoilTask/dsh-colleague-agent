import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const LEGACY_CONFIG_BINDING = 'legacy';
const LEGACY_WORKSPACE_TITLE = '默认工作区';

export function workspaceChatKey(colleagueId, chatId, threadKey = '') {
  const base = `${colleagueId}:${chatId}`;
  return threadKey ? `${base}:thread:${threadKey}` : base;
}

export class WorkspaceBindingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkspaceBindingError';
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isDirectory(target) {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function realDirectory(target) {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

function legacyWorkspaceOf(colleague) {
  const root = typeof colleague?.workspace === 'string' ? colleague.workspace : '';
  return {
    id: '',
    title: LEGACY_WORKSPACE_TITLE,
    mainDirectory: root,
    directories: root ? [root] : [],
    available: root !== '',
    legacy: true,
  };
}

export class WorkspaceResolver {
  constructor({ registry = null, logger = console } = {}) {
    this.registry = registry;
    this.logger = logger;
  }

  get available() {
    return Boolean(
      this.registry
      && typeof this.registry.get === 'function'
      && typeof this.registry.list === 'function',
    );
  }

  getWorkspace(workspaceId) {
    if (!this.available || typeof workspaceId !== 'string' || workspaceId.trim() === '') return null;
    let entity;
    try {
      entity = this.registry.get(workspaceId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取 DSH 工作区失败（${workspaceId}）：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (!entity) return null;
    let directories = [];
    try {
      const environment = this.registry.environments?.require?.(entity.defaultEnvironmentId);
      if (Array.isArray(environment?.resources)) {
        directories = environment.resources
          .filter((resource) => resource && resource.kind === 'dir' && typeof resource.path === 'string' && resource.path !== '')
          .map((resource) => resource.path);
      }
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取工作区环境失败（${workspaceId}）：${error instanceof Error ? error.message : String(error)}`);
    }
    if (directories.length === 0) {
      try {
        const main = this.registry.environments?.mainDirectory?.(entity.defaultEnvironmentId);
        if (typeof main === 'string' && main !== '') directories = [main];
      } catch {
        // 环境不可读时按目录不可用处理。
      }
    }
    const mainDirectory = directories[0] ?? '';
    const available = mainDirectory !== '' && isDirectory(mainDirectory);
    const title = typeof entity.title === 'string' && entity.title.trim() !== '' ? entity.title : String(entity.id);
    return { id: entity.id, title, mainDirectory, directories, available };
  }

  listWorkspaces() {
    if (!this.available) return [];
    let list;
    try {
      list = this.registry.list();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取 DSH 工作区列表失败：${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
    if (!Array.isArray(list)) return [];
    const workspaces = [];
    for (const item of list) {
      const workspace = this.getWorkspace(item?.id);
      if (workspace) workspaces.push(workspace);
    }
    return workspaces;
  }

  allowedWorkspaceIds(colleague) {
    if (!colleague) return [];
    const ids = [];
    if (typeof colleague.workspaceId === 'string' && colleague.workspaceId !== '') ids.push(colleague.workspaceId);
    if (Array.isArray(colleague.switchableWorkspaceIds)) ids.push(...colleague.switchableWorkspaceIds);
    for (const id of Object.values(colleague.groups?.workspaceOverrides ?? {})) ids.push(id);
    return [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))];
  }

  configuredWorkspaceId(colleague, chatId) {
    if (!colleague) return '';
    const override = colleague.groups?.workspaceOverrides?.[chatId];
    if (typeof override === 'string' && override !== '') return override;
    return typeof colleague.workspaceId === 'string' ? colleague.workspaceId : '';
  }

  otherExclusiveWorkspaceIds(currentColleague, allColleagues) {
    const own = new Set(this.allowedWorkspaceIds(currentColleague));
    const exclusive = new Set();
    if (!Array.isArray(allColleagues)) return exclusive;
    for (const other of allColleagues) {
      if (!other || other.id === currentColleague?.id) continue;
      for (const id of this.allowedWorkspaceIds(other)) {
        if (!own.has(id)) exclusive.add(id);
      }
    }
    return exclusive;
  }

  resolveChat(colleague, chatId, activeRecord = null, allColleagues = []) {
    const chatKey = `${colleague?.id ?? ''}:${chatId}`;
    if (!this.available) {
      if (typeof colleague?.workspaceId === 'string' && colleague.workspaceId !== '') {
        throw new WorkspaceBindingError('DSH 工作区服务不可用，无法解析已绑定的工作区');
      }
      const legacy = legacyWorkspaceOf(colleague);
      return {
        mode: 'legacy',
        workspaceId: '',
        title: legacy.title,
        mainDirectory: legacy.mainDirectory,
        directories: legacy.directories,
        active: legacy,
        configured: legacy,
        allowed: [],
        allowedIds: [],
        configuredWorkspaceId: '',
        configBinding: LEGACY_CONFIG_BINDING,
        chatKey,
      };
    }
    const configuredWorkspaceId = this.configuredWorkspaceId(colleague, chatId);
    let configured;
    if (configuredWorkspaceId === '') {
      configured = legacyWorkspaceOf(colleague);
    } else {
      const raw = this.getWorkspace(configuredWorkspaceId);
      if (!raw) throw new WorkspaceBindingError(`工作区不存在：${configuredWorkspaceId}`);
      if (!raw.available) {
        throw new WorkspaceBindingError(`工作区主目录不可用：${raw.title}（${raw.mainDirectory || '未配置目录'}）`);
      }
      configured = raw;
    }
    const configuredIsLegacy = configured.legacy === true;
    const configBinding = configuredIsLegacy ? LEGACY_CONFIG_BINDING : configured.id;
    const allowedById = new Map();
    if (configuredIsLegacy) allowedById.set('', configured);
    for (const id of this.allowedWorkspaceIds(colleague)) {
      const workspace = this.getWorkspace(id);
      if (workspace && workspace.available) allowedById.set(id, workspace);
    }
    const exclusiveIds = this.otherExclusiveWorkspaceIds(colleague, allColleagues);
    for (const workspace of this.listWorkspaces()) {
      if (!workspace.available) continue;
      if (allowedById.has(workspace.id)) continue;
      if (exclusiveIds.has(workspace.id)) continue;
      allowedById.set(workspace.id, workspace);
    }
    const allowed = [...allowedById.values()];
    const allowedIds = allowed.map((item) => item.id);
    const active = activeRecord
      && activeRecord.configBinding === configBinding
      && allowedById.has(activeRecord.workspaceId)
      ? allowedById.get(activeRecord.workspaceId)
      : configured;
    const activeIsLegacy = active.legacy === true;
    return {
      mode: activeIsLegacy ? 'legacy' : 'dsh',
      workspaceId: activeIsLegacy ? '' : active.id,
      title: active.title,
      mainDirectory: active.mainDirectory,
      directories: active.directories,
      active,
      configured,
      allowed,
      allowedIds,
      configuredWorkspaceId,
      configBinding,
      chatKey,
    };
  }

  resolveSubdirectory(workspace, subdir) {
    if (typeof subdir !== 'string' || subdir.trim() === '') return workspace.mainDirectory;
    const candidate = path.resolve(workspace.mainDirectory, subdir.trim());
    const real = realDirectory(candidate);
    if (!real || !isDirectory(real)) throw new WorkspaceBindingError(`子目录不存在或不是目录：${subdir}`);
    const roots = (workspace.directories.length > 0 ? workspace.directories : [workspace.mainDirectory])
      .map((root) => realDirectory(root))
      .filter(Boolean);
    if (!roots.some((root) => isInside(root, real))) {
      throw new WorkspaceBindingError(`子目录不在工作区内：${subdir}`);
    }
    return real;
  }

  getWorkspaceEntity(workspaceId) {
    if (!this.available) return null;
    try {
      return this.registry.get(workspaceId) ?? null;
    } catch {
      return null;
    }
  }

  isAttached(workspaceId, sessionId) {
    const entity = this.getWorkspaceEntity(workspaceId);
    return Boolean(entity && Array.isArray(entity.sessionIds) && entity.sessionIds.includes(sessionId));
  }

  async attachSession(workspaceId, sessionId) {
    const entity = this.getWorkspaceEntity(workspaceId);
    if (!entity || typeof entity.attachSession !== 'function') {
      throw new WorkspaceBindingError(`工作区不存在或无法挂载会话：${workspaceId}`);
    }
    await entity.attachSession(sessionId);
  }

  otherExclusiveWorkspaceRoots(currentColleague, allColleagues) {
    const roots = [];
    if (!Array.isArray(allColleagues)) return roots;
    const currentAllowed = new Set(this.allowedWorkspaceIds(currentColleague));
    for (const other of allColleagues) {
      if (!other || other.id === currentColleague?.id) continue;
      if (typeof other.workspaceId === 'string' && other.workspaceId !== '') {
        for (const id of this.allowedWorkspaceIds(other)) {
          if (currentAllowed.has(id)) continue;
          const workspace = this.getWorkspace(id);
          if (workspace) roots.push(...workspace.directories);
        }
      } else if (typeof other.workspace === 'string' && other.workspace !== '') {
        roots.push(other.workspace);
      }
    }
    return [...new Set(roots)];
  }
}
