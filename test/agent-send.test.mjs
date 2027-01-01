import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FeishuColleagueService } from '../src/host/index.js';
import { FeishuGatewayError } from '../src/host/feishu-gateway.js';
import { canonicalChatId } from '../src/host/channels/conversation.js';

const silentLogger = { info() {}, warn() {}, error() {} };

class FakeGateway {
  constructor() {
    this.statuses = new Map();
    this.sendCalls = [];
    this.cardSends = [];
    this.sendError = null;
  }

  getStatus(id) {
    return this.statuses.get(id) ?? { state: 'stopped', error: null, botName: null, botOpenId: null, appId: null };
  }

  getStatuses() {
    return Object.fromEntries(this.statuses);
  }

  async stopAll() {}

  async disconnect(id) {
    this.statuses.set(id, { ...this.getStatus(id), state: 'stopped', error: null });
  }

  async connect(colleague) {
    this.statuses.set(colleague.id, {
      state: 'connected',
      error: null,
      botName: '小同',
      botOpenId: 'ou_bot',
      appId: colleague.feishu.appId,
    });
    return this.getStatus(colleague.id);
  }

  async ensureConnected(colleague) {
    return this.connect(colleague);
  }

  async verifyCredentials() {
    return { appId: 'cli_test123', name: '小同', openId: 'ou_bot', activated: 2 };
  }

  async sendText(colleagueId, chatId, text) {
    if (this.sendError) throw this.sendError;
    chatId = canonicalChatId(chatId);
    this.sendCalls.push({ colleagueId, chatId, text });
    return { providerMessageId: `feishu:om_sent_${this.sendCalls.length}` };
  }

  async sendCard(colleagueId, chatId, card) {
    if (this.sendError) throw this.sendError;
    chatId = canonicalChatId(chatId);
    this.cardSends.push({ colleagueId, chatId, card });
    return { providerMessageId: `feishu:om_card_${this.cardSends.length}` };
  }

  async replyText() {
    return { providerMessageId: 'feishu:om_reply_1' };
  }

  async replyCard() {
    return { providerMessageId: 'feishu:om_reply_card_1' };
  }

  async updateCard() {
    return {};
  }
}

function createCredentials() {
  const secrets = new Map();
  return {
    secrets,
    async resolve(ref) {
      return secrets.has(ref) ? { value: secrets.get(ref), source: 'stored' } : undefined;
    },
    async describe(ref) {
      return secrets.has(ref)
        ? { configured: true, source: 'stored', writable: true }
        : { configured: false, writable: true };
    },
    async set(ref, value) {
      secrets.set(ref, value);
    },
    async unset(ref) {
      secrets.delete(ref);
    },
  };
}

async function setup(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-agent-send-'));
  const credentials = createCredentials();
  const gateway = new FakeGateway();
  const clock = { value: 1_000 };
  const service = new FeishuColleagueService({
    dataDir,
    credentials,
    logger: silentLogger,
    defaultWorkspace: (id) => `C:/colleagues/${id}`,
    gateway,
    now: () => clock.value,
  });
  t.after(async () => {
    await service.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.start();
  const state = await service.saveColleague({
    label: '小同',
    feishu: { brand: 'feishu', appId: 'cli_test123' },
    appSecret: 'secret-value',
    groups: { allow: ['feishu:oc_group1'] },
    allowAgentSend: true,
  });
  return { service, gateway, colleague: state.colleagues[0], clock };
}

test('sendAsColleague sends caller-authored text and cards with attribution, redaction, idempotency and audit', async (t) => {
  const { service, gateway, colleague, clock } = await setup(t);

  const textResult = await service.sendAsColleague({
    colleague: '小同',
    chatId: 'feishu:oc_group1',
    kind: 'text',
    text: '部署完成，令牌 sk-abcdefghijklmnopqrstuvwx 不要外传',
    attribution: '由 Lead Agent 代发',
    idempotencyKey: 'lead-job-1',
    origin: 'agent:lead-1',
  });
  assert.equal(textResult.ok, true);
  assert.equal(textResult.messageId, 'feishu:om_sent_1');
  assert.equal(textResult.duplicate, false);
  assert.equal(gateway.sendCalls.length, 1);
  assert.equal(gateway.sendCalls[0].colleagueId, colleague.id);
  assert.equal(gateway.sendCalls[0].chatId, 'feishu:oc_group1');
  assert.equal(gateway.sendCalls[0].text.includes('sk-abcdefghijklmnopqrstuvwx'), false);
  assert.match(gateway.sendCalls[0].text, /—— 由 Lead Agent 代发/);

  clock.value += 500;
  const duplicate = await service.sendAsColleague({
    colleague: '小同',
    chatId: 'feishu:oc_group1',
    kind: 'text',
    text: '内容不同也不重复发送',
    idempotencyKey: 'lead-job-1',
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.messageId, 'feishu:om_sent_1');
  assert.equal(gateway.sendCalls.length, 1);

  clock.value += 500;
  await assert.rejects(
    () => service.sendAsColleague({
      colleague: '小同',
      chatId: 'feishu:oc_group1',
      kind: 'text',
      text: '短时间内的第二条',
      idempotencyKey: 'lead-job-2',
    }),
    /代发过于频繁/,
  );
  assert.equal(gateway.sendCalls.length, 1);

  clock.value = 6_000;
  const card = {
    schema: '2.0',
    body: { elements: [{ tag: 'markdown', content: '**结论**' }] },
  };
  const cardResult = await service.sendAsColleague({
    colleague: '小同',
    chatId: 'feishu:oc_group1',
    kind: 'card',
    card,
    attribution: '来源：Lead Agent',
    idempotencyKey: 'lead-job-3',
  });
  assert.equal(cardResult.messageId, 'feishu:om_card_1');
  assert.equal(gateway.cardSends.length, 1);
  assert.equal(gateway.cardSends[0].card.body.elements.length, 2);
  assert.match(gateway.cardSends[0].card.body.elements[1].content, /—— 来源：Lead Agent/);
  assert.equal(card.body.elements.length, 1);

  const store = service.getColleagueStore(colleague.id);
  const entries = store.listAgentOutbox();
  assert.equal(entries.length, 2);
  assert.equal(entries.every((entry) => entry.status === 'sent'), true);
  assert.equal(entries.some((entry) => entry.attribution === '由 Lead Agent 代发' && entry.origin === 'agent:lead-1'), true);
  assert.equal(entries.some((entry) => entry.msgType === 'card' && entry.providerMessageId === 'feishu:om_card_1'), true);
});

test('sendAsColleague enforces allowAgentSend, group allowlist, card attribution support and records failures', async (t) => {
  const { service, gateway, colleague, clock } = await setup(t);

  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group2', kind: 'text', text: '越界群' }),
    /不在同事.*允许列表中/,
  );
  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group1', kind: 'card', card: { schema: '2.0', body: { elements: [] } }, attribution: 'x'.repeat(121) }),
    /attribution/,
  );
  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group1', kind: 'card', card: { schema: '1.0', elements: [] }, attribution: 'Lead' }),
    /Card 2\.0/,
  );

  await service.saveColleague({ id: colleague.id, allowAgentSend: false });
  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group1', kind: 'text', text: '未开启' }),
    /未开启 Agent 代发/,
  );
  await service.saveColleague({ id: colleague.id, allowAgentSend: true });

  clock.value += 5_000;
  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group1', kind: 'card', card: null }),
    /card/,
  );

  gateway.sendError = new FeishuGatewayError('网络结果未知', { outcome: 'unknown' });
  clock.value += 5_000;
  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group1', kind: 'text', text: '未知结果', idempotencyKey: 'lead-job-unknown' }),
    /网络结果未知/,
  );
  const unknownEntry = service.getColleagueStore(colleague.id).listAgentOutbox().find((entry) => entry.dedupeKey === 'lead-job-unknown');
  assert.equal(unknownEntry.status, 'unknown');
  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group1', kind: 'text', text: '换内容也不重试', idempotencyKey: 'lead-job-unknown' }),
    /不会自动重试/,
  );

  gateway.sendError = new FeishuGatewayError('飞书明确拒绝', { outcome: 'failed' });
  clock.value += 5_000;
  await assert.rejects(
    () => service.sendAsColleague({ colleague: '小同', chatId: 'feishu:oc_group1', kind: 'text', text: '明确失败', idempotencyKey: 'lead-job-failed' }),
    /飞书明确拒绝/,
  );
  const failedEntry = service.getColleagueStore(colleague.id).listAgentOutbox().find((entry) => entry.dedupeKey === 'lead-job-failed');
  assert.equal(failedEntry.status, 'failed');
});
