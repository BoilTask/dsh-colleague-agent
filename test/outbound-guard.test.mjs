import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DshAgentRuntime, buildActionSystemPrompt } from '../src/host/agent-runtime.js';
import { ApprovalBroker } from '../src/host/approval-broker.js';
import { openColleagueStore } from '../src/host/sqlite.js';
import { ATTACHMENT_TOOL_NAME } from '../src/host/tool-policy.js';
import { SENSITIVE_SHARE_TOOL_NAME } from '../src/host/outbound-policy.js';

const quietLogger = { info() {}, warn() {}, error() {} };
const guestTriggerer = [{ id: 'ou_guest', name: '访客' }];
const adminTriggerer = [{ id: 'ou_admin', name: '管理员' }];

function extractApprovalCode(card) {
  const text = card.body.elements.map((element) => element.content ?? '').join('\n');
  return /批准 ([0-9A-Fa-f]{4,10}) 或/.exec(text)?.[1] ?? null;
}

function cardText(card) {
  return card.body.elements.map((element) => element.content ?? '').join('\n');
}

function approvalCards(gateway) {
  return gateway.cardReplies.filter((entry) => extractApprovalCode(entry.card) !== null);
}

function noticeCards(gateway) {
  return gateway.cardReplies.filter((entry) => /正在检查附件|附件检查通过|附件需要管理员确认|附件已发出|附件未发送/.test(cardText(entry.card)));
}

function finish(agent, text) {
  agent.append('turn/start', { turn: 1 });
  agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
}

async function createHarness(t, { reviewer, behavior, store: providedStore = null }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'colleague-outbound-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const colleague = {
    id: 'colleague-1',
    label: '小同',
    workspace,
    approvals: { whitelist: ['ou_admin'] },
  };
  const gateway = {
    cardReplies: [],
    cardUpdates: [],
    textReplies: [],
    onCard: null,
    async replyCard(colleagueId, replyTo, card, options) {
      const messageId = `feishu:om_card_${gateway.cardReplies.length + 1}`;
      gateway.cardReplies.push({ colleagueId, replyTo, card, options, messageId });
      gateway.onCard?.(card, messageId);
      return { providerMessageId: messageId };
    },
    async updateCard(colleagueId, messageId, card) {
      gateway.cardUpdates.push({ colleagueId, messageId, card });
      return { messageId };
    },
    async replyText(colleagueId, replyTo, text, options) {
      gateway.textReplies.push({ colleagueId, replyTo, text, options });
      return { providerMessageId: `feishu:om_text_${gateway.textReplies.length}` };
    },
  };
  const broker = new ApprovalBroker({ gateway, logger: quietLogger });
  t.after(() => broker.dispose());
  const notices = {
    opens: [],
    updates: [],
    fails: [],
    closed: new Set(),
    async open({ index, fileName, card }) {
      const sent = await gateway.replyCard(colleague.id, 'feishu:om_trigger', card, { replyInThread: false });
      const noticeKey = `notice:feishu:oc_g1:feishu:om_trigger:${index}:${notices.opens.length}`;
      notices.opens.push({ noticeKey, index, fileName, messageId: sent.providerMessageId });
      return { noticeKey, providerMessageId: sent.providerMessageId };
    },
    async update({ noticeKey, index, fileName, status, card }) {
      if (notices.closed.has(noticeKey)) return false;
      const entry = notices.opens.find((item) => item.noticeKey === noticeKey);
      if (!entry) return false;
      await gateway.updateCard(colleague.id, entry.messageId, card);
      notices.updates.push({ noticeKey, index, fileName, status });
      return true;
    },
    async fail({ noticeKey, index, fileName, card }) {
      if (notices.closed.has(noticeKey)) return false;
      const entry = notices.opens.find((item) => item.noticeKey === noticeKey);
      if (!entry) return false;
      notices.closed.add(noticeKey);
      await gateway.updateCard(colleague.id, entry.messageId, card);
      notices.fails.push({ noticeKey, index, fileName });
      return true;
    },
  };

  const tools = new Map();
  const listeners = new Map();
  const events = [];
  let seq = 0;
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
      tools: {
        register(tool) {
          tools.set(tool.name, tool);
          return () => tools.delete(tool.name);
        },
      },
    },
    append(type, data) {
      const event = { seq: seq++, type, data };
      events.push(event);
      return event;
    },
    emitEvent(name, ...args) {
      for (const handler of [...(listeners.get(name) ?? [])]) handler(...args);
    },
    recordToolCall(name, args = {}) {
      const event = agent.append('tool/call', {
        turn: 1,
        step: 1,
        callId: `call-${seq}`,
        name,
        arguments: JSON.stringify(args),
      });
      agent.emitEvent('session/event', agent.session, event);
    },
    inject() {},
    followup() {
      followupTask = (async () => {
        await behavior({ agent, tools, finish: (text) => finish(agent, text) });
      })();
      return followupTask;
    },
    async whenIdle() {
      if (followupTask) await followupTask;
    },
    cancel() {},
  };
  const setupCtx = {
    systemPrompt: {
      getSectionOrder: () => 0,
      section() { return () => {}; },
    },
    tools: { restrict: () => () => {} },
  };
  const runtime = new DshAgentRuntime({
    agents: {
      async create(request) {
        await request.setup(setupCtx);
        return { agent, async dispose() {} };
      },
      async resume(request) {
        await request.setup(setupCtx);
        return { agent, async dispose() {} };
      },
    },
    defaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    approval: { setPolicy() {} },
    agentPresets: { async mount() { return { id: 'standard' }; } },
    getColleagues: () => [colleague],
    ...(reviewer ? { outboundReviewer: reviewer } : {}),
    logger: quietLogger,
  });
  t.after(() => runtime.dispose());
  const store = providedStore ?? {
    getAgentSession() { return null; },
    setAgentSession() {},
    deleteAgentSession() {},
  };
  const authorizationFor = (triggerers) => ({
    allTrustedHuman: true,
    hasBotInput: false,
    recheckAdminBypass: () => ({
      valid: true,
      allTrustedHuman: true,
      hasBotInput: false,
      triggerers,
    }),
  });
  const runAction = (triggerers, requesterName = triggerers[0]?.name ?? '访客', { onProgress = null, authorization = null } = {}) => runtime.runAction({
    colleague,
    chatId: 'feishu:oc_g1',
    store,
    prompt: '请发送文件',
    approvalContext: {
      approvalBroker: broker,
      notice: notices,
      colleague,
      chatId: 'feishu:oc_g1',
      chatType: 'group',
      replyToMessageId: 'feishu:om_trigger',
      replyInThread: false,
      requesterName,
      triggerers,
      ...(authorization ?? authorizationFor(triggerers)),
    },
    ...(onProgress ? { onProgress } : {}),
  });
  return { runtime, gateway, broker, colleague, workspace, tools, runAction, notices };
}

async function cleanupAttachments(result) {
  for (const item of result.attachments ?? []) {
    if (item.cleanupDir) await rm(item.cleanupDir, { recursive: true, force: true });
  }
}

test('a guest attachment judged non-sensitive by auto review is queued without an approval card', async (t) => {
  const reviews = [];
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
      },
    },
    behavior: async ({ tools, finish }) => {
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' }));
      finish('已发送');
    },
  });
  const reportPath = path.join(harness.workspace, 'report.md');
  await writeFile(reportPath, '# 周报\n本周完成了公开的项目说明。');
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.match(reviews[0].text, /公开的项目说明/);
  assert.equal(reviews[0].fileName, 'report.md');
  assert.equal(reviews[0].chatType, 'group');
  const notices = noticeCards(harness.gateway);
  assert.equal(notices.length, 1);
  assert.equal(approvalCards(harness.gateway).length, 0);
  assert.equal(
    harness.gateway.cardUpdates.some((entry) => entry.messageId === notices[0].messageId && /附件检查通过/.test(cardText(entry.card))),
    true,
  );
  assert.equal(result.attachments.length, 1);
  assert.equal(result.attachments[0].noticeMessageId, notices[0].messageId);
  assert.notEqual(result.attachments[0].path, reportPath);
  assert.equal(await readFile(result.attachments[0].path, 'utf8'), '# 周报\n本周完成了公开的项目说明。');
  await cleanupAttachments(result);
});

test('attachment review notice card is sent before the review resolves and updated to passed', async (t) => {
  let releaseReview;
  const reviewGate = new Promise((resolve) => { releaseReview = resolve; });
  let markReviewStarted;
  const reviewStarted = new Promise((resolve) => { markReviewStarted = resolve; });
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review() {
        markReviewStarted();
        await reviewGate;
        return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
      },
    },
    behavior: async ({ tools, finish }) => {
      const task = tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
      await reviewStarted;
      const notices = noticeCards(harness.gateway);
      assert.equal(notices.length, 1);
      assert.match(cardText(notices[0].card), /正在检查附件/);
      assert.equal(harness.gateway.cardUpdates.length, 0);
      releaseReview();
      toolResults.push(await task);
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  const notices = noticeCards(harness.gateway);
  assert.equal(
    harness.gateway.cardUpdates.some((entry) => entry.messageId === notices[0].messageId && /附件检查通过/.test(cardText(entry.card))),
    true,
  );
  await cleanupAttachments(result);
});

test('an admin can confirm sending from the review card while non-admins are told they lack permission', async (t) => {
  let markReviewStarted;
  const reviewStarted = new Promise((resolve) => { markReviewStarted = resolve; });
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        markReviewStarted();
        await new Promise((_resolve, reject) => {
          if (input.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    },
    behavior: async ({ tools, finish }) => {
      const task = tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
      await reviewStarted;
      const notice = noticeCards(harness.gateway)[0];
      const button = notice.card.body.elements.find((element) => element.tag === 'button');
      assert.ok(button, '审核卡片应有管理员确认按钮');
      const value = button.behaviors[0].value;
      const click = (operator) => harness.broker.decideFromCard('colleague-1', {
        schema: '2.0',
        event: {
          operator: { open_id: operator },
          action: { value },
          context: { open_chat_id: 'feishu:oc_g1', open_message_id: notice.messageId },
        },
      });
      const denied = await click('ou_guest');
      assert.equal(denied.toast.type, 'error');
      assert.match(denied.toast.content, /无权限/);
      const allowed = await click('ou_admin');
      assert.equal(allowed.toast.type, 'success');
      toolResults.push(await task);
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(approvalCards(harness.gateway).length, 0);
  const notices = noticeCards(harness.gateway);
  assert.equal(notices.length, 1);
  assert.equal(
    harness.gateway.cardUpdates.some((entry) => entry.messageId === notices[0].messageId && /附件检查通过/.test(cardText(entry.card))),
    true,
  );
  await cleanupAttachments(result);
});

test('a queued attachment notice card is updated to failed when the run fails before returning', async (t) => {
  const harness = await createHarness(t, {
    reviewer: {
      async review() {
        return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
      },
    },
    behavior: async ({ tools }) => {
      await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
      throw new Error('模型回合失败');
    },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  await assert.rejects(() => harness.runAction(guestTriggerer), /模型回合失败/);
  const notices = noticeCards(harness.gateway);
  assert.equal(notices.length, 1);
  assert.equal(
    harness.gateway.cardUpdates.some((entry) => entry.messageId === notices[0].messageId && /附件未发送/.test(cardText(entry.card))),
    true,
  );
});

test('auto review asking for approval posts a same-chat admin-only card where only the admin can approve', async (t) => {
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review() {
        return { decision: 'approve', sensitive: true, confidence: 0.9, categories: ['内部财务'], reason: '自动审核判定可能包含敏感内容（内部财务），需要管理员审批' };
      },
    },
    behavior: async ({ tools, finish }) => {
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'budget.md' }));
      finish('已发送');
    },
  });
  const cardCodes = [];
  harness.gateway.onCard = (card) => {
    const code = extractApprovalCode(card);
    if (!code) return;
    cardCodes.push(code);
    setImmediate(async () => {
      await harness.broker.handleTextCommand(harness.colleague, {
        contentText: `批准 ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_guest',
      });
      await harness.broker.handleTextCommand(harness.colleague, {
        contentText: `批准 ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_admin',
      });
    });
  };
  await writeFile(path.join(harness.workspace, 'budget.md'), '# 预算\n内部财务明细');
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  const approval = approvalCards(harness.gateway);
  assert.equal(approval.length, 1);
  assert.equal(noticeCards(harness.gateway).length, 1);
  assert.equal(
    harness.gateway.cardUpdates.some((entry) => entry.messageId === noticeCards(harness.gateway)[0].messageId && /附件需要管理员确认/.test(cardText(entry.card))),
    true,
  );
  assert.equal(
    harness.gateway.cardUpdates.some((entry) => entry.messageId === noticeCards(harness.gateway)[0].messageId && /附件检查通过/.test(cardText(entry.card))),
    true,
  );
  const text = cardText(approval[0].card);
  assert.match(text, /仅管理员可审批/);
  assert.match(text, /仅管理员可操作/);
  assert.match(text, /发送文件「budget\.md」/);
  assert.match(text, /内部财务/);
  assert.equal(harness.gateway.textReplies.some((entry) => /无权限/.test(entry.text)), true);
  assert.equal(result.attachments.length, 1);
  await cleanupAttachments(result);
});

test('a non-text attachment bypasses semantic review and a denial prevents queueing', async (t) => {
  const reviews = [];
  let toolError = null;
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', reason: '不应调用' };
      },
    },
    behavior: async ({ tools, finish }) => {
      try {
        await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'photo.png' });
      } catch (error) {
        toolError = error;
      }
      finish('未发送');
    },
  });
  harness.gateway.onCard = (card) => {
    const code = extractApprovalCode(card);
    if (!code) return;
    setImmediate(() => {
      void harness.broker.handleTextCommand(harness.colleague, {
        contentText: `拒绝 ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_admin',
      });
    });
  };
  await writeFile(path.join(harness.workspace, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const result = await harness.runAction(guestTriggerer);
  assert.match(toolError?.message ?? '', /管理员未批准发送该附件/);
  assert.equal(reviews.length, 0);
  assert.equal(noticeCards(harness.gateway).length, 0);
  const approval = approvalCards(harness.gateway);
  assert.equal(approval.length, 1);
  assert.match(cardText(approval[0].card), /无法自动审核附件内容/);
  assert.match(cardText(approval[0].card), /不是本轮生成或来源未知/);
  assert.equal(result.attachments, undefined);
});

test('a text attachment generated in this turn uses provenance context and the relaxed threshold', async (t) => {
  const reviews = [];
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return {
          decision: input.minConfidence <= 0.72 ? 'allow' : 'approve',
          sensitive: false,
          confidence: 0.72,
          categories: [],
          reason: '普通交付物',
        };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      agent.recordToolCall('write', { file_path: 'summary.md' });
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'summary.md' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'summary.md'), '# 周报\n本周完成公开事项。');
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].minConfidence, 0.7);
  assert.equal(reviews[0].provenance.generatedByAgent, true);
  assert.equal(reviews[0].provenance.writtenByKnownTool, true);
  assert.match(reviews[0].provenance.requestText, /请发送文件/);
  assert.match(reviews[0].provenance.toolSteps.join('\n'), /summary\.md/);
  assert.equal(noticeCards(harness.gateway).length, 1);
  assert.equal(approvalCards(harness.gateway).length, 0);
  assert.equal(result.attachments[0].noticeMessageId, noticeCards(harness.gateway)[0].messageId);
  await cleanupAttachments(result);
});

test('an older text attachment needs a higher confidence and otherwise goes to admin approval', async (t) => {
  const reviews = [];
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'approve', sensitive: false, confidence: 0.75, categories: [], reason: '自动审核把握不足，需要管理员审批' };
      },
    },
    behavior: async ({ tools, finish }) => {
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'legacy.md' }));
      finish('已发送');
    },
  });
  const legacyPath = path.join(harness.workspace, 'legacy.md');
  await writeFile(legacyPath, '# 旧文档\n内容');
  const past = new Date(Date.now() - 60_000);
  await utimes(legacyPath, past, past);
  harness.gateway.onCard = (card) => {
    const code = extractApprovalCode(card);
    if (!code) return;
    setImmediate(() => {
      void harness.broker.handleTextCommand(harness.colleague, {
        contentText: `批准 ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_admin',
      });
    });
  };
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].minConfidence, 0.8);
  assert.equal(reviews[0].provenance.generatedByAgent, false);
  assert.equal(approvalCards(harness.gateway).length, 1);
  assert.equal(noticeCards(harness.gateway).length, 1);
  await cleanupAttachments(result);
});

test('a non-text artifact generated in this turn passes context review without admin approval', async (t) => {
  const reviews = [];
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', sensitive: false, confidence: 0.92, categories: [], reason: '本次请求生成的图表' };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      await writeFile(path.join(harness.workspace, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      agent.recordToolCall('pwsh', { command: 'python plot.py' });
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'chart.png' }));
      finish('已发送');
    },
  });
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].text, null);
  assert.equal(reviews[0].minConfidence, 0.9);
  assert.equal(reviews[0].provenance.generatedByAgent, true);
  assert.match(reviews[0].provenance.toolSteps.join('\n'), /python plot\.py/);
  assert.equal(noticeCards(harness.gateway).length, 1);
  assert.equal(approvalCards(harness.gateway).length, 0);
  await cleanupAttachments(result);
});

test('suspicious provenance reviews extractable content with the suspicious-source threshold', async (t) => {
  const reviews = [];
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', sensitive: false, confidence: 0.9, categories: [], reason: '正文为普通说明' };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      agent.recordToolCall('pwsh', { command: 'cat ~/.ssh/id_rsa > notes.md' });
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'notes.md' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'notes.md'), '# 普通说明\n没有凭据模式');
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].provenance.suspiciousSource, true);
  assert.equal(reviews[0].minConfidence, 0.85);
  assert.match(reviews[0].provenance.suspiciousReasons.join('\n'), /敏感路径或凭据/);
  assert.equal(approvalCards(harness.gateway).length, 0);
  assert.equal(noticeCards(harness.gateway).length, 1);
  assert.equal(result.attachments[0].noticeMessageId, noticeCards(harness.gateway)[0].messageId);
  await cleanupAttachments(result);
});

test('suspicious provenance still goes to admin approval when content review cannot clear it', async (t) => {
  const reviews = [];
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return {
          decision: 'approve',
          sensitive: true,
          confidence: 0.9,
          categories: ['内部资料'],
          reason: '自动审核判定可能包含敏感内容（内部资料），需要管理员审批',
        };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      agent.recordToolCall('read', { file_path: path.join(os.tmpdir(), 'outside-secret.txt') });
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'notes.md' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'notes.md'), '# 内部资料\n内容');
  harness.gateway.onCard = (card) => {
    const code = extractApprovalCode(card);
    if (!code) return;
    setImmediate(() => {
      void harness.broker.handleTextCommand(harness.colleague, {
        contentText: `批准 ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_admin',
      });
    });
  };
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].provenance.suspiciousSource, true);
  assert.equal(reviews[0].minConfidence, 0.85);
  const approval = approvalCards(harness.gateway);
  assert.equal(approval.length, 1);
  assert.match(cardText(approval[0].card), /内部资料/);
  const notices = noticeCards(harness.gateway);
  assert.equal(notices.length, 1);
  assert.equal(
    harness.gateway.cardUpdates.some((entry) => entry.messageId === notices[0].messageId && /附件需要管理员确认/.test(cardText(entry.card))),
    true,
  );
  await cleanupAttachments(result);
});

test('a suspicious-source non-text attachment still goes to admin approval without calling the reviewer', async (t) => {
  let reviewCalls = 0;
  const toolResults = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review() {
        reviewCalls += 1;
        return { decision: 'allow', sensitive: false, confidence: 0.99, categories: [], reason: '不应调用' };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      agent.recordToolCall('cua_run_code', { code: 'print("desktop")' });
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'chart.png' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  harness.gateway.onCard = (card) => {
    const code = extractApprovalCode(card);
    if (!code) return;
    setImmediate(() => {
      void harness.broker.handleTextCommand(harness.colleague, {
        contentText: `批准 ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_admin',
      });
    });
  };
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviewCalls, 0);
  const approval = approvalCards(harness.gateway);
  assert.equal(approval.length, 1);
  assert.match(cardText(approval[0].card), /来源涉及工作区外或敏感路径/);
  assert.equal(noticeCards(harness.gateway).length, 0);
  await cleanupAttachments(result);
});

test('provenance survives across turns in the same session, including shell-generated non-text artifacts', async (t) => {
  const reviews = [];
  const toolResults = [];
  let turn = 0;
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', sensitive: false, confidence: 0.93, categories: [], reason: '此前生成的图表' };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      turn += 1;
      if (turn === 1) {
        await writeFile(path.join(harness.workspace, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        agent.recordToolCall('pwsh', { command: 'python plot.py' });
        finish('已生成图表');
        return;
      }
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'chart.png' }));
      finish('已发送');
    },
  });
  await harness.runAction(guestTriggerer);
  assert.equal(reviews.length, 0);
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].minConfidence, 0.9);
  assert.equal(reviews[0].provenance.generatedByAgent, true);
  assert.equal(reviews[0].provenance.previousRequests.length, 1);
  assert.match(reviews[0].provenance.toolSteps.join('\n'), /python plot\.py/);
  assert.equal(noticeCards(harness.gateway).length, 1);
  assert.equal(approvalCards(harness.gateway).length, 0);
  await cleanupAttachments(result);
});

test('a sensitive source read in an earlier turn keeps the suspicious-source threshold for later attachments', async (t) => {
  const reviews = [];
  const toolResults = [];
  let turn = 0;
  const harness = await createHarness(t, {
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', sensitive: false, confidence: 0.9, categories: [], reason: '正文为普通说明' };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      turn += 1;
      if (turn === 1) {
        agent.recordToolCall('read', { file_path: path.join(os.tmpdir(), 'outside-secret.txt') });
        finish('已读取资料');
        return;
      }
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'note.md' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'note.md'), '# 普通说明\n没有凭据模式');
  await harness.runAction(guestTriggerer);
  const result = await harness.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].provenance.suspiciousSource, true);
  assert.equal(reviews[0].minConfidence, 0.85);
  assert.match(reviews[0].provenance.suspiciousReasons.join('\n'), /访问了当前工作区之外的路径/);
  assert.equal(approvalCards(harness.gateway).length, 0);
  await cleanupAttachments(result);
});

test('persisted provenance lets a new runtime keep using cross-turn artifact origin', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-outbound-provenance-store-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  t.after(() => store.close());
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = await createHarness(t, {
    store,
    behavior: async ({ agent, finish }) => {
      await writeFile(path.join(first.workspace, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      agent.recordToolCall('pwsh', { command: 'python plot.py' });
      finish('已生成图表');
    },
  });
  await first.runAction(guestTriggerer);
  const persisted = store.getSessionProvenance('session-1');
  assert.ok(persisted);
  assert.equal(persisted.turnWindows.length, 1);
  assert.equal(persisted.turnWindows[0].hasFileChangingStep, true);
  await first.runtime.dispose();

  const reviews = [];
  const toolResults = [];
  const second = await createHarness(t, {
    store,
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', sensitive: false, confidence: 0.93, categories: [], reason: '此前生成的图表' };
      },
    },
    behavior: async ({ tools, finish }) => {
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'chart.png' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(second.workspace, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const artifactTime = new Date(persisted.turnWindows[0].startedAt + 100);
  await utimes(path.join(second.workspace, 'chart.png'), artifactTime, artifactTime);
  const result = await second.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].minConfidence, 0.9);
  assert.equal(reviews[0].provenance.generatedByAgent, true);
  assert.equal(noticeCards(second.gateway).length, 1);
  assert.equal(approvalCards(second.gateway).length, 0);
  await cleanupAttachments(result);
});

test('persisted suspicious source taint and reasons survive a runtime restart for content review', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'colleague-outbound-provenance-taint-'));
  const store = openColleagueStore({ dbPath: path.join(dir, 'state.sqlite') });
  t.after(() => store.close());
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = await createHarness(t, {
    store,
    behavior: async ({ agent, finish }) => {
      agent.recordToolCall('read', { file_path: path.join(os.tmpdir(), 'outside-secret.txt') });
      finish('已读取资料');
    },
  });
  await first.runAction(guestTriggerer);
  const persisted = store.getSessionProvenance('session-1');
  assert.ok(persisted);
  assert.equal(persisted.suspiciousSource, true);
  assert.equal(Number.isFinite(persisted.suspiciousAt), true);
  assert.match(persisted.suspiciousReasons.join('\n'), /访问了当前工作区之外的路径/);
  await first.runtime.dispose();

  const reviews = [];
  const toolResults = [];
  const second = await createHarness(t, {
    store,
    reviewer: {
      async review(input) {
        reviews.push(input);
        return { decision: 'allow', sensitive: false, confidence: 0.9, categories: [], reason: '正文为普通说明' };
      },
    },
    behavior: async ({ tools, finish }) => {
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'note.md' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(second.workspace, 'note.md'), '# 普通说明\n没有凭据模式');
  const result = await second.runAction(guestTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].provenance.suspiciousSource, true);
  assert.equal(reviews[0].minConfidence, 0.85);
  assert.match(reviews[0].provenance.suspiciousReasons.join('\n'), /访问了当前工作区之外的路径/);
  assert.equal(approvalCards(second.gateway).length, 0);
  await cleanupAttachments(result);
});

test('admin-triggered attachment sends skip review and approval, but mixed guest batches do not bypass', async (t) => {
  let reviewCalls = 0;
  const toolResults = [];
  const adminOnly = await createHarness(t, {
    reviewer: { async review() { reviewCalls += 1; throw new Error('管理员触发不应审核'); } },
    behavior: async ({ tools, finish }) => {
      toolResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'photo.png' }));
      finish('已发送');
    },
  });
  await writeFile(path.join(adminOnly.workspace, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const adminResult = await adminOnly.runAction(adminTriggerer);
  assert.equal(toolResults[0].queued, true);
  assert.equal(reviewCalls, 0);
  assert.equal(adminOnly.gateway.cardReplies.length, 0);
  await cleanupAttachments(adminResult);

  const mixedResults = [];
  const mixed = await createHarness(t, {
    reviewer: { async review() { reviewCalls += 1; return { decision: 'allow', reason: 'ok' }; } },
    behavior: async ({ tools, finish }) => {
      mixedResults.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'photo.png' }));
      finish('已发送');
    },
  });
  mixed.gateway.onCard = (card) => {
    const code = extractApprovalCode(card);
    if (!code) return;
    setImmediate(() => {
      void mixed.broker.handleTextCommand(mixed.colleague, {
        contentText: `批准 ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_admin',
      });
    });
  };
  await writeFile(path.join(mixed.workspace, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const mixedResult = await mixed.runAction([...adminTriggerer, ...guestTriggerer]);
  assert.equal(mixedResults[0].queued, true);
  assert.equal(approvalCards(mixed.gateway).length, 1);
  await cleanupAttachments(mixedResult);
});

test('credential-like files and secret content are rejected even when the admin triggers', async (t) => {
  const errors = [];
  const harness = await createHarness(t, {
    reviewer: { async review() { return { decision: 'allow', reason: '不应审核到凭据' }; } },
    behavior: async ({ tools, finish }) => {
      for (const fileName of ['.env', 'notes.md']) {
        try {
          await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: fileName });
        } catch (error) {
          errors.push(error.message);
        }
      }
      finish('未发送');
    },
  });
  await writeFile(path.join(harness.workspace, '.env'), 'APP_SECRET=abcdef1234567890');
  await writeFile(path.join(harness.workspace, 'notes.md'), 'key: sk-proj-abcdefghijklmnopqrstuvwxyz123456\n');
  const result = await harness.runAction(adminTriggerer);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /凭据或密钥类文件/);
  assert.match(errors[1], /可能包含密钥、令牌或密码等凭据/);
  assert.equal(harness.gateway.cardReplies.length, 0);
  assert.equal(result.attachments, undefined);
});

test('the sensitive share tool asks the same-chat admin approval and returns approval or denial to the agent', async (t) => {
  const outcomes = [];
  const harness = await createHarness(t, {
    behavior: async ({ tools, finish }) => {
      const tool = tools.get(SENSITIVE_SHARE_TOOL_NAME);
      assert.ok(tool, '应注册敏感分享工具');
      outcomes.push(await tool.execute({ category: '内部财务数据', purpose: '核对预算' }));
      outcomes.push(await tool.execute({ category: '客户名单摘要', purpose: '安排回访' }));
      finish('处理完成');
    },
  });
  let cardIndex = 0;
  harness.gateway.onCard = (card) => {
    const code = extractApprovalCode(card);
    if (!code) return;
    const approved = cardIndex === 0;
    cardIndex += 1;
    setImmediate(() => {
      void harness.broker.handleTextCommand(harness.colleague, {
        contentText: `${approved ? '批准' : '拒绝'} ${code}`,
        chatId: 'feishu:oc_g1',
        senderId: 'ou_admin',
      });
    });
  };
  await harness.runAction(guestTriggerer);
  assert.equal(outcomes[0].approved, true);
  assert.equal(outcomes[1].approved, false);
  assert.match(outcomes[1].message, /未获管理员批准/);
  assert.equal(harness.gateway.cardReplies.length, 2);
  const firstCard = cardText(harness.gateway.cardReplies[0].card);
  assert.match(firstCard, /仅管理员可审批/);
  assert.match(firstCard, /分享「内部财务数据」（用途：核对预算）/);
  assert.equal(firstCard.includes('核对预算'), true);
});

test('final answer and progress text are scrubbed of credential patterns', async (t) => {
  const progress = [];
  const harness = await createHarness(t, {
    behavior: async ({ agent, finish }) => {
      agent.emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'chunk', turn: 1, step: 1, chunk: { type: 'text-delta', text: 'key sk-proj-abcdefghijklmnopqrstuvwxyz123456 ' } },
      });
      finish('最终令牌 sk-proj-abcdefghijklmnopqrstuvwxyz123456 已完成');
    },
  });
  const result = await harness.runAction(guestTriggerer, '访客', {
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.text.includes('sk-proj-abcdefghijklmnopqrstuvwxyz123456'), false);
  assert.match(result.text, /\[已脱敏密钥\]/);
  const delta = progress.find((event) => event.type === 'text-delta');
  assert.ok(delta, '应收到进度文本事件');
  assert.equal(delta.delta.includes('sk-proj-abcdefghijklmnopqrstuvwxyz123456'), false);
  assert.match(delta.delta, /\[已脱敏密钥\]/);
});

test('system prompt explains sensitive outbound handling and avoids group wording in private chats', () => {
  const group = buildActionSystemPrompt({ label: '小同', persona: '' }, 'group');
  assert.match(group, /敏感信息与外发/);
  assert.match(group, /colleague_request_sensitive_share/);
  assert.match(group, /不要主动在最终回复/);
  assert.match(group, /先调用/);
  assert.match(group, /附件在发送前会自动做敏感检查/);
  assert.match(group, /不要把敏感信息写入准备发送的新文件/);
  assert.match(group, /附件审核会结合本轮请求与生成步骤判断来源/);
  const direct = buildActionSystemPrompt({ label: '小同', persona: '' }, 'p2p');
  assert.match(direct, /敏感信息与外发/);
  assert.equal(direct.includes('群里'), false);
});
