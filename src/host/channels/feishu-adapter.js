import {
  canonicalChatId,
  canonicalMessageId,
  toNativeChatId,
  toNativeMessageId,
} from './conversation.js';
import { FEISHU_PRESENTATION } from './presentation.js';

export const FEISHU_CAPABILITIES = Object.freeze({
  text: true,
  cards: true,
  cardKit: true,
  reactions: true,
  threads: true,
  attachments: true,
  mentions: true,
  userDirectory: true,
  cardActions: true,
  recall: true,
  history: true,
});

export const CHANNEL_METHOD_SPECS = Object.freeze({
  colleagueId: Object.freeze([
    'getStatus', 'clearPermissionIssue', 'disconnect', 'stopReceiving',
    'replyText', 'replyCard', 'updateCard', 'createCardEntity', 'replyCardEntity',
    'updateCardEntity', 'updateCardElementContent', 'updateCardSettings',
    'addReaction', 'removeReaction', 'downloadMessageResource', 'uploadImage',
    'uploadFile', 'replyMedia', 'sendText', 'sendCard', 'listChatMessages',
    'listChatMessagesWindow', 'getMessageSeq', 'applyMessageSeq',
    'releaseMessageState', 'getMessageStats', 'abortMessageFetch', 'getMessage',
    'isInChat', 'getChatInfo', 'getUserDisplayName',
  ]),
  colleagueObject: Object.freeze(['ensureConnected', 'connect', 'createCleanupClient']),
  default: Object.freeze(['verifyCredentials', 'getStatuses']),
  all: Object.freeze(['stopReceivingAll', 'stopAll']),
});

export const CHANNEL_OUTBOUND_METHODS = Object.freeze([
  'replyText', 'replyCard', 'updateCard', 'createCardEntity', 'replyCardEntity',
  'updateCardEntity', 'updateCardElementContent', 'updateCardSettings',
  'addReaction', 'removeReaction', 'replyMedia', 'sendText', 'sendCard',
]);

const MESSAGE_ARG1 = new Set([
  'replyText', 'replyCard', 'updateCard', 'replyCardEntity', 'addReaction',
  'removeReaction', 'downloadMessageResource', 'replyMedia', 'getMessage',
  'getMessageSeq', 'applyMessageSeq', 'releaseMessageState', 'abortMessageFetch',
]);
const CHAT_ARG1 = new Set(['sendText', 'sendCard', 'listChatMessages', 'listChatMessagesWindow', 'isInChat', 'getChatInfo']);
const SENT_RESULT_METHODS = new Set([
  'replyText', 'replyCard', 'replyCardEntity', 'replyMedia', 'sendText', 'sendCard',
]);
const SYNC_ID_METHODS = new Set(['getMessageSeq', 'applyMessageSeq', 'releaseMessageState', 'abortMessageFetch']);
const ASYNC_CONVERTED_METHODS = new Set([
  'replyText', 'replyCard', 'updateCard', 'replyCardEntity', 'addReaction', 'removeReaction',
  'downloadMessageResource', 'replyMedia', 'sendText', 'sendCard', 'listChatMessages',
  'listChatMessagesWindow', 'getMessage', 'isInChat', 'getChatInfo',
]);

function mapMaybePromise(value, transform) {
  return value && typeof value.then === 'function' ? value.then(transform) : transform(value);
}

export class FeishuChannelAdapter {
  constructor({ gateway, platform = 'feishu' } = {}) {
    if (!gateway || typeof gateway !== 'object') throw new TypeError('FeishuChannelAdapter 需要 gateway');
    this.gateway = gateway;
    this.platform = platform;
    this.capabilities = FEISHU_CAPABILITIES;
    this.presentation = FEISHU_PRESENTATION;
    this.#bindMethods();
    this.#bindOutbound();
  }

  #canonicalizeItem(item) {
    if (!item || typeof item !== 'object') return item;
    const next = { ...item };
    if (typeof next.message_id === 'string' && next.message_id !== '') {
      next.message_id = canonicalMessageId(next.message_id, this.platform);
    }
    if (typeof next.chat_id === 'string' && next.chat_id !== '') {
      next.chat_id = canonicalChatId(next.chat_id, this.platform);
    }
    for (const key of ['thread_id', 'root_id', 'parent_id']) {
      if (typeof next[key] === 'string' && next[key] !== '') {
        next[key] = canonicalMessageId(next[key], this.platform);
      }
    }
    return next;
  }

  #canonicalizeSentResult(result) {
    if (!result || typeof result !== 'object') return result;
    const providerMessageId = result.providerMessageId;
    if (typeof providerMessageId === 'string' && providerMessageId !== '') {
      return { ...result, providerMessageId: canonicalMessageId(providerMessageId, this.platform) };
    }
    const messageId = result.messageId;
    if (typeof messageId === 'string' && messageId !== '') {
      return { ...result, messageId: canonicalMessageId(messageId, this.platform) };
    }
    return result;
  }

  #canonicalizeStructuredResult(result) {
    if (!result || typeof result !== 'object') return result;
    if (result.value && typeof result.value === 'object') {
      return { ...result, value: this.#canonicalizeSentResult(result.value) };
    }
    return this.#canonicalizeSentResult(result);
  }

  #nativeMessageArgs(name, args) {
    if (MESSAGE_ARG1.has(name) && typeof args[1] === 'string') {
      return [args[0], toNativeMessageId(this.platform, args[1]), ...args.slice(2)];
    }
    if (CHAT_ARG1.has(name) && typeof args[1] === 'string') {
      return [args[0], toNativeChatId(this.platform, args[1]), ...args.slice(2)];
    }
    return args;
  }

  #invoke(name, args) {
    const result = this.gateway[name](...this.#nativeMessageArgs(name, args));
    return mapMaybePromise(result, (value) => {
      if (name === 'listChatMessages') {
        return Array.isArray(value) ? value.map((item) => this.#canonicalizeItem(item)) : value;
      }
      if (name === 'listChatMessagesWindow') {
        if (!value || typeof value !== 'object' || !Array.isArray(value.items)) return value;
        return { ...value, items: value.items.map((item) => this.#canonicalizeItem(item)) };
      }
      if (name === 'getMessage') {
        if (!value || typeof value !== 'object') return value;
        return {
          ...value,
          messageId: typeof value.messageId === 'string'
            ? canonicalMessageId(value.messageId, this.platform)
            : value.messageId,
          item: value.item ? this.#canonicalizeItem(value.item) : value.item,
        };
      }
      if (SENT_RESULT_METHODS.has(name)) return this.#canonicalizeSentResult(value);
      if (name === 'updateCard') return this.#canonicalizeSentResult(value);
      return value;
    });
  }

  #bindMethods() {
    const methodNames = [
      ...CHANNEL_METHOD_SPECS.colleagueId,
      ...CHANNEL_METHOD_SPECS.colleagueObject,
      ...CHANNEL_METHOD_SPECS.default,
      ...CHANNEL_METHOD_SPECS.all,
    ];
    for (const name of methodNames) {
      if (typeof this.gateway[name] !== 'function') continue;
      if (name === 'createCleanupClient') {
        this[name] = (...args) => mapMaybePromise(this.gateway.createCleanupClient(...args), (client) => {
          if (!client || typeof client !== 'object') return client;
          const wrapped = { ...client };
          if (typeof client.updateCard === 'function') {
            wrapped.updateCard = (messageId, card) => mapMaybePromise(
              client.updateCard(toNativeMessageId(this.platform, messageId), card),
              (value) => this.#canonicalizeSentResult(value),
            );
          }
          if (typeof client.removeReaction === 'function') {
            wrapped.removeReaction = (messageId, reactionId) => client.removeReaction(
              toNativeMessageId(this.platform, messageId),
              reactionId,
            );
          }
          return wrapped;
        });
        continue;
      }
      if (SYNC_ID_METHODS.has(name)) {
        this[name] = (...args) => this.gateway[name](...this.#nativeMessageArgs(name, args));
      } else if (ASYNC_CONVERTED_METHODS.has(name)) {
        this[name] = (...args) => this.#invoke(name, args);
      } else {
        this[name] = (...args) => this.gateway[name](...args);
      }
    }
  }

  #bindOutbound() {
    const raw = this.gateway.outbound;
    if (!raw || typeof raw !== 'object') return;
    this.outbound = {};
    for (const name of CHANNEL_OUTBOUND_METHODS) {
      if (typeof raw[name] !== 'function') continue;
      this.outbound[name] = (...args) => mapMaybePromise(
        raw[name](...this.#nativeMessageArgs(name, args)),
        (value) => this.#canonicalizeStructuredResult(value),
      );
    }
  }
}
