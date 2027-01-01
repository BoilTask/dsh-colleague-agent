import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DshAgentRuntime } from '../src/host/agent-runtime.js';
import { ATTACHMENT_TOOL_NAME } from '../src/host/tool-policy.js';
import { SENSITIVE_SHARE_TOOL_NAME } from '../src/host/outbound-policy.js';

const ADMIN = [{ id: 'ou_admin', name: '管理员' }];
const GUEST = [{ id: 'ou_guest', name: '访客' }];

function finish(agent, text = '完成') {
  agent.append('turn/start', { turn: 1 });
  agent.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  agent.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
}

function createNoticeController({ openImpl = null, updateImpl = null, failImpl = null } = {}) {
  const notice = {
    opens: [],
    updates: [],
    fails: [],
    platformUpdates: [],
    closed: new Set(),
    async open(input) {
      const result = openImpl
        ? await openImpl(input, notice)
        : { noticeKey: `notice-key-${notice.opens.length + 1}`, providerMessageId: `feishu:om_notice_${notice.opens.length + 1}` };
      notice.opens.push({ ...input, result });
      return result;
    },
    async update(input) {
      notice.updates.push(input);
      if (notice.closed.has(input.noticeKey)) return false;
      const updated = updateImpl ? await updateImpl(input, notice) : true;
      if (updated === true) notice.platformUpdates.push({ kind: 'update', ...input });
      return updated === true;
    },
    async fail(input) {
      notice.fails.push(input);
      if (notice.closed.has(input.noticeKey)) return false;
      notice.closed.add(input.noticeKey);
      const cleaned = failImpl ? await failImpl(input, notice) : true;
      if (cleaned === true) notice.platformUpdates.push({ kind: 'fail', ...input });
      return cleaned === true;
    },
  };
  return notice;
}

async function createHarness(t, { reviewer = null, behavior, questionBroker = null, notice = undefined, brokerRequest = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'colleague-agent-auth-'));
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
    calls: [],
    async replyCard(...args) { gateway.calls.push(['replyCard', ...args]); return { providerMessageId: 'feishu:om_gateway_card' }; },
    async updateCard(...args) { gateway.calls.push(['updateCard', ...args]); return { messageId: 'feishu:om_gateway_card' }; },
    async replyText(...args) { gateway.calls.push(['replyText', ...args]); return { providerMessageId: 'feishu:om_gateway_text' }; },
  };
  const broker = {
    requests: [],
    gateway,
    async request(request) {
      broker.requests.push(request);
      return typeof brokerRequest === 'function' ? await brokerRequest(request) : 'allowed-once';
    },
  };
  const noticeController = notice === undefined ? createNoticeController() : notice;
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
    async invokeEvent(name, ...args) {
      let result;
      for (const handler of [...(listeners.get(name) ?? [])]) {
        result = await handler(...args);
        if (result !== undefined) return result;
      }
      return result;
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
  const logger = {
    warnings: [],
    infos: [],
    info(text) { logger.infos.push(text); },
    warn(text) { logger.warnings.push(text); },
    error() {},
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
    unrestrictedAccess: false,
    ...(reviewer ? { outboundReviewer: reviewer } : {}),
    logger,
  });
  if (questionBroker) runtime.setQuestionBroker(questionBroker);
  t.after(() => runtime.dispose());
  const store = {
    getAgentSession() { return null; },
    setAgentSession() {},
    deleteAgentSession() {},
  };
  const runAction = ({ triggerers = GUEST, authorization = null, notice: noticeOverride = undefined, requesterName = '访客', onProgress = null } = {}) => {
    const selectedNotice = noticeOverride === undefined ? noticeController : noticeOverride;
    return runtime.runAction({
      colleague,
      chatId: 'feishu:oc_g1',
      store,
      prompt: '请处理',
      approvalContext: {
        approvalBroker: broker,
        gateway,
        colleague,
        chatId: 'feishu:oc_g1',
        chatType: 'group',
        replyToMessageId: 'feishu:om_trigger',
        replyInThread: false,
        requesterName,
        triggerers,
        ...(selectedNotice ? { notice: selectedNotice } : {}),
        ...(authorization ?? {}),
      },
      ...(onProgress ? { onProgress } : {}),
    });
  };
  return { runtime, gateway, broker, notice: noticeController, colleague, workspace, tools, runAction, logger };
}

function adminAuthorization(overrides = {}) {
  return {
    allTrustedHuman: true,
    hasBotInput: false,
    recheckAdminBypass: () => ({
      valid: true,
      allTrustedHuman: true,
      hasBotInput: false,
      triggerers: ADMIN,
      ...overrides.snapshot,
    }),
    ...overrides,
  };
}

async function cleanupAttachments(result) {
  for (const item of result.attachments ?? []) {
    if (item.cleanupDir) await rm(item.cleanupDir, { recursive: true, force: true });
  }
}

test('verified admin-only human batch keeps admin bypass across approval, sensitive share and attachment paths', async (t) => {
  const observed = {};
  let reviewCalls = 0;
  const questionCalls = [];
  const harness = await createHarness(t, {
    reviewer: { async review() { reviewCalls += 1; throw new Error('管理员免审批不应触发审核'); } },
    questionBroker: {
      async request(args) {
        questionCalls.push(args);
        return { answers: [{ id: 'q1', selected: ['是'] }] };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      observed.pwsh = await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, async () => ({ kind: 'allow' }));
      observed.approval = await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable');
      observed.share = await tools.get(SENSITIVE_SHARE_TOOL_NAME).execute({ category: '内部资料', purpose: '核对预算' });
      observed.question = await agent.invokeEvent('user-questions/request', { agent, questions: [{ id: 'q1', question: '继续吗？' }] }, async () => 'fallback');
      observed.attachment = await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
      finish('完成');
    },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  const result = await harness.runAction({
    triggerers: ADMIN,
    requesterName: '管理员',
    authorization: adminAuthorization(),
  });
  assert.deepEqual(observed.pwsh, { kind: 'allow' });
  assert.equal(observed.approval, 'allowed-once');
  assert.equal(observed.share.approved, true);
  assert.deepEqual(observed.question, { answers: [{ id: 'q1', selected: ['是'] }] });
  assert.equal(observed.attachment.queued, true);
  assert.equal(reviewCalls, 0);
  assert.equal(harness.broker.requests.length, 0);
  assert.equal(questionCalls.length, 1);
  assert.equal(harness.notice.opens.length, 0);
  assert.equal(harness.gateway.calls.length, 0);
  assert.equal(harness.logger.warnings.some((text) => text.includes('免审批复核')), false);
  assert.equal(result.attachments.length, 1);
  await cleanupAttachments(result);
});

test('legacy admin-triggered calls without trusted-human snapshot fail closed on every bypass path', async (t) => {
  const observed = {};
  let reviewCalls = 0;
  const harness = await createHarness(t, {
    reviewer: {
      async review() {
        reviewCalls += 1;
        return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
      },
    },
    behavior: async ({ agent, tools, finish }) => {
      observed.pwsh = await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, async () => ({ kind: 'allow' }));
      observed.approval = await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable');
      observed.share = await tools.get(SENSITIVE_SHARE_TOOL_NAME).execute({ category: '内部资料', purpose: '核对预算' });
      observed.attachment = await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
      finish('完成');
    },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  const result = await harness.runAction({ triggerers: ADMIN, requesterName: '管理员' });
  assert.equal(observed.pwsh.kind, 'ask');
  assert.equal(observed.approval, 'allowed-once');
  assert.equal(observed.share.approved, true);
  assert.equal(harness.broker.requests.length, 2);
  assert.equal(reviewCalls, 1);
  assert.equal(observed.attachment.queued, true);
  assert.equal(harness.notice.opens.length, 1);
  assert.equal(harness.notice.updates.length, 1);
  assert.equal(harness.notice.updates[0].status, 'passed');
  assert.match(harness.logger.warnings.join('\n'), /缺少可信真人授权快照，按不免审批处理/);
  await cleanupAttachments(result);
});

test('mixed bot/unknown/conflict batches never enable admin bypass even when triggerers are all admins', async (t) => {
  const cases = [
    {
      name: 'batch contains bot and pipeline reports allTrustedHuman=false',
      authorization: adminAuthorization({ allTrustedHuman: false, hasBotInput: true }),
    },
    {
      name: 'pipeline reports allTrustedHuman=true but hasBotInput=true',
      authorization: adminAuthorization({ hasBotInput: true }),
    },
    {
      name: 'recheck snapshot reports untrusted human after identity conflict',
      authorization: adminAuthorization({ snapshot: { allTrustedHuman: false } }),
    },
    {
      name: 'recheck snapshot reports bot input',
      authorization: adminAuthorization({ snapshot: { hasBotInput: true } }),
    },
    {
      name: 'recheck snapshot includes a non-admin batch member',
      authorization: adminAuthorization({ snapshot: { triggerers: [...ADMIN, ...GUEST] } }),
    },
    {
      name: 'recheck snapshot has empty triggerers',
      authorization: adminAuthorization({ snapshot: { triggerers: [] } }),
    },
    {
      name: 'recheck snapshot reports invalid authorization cache',
      authorization: adminAuthorization({ snapshot: { valid: false } }),
    },
    {
      name: 'recheck callback throws',
      authorization: {
        allTrustedHuman: true,
        hasBotInput: false,
        recheckAdminBypass: () => { throw new Error('identity store unavailable'); },
      },
    },
    {
      name: 'recheck callback is missing',
      authorization: { allTrustedHuman: true, hasBotInput: false },
    },
    {
      name: 'legacy call without allTrustedHuman snapshot',
      authorization: {},
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      const observed = {};
      let reviewCalls = 0;
      const harness = await createHarness(st, {
        reviewer: {
          async review() {
            reviewCalls += 1;
            return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
          },
        },
        behavior: async ({ agent, tools, finish }) => {
          observed.pwsh = await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo hi' } }, async () => ({ kind: 'allow' }));
          observed.approval = await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable');
          observed.share = await tools.get(SENSITIVE_SHARE_TOOL_NAME).execute({ category: '内部资料', purpose: '核对预算' });
          observed.attachment = await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
          finish('完成');
        },
      });
      await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
      const result = await harness.runAction({
        triggerers: ADMIN,
        requesterName: '管理员',
        authorization: entry.authorization,
      });
      assert.equal(observed.pwsh.kind, 'ask');
      assert.equal(observed.approval, 'allowed-once');
      assert.equal(observed.share.approved, true);
      assert.equal(harness.broker.requests.length, 2);
      assert.equal(reviewCalls, 1);
      assert.equal(observed.attachment.queued, true);
      assert.equal(harness.notice.opens.length, 1);
      assert.equal(harness.notice.updates[0].status, 'passed');
      assert.match(harness.logger.warnings.join('\n'), /免审批/);
      await cleanupAttachments(result);
    });
  }
});

test('admin bypass re-checks before every use and stays revoked after cache invalidation or callback failure', async (t) => {
  for (const mode of ['invalid', 'throw']) {
    await t.test(`revokes on ${mode}`, async (st) => {
      const state = { mode: 'valid', calls: 0 };
      const results = [];
      let reviewCalls = 0;
      const harness = await createHarness(st, {
        reviewer: {
          async review() {
            reviewCalls += 1;
            return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
          },
        },
        behavior: async ({ agent, tools, finish }) => {
          results.push(await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo 1' } }, async () => ({ kind: 'allow' })));
          results.push(await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable'));
          state.mode = mode;
          results.push(await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo 2' } }, async () => ({ kind: 'allow' })));
          results.push(await agent.invokeEvent('approval/request', { agent, toolName: 'pwsh' }, async () => 'unavailable'));
          results.push(await agent.invokeEvent('tools/pre-execute', { name: 'pwsh', arguments: { command: 'echo 3' } }, async () => ({ kind: 'allow' })));
          results.push(await tools.get(SENSITIVE_SHARE_TOOL_NAME).execute({ category: '内部资料', purpose: '测试' }));
          results.push(await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' }));
          finish('完成');
        },
      });
      await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
      const result = await harness.runAction({
        triggerers: ADMIN,
        requesterName: '管理员',
        authorization: {
          allTrustedHuman: true,
          hasBotInput: false,
          recheckAdminBypass: () => {
            state.calls += 1;
            if (state.mode === 'throw') throw new Error('identity store unavailable');
            if (state.mode === 'invalid') return { valid: false, allTrustedHuman: false, hasBotInput: true, triggerers: ADMIN };
            return { valid: true, allTrustedHuman: true, hasBotInput: false, triggerers: ADMIN };
          },
        },
      });
      assert.deepEqual(results[0], { kind: 'allow' });
      assert.equal(results[1], 'allowed-once');
      assert.equal(results[2].kind, 'ask');
      assert.equal(results[3], 'allowed-once');
      assert.equal(results[4].kind, 'ask');
      assert.equal(results[5].approved, true);
      assert.equal(harness.broker.requests.length, 2);
      assert.deepEqual(harness.broker.requests.map((item) => item.toolName), ['pwsh', SENSITIVE_SHARE_TOOL_NAME]);
      assert.equal(reviewCalls, 1);
      assert.equal(results[6].queued, true);
      assert.equal(state.calls, 4);
      const warnings = harness.logger.warnings.join('\n');
      assert.match(warnings, /复核未通过，已拒绝免审批/);
      assert.match(warnings, mode === 'throw' ? /复核回调异常/ : /授权缓存已失效/);
      await cleanupAttachments(result);
    });
  }
});

test('attachment review notice is created and updated only through the controlled notice interface', async (t) => {
  let releaseReview;
  const reviewGate = new Promise((resolve) => { releaseReview = resolve; });
  let markReviewStarted;
  const reviewStarted = new Promise((resolve) => { markReviewStarted = resolve; });
  let duringReview = null;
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
      duringReview = {
        opens: harness.notice.opens.length,
        updates: harness.notice.updates.length,
        gatewayCalls: harness.gateway.calls.length,
      };
      releaseReview();
      toolResults.push(await task);
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  const result = await harness.runAction({ triggerers: GUEST });
  assert.equal(toolResults[0].queued, true);
  assert.deepEqual(duringReview, { opens: 1, updates: 0, gatewayCalls: 0 });
  assert.equal(harness.notice.opens.length, 1);
  assert.equal(harness.notice.opens[0].index, 0);
  assert.equal(harness.notice.opens[0].fileName, 'report.md');
  assert.match(harness.notice.opens[0].card.body.elements[0].content, /正在检查附件/);
  const noticeKey = harness.notice.opens[0].result.noticeKey;
  assert.equal(harness.notice.updates.length, 1);
  assert.equal(harness.notice.updates[0].noticeKey, noticeKey);
  assert.equal(harness.notice.updates[0].index, 0);
  assert.equal(harness.notice.updates[0].fileName, 'report.md');
  assert.equal(harness.notice.updates[0].status, 'passed');
  assert.match(harness.notice.updates[0].card.body.elements[0].content, /附件检查通过/);
  assert.equal(harness.notice.fails.length, 0);
  assert.equal(harness.gateway.calls.length, 0);
  assert.equal(result.attachments[0].noticeKey, noticeKey);
  assert.equal(result.attachments[0].noticeMessageId, harness.notice.opens[0].result.providerMessageId);
  await cleanupAttachments(result);
});

test('attachment review notice passes review id to open and attaches the notice message to the review override', async (t) => {
  const attached = [];
  const harness = await createHarness(t, {
    reviewer: {
      async review() {
        return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
      },
    },
    behavior: async ({ tools, finish }) => {
      const result = await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
      assert.equal(result.queued, true);
      finish('已发送');
    },
  });
  harness.broker.beginReviewOverride = ({ fileName }) => ({
    id: `review-${fileName}`,
    decision: new Promise(() => {}),
    attachMessage(id) { attached.push(id); },
    cancel() { return 'pending'; },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  const result = await harness.runAction({ triggerers: GUEST });
  assert.equal(harness.notice.opens.length, 1);
  assert.equal(harness.notice.opens[0].reviewId, 'review-report.md');
  assert.match(JSON.stringify(harness.notice.opens[0].card), /review-report\.md/);
  assert.match(JSON.stringify(harness.notice.opens[0].card), /approve_attachment_review/);
  assert.deepEqual(attached, ['feishu:om_notice_1']);
  assert.equal(harness.notice.updates[0].status, 'passed');
  assert.equal(harness.gateway.calls.length, 0);
  await cleanupAttachments(result);
});

test('attachment review notice fails closed when the controlled notice interface is missing or denies creation', async (t) => {
  const cases = [
    { name: 'missing notice interface', notice: null, warning: /附件检查通知接口不可用/ },
    { name: 'incomplete notice interface', notice: { open: async () => ({ noticeKey: 'k', providerMessageId: 'm' }) }, warning: /附件检查通知接口不可用/ },
    { name: 'open returns null', notice: createNoticeController({ openImpl: async () => null }), warning: /附件检查通知未获准创建/ },
    {
      name: 'open throws',
      notice: createNoticeController({ openImpl: async () => { throw new Error('notice service down'); } }),
      warning: /发送附件检查卡片失败/,
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      const harness = await createHarness(st, {
        notice: entry.notice,
        reviewer: {
          async review() {
            return { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' };
          },
        },
        behavior: async ({ tools, finish }) => {
          const result = await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
          assert.equal(result.queued, true);
          finish('已发送');
        },
      });
      await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
      const result = await harness.runAction({ triggerers: GUEST });
      assert.equal(harness.gateway.calls.length, 0);
      assert.equal(harness.notice?.updates?.length ?? 0, 0);
      assert.equal(harness.notice?.fails?.length ?? 0, 0);
      assert.equal(result.attachments[0].noticeKey, undefined);
      assert.equal(result.attachments[0].noticeMessageId, undefined);
      assert.match(harness.logger.warnings.join('\n'), entry.warning);
      await cleanupAttachments(result);
    });
  }
});

test('a denied or failed notice update stops further normal updates without touching the gateway', async (t) => {
  const cases = [
    { name: 'update returns false after withdrawal or lost attempt', updateImpl: async () => false, warning: /附件检查通知未更新/ },
    { name: 'update throws', updateImpl: async () => { throw new Error('guard unavailable'); }, warning: /更新附件检查卡片失败/ },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      const notice = createNoticeController({ updateImpl: entry.updateImpl });
      const harness = await createHarness(st, {
        notice,
        reviewer: {
          async review() {
            return { decision: 'approve', sensitive: true, confidence: 0.9, categories: ['内部财务'], reason: '需要管理员审批' };
          },
        },
        behavior: async ({ tools, finish }) => {
          const result = await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'budget.md' });
          assert.equal(result.queued, true);
          finish('已发送');
        },
      });
      await writeFile(path.join(harness.workspace, 'budget.md'), '# 预算\n内部财务明细');
      const result = await harness.runAction({ triggerers: GUEST });
      assert.equal(notice.opens.length, 1);
      assert.deepEqual(notice.updates.map((item) => item.status), ['approval']);
      assert.equal(notice.platformUpdates.length, 0);
      assert.equal(harness.broker.requests.length, 1);
      assert.equal(notice.fails.length, 0);
      assert.equal(harness.gateway.calls.length, 0);
      assert.match([...harness.logger.infos, ...harness.logger.warnings].join('\n'), entry.warning);
      assert.equal(result.attachments[0].noticeKey, notice.opens[0].result.noticeKey);
      await cleanupAttachments(result);
    });
  }
});

test('attachment tool failure cleans only its own notice instance via fail and double cleanup is idempotent', async (t) => {
  const notice = createNoticeController();
  let reviewCount = 0;
  const errors = [];
  const harness = await createHarness(t, {
    notice,
    brokerRequest: () => 'rejected',
    reviewer: {
      async review() {
        reviewCount += 1;
        return reviewCount === 1
          ? { decision: 'allow', sensitive: false, confidence: 0.95, categories: [], reason: '公开资料' }
          : { decision: 'approve', sensitive: true, confidence: 0.9, categories: ['内部财务'], reason: '需要管理员审批' };
      },
    },
    behavior: async ({ tools, finish }) => {
      const first = await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'report.md' });
      assert.equal(first.queued, true);
      try {
        await tools.get(ATTACHMENT_TOOL_NAME).execute({ path: 'budget.md' });
      } catch (error) {
        errors.push(error.message);
      }
      finish('已发送');
    },
  });
  await writeFile(path.join(harness.workspace, 'report.md'), '# 周报\n公开内容');
  await writeFile(path.join(harness.workspace, 'budget.md'), '# 预算\n内部财务明细');
  const result = await harness.runAction({ triggerers: GUEST });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /管理员未批准发送该附件/);
  assert.equal(notice.opens.length, 2);
  const firstKey = notice.opens[0].result.noticeKey;
  const secondKey = notice.opens[1].result.noticeKey;
  assert.notEqual(firstKey, secondKey);
  assert.deepEqual(notice.updates.map((item) => [item.noticeKey, item.status]), [[firstKey, 'passed'], [secondKey, 'approval']]);
  assert.equal(notice.fails.length, 1);
  assert.equal(notice.fails[0].noticeKey, secondKey);
  assert.equal(notice.fails[0].index, 1);
  assert.match(notice.fails[0].card.body.elements[0].content, /附件未发送/);
  assert.equal(notice.platformUpdates.length, 3);
  const before = notice.platformUpdates.length;
  const again = await notice.fail({ noticeKey: secondKey, index: 1, fileName: 'budget.md', card: notice.fails[0].card });
  assert.equal(again, false);
  assert.equal(notice.platformUpdates.length, before);
  assert.equal(result.attachments.length, 1);
  assert.equal(result.attachments[0].noticeKey, firstKey);
  assert.equal(harness.gateway.calls.length, 0);
  await cleanupAttachments(result);
});

test('run failure closes queued attachment notices via fail and pipeline double cleanup is idempotent', async (t) => {
  const notice = createNoticeController();
  const harness = await createHarness(t, {
    notice,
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
  await assert.rejects(() => harness.runAction({ triggerers: GUEST }), /模型回合失败/);
  assert.equal(notice.opens.length, 1);
  assert.deepEqual(notice.updates.map((item) => item.status), ['passed']);
  assert.equal(notice.fails.length, 1);
  assert.equal(notice.fails[0].noticeKey, notice.opens[0].result.noticeKey);
  assert.equal(notice.fails[0].index, 0);
  assert.match(notice.fails[0].card.body.elements[0].content, /附件未发送/);
  assert.equal(notice.platformUpdates.length, 2);
  const before = notice.platformUpdates.length;
  const again = await notice.fail({
    noticeKey: notice.fails[0].noticeKey,
    index: 0,
    fileName: 'report.md',
    card: notice.fails[0].card,
  });
  assert.equal(again, false);
  assert.equal(notice.platformUpdates.length, before);
  assert.equal(harness.gateway.calls.length, 0);
});
