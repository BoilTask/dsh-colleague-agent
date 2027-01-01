import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DshAgentRuntime } from '../src/host/agent-runtime.js';
import { ApprovalBroker } from '../src/host/approval-broker.js';

const quietLogger = { info() {}, warn() {}, error() {} };

function extractApprovalCode(card) {
  const text = card.body.elements.map((element) => element.content ?? '').join('\n');
  const match = /批准 ([0-9A-F]{6}) 或/.exec(text);
  return match?.[1] ?? null;
}

async function createFlow(t, approvalCommand) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-approval-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const colleague = {
    id: 'colleague-1',
    label: '小同',
    workspace: path.join(dir, 'workspace'),
    approvals: { whitelist: ['ou_approver'] },
  };
  const gateway = {
    cardReplies: [],
    cardUpdates: [],
    async replyCard(colleagueId, replyToMessageId, card, options) {
      const messageId = `feishu:om_card_${gateway.cardReplies.length + 1}`;
      gateway.cardReplies.push({ colleagueId, replyToMessageId, card, options, messageId });
      const code = extractApprovalCode(card);
      assert.ok(code, '审批卡片应包含审批码');
      setImmediate(() => {
        void broker.handleTextCommand(colleague, {
          contentText: `${approvalCommand} ${code}`,
          chatId: 'feishu:oc_g1',
          senderId: 'ou_approver',
        });
      });
      return { providerMessageId: messageId };
    },
    async updateCard(colleagueId, messageId, card) {
      gateway.cardUpdates.push({ colleagueId, messageId, card });
      return { messageId };
    },
  };
  let broker = null;
  broker = new ApprovalBroker({ gateway, logger: quietLogger });

  const records = { policy: null, approval: null, executed: false };
  const events = [];
  let seq = 0;
  const listeners = new Map();
  let followupTask = null;
  const agent = {
    id: 'session-1',
    session: {
      id: 'session-1',
      get seq() { return seq; },
      async readEvents(fromSeq = 0) { return events.filter((event) => event.seq >= fromSeq); },
    },
    ctx: {
      on(name, handler) {
        let set = listeners.get(name);
        if (!set) {
          set = new Set();
          listeners.set(name, set);
        }
        set.add(handler);
        return () => set.delete(handler);
      },
    },
    append(type, data) {
      const event = { seq: seq++, type, data };
      events.push(event);
      return event;
    },
    async invoke(name, ...args) {
      const set = listeners.get(name);
      assert.ok(set && set.size > 0, `缺少 ${name} 监听`);
      return await [...set][0](...args);
    },
    followup() {
      followupTask = (async () => {
        agent.append('turn/start', { turn: 1 });
        agent.append('tool/call', {
          turn: 1,
          step: 1,
          callId: 'c1',
          name: 'pwsh',
          arguments: JSON.stringify({ command: 'echo hi' }),
        });
        const decision = await agent.invoke(
          'tools/pre-execute',
          { name: 'pwsh', arguments: { command: 'echo hi' } },
          async () => ({ kind: 'allow' }),
        );
        records.policy = decision;
        let outcome = 'not-requested';
        if (decision.kind === 'ask') {
          outcome = await agent.invoke(
            'approval/request',
            { agent, toolName: 'pwsh', callId: 'c1', reason: decision.reason },
            async () => 'unavailable',
          );
        }
        records.approval = outcome;
        records.executed = outcome === 'allowed-once';
        agent.append('tool/result', {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            toolCallId: 'c1',
            content: [{ type: 'text', text: records.executed ? 'hi' : 'Error: rejected' }],
            isError: !records.executed,
          },
        });
        agent.append('assistant/message', {
          turn: 1,
          step: 2,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: records.executed ? '已运行 echo hi' : '操作未获批准，未执行。' }],
          },
        });
        agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      })();
      return followupTask;
    },
    async whenIdle() {
      if (followupTask) await followupTask;
    },
    cancel() {},
  };
  const handle = { agent, disposed: 0, async dispose() { handle.disposed += 1; } };
  const setupCtx = {
    systemPrompt: {
      getSectionOrder() { return 0; },
      section() { return () => {}; },
    },
    tools: { restrict() { return () => {}; } },
  };
  const runtime = new DshAgentRuntime({
    agents: {
      async create(request) {
        await request.setup(setupCtx);
        return handle;
      },
      async resume() { throw new Error('not used'); },
    },
    defaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    approval: { setPolicy() {} },
    agentPresets: { async mount() { return { id: 'standard' }; } },
    unrestrictedAccess: false,
    logger: quietLogger,
  });
  t.after(() => runtime.dispose());
  t.after(() => broker.dispose());
  const store = {
    getAgentSession() { return null; },
    setAgentSession() {},
    deleteAgentSession() {},
  };
  const result = await runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '运行命令 echo hi',
    approvalContext: {
      approvalBroker: broker,
      colleague,
      chatId: 'feishu:oc_g1',
      replyToMessageId: 'feishu:om_1',
      replyInThread: false,
      requesterName: 'Alice',
    },
  });
  return { result, records, gateway, broker };
}

test('a real approval card flows from tool policy through whitelist text approval to execution', async (t) => {
  const { result, records, gateway } = await createFlow(t, '批准');
  assert.equal(records.policy.kind, 'ask');
  assert.equal(records.approval, 'allowed-once');
  assert.equal(records.executed, true);
  assert.deepEqual(result, { text: '已运行 echo hi', sessionId: 'session-1' });
  assert.equal(gateway.cardReplies.length, 1);
  assert.equal(gateway.cardReplies[0].replyToMessageId, 'feishu:om_1');
  const pendingText = gateway.cardReplies[0].card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(pendingText, /命令：echo hi/);
  assert.match(pendingText, /批准一次/);
  assert.equal(gateway.cardUpdates.length, 1);
  const decidedText = gateway.cardUpdates[0].card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(decidedText, /已批准（仅本次有效）/);
  assert.equal(gateway.cardUpdates[0].card.body.elements.some((element) => element.tag === 'button'), false);
});

test('a whitelist text rejection updates the card and the tool is not executed', async (t) => {
  const { result, records, gateway } = await createFlow(t, '拒绝');
  assert.equal(records.policy.kind, 'ask');
  assert.equal(records.approval, 'rejected');
  assert.equal(records.executed, false);
  assert.deepEqual(result, { text: '操作未获批准，未执行。', sessionId: 'session-1' });
  assert.equal(gateway.cardReplies.length, 1);
  assert.equal(gateway.cardUpdates.length, 1);
  const decidedText = gateway.cardUpdates[0].card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(decidedText, /已拒绝/);
  assert.equal(gateway.cardUpdates[0].card.body.elements.some((element) => element.tag === 'button'), false);
});
