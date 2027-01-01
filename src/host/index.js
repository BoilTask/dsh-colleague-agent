import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import {
  COLLEAGUE_ID_PATTERN,
  ConfigValidationError,
  GROUP_ID_PATTERN,
  QQ_GROUP_ID_PATTERN,
  channelCredentials,
  generateColleagueId,
  makeQqAppSecretRef,
  mergeColleaguePatch,
  nextAppSecretRef,
  nextQqAppSecretRef,
  normalizeColleague,
} from '../shared/config.js';
import { ApiError, installAdminApi } from './admin-api.js';
import { installConfigTools } from './config-tools.js';
import { ConfigStore, ConfigStoreError } from './config-store.js';
import { CredentialStore } from './credentials.js';
import {
  EventNormalizationError,
  isBotSenderType,
  isBotMessageTrigger,
  normalizeBotMembershipEvent,
  normalizeChatUpdatedEvent,
  normalizeMessageEvent,
  normalizeRecallEvent,
} from './event-normalizer.js';
import { isTrustedHumanSender } from './interaction-auth.js';
import { FeishuGateway } from './feishu-gateway.js';
import { QqGateway } from './qq-gateway.js';
import { ChannelError } from './channels/contract.js';
import { FeishuChannelAdapter } from './channels/feishu-adapter.js';
import { QqChannelAdapter } from './channels/qq-adapter.js';
import { ChannelRegistry } from './channels/registry.js';
import {
  canonicalChatId,
  canonicalMessageId,
  canonicalizeFeishuMessage,
  rewriteFeishuTokens,
} from './channels/conversation.js';
import { normalizeHistoryMessage } from './feishu-history.js';
import { ApprovalBroker } from './approval-broker.js';
import { QuestionBroker } from './question-broker.js';
import { DshAgentRuntime } from './agent-runtime.js';
import { Gate } from './gate.js';
import { installCardMappingObserver } from './card-mapping-observer.js';
import { ReplyMapping } from './reply-mapping.js';
import { ReactionLedger } from './reaction-ledger.js';
import { CatchupScanner } from './catchup-scanner.js';
import { CredentialRetirementLedger } from './credential-retirements.js';
import { CleanupRegistry, configFingerprint } from './cleanup-registry.js';
import { ChatAuthStore } from './chat-auth.js';
import { ConfigChangeLedger } from './config-changes.js';
import { EnableIntentLedger, ENABLE_INTENT_TTL_MS } from './enable-intents.js';
import { DirectLlm } from './llm-client.js';
import {
  ModelCatalog,
  ModelSelectionError,
  resolveAuxiliaryModelState,
  resolveLivePrimarySelection,
  resolvePrimaryModelState,
  validateColleagueModels,
} from './model-selection.js';
import { MemoryService } from './memory.js';
import { RegistrationManager } from './registration.js';
import { QqRegistrationManager } from './qq-registration.js';
import { ReplyPipeline } from './reply-pipeline.js';
import { extractPermissionScopes, PERMISSION_DENIED_CODE, REGISTRATION_SCOPES } from './permissions.js';
import { openColleagueStore, pruneExpiredBackups } from './sqlite.js';
import { loadKnownSecretValues, redactSensitiveText } from './outbound-policy.js';
import { messageThreadKey } from './topic.js';
import { WorkspaceResolver, workspaceChatKey } from './workspace-resolver.js';
import {
  createTranslator,
  readDshLocalePreference,
  registerTranslations,
  resolveColleagueLocale,
  withLocale,
} from './i18n.js';

function canonicalizeCardActionPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const canonicalizeEvent = (event) => {
    if (!event || typeof event !== 'object') return event;
    const next = { ...event };
    if (typeof next.open_chat_id === 'string') next.open_chat_id = canonicalChatId(next.open_chat_id);
    if (next.context && typeof next.context === 'object' && typeof next.context.open_chat_id === 'string') {
      next.context = { ...next.context, open_chat_id: canonicalChatId(next.context.open_chat_id) };
    }
    return next;
  };
  const next = canonicalizeEvent(payload);
  if (payload.event && typeof payload.event === 'object') next.event = canonicalizeEvent(payload.event);
  return next;
}

const ts = createTranslator('service');
registerTranslations('service', {
  'echo': { zh: '诊断回声：{label} 已收到这条群消息，飞书收发链路正常。', en: 'Diagnostic echo: {label} received this group message; Feishu send/receive is working.' },
  'enabled': { zh: '本群已启用，现在可以 @我 或直接提问了。', en: 'This group is now enabled. You can @ me or ask a question directly.' },
  'onboarding.operator': { zh: '请把我拉进群的同学直接 @我 说明问题或需求，我会在启用本群的同时开始处理；只发送「启用本群」也可以。', en: 'Ask the person who added me to @ me directly with the question or request; I will start working while enabling this group. Sending “enable” also works.' },
  'onboarding.admin': { zh: '请管理员在 DSH 设置 → AI 同事 中允许本群后，我再开始工作。', en: 'Ask an administrator to allow this group in DSH Settings → AI colleagues, and I will start working.' },
  'onboarding.text': { zh: '大家好，我是「{label}」。本群还没有启用：{hint}', en: 'Hi everyone, I am “{label}”. This group is not enabled yet: {hint}' },
  'autoEnabled': { zh: '大家好，我是「{label}」。本群已自动启用，直接 @我 或提问即可。', en: 'Hi everyone, I am “{label}”. This group was enabled automatically; just @ me or ask a question.' },
  'configMissing': { zh: '同事配置不存在', en: 'Colleague configuration not found' },
  'questionsDisabled': { zh: '问答功能未启用', en: 'Questions are not enabled' },
  'approvalDisabled': { zh: '审批功能未启用', en: 'Approvals are not enabled' },
  'callbackFailed': { zh: '处理失败，请稍后重试', en: 'Something went wrong. Please try again.' },
});

export function resolveServiceLocale(colleague, message = null, resolveHostLocale = null) {
  let hostPreference = '';
  try { hostPreference = resolveHostLocale?.() ?? ''; } catch { /* 语言偏好不可用时回退系统/中文 */ }
  // 未接入 DSH 语言解析器时（例如单元测试或直接构造服务）保持确定的中文默认，
  // 避免不同机器/CI 的系统语言改变无文本场景（入群引导、通用 toast）的输出。
  const hostLocale = resolveHostLocale
    ? (Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN')
    : 'zh-CN';
  return resolveColleagueLocale(colleague, {
    text: typeof message?.contentText === 'string' ? message.contentText : '',
  }, {
    hostPreference,
    hostLocale,
  });
}

export const inject = ['credentials', 'agents', 'llm', 'agentDefaultModel', 'approval', 'agentPresets', 'workspaceRegistry', 'workingDirectory', 'sessionTitle'];

const RECENT_MESSAGE_LIMIT = 5;
const PREVIEW_LENGTH = 160;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const MEMORY_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CATCHUP_SWEEP_INTERVAL_MS = 15 * 1000;
const CREDENTIAL_RETIRE_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const ACCEPTED_MESSAGE_RECOVERY_TTL_MS = 30 * 60 * 1000;
const CHAT_INFO_TTL_MS = 5 * 60 * 1000;
const CHAT_INFO_FAILURE_TTL_MS = 60 * 1000;
const CHAT_INFO_CACHE_LIMIT = 500;
const AGENT_SEND_MIN_INTERVAL_MS = 3000;
const AGENT_SEND_MAX_TEXT_LENGTH = 4000;
const AGENT_SEND_MAX_ATTRIBUTION_LENGTH = 120;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeLogMessage(error) {
  let message = error instanceof Error ? error.message : String(error ?? '未知错误');
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  message = message.replace(/\s+/g, ' ').trim();
  if (message === '') return '未知错误';
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

function channelLabel(channel) {
  return channel === 'qq' ? 'QQ' : '飞书';
}

function groupIdPatternFor(channel) {
  return channel === 'qq' ? QQ_GROUP_ID_PATTERN : GROUP_ID_PATTERN;
}

function nextSecretRefFor(channel, colleagueId, currentRef, fallbackRef) {
  return channel === 'qq'
    ? nextQqAppSecretRef(colleagueId, currentRef ?? fallbackRef)
    : nextAppSecretRef(colleagueId, currentRef ?? fallbackRef);
}

function resolveDataDir() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'integrations', 'colleague-agent');
}

function defaultValueWorkspace(colleagueId) {
  return path.join(os.homedir(), 'dsh-colleagues', colleagueId);
}

function previewMessage(message) {
  const text = typeof message.contentText === 'string' ? message.contentText : '';
  return {
    messageId: message.messageId,
    chatId: message.chatId,
    chatType: message.chatType,
    msgType: message.msgType,
    contentText: text === '' ? null : text.slice(0, PREVIEW_LENGTH),
    senderName: message.senderName,
    senderId: message.senderId,
    threadId: message.threadId,
    createdAt: message.createdAt,
  };
}

function chatInfoResult(entry) {
  return {
    name: typeof entry?.name === 'string' ? entry.name : '',
    chatMode: typeof entry?.chatMode === 'string' ? entry.chatMode : '',
    groupMessageType: typeof entry?.groupMessageType === 'string' ? entry.groupMessageType : '',
  };
}

function redactCardStrings(value, knownSecrets) {
  if (typeof value === 'string') return redactSensitiveText(value, knownSecrets).text;
  if (Array.isArray(value)) return value.map((item) => redactCardStrings(item, knownSecrets));
  if (isRecord(value)) {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = redactCardStrings(item, knownSecrets);
    }
    return result;
  }
  return value;
}

function escapeAttributionText(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&#39;');
}

export class FeishuColleagueService {
  #tasks = new Set();
  #backfilling = new Set();
  #chatInfoCache = new Map();
  #chatInfoInflight = new Map();
  #chatInfoFailures = new Map();
  #activityWrite = Promise.resolve();
  #memorySweepTimer = null;
  #catchupTimer = null;
  #catchupScanners = new Map();
  #catchupRunning = false;
  #startupRecovered = new Set();
  #cleanupRegistryInstance = null;
  #lifecycle = 'running';

  constructor({
    dataDir,
    credentials,
    logger = console,
    defaultWorkspace = defaultValueWorkspace,
    gateway = null,
    qqGateway = null,
    registrationManager = null,
    qqRegistrationManager = null,
    qqQrConnect = null,
    pipeline = null,
    agentRuntime = null,
    approvalBroker = null,
    questionBroker = null,
    memory = null,
    workspaceResolver = null,
    llm = null,
    modelCatalog = null,
    registerApp,
    renderQr,
    now,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    resolveHostLocale = null,
  }) {
    if (typeof dataDir !== 'string' || dataDir === '') throw new TypeError('dataDir 不能为空');
    this.dataDir = dataDir;
    this.activityFile = path.join(dataDir, 'activity.json');
    this.logger = logger;
    this.now = typeof now === 'function' ? now : Date.now;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.resolveHostLocale = typeof resolveHostLocale === 'function' ? resolveHostLocale : null;
    this.defaultWorkspace = defaultWorkspace;
    this.configStore = new ConfigStore({ dataDir, defaultWorkspace });
    this.credentials = new CredentialStore(credentials);
    const rawGateway = gateway ?? new FeishuGateway({
      logger,
      onMessage: (colleagueId, payload) => this.handleMessageEvent(colleagueId, payload),
      onRecall: (colleagueId, payload) => this.handleRecallEvent(colleagueId, payload),
      onBotAdded: (colleagueId, payload) => this.handleBotAddedEvent(colleagueId, payload),
      onBotRemoved: (colleagueId, payload) => this.handleBotRemovedEvent(colleagueId, payload),
      onChatUpdated: (colleagueId, payload) => this.handleChatUpdatedEvent(colleagueId, payload),
      onCardAction: (colleagueId, payload) => this.handleCardAction(colleagueId, payload),
    });
    const rawQqGateway = gateway === null
      ? new QqGateway({
        logger,
        onMessage: (colleagueId, message) => this.handleQqMessageEvent(colleagueId, message),
      })
      : qqGateway;
    const adapters = { feishu: new FeishuChannelAdapter({ gateway: rawGateway }) };
    if (rawQqGateway) adapters.qq = new QqChannelAdapter({ gateway: rawQqGateway });
    this.gateway = rawGateway instanceof ChannelRegistry ? rawGateway : new ChannelRegistry({
      adapters,
      resolvePlatform: (colleagueId) => this.configStore.findColleague(colleagueId)?.channel ?? 'feishu',
      logger,
    });
    const registrationOptions = {
      logger,
      onCompleted: (result) => this.#handleRegistrationCompleted(result),
    };
    if (registerApp !== undefined) registrationOptions.registerApp = registerApp;
    if (renderQr !== undefined) registrationOptions.renderQr = renderQr;
    if (now !== undefined) registrationOptions.now = now;
    if (setTimeoutFn !== undefined) registrationOptions.setTimeoutFn = setTimeoutFn;
    if (clearTimeoutFn !== undefined) registrationOptions.clearTimeoutFn = clearTimeoutFn;
    this.registrationManager = registrationManager ?? new RegistrationManager(registrationOptions);
    const qqRegistrationOptions = {
      logger,
      onCompleted: (result) => this.#handleQqRegistrationCompleted(result),
    };
    if (typeof qqQrConnect === 'function') qqRegistrationOptions.startConnect = qqQrConnect;
    if (renderQr !== undefined) qqRegistrationOptions.renderQr = renderQr;
    if (now !== undefined) qqRegistrationOptions.now = now;
    this.qqRegistrationManager = qqRegistrationManager ?? new QqRegistrationManager(qqRegistrationOptions);
    this.pipeline = pipeline;
    this.agentRuntime = agentRuntime;
    this.approvalBroker = approvalBroker;
    this.questionBroker = questionBroker;
    this.memory = memory;
    this.workspaceResolver = workspaceResolver;
    this.llm = llm;
    this.modelCatalog = modelCatalog;
    this.stores = new Map();
    this.agentSendLastAt = new Map();
    this.disposed = false;
    this.#lifecycle = 'running';
    this.started = false;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    await this.configStore.load();
    void this.publishActivity();
    try {
      await this.reconcileCleanupRegistry();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 恢复删除登记失败（已忽略）：${safeLogMessage(error)}`);
    }
    try {
      await this.reconcileConfigChanges();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 恢复配置变更记录失败（已忽略）：${safeLogMessage(error)}`);
    }
    try {
      await this.reconcileEnableIntents();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 恢复启用意图记录失败（已忽略）：${safeLogMessage(error)}`);
    }
    try {
      this.purgeExpiredOriginals();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 清理到期原文失败（已忽略）：${safeLogMessage(error)}`);
    }
    try {
      await this.retireExpiredCredentials();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 退役到期旧凭据失败（已忽略）：${safeLogMessage(error)}`);
    }
    this.#memorySweepTimer = this.setIntervalFn(() => {
      try {
        this.purgeExpiredOriginals();
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 定期清理到期原文失败（已忽略）：${safeLogMessage(error)}`);
      }
      void this.retireExpiredCredentials().catch((error) => {
        this.logger.warn?.(`[colleague-agent] 定期退役旧凭据失败（已忽略）：${safeLogMessage(error)}`);
      });
    }, MEMORY_SWEEP_INTERVAL_MS);
    this.#memorySweepTimer?.unref?.();
    this.#catchupTimer = this.setIntervalFn(() => {
      void this.#runCatchupScans().catch((error) => {
        this.logger.warn?.(`[colleague-agent] 补拉扫描失败（已忽略）：${safeLogMessage(error)}`);
      });
    }, CATCHUP_SWEEP_INTERVAL_MS);
    this.#catchupTimer?.unref?.();
    const config = this.configStore.snapshot();
    for (const colleague of config.colleagues) {
      if (colleague.enabled) this.#scheduleConnection(colleague);
    }
  }

  getActivity() {
    const activity = this.pipeline?.getActivity?.() ?? {
      idle: true,
      activeReplies: [],
      queuedBatches: 0,
      pendingMessages: 0,
    };
    return {
      ...activity,
      updatedAt: Date.now(),
      disposed: this.disposed,
    };
  }

  #localeFor(colleague, message = null) {
    return resolveServiceLocale(colleague, message, this.resolveHostLocale);
  }

  publishActivity() {
    const snapshot = this.getActivity();
    this.#activityWrite = this.#activityWrite.then(async () => {
      try {
        await mkdir(this.dataDir, { recursive: true });
        const temporary = `${this.activityFile}.tmp`;
        await writeFile(temporary, JSON.stringify(snapshot, null, 2), 'utf8');
        await rename(temporary, this.activityFile);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 写入活动状态文件失败：${safeLogMessage(error)}`);
      }
    });
    return this.#activityWrite;
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.#lifecycle = 'draining';
    if (this.#memorySweepTimer !== null) {
      try {
        this.clearIntervalFn(this.#memorySweepTimer);
      } catch {
        // 清理定时器失败不阻塞停止流程。
      }
      this.#memorySweepTimer = null;
    }
    if (this.#catchupTimer !== null) {
      try { this.clearIntervalFn(this.#catchupTimer); } catch { /* ignore */ }
      this.#catchupTimer = null;
    }
    this.#catchupScanners.clear();
    // 先断开入站长连接，避免新旧实例并存时飞书事件落到旧连接后被丢弃；HTTP 客户端留给在途回复收尾。
    await Promise.resolve(this.gateway.stopReceivingAll?.()).catch((error) => {
      this.logger.warn?.(`[colleague-agent] 停止入站长连接时出错：${safeLogMessage(error)}`);
    });
    // 再让回复管道在宽限期内自然收尾在途任务；此时出站 HTTP 与审批/提问仍可用，入站事件已由上面的 stopReceivingAll 断开。
    await this.pipeline?.dispose().catch((error) => {
      this.logger.warn?.(`[colleague-agent] 停止回复管道时出错：${safeLogMessage(error)}`);
    });
    this.#lifecycle = 'interrupted';
    await this.approvalBroker?.dispose?.().catch((error) => {
      this.logger.warn?.(`[colleague-agent] 停止审批处理时出错：${safeLogMessage(error)}`);
    });
    await this.questionBroker?.dispose?.().catch((error) => {
      this.logger.warn?.(`[colleague-agent] 停止提问处理时出错：${safeLogMessage(error)}`);
    });
    await this.memory?.dispose?.().catch((error) => {
      this.logger.warn?.(`[colleague-agent] 停止记忆处理时出错：${safeLogMessage(error)}`);
    });
    try {
      this.cardMappingObserver?.dispose?.();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 停止卡片映射与会话续跑监听时出错：${safeLogMessage(error)}`);
    }
    this.registrationManager.dispose();
    this.qqRegistrationManager.dispose();
    await this.agentRuntime?.dispose().catch((error) => {
      this.logger.warn?.(`[colleague-agent] 释放群会话时出错：${safeLogMessage(error)}`);
    });
    await this.gateway.stopAll().catch((error) => {
      this.logger.warn?.(`[colleague-agent] 停止长连接时出错：${safeLogMessage(error)}`);
    });
    await Promise.allSettled([...this.#tasks]);
    for (const store of this.stores.values()) {
      try {
        store.close();
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 关闭数据库时出错：${safeLogMessage(error)}`);
      }
    }
    this.stores.clear();
    this.#chatInfoCache.clear();
    this.#chatInfoInflight.clear();
    this.#chatInfoFailures.clear();
    await this.publishActivity();
  }

  #track(promise, label) {
    const tracked = Promise.resolve(promise)
      .catch((error) => {
        this.logger.warn?.(`[colleague-agent] 后台任务失败（${label}）：${safeLogMessage(error)}`);
      })
      .finally(() => {
        this.#tasks.delete(tracked);
      });
    this.#tasks.add(tracked);
    return tracked;
  }

  #store(colleagueId) {
    let store = this.stores.get(colleagueId);
    if (!store) {
      store = openColleagueStore({
        dbPath: path.join(this.dataDir, 'colleagues', colleagueId, 'state.sqlite'),
      });
      this.stores.set(colleagueId, store);
      try {
        store.reconcileOutboxOnStartup({ now: this.now() });
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 启动对账遗留出站记录失败（${colleagueId}）：${safeLogMessage(error)}`);
      }
    }
    return store;
  }

  getColleagueStore(colleagueId) {
    return this.#tryStore(colleagueId);
  }

  setPipeline(pipeline) {
    this.pipeline = pipeline;
  }

  setApprovalBroker(broker) {
    this.approvalBroker = broker;
  }

  setQuestionBroker(broker) {
    this.questionBroker = broker;
  }

  setMemory(memory) {
    this.memory = memory;
  }

  purgeExpiredOriginals({ colleagueId = null } = {}) {
    const config = this.configStore.snapshot();
    const now = this.now();
    let total = 0;
    for (const colleague of config.colleagues ?? []) {
      if (colleagueId !== null && colleague.id !== colleagueId) continue;
      const store = this.#tryStore(colleague.id);
      if (!store) continue;
      const days = Math.min(Math.max(Math.trunc(Number(colleague.context?.originalRetentionDays) || 30), 1), 365);
      const cutoff = now - days * ONE_DAY_MS;
      try {
        const purged = store.purgeExpiredMessages(cutoff);
        total += purged;
        if (store.db) {
          try {
            const mapping = new ReplyMapping({ db: store.db, now: this.now, logger: this.logger });
            mapping.purge(cutoff, now);
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 清理到期卡片映射失败（${colleague.id}）：${safeLogMessage(error)}`);
          }
          try {
            const removedBackups = pruneExpiredBackups(path.join(this.dataDir, 'colleagues', colleague.id, 'state.sqlite'), { now });
            if (removedBackups > 0) {
              this.logger.info?.(`[colleague-agent] 已清理到期迁移备份：${colleague.id} / ${removedBackups} 个`);
            }
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 清理到期迁移备份失败（${colleague.id}）：${safeLogMessage(error)}`);
          }
        }
        if (purged > 0) {
          this.logger.info?.(`[colleague-agent] 已清理到期原文：${colleague.id} / ${purged} 条（保留 ${days} 天）`);
        }
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 清理到期原文失败（${colleague.id}）：${safeLogMessage(error)}`);
      }
    }
    return { purged: total };
  }

  #credentialLedger(colleagueId) {
    const store = this.#tryStore(colleagueId);
    if (!store || !store.db) return null;
    return new CredentialRetirementLedger({ db: store.db, now: this.now });
  }

  #cleanupRegistry() {
    if (!this.#cleanupRegistryInstance) {
      this.#cleanupRegistryInstance = new CleanupRegistry({
        dataDir: this.dataDir,
        now: this.now,
        logger: this.logger,
      });
    }
    return this.#cleanupRegistryInstance;
  }

  #chatAuth(colleagueId, store = null) {
    const target = store ?? this.#tryStore(colleagueId);
    if (!target?.db) return null;
    try {
      return new ChatAuthStore({ db: target.db, colleagueId, now: this.now });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 打开聊天授权状态失败（${colleagueId}）：${safeLogMessage(error)}`);
      return null;
    }
  }

  #bumpIdentityEpoch(colleagueId, { reason = '', now = this.now() } = {}) {
    try {
      const store = this.#tryStore(colleagueId);
      if (!store?.db) return null;
      const current = Number(store.getMeta('identity_epoch', '0')) || 0;
      const next = current + 1;
      store.setMeta('identity_epoch', String(next));
      store.setMeta('identity_eligible_from', String(Math.trunc(Number(now) || 0)));
      if (reason) store.setMeta('identity_change_reason', reason);
      return next;
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 更新身份代次失败（${colleagueId}）：${safeLogMessage(error)}`);
      return null;
    }
  }

  #existingStore(colleagueId) {
    const dbPath = path.join(this.dataDir, 'colleagues', colleagueId, 'state.sqlite');
    if (!existsSync(dbPath)) return null;
    return this.#tryStore(colleagueId);
  }

  async #rollbackDeletePreparation(entry, colleagueId) {
    const store = this.#existingStore(colleagueId);
    if (store?.db && store.getMeta('deleting_change_id') === entry.changeId) {
      store.setMeta('lifecycle_state', 'active');
      store.setMeta('deleting_change_id', null);
      store.setMeta('deleting_colleague_id', null);
      store.setMeta('deleting_config_fingerprint_before', null);
      store.setMeta('deleting_identity_epoch', null);
    }
    const registry = this.#cleanupRegistry();
    await registry.load();
    await registry.remove(entry.changeId);
  }

  async #runCleanupClientTasks(entry, store) {
    if (typeof this.gateway.createCleanupClient !== 'function') return;
    let secret;
    try {
      secret = await this.credentials.resolve(entry.credentialRef);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取清理凭据失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
      return;
    }
    if (!secret) return;
    let cleanup;
    try {
      const cleanupColleague = entry.brand === 'qq'
        ? { id: entry.colleagueId, label: '', channel: 'qq', qq: { appId: entry.appId } }
        : { id: entry.colleagueId, label: '', feishu: { appId: entry.appId, brand: entry.brand || 'feishu' } };
      cleanup = await this.gateway.createCleanupClient(
        cleanupColleague,
        secret,
      );
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 创建清理客户端失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
      return;
    }
    try {
      const mapping = new ReplyMapping({ db: store.db, now: this.now, logger: this.logger });
      for (const card of mapping.listOpenCardkitCards(entry.colleagueId)) {
        try {
          const nextSequence = mapping.allocateCardkitSequence(card.id, this.now());
          if (!Number.isInteger(nextSequence)) continue;
          await cleanup.closeStreaming(card.cardkitCardId, nextSequence);
          mapping.updateCard(card.id, { streamingClosed: true }, this.now());
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 清理客户端关闭遗留流式失败（${entry.colleagueId} / ${card.cardkitCardId}）：${safeLogMessage(error)}`);
        }
      }
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取待清理卡片失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
    }
    try {
      const ledger = new ReactionLedger({ db: store.db, now: this.now, logger: this.logger });
      await ledger.reconcile({
        colleagueId: entry.colleagueId,
        remove: (colleagueId, messageId, reactionId) => cleanup.removeReaction(messageId, reactionId),
        now: this.now(),
      });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 清理客户端删除遗留表情失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
    }
  }

  async #finishCleanupEntry(entry, registry) {
    const pending = [];
    const store = this.#existingStore(entry.colleagueId);
    if (store?.db) {
      await this.#runCleanupClientTasks(entry, store);
    }
    try {
      await this.credentials.remove(entry.credentialRef);
    } catch (error) {
      pending.push(`credential:${entry.credentialRef}`);
      this.logger.warn?.(`[colleague-agent] 移除凭据失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
    }
    if (store?.db) {
      try {
        const ledger = new CredentialRetirementLedger({ db: store.db, now: this.now });
        for (const row of ledger.listPending(entry.colleagueId)) {
          if (row.ref === entry.credentialRef) continue;
          try {
            await this.credentials.remove(row.ref);
            ledger.markRetired({ colleagueId: entry.colleagueId, ref: row.ref });
          } catch (error) {
            pending.push(`credential_history:${row.ref}`);
            this.logger.warn?.(`[colleague-agent] 移除历史凭据引用失败（${entry.colleagueId} / ${row.ref}）：${safeLogMessage(error)}`);
          }
        }
      } catch (error) {
        pending.push('credential_ledger');
        this.logger.warn?.(`[colleague-agent] 读取历史凭据退役义务失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
      }
      try {
        const purged = store.purgeAllContent({ now: this.now() });
        this.logger.info?.(`[colleague-agent] 已清理删除同事的本地内容（${entry.colleagueId}）：${JSON.stringify(purged)}`);
      } catch (error) {
        pending.push('content');
        this.logger.warn?.(`[colleague-agent] 清理删除同事的本地内容失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
      }
      try {
        store.setMeta('lifecycle_state', 'deleted');
        store.setMeta('deleted_at', String(this.now()));
        store.setMeta('lifecycle_epoch', String(entry.deleting_lifecycle_epoch));
      } catch (error) {
        pending.push('lifecycle_meta');
        this.logger.warn?.(`[colleague-agent] 更新删除生命周期元数据失败（${entry.colleagueId}）：${safeLogMessage(error)}`);
      }
    }
    if (pending.length > 0) {
      try {
        await registry.markPendingCleanup(entry.changeId, pending);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 记录未完成清理义务失败（${entry.changeId}）：${safeLogMessage(error)}`);
      }
      return false;
    }
    try {
      await registry.markFinished(entry.changeId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 更新清理登记失败（${entry.changeId}）：${safeLogMessage(error)}`);
      return false;
    }
    return true;
  }

  async reconcileCleanupRegistry() {
    let registry;
    try {
      registry = this.#cleanupRegistry();
      await registry.load();
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取清理登记失败（已冻结）：${safeLogMessage(error)}`);
      return { recovered: 0, frozen: 1 };
    }
    let recovered = 0;
    let frozen = 0;
    for (const entry of registry.list()) {
      if (entry.status === 'finished') continue;
      try {
        const configColleague = (this.configStore.snapshot().colleagues ?? []).find((item) => item.id === entry.colleagueId) ?? null;
        const configHas = Boolean(configColleague);
        const existingStore = this.#existingStore(entry.colleagueId);
        if (entry.db_instance_id && existingStore?.db) {
          const storedInstance = existingStore.getMeta('db_instance_id', null);
          if (storedInstance !== entry.db_instance_id) {
            frozen += 1;
            this.logger.warn?.(`[colleague-agent] 删除登记的数据库实例与当前同事库不一致，已冻结（${entry.changeId} / ${entry.colleagueId}）`);
            continue;
          }
        }
        if (configHas && entry.config_fingerprint_before
          && configFingerprint(configColleague) !== entry.config_fingerprint_before) {
          frozen += 1;
          this.logger.warn?.(`[colleague-agent] 删除登记前的配置指纹与当前配置不一致，已冻结（${entry.changeId} / ${entry.colleagueId}）`);
          continue;
        }
        let marker = null;
        let markerError = null;
        try {
          marker = await registry.readCommitMarker(entry.changeId);
        } catch (error) {
          markerError = error;
        }
        if (markerError) {
          frozen += 1;
          this.logger.warn?.(`[colleague-agent] 删除提交标记异常，已冻结等待处理（${entry.changeId} / ${entry.colleagueId}）：${safeLogMessage(markerError)}`);
          continue;
        }
        if (entry.status === 'preparing') {
          if (!configHas && marker) {
            await registry.markCommitted(entry.changeId, { configFingerprintAfter: 'absent' });
            await registry.markCleaning(entry.changeId);
          } else if (configHas && !marker) {
            await this.#rollbackDeletePreparation(entry, entry.colleagueId);
            recovered += 1;
            continue;
          } else {
            frozen += 1;
            this.logger.warn?.(`[colleague-agent] 删除登记与配置/提交证据不一致，已冻结（${entry.changeId} / ${entry.colleagueId}）`);
            continue;
          }
        }
        const finished = await this.#finishCleanupEntry(entry, registry);
        if (finished) recovered += 1;
        else frozen += 1;
      } catch (error) {
        frozen += 1;
        this.logger.warn?.(`[colleague-agent] 恢复清理登记失败（${entry.changeId}）：${safeLogMessage(error)}`);
      }
    }
    return { recovered, frozen };
  }

  async reconcileConfigChanges() {
    const config = this.configStore.snapshot();
    let recovered = 0;
    let frozen = 0;
    for (const colleague of config.colleagues ?? []) {
      const store = this.#tryStore(colleague.id);
      if (!store?.db) continue;
      let pending = null;
      try {
        pending = new ConfigChangeLedger({ db: store.db, colleagueId: colleague.id, now: this.now }).getPending();
      } catch (error) {
        frozen += 1;
        this.logger.warn?.(`[colleague-agent] 读取配置待恢复记录失败（${colleague.id}）：${safeLogMessage(error)}`);
        continue;
      }
      if (!pending) continue;
      try {
        const ledger = new ConfigChangeLedger({ db: store.db, colleagueId: colleague.id, now: this.now });
        const currentFingerprint = configFingerprint(colleague);
        const operation = pending.operation ?? {};
        const applyAllowChanges = (key) => {
          const chatAuth = this.#chatAuth(colleague.id, store);
          if (!chatAuth) return;
          for (const change of operation.allowChanges ?? []) {
            try {
              chatAuth.setAllowedConfig({ chatId: change.chatId, allowed: change[key], chatType: 'group', now: this.now() });
            } catch (error) {
              this.logger.warn?.(`[colleague-agent] 对账应用聊天授权变更失败（${colleague.id} / ${change.chatId}）：${safeLogMessage(error)}`);
            }
          }
        };
        if (currentFingerprint === pending.newFingerprint) {
          if (operation.type === 'save_colleague') {
            if (Array.isArray(operation.allowChanges)) applyAllowChanges('newAllowed');
            if (operation.identityChanged === true) {
              this.#bumpIdentityEpoch(colleague.id, { reason: 'config_recovery' });
            }
          }
          ledger.confirm(pending.changeId);
          recovered += 1;
          continue;
        }
        if (currentFingerprint === pending.oldFingerprint) {
          if (operation.type === 'save_colleague' && Array.isArray(operation.allowChanges)) {
            applyAllowChanges('oldAllowed');
          } else if (pending.scope === 'group' && typeof operation.chatId === 'string' && typeof operation.oldAllowed === 'boolean') {
            const chatAuth = this.#chatAuth(colleague.id, store);
            if (chatAuth) {
              chatAuth.setAllowedConfig({ chatId: operation.chatId, allowed: operation.oldAllowed, chatType: 'group', now: this.now() });
            }
          }
          ledger.cancel(pending.changeId);
          recovered += 1;
          continue;
        }
        frozen += 1;
        this.logger.warn?.(`[colleague-agent] 配置待恢复记录与当前配置不一致，已冻结（${colleague.id} / ${pending.changeId}）`);
      } catch (error) {
        frozen += 1;
        this.logger.warn?.(`[colleague-agent] 恢复配置变更记录失败（${colleague.id} / ${pending.changeId}）：${safeLogMessage(error)}`);
      }
    }
    return { recovered, frozen };
  }

  #enableIntents(colleagueId, store = null) {
    const target = store ?? this.#tryStore(colleagueId);
    if (!target?.db) return null;
    try {
      return new EnableIntentLedger({ db: target.db, colleagueId, now: this.now });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 打开启用意图记录失败（${colleagueId}）：${safeLogMessage(error)}`);
      return null;
    }
  }

  async reconcileEnableIntents() {
    const config = this.configStore.snapshot();
    let completed = 0;
    let cancelled = 0;
    let frozen = 0;
    for (const colleague of config.colleagues ?? []) {
      const store = this.#tryStore(colleague.id);
      if (!store?.db) continue;
      let intents = null;
      let chatAuth = null;
      try {
        intents = new EnableIntentLedger({ db: store.db, colleagueId: colleague.id, now: this.now });
        chatAuth = this.#chatAuth(colleague.id, store);
      } catch (error) {
        frozen += 1;
        this.logger.warn?.(`[colleague-agent] 读取启用意图记录失败（${colleague.id}）：${safeLogMessage(error)}`);
        continue;
      }
      let pendingChange = null;
      try {
        pendingChange = store.db.prepare('SELECT change_id FROM pending_config_change WHERE colleague_id = ? LIMIT 1').get(colleague.id) ?? null;
      } catch {
        pendingChange = null;
      }
      for (const intent of intents.listActive()) {
        try {
          const chat = chatAuth?.getChat(intent.chatId) ?? null;
          if (chat && chat.allowedConfig && chat.authorized) {
            intents.complete({ intentId: intent.intentId, boundAuthEpoch: chat.authEpoch });
            completed += 1;
            continue;
          }
          if (intent.status === 'compensation_pending') {
            if (pendingChange) {
              frozen += 1;
              continue;
            }
            intents.cancel({ intentId: intent.intentId, reason: 'compensation_resolved' });
            cancelled += 1;
            continue;
          }
          if (Number(intent.verifyDeadline) <= this.now()) {
            if (pendingChange) {
              frozen += 1;
              continue;
            }
            intents.cancel({ intentId: intent.intentId, reason: 'expired' });
            cancelled += 1;
          }
        } catch (error) {
          frozen += 1;
          this.logger.warn?.(`[colleague-agent] 恢复启用意图失败（${colleague.id} / ${intent.intentId}）：${safeLogMessage(error)}`);
        }
      }
    }
    return { completed, cancelled, frozen };
  }

  async retireExpiredCredentials({ colleagueId = null } = {}) {
    const colleagues = this.configStore.snapshot().colleagues ?? [];
    const targets = colleagueId ? [{ id: colleagueId }] : colleagues;
    let retired = 0;
    for (const colleague of targets) {
      const ledger = this.#credentialLedger(colleague.id);
      if (!ledger) continue;
      const currentRef = channelCredentials(this.configStore.findColleague(colleague.id)).appSecretRef || null;
      let due = [];
      try { due = ledger.listDue({ colleagueId: colleague.id, now: this.now() }); } catch (error) {
        this.logger.warn?.(`[colleague-agent] 读取凭据退役义务失败（${colleague.id}）：${safeLogMessage(error)}`);
        continue;
      }
      for (const row of due) {
        if (row.ref === currentRef) continue;
        try {
          await this.credentials.remove(row.ref);
          ledger.markRetired({ colleagueId: colleague.id, ref: row.ref });
          retired += 1;
        } catch (error) {
          try { ledger.markFailed({ colleagueId: colleague.id, ref: row.ref, error: safeLogMessage(error), now: this.now() }); } catch { /* ignore */ }
          this.logger.warn?.(`[colleague-agent] 退役旧凭据引用失败（${colleague.id} / ${row.ref}）：${safeLogMessage(error)}`);
        }
      }
    }
    return { retired };
  }

  async resetConversation(colleagueId, chatId, store = null) {
    if (typeof this.agentRuntime?.resetChatSessions !== 'function') return { deferred: false, reset: 0 };
    return this.agentRuntime.resetChatSessions(colleagueId, chatId, { store });
  }

  async rebuildSummary(input) {
    if (!isRecord(input)) throw new ConfigValidationError('summary', '应为对象');
    const colleague = this.#requireColleague(input.id);
    const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
    if (chatId === '') throw new ConfigValidationError('chatId', '不能为空');
    const threadKey = typeof input.threadKey === 'string' ? input.threadKey.trim() : '';
    if (!this.memory) throw new ApiError(503, '记忆服务不可用');
    const store = this.#tryStore(colleague.id);
    if (!store) throw new ApiError(500, '同事的本地数据库不可用');
    const result = await this.memory.summarizeConversation({
      store,
      chatId,
      threadKey,
      colleague,
      forceRebuild: true,
    });
    if (result.reason === 'failed') {
      throw new ApiError(500, `重建摘要失败：${result.error || '模型调用失败'}`);
    }
    return { ...result, colleagueId: colleague.id, chatId, threadKey };
  }

  #memoryContext(input) {
    const colleague = this.#requireColleague(input?.id);
    const store = this.#tryStore(colleague.id);
    if (!store) throw new ApiError(500, '同事的本地数据库不可用');
    return { colleague, store };
  }

  async getMemoryOverview() {
    const config = this.configStore.snapshot();
    const colleagues = [];
    for (const colleague of config.colleagues) {
      const store = this.#tryStore(colleague.id);
      colleagues.push({
        id: colleague.id,
        label: colleague.label,
        summaries: store ? store.listChatSummaries(null, 100) : [],
        memories: store ? store.listMemories({ limit: 200 }) : [],
      });
    }
    return { colleagues, sharedKnowledge: config.sharedKnowledge ?? [] };
  }

  async saveMemory(input) {
    if (!isRecord(input)) throw new ConfigValidationError('memory', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
    const kind = input.kind ?? 'fact';
    if (memoryId !== '') {
      const existing = store.getMemory(memoryId);
      if (!existing) throw new ApiError(404, `找不到记忆：${memoryId}`);
      const patch = {
        content: input.content,
        kind,
        status: input.status === 'stale' ? 'stale' : 'active',
      };
      if (input.scope !== undefined) {
        if (!['local', 'colleague', 'shared'].includes(input.scope)) {
          throw new ConfigValidationError('scope', '只能是 local、colleague 或 shared');
        }
        patch.scope = input.scope;
      }
      const updated = store.updateMemory(memoryId, patch);
      this.logger.info?.(`[colleague-agent] 后台更新记忆：${colleague.id} / ${memoryId}`);
      return { memory: updated };
    }
    const scope = input.scope === undefined ? 'colleague' : input.scope;
    if (!['local', 'colleague', 'shared'].includes(scope)) {
      throw new ConfigValidationError('scope', '只能是 local、colleague 或 shared');
    }
    const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
    if (scope === 'local' && chatId === '') throw new ConfigValidationError('chatId', '仅本聊天记忆需要填写 chatId');
    const platform = typeof input.platform === 'string' && input.platform.trim() !== '' ? input.platform.trim() : 'feishu';
    const created = store.createMemory({
      chatId: chatId || 'global',
      platform,
      scope,
      kind,
      content: input.content,
      sourceMessageIds: Array.isArray(input.sourceMessageIds) ? input.sourceMessageIds : [],
      createdBy: 'admin',
      status: input.status === 'stale' ? 'stale' : 'active',
    });
    this.logger.info?.(`[colleague-agent] 后台新建记忆：${colleague.id} / ${created.id} / ${scope}`);
    return { memory: created };
  }

  async removeMemory(input) {
    if (!isRecord(input)) throw new ConfigValidationError('memory', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
    if (memoryId === '') throw new ConfigValidationError('memoryId', '不能为空');
    if (!store.deleteMemory(memoryId)) throw new ApiError(404, `找不到记忆：${memoryId}`);
    this.logger.info?.(`[colleague-agent] 后台删除记忆：${colleague.id} / ${memoryId}`);
    return { removed: true, memoryId };
  }

  async promoteMemory(input) {
    if (!isRecord(input)) throw new ConfigValidationError('memory', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
    if (memoryId === '') throw new ConfigValidationError('memoryId', '不能为空');
    const memory = store.promoteMemory(memoryId);
    if (!memory) throw new ApiError(404, `找不到记忆：${memoryId}`);
    this.logger.info?.(`[colleague-agent] 后台提升为全局共享记忆：${colleague.id} / ${memoryId}`);
    return { memory };
  }

  async rejectMemoryCandidate(input) {
    if (!isRecord(input)) throw new ConfigValidationError('memory', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
    if (memoryId === '') throw new ConfigValidationError('memoryId', '不能为空');
    const memory = store.rejectMemoryCandidate(memoryId);
    if (!memory) throw new ApiError(404, '找不到待确认的共享候选');
    this.logger.info?.(`[colleague-agent] 后台驳回共享候选：${colleague.id} / ${memoryId}`);
    return { memory };
  }

  async demoteMemory(input) {
    if (!isRecord(input)) throw new ConfigValidationError('memory', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
    if (memoryId === '') throw new ConfigValidationError('memoryId', '不能为空');
    const memory = store.demoteMemory(memoryId);
    if (!memory) throw new ApiError(404, `找不到记忆：${memoryId}`);
    this.logger.info?.(`[colleague-agent] 后台取消全局共享：${colleague.id} / ${memoryId}`);
    return { memory };
  }

  async clearChatMemory(input) {
    if (!isRecord(input)) throw new ConfigValidationError('memory', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
    if (chatId === '') throw new ConfigValidationError('chatId', '不能为空');
    const removed = store.clearChatMemory(chatId);
    let reset = { deferred: false, reset: 0 };
    try {
      reset = await this.resetConversation(colleague.id, chatId, store);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 清空记忆后重置会话失败（${colleague.id} / ${chatId}）：${safeLogMessage(error)}`);
    }
    this.logger.info?.(`[colleague-agent] 后台清空群记忆：${colleague.id} / ${chatId} / 摘要 ${removed.summaries} 条、本群记忆 ${removed.memories} 条`);
    return { ...removed, chatId, reset };
  }

  async removeSummary(input) {
    if (!isRecord(input)) throw new ConfigValidationError('summary', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
    if (chatId === '') throw new ConfigValidationError('chatId', '不能为空');
    const threadKey = typeof input.threadKey === 'string' ? input.threadKey.trim() : '';
    if (!store.deleteChatSummary(chatId, threadKey)) throw new ApiError(404, '找不到对应的摘要');
    this.logger.info?.(`[colleague-agent] 后台删除会话摘要：${colleague.id} / ${chatId}${threadKey ? ` / ${threadKey}` : ''}`);
    return { removed: true, chatId, threadKey };
  }

  async verifyMemory(input) {
    if (!isRecord(input)) throw new ConfigValidationError('memory', '应为对象');
    const { colleague, store } = this.#memoryContext(input);
    const memoryId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
    if (memoryId === '') throw new ConfigValidationError('memoryId', '不能为空');
    const existing = store.getMemory(memoryId);
    if (!existing) throw new ApiError(404, `找不到记忆：${memoryId}`);
    if (!this.memory) throw new ApiError(503, '记忆服务不可用');
    const results = await this.memory.verifyMessageSources({
      store,
      colleagueId: colleague.id,
      messageIds: existing.sourceMessageIds,
    });
    return {
      memory: store.getMemory(memoryId),
      results: Object.fromEntries(results),
    };
  }

  async saveSharedKnowledge(input) {
    if (!isRecord(input)) throw new ConfigValidationError('sharedKnowledge', '应为对象');
    const entry = await this.configStore.upsertSharedKnowledge({
      id: typeof input.id === 'string' ? input.id : undefined,
      title: input.title,
      content: input.content,
    });
    this.logger.info?.(`[colleague-agent] 保存团队公共资料：${entry.id} / ${entry.title}`);
    return { entry, sharedKnowledge: this.configStore.snapshot().sharedKnowledge ?? [] };
  }

  async removeSharedKnowledge(input) {
    if (!isRecord(input)) throw new ConfigValidationError('sharedKnowledge', '应为对象');
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (id === '') throw new ConfigValidationError('id', '不能为空');
    const removed = await this.configStore.removeSharedKnowledge(id);
    if (!removed) throw new ApiError(404, `找不到团队公共资料：${id}`);
    this.logger.info?.(`[colleague-agent] 删除团队公共资料：${id}`);
    return { removed: true, id, sharedKnowledge: this.configStore.snapshot().sharedKnowledge ?? [] };
  }

  async saveDefaults(input) {
    if (!isRecord(input)) throw new ConfigValidationError('defaults', '应为对象');
    const before = this.configStore.snapshot();
    let saved;
    try {
      saved = await this.configStore.upsertDefaults({ methodology: input.methodology });
    } catch (error) {
      if (error instanceof ConfigStoreError) throw new ApiError(500, error.message);
      throw error;
    }
    const changed = (before.defaults?.methodology ?? '') !== saved.methodology;
    if (changed) {
      for (const colleague of before.colleagues) {
        await this.approvalBroker?.cancelColleague?.(colleague.id);
        await this.questionBroker?.cancelColleague?.(colleague.id);
        await this.pipeline?.stopColleague?.(colleague.id);
        await this.agentRuntime?.releaseColleague?.(colleague.id);
      }
    }
    this.logger.info?.(`[colleague-agent] 保存插件默认工作方法（${changed ? '已更新' : '未变化'}，长度 ${saved.methodology.length}）`);
    return this.getState();
  }

  async saveUnrestrictedAccess(input) {
    if (!isRecord(input) || typeof input.unrestrictedAccess !== 'boolean') {
      throw new ConfigValidationError('unrestrictedAccess', '应为布尔值');
    }
    const before = this.configStore.snapshot();
    let saved;
    try {
      saved = await this.configStore.setUnrestrictedAccess(input.unrestrictedAccess);
    } catch (error) {
      if (error instanceof ConfigStoreError) throw new ApiError(500, error.message);
      throw error;
    }
    const changed = (before.unrestrictedAccess === true) !== saved;
    if (changed) {
      for (const colleague of before.colleagues) {
        await this.approvalBroker?.cancelColleague?.(colleague.id);
        await this.questionBroker?.cancelColleague?.(colleague.id);
        await this.pipeline?.stopColleague?.(colleague.id);
        await this.agentRuntime?.releaseColleague?.(colleague.id);
      }
    }
    this.logger.info?.(`[colleague-agent] 保存工具权限模式（${saved ? '全权限' : '受控'}${changed ? '，已切换' : '，未变化'}）`);
    return this.getState();
  }

  async saveCodingDelegation(input) {
    if (!isRecord(input)) throw new ConfigValidationError('codingDelegation', '应为对象');
    const hasEnabled = input.codingDelegation !== undefined;
    const hasTimeout = input.codingTimeoutMinutes !== undefined;
    if (!hasEnabled && !hasTimeout) throw new ConfigValidationError('codingDelegation', '需要提供 codingDelegation 或 codingTimeoutMinutes');
    if (hasEnabled && typeof input.codingDelegation !== 'boolean') {
      throw new ConfigValidationError('codingDelegation', '应为布尔值');
    }
    if (hasTimeout && (!Number.isInteger(input.codingTimeoutMinutes)
      || input.codingTimeoutMinutes < 1 || input.codingTimeoutMinutes > 240)) {
      throw new ConfigValidationError('codingTimeoutMinutes', '应为 1 到 240 的整数');
    }
    const before = this.configStore.snapshot();
    const timeoutNow = () => (typeof this.configStore.codingTimeoutMinutes === 'function'
      ? this.configStore.codingTimeoutMinutes()
      : 30);
    try {
      if (hasEnabled) await this.configStore.setCodingDelegation(input.codingDelegation);
      if (hasTimeout) {
        if (typeof this.configStore.setCodingTimeoutMinutes !== 'function') {
          throw new ConfigValidationError('codingTimeoutMinutes', '当前配置存储不支持保存超时设置');
        }
        await this.configStore.setCodingTimeoutMinutes(input.codingTimeoutMinutes);
      }
    } catch (error) {
      if (error instanceof ConfigStoreError) throw new ApiError(500, error.message);
      throw error;
    }
    const beforeEnabled = before.codingDelegation !== false;
    const afterEnabled = hasEnabled ? input.codingDelegation : beforeEnabled;
    const beforeTimeout = before.codingTimeoutMinutes ?? 30;
    const afterTimeout = hasTimeout ? input.codingTimeoutMinutes : timeoutNow();
    const changed = beforeEnabled !== afterEnabled || beforeTimeout !== afterTimeout;
    if (changed) this.agentRuntime?.refreshCodingDelegation?.();
    this.logger.info?.(`[colleague-agent] 保存编码专家委派（${afterEnabled ? '开启' : '关闭'}，超时 ${afterTimeout} 分钟${changed ? '，已切换' : '，未变化'}）`);
    return this.getState();
  }

  #tryStore(colleagueId) {
    try {
      return this.#store(colleagueId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 无法打开本地数据库（${colleagueId}）：${safeLogMessage(error)}`);
      return null;
    }
  }

  #rememberScopeBaseline(colleagueId) {
    try {
      const store = this.#tryStore(colleagueId);
      if (!store) return;
      store.setMeta('permissions.scopes', JSON.stringify([...REGISTRATION_SCOPES]));
      store.setMeta('permissions.audit_issue', null);
      this.gateway.clearPermissionIssue?.(colleagueId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 记录权限基线失败（${colleagueId}）：${safeLogMessage(error)}`);
    }
  }

  #recordAuditIssue(colleagueId, store, error) {
    try {
      const message = safeLogMessage(error);
      const code = typeof error?.code === 'number' ? error.code : null;
      const scopes = extractPermissionScopes(message);
      store.setMeta('permissions.audit_issue', JSON.stringify({
        code,
        scopes,
        message: message.slice(0, 300),
        at: this.now(),
      }));
    } catch (metaError) {
      this.logger.warn?.(`[colleague-agent] 记录成员核验告警失败（${colleagueId}）：${safeLogMessage(metaError)}`);
    }
  }

  #permissionNotice(colleague, store) {
    if ((colleague.channel ?? 'feishu') !== 'feishu') return null;
    if (!store?.db) return null;
    try {
      let baselineRaw = store.getMeta('permissions.scopes', null);
      if (baselineRaw === null) {
        // 旧数据没有权限基线：按当前清单初始化，避免对老同事误报；运行时的权限错误仍会单独提示。
        baselineRaw = JSON.stringify([...REGISTRATION_SCOPES]);
        store.setMeta('permissions.scopes', baselineRaw);
      }
      let baseline = [];
      try {
        const parsed = JSON.parse(baselineRaw);
        if (Array.isArray(parsed)) baseline = parsed.filter((scope) => typeof scope === 'string');
      } catch {
        baseline = [];
      }
      const missing = REGISTRATION_SCOPES.filter((scope) => !baseline.includes(scope));
      if (missing.length > 0) {
        return {
          kind: 'scopes-updated',
          scopes: missing,
          detail: '插件更新了所需权限，请补齐权限并在飞书完成发布或管理员审批',
        };
      }
      const status = this.gateway.getStatus(colleague.id);
      if (status.permissionError) {
        return {
          kind: 'permission-error',
          scopes: Array.isArray(status.permissionError.scopes) ? status.permissionError.scopes : [],
          detail: typeof status.permissionError.message === 'string' ? status.permissionError.message : '',
        };
      }
      const auditRaw = store.getMeta('permissions.audit_issue', null);
      if (auditRaw) {
        let issue = null;
        try {
          issue = JSON.parse(auditRaw);
        } catch {
          issue = null;
        }
        if (issue && typeof issue === 'object') {
          const scopes = Array.isArray(issue.scopes) ? issue.scopes.filter((scope) => typeof scope === 'string') : [];
          return {
            kind: 'audit-error',
            scopes,
            detail: typeof issue.message === 'string' ? issue.message : '',
          };
        }
      }
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取权限提示失败（${colleague.id}）：${safeLogMessage(error)}`);
    }
    return null;
  }

  #scheduleConnection(colleague) {
    if (this.disposed) return;
    this.#track(this.#connectColleague(colleague), `connect:${colleague.id}`);
  }

  async #connectColleague(colleague) {
    if (this.disposed) return;
    const creds = channelCredentials(colleague);
    const label = channelLabel(creds.channel);
    let secret;
    try {
      secret = await this.credentials.resolve(creds.appSecretRef);
      if (this.disposed) return;
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取凭据失败（${colleague.id}）：${safeLogMessage(error)}`);
      await this.gateway.connect(colleague, '').catch(() => {});
      return;
    }
    try {
      await this.gateway.ensureConnected(colleague, secret ?? '');
      if (this.disposed) {
        await Promise.resolve(this.gateway.disconnect?.(colleague.id)).catch(() => {});
        return;
      }
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 连接${label}失败（${colleague.id}）：${safeLogMessage(error)}`);
      return;
    }
    // 启动恢复（中断 run/卡片/审批提问/已接收消息）只在每个同事本次进程首次连接时执行一次；
    // 保存配置/群允许等触发的重复连接不得把正在运行的回复误标为中断或重复回放。
    const firstRecovery = !this.#startupRecovered.has(colleague.id);
    if (firstRecovery) {
      this.#startupRecovered.add(colleague.id);
      try {
        await this.approvalBroker?.recoverStale?.(colleague.id);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 恢复遗留审批记录失败（${colleague.id}）：${safeLogMessage(error)}`);
      }
      try {
        await this.questionBroker?.recoverStale?.(colleague.id);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 恢复遗留提问记录失败（${colleague.id}）：${safeLogMessage(error)}`);
      }
      try {
        await this.cardMappingObserver?.recoverAll?.([colleague]);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 恢复遗留卡片/表情记录失败（${colleague.id}）：${safeLogMessage(error)}`);
      }
    }
    const chatAuth = this.#chatAuth(colleague.id);
    if (chatAuth) {
      const latestForAuth = this.configStore.findColleague(colleague.id) ?? colleague;
      for (const chatId of latestForAuth.groups?.allow ?? []) {
        try {
          // 连接就绪只补齐缺失的授权记录，不覆盖进行中的配置变更；已有记录由配置变更路径维护。
          if (!chatAuth.getChat(chatId)) {
            chatAuth.setAllowedConfig({ chatId, allowed: true, chatType: 'group', now: this.now() });
          }
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 同步聊天授权状态失败（${colleague.id} / ${chatId}）：${safeLogMessage(error)}`);
        }
      }
    }
      if (creds.channel === 'feishu') {
        try {
          await this.#runMembershipAudits(colleague.id);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 启动成员核验失败（${colleague.id}）：${safeLogMessage(error)}`);
        }
      }
    if (firstRecovery) {
      try {
        await this.#recoverAcceptedMessages(colleague.id);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 恢复待处理消息失败（${colleague.id}）：${safeLogMessage(error)}`);
      }
    }
    try {
      await this.#replayDeferredMessages(colleague.id);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 重放冻结期间消息失败（${colleague.id}）：${safeLogMessage(error)}`);
    }
    if (creds.channel === 'feishu') {
      this.#track(this.#runCatchupFor(colleague), `catchup:${colleague.id}`);
    }
    await this.#autoEnablePendingGroups(colleague.id);
    const latest = this.configStore.findColleague(colleague.id) ?? colleague;
    if (creds.channel === 'feishu') {
      for (const chatId of latest.groups?.allow ?? []) {
        this.#track(this.#backfillGroupHistory(latest.id, chatId), `backfill:${latest.id}:${chatId}`);
      }
    }
  }

  #setChatInfoCache(key, value) {
    this.#chatInfoCache.delete(key);
    this.#chatInfoCache.set(key, value);
    while (this.#chatInfoCache.size > CHAT_INFO_CACHE_LIMIT) {
      const oldest = this.#chatInfoCache.keys().next().value;
      this.#chatInfoCache.delete(oldest);
    }
  }

  getCachedChatInfo(colleagueId, chatId) {
    const entry = this.#chatInfoCache.get(`${colleagueId}:${chatId}`);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return chatInfoResult(entry);
  }

  async resolveChatInfo(colleagueId, chatId, { chatType = 'group', peerOpenId = '' } = {}) {
    const key = `${colleagueId}:${chatId}`;
    const now = Date.now();
    const cached = this.#chatInfoCache.get(key);
    if (cached && cached.expiresAt > now) return chatInfoResult(cached);
    const failure = this.#chatInfoFailures.get(key);
    if (failure && failure.until > now) {
      return chatInfoResult(cached);
    }
    if (typeof this.gateway.getChatInfo !== 'function') {
      return chatInfoResult(cached);
    }
    let inflight = this.#chatInfoInflight.get(key);
    if (!inflight) {
      const colleague = this.configStore.findColleague(colleagueId);
      if (!colleague || !colleague.enabled) {
        return chatInfoResult(cached);
      }
      let pending;
      pending = (async () => {
        try {
          const result = await this.gateway.getChatInfo(colleagueId, chatId, {
            ...(chatType === 'p2p' && typeof peerOpenId === 'string' && peerOpenId !== '' ? { peerOpenId } : {}),
          });
          const info = {
            name: typeof result?.name === 'string' ? result.name.trim() : '',
            chatMode: typeof result?.chatMode === 'string' ? result.chatMode : '',
            groupMessageType: typeof result?.groupMessageType === 'string' ? result.groupMessageType : '',
            expiresAt: Date.now() + CHAT_INFO_TTL_MS,
          };
          this.#setChatInfoCache(key, info);
          this.#chatInfoFailures.delete(key);
          return chatInfoResult(info);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 读取会话信息失败，降级为仅 chatId（${colleagueId} / ${chatId}）：${safeLogMessage(error)}`);
          this.#chatInfoFailures.delete(key);
          this.#chatInfoFailures.set(key, { until: Date.now() + CHAT_INFO_FAILURE_TTL_MS });
          while (this.#chatInfoFailures.size > CHAT_INFO_CACHE_LIMIT) {
            const oldest = this.#chatInfoFailures.keys().next().value;
            this.#chatInfoFailures.delete(oldest);
          }
          const stale = this.#chatInfoCache.get(key);
          return chatInfoResult(stale);
        } finally {
          if (this.#chatInfoInflight.get(key) === pending) this.#chatInfoInflight.delete(key);
        }
      })();
      this.#chatInfoInflight.set(key, pending);
      inflight = pending;
    }
    return await inflight;
  }

  async handleChatUpdatedEvent(colleagueId, payload) {
    if (this.disposed) return;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.enabled) return;
    let update;
    try {
      update = normalizeChatUpdatedEvent(payload);
    } catch (error) {
      if (error instanceof EventNormalizationError) {
        this.logger.warn?.(`[colleague-agent] 忽略无法解析的群信息更新事件（${colleagueId}）：${error.message}`);
        return;
      }
      throw error;
    }
    update = {
      ...update,
      chatId: canonicalChatId(update.chatId, 'feishu'),
      eventId: rewriteFeishuTokens(update.eventId),
    };
    const key = `${colleagueId}:${update.chatId}`;
    const existing = this.#chatInfoCache.get(key);
    if (update.name === '') {
      this.#chatInfoCache.delete(key);
      this.#chatInfoFailures.delete(key);
      this.logger.info?.(`[colleague-agent] 群信息已变更，名称将在下次读取时刷新：${colleagueId} / ${update.chatId}`);
      return;
    }
    this.#setChatInfoCache(key, {
      name: update.name,
      chatMode: existing?.chatMode ?? '',
      groupMessageType: existing?.groupMessageType ?? '',
      expiresAt: Date.now() + CHAT_INFO_TTL_MS,
    });
    this.#chatInfoFailures.delete(key);
    this.logger.info?.(`[colleague-agent] 群名称已更新：${colleagueId} / ${update.chatId} / ${update.name}`);
  }

  async #autoEnablePendingGroups(colleagueId) {
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.enabled || colleague.groups?.requireAddedByToEnable !== false) return;
    const store = this.#tryStore(colleagueId);
    if (!store) return;
    for (const group of store.listPendingGroups()) {
      if (this.disposed) return;
      const latest = this.configStore.findColleague(colleagueId);
      if (!latest) return;
      if (latest.groups?.allow?.includes(group.chatId)) {
        store.deletePendingGroup(group.chatId);
        continue;
      }
      if (group.autoEnableConsumed) continue;
      const chatAuthForGroup = this.#chatAuth(colleagueId, store);
      const currentChat = chatAuthForGroup?.getChat(group.chatId) ?? null;
      if (group.memberVersion > 0 && currentChat && currentChat.memberVersion > 0
        && group.memberVersion !== currentChat.memberVersion) continue;
      const intents = this.#enableIntents(colleagueId, store);
      const begun = intents?.begin({
        chatId: group.chatId,
        policy: 'auto',
        appId: channelCredentials(latest).appId,
        verifyDeadline: this.now() + ENABLE_INTENT_TTL_MS,
      });
      if (begun && !begun.created) continue;
      try {
        await this.setGroupAllowed({ id: colleagueId, chatId: group.chatId, allowed: true });
        if (begun?.created) {
          try {
            intents.complete({
              intentId: begun.intent.intentId,
              boundAuthEpoch: this.#chatAuth(colleagueId, store)?.getChat(group.chatId)?.authEpoch ?? null,
            });
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 记录启用意图完成失败（${colleagueId} / ${group.chatId}）：${safeLogMessage(error)}`);
          }
        }
        this.logger.info?.(`[colleague-agent] 配置关闭启用限制，自动启用待启用群：${colleagueId} / ${group.chatId}`);
        const updated = this.configStore.findColleague(colleagueId);
        if (updated) {
          this.#queueTextReply({
            colleague: updated,
            store,
            dedupeKey: `auto-enable:${group.chatId}`,
            chatId: group.chatId,
            text: ts('enabled', {}, this.#localeFor(updated)),
            logLabel: '自动启用通知',
          });
        }
      } catch (error) {
        if (begun?.created) {
          try {
            const pendingChange = store.db.prepare('SELECT change_id FROM pending_config_change WHERE colleague_id = ? AND chat_id = ? LIMIT 1').get(colleagueId, group.chatId);
            if (pendingChange) intents.markCompensation({ intentId: begun.intent.intentId, reason: safeLogMessage(error) });
            else {
              intents.cancel({ intentId: begun.intent.intentId, reason: safeLogMessage(error) });
              store.markPendingGroupConsumed?.(group.chatId, { memberVersion: group.memberVersion || null, intentId: begun.intent.intentId });
            }
          } catch { /* 意图记录失败不阻塞原有失败处理 */ }
        }
        this.logger.warn?.(`[colleague-agent] 自动启用待启用群失败（${colleagueId} / ${group.chatId}）：${safeLogMessage(error)}`);
      }
    }
  }

  async #runCatchupFor(colleague) {
    if (this.disposed || !colleague || !colleague.enabled) return;
    if ((colleague.channel ?? 'feishu') !== 'feishu') return;
    let status = null;
    try { status = this.gateway.getStatus?.(colleague.id) ?? null; } catch { status = null; }
    if (!status || status.state !== 'connected') return;
    const store = this.#tryStore(colleague.id);
    if (!store || !store.db) return;
    let entry = this.#catchupScanners.get(colleague.id);
    if (!entry || entry.store !== store) {
      const scanner = new CatchupScanner({
        db: store.db,
        colleagueId: colleague.id,
        gateway: this.gateway,
        store,
        allowedGroups: () => this.configStore.findColleague(colleague.id)?.groups?.allow ?? [],
        logger: this.logger,
        now: this.now,
        onEligible: (message) => {
          const latest = this.configStore.findColleague(colleague.id) ?? colleague;
          if (!latest.enabled) return;
          this.pipeline?.accept?.(latest, message, store);
        },
      });
      entry = { store, scanner };
      this.#catchupScanners.set(colleague.id, entry);
    }
    return await entry.scanner.tick();
  }

  async #recoverAcceptedMessages(colleagueId, store = null) {
    if (this.disposed) return 0;
    const target = store ?? this.#tryStore(colleagueId);
    if (!target || typeof target.listAcceptedMessages !== 'function') return 0;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.enabled) return 0;
    let messages = [];
    try {
      messages = target.listAcceptedMessages({ since: this.now() - ACCEPTED_MESSAGE_RECOVERY_TTL_MS, limit: 50 });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取待恢复入站消息失败（${colleagueId}）：${safeLogMessage(error)}`);
      return 0;
    }
    let recovered = 0;
    for (const message of messages) {
      if (this.disposed) break;
      try {
        if (target.getMessage(message.messageId)?.deleted) continue;
        const run = target.db.prepare('SELECT id FROM reply_runs WHERE colleague_id = ? AND trigger_message_id = ? LIMIT 1')
          .get(colleagueId, message.messageId);
        if (run) {
          target.updateMessageReplyState(message.messageId, { replyState: 'planning', phase: 'planning', runId: run.id });
          continue;
        }
        if (message.chatType !== 'p2p' && !colleague.groups?.allow?.includes(message.chatId)) {
          target.updateMessageReplyState(message.messageId, { replyState: 'skipped', phase: 'recovered_unauthorized' });
          continue;
        }
        this.pipeline?.accept?.(colleague, message, target);
        target.updateMessageReplyState(message.messageId, { replyState: 'recovered', phase: 'recovered' });
        recovered += 1;
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 恢复已接收消息失败（${colleagueId} / ${message.messageId}）：${safeLogMessage(error)}`);
      }
    }
    if (recovered > 0) {
      this.logger.info?.(`[colleague-agent] 已重新送入 ${recovered} 条待处理消息（${colleagueId}）`);
    }
    return recovered;
  }

  async #replayDeferredMessages(colleagueId, store = null) {
    if (this.disposed) return 0;
    const target = store ?? this.#tryStore(colleagueId);
    if (!target || typeof target.listDeferredMessages !== 'function') return 0;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.enabled) return 0;
    let messages = [];
    try {
      messages = target.listDeferredMessages({ since: this.now() - ACCEPTED_MESSAGE_RECOVERY_TTL_MS, limit: 100 });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取冻结期间消息失败（${colleagueId}）：${safeLogMessage(error)}`);
      return 0;
    }
    if (messages.length === 0) return 0;
    let pendingConfigChange = null;
    try {
      pendingConfigChange = target.db.prepare('SELECT change_id FROM pending_config_change WHERE colleague_id = ? LIMIT 1').get(colleagueId) ?? null;
    } catch {
      pendingConfigChange = null;
    }
    const chatAuth = this.#chatAuth(colleagueId, target);
    let replayed = 0;
    for (const message of messages) {
      if (this.disposed) break;
      try {
        if (target.getMessage(message.messageId)?.deleted) {
          target.updateMessageReplyState(message.messageId, { replyState: 'skipped', phase: 'recalled' });
          continue;
        }
        const run = target.db.prepare('SELECT id FROM reply_runs WHERE colleague_id = ? AND trigger_message_id = ? LIMIT 1')
          .get(colleagueId, message.messageId);
        if (run) {
          target.updateMessageReplyState(message.messageId, { replyState: 'planning', phase: 'planning', runId: run.id });
          continue;
        }
        if (pendingConfigChange) continue;
        if (message.chatType !== 'p2p') {
          const verdict = chatAuth?.checkEligibility({ chatId: message.chatId, createdAt: message.createdAt, messageId: message.messageId, now: this.now() });
          if (verdict && !verdict.allowed) {
            if (verdict.reason === 'membership_pending') continue;
            target.updateMessageReplyState(message.messageId, { replyState: 'skipped', phase: 'unauthorized' });
            continue;
          }
        }
        this.pipeline?.accept?.(colleague, message, target);
        // 正常准入后消息由管道/观测器落为 accepted；仅当管道未更新状态时补记 accepted，保证后续崩溃恢复仍能扫到。
        const after = typeof target.getMessage === 'function' ? target.getMessage(message.messageId) : null;
        if (after && after.replyState === 'received') {
          target.updateMessageReplyState(message.messageId, { replyState: 'accepted', phase: 'accepted' });
        }
        replayed += 1;
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 重放冻结期间消息失败（${colleagueId} / ${message.messageId}）：${safeLogMessage(error)}`);
      }
    }
    if (replayed > 0) {
      this.logger.info?.(`[colleague-agent] 已重放 ${replayed} 条冻结期间消息（${colleagueId}）`);
    }
    return replayed;
  }

  async #runMembershipAudits(colleagueId) {
    if (this.disposed) return { audited: 0, failed: 0 };
    if ((this.configStore.findColleague(colleagueId)?.channel ?? 'feishu') !== 'feishu') return { audited: 0, failed: 0 };
    if (typeof this.gateway.isInChat !== 'function') return { audited: 0, failed: 0 };
    const store = this.#tryStore(colleagueId);
    if (!store?.db) return { audited: 0, failed: 0 };
    const chatAuth = this.#chatAuth(colleagueId, store);
    if (!chatAuth) return { audited: 0, failed: 0 };
    chatAuth.recoverRoutineAudits({ now: this.now() });
    let audited = 0;
    let failed = 0;
    for (const chat of chatAuth.listMembershipCandidates({ now: this.now() })) {
      if (this.disposed) break;
      chatAuth.beginMembershipAudit({ chatId: chat.chatId, now: this.now() });
      let inGroup;
      try {
        inGroup = await this.gateway.isInChat(colleagueId, chat.chatId);
      } catch (error) {
        chatAuth.failMembershipAudit({ chatId: chat.chatId, now: this.now() });
        failed += 1;
        this.#recordAuditIssue(colleagueId, store, error);
        this.logger.warn?.(`[colleague-agent] 成员回源核验失败（${colleagueId} / ${chat.chatId}）：${safeLogMessage(error)}`);
        continue;
      }
      const outcome = chatAuth.completeMembershipAudit({ chatId: chat.chatId, inGroup, now: this.now() });
      try {
        store.setMeta('permissions.audit_issue', null);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 清除成员核验告警失败（${colleagueId} / ${chat.chatId}）：${safeLogMessage(error)}`);
      }
      try {
        if (inGroup) {
          if (outcome.chat && outcome.chat.allowedConfig === false) {
            store.deletePendingGroup(chat.chatId);
            store.recordPendingGroup(chat.chatId, {
              addedBy: null,
              memberVersion: outcome.chat.memberVersion,
              eventId: null,
              now: this.now(),
            });
          }
        } else {
          store.deletePendingGroup(chat.chatId);
        }
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 同步成员核验后的待启用记录失败（${colleagueId} / ${chat.chatId}）：${safeLogMessage(error)}`);
      }
      audited += 1;
    }
    return { audited, failed };
  }

  async #runCatchupScans() {
    if (this.disposed || this.#catchupRunning) return;
    this.#catchupRunning = true;
    try {
      const config = this.configStore.snapshot();
      for (const colleague of config.colleagues ?? []) {
        if (!colleague.enabled) continue;
        try {
          await this.#runCatchupFor(colleague);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 补拉扫描异常（${colleague.id}）：${safeLogMessage(error)}`);
        }
        try {
          await this.#runMembershipAudits(colleague.id);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 成员回源核验异常（${colleague.id}）：${safeLogMessage(error)}`);
        }
        try {
          await this.#replayDeferredMessages(colleague.id);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 重放冻结期间消息异常（${colleague.id}）：${safeLogMessage(error)}`);
        }
      }
    } finally {
      this.#catchupRunning = false;
    }
  }

  async resumeLockedCatchup({ colleagueId = null } = {}) {
    const config = this.configStore.snapshot();
    const targets = colleagueId ? [this.#requireColleague(colleagueId)] : (config.colleagues ?? []);
    let unlocked = 0;
    for (const colleague of targets) {
      const store = this.#tryStore(colleague.id);
      if (!store?.db) continue;
      const entry = this.#catchupScanners.get(colleague.id);
      const scanner = entry && entry.store === store ? entry.scanner : new CatchupScanner({
        db: store.db,
        colleagueId: colleague.id,
        gateway: this.gateway,
        store,
        allowedGroups: () => this.configStore.findColleague(colleague.id)?.groups?.allow ?? [],
        logger: this.logger,
        now: this.now,
        onEligible: (message) => {
          const latest = this.configStore.findColleague(colleague.id) ?? colleague;
          if (!latest.enabled) return;
          this.pipeline?.accept?.(latest, message, store);
        },
      });
      const rows = store.db.prepare("SELECT chat_id FROM chat_watermarks WHERE colleague_id = ? AND scan_status = 'paused_locked'").all(colleague.id);
      for (const row of rows) {
        try {
          if (scanner.unlockChat(row.chat_id, { now: this.now() })) unlocked += 1;
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 解锁补拉扫描失败（${colleague.id} / ${row.chat_id}）：${safeLogMessage(error)}`);
        }
      }
    }
    return { unlocked };
  }

  async #backfillGroupHistory(colleagueId, chatId) {
    if (this.disposed) return;
    const key = `${colleagueId}:${chatId}`;
    if (this.#backfilling.has(key)) return;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.groups?.allow?.includes(chatId)) return;
    if ((colleague.channel ?? 'feishu') !== 'feishu') return;
    const store = this.#tryStore(colleagueId);
    if (!store) return;
    const marker = `history-backfill:${chatId}`;
    if (store.hasSimpleEvent?.(marker)) return;
    this.#backfilling.add(key);
    try {
      let items;
      try {
        items = await this.gateway.listChatMessages(colleagueId, chatId, { max: 100 });
      } catch (error) {
        const code = error instanceof ChannelError ? error.code : null;
        if (code === 230050 || code === 230073 || code === 10050) {
          store.recordSimpleEvent({ eventId: marker, kind: 'history_backfill' });
          this.logger.info?.(`[colleague-agent] 群历史不可见，之后只从入群后开始：${colleagueId} / ${chatId}`);
        } else {
          this.logger.warn?.(`[colleague-agent] 补读群历史失败（${colleagueId} / ${chatId}）：${safeLogMessage(error)}`);
        }
        return;
      }
      if (this.disposed) return;
      const status = this.gateway.getStatus(colleagueId);
      let inserted = 0;
      for (const item of items) {
        if (!item) continue;
        if (item.deleted === true) {
          // 历史列表中的明确删除与 WS 撤回走同一事务/同一管线失效入口，不得跳过。
          const deletedId = typeof item.message_id === 'string' ? item.message_id.trim() : '';
          if (deletedId === '') continue;
          try {
            store.recordMessageRecall({
              eventId: `history-deleted:${deletedId}`,
              messageId: deletedId,
              source: 'history-list',
            });
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 记录历史删除失败（${colleagueId} / ${deletedId}）：${safeLogMessage(error)}`);
          }
          try {
            await this.pipeline?.handleMessageRecalled?.(colleagueId, deletedId);
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 清理历史删除消息的待处理批次失败（${colleagueId} / ${deletedId}）：${safeLogMessage(error)}`);
          }
          continue;
        }
        const message = normalizeHistoryMessage(item, chatId, {
          botOpenId: status.botOpenId ?? null,
          appId: status.appId ?? channelCredentials(colleague).appId ?? null,
        });
        if (!message) continue;
        try {
          const result = store.recordInboundMessage({ ...message, source: 'history' });
          if (result.inserted) inserted += 1;
          if (result.identityCompleted === true || result.identityConflict === true) {
            this.pipeline?.notifyMessageChanged?.(colleagueId, message.messageId, {
              reason: result.identityConflict === true ? 'identity-conflict' : 'identity',
            });
          }
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 写入历史消息失败（${colleagueId} / ${message.messageId}）：${safeLogMessage(error)}`);
        }
      }
      store.recordSimpleEvent({ eventId: marker, kind: 'history_backfill' });
      this.logger.info?.(`[colleague-agent] 已补读群历史：${colleagueId} / ${chatId} / 新增 ${inserted} 条（共取 ${items.length} 条）`);
    } finally {
      this.#backfilling.delete(key);
    }
  }

  async getState() {
    const config = this.configStore.snapshot();
    const colleagues = [];
    for (const colleague of config.colleagues) {
      const creds = channelCredentials(colleague);
      let secretConfigured = false;
      let secretSource = null;
      try {
        const info = await this.credentials.describe(creds.appSecretRef);
        secretConfigured = info.configured;
        secretSource = info.source;
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 查询凭据状态失败（${colleague.id}）：${safeLogMessage(error)}`);
      }
      const store = this.#tryStore(colleague.id);
      const pendingGroups = store
        ? store.listPendingGroups().filter((group) => !colleague.groups.allow.includes(group.chatId))
        : [];
      const recentMessages = store
        ? store.listRecentMessages(RECENT_MESSAGE_LIMIT).map(previewMessage)
        : [];
      colleagues.push({
        ...colleague,
        secretConfigured,
        secretSource,
        status: this.gateway.getStatus(colleague.id),
        permissionNotice: this.#permissionNotice(colleague, store),
        pendingGroups,
        recentMessages,
      });
    }
    let modelCatalog = null;
    if (this.modelCatalog && typeof this.modelCatalog.getCatalog === 'function') {
      try {
        modelCatalog = await this.modelCatalog.getCatalog();
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 读取模型目录失败：${safeLogMessage(error)}`);
      }
    }
    const codingStatus = this.agentRuntime?.getCodingDelegationStatus?.() ?? null;
    return {
      version: 1,
      loadError: this.configStore.loadError,
      unrestrictedAccess: config.unrestrictedAccess === true,
      codingDelegation: {
        enabled: config.codingDelegation !== false,
        timeoutMinutes: this.configStore.codingTimeoutMinutes(),
        experts: codingStatus?.experts ?? [],
        worktrees: codingStatus?.worktrees === true,
      },
      activity: this.getActivity(),
      dshWorkspaces: this.workspaceResolver?.listWorkspaces() ?? [],
      defaults: { methodology: config.defaults?.methodology ?? '' },
      sharedKnowledge: config.sharedKnowledge ?? [],
      ...(modelCatalog ? { modelCatalog } : {}),
      colleagues,
    };
  }

  #validateWorkspaceConfig(colleague) {
    const switchableIds = colleague.switchableWorkspaceIds ?? [];
    if (!colleague.workspaceId && switchableIds.length === 0) return;
    if (!this.workspaceResolver?.available) {
      throw new ApiError(400, '当前 DSH 没有可用的工作区列表，无法绑定工作区');
    }
    const check = (workspaceId, field) => {
      const workspace = this.workspaceResolver.getWorkspace(workspaceId);
      if (!workspace) throw new ApiError(400, `${field} 指向的工作区不存在：${workspaceId}`);
      if (!workspace.available) {
        throw new ApiError(400, `${field} 指向的工作区主目录不可用：${workspace.title}（${workspace.mainDirectory || '未配置目录'}）`);
      }
    };
    if (colleague.workspaceId) check(colleague.workspaceId, '默认工作区');
    for (const workspaceId of switchableIds) {
      check(workspaceId, '可切换工作区');
    }
  }

  #requireColleague(id) {
    if (typeof id !== 'string' || !COLLEAGUE_ID_PATTERN.test(id)) {
      throw new ConfigValidationError('id', '格式不正确');
    }
    const colleague = this.configStore.findColleague(id);
    if (!colleague) throw new ApiError(404, `找不到同事：${id}`);
    return colleague;
  }

  async saveColleague(input) {
    if (!isRecord(input)) throw new ConfigValidationError('colleague', '应为对象');
    const current = this.configStore.snapshot();
    const requestedId = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : null;
    if (requestedId !== null && !COLLEAGUE_ID_PATTERN.test(requestedId)) {
      throw new ConfigValidationError('id', '格式不正确');
    }
    const existing = requestedId ? current.colleagues.find((entry) => entry.id === requestedId) ?? null : null;
    if (existing) {
      const pendingStore = this.#tryStore(existing.id);
      if (pendingStore?.db) {
        try {
          const pending = new ConfigChangeLedger({ db: pendingStore.db, colleagueId: existing.id, now: this.now }).getPending();
          if (pending) throw new ApiError(409, `该同事存在未解析的配置变更，暂时冻结：${existing.id}`);
        } catch (error) {
          if (error instanceof ApiError) throw error;
          this.logger.warn?.(`[colleague-agent] 读取配置待恢复记录失败（${existing.id}）：${safeLogMessage(error)}`);
        }
      }
    }
    const id = requestedId ?? generateColleagueId(current.colleagues.map((entry) => entry.id));
    const raw = existing
      ? mergeColleaguePatch(existing, { ...input, id })
      : { ...input, id };
    const normalized = normalizeColleague(raw, { defaultWorkspace: this.defaultWorkspace });
    this.#validateWorkspaceConfig(normalized);
    try {
      const validatedModels = await validateColleagueModels(this.llm, normalized.models, existing?.models);
      if (validatedModels === undefined) delete normalized.models;
      else normalized.models = validatedModels;
    } catch (error) {
      if (error instanceof ModelSelectionError) throw new ApiError(400, `模型配置无效：${error.message}`);
      throw error;
    }
    const secretInput = typeof input.appSecret === 'string' ? input.appSecret.trim() : '';
    if (!existing && secretInput === '') {
      throw new ApiError(400, '首次保存需要填写 App Secret');
    }
    const normalizedChannel = normalized.channel ?? 'feishu';
    const channelField = normalizedChannel === 'qq' ? 'qq' : 'feishu';
    if (existing && (existing.channel ?? 'feishu') !== normalizedChannel && secretInput === '') {
      throw new ApiError(400, '切换渠道需要重新填写 App Secret');
    }
    const existingCreds = existing ? channelCredentials(existing) : null;
    const normalizedCreds = channelCredentials(normalized);

    const oldRef = existingCreds?.appSecretRef || null;
    let newSecretRef = null;
    if (secretInput !== '') {
      const normalizedRef = normalized[channelField].appSecretRef;
      newSecretRef = existing
        ? nextSecretRefFor(normalizedChannel, id, oldRef, normalizedRef)
        : normalizedRef;
      normalized[channelField].appSecretRef = newSecretRef;
      try {
        await this.credentials.save(newSecretRef, secretInput);
      } catch (error) {
        throw new ApiError(500, `保存 App Secret 失败：${safeLogMessage(error)}`);
      }
    }
    const previousAllowSet = new Set(existing?.groups?.allow ?? []);
    const nextAllowSet = new Set(normalized.groups?.allow ?? []);
    const allowChanges = [];
    for (const chatId of previousAllowSet) {
      if (!nextAllowSet.has(chatId)) allowChanges.push({ chatId, oldAllowed: true, newAllowed: false });
    }
    for (const chatId of nextAllowSet) {
      if (!previousAllowSet.has(chatId)) allowChanges.push({ chatId, oldAllowed: false, newAllowed: true });
    }
    const usePendingCas = Boolean(existing) && allowChanges.length > 0;
    let pendingLedger = null;
    let pendingChange = null;
    let chatAuthForSave = null;
    const oldConfigFingerprint = existing ? configFingerprint(existing) : null;
    if (usePendingCas) {
      const pendingStore = this.#tryStore(existing.id);
      pendingLedger = pendingStore?.db
        ? new ConfigChangeLedger({ db: pendingStore.db, colleagueId: existing.id, now: this.now })
        : null;
      if (pendingLedger?.getPending()) throw new ApiError(409, `该同事存在未解析的配置变更，暂时冻结：${existing.id}`);
      chatAuthForSave = this.#chatAuth(existing.id);
      if (pendingLedger) {
        try {
          pendingChange = pendingLedger.begin({
            scope: 'colleague',
            oldFingerprint: oldConfigFingerprint,
            newFingerprint: configFingerprint(normalized),
            operation: {
              type: 'save_colleague',
              allowChanges,
              identityChanged: existing.enabled !== normalized.enabled
                || existingCreds.channel !== normalizedCreds.channel
                || existingCreds.appId !== normalizedCreds.appId
                || existingCreds.brand !== normalizedCreds.brand
                || newSecretRef !== null,
            },
          });
        } catch (error) {
          throw new ApiError(409, `登记配置变更失败：${safeLogMessage(error)}`);
        }
      }
      if (chatAuthForSave) {
        for (const change of allowChanges) {
          try {
            chatAuthForSave.setAllowedConfig({ chatId: change.chatId, allowed: change.newAllowed, chatType: 'group', now: this.now() });
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 预应用聊天授权变更失败（${existing.id} / ${change.chatId}）：${safeLogMessage(error)}`);
          }
        }
      }
    }
    try {
      if (usePendingCas) {
        const written = await this.configStore.compareAndWriteColleague(existing.id, oldConfigFingerprint, () => normalized);
        if (!written.applied) {
          if (chatAuthForSave) {
            for (const change of allowChanges) {
              try {
                chatAuthForSave.setAllowedConfig({ chatId: change.chatId, allowed: change.oldAllowed, chatType: 'group', now: this.now() });
              } catch (error) {
                this.logger.warn?.(`[colleague-agent] 回滚聊天授权变更失败（${existing.id} / ${change.chatId}）：${safeLogMessage(error)}`);
              }
            }
          }
          if (pendingLedger && pendingChange) {
            try {
              pendingLedger.cancel(pendingChange.changeId);
            } catch (error) {
              this.logger.warn?.(`[colleague-agent] 取消配置变更记录失败（${existing.id}）：${safeLogMessage(error)}`);
            }
          }
          throw new ApiError(409, '配置已被其他变更修改，请重试');
        }
        if (pendingLedger && pendingChange) {
          try {
            pendingLedger.confirm(pendingChange.changeId);
          } catch (error) {
            this.logger.warn?.(`[colleague-agent] 确认配置变更记录失败（${existing.id}）：${safeLogMessage(error)}`);
          }
        }
      } else {
        if (existing) {
          const written = await this.configStore.compareAndWriteColleague(existing.id, oldConfigFingerprint, () => normalized);
          if (!written?.applied) throw new ApiError(409, '配置已被其他变更修改，请重试');
        } else {
          await this.configStore.upsertColleague(normalized);
        }
      }
    } catch (error) {
      if (newSecretRef) {
        try {
          await this.credentials.remove(newSecretRef);
        } catch (removeError) {
          try {
            this.#credentialLedger(normalized.id)?.record({
              colleagueId: normalized.id, ref: newSecretRef, reason: 'unactivated_new',
              retireAfter: this.now() + CREDENTIAL_RETIRE_DELAY_MS, now: this.now(),
            });
          } catch { /* ignore */ }
          this.logger.warn?.(`[colleague-agent] 回滚新凭据引用失败（${normalized.id}）：${safeLogMessage(removeError)}`);
        }
      }
      if (error instanceof ConfigStoreError) throw new ApiError(500, error.message);
      throw error;
    }
    if (newSecretRef && oldRef && oldRef !== newSecretRef) {
      try {
        this.#credentialLedger(normalized.id)?.record({
          colleagueId: normalized.id, ref: oldRef, reason: 'old',
          retireAfter: this.now() + CREDENTIAL_RETIRE_DELAY_MS, now: this.now(),
        });
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 登记旧凭据退役义务失败（${normalized.id}）：${safeLogMessage(error)}`);
      }
    }
    for (const change of allowChanges) {
      if (change.newAllowed) continue;
      const store = this.#tryStore(normalized.id);
      if (!store) continue;
      try {
        store.deleteChatWorkspace?.(`${normalized.id}:${change.chatId}`);
        store.deleteChatModelStatesForChat?.(normalized.id, change.chatId);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 清理停用群状态失败（${normalized.id} / ${change.chatId}）：${safeLogMessage(error)}`);
      }
    }
    try {
      const chatAuth = this.#chatAuth(normalized.id);
      if (chatAuth) {
        const previousAllow = new Set(existing?.groups?.allow ?? []);
        const nextAllow = new Set(normalized.groups?.allow ?? []);
        for (const chatId of previousAllow) {
          if (!nextAllow.has(chatId)) chatAuth.setAllowedConfig({ chatId, allowed: false, now: this.now() });
        }
        for (const chatId of nextAllow) {
          chatAuth.syncFromConfig({ chatId, allowed: true, now: this.now() });
        }
      }
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 同步聊天授权状态失败（${normalized.id}）：${safeLogMessage(error)}`);
    }
    const identityEpochChanged = !existing
      || existing.enabled !== normalized.enabled
      || existingCreds.channel !== normalizedCreds.channel
      || existingCreds.appId !== normalizedCreds.appId
      || existingCreds.brand !== normalizedCreds.brand
      || secretInput !== '';
    if (identityEpochChanged) {
      this.#bumpIdentityEpoch(normalized.id, {
        reason: !existing ? 'create' : (secretInput !== '' ? 'credential' : 'identity'),
      });
    }

    const workspaceBindingChanged = Boolean(existing) && (
      existing.workspace !== normalized.workspace
      || existing.workspaceId !== normalized.workspaceId
      || JSON.stringify(existing.switchableWorkspaceIds ?? []) !== JSON.stringify(normalized.switchableWorkspaceIds ?? [])
    );
    const identityChanged = Boolean(existing) && (
      existing.persona !== normalized.persona
      || existing.methodology !== normalized.methodology
      || existing.workspace !== normalized.workspace
      || workspaceBindingChanged
    );
    const echoChanged = Boolean(existing) && existing.diagnosticEcho !== normalized.diagnosticEcho;
    if (!normalized.enabled || identityChanged || echoChanged) {
      await this.approvalBroker?.cancelColleague?.(normalized.id);
      await this.questionBroker?.cancelColleague?.(normalized.id);
      await this.pipeline?.stopColleague?.(normalized.id);
    }
    if (!normalized.enabled || (normalized.enabled && identityChanged)) {
      await this.agentRuntime?.releaseColleague?.(normalized.id);
    }
    if (normalized.enabled) this.#scheduleConnection(normalized);
    else await this.gateway.disconnect(normalized.id);
    this.logger.info?.(`[colleague-agent] 已保存同事配置：${normalized.id}（${existing ? '更新' : '新增'}）`);
    return this.getState();
  }

  async toggleColleague(input) {
    if (!isRecord(input)) throw new ConfigValidationError('toggle', '应为对象');
    const existing = this.#requireColleague(input.id);
    if (typeof input.enabled !== 'boolean') throw new ConfigValidationError('enabled', '应为布尔值');
    const normalized = normalizeColleague({ ...existing, enabled: input.enabled }, {
      defaultWorkspace: this.defaultWorkspace,
    });
    try {
      await this.configStore.upsertColleague(normalized);
    } catch (error) {
      if (error instanceof ConfigStoreError) throw new ApiError(500, error.message);
      throw error;
    }
    if (existing.enabled !== normalized.enabled) {
      this.#bumpIdentityEpoch(normalized.id, { reason: normalized.enabled ? 'enable' : 'disable' });
    }
    if (!normalized.enabled) {
      await this.approvalBroker?.cancelColleague?.(normalized.id);
      await this.questionBroker?.cancelColleague?.(normalized.id);
      await this.pipeline?.stopColleague?.(normalized.id);
      await this.agentRuntime?.releaseColleague?.(normalized.id);
      await this.gateway.disconnect(normalized.id);
    } else {
      this.#scheduleConnection(normalized);
    }
    this.logger.info?.(`[colleague-agent] 同事${normalized.enabled ? '启用' : '暂停'}：${normalized.id}`);
    return this.getState();
  }

  async removeColleague(input) {
    if (!isRecord(input)) throw new ConfigValidationError('remove', '应为对象');
    const existing = this.#requireColleague(input.id);
    const existingCreds = channelCredentials(existing);
    await this.approvalBroker?.cancelColleague?.(existing.id);
    await this.questionBroker?.cancelColleague?.(existing.id);
    await this.pipeline?.stopColleague?.(existing.id);
    await this.agentRuntime?.releaseColleague?.(existing.id);
    await this.gateway.disconnect(existing.id);
    const registry = this.#cleanupRegistry();
    const fingerprintBefore = configFingerprint(existing);
    let entry;
    try {
      await registry.load();
      const store = this.#tryStore(existing.id);
      let dbInstanceId = null;
      let lifecycleEpoch = 0;
      let identityEpoch = 0;
      if (store?.db) {
        dbInstanceId = store.getMeta('db_instance_id', null);
        if (!dbInstanceId) {
          dbInstanceId = randomUUID();
          store.setMeta('db_instance_id', dbInstanceId);
        }
        lifecycleEpoch = Number(store.getMeta('lifecycle_epoch', '0')) || 0;
        identityEpoch = Number(store.getMeta('identity_epoch', '0')) || 0;
      }
      const retentionDays = Math.min(Math.max(Math.trunc(Number(existing.context?.originalRetentionDays) || 30), 1), 365);
      entry = await registry.beginDelete({
        colleagueId: existing.id,
        appId: existingCreds.appId,
        brand: existingCreds.brand,
        credentialRef: existingCreds.appSecretRef,
        identityEpoch,
        configFingerprintBefore: fingerprintBefore,
        dbInstanceId,
        deletingLifecycleEpoch: lifecycleEpoch + 1,
        retentionDays,
      });
      if (store?.db) {
        store.setMeta('lifecycle_state', 'deleting');
        store.setMeta('lifecycle_epoch', String(entry.deleting_lifecycle_epoch));
        store.setMeta('deleting_change_id', entry.changeId);
        store.setMeta('deleting_colleague_id', existing.id);
        store.setMeta('deleting_config_fingerprint_before', fingerprintBefore);
        store.setMeta('deleting_identity_epoch', String(identityEpoch));
      }
    } catch (error) {
      throw new ApiError(500, `登记删除意图失败：${safeLogMessage(error)}`);
    }
    let removed;
    try {
      removed = await this.configStore.removeColleague(existing.id);
    } catch (error) {
      try {
        await this.#rollbackDeletePreparation(entry, existing.id);
      } catch (rollbackError) {
        this.logger.warn?.(`[colleague-agent] 回滚删除登记失败（${existing.id}）：${safeLogMessage(rollbackError)}`);
      }
      if (error instanceof ConfigStoreError) throw new ApiError(500, error.message);
      throw error;
    }
    if (!removed) {
      try {
        await this.#rollbackDeletePreparation(entry, existing.id);
      } catch (rollbackError) {
        this.logger.warn?.(`[colleague-agent] 回滚删除登记失败（${existing.id}）：${safeLogMessage(rollbackError)}`);
      }
      throw new ApiError(404, `找不到同事：${existing.id}`);
    }
    try {
      await registry.writeCommitMarker({
        changeId: entry.changeId,
        colleagueId: existing.id,
        dbInstanceId: entry.db_instance_id,
        configFingerprintBefore: fingerprintBefore,
        configFingerprintAfter: 'absent',
        deletedAt: this.now(),
      });
      await registry.markCommitted(entry.changeId, { configFingerprintAfter: 'absent' });
      await registry.markCleaning(entry.changeId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 写入删除提交标记失败（${existing.id}）：${safeLogMessage(error)}`);
      throw new ApiError(500, `配置已移除，但删除提交标记写入失败，等待启动恢复：${safeLogMessage(error)}`);
    }
    await this.#finishCleanupEntry(entry, registry);
    this.logger.info?.(`[colleague-agent] 已移除同事配置：${existing.id}（本地数据库和工作区保留）`);
    return this.getState();
  }

  async testColleague(input) {
    if (!isRecord(input)) throw new ConfigValidationError('test', '应为对象');
    const existing = this.#requireColleague(input.id);
    const creds = channelCredentials(existing);
    let secret;
    try {
      secret = await this.credentials.resolve(creds.appSecretRef);
    } catch (error) {
      throw new ApiError(500, `读取 App Secret 失败：${safeLogMessage(error)}`);
    }
    if (!secret) throw new ApiError(400, '尚未保存这个应用的 App Secret');
    try {
      if (!existing.enabled) {
        const adapter = this.gateway.adapterFor(existing.id);
        await adapter.verifyCredentials({
          appId: creds.appId,
          appSecret: secret,
          brand: creds.brand,
        });
      } else {
        await this.gateway.connect(existing, secret);
      }
    } catch (error) {
      if (error instanceof ChannelError) {
        throw new ApiError(502, `连接测试失败：${safeLogMessage(error)}`);
      }
      throw error;
    }
    return this.getState();
  }

  async sendAsColleague(input) {
    if (!isRecord(input)) throw new ConfigValidationError('agentSend', '应为对象');
    const reference = typeof input.colleague === 'string' ? input.colleague.trim() : '';
    if (reference === '') throw new ConfigValidationError('colleague', '需要提供同事 id 或显示名');
    const config = this.configStore.snapshot();
    const byId = config.colleagues.find((entry) => entry.id === reference);
    const matches = byId ? [byId] : config.colleagues.filter((entry) => entry.label === reference);
    if (matches.length === 0) throw new ConfigValidationError('colleague', `找不到同事：${reference}`);
    if (matches.length > 1) throw new ConfigValidationError('colleague', `显示名「${reference}」对应多位同事，请改用 id`);
    const colleague = matches[0];
    if (!colleague.enabled) throw new ConfigValidationError('colleague', `同事「${colleague.label}」已暂停`);
    if (colleague.allowAgentSend !== true) {
      throw new ConfigValidationError('colleague', `同事「${colleague.label}」未开启 Agent 代发（allowAgentSend）`);
    }
    const channel = colleague.channel ?? 'feishu';
    const chatId = canonicalChatId(typeof input.chatId === 'string' ? input.chatId.trim() : '', channel);
    if (!groupIdPatternFor(channel).test(chatId)) throw new ConfigValidationError('chatId', '格式不正确');
    if (!colleague.groups.allow.includes(chatId)) {
      throw new ConfigValidationError('chatId', `群 ${chatId} 不在同事「${colleague.label}」的允许列表中`);
    }
    const kind = input.kind === 'card' ? 'card' : input.kind === 'text' ? 'text' : '';
    if (kind === '') throw new ConfigValidationError('kind', '只能是 text 或 card');
    const attribution = typeof input.attribution === 'string' ? input.attribution.trim() : '';
    if (attribution.length > AGENT_SEND_MAX_ATTRIBUTION_LENGTH) {
      throw new ConfigValidationError('attribution', `长度不能超过 ${AGENT_SEND_MAX_ATTRIBUTION_LENGTH}`);
    }

    const knownSecrets = loadKnownSecretValues();
    let text = '';
    let card = null;
    if (kind === 'text') {
      if (typeof input.text !== 'string' || input.text.trim() === '') {
        throw new ConfigValidationError('text', 'kind=text 时需要提供非空 text');
      }
      text = attribution === '' ? input.text : `${input.text}\n\n—— ${attribution}`;
      if (text.length > AGENT_SEND_MAX_TEXT_LENGTH) {
        throw new ConfigValidationError('text', `长度不能超过 ${AGENT_SEND_MAX_TEXT_LENGTH}（含来源标注）`);
      }
      text = redactSensitiveText(text, knownSecrets).text;
    } else {
      let parsedCard;
      try {
        parsedCard = JSON.parse(JSON.stringify(input.card));
      } catch {
        throw new ConfigValidationError('card', '应为可序列化的对象');
      }
      if (!isRecord(parsedCard)) throw new ConfigValidationError('card', '应为对象');
      if (attribution !== '') {
        const elements = parsedCard.body?.elements;
        if (parsedCard.schema !== '2.0' || !Array.isArray(elements)) {
          throw new ConfigValidationError('card', '附加 attribution 需要 Card 2.0 且含 body.elements；请自行在卡片中标注来源，或省略 attribution');
        }
        elements.push({
          tag: 'markdown',
          text_size: 'notation',
          content: `<font color='grey'>—— ${escapeAttributionText(attribution)}</font>`,
        });
      }
      card = redactCardStrings(parsedCard, knownSecrets);
    }

    const dedupeKeyInput = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (dedupeKeyInput.length > 100) throw new ConfigValidationError('idempotencyKey', '长度不能超过 100');
    const dedupeKey = dedupeKeyInput === '' ? randomUUID() : dedupeKeyInput;
    const origin = typeof input.origin === 'string' ? input.origin.trim().slice(0, 160) : '';
    const store = this.getColleagueStore(colleague.id);

    const existing = store.getAgentOutboxByDedupeKey(dedupeKey);
    if (existing) {
      if (existing.status === 'sent' && existing.providerMessageId) {
        return {
          ok: true,
          messageId: existing.providerMessageId,
          colleagueId: colleague.id,
          chatId,
          duplicate: true,
          message: `相同的 idempotencyKey 已发送过（message_id=${existing.providerMessageId}），未重复发送。`,
        };
      }
      throw new Error(`相同 idempotencyKey 已有记录（状态：${existing.status}），不会自动重试；请换新的 idempotencyKey 或先人工确认`);
    }

    const rateKey = `${colleague.id}:${chatId}`;
    const now = this.now();
    const last = this.agentSendLastAt.get(rateKey);
    if (last !== undefined && now - last < AGENT_SEND_MIN_INTERVAL_MS) {
      throw new ApiError(429, `代发过于频繁：同一同事在同一群至少间隔 ${AGENT_SEND_MIN_INTERVAL_MS} 毫秒`);
    }
    this.agentSendLastAt.set(rateKey, now);

    const intent = store.createAgentOutboxIntent({
      dedupeKey,
      chatId,
      msgType: kind,
      content: kind === 'text' ? text : JSON.stringify(card),
      attribution: attribution === '' ? null : attribution,
      origin: origin === '' ? null : origin,
    });
    if (!intent.created) {
      if (intent.entry.status === 'sent' && intent.entry.providerMessageId) {
        return {
          ok: true,
          messageId: intent.entry.providerMessageId,
          colleagueId: colleague.id,
          chatId,
          duplicate: true,
          message: `相同的 idempotencyKey 已发送过（message_id=${intent.entry.providerMessageId}），未重复发送。`,
        };
      }
      throw new Error(`相同 idempotencyKey 已有记录（状态：${intent.entry.status}），不会自动重试；请换新的 idempotencyKey 或先人工确认`);
    }

    store.updateAgentOutboxStatus(intent.entry.id, 'sending');
    try {
      const sent = kind === 'text'
        ? await this.gateway.sendText(colleague.id, chatId, text)
        : await this.gateway.sendCard(colleague.id, chatId, card);
      store.updateAgentOutboxStatus(intent.entry.id, 'sent', { providerMessageId: sent.providerMessageId });
      this.logger.info?.(`[colleague-agent] Agent 代发成功：${colleague.id} chat=${chatId} type=${kind} message=${sent.providerMessageId}`);
      return {
        ok: true,
        messageId: sent.providerMessageId,
        colleagueId: colleague.id,
        chatId,
        duplicate: false,
        message: `已以同事「${colleague.label}」向群 ${chatId} 代发${kind === 'text' ? '文本' : '互动卡片'}（message_id=${sent.providerMessageId}）。`,
      };
    } catch (error) {
      const outcome = error instanceof ChannelError ? error.outcome : 'unknown';
      store.updateAgentOutboxStatus(intent.entry.id, outcome === 'unknown' ? 'unknown' : 'failed', {
        error: safeLogMessage(error),
      });
      this.logger.warn?.(`[colleague-agent] Agent 代发失败：${colleague.id} chat=${chatId} type=${kind} outcome=${outcome}：${safeLogMessage(error)}`);
      throw error;
    }
  }

  async setGroupAllowed(input) {
    if (!isRecord(input)) throw new ConfigValidationError('group', '应为对象');
    const existing = this.#requireColleague(input.id);
    const channel = existing.channel ?? 'feishu';
    const chatId = canonicalChatId(typeof input.chatId === 'string' ? input.chatId.trim() : '', channel);
    if (!groupIdPatternFor(channel).test(chatId)) throw new ConfigValidationError('chatId', '格式不正确');
    const allowed = input.allowed === undefined ? true : input.allowed;
    if (typeof allowed !== 'boolean') throw new ConfigValidationError('allowed', '应为布尔值');
    const allow = new Set(existing.groups.allow);
    if (allowed) allow.add(chatId);
    else allow.delete(chatId);
    const normalized = normalizeColleague({
      ...existing,
      groups: { ...(existing.groups ?? {}), allow: [...allow] },
    }, {
      defaultWorkspace: this.defaultWorkspace,
    });
    const store = this.#tryStore(existing.id);
    const ledger = store?.db
      ? new ConfigChangeLedger({ db: store.db, colleagueId: existing.id, now: this.now })
      : null;
    if (ledger?.getPending()) {
      throw new ApiError(409, `该同事存在未解析的配置变更，暂时冻结：${existing.id}`);
    }
    const chatAuth = this.#chatAuth(existing.id);
    const oldFingerprint = configFingerprint(existing);
    const newFingerprint = configFingerprint(normalized);
    const previousAllowed = existing.groups.allow.includes(chatId);
    let pendingChange = null;
    if (ledger) {
      try {
        pendingChange = ledger.begin({
          scope: 'group',
          chatId,
          oldFingerprint,
          newFingerprint,
          operation: { type: 'group_allowed', chatId, oldAllowed: previousAllowed, newAllowed: allowed },
          targetAuthEpoch: chatAuth?.getChat(chatId)?.authEpoch ?? null,
          eligibleFrom: this.now(),
        });
      } catch (error) {
        throw new ApiError(409, `登记配置变更失败：${safeLogMessage(error)}`);
      }
    }
    if (chatAuth) {
      try {
        chatAuth.setAllowedConfig({ chatId, allowed, chatType: 'group', now: this.now() });
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 更新聊天授权状态失败（${existing.id} / ${chatId}）：${safeLogMessage(error)}`);
      }
    }
    let written;
    try {
      written = await this.configStore.compareAndWriteColleague(existing.id, oldFingerprint, () => normalized);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 保存群配置失败，保留待恢复记录（${existing.id} / ${chatId}）：${safeLogMessage(error)}`);
      if (error instanceof ConfigStoreError) throw new ApiError(500, error.message);
      throw error;
    }
    if (!written.applied) {
      if (chatAuth) {
        try {
          chatAuth.setAllowedConfig({ chatId, allowed: previousAllowed, chatType: 'group', now: this.now() });
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 回滚聊天授权状态失败（${existing.id} / ${chatId}）：${safeLogMessage(error)}`);
        }
      }
      if (ledger && pendingChange) {
        try {
          ledger.cancel(pendingChange.changeId);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 取消配置变更记录失败（${existing.id} / ${chatId}）：${safeLogMessage(error)}`);
        }
      }
      throw new ApiError(409, '配置已被其他变更修改，请重试');
    }
    if (ledger && pendingChange) {
      try {
        ledger.confirm(pendingChange.changeId);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 确认配置变更记录失败（${existing.id} / ${chatId}）：${safeLogMessage(error)}`);
      }
    }
    if (store) {
      store.deletePendingGroup(chatId);
      if (!allowed) {
        store.deleteChatWorkspace?.(`${existing.id}:${chatId}`);
        store.deleteChatModelStatesForChat?.(existing.id, chatId);
      }
    }
    if (allowed) {
      this.#track(this.#backfillGroupHistory(existing.id, chatId), `backfill:${existing.id}:${chatId}`);
    }
    this.logger.info?.(`[colleague-agent] 群${allowed ? '启用' : '停用'}：${existing.id} / ${chatId}`);
    return this.getState();
  }

  startRegistration(input = {}) {
    if (!isRecord(input)) throw new ConfigValidationError('registration', '应为对象');
    this.qqRegistrationManager.cancel();
    if (input.colleagueId !== undefined && input.colleagueId !== null) {
      if (typeof input.colleagueId !== 'string' || input.colleagueId.trim() === '') {
        throw new ConfigValidationError('colleagueId', '格式不正确');
      }
      const colleagueId = input.colleagueId.trim();
      const colleague = this.configStore.findColleague(colleagueId);
      if (!colleague) throw new ApiError(404, `找不到同事：${colleagueId}`);
      if ((colleague.channel ?? 'feishu') !== 'feishu') {
        throw new ApiError(400, 'QQ 同事不支持飞书扫码注册，请在同事表单中填写 QQ AppID 与 AppSecret');
      }
      return this.registrationManager.start({
        brand: colleague.feishu.brand,
        target: {
          colleagueId: colleague.id,
          appId: colleague.feishu.appId,
          label: colleague.label,
        },
      });
    }
    const brand = input.brand === undefined ? 'feishu' : input.brand;
    return this.registrationManager.start({ brand });
  }

  getRegistration() {
    return this.registrationManager.status();
  }

  async getRegistrationQrPng(attemptId) {
    return this.registrationManager.qrPng(attemptId);
  }

  cancelRegistration() {
    return this.registrationManager.cancel();
  }

  startQqRegistration(input = {}) {
    if (!isRecord(input)) throw new ConfigValidationError('registration', '应为对象');
    this.registrationManager.cancel();
    let target = null;
    if (input.colleagueId !== undefined && input.colleagueId !== null) {
      if (typeof input.colleagueId !== 'string' || input.colleagueId.trim() === '') {
        throw new ConfigValidationError('colleagueId', '格式不正确');
      }
      const colleagueId = input.colleagueId.trim();
      const colleague = this.configStore.findColleague(colleagueId);
      if (!colleague) throw new ApiError(404, `找不到同事：${colleagueId}`);
      if ((colleague.channel ?? 'feishu') !== 'qq') {
        throw new ApiError(400, '只有 QQ 同事支持 QQ 扫码绑定；添加 QQ 机器人请从“添加同事”选择 QQ 渠道');
      }
      target = {
        colleagueId: colleague.id,
        appId: colleague.qq?.appId ?? '',
        label: colleague.label,
      };
    }
    return this.qqRegistrationManager.start({ target });
  }

  getQqRegistration() {
    return this.qqRegistrationManager.status();
  }

  cancelQqRegistration() {
    return this.qqRegistrationManager.cancel();
  }

  async #handleQqRegistrationCompleted({ mode = 'create', colleagueId: targetColleagueId = null, appId, appSecret }) {
    const normalizedAppId = typeof appId === 'string' ? appId.trim() : '';
    const normalizedSecret = typeof appSecret === 'string' ? appSecret.trim() : '';
    if (normalizedAppId === '' || normalizedSecret === '') throw new Error('QQ 扫码返回的 AppID 或 AppSecret 为空');
    const colleagues = this.configStore.snapshot().colleagues ?? [];
    if (mode === 'update') {
      const colleague = this.configStore.findColleague(targetColleagueId);
      if (!colleague) throw new Error('目标同事不存在或已被移除');
      if ((colleague.channel ?? 'feishu') !== 'qq') throw new Error('目标同事不是 QQ 渠道');
      const duplicate = colleagues.find((entry) => entry.id !== colleague.id
        && (entry.channel ?? 'feishu') === 'qq'
        && entry.qq?.appId === normalizedAppId);
      if (duplicate) {
        throw Object.assign(new Error(`QQ 机器人 ${normalizedAppId} 已绑定到同事（${duplicate.label}）`), { code: 'app_exists' });
      }
      const ref = colleague.qq.appSecretRef;
      let currentSecret = null;
      try {
        currentSecret = await this.credentials.resolve(ref);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 读取 QQ 当前凭据失败（${colleague.id}）：${safeLogMessage(error)}`);
      }
      let updatedColleague = colleague;
      let secretUpdated = false;
      if (currentSecret !== normalizedSecret || colleague.qq.appId !== normalizedAppId) {
        const nextRef = nextQqAppSecretRef(colleague.id, ref);
        try {
          await this.credentials.save(nextRef, normalizedSecret);
        } catch (error) {
          throw new Error(`保存 QQ 机器人凭据失败：${safeLogMessage(error)}`);
        }
        const normalized = normalizeColleague({
          ...colleague,
          qq: { ...colleague.qq, appId: normalizedAppId, appSecretRef: nextRef },
        }, { defaultWorkspace: this.defaultWorkspace });
        try {
          await this.configStore.upsertColleague(normalized);
        } catch (error) {
          try {
            await this.credentials.remove(nextRef);
          } catch (removeError) {
            try {
              this.#credentialLedger(colleague.id)?.record({
                colleagueId: colleague.id, ref: nextRef, reason: 'unactivated_new',
                retireAfter: this.now() + CREDENTIAL_RETIRE_DELAY_MS, now: this.now(),
              });
            } catch { /* ignore */ }
            this.logger.warn?.(`[colleague-agent] 清理未激活的 QQ 新凭据失败（${colleague.id}）：${safeLogMessage(removeError)}`);
          }
          throw error;
        }
        try {
          this.#credentialLedger(colleague.id)?.record({
            colleagueId: colleague.id,
            ref,
            reason: 'old',
            retireAfter: this.now() + CREDENTIAL_RETIRE_DELAY_MS,
            now: this.now(),
          });
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 登记旧 QQ 凭据退役义务失败（${colleague.id}）：${safeLogMessage(error)}`);
        }
        updatedColleague = normalized;
        this.#bumpIdentityEpoch(colleague.id, { reason: 'credential' });
        secretUpdated = true;
      }
      if (updatedColleague.enabled) {
        await this.gateway.disconnect(colleague.id).catch((error) => {
          this.logger.warn?.(`[colleague-agent] QQ 重新绑定后断开旧连接失败（${colleague.id}）：${safeLogMessage(error)}`);
        });
        this.#scheduleConnection(updatedColleague);
      }
      this.logger.info?.(`[colleague-agent] QQ 扫码重新绑定完成：${colleague.id} / ${normalizedAppId}${secretUpdated ? '（凭据已更新）' : ''}`);
      return {
        colleagueId: colleague.id,
        label: colleague.label,
        appId: normalizedAppId,
        channel: 'qq',
        mode: 'update',
        updated: true,
        secretUpdated,
      };
    }
    const existingColleague = colleagues.find((entry) => (entry.channel ?? 'feishu') === 'qq'
      && entry.qq?.appId === normalizedAppId);
    if (existingColleague) {
      this.logger.info?.(`[colleague-agent] 拒绝重复扫码绑定 QQ 机器人：${normalizedAppId} 已是同事 ${existingColleague.id} / ${existingColleague.label}`);
      throw Object.assign(new Error(`QQ 机器人 ${normalizedAppId} 已在同事列表中（${existingColleague.label}）`), { code: 'app_exists' });
    }
    const state = await this.saveColleague({
      label: 'QQ 机器人',
      channel: 'qq',
      qq: { appId: normalizedAppId },
      appSecret: normalizedSecret,
      enabled: true,
      persona: '',
    });
    const created = state.colleagues.find((entry) => (entry.channel ?? 'feishu') === 'qq'
      && entry.qq?.appId === normalizedAppId);
    if (!created) throw new Error('保存后未找到新建的 QQ 同事');
    this.logger.info?.(`[colleague-agent] QQ 扫码创建机器人完成：${created.id} / ${normalizedAppId}`);
    return {
      colleagueId: created.id,
      label: created.label,
      appId: normalizedAppId,
      channel: 'qq',
      mode: 'create',
    };
  }

  async #handleRegistrationCompleted({ mode = 'create', colleagueId: targetColleagueId = null, appId, appSecret, brand }) {
    if (mode === 'update') {
      return this.#completePermissionUpdate({ colleagueId: targetColleagueId, appId, appSecret });
    }
    const existingColleague = this.configStore.snapshot().colleagues
      .find((entry) => entry.feishu.appId === appId);
    if (existingColleague) {
      this.logger.info?.(`[colleague-agent] 拒绝重复扫码添加：${appId} 已是同事 ${existingColleague.id} / ${existingColleague.label}`);
      throw Object.assign(new Error(`应用 ${appId} 已在同事列表中（${existingColleague.label}）`), { code: 'app_exists' });
    }
    let label = 'AI 同事';
    try {
      const verified = await this.gateway.verifyCredentials({ appId, appSecret, brand });
      const name = typeof verified?.name === 'string' ? verified.name.trim() : '';
      if (name) label = name.slice(0, 40);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 扫码创建后验证应用失败，继续保存配置（${appId}）：${safeLogMessage(error)}`);
    }
    const state = await this.saveColleague({
      label,
      feishu: { brand, appId },
      appSecret,
      enabled: true,
      persona: '',
    });
    const created = state.colleagues.find((entry) => entry.feishu.appId === appId);
    if (!created) throw new Error('保存后未找到新建同事');
    this.#rememberScopeBaseline(created.id);
    this.logger.info?.(`[colleague-agent] 扫码创建机器人完成：${created.id} / ${appId} / ${created.label}`);
    return { colleagueId: created.id, label: created.label, brand: created.feishu.brand };
  }

  async #completePermissionUpdate({ colleagueId, appId, appSecret }) {
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague) throw new Error('目标同事不存在或已被移除');
    if (colleague.feishu.appId !== appId) throw new Error('扫码返回的 App ID 与目标同事不一致');
    const ref = colleague.feishu.appSecretRef;
    let secretUpdated = false;
    let updatedColleague = colleague;
    try {
      const current = await this.credentials.resolve(ref);
      if (current !== appSecret) {
        const nextRef = nextAppSecretRef(colleague.id, ref);
        await this.credentials.save(nextRef, appSecret);
        updatedColleague = { ...colleague, feishu: { ...colleague.feishu, appSecretRef: nextRef } };
        try {
          await this.configStore.upsertColleague(updatedColleague);
        } catch (error) {
          try {
            await this.credentials.remove(nextRef);
          } catch (removeError) {
            try {
              this.#credentialLedger(colleague.id)?.record({
                colleagueId: colleague.id, ref: nextRef, reason: 'unactivated_new',
                retireAfter: this.now() + CREDENTIAL_RETIRE_DELAY_MS, now: this.now(),
              });
            } catch { /* ignore */ }
            this.logger.warn?.(`[colleague-agent] 清理未激活的新凭据引用失败（${colleague.id}）：${safeLogMessage(removeError)}`);
          }
          throw error;
        }
        try {
          this.#credentialLedger(colleague.id)?.record({
            colleagueId: colleague.id, ref, reason: 'old',
            retireAfter: this.now() + CREDENTIAL_RETIRE_DELAY_MS, now: this.now(),
          });
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 登记旧凭据退役义务失败（${colleague.id}）：${safeLogMessage(error)}`);
        }
        this.#bumpIdentityEpoch(colleague.id, { reason: 'credential' });
        secretUpdated = true;
      }
    } catch (error) {
      throw new Error(`保存补齐权限后的凭据失败：${safeLogMessage(error)}`);
    }
    if (updatedColleague.enabled) {
      // 新增事件订阅/权限后重建长连接，确保后续事件使用新配置；未启用时只保存凭据。
      await this.gateway.disconnect(colleague.id).catch((error) => {
        this.logger.warn?.(`[colleague-agent] 补齐权限后断开旧连接失败（${colleague.id}）：${safeLogMessage(error)}`);
      });
      this.#scheduleConnection(updatedColleague);
    }
    this.#rememberScopeBaseline(colleague.id);
    this.logger.info?.(`[colleague-agent] 扫码补齐权限完成：${colleague.id} / ${appId}${secretUpdated ? '（凭据已更新）' : ''}`);
    return {
      colleagueId: colleague.id,
      label: colleague.label,
      brand: colleague.feishu.brand,
      updated: true,
      secretUpdated,
    };
  }

  async handleMessageEvent(colleagueId, payload) {
    if (this.disposed) return;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.enabled) return;
    const status = this.gateway.getStatus(colleagueId);
    const botOpenId = status.botOpenId;
    let message;
    try {
      message = normalizeMessageEvent(payload, { botOpenId });
    } catch (error) {
      if (error instanceof EventNormalizationError) {
        this.logger.warn?.(`[colleague-agent] 忽略无法解析的消息事件（${colleagueId}）：${error.message}`);
        return;
      }
      throw error;
    }
    message = canonicalizeFeishuMessage(message, 'feishu');
    const isBot = isBotSenderType(message.senderType);
    if (!isBot && message.senderType !== 'user') return;
    const isDirect = message.chatType === 'p2p';
    if (!isDirect && message.chatType !== 'group') return;
    if (isBot) {
      if (isDirect) return;
      const ownIds = new Set([botOpenId, status.appId].filter((value) => typeof value === 'string' && value !== ''));
      if (ownIds.has(message.senderId)) return;
    }
    await this.#handleInboundMessage(colleagueId, colleague, message, { isDirect, isBot });
  }

  async handleQqMessageEvent(colleagueId, message) {
    if (this.disposed) return;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.enabled) return;
    if ((colleague.channel ?? 'feishu') !== 'qq') return;
    if (!message || typeof message !== 'object') return;
    const isBot = isBotSenderType(message.senderType);
    if (!isBot && message.senderType !== 'user') return;
    const isDirect = message.chatType === 'p2p';
    if (!isDirect && message.chatType !== 'group') return;
    if (isBot) {
      if (isDirect) return;
      const status = this.gateway.getStatus(colleagueId);
      const ownIds = new Set([status.botOpenId, status.appId].filter((value) => typeof value === 'string' && value !== ''));
      if (ownIds.has(message.senderId)) return;
    }
    await this.#handleInboundMessage(colleagueId, colleague, message, { isDirect, isBot });
  }

  async #handleInboundMessage(colleagueId, initialColleague, message, { isDirect, isBot }) {
    let colleague = initialColleague;
    const creds = channelCredentials(colleague);
    const store = this.#tryStore(colleagueId);
    if (!store) return;
    if (!isDirect && !colleague.groups.allow.includes(message.chatId)) {
      if (isBot) return;
      const pending = store.getPendingGroup?.(message.chatId) ?? null;
      const requireAddedBy = colleague.groups?.requireAddedByToEnable !== false;
      // 消息驱动启用必须来自可信真人（非机器人/unknown/conflict）；受保护身份查询在副作用前完成。
      const recorded = store.getMessage?.(message.messageId) ?? null;
      const conflict = recorded?.senderType === 'conflict' || recorded?.identityConflict === true;
      const trustedHuman = isTrustedHumanSender(message) && !conflict;
      const command = (message.contentText ?? '').replace(/@_user_\d+/g, '').trim();
      const enableCommand = message.msgType === 'text' && /^(?:启用(本群)?|enable(\s+this\s+group)?)$/i.test(command);
      let addedBy = pending?.addedBy ?? null;
      if (creds.channel === 'qq' && addedBy === null && trustedHuman && enableCommand) {
        // QQ 没有机器人入群事件：首个可信真人发送启用指令者成为本群添加人，普通消息不会启用未允许的群。
        addedBy = message.senderId;
      }
      const canEnable = trustedHuman && (requireAddedBy ? Boolean(addedBy && message.senderId === addedBy) : true);
      const pendingMemberVersion = this.#chatAuth(colleagueId, store)?.getChat(message.chatId)?.memberVersion ?? null;
      if (canEnable) {
        const intents = this.#enableIntents(colleagueId, store);
        const begun = intents?.begin({
          chatId: message.chatId,
          policy: requireAddedBy ? 'self' : 'auto',
          addedBy,
          appId: creds.appId,
          triggerMessageId: message.messageId,
          verifyDeadline: this.now() + ENABLE_INTENT_TTL_MS,
        });
        if (begun && !begun.created) {
          this.logger.info?.(`[colleague-agent] 启用意图进行中，跳过重复自助启用：${colleagueId} / ${message.chatId} / ${begun.intent.intentId}`);
          return;
        }
        try {
          await this.setGroupAllowed({ id: colleagueId, chatId: message.chatId, allowed: true });
          if (begun?.created) {
            try {
              intents.complete({
                intentId: begun.intent.intentId,
                boundAuthEpoch: this.#chatAuth(colleagueId, store)?.getChat(message.chatId)?.authEpoch ?? null,
              });
            } catch (error) {
              this.logger.warn?.(`[colleague-agent] 记录启用意图完成失败（${colleagueId} / ${message.chatId}）：${safeLogMessage(error)}`);
            }
          }
          this.logger.info?.(`[colleague-agent] ${requireAddedBy ? '添加人在群内发消息，自动启用本群' : '新群启用限制已关闭，消息触发自动启用本群'}：${colleagueId} / ${message.chatId}`);
        } catch (error) {
          if (begun?.created) {
            try {
              const pendingChange = store.db.prepare('SELECT change_id FROM pending_config_change WHERE colleague_id = ? AND chat_id = ? LIMIT 1').get(colleagueId, message.chatId);
              if (pendingChange) intents.markCompensation({ intentId: begun.intent.intentId, reason: safeLogMessage(error) });
              else {
                intents.cancel({ intentId: begun.intent.intentId, reason: safeLogMessage(error) });
                if (!requireAddedBy) {
                  store.markPendingGroupConsumed?.(message.chatId, { memberVersion: pendingMemberVersion, intentId: begun.intent.intentId });
                }
              }
            } catch { /* 意图记录失败不阻塞原有失败处理 */ }
          }
          this.logger.warn?.(`[colleague-agent] 自动启用本群失败（${colleagueId} / ${message.chatId}）：${safeLogMessage(error)}`);
          store.recordPendingGroup(message.chatId, { addedBy, memberVersion: pendingMemberVersion });
          return;
        }
        if (enableCommand) {
          this.#enqueueEnableConfirm(colleague, message, store);
          return;
        }
        const refreshed = this.configStore.findColleague(colleagueId);
        if (refreshed) colleague = refreshed;
      } else {
        store.recordPendingGroup(message.chatId, { addedBy, memberVersion: pendingMemberVersion });
        this.logger.info?.(`[colleague-agent] 未允许的群消息，等待添加人启用：${colleagueId} / ${message.chatId}`);
        return;
      }
    }
    const cachedChatInfo = this.#chatInfoCache.get(`${colleagueId}:${message.chatId}`);
    const enrichedMessage = {
      ...message,
      ...(cachedChatInfo?.name ? { chatName: cachedChatInfo.name } : {}),
      ...(cachedChatInfo?.chatMode ? { chatMode: cachedChatInfo.chatMode } : {}),
      ...(cachedChatInfo?.groupMessageType ? { groupMessageType: cachedChatInfo.groupMessageType } : {}),
    };
    const result = store.recordInboundMessage({ ...enrichedMessage, source: 'event' });
    if (result.identityCompleted === true || result.identityConflict === true) {
      // 身份补全/冲突即使 inserted=false 也必须通知管线失效相关决策与运行态。
      this.pipeline?.notifyMessageChanged?.(colleagueId, message.messageId, {
        reason: result.identityConflict === true ? 'identity-conflict' : 'identity',
      });
    }
    if (result.identityConflict === true) {
      this.logger.warn?.(`[colleague-agent] 消息身份冲突，按不可信处理且不准入：${colleagueId} / ${message.chatId} / ${message.messageId}`);
      return;
    }
    if (!result.inserted && result.identityCompleted !== true) {
      this.logger.info?.(`[colleague-agent] 忽略重复消息：${colleagueId} / ${message.messageId}`);
      return;
    }
    this.logger.info?.(`[colleague-agent] 收到${isDirect ? '私聊' : (isBot ? '群机器人' : '群')}消息：${colleagueId} / ${message.chatId} / ${message.messageId}`);
    if (isBot) {
      // 机器人消息统一走公开准入（内部共用私有准入检查：可读/enabled/群允许/非私聊自身/diagnosticEcho/未撤回删除）。
      this.pipeline?.admitBotMessage(colleague, enrichedMessage, store);
      return;
    }
    const trustedHuman = isTrustedHumanSender(enrichedMessage);
    const locale = this.#localeFor(colleague, enrichedMessage);
    if (trustedHuman && this.approvalBroker && await withLocale(locale, () => this.approvalBroker.handleTextCommand(colleague, enrichedMessage))) {
      this.logger.info?.(`[colleague-agent] 已处理审批指令：${colleagueId} / ${message.messageId}`);
      return;
    }
    if (trustedHuman && this.questionBroker && await withLocale(locale, () => this.questionBroker.handleTextCommand(colleague, enrichedMessage))) {
      this.logger.info?.(`[colleague-agent] 已处理提问回答：${colleagueId} / ${message.messageId}`);
      return;
    }
    if (isDirect) {
      // 私聊直接发给这位同事，不走群白名单与诊断回声（回声只用于群聊链路测试）。
      this.pipeline?.accept(colleague, enrichedMessage, store);
    } else if (colleague.diagnosticEcho) {
      if (enrichedMessage.msgType === 'text' && enrichedMessage.contentText && enrichedMessage.mentionedAccount) {
        this.#enqueueDiagnosticEcho(colleague, enrichedMessage, store, locale);
      }
    } else if (this.pipeline) {
      this.pipeline.accept(colleague, enrichedMessage, store);
    }
  }

  #queueTextReply({ colleague, store, dedupeKey, chatId, replyToMessageId = null, text, replyInThread = false, logLabel }) {
    let intent;
    try {
      intent = store.createOutboxIntent({
        dedupeKey,
        chatId,
        replyToMessageId,
        text,
        purpose: 'notice',
        kind: 'text',
      });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 记录${logLabel}失败：${safeLogMessage(error)}`);
      return;
    }
    if (!intent.created) return;
    this.#track(
      this.#sendTextIntent({ colleagueId: colleague.id, entry: intent.entry, replyInThread, logLabel }),
      `${logLabel}:${replyToMessageId ?? chatId}`,
    );
  }

  #enqueueDiagnosticEcho(colleague, message, store, locale = this.#localeFor(colleague, message)) {
    this.#queueTextReply({
      colleague,
      store,
      dedupeKey: `diagnostic-echo:${message.messageId}`,
      chatId: message.chatId,
      replyToMessageId: message.messageId,
      text: ts('echo', { label: colleague.label }, locale),
      replyInThread: messageThreadKey(message) !== '',
      logLabel: '诊断回声',
    });
  }

  #enqueueEnableConfirm(colleague, message, store) {
    this.#queueTextReply({
      colleague,
      store,
      dedupeKey: `enable-confirm:${message.messageId}`,
      chatId: message.chatId,
      replyToMessageId: message.messageId,
      text: ts('enabled', {}, this.#localeFor(colleague, message)),
      replyInThread: messageThreadKey(message) !== '',
      logLabel: '启用确认',
    });
  }

  #enqueueOnboarding(colleague, chatId, operatorId, eventId, store) {
    const locale = this.#localeFor(colleague);
    const hint = operatorId
      ? ts('onboarding.operator', {}, locale)
      : ts('onboarding.admin', {}, locale);
    this.#queueTextReply({
      colleague,
      store,
      dedupeKey: `onboarding:${eventId}`,
      chatId,
      text: ts('onboarding.text', { label: colleague.label, hint }, locale),
      logLabel: '入群指引',
    });
  }

  #enqueueAutoEnabledWelcome(colleague, chatId, eventId, store) {
    this.#queueTextReply({
      colleague,
      store,
      dedupeKey: `onboarding-auto:${eventId}`,
      chatId,
      text: ts('autoEnabled', { label: colleague.label }, this.#localeFor(colleague)),
      logLabel: '自动启用欢迎',
    });
  }

  async #sendTextIntent({ colleagueId, entry, replyInThread = false, logLabel }) {
    const store = this.#tryStore(colleagueId);
    if (!store) return;
    try {
      store.updateOutboxStatus(entry.id, 'sending');
      const sent = entry.replyToMessageId
        ? await this.gateway.replyText(colleagueId, entry.replyToMessageId, entry.text, { replyInThread })
        : await this.gateway.sendText(colleagueId, entry.chatId, entry.text);
      store.updateOutboxStatus(entry.id, 'sent', { providerMessageId: sent.providerMessageId });
      this.logger.info?.(`[colleague-agent] ${logLabel}已发送：${colleagueId} / ${entry.replyToMessageId ?? entry.chatId}`);
    } catch (error) {
      const outcome = error instanceof ChannelError ? error.outcome : 'unknown';
      const status = outcome === 'failed' ? 'failed' : 'unknown';
      try {
        store.updateOutboxStatus(entry.id, status, { error: safeLogMessage(error) });
      } catch (statusError) {
        this.logger.warn?.(`[colleague-agent] 更新出站状态失败：${safeLogMessage(statusError)}`);
      }
      this.logger.warn?.(`[colleague-agent] ${logLabel}发送失败：${colleagueId} / ${safeLogMessage(error)}`);
    }
  }

  async handleRecallEvent(colleagueId, payload) {
    // draining 宽限期内仍需记录撤回并让既有 run 失效；仅 interrupted 后不再处理。
    if (this.disposed && this.#lifecycle !== 'draining') return;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague || !colleague.enabled) return;
    let recall;
    try {
      recall = normalizeRecallEvent(payload);
    } catch (error) {
      if (error instanceof EventNormalizationError) {
        this.logger.warn?.(`[colleague-agent] 忽略无法解析的撤回事件（${colleagueId}）：${error.message}`);
        return;
      }
      throw error;
    }
    recall = {
      ...recall,
      messageId: canonicalMessageId(recall.messageId, 'feishu'),
      chatId: recall.chatId ? canonicalChatId(recall.chatId, 'feishu') : recall.chatId,
      eventId: rewriteFeishuTokens(recall.eventId),
    };
    const store = this.#tryStore(colleagueId);
    if (!store) return;
    const existing = store.getMessage(recall.messageId);
    let recalled;
    try {
      // 单事务：普通撤回事件去重 + 幂等永久 tombstone + 已有行标记删除/清正文与 FTS/失效记忆与摘要。
      recalled = store.recordMessageRecall({ eventId: recall.eventId, messageId: recall.messageId, source: 'ws_recall' });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 记录撤回失败（${colleagueId} / ${recall.messageId}）：${safeLogMessage(error)}`);
      return;
    }
    try {
      // 重复通知幂等：管线按当前状态清理/中止/失效。
      await this.pipeline?.handleMessageRecalled?.(colleagueId, recall.messageId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 清理撤回消息的待处理批次失败（${colleagueId} / ${recall.messageId}）：${safeLogMessage(error)}`);
    }
    if (existing) {
      try {
        await this.resetConversation(colleagueId, existing.chatId, store);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 重置撤回消息对应会话失败（${colleagueId} / ${existing.chatId}）：${safeLogMessage(error)}`);
      }
    }
    const invalidatedMemories = Number(recalled?.memoriesInvalidated ?? 0);
    this.logger.info?.(`[colleague-agent] 处理撤回：${colleagueId} / ${recall.messageId} / 本地消息${recalled?.messageUpdated ? '已删除正文并标记撤回' : '不在缓存中或已清理'}${invalidatedMemories > 0 ? ` / 失效记忆 ${invalidatedMemories} 条` : ''}`);
  }

  async handleBotAddedEvent(colleagueId, payload) {
    if (this.disposed) return;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague) return;
    let membership;
    try {
      membership = normalizeBotMembershipEvent(payload, { kind: 'bot_added' });
    } catch (error) {
      if (error instanceof EventNormalizationError) {
        this.logger.warn?.(`[colleague-agent] 忽略无法解析的入群事件（${colleagueId}）：${error.message}`);
        return;
      }
      throw error;
    }
    membership = {
      ...membership,
      chatId: canonicalChatId(membership.chatId, 'feishu'),
      eventId: rewriteFeishuTokens(membership.eventId),
    };
    const store = this.#tryStore(colleagueId);
    if (!store) return;
    if (!store.recordSimpleEvent({ eventId: membership.eventId, kind: 'bot_added' })) return;
    const chatAuth = this.#chatAuth(colleagueId, store);
    if (chatAuth) {
      try {
        const outcome = chatAuth.applyMemberEvent({
          chatId: membership.chatId, kind: 'bot_added', eventTime: membership.eventTime ?? null, now: this.now(),
        });
        if (!outcome.applied && outcome.reason !== 'missing_time') {
          this.logger.warn?.(`[colleague-agent] 入群事件时间不可直接应用，已按待核验处理（${colleagueId} / ${membership.chatId}）：${outcome.reason}`);
        }
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 更新入群授权状态失败（${colleagueId} / ${membership.chatId}）：${safeLogMessage(error)}`);
      }
    }
    const memberVersion = chatAuth?.getChat(membership.chatId)?.memberVersion ?? null;
    if (!colleague.groups.allow.includes(membership.chatId)) {
      if (colleague.groups?.requireAddedByToEnable === false) {
        try {
          await this.setGroupAllowed({ id: colleagueId, chatId: membership.chatId, allowed: true });
          this.logger.info?.(`[colleague-agent] 新群自动启用：${colleagueId} / ${membership.chatId}`);
          this.#enqueueAutoEnabledWelcome(colleague, membership.chatId, membership.eventId, store);
        } catch (error) {
          this.logger.warn?.(`[colleague-agent] 新群自动启用失败（${colleagueId} / ${membership.chatId}）：${safeLogMessage(error)}`);
          store.recordPendingGroup(membership.chatId, { addedBy: membership.operatorId ?? null, memberVersion, eventId: membership.eventId });
          this.#enqueueOnboarding(colleague, membership.chatId, membership.operatorId ?? null, membership.eventId, store);
        }
      } else {
        const existing = store.getPendingGroup?.(membership.chatId) ?? null;
        store.recordPendingGroup(membership.chatId, { addedBy: membership.operatorId ?? null, memberVersion, eventId: membership.eventId });
        this.logger.info?.(`[colleague-agent] 机器人加入新群，等待启用：${colleagueId} / ${membership.chatId}`);
        if (!existing) {
          this.#enqueueOnboarding(colleague, membership.chatId, membership.operatorId ?? null, membership.eventId, store);
        }
      }
    } else {
      this.#track(this.#backfillGroupHistory(colleagueId, membership.chatId), `backfill:${colleagueId}:${membership.chatId}`);
    }
  }

  async handleBotRemovedEvent(colleagueId, payload) {
    if (this.disposed) return;
    const colleague = this.configStore.findColleague(colleagueId);
    if (!colleague) return;
    let membership;
    try {
      membership = normalizeBotMembershipEvent(payload, { kind: 'bot_removed' });
    } catch (error) {
      if (error instanceof EventNormalizationError) {
        this.logger.warn?.(`[colleague-agent] 忽略无法解析的离群事件（${colleagueId}）：${error.message}`);
        return;
      }
      throw error;
    }
    membership = {
      ...membership,
      chatId: canonicalChatId(membership.chatId, 'feishu'),
      eventId: rewriteFeishuTokens(membership.eventId),
    };
    const store = this.#tryStore(colleagueId);
    if (!store) return;
    if (!store.recordSimpleEvent({ eventId: membership.eventId, kind: 'bot_removed' })) return;
    const chatAuth = this.#chatAuth(colleagueId, store);
    if (chatAuth) {
      try {
        const outcome = chatAuth.applyMemberEvent({
          chatId: membership.chatId, kind: 'bot_removed', eventTime: membership.eventTime ?? null, now: this.now(),
        });
        if (!outcome.applied && outcome.reason !== 'missing_time') {
          this.logger.warn?.(`[colleague-agent] 离群事件时间不可直接应用，已按待核验处理（${colleagueId} / ${membership.chatId}）：${outcome.reason}`);
        }
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 更新离群授权状态失败（${colleagueId} / ${membership.chatId}）：${safeLogMessage(error)}`);
      }
    }
    if (!colleague.groups.allow.includes(membership.chatId)) store.deletePendingGroup(membership.chatId);
    this.logger.info?.(`[colleague-agent] 机器人离开群聊：${colleagueId} / ${membership.chatId}`);
  }

  async handleCardAction(colleagueId, payload) {
    const colleague = this.configStore.findColleague(colleagueId);
    const locale = this.#localeFor(colleague ?? {});
    return withLocale(locale, async () => {
      try {
        if (!colleague) return { toast: { type: 'error', content: ts('configMissing', {}, locale) } };
        payload = canonicalizeCardActionPayload(payload);
        const value = payload?.event?.action?.value ?? payload?.action?.value;
        // 纯展示的圆角胶囊和指标块用不带 value 的 callback，客户端不会把它当可点击目标；若仍回调则静默忽略。
        if (value === undefined || value === null) return undefined;
        const action = value !== null && typeof value === 'object' ? value.action : '';
        // 圆角胶囊与指标块是纯展示的交互容器，点击静默忽略。
        if (action === 'noop') return undefined;
        if (action === 'answer_question' || action === 'submit_question' || action === 'submit_question_form' || action === 'form_field') {
          if (!this.questionBroker) return { toast: { type: 'info', content: ts('questionsDisabled', {}, locale) } };
          const result = await this.questionBroker.decideFromCard(colleagueId, payload);
          return result ?? undefined;
        }
        if (!this.approvalBroker) return { toast: { type: 'info', content: ts('approvalDisabled', {}, locale) } };
        return this.approvalBroker.decideFromCard(colleagueId, payload);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 处理卡片回调失败（${colleagueId}）：${safeLogMessage(error)}`);
        return { toast: { type: 'error', content: ts('callbackFailed', {}, locale) } };
      }
    });
  }
}

export function apply(ctx) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('colleague-agent') : (ctx.logger ?? console);
  const workspaceResolver = new WorkspaceResolver({ registry: ctx.workspaceRegistry, logger });
  const modelCatalog = new ModelCatalog({ llm: ctx.llm, logger });
  let serviceRef = null;
  const resolveScopeModels = (scope) => {
    const service = serviceRef;
    if (!service) return { primary: null, auxiliary: null };
    const colleagueId = typeof scope?.colleagueId === 'string' && scope.colleagueId !== ''
      ? scope.colleagueId
      : (typeof scope?.colleague?.id === 'string' ? scope.colleague.id : '');
    let colleague = null;
    try {
      if (colleagueId !== '') colleague = service.configStore.findColleague(colleagueId);
    } catch (error) {
      logger.warn?.(`[colleague-agent] 读取同事模型配置失败（${colleagueId}）：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!colleague) colleague = scope?.colleague ?? null;
    if (!colleague) return { primary: null, auxiliary: null };
    const chatId = typeof scope?.chatId === 'string' ? scope.chatId : '';
    const threadKey = typeof scope?.threadKey === 'string' ? scope.threadKey : '';
    let store = null;
    if (chatId !== '') {
      try {
        store = service.getColleagueStore(colleague.id);
      } catch (error) {
        logger.warn?.(`[colleague-agent] 读取同事数据库失败，无法应用对话模型配置（${colleague.id}）：${error instanceof Error ? error.message : String(error)}`);
        store = null;
      }
    }
    let primaryState = null;
    let auxiliaryState = null;
    if (store && chatId !== '') {
      try {
    const chatKey = workspaceChatKey(colleague.id, chatId, threadKey, colleague.channel ?? 'feishu');
        primaryState = store.getChatModelState?.(chatKey, 'primary') ?? null;
        auxiliaryState = store.getChatModelState?.(chatKey, 'auxiliary') ?? null;
      } catch (error) {
        logger.warn?.(`[colleague-agent] 读取对话模型覆盖失败，按默认配置处理（${colleague.id} / ${chatId}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let globalDefault = null;
    try {
      const selection = ctx.agentDefaultModel?.currentSelection?.();
      if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
        globalDefault = {
          provider: selection.provider,
          model: selection.model,
          ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
            ? { reasoningEffort: selection.reasoningEffort }
            : {}),
        };
      }
    } catch (error) {
      logger.warn?.(`[colleague-agent] 读取 DSH 默认模型失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const primary = resolvePrimaryModelState({
      state: primaryState,
      colleagueDefault: colleague.models?.primary ?? null,
      globalDefault,
    });
    const auxiliary = resolveAuxiliaryModelState({
      state: auxiliaryState,
      colleagueDefault: colleague.models?.auxiliary ?? null,
    });
    const livePrimary = primary.selection ?? resolveLivePrimarySelection({
      agents: ctx.agents,
      store,
      colleagueId: colleague.id,
      chatId,
      threadKey,
      platform: colleague.channel ?? 'feishu',
    });
    return { primary: livePrimary, auxiliary: auxiliary.selection };
  };
  const llm = new DirectLlm({
    llm: ctx.llm,
    defaultModel: ctx.agentDefaultModel,
    logger,
    rootCtx: ctx,
    resolveAuxiliary: (scope) => resolveScopeModels(scope).auxiliary,
    resolvePrimary: (scope) => resolveScopeModels(scope).primary,
  });
  let sessionRevision = 0;
  const agentRuntime = new DshAgentRuntime({
    rootCtx: ctx,
    agents: ctx.agents,
    defaultModel: ctx.agentDefaultModel,
    approval: ctx.approval,
    agentPresets: ctx.agentPresets,
    workspaceResolver,
    workingDirectory: ctx.workingDirectory,
    sessionTitle: ctx.sessionTitle,
    getColleagues: () => service.configStore.snapshot().colleagues,
    getSharedKnowledge: () => service.configStore.snapshot().sharedKnowledge ?? [],
    getDefaults: () => service.configStore.snapshot().defaults ?? {},
    getActivity: () => service.getActivity(),
    getUnrestrictedAccess: () => service.configStore.snapshot().unrestrictedAccess === true,
    getCodingDelegationEnabled: () => service.configStore.snapshot().codingDelegation !== false,
    getCodingTimeoutMs: () => service.configStore.codingTimeoutMinutes() * 60 * 1000,
    llm,
    modelCatalog,
    onSessionChange: () => { sessionRevision += 1; },
    logger,
  });
  const dataDir = resolveDataDir();
  const service = new FeishuColleagueService({
    dataDir,
    credentials: ctx.credentials,
    logger,
    agentRuntime,
    workspaceResolver,
    llm,
    modelCatalog,
    resolveHostLocale: () => readDshLocalePreference(ctx)
      || Intl.DateTimeFormat().resolvedOptions().locale
      || 'zh-CN',
  });
  serviceRef = service;
  const approvalBroker = new ApprovalBroker({
    gateway: service.gateway,
    logger,
    storeFor: (colleagueId) => service.getColleagueStore(colleagueId),
  });
  service.setApprovalBroker(approvalBroker);
  const questionBroker = new QuestionBroker({
    gateway: service.gateway,
    logger,
    storeFor: (colleagueId) => service.getColleagueStore(colleagueId),
  });
  service.setQuestionBroker(questionBroker);
  agentRuntime.setQuestionBroker(questionBroker);
  const gate = new Gate({ llm, logger });
  const memory = new MemoryService({ llm, logger });
  memory.setGateway(service.gateway);
  memory.setConversationInvalidatedHandler(({ colleagueId, chatId, store }) => (
    service.resetConversation(colleagueId, chatId, store)
  ));
  agentRuntime.setMemory(memory);
  const pipeline = new ReplyPipeline({
    getColleague: (colleagueId) => service.configStore.findColleague(colleagueId),
    getColleagues: () => service.configStore.snapshot().colleagues,
    resolveChatInfo: (colleague, chatId, options) => service.resolveChatInfo(colleague.id, chatId, options),
    resolveWorkspace: (colleague, chatId, store, threadKey = '') => {
      let activeRecord = null;
      try {
        activeRecord = store.getChatWorkspace?.(workspaceChatKey(colleague.id, chatId, threadKey, colleague.channel ?? 'feishu')) ?? null;
      } catch {
        // 读取聊天工作区失败时按默认工作区解析，后续运行时仍会重新校验并记录日志。
      }
      return workspaceResolver.resolveChat(colleague, chatId, activeRecord, service.configStore.snapshot().colleagues);
    },
    gateway: service.gateway,
    storeFor: (colleagueId) => service.getColleagueStore(colleagueId),
    gate,
    llm,
    memory,
    actions: agentRuntime,
    approvalBroker,
    logger,
    spinnerCacheFile: path.join(dataDir, 'loading-spinners.json'),
    resolveHostLocale: () => readDshLocalePreference(ctx)
      || Intl.DateTimeFormat().resolvedOptions().locale
      || 'zh-CN',
  });
  const cardMappingObserver = installCardMappingObserver({
    pipeline,
    storeFor: (colleagueId) => service.getColleagueStore(colleagueId),
    getColleague: (colleagueId) => service.configStore.findColleague(colleagueId),
    getColleagues: () => service.configStore.snapshot().colleagues ?? [],
    subscribeSessionEvents: (handler) => ctx.on('session/event', handler, { global: true }),
    llm,
    logger,
    now: () => Date.now(),
  });
  service.setPipeline(pipeline);
  service.cardMappingObserver = cardMappingObserver;
  service.setMemory(memory);
  pipeline.setActivityListener(() => {
    void service.publishActivity();
  });
  installAdminApi(ctx, service, logger, { getSessionRevision: () => sessionRevision });
  installConfigTools(ctx, service, { logger, agentRuntime });
  ctx.effect(() => {
    void service.start().catch((error) => {
      logger.error?.(`[colleague-agent] 启动失败：${safeLogMessage(error)}`);
    });
    return () => {
      llm.dispose?.();
      return service.dispose();
    };
  }, 'colleague-agent: runtime');
}
