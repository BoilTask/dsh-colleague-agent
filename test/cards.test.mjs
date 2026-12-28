import assert from 'node:assert/strict';
import test from 'node:test';
import {
  THINKING_TEXT,
  FAILURE_TEXT,
  CANCELLED_TEXT,
  buildAnswerCard,
  buildCancelledCard,
  buildFailureCard,
  buildThinkingCard,
  buildProgressCard,
  buildFinalCard,
  buildApprovalCard,
  ProgressState,
} from '../src/host/cards.js';

test('reply cards are shared schema 2.0 cards with markdown content', () => {
  const thinking = buildThinkingCard({ label: '小同' });
  assert.equal(thinking.schema, '2.0');
  assert.equal(thinking.config.update_multi, true);
  assert.equal(thinking.header.title.content, '小同');
  assert.equal(thinking.header.title.tag, 'plain_text');
  assert.deepEqual(thinking.body.elements, [{ tag: 'markdown', content: THINKING_TEXT }]);
  assert.equal(buildFailureCard({ label: '小同' }).body.elements[0].content, FAILURE_TEXT);
  assert.equal(buildCancelledCard({ label: '小同' }).body.elements[0].content, CANCELLED_TEXT);
});

test('answer cards keep markdown but neutralize mention tags from model output', () => {
  const card = buildAnswerCard({ label: '小同', text: '**结论**\n<at id=all></at> 已完成' });
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.body.elements[0].content.includes('<at'), false);
  assert.equal(card.body.elements[0].content.includes('**结论**'), true);
  assert.equal(card.body.elements[0].content.includes('＜at id=all>'), true);
  assert.equal(buildAnswerCard({ label: '   ', text: 'x' }).header.title.content, 'AI 同事');
  assert.equal(buildAnswerCard({ label: '小同', text: '   ' }).body.elements[0].content, '…');
});

test('card titles normalize whitespace and cap the DSH session title at 60 characters', () => {
  const card = buildAnswerCard({ label: '  标题\n换行  第二行  ', text: 'x' });
  assert.equal(card.header.title.content, '标题 换行 第二行');
  assert.equal(buildAnswerCard({ label: '甲'.repeat(80), text: 'x' }).header.title.content.length, 60);
});

test('ProgressState streams text, tracks tool steps and reflects waiting states', () => {
  const state = new ProgressState({ label: '小同' });
  assert.equal(state.status, 'thinking');
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'text-delta', delta: '先查一下' });
  assert.equal(state.currentText, '先查一下');
  assert.equal(state.status, 'answering');
  const streaming = buildProgressCard({ label: '小同', state });
  assert.equal(streaming.body.elements[0].content, '**正在整理回答…**');
  assert.equal(streaming.body.elements.at(-1).content, '先查一下');

  state.apply({ type: 'assistant-message', text: '先查一下', hasToolCalls: true });
  assert.equal(state.currentText, '');
  assert.deepEqual(state.notes, ['先查一下']);
  state.apply({ type: 'tool-call', callId: 'call_1', name: 'search_messages' });
  assert.equal(state.status, 'tool');
  const toolCard = buildProgressCard({ label: '小同', state });
  assert.match(toolCard.body.elements[0].content, /正在调用工具/);
  assert.equal(toolCard.body.elements.some((element) => /search_messages.*进行中/.test(element.content)), true);
  state.apply({ type: 'paused', id: 'pause-1' });
  assert.equal(state.status, 'waiting-approval');
  assert.match(buildProgressCard({ label: '小同', state }).body.elements[0].content, /等待审批或确认/);
  state.apply({ type: 'resumed', id: 'pause-1' });
  assert.equal(state.status, 'tool');
  state.apply({ type: 'tool-result', callId: 'call_1', isError: false });
  assert.equal(state.steps[0].status, 'done');
  assert.equal(state.status, 'thinking');

  state.apply({ type: 'tool-call', callId: 'call_2', name: 'run_command' });
  state.apply({ type: 'tool-result', callId: 'call_2', isError: true });
  assert.equal(state.steps[1].status, 'failed');

  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'text-delta', delta: '最终结论' });
  state.apply({ type: 'assistant-message', text: '最终结论', hasToolCalls: false });
  state.apply({ type: 'turn-end', reason: 'completed' });
  assert.equal(state.status, 'finalizing');
  const final = buildFinalCard({ label: '小同', state, text: '最终结论' });
  assert.equal(final.body.elements.some((element) => /search_messages.*完成/.test(element.content)), true);
  assert.equal(final.body.elements.some((element) => /run_command.*失败/.test(element.content)), true);
  assert.equal(final.body.elements.at(-1).content, '最终结论');
  assert.equal(final.body.elements.some((element) => /正在思考|正在整理回答/.test(element.content)), false);
});

test('progress cards truncate very long streaming text and cap process rows', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'text-delta', delta: '甲'.repeat(4000) });
  const card = buildProgressCard({ label: '小同', state });
  assert.match(card.body.elements.at(-1).content, /内容较长，完成后继续发送/);
  assert.ok(card.body.elements.at(-1).content.length < 3700);
  for (let index = 0; index < 10; index += 1) {
    state.apply({ type: 'tool-call', callId: `c${index}`, name: `tool_${index}` });
    state.apply({ type: 'tool-result', callId: `c${index}`, isError: false });
  }
  const withTools = buildProgressCard({ label: '小同', state });
  assert.match(withTools.body.elements[1].content, /另有 4 步已省略/);
  assert.equal((withTools.body.elements[1].content.match(/工具 `/g) ?? []).length, 6);
});

test('approval cards show the real action, approval code and callback buttons, and decided cards drop buttons', () => {
  const pending = buildApprovalCard({
    label: '小同',
    requester: 'Alice',
    toolName: 'pwsh',
    summary: '命令：npm test',
    reason: '运行命令',
    code: 'AB12CD',
    expiresAt: Date.UTC(2026, 0, 1, 12, 0, 0),
    status: 'pending',
    approvalId: 'approval-1',
  });
  assert.equal(pending.schema, '2.0');
  assert.equal(pending.config.update_multi, true);
  assert.equal(pending.header.template, 'orange');
  const text = pending.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(text, /小同/);
  assert.match(text, /Alice/);
  assert.match(text, /npm test/);
  assert.match(text, /AB12CD/);
  assert.match(text, /批准 AB12CD 或 拒绝 AB12CD/);
  const buttons = pending.body.elements.filter((element) => element.tag === 'button');
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons[0].behaviors[0].value, { action: 'approve_tool', approvalId: 'approval-1', decision: 'allow' });
  assert.deepEqual(buttons[1].behaviors[0].value, { action: 'deny_tool', approvalId: 'approval-1', decision: 'deny' });
  assert.equal(buttons[0].behaviors[0].type, 'callback');

  const approved = buildApprovalCard({
    label: '小同', requester: 'Alice', toolName: 'pwsh', summary: '命令：npm test',
    code: 'AB12CD', expiresAt: 0, status: 'approved', decidedBy: 'ou_approver', approvalId: 'approval-1',
  });
  assert.equal(approved.header.template, 'green');
  assert.equal(approved.body.elements.some((element) => element.tag === 'button'), false);
  assert.match(approved.body.elements.map((element) => element.content ?? '').join('\n'), /已批准（仅本次有效）/);
  assert.match(approved.body.elements.map((element) => element.content ?? '').join('\n'), /ou_approver/);
  const rejected = buildApprovalCard({ label: '小同', status: 'rejected', decidedBy: 'ou_approver' });
  assert.equal(rejected.header.template, 'red');
  assert.equal(rejected.body.elements.some((element) => element.tag === 'button'), false);
  const expired = buildApprovalCard({ label: '小同', status: 'expired' });
  assert.equal(expired.header.template, 'grey');
  assert.match(expired.body.elements.map((element) => element.content ?? '').join('\n'), /已过期，未执行/);
});

test('workspace switch progress marks the switch tool done and shows the new workspace note', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'tool-call', callId: 'switch-1', name: 'switch_workspace' });
  state.apply({ type: 'workspace-switch', workspaceId: 'ws-other', title: 'Other', cwd: 'C:\\Other\\sub', reason: '更合适的项目' });
  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'text-delta', delta: '已在 Other 继续处理。' });
  assert.equal(state.steps.find((step) => step.name === 'switch_workspace').status, 'done');
  assert.match(state.notes.at(-1), /已切换到工作区「Other」/);
  assert.match(state.notes.at(-1), /C:\\Other\\sub/);
  const card = buildProgressCard({ label: '小同', state });
  const text = card.body.elements.map((element) => element.content ?? '').join('\n');
  assert.match(text, /已切换到工作区「Other」/);
  assert.match(text, /已在 Other 继续处理。/);
});

test('progress state tracks DSH session titles and resets them on workspace switch', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'session-title', title: '  排查\n部署  ' });
  assert.equal(state.sessionTitle, '排查 部署');
  state.apply({ type: 'workspace-switch', workspaceId: 'ws-other', title: 'Other', cwd: 'C:\\Other' });
  assert.equal(state.sessionTitle, '');
  state.apply({ type: 'session-title', title: '新工作区任务' });
  assert.equal(state.sessionTitle, '新工作区任务');
  state.apply({ type: 'session-title', title: '   ' });
  assert.equal(state.sessionTitle, '');
});
