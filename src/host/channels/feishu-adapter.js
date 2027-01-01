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

export class FeishuChannelAdapter {
  constructor({ gateway, platform = 'feishu' } = {}) {
    if (!gateway || typeof gateway !== 'object') throw new TypeError('FeishuChannelAdapter 需要 gateway');
    this.gateway = gateway;
    this.platform = platform;
    this.capabilities = FEISHU_CAPABILITIES;
    const methodNames = [
      ...CHANNEL_METHOD_SPECS.colleagueId,
      ...CHANNEL_METHOD_SPECS.colleagueObject,
      ...CHANNEL_METHOD_SPECS.default,
      ...CHANNEL_METHOD_SPECS.all,
    ];
    for (const name of methodNames) {
      if (typeof gateway[name] === 'function') this[name] = (...args) => gateway[name](...args);
    }
    if (gateway.outbound && typeof gateway.outbound === 'object') {
      this.outbound = {};
      for (const name of CHANNEL_OUTBOUND_METHODS) {
        if (typeof gateway.outbound[name] === 'function') {
          this.outbound[name] = (...args) => gateway.outbound[name](...args);
        }
      }
    }
  }
}
