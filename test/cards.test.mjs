import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  THINKING_TEXT,
  QUEUED_TEXT,
  FAILURE_TEXT,
  CANCELLED_TEXT,
  INTERRUPTED_TEXT,
  INTERRUPTED_BY_USER_TEXT,
  MERGED_TEXT,
  SILENT_TEXT,
  buildAnswerCard,
  buildCancelledCard,
  buildMergedCard,
  buildSilentCard,
  buildInterruptedCard,
  buildInterruptedByUserCard,
  buildFailureCard,
  buildThinkingCard,
  buildQueuedCard,
  buildProgressCard,
  buildFinalCard,
  buildContinuationCard,
  buildCardKitThinkingCard,
  buildCardKitQueuedCard,
  buildCardKitProgressCard,
  buildApprovalCard,
  buildAttachmentReviewCard,
  CARD_NOOP_ACTION,
  ProgressState,
  sanitizeCardTitle,
} from '../src/host/cards.js';

function cardText(card) {
  const parts = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== 'object') return;
    if (typeof node.content === 'string') parts.push(node.content);
    if (node.header) visit(node.header);
    if (node.body) visit(node.body);
    if (node.elements) visit(node.elements);
  };
  visit(card.header);
  visit(card.body);
  return parts.join('\n');
}

function displayWidth(text) {
  let width = 0;
  for (const ch of Array.from(String(text ?? ''))) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0xffff || /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(ch) ? 2 : 1;
  }
  return width;
}

function elementText(element) {
  if (!element) return '';
  const parts = [];
  if (typeof element.content === 'string') parts.push(element.content);
  if (element.text && typeof element.text.content === 'string') parts.push(element.text.content);
  if (Array.isArray(element.elements)) for (const child of element.elements) parts.push(elementText(child));
  if (Array.isArray(element.columns)) for (const child of element.columns) parts.push(elementText(child));
  return parts.join('\n');
}

function stepRows(panel) {
  return panel.elements.filter((element) => element.tag === 'column_set');
}

function stepRowText(row) {
  const content = row.columns[0].elements;
  const nested = content.find((element) => element.tag === 'column_set');
  const number = nested.columns[0].elements[0].elements[0].text.content;
  const pill = nested.columns[1].elements[0];
  const action = pill.elements[0].text.content;
  const target = content.filter((element) => element.tag === 'markdown').map((element) => element.content).join(' ');
  return [number, action, target].filter((part) => part !== '').join(' ');
}

function stepsText(panel) {
  return panel.elements.map((element) => (element.tag === 'markdown' ? element.content : stepRowText(element))).join('\n');
}

function performanceTiles(panel) {
  const tiles = [];
  for (const element of panel.elements) {
    if (element.tag !== 'column_set') continue;
    for (const column of element.columns) {
      const container = column.elements[0];
      const texts = container.elements.map((item) => item.text?.content ?? '');
      tiles.push({ label: texts[0], value: texts[1] });
    }
  }
  return tiles;
}

function countCardElements(node) {
  if (!node || typeof node !== 'object') return 0;
  if (Array.isArray(node)) return node.reduce((sum, item) => sum + countCardElements(item), 0);
  let count = typeof node.tag === 'string' ? 1 : 0;
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') count += countCardElements(value);
  }
  return count;
}

function processPanel(card) {
  return card.body.elements.find((element) => element.element_id === 'process_panel') ?? null;
}

function thinkingPanel(card) {
  return panelById(card, 'notes_panel');
}

function findPanel(node, elementId) {
  if (!node || typeof node !== 'object') return null;
  if (node.tag === 'collapsible_panel' && node.element_id === elementId) return node;
  for (const child of Array.isArray(node.elements) ? node.elements : []) {
    const found = findPanel(child, elementId);
    if (found) return found;
  }
  return null;
}

function panelById(card, elementId) {
  return findPanel(card.body, elementId);
}

test('reply cards are shared schema 2.0 cards with markdown content', () => {
  const thinking = buildThinkingCard({ label: '小同' });
  assert.equal(thinking.schema, '2.0');
  assert.equal(thinking.config.update_multi, true);
  assert.equal(thinking.header.title.content, '小同');
  assert.equal(thinking.header.title.tag, 'plain_text');
  assert.equal(thinking.header.subtitle.content, '正在处理');
  assert.equal(thinking.header.template, 'wathet');
  assert.equal(THINKING_TEXT, '正在处理…');
  assert.deepEqual(thinking.body.elements, [
    { tag: 'markdown', content: `**${THINKING_TEXT}**` },
    { tag: 'markdown', content: "<font color='grey'>正在理解问题，规划下一步…</font>" },
    { tag: 'markdown', content: "<font color='grey'>已用时 0 秒</font>" },
  ]);
  const failure = buildFailureCard({ label: '小同' });
  assert.equal(failure.header.template, 'red');
  assert.equal(failure.body.elements[0].content, FAILURE_TEXT);
  const cancelled = buildCancelledCard({ label: '小同' });
  assert.equal(cancelled.header.template, 'grey');
  assert.equal(cancelled.body.elements[0].content, CANCELLED_TEXT);
  const interrupted = buildInterruptedCard({ label: '小同' });
  assert.equal(interrupted.header.template, 'orange');
  assert.equal(interrupted.body.elements[0].content, INTERRUPTED_TEXT);
  assert.match(INTERRUPTED_TEXT, /重载或服务重启/);
  assert.notEqual(INTERRUPTED_TEXT, CANCELLED_TEXT);
  const interruptedByUser = buildInterruptedByUserCard({ label: '小同' });
  assert.equal(interruptedByUser.header.template, 'orange');
  assert.equal(interruptedByUser.body.elements[0].content, INTERRUPTED_BY_USER_TEXT);
  assert.match(INTERRUPTED_BY_USER_TEXT, /按你的要求中断这次回复/);
  assert.notEqual(INTERRUPTED_BY_USER_TEXT, CANCELLED_TEXT);
  assert.notEqual(INTERRUPTED_BY_USER_TEXT, INTERRUPTED_TEXT);
});

test('queued cards show queue state and hint in PATCH and CardKit variants', () => {
  const patch = buildQueuedCard({ label: '小同', hint: '前面还有 1 条回复，轮到后自动开始' });
  assert.equal(patch.schema, '2.0');
  assert.equal(patch.header.subtitle.content, QUEUED_TEXT);
  assert.equal(patch.header.template, 'wathet');
  assert.equal(QUEUED_TEXT, '已排队');
  assert.equal(patch.body.elements[0].content, "**已排队**\n<font color='grey'>前面还有 1 条回复，轮到后自动开始</font>");

  const plain = buildQueuedCard({ label: '小同' });
  assert.equal(plain.body.elements[0].content, '**已排队**');

  const kit = buildCardKitQueuedCard({ label: '小同', hint: '等待发送间隔约 30 秒，随后自动开始' });
  assert.equal(kit.header.subtitle.content, '已排队');
  assert.equal(kit.config.streaming_mode, true);
  assert.equal(kit.body.elements[0].element_id, 'status');
  assert.match(kit.body.elements[0].content, /等待发送间隔约 30 秒/);
  assert.equal(JSON.stringify(buildQueuedCard({ label: '小同', hint: '<at id=ou_x></at>' })).includes('<at '), false);

  const timed = buildQueuedCard({ label: '小同', hint: '前面还有 1 条回复，轮到后自动开始', elapsedMs: 12500 });
  assert.equal(
    timed.body.elements[0].content,
    "**已排队**\n<font color='grey'>前面还有 1 条回复，轮到后自动开始</font>\n<font color='grey'>已用时 12 秒</font>",
  );
  const kitTimed = buildCardKitQueuedCard({ label: '小同', hint: '轮到后自动开始', elapsedMs: 65000 });
  assert.match(kitTimed.body.elements[0].content, /已用时 1 分 5 秒/);
});

test('answer cards keep markdown but neutralize mention tags from model output', () => {
  const card = buildAnswerCard({ label: '小同', text: '**结论**\n<at id=all></at> 已完成' });
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.body.elements[0].content.includes('<at'), false);
  assert.equal(card.body.elements[0].content.includes('**结论**'), true);
  assert.equal(card.body.elements[0].content.includes('＜at id=all>'), true);
  const validated = buildAnswerCard({ label: '小同', text: '<at id=ou_alice></at> 收到' });
  assert.equal(validated.body.elements[0].content, '<at id=ou_alice></at> 收到');
  assert.equal(buildAnswerCard({ label: '   ', text: 'x' }).header.title.content, 'AI 同事');
  assert.equal(buildAnswerCard({ label: '小同', text: '   ' }).body.elements[0].content, '…');
  const titled = buildAnswerCard({ label: '排查部署', text: 'x', colleagueLabel: '小同' });
  assert.equal(titled.header.subtitle.content, '小同');
  assert.equal(buildAnswerCard({ label: '小同', text: 'x', colleagueLabel: '小同' }).header.subtitle, undefined);
});

test('card titles normalize whitespace and cap the DSH session title at 60 characters', () => {
  const card = buildAnswerCard({ label: '  标题\n换行  第二行  ', text: 'x' });
  assert.equal(card.header.title.content, '标题 换行 第二行');
  assert.equal(buildAnswerCard({ label: '甲'.repeat(80), text: 'x' }).header.title.content.length, 60);
  const longSubtitle = buildAnswerCard({ label: '排查部署', text: 'x', colleagueLabel: `  小同\n${'乙'.repeat(90)}  ` });
  assert.equal(longSubtitle.header.subtitle.content.length, 80);
  assert.equal(longSubtitle.header.subtitle.content.startsWith('小同 乙'), true);
});

test('ProgressState streams text, tracks tool steps and reflects waiting states', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  assert.equal(state.status, 'thinking');
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'text-delta', delta: '先查一下' });
  assert.equal(state.currentText, '先查一下');
  assert.equal(state.status, 'answering');
  const streaming = buildProgressCard({ label: '小同', state });
  assert.equal(streaming.header.subtitle, undefined);
  assert.equal(streaming.header.template, 'wathet');
  assert.match(streaming.body.elements[0].content, /^\*\*正在整理回答·\*\*<font color='grey'>··<\/font>$/);
  assert.equal(streaming.body.elements[1].content, "<font color='grey'>正在组织回答…</font>");
  assert.equal(streaming.body.elements[2].content, "<font color='grey'>已用时 0 秒</font>");
  assert.equal(streaming.body.elements.at(-1).content, '先查一下');

  state.apply({ type: 'assistant-message', text: '先查一下', hasToolCalls: true });
  assert.equal(state.currentText, '');
  assert.deepEqual(state.notes, []);
  assert.deepEqual(state.progressNotes, [{ step: 1, text: '先查一下', draft: false }]);
  clock += 1600;
  const withProcess = buildProgressCard({ label: '小同', state });
  assert.equal(cardText(withProcess).includes('先查一下'), true);
  assert.equal(processPanel(withProcess).expanded, false);
  const thinking = thinkingPanel(withProcess);
  assert.equal(thinking.tag, 'collapsible_panel');
  assert.equal(thinking.expanded, false);
  assert.equal(thinking.header.icon_position, 'follow_text');
  assert.match(thinking.header.title.content, /思考过程/);
  assert.match(thinking.header.title.content, /1 条/);
  assert.match(thinking.elements[0].content, /先查一下/);
  assert.equal(withProcess.body.elements.at(-1).content, "<font color='grey'>最近说明：先查一下</font>");
  state.apply({ type: 'tool-call', callId: 'call_1', name: 'grep', arguments: JSON.stringify({ pattern: '部署' }) });
  assert.equal(state.status, 'tool');
  clock += 1600;
  const toolCard = buildProgressCard({ label: '小同', state });
  assert.equal(toolCard.header.template, 'wathet');
  const panel = processPanel(toolCard);
  assert.equal(panel.tag, 'collapsible_panel');
  assert.equal(panel.expanded, false);
  assert.match(panel.header.title.content, /执行过程/);
  assert.match(panel.header.title.content, /1 步进行中/);
  assert.equal(panelById(toolCard, 'steps_panel').expanded, false);
  assert.equal(
    stepRowText(stepRows(panelById(toolCard, 'steps_panel'))[0]),
    "1 搜索文件内容 `部署` · **进行中**",
  );
  const toolIds = toolCard.body.elements.map((element) => element.element_id);
  assert.ok(toolCard.body.elements.some((element) => element.tag === 'markdown' && element.content.includes('正在搜索文件内容')));
  assert.equal(toolIds.includes('thinking_panel'), false);
  assert.equal(toolIds[0], 'process_panel');
  assert.equal(toolCard.body.elements[2].content, '`部署`');
  assert.match(toolCard.body.elements.find((element) => element.tag === 'markdown' && element.content.includes('正在搜索文件内容')).content, /正在搜索文件内容·/);
  state.apply({ type: 'paused', id: 'pause-1' });
  assert.equal(state.status, 'waiting-approval');
  const waiting = buildProgressCard({ label: '小同', state });
  assert.equal(waiting.header.template, 'orange');
  assert.equal(waiting.header.subtitle, undefined);
  assert.match(waiting.body.elements.find((element) => element.tag === 'markdown' && element.content.includes('等待你的审批')).content, /等待你的审批·/);
  assert.equal(waiting.body.elements[2].content, '`部署`');
  state.apply({ type: 'resumed', id: 'pause-1' });
  assert.equal(state.status, 'tool');
  assert.match(buildProgressCard({ label: '小同', state }).body.elements[1].content, /正在搜索文件内容/);
  state.apply({ type: 'tool-result', callId: 'call_1', isError: false });
  assert.equal(state.steps[0].status, 'done');
  assert.equal(state.status, 'thinking');
  clock += 1600;
  assert.match(
    buildProgressCard({ label: '小同', state }).body.elements[1].content,
    /正在处理·/,
  );

  state.apply({ type: 'tool-call', callId: 'call_2', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) });
  state.apply({ type: 'tool-result', callId: 'call_2', isError: true });
  assert.equal(state.steps[1].status, 'failed');

  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'text-delta', delta: '最终结论' });
  state.apply({ type: 'assistant-message', text: '最终结论', hasToolCalls: false });
  clock += 12000;
  state.apply({ type: 'turn-end', reason: 'completed' });
  assert.equal(state.status, 'finalizing');
  const final = buildFinalCard({ label: '小同', state, text: '最终结论' });
  assert.equal(final.header.template, 'blue');
  const finalPanel = processPanel(final);
  assert.equal(finalPanel.tag, 'collapsible_panel');
  assert.equal(finalPanel.expanded, false);
  assert.equal(finalPanel.border, undefined);
  assert.equal(finalPanel.padding, undefined);
  assert.match(finalPanel.header.title.content, /1 步已完成/);
  assert.match(finalPanel.header.title.content, /1 步未成功/);
  assert.match(finalPanel.header.title.content, /用时 16 秒/);
  assert.equal(finalPanel.elements.map((element) => element.element_id).join(','), 'steps_panel,notes_panel');
  const finalSteps = panelById(final, 'steps_panel');
  assert.match(finalSteps.header.title.content, /工具步骤.*1 步已完成.*1 步未成功/);
  assert.equal(finalSteps.expanded, false);
  assert.match(stepsText(finalSteps), /^1 搜索文件内容 `部署`$/m);
  assert.match(stepsText(finalSteps), /^2 运行命令 `npm test` · <font color='red'>失败<\/font>$/m);
  assert.equal(final.body.elements.at(-1).content, '最终结论');
  assert.equal(final.body.elements[0].tag, 'collapsible_panel');
  assert.equal(final.body.elements.some((element) => /正在处理|正在整理回答|等待你的审批/.test(element.content ?? '')), false);
  assert.equal(final.body.elements.some((element) => element.element_id === 'thinking_panel'), false);
  assert.equal(cardText(final).includes('先查一下'), true);
  assert.match(finalPanel.header.title.content, /思考 1 条/);
});

test('progress status line animates dots and shows elapsed time', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  const firstCard = buildProgressCard({ label: '小同', state });
  const first = firstCard.body.elements[0].content;
  assert.match(first, /^\*\*正在处理·\*\*<font color='grey'>··<\/font>$/);
  assert.equal(firstCard.body.elements[1].content, "<font color='grey'>正在理解问题，规划下一步…</font>");
  assert.equal(firstCard.body.elements[2].content, "<font color='grey'>已用时 0 秒</font>");
  clock += 700;
  const second = buildProgressCard({ label: '小同', state }).body.elements[0].content;
  assert.match(second, /^\*\*正在处理··\*\*<font color='grey'>·<\/font>$/);
  assert.notEqual(first, second);
  clock += 1000;
  const thirdCard = buildProgressCard({ label: '小同', state });
  assert.match(thirdCard.body.elements[0].content, /^\*\*正在处理···\*\*$/);
  assert.equal(thirdCard.body.elements[2].content, "<font color='grey'>已用时 1 秒</font>");
});

test('status line animation keeps the command target position fixed', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) });
  const cards = [];
  for (const offset of [0, 700, 1400]) {
    clock = 1000 + offset;
    const card = buildProgressCard({ label: '小同', state });
    cards.push(card.body.elements.slice(-3).map((element) => element.content));
  }
  assert.equal(new Set(cards.map((parts) => parts.length)).size, 1);
  assert.equal(new Set(cards.map((parts) => parts[1])).size, 1);
  assert.equal(cards[0][1], '`npm test`');
  assert.ok(cards.every((parts) => {
    const action = parts[0].replace(/<[^>]+>/g, '').replace(/\*\*/g, '');
    const meta = parts[2].replace(/<[^>]+>/g, '');
    return action === '正在运行命令···' && /^已用时 [01] 秒$/.test(meta);
  }));
});

test('skill tool calls show the concrete skill name instead of a bare tool name', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'skill', arguments: JSON.stringify({ name: 'coding-standards' }) });
  const running = buildProgressCard({ label: '小同', state });
  assert.equal(
    stepRowText(stepRows(panelById(running, 'steps_panel'))[0]),
    "1 加载技能 <text_tag color='wathet'>coding-standards</text_tag> · **进行中**",
  );
  assert.equal(cardText(running).includes('工具 `skill`'), false);
  assert.match(cardText(running), /正在加载技能/);
  assert.equal(running.header.subtitle, undefined);
  state.apply({ type: 'tool-result', callId: 'c1', isError: false });
  state.apply({ type: 'turn-end', reason: 'completed' });
  const final = buildFinalCard({ label: '小同', state, text: '完成' });
  assert.match(stepsText(panelById(final, 'steps_panel')), /^1 加载技能 <text_tag color='wathet'>coding-standards<\/text_tag>$/m);
});

test('status area puts action, target detail and progress meta on separate lines', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: '部署' }) });
  const searching = buildProgressCard({ label: '小同', state }).body.elements
    .find((element) => element.tag === 'markdown' && element.content.includes('正在搜索文件内容')).content;
  assert.equal(searching, "**正在搜索文件内容·**<font color='grey'>··</font>");
  const searchingCard = buildProgressCard({ label: '小同', state });
  const searchingStatus = searchingCard.body.elements.slice(-3);
  assert.equal(searchingStatus[0].content, "**正在搜索文件内容·**<font color='grey'>··</font>");
  assert.equal(searchingStatus[1].content, '`部署`');
  assert.equal(searchingStatus[2].content, "<font color='grey'>已用时 0 秒</font>");
  state.apply({ type: 'tool-result', callId: 'c1', isError: false });
  state.apply({ type: 'tool-call', callId: 'c2', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) });
  clock += 2000;
  const runningCard = buildProgressCard({ label: '小同', state });
  const runningStatus = runningCard.body.elements.slice(-3);
  assert.equal(runningStatus[0].content, '**正在运行命令···**');
  assert.equal(runningStatus[1].content, '`npm test`');
  assert.equal(runningStatus[2].content, "<font color='grey'>已完成 1 步 · 已用时 2 秒</font>");
  state.apply({ type: 'tool-result', callId: 'c2', isError: false });
  state.apply({
    type: 'tool-call',
    callId: 'c3',
    name: 'pwsh',
    arguments: JSON.stringify({
      description: 'Check which files recent feature commits touched',
      command: 'git show --stat',
    }),
  });
  clock += 1600;
  const describedCard = buildProgressCard({ label: '小同', state });
  const describedStatus = describedCard.body.elements.slice(-3);
  assert.equal(describedStatus[0].content, '**正在运行命令···**');
  assert.equal(describedStatus[1].content, '`Check which files recent feature commits touched`');
  assert.equal(describedStatus[2].content, "<font color='grey'>已完成 2 步 · 已用时 3 秒</font>");
  const thinking = new ProgressState({ label: '小同', now: () => clock });
  const thinkingCard = buildProgressCard({ label: '小同', state: thinking });
  assert.equal(thinkingCard.body.elements[0].content, "**正在处理·**<font color='grey'>··</font>");
  assert.equal(thinkingCard.body.elements[1].content, "<font color='grey'>正在理解问题，规划下一步…</font>");
  assert.equal(thinkingCard.body.elements[2].content, "<font color='grey'>已用时 0 秒</font>");
});

test('CardKit cards omit the answer element until visible answer text exists', () => {
  const thinking = buildCardKitThinkingCard({ label: '小同' });
  assert.equal(thinking.config.streaming_mode, true);
  assert.deepEqual(
    thinking.body.elements.map((element) => element.element_id),
    ['status', 'status_detail', 'status_meta'],
  );

  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: '部署' }) });
  const withoutText = buildCardKitProgressCard({ label: '小同', state });
  assert.deepEqual(
    withoutText.body.elements.map((element) => element.element_id),
    ['process_panel', 'status', 'status_detail', 'status_meta'],
  );
  assert.equal(withoutText.body.elements[1].content, "**正在搜索文件内容·**<font color='grey'>··</font>");
  assert.equal(withoutText.body.elements[2].content, '`部署`');
  assert.equal(withoutText.body.elements[3].content, "<font color='grey'>已用时 0 秒</font>");
  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'text-delta', delta: '正在排查' });
  clock += 1600;
  const withText = buildCardKitProgressCard({ label: '小同', state });
  assert.deepEqual(
    withText.body.elements.map((element) => element.element_id),
    ['process_panel', 'status', 'status_detail', 'status_meta', 'answer'],
  );
  assert.equal(withText.body.elements[2].content, "<font color='grey'>正在组织回答…</font>");
  assert.equal(withText.body.elements.at(-1).content, '正在排查');
  state.apply({ type: 'tool-call-streaming', turn: 1, step: 2 });
  clock += 1600;
  const folded = buildCardKitProgressCard({ label: '小同', state });
  assert.deepEqual(
    folded.body.elements.slice(0, 4).map((element) => element.element_id),
    ['process_panel', 'status', 'status_detail', 'status_meta'],
  );
  assert.equal(folded.body.elements.at(-1).tag, 'markdown');
  assert.match(folded.body.elements.at(-1).content, /最近说明：正在排查/);
  const foldedThinking = thinkingPanel(folded);
  assert.equal(foldedThinking.expanded, false);
  assert.match(foldedThinking.elements[0].content, /正在排查/);
});

test('in-progress cards keep one collapsed process entry and a fixed three-line status skeleton', () => {
  const state = new ProgressState({ label: '小同' });
  const ids = (card) => card.body.elements.map((element) => element.element_id ?? element.tag);
  const progressCard = () => buildCardKitProgressCard({ label: '小同', state });
  assert.deepEqual(ids(progressCard()), ['status', 'status_detail', 'status_meta']);

  state.apply({ type: 'tool-call', callId: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: '部署' }) });
  const withTool = progressCard();
  assert.deepEqual(ids(withTool), ['process_panel', 'status', 'status_detail', 'status_meta']);
  assert.equal(processPanel(withTool).expanded, false);
  assert.deepEqual(processPanel(withTool).elements.map((element) => element.element_id), ['steps_panel']);
  assert.equal(panelById(withTool, 'steps_panel').expanded, false);
  assert.match(processPanel(withTool).header.title.content, /1 步进行中/);

  state.apply({ type: 'subtask-start', id: 's1', name: 'reviewer', label: '审查改动' });
  const withSubtask = progressCard();
  assert.deepEqual(ids(withSubtask), ['process_panel', 'status', 'status_detail', 'status_meta']);
  assert.equal(panelById(withSubtask, 'subtasks_panel').expanded, false);
  assert.match(processPanel(withSubtask).header.title.content, /子任务 1 进行中/);

  state.apply({ type: 'subtask-end', id: 's1', status: 'completed' });
  const withSubtaskEnded = progressCard();
  assert.deepEqual(ids(withSubtaskEnded), ['process_panel', 'status', 'status_detail', 'status_meta']);
  assert.equal(panelById(withSubtaskEnded, 'subtasks_panel').expanded, false);
  assert.match(processPanel(withSubtaskEnded).header.title.content, /子任务 1 已结束/);

  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'text-delta', delta: '我核对一下。' });
  state.apply({ type: 'tool-call-streaming', turn: 1, step: 2 });
  const withNote = progressCard();
  assert.deepEqual(ids(withNote).slice(0, 4), ['process_panel', 'status', 'status_detail', 'status_meta']);
  assert.equal(panelById(withNote, 'notes_panel').expanded, false);
  assert.match(processPanel(withNote).header.title.content, /思考 1 条/);
});

test('fast tool changes hold the current status pair for the minimum display time and skip intermediate states', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  const statusParts = (card) => {
    const start = card.body.elements.findIndex((element) => (
      element.tag === 'markdown' && /^\*\*(正在|等待)/.test(element.content ?? '')
    ));
    return card.body.elements.slice(start, start + 3).map((element) => element.content);
  };
  state.apply({ type: 'tool-call', callId: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: '部署' }) });
  assert.match(statusParts(buildProgressCard({ label: '小同', state }))[0], /正在搜索文件内容/);
  assert.equal(statusParts(buildProgressCard({ label: '小同', state }))[1], '`部署`');

  clock = 1300;
  state.apply({ type: 'tool-result', callId: 'c1', isError: false });
  state.apply({ type: 'tool-call', callId: 'c2', name: 'pwsh', arguments: JSON.stringify({ description: '跑测试', command: 'npm test' }) });
  const held = statusParts(buildProgressCard({ label: '小同', state }));
  assert.match(held[0], /正在搜索文件内容/);
  assert.equal(held[1], '`部署`');

  clock = 1600;
  state.apply({ type: 'tool-result', callId: 'c2', isError: false });
  state.apply({ type: 'tool-call', callId: 'c3', name: 'read', arguments: JSON.stringify({ file_path: 'src/cards.js' }) });
  const stillHeld = statusParts(buildProgressCard({ label: '小同', state }));
  assert.match(stillHeld[0], /正在搜索文件内容/);
  assert.equal(stillHeld[1], '`部署`');

  clock = 2500;
  const latest = statusParts(buildProgressCard({ label: '小同', state }));
  assert.match(latest[0], /正在读取/);
  assert.equal(latest[1], '`cards.js`');
  assert.equal(latest[1].includes('npm test'), false);

  state.apply({ type: 'paused', id: 'pause-1' });
  const waiting = statusParts(buildProgressCard({ label: '小同', state }));
  assert.match(waiting[0], /等待你的审批/);
  assert.equal(waiting[1], '`cards.js`');
  state.apply({ type: 'resumed', id: 'pause-1' });
  const resumed = statusParts(buildProgressCard({ label: '小同', state }));
  assert.match(resumed[0], /正在读取/);
  assert.equal(resumed[1], '`cards.js`');
});

test('reasoning preview shows the latest sentence clipped to one line and stays out of process and final cards', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  const detailOf = (card) => card.body.elements.find((element) => (
    element.tag === 'markdown' && /^\*\*(正在|等待)/.test(element.content ?? '')
  )) && card.body.elements[card.body.elements.findIndex((element) => (
    element.tag === 'markdown' && /^\*\*(正在|等待)/.test(element.content ?? '')
  )) + 1].content;
  assert.equal(detailOf(buildProgressCard({ label: '小同', state })), "<font color='grey'>正在理解问题，规划下一步…</font>");

  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'reasoning-delta', delta: '先看' });
  clock += 1600;
  assert.equal(detailOf(buildProgressCard({ label: '小同', state })), "<font color='grey'>正在理解问题，规划下一步…</font>");

  state.apply({ type: 'reasoning-delta', delta: '一下卡片的结构。然后我确认一下工具标题的截断规则是否正确以及是否应该限制单行显示，并且检查<at id=ou_secret></at>和`code`这些内容' });
  clock += 1600;
  const thinking = buildProgressCard({ label: '小同', state });
  const preview = detailOf(thinking);
  assert.match(preview, /^<font color='grey'>思考：然后我确认一下工具标题的截断规则/);
  assert.equal(preview.includes('\n'), false);
  assert.match(preview, /…<\/font>$/);
  assert.equal(preview.includes('<at'), false);
  assert.equal(preview.includes('`code`'), false);
  assert.ok(displayWidth(preview.replace(/<[^>]+>/g, '')) <= 48);
  assert.equal(cardText(thinking).includes('先看'), false);
  assert.equal(state.progressNotes.length, 0);

  const final = buildFinalCard({ label: '小同', state, text: '最终回答' });
  assert.equal(cardText(final).includes('思考：'), false);
  assert.equal(cardText(final).includes('工具标题的截断规则'), false);
  assert.equal(processPanel(final), null);

  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  clock += 1600;
  assert.equal(detailOf(buildProgressCard({ label: '小同', state })), "<font color='grey'>正在理解问题，规划下一步…</font>");
});

test('status detail clamps long tool descriptions to one line while process rows keep the full summary', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({
    type: 'tool-call',
    callId: 'c1',
    name: 'pwsh',
    arguments: JSON.stringify({ description: '甲'.repeat(150), command: 'echo hi' }),
  });
  const card = buildProgressCard({ label: '小同', state });
  assert.equal(card.body.elements[2].content, `\`${'甲'.repeat(23)}…\``);
  const row = stepRowText(stepRows(panelById(card, 'steps_panel'))[0]);
  assert.equal(row, `1 运行命令 \`${'甲'.repeat(150)}\` · **进行中**`);

  state.apply({
    type: 'tool-call',
    callId: 'c2',
    name: 'pwsh',
    arguments: JSON.stringify({ description: '乙'.repeat(200), command: 'echo hi' }),
  });
  const capped = stepsText(panelById(buildProgressCard({ label: '小同', state }), 'steps_panel')).split('\n');
  assert.equal(capped[1], `2 运行命令 \`${'乙'.repeat(160)}…\` · **进行中**`);
});

test('recent process narration stays visible in a bounded excerpt after folding and is replaced by new text', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  const narration = `我先核对一下：${'查'.repeat(80)}`;
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'text-delta', delta: narration });
  assert.equal(buildProgressCard({ label: '小同', state }).body.elements.at(-1).content, narration);
  state.apply({ type: 'tool-call-streaming', turn: 1, step: 1 });
  clock += 1600;
  const folded = buildProgressCard({ label: '小同', state });
  const excerpt = folded.body.elements.at(-1).content;
  assert.match(excerpt, /^<font color='grey'>最近说明：我先核对一下：查/);
  assert.match(excerpt, /…<\/font>$/);
  assert.equal(panelById(folded, 'notes_panel').elements[0].content.includes('查'.repeat(80)), true);

  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  const beforeNewText = buildProgressCard({ label: '小同', state });
  assert.match(beforeNewText.body.elements.at(-1).content, /最近说明：/);
  state.apply({ type: 'text-delta', delta: '新的回答' });
  clock += 1600;
  const replaced = buildProgressCard({ label: '小同', state });
  assert.equal(replaced.body.elements.at(-1).content, '新的回答');
  assert.equal(cardText(replaced).includes('最近说明：'), false);
});

test('in-progress cards place a 16px transparent spinner before the status text only when an image key exists', () => {
  const state = new ProgressState({ label: '小同' });
  const thinking = buildCardKitThinkingCard({ label: '小同', spinnerImageKey: 'img_spinner' });
  const row = thinking.body.elements[0];
  assert.equal(row.tag, 'column_set');
  assert.equal(row.element_id, 'status_row');
  assert.equal(row.columns.length, 2);
  assert.equal(row.columns[0].width, 'auto');
  assert.equal(row.columns[1].width, 'weighted');
  const spinner = row.columns[0].elements[0];
  assert.equal(spinner.tag, 'img');
  assert.equal(spinner.element_id, 'spinner');
  assert.equal(spinner.img_key, 'img_spinner');
  assert.equal(spinner.size, '16px 16px');
  assert.equal(spinner.scale_type, 'crop_center');
  assert.equal(spinner.transparent, true);
  assert.equal(spinner.preview, false);
  assert.equal(row.columns[1].elements[0].element_id, 'status');
  assert.match(row.columns[1].elements[0].content, /正在处理/);

  const kitProgress = buildCardKitProgressCard({ label: '小同', state, spinnerImageKey: 'img_spinner' });
  const kitRow = kitProgress.body.elements[0];
  assert.equal(kitRow.tag, 'column_set');
  assert.equal(kitRow.columns[0].elements[0].img_key, 'img_spinner');
  assert.equal(kitRow.columns[0].elements[0].scale_type, 'crop_center');
  assert.equal(kitRow.columns[1].elements[0].element_id, 'status');
  const plainProgress = buildProgressCard({ label: '小同', state, spinnerImageKey: 'img_spinner' });
  const plainRow = plainProgress.body.elements[0];
  assert.ok(plainRow);
  assert.equal(plainRow.element_id, 'status_row');
  assert.equal(plainRow.columns[0].elements[0].img_key, 'img_spinner');
  assert.equal(plainRow.columns[1].elements[0].tag, 'markdown');
  const patchThinking = buildThinkingCard({ label: '小同', spinnerImageKey: 'img_spinner' });
  assert.equal(patchThinking.body.elements[0].tag, 'column_set');
  assert.equal(patchThinking.header.template, 'wathet');

  assert.equal(buildCardKitThinkingCard({ label: '小同' }).body.elements[0].tag, 'markdown');
  assert.equal(buildProgressCard({ label: '小同', state }).body.elements[0].tag, 'markdown');
  const final = buildFinalCard({ label: '小同', colleagueLabel: '小同', state, text: '完成' });
  assert.equal(JSON.stringify(final).includes('img_spinner'), false);
  assert.equal(JSON.stringify(final).includes('"tag":"img"'), false);
});

test('the bundled loading spinner is a high-resolution looping GIF sized for the 16px status slot', () => {
  const bytes = readFileSync(fileURLToPath(new URL('../assets/loading-spinner.gif', import.meta.url)));
  assert.equal(bytes.subarray(0, 6).toString('ascii'), 'GIF89a');
  assert.equal(bytes.readUInt16LE(6), 512);
  assert.equal(bytes.readUInt16LE(8), 512);
  assert.ok(bytes.length <= 512 * 1024, `loading-spinner.gif 过大：${bytes.length} 字节`);
  const netscape = bytes.indexOf(Buffer.from('NETSCAPE2.0'));
  assert.ok(netscape >= 0);
  assert.equal(bytes.readUInt16LE(netscape + 13), 0);
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  assert.ok(pkg.files.includes('assets'));
});

test('progress cards truncate very long streaming text and cap process rows', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'text-delta', delta: '甲'.repeat(4000) });
  const card = buildProgressCard({ label: '小同', state });
  assert.match(card.body.elements.at(-1).content, /内容较长，完成后继续发送/);
  assert.ok(card.body.elements.at(-1).content.length < 3700);
  for (let index = 0; index < 25; index += 1) {
    state.apply({ type: 'tool-call', callId: `c${index}`, name: 'read', arguments: JSON.stringify({ file_path: `src/file_${index}.js` }) });
    state.apply({ type: 'tool-result', callId: `c${index}`, isError: false });
  }
  const withTools = buildProgressCard({ label: '小同', state });
  const panel = processPanel(withTools);
  assert.match(panel.header.title.content, /25 步已完成/);
  const stepsPanel = panelById(withTools, 'steps_panel');
  const stepsContent = stepsText(stepsPanel);
  assert.equal(stepsPanel.elements[0].content, "<font color='grey'>另有 15 步已省略</font>");
  assert.equal(stepRows(stepsPanel).length, 10);
  assert.equal((stepsContent.match(/^\d+ /gm) ?? []).length, 10);
  assert.equal(stepsContent.includes('file_0.js'), false);
  assert.equal(stepsContent.includes('file_24.js'), true);
  assert.equal(stepsContent.includes('file_15.js'), true);
});

test('intermediate narration is folded into the thinking process instead of being discarded', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'text-delta', step: 1, delta: '我先查一下。' });
  assert.equal(buildProgressCard({ label: '小同', state }).body.elements.at(-1).content, '我先查一下。');
  state.apply({ type: 'tool-call-streaming', turn: 1, step: 1 });
  assert.equal(state.currentText, '');
  assert.deepEqual(state.progressNotes, [{ step: 1, text: '我先查一下。', draft: true }]);
  state.apply({ type: 'text-delta', step: 1, delta: '补充说明' });
  assert.equal(state.currentText, '');
  const card = buildProgressCard({ label: '小同', state });
  const thinking = thinkingPanel(card);
  assert.equal(thinking.expanded, false);
  assert.match(thinking.header.title.content, /思考过程/);
  assert.match(thinking.elements[0].content, /我先查一下/);
  assert.equal(cardText(card).includes('补充说明'), false);
  state.apply({ type: 'assistant-message', step: 1, text: '我先查一下。', hasToolCalls: true });
  assert.deepEqual(state.progressNotes, [{ step: 1, text: '我先查一下。', draft: false }]);
  state.apply({ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{"file_path":"a.js"}' });
  state.apply({ type: 'tool-result', callId: 'c1', isError: false });
  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'text-delta', step: 2, delta: '我先' });
  state.apply({ type: 'tool-call-streaming', turn: 1, step: 2 });
  state.apply({ type: 'assistant-message', step: 2, text: '我再确认一下配置。', hasToolCalls: true });
  assert.deepEqual(state.progressNotes.at(-1), { step: 2, text: '我再确认一下配置。', draft: false });
  assert.equal(state.progressNotes.length, 2);
  state.apply({ type: 'tool-call', callId: 'c2', name: 'grep', arguments: '{"pattern":"config"}' });
  state.apply({ type: 'tool-result', callId: 'c2', isError: false });
  state.apply({ type: 'assistant-start', turn: 1, step: 3 });
  state.apply({ type: 'text-delta', step: 3, delta: '最终回答' });
  assert.equal(state.currentText, '最终回答');
  const final = buildFinalCard({ label: '小同', state, text: '最终回答' });
  const finalPanel = processPanel(final);
  assert.equal(finalPanel.expanded, false);
  assert.deepEqual(
    finalPanel.elements.map((element) => element.element_id),
    ['steps_panel', 'notes_panel'],
  );
  assert.equal(panelById(final, 'steps_panel').expanded, false);
  assert.equal(panelById(final, 'notes_panel').expanded, false);
  assert.match(panelById(final, 'notes_panel').header.title.content, /思考过程.*2 条/);
  assert.match(finalPanel.header.title.content, /2 步已完成 · 思考 2 条/);
  assert.equal(cardText(final).includes('我先查一下'), true);
  assert.equal(cardText(final).includes('我再确认一下配置'), true);
  assert.equal(cardText(final).includes('补充说明'), false);
  assert.equal(final.body.elements.at(-1).content, '最终回答');
});

test('thinking process keeps a bounded recent excerpt and neutralizes mentions', () => {
  const state = new ProgressState({ label: '小同' });
  for (let index = 1; index <= 8; index += 1) {
    state.apply({ type: 'assistant-start', turn: 1, step: index });
    state.apply({
      type: 'assistant-message',
      step: index,
      text: `第 ${index} 步：${index === 8 ? '查'.repeat(400) : '核对进度'} <at id=ou_secret></at>`,
      hasToolCalls: true,
    });
    state.apply({ type: 'tool-call', callId: `c${index}`, name: 'read', arguments: '{"file_path":"a.js"}' });
    state.apply({ type: 'tool-result', callId: `c${index}`, isError: false });
  }
  const card = buildProgressCard({ label: '小同', state });
  const thinking = thinkingPanel(card);
  const content = thinking.elements[0].content;
  assert.match(thinking.header.title.content, /8 条/);
  assert.match(content, /另有 2 条较早的过程说明已省略/);
  assert.equal((content.match(/^- /gm) ?? []).length, 6);
  assert.equal(content.includes('第 2 步'), false);
  assert.equal(content.includes('第 3 步'), true);
  assert.equal(content.includes('第 8 步'), true);
  assert.equal(content.includes('＜at id=ou_secret>'), true);
  assert.equal(content.includes('<at id=ou_secret>'), false);
  assert.equal(content.includes('…'), true);
  const final = buildFinalCard({ label: '小同', state, text: '完成' });
  const notesPanel = panelById(final, 'notes_panel');
  assert.match(notesPanel.header.title.content, /思考过程/);
  const finalContent = notesPanel.elements[0].content;
  assert.match(finalContent, /另有 2 条较早的过程说明已省略/);

  const plain = new ProgressState({ label: '小同' });
  plain.apply({ type: 'assistant-start', turn: 1, step: 1 });
  plain.apply({ type: 'text-delta', step: 1, delta: '你好' });
  plain.apply({ type: 'assistant-message', step: 1, text: '你好', hasToolCalls: false });
  assert.equal(thinkingPanel(buildProgressCard({ label: '小同', state: plain })), null);
  assert.equal(processPanel(buildFinalCard({ label: '小同', state: plain, text: '你好' })), null);
});

test('tool steps use human action names with short, sanitized targets', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'tool-call', callId: 'a', name: 'read', arguments: JSON.stringify({ file_path: 'C:\\work\\secret-project\\src\\cards.js' }) });
  state.apply({ type: 'tool-call', callId: 'b', name: 'pwsh', arguments: JSON.stringify({ command: 'curl -H "Authorization: Bearer abcdef123456789" https://example.com/very/long/path --token=sk-1234567890' }) });
  state.apply({ type: 'tool-call', callId: 'c', name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/a.js\n@@\n*** Update File: src/b.js\n*** End Patch' }) });
  state.apply({ type: 'tool-call', callId: 'd', name: 'unknown_tool', arguments: '{"x":1}' });
  state.apply({ type: 'tool-call', callId: 'e', name: 'grep', arguments: 'not json' });
  const card = buildProgressCard({ label: '小同', state });
  const text = stepsText(panelById(card, 'steps_panel'));
  assert.match(text, /1 读取 `cards\.js`/);
  assert.equal(text.includes('secret-project'), false);
  assert.match(text, /运行命令 `/);
  assert.equal(text.includes('abcdef123456789'), false);
  assert.equal(text.includes('sk-1234567890'), false);
  assert.match(text, /编辑 `a\.js` 等 2 个文件/);
  assert.match(text, /unknown_tool/);
  assert.match(text, /5 搜索文件内容 `not json` · \*\*进行中\*\*/);
  assert.equal(state.steps.find((step) => step.callId === 'a').known, true);
  assert.equal(state.steps.find((step) => step.callId === 'd').known, false);
});

test('command tool steps prefer the generated description and fall back to the raw command', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({
    type: 'tool-call',
    callId: 'a',
    name: 'pwsh',
    arguments: JSON.stringify({
      description: '检查当前目录文件',
      command: 'Get-ChildItem -LiteralPath C:\\work\\very-long-project-name -Recurse',
    }),
  });
  state.apply({ type: 'tool-result', callId: 'a', isError: false });
  state.apply({
    type: 'tool-call',
    callId: 'b',
    name: 'pwsh',
    arguments: JSON.stringify({ description: '   ', command: 'npm test' }),
  });
  state.apply({
    type: 'tool-call',
    callId: 'c',
    name: 'bash',
    arguments: JSON.stringify({ description: '列出当前目录', command: 'ls -la' }),
  });
  state.apply({
    type: 'tool-call',
    callId: 'd',
    name: 'pwsh',
    arguments: JSON.stringify({ description: '第一行说明\n第二行说明', command: 'echo hi' }),
  });
  assert.deepEqual(state.steps.map((step) => step.action), ['运行命令', '运行命令', '运行命令', '运行命令']);
  assert.deepEqual(
    state.steps.map((step) => step.target),
    ['检查当前目录文件', 'npm test', '列出当前目录', '第一行说明'],
  );
  assert.equal(state.steps[0].target.includes('Get-ChildItem'), false);

  const running = buildProgressCard({ label: '小同', state });
  const statusElements = running.body.elements.slice(-3);
  assert.match(statusElements[0].content, /正在运行命令/);
  assert.equal(statusElements[1].content, '`第一行说明`');
  assert.equal(statusElements[1].content.includes('echo hi'), false);
  clock += 2000;
  state.apply({ type: 'tool-result', callId: 'd', isError: false });
  state.apply({ type: 'turn-end', reason: 'completed' });
  const finalPanel = processPanel(buildFinalCard({ label: '小同', state, text: '完成' }));
  const finalText = stepsText(finalPanel.elements.find((element) => element.element_id === 'steps_panel'));
  assert.match(finalText, /1 运行命令 `检查当前目录文件`$/m);
  assert.match(finalText, /2 运行命令 `npm test` · \*\*进行中\*\*/);
  assert.match(finalText, /3 运行命令 `列出当前目录` · \*\*进行中\*\*/);
});

test('tool steps mirror DSH titles and argument summaries for other built-in tools', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'tool-call', callId: 'a', name: 'read_image', arguments: JSON.stringify({ file_path: 'assets/icon.svg' }) });
  state.apply({ type: 'tool-call', callId: 'b', name: 'edit', arguments: JSON.stringify({ file_path: 'src/host/cards.js', old_string: 'a', new_string: 'b' }) });
  state.apply({ type: 'tool-call', callId: 'c', name: 'glob', arguments: JSON.stringify({ pattern: '**/*.js' }) });
  state.apply({ type: 'tool-call', callId: 'd', name: 'web_search', arguments: JSON.stringify({ queries: ['部署 文档', 'release notes'] }) });
  state.apply({ type: 'tool-call', callId: 'e', name: 'web_fetch', arguments: JSON.stringify({ url: 'https://example.com/docs' }) });
  state.apply({ type: 'tool-call', callId: 'f', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q1', question: '要发布到哪个环境？' }] }) });
  state.apply({ type: 'tool-call', callId: 'g', name: 'mcp__demo__lookup', arguments: JSON.stringify({ description: '查询演示数据', id: 42 }) });
  state.apply({
    type: 'tool-call',
    callId: 'h',
    name: 'pwsh',
    arguments: JSON.stringify({ description: 'Check which files recent feature commits touched', command: 'git show --stat' }),
  });
  state.apply({ type: 'tool-call', callId: 'i', name: 'pwsh', arguments: JSON.stringify({ description: '甲'.repeat(100), command: 'echo hi' }) });
  const lines = stepsText(panelById(buildProgressCard({ label: '小同', state }), 'steps_panel')).split('\n');
  assert.equal(lines[0], "1 读取图片 `icon.svg` · **进行中**");
  assert.equal(lines[1], "2 编辑 `cards.js` · **进行中**");
  assert.equal(lines[2], "3 查找文件 `**/*.js` · **进行中**");
  assert.equal(lines[3], "4 网页搜索 `部署 文档, release notes` · **进行中**");
  assert.equal(lines[4], "5 网页获取 `https://example.com/docs` · **进行中**");
  assert.equal(lines[5], "6 提问 <text_tag color='yellow'>要发布到哪个环境？</text_tag> · **进行中**");
  assert.equal(lines[6], "7 工具调用 `demo · lookup · 查询演示数据` · **进行中**");
  assert.equal(lines[7], "8 运行命令 `Check which files recent feature commits touched` · **进行中**");
  assert.equal(lines[8], `9 运行命令 \`${'甲'.repeat(100)}\` · **进行中**`);
  assert.equal(state.steps.at(-1).targetAsCode, true);
  assert.equal(state.steps.at(-1).known, true);
});

test('tool steps use runtime presentCall hints, MCP server labels and semantic argument summaries', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'tool-call', callId: 'a', name: 'mcp__dbx__dbx_query', arguments: JSON.stringify({ connection_name: 'prod', sql: 'select 1', limit: 10 }) });
  state.apply({ type: 'tool-call', callId: 'b', name: 'mcp__tdesign-mcp-server__get-component-docs', arguments: JSON.stringify({ framework: 'vue-next', names: ['Button', 'Dialog'] }) });
  state.apply({ type: 'tool-call', callId: 'c', name: 'mcp__demo__lookup', arguments: JSON.stringify({ mode: 'fast', id: 42 }) });
  state.apply({ type: 'tool-call', callId: 'd', name: 'timeline_tree', arguments: JSON.stringify({ action: 'start', title: '排查', description: '对比方案' }) });
  state.apply({ type: 'tool-call', callId: 'e', name: 'future_tool', arguments: JSON.stringify({ query: '部署' }), hint: { title: '未来工具' } });
  state.apply({ type: 'tool-call', callId: 'f', name: 'exit_worktree', arguments: '{}' });
  state.apply({ type: 'tool-call', callId: 'g', name: 'mcp__unity-control__unity_screenshot', arguments: JSON.stringify({ instance_id: 'abc', max_edge: 1024 }) });
  state.apply({ type: 'tool-call', callId: 'h', name: 'render_ui', arguments: JSON.stringify({ spec: { title: '对比', items: [{ type: 'callout' }, { type: 'table' }] } }) });

  assert.deepEqual(
    state.steps.map((step) => [step.action, step.target, step.known]),
    [
      ['查询数据库', 'dbx_query · select 1', true],
      ['查组件文档', 'get-component-docs · Button, Dialog', true],
      ['工具调用', 'demo · lookup', false],
      ['查看任务树', '对比方案', true],
      ['未来工具', '部署', true],
      ['退出工作树', '', true],
      ['操作 Unity', 'unity_screenshot', true],
      ['渲染卡片', '对比 · 2 个元素', true],
    ],
  );
  const text = stepsText(panelById(buildProgressCard({ label: '小同', state }), 'steps_panel'));
  assert.match(text, /1 查询数据库 `dbx_query · select 1`/);
  assert.match(text, /2 查组件文档 `get-component-docs · Button, Dialog`/);
  assert.match(text, /3 工具调用 `demo · lookup`/);
  assert.match(text, /5 未来工具 <text_tag color='neutral'>部署<\/text_tag>/);
  assert.match(text, /6 退出工作树 \*\*进行中\*\*/);
  assert.match(text, /8 渲染卡片 <text_tag color='green'>对比 · 2 个元素<\/text_tag>/);
});

test('final process panel nests subtasks, tool steps and thinking notes as collapsed child panels', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'assistant-message', step: 1, text: '先检查。', hasToolCalls: true });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ description: '检查提交', command: 'git log' }) });
  state.apply({ type: 'tool-result', callId: 'c1', isError: false });
  state.apply({ type: 'subtask-start', id: 'child-1', name: 'reviewer', label: '审查改动' });
  state.apply({ type: 'subtask-end', id: 'child-1', status: 'completed' });
  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'assistant-message', text: '完成。', hasToolCalls: false });
  state.apply({ type: 'turn-end', reason: 'completed' });
  const final = buildFinalCard({ label: '排查', colleagueLabel: '小同', state, text: '完成。' });
  const outer = processPanel(final);
  assert.equal(outer.expanded, false);
  assert.equal(outer.header.icon_position, 'follow_text');
  assert.deepEqual(
    outer.elements.map((element) => element.element_id),
    ['subtasks_panel', 'steps_panel', 'notes_panel'],
  );
  for (const child of outer.elements) {
    assert.equal(child.tag, 'collapsible_panel');
    assert.equal(child.expanded, false);
    assert.equal(child.header.icon_position, 'follow_text');
    assert.equal(child.margin, '0px 0px 0px 12px');
  }
  assert.match(outer.elements[0].elements[0].content, /\*\*reviewer\*\* · 审查改动 · <font color='grey'>完成<\/font>/);
  assert.match(stepsText(outer.elements[1]), /1 运行命令 `检查提交`$/m);
  assert.match(outer.elements[2].elements[0].content, /先检查。/);
  assert.equal(final.body.elements[0], outer);
  assert.deepEqual(final.body.elements.map((element) => element.tag), ['collapsible_panel', 'hr', 'markdown']);
  assert.equal(final.body.elements.at(-1).content, '完成。');
});

test('failure and cancellation cards use distinct styles and keep collapsed process details', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{"file_path":"src/a.js"}' });
  state.apply({ type: 'tool-result', callId: 'c1', isError: false });
  const failure = buildFailureCard({ label: '排查部署', colleagueLabel: '小同', state });
  assert.equal(failure.header.title.content, '排查部署');
  assert.equal(failure.header.subtitle.content, '小同');
  assert.equal(failure.header.template, 'red');
  const failurePanel = processPanel(failure);
  assert.equal(failurePanel.expanded, false);
  assert.match(stepsText(panelById(failure, 'steps_panel')), /读取 `a\.js`/);
  assert.equal(failure.body.elements.at(-1).content, FAILURE_TEXT);
  const cancelled = buildCancelledCard({ label: '排查部署', colleagueLabel: '小同', state });
  assert.equal(cancelled.header.template, 'grey');
  assert.equal(cancelled.header.subtitle.content, '小同');
  assert.equal(processPanel(cancelled).expanded, false);
  assert.equal(cancelled.body.elements.at(-1).content, CANCELLED_TEXT);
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
  state.apply({ type: 'tool-call', callId: 'switch-1', name: 'colleague_switch_workspace', arguments: '{"workspace":"ws-other"}' });
  state.apply({ type: 'workspace-switch', workspaceId: 'ws-other', title: 'Other', cwd: 'C:\\Other\\sub', reason: '更合适的项目' });
  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'text-delta', delta: '已在 Other 继续处理。' });
  assert.equal(state.steps.find((step) => step.name === 'colleague_switch_workspace').status, 'done');
  assert.match(state.notes.at(-1), /已切换到工作区「Other」/);
  assert.match(state.notes.at(-1), /C:\\Other\\sub/);
  const card = buildProgressCard({ label: '小同', state });
  const panel = processPanel(card);
  assert.match(stepsText(panelById(card, 'steps_panel')), /切换工作区 `ws-other`/);
  assert.match(panel.elements.at(-1).content, /已切换到工作区「Other」/);
  assert.equal(card.body.elements.at(-1).content, '已在 Other 继续处理。');
});

test('progress state tracks DSH session titles and resets them on workspace switch', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'session-title', title: '  排查\n部署  ' });
  assert.equal(state.sessionTitle, '排查 部署');
  const card = buildProgressCard({ label: state.sessionTitle || state.label, colleagueLabel: state.label, state });
  assert.equal(card.header.title.content, '排查 部署');
  assert.equal(card.header.subtitle.content, '小同');
  const final = buildFinalCard({ label: state.sessionTitle || state.label, colleagueLabel: state.label, state, text: '结论' });
  assert.equal(final.header.title.content, '排查 部署');
  assert.equal(final.header.subtitle.content, '小同');
  const plain = buildFinalCard({ label: '小同', colleagueLabel: '小同', state: new ProgressState({ label: '小同' }), text: '你好' });
  assert.deepEqual(plain.body.elements, [{ tag: 'markdown', content: '你好' }]);
  assert.equal(plain.header.subtitle, undefined);
  state.apply({ type: 'workspace-switch', workspaceId: 'ws-other', title: 'Other', cwd: 'C:\\Other' });
  assert.equal(state.sessionTitle, '');
  state.apply({ type: 'session-title', title: '新工作区任务' });
  assert.equal(state.sessionTitle, '新工作区任务');
  state.apply({ type: 'session-title', title: '   ' });
  assert.equal(state.sessionTitle, '');
});

test('CUA tool steps show a readable action and policy denials are explicit in the final card', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({
    type: 'tool-call',
    callId: 'cua-1',
    name: 'cua_run_code',
    arguments: JSON.stringify({ description: '打开设置页', code: 'const app = await cua.getApp("设置");' }),
  });
  state.apply({
    type: 'tool-denied',
    name: 'mcp__dbx__dbx_list_tables',
    reason: '工具 mcp__dbx__dbx_list_tables 未在授权范围内',
  });
  state.apply({ type: 'tool-denied', name: 'mcp__dbx__dbx_list_tables', reason: '工具 mcp__dbx__dbx_list_tables 未在授权范围内' });
  assert.equal(state.denials.length, 1);
  state.apply({ type: 'tool-result', callId: 'cua-1', isError: true });
  state.apply({ type: 'assistant-start', turn: 1, step: 2 });
  state.apply({ type: 'assistant-message', text: '没能完成。', hasToolCalls: false });
  state.apply({ type: 'turn-end', reason: 'completed' });
  const progress = buildProgressCard({ label: '小同', state });
  const stepsContent = stepsText(panelById(progress, 'steps_panel'));
  assert.match(stepsContent, /操作电脑 `打开设置页`/);
  assert.match(stepsContent, /失败/);
  const final = buildFinalCard({ label: '小同', state, text: '没能完成。' });
  const notice = final.body.elements.at(-1);
  assert.match(notice.content, /已拒绝的工具调用/);
  assert.match(notice.content, /mcp__dbx__dbx_list_tables/);
  assert.match(notice.content, /未在授权范围内/);
  assert.equal(cardText(final).includes('没能完成。'), true);
});

test('final cards append a right-aligned completion time note at the bottom', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({ type: 'assistant-start', turn: 1, step: 1 });
  state.apply({ type: 'assistant-message', text: '结论', hasToolCalls: false });
  state.apply({ type: 'tool-denied', name: 'pwsh', reason: '未授权' });
  const completedAt = new Date(2026, 11, 30, 9, 18, 45).getTime();
  const card = buildFinalCard({ label: '小同', state, text: '结论', completedAt });
  assert.deepEqual(card.body.elements.at(-1), {
    tag: 'div',
    text: {
      tag: 'plain_text',
      content: '完成于 2026-12-30 09:18',
      text_size: 'notation',
      text_color: 'grey',
      text_align: 'right',
    },
  });
  assert.match(card.body.elements.at(-2).content, /已拒绝的工具调用/);

  const plainState = new ProgressState({ label: '小同', now: () => clock });
  const plain = buildFinalCard({ label: '小同', state: plainState, text: '结论' });
  assert.equal(plain.body.elements.at(-1).content, '结论');
  const invalid = buildFinalCard({ label: '小同', state: plainState, text: '结论', completedAt: Number.NaN });
  assert.equal(invalid.body.elements.at(-1).content, '结论');
});

test('buildContinuationCard marks continuation cards and keeps only the answer body', () => {
  const card = buildContinuationCard({
    label: '排查部署',
    colleagueLabel: '小同',
    text: '<at id=ou_alice></at> 继续说明',
    index: 1,
    total: 2,
  });
  assert.equal(card.header.title.content, '排查部署');
  assert.equal(card.header.subtitle.content, '小同 · 续 2/2');
  assert.equal(card.header.template, 'blue');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.body.elements.length, 2);
  assert.equal(card.body.elements[0].content, '<at id=ou_alice></at> 继续说明');
  assert.equal(card.body.elements[1].content, "<font color='grey'>性能用量见第 1 张卡</font>");

  const sameLabel = buildContinuationCard({ label: '小同', colleagueLabel: '小同', text: '<at id=all></at> 内容', index: 2, total: 3 });
  assert.equal(sameLabel.header.subtitle.content, '续 3/3');
  assert.equal(sameLabel.body.elements[0].content.includes('<at id=all>'), false);
  assert.equal(buildContinuationCard({ label: '小同', text: '   ', index: 1, total: 2 }).body.elements[0].content, '…');
});

test('subagent progress shows compact subtask activity instead of only wait_agent', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({ type: 'tool-call', callId: 'spawn-1', name: 'subagent', arguments: JSON.stringify({ name: 'reviewer', description: '审查改动' }) });
  state.apply({ type: 'tool-result', callId: 'spawn-1', isError: false });
  state.apply({ type: 'subtask-start', id: 'child-1', name: 'reviewer', label: '审查改动' });
  state.apply({ type: 'subtask-start', id: 'child-2', name: 'tester', label: '补充测试' });
  state.apply({ type: 'subtask-tool-call', id: 'child-1', callId: 'child-call-1', name: 'read', arguments: JSON.stringify({ file_path: 'src/host/reply-pipeline.js' }) });
  state.apply({ type: 'subtask-tool-call', id: 'child-2', callId: 'child-call-2', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) });
  assert.equal(state.subtaskTotal, 2);
  assert.equal(state.steps.at(-1).action, '创建子智能体');
  assert.equal(state.steps.at(-1).target, '审查改动');

  state.apply({ type: 'tool-call', callId: 'wait-1', name: 'wait_agent', arguments: '{}' });
  const card = buildProgressCard({ label: '小同', state });
  assert.equal(card.header.subtitle, undefined);
  const status = card.body.elements.find((element) => element.tag === 'markdown' && element.content.includes('等待子任务完成'));
  assert.match(status.content, /等待子任务完成/);
  assert.equal(status.content.includes('子任务 2 个进行中'), false);
  const statusDetail = card.body.elements.find((element) => element.tag === 'markdown' && element.content.includes('reviewer · 审查改动'));
  assert.match(statusDetail.content, /tester · 补充测试/);
  const subtasks = panelById(card, 'subtasks_panel');
  assert.equal(subtasks.expanded, false);
  assert.match(subtasks.header.title.content, /子任务.*2 个进行中/);
  const subtaskContent = subtasks.elements[0].content;
  assert.match(subtaskContent, /\*\*reviewer\*\* · 审查改动 — 📄 正在读取 `reply-pipeline\.js`/);
  assert.match(subtaskContent, /\*\*tester\*\* · 补充测试 — ⚡ 正在运行命令 `npm test`/);
  assert.equal(subtaskContent.includes('wait_agent'), false);
  const mainSteps = stepsText(panelById(card, 'steps_panel'));
  assert.match(mainSteps, /等待消息…/);
  assert.equal(mainSteps.includes('正在读取'), false);

  state.apply({ type: 'subtask-tool-result', id: 'child-1', callId: 'child-call-1', isError: false });
  state.apply({ type: 'subtask-end', id: 'child-1', status: 'completed' });
  state.apply({ type: 'subtask-update', id: 'child-1', name: 'reviewer', label: '审查改动' });
  assert.equal(state.subtasks.find((item) => item.id === 'child-1').status, 'done');
  state.apply({ type: 'subtask-end', id: 'child-2', status: 'failed' });
  state.apply({ type: 'tool-result', callId: 'wait-1', isError: false });
  state.apply({ type: 'assistant-start', turn: 2, step: 1 });
  state.apply({ type: 'text-delta', delta: '结论' });
  state.apply({ type: 'assistant-message', text: '结论', hasToolCalls: false });
  state.apply({ type: 'turn-end', reason: 'completed' });
  const final = buildFinalCard({ label: '小同', colleagueLabel: '小同', state, text: '结论' });
  const finalPanel = processPanel(final);
  assert.match(finalPanel.header.title.content, /子任务 2 个已结束/);
  const finalSubtasks = panelById(final, 'subtasks_panel');
  assert.equal(finalSubtasks.expanded, false);
  assert.match(finalSubtasks.elements[0].content, /\*\*reviewer\*\* · 审查改动 · <font color='grey'>完成<\/font>/);
  assert.match(finalSubtasks.elements[0].content, /\*\*tester\*\* · 补充测试 · <font color='red'>未完成<\/font>/);
  assert.ok(
    finalSubtasks.elements[0].content.indexOf('reviewer') < finalSubtasks.elements[0].content.indexOf('tester'),
    '子任务应按启动顺序正序展示',
  );
  assert.equal(final.body.elements.at(-1).content, '结论');
});

test('subtask panel selects the latest ended subtasks but lists them in start order', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  for (let index = 1; index <= 5; index += 1) {
    clock += 1;
    state.apply({ type: 'subtask-start', id: `child-${index}`, name: `worker-${index}`, label: `任务 ${index}` });
  }
  for (let index = 1; index <= 5; index += 1) {
    clock += 1;
    state.apply({ type: 'subtask-end', id: `child-${index}`, status: 'completed' });
  }
  const card = buildProgressCard({ label: '小同', state });
  const content = panelById(card, 'subtasks_panel').elements[0].content;
  assert.match(content, /另有 1 个子任务已省略/);
  const names = content.split('\n').filter((line) => line.startsWith('- ')).map((line) => /worker-(\d+)/.exec(line)?.[1]);
  assert.deepEqual(names, ['2', '3', '4', '5']);
});

test('subtask panel keeps start order when running and ended subtasks are mixed', () => {
  let clock = 2000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  for (let index = 1; index <= 3; index += 1) {
    clock += 1;
    state.apply({ type: 'subtask-start', id: `child-${index}`, name: `worker-${index}`, label: `任务 ${index}` });
  }
  clock += 1;
  state.apply({ type: 'subtask-end', id: 'child-1', status: 'completed' });
  const card = buildProgressCard({ label: '小同', state });
  const content = panelById(card, 'subtasks_panel').elements[0].content;
  const names = content.split('\n').filter((line) => line.startsWith('- ')).map((line) => /worker-(\d+)/.exec(line)?.[1]);
  assert.deepEqual(names, ['1', '2', '3']);
  assert.match(content, /\*\*worker-1\*\* · 任务 1 · <font color='grey'>完成<\/font>/);
});

test('subtask panel stays bounded when many subagents run and finished', () => {
  const state = new ProgressState({ label: '小同' });
  for (let index = 0; index < 24; index += 1) {
    const id = `child-${index}`;
    state.apply({ type: 'subtask-start', id, name: `worker-${index}`, label: `子任务 ${index} ${'长描述'.repeat(12)}` });
    state.apply({ type: 'subtask-tool-call', id, callId: `${id}-call`, name: 'read', arguments: JSON.stringify({ file_path: `src/${'nested/'.repeat(10)}file_${index}.js` }) });
    state.apply({ type: 'subtask-tool-result', id, callId: `${id}-call`, isError: false });
    state.apply({ type: 'subtask-end', id, status: index % 5 === 0 ? 'failed' : 'completed' });
  }
  assert.equal(state.subtaskTotal, 24);
  assert.ok(state.subtasks.length <= 12);
  const card = buildProgressCard({ label: '小同', state });
  const panel = panelById(card, 'subtasks_panel');
  const content = panel.elements[0].content;
  assert.match(panel.header.title.content, /子任务.*24 个已结束/);
  assert.equal(panel.expanded, false);
  assert.match(content, /另有 20 个子任务已省略/);
  assert.equal((content.match(/^- /gm) ?? []).length, 4);
  assert.ok(JSON.stringify(card).length < 12000, `进度卡片过大：${JSON.stringify(card).length}`);
});

test('more than 12 running subtasks stay counted as running while the panel remains bounded', () => {
  const state = new ProgressState({ label: '小同' });
  for (let index = 0; index < 15; index += 1) {
    const id = `child-${index}`;
    state.apply({ type: 'subtask-start', id, name: `worker-${index}`, label: `并行任务 ${index}` });
    state.apply({ type: 'subtask-tool-call', id, callId: `${id}-call`, name: 'read', arguments: JSON.stringify({ file_path: `src/file_${index}.js` }) });
  }
  assert.equal(state.subtasks.length, 15);
  const running = buildProgressCard({ label: '小同', state });
  const runningPanel = panelById(running, 'subtasks_panel');
  assert.equal(runningPanel.expanded, false);
  assert.match(runningPanel.header.title.content, /子任务.*15 个进行中/);
  assert.equal(runningPanel.header.title.content.includes('已结束'), false);
  assert.match(runningPanel.elements[0].content, /另有 11 个子任务已省略/);
  assert.equal((runningPanel.elements[0].content.match(/^- /gm) ?? []).length, 4);
  assert.ok(JSON.stringify(running).length < 12000);

  state.apply({ type: 'subtask-end', id: 'child-0', status: 'done' });
  const mixed = buildProgressCard({ label: '小同', state });
  assert.match(panelById(mixed, 'subtasks_panel').header.title.content, /子任务.*14 个进行中、1 个已结束/);

  for (let index = 1; index < 15; index += 1) {
    state.apply({ type: 'subtask-end', id: `child-${index}`, status: 'done' });
  }
  const ended = buildProgressCard({ label: '小同', state });
  assert.match(panelById(ended, 'subtasks_panel').header.title.content, /子任务.*15 个已结束/);
  assert.equal(state.subtasks.length, 12);
  assert.match(panelById(ended, 'subtasks_panel').elements[0].content, /另有 11 个子任务已省略/);
});

test('subagent and team task tools use readable action names and targets', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'tool-call', callId: 'a', name: 'subagent_fork', arguments: JSON.stringify({ name: 'reviewer', description: '复核补丁' }) });
  state.apply({ type: 'tool-call', callId: 'b', name: 'send_message', arguments: JSON.stringify({ agent: 'reviewer', message: '补充一点' }) });
  state.apply({ type: 'tool-call', callId: 'c', name: 'wait_agent', arguments: '{}' });
  state.apply({ type: 'tool-call', callId: 'd', name: 'team_task_create', arguments: JSON.stringify({ subject: '整理测试结果', description: '...' }) });
  state.apply({ type: 'tool-call', callId: 'e', name: 'team_task_update', arguments: JSON.stringify({ task_id: 'task-12', action: 'complete', expected_revision: 2 }) });
  const content = stepsText(panelById(buildProgressCard({ label: '小同', state }), 'steps_panel'));
  assert.match(content, /派生子智能体 `复核补丁`/);
  assert.match(content, /发送消息 `reviewer`/);
  assert.match(content, /等待消息… \*\*进行中\*\*/);
  assert.match(content, /创建团队任务 <text_tag color='violet'>整理测试结果<\/text_tag>/);
  assert.match(content, /更新团队任务 `task-12` （完成）/);
  assert.equal(content.includes('expected_revision'), false);
});

test('attachment review card shows checking, passed, approval, sent and failed states', () => {
  const checking = buildAttachmentReviewCard({ label: '小同', fileName: 'report.html', status: 'checking' });
  assert.equal(checking.header.template, 'wathet');
  assert.match(cardText(checking), /正在检查附件/);
  assert.match(cardText(checking), /report\.html/);
  assert.equal(checking.body.elements.some((element) => element.tag === 'button'), false);
  const actionable = buildAttachmentReviewCard({ label: '小同', fileName: 'report.html', status: 'checking', reviewId: 'review-1' });
  const button = actionable.body.elements.find((element) => element.tag === 'button');
  assert.ok(button);
  assert.equal(button.text.content, '管理员确认可发送');
  assert.deepEqual(button.behaviors[0].value, { action: 'approve_attachment_review', reviewId: 'review-1' });
  assert.match(cardText(actionable), /仅管理员可操作/);
  assert.match(cardText(actionable), /其他成员点击会提示无权限/);
  const passed = buildAttachmentReviewCard({ label: '小同', fileName: 'report.html', status: 'passed' });
  assert.equal(passed.header.template, 'green');
  assert.match(cardText(passed), /附件检查通过/);
  assert.match(cardText(passed), /本轮回复后发出/);
  const approval = buildAttachmentReviewCard({ label: '小同', fileName: 'report.html', status: 'approval' });
  assert.equal(approval.header.template, 'orange');
  assert.match(cardText(approval), /附件需要管理员确认/);
  assert.match(cardText(approval), /已转交管理员审批/);
  const sent = buildAttachmentReviewCard({ label: '小同', fileName: 'report.html', status: 'sent' });
  assert.equal(sent.header.template, 'green');
  assert.match(cardText(sent), /附件已发出/);
  assert.equal(sent.body.elements.some((element) => element.tag === 'button'), false);
  const failed = buildAttachmentReviewCard({ label: '小同', fileName: 'report.html', status: 'failed' });
  assert.equal(failed.header.template, 'grey');
  assert.match(cardText(failed), /附件未发送/);
  const fallback = buildAttachmentReviewCard({ label: '小同', fileName: 'report.html', status: 'unknown' });
  assert.match(cardText(fallback), /正在检查附件/);
});

test('merged and silent outcome cards are grey terminal cards with distinct notices', () => {
  assert.equal(MERGED_TEXT, '已并入这条回复');
  assert.equal(SILENT_TEXT, '本轮未回复');
  const merged = buildMergedCard({ label: '小同', colleagueLabel: '小同' });
  assert.equal(merged.schema, '2.0');
  assert.equal(merged.header.template, 'grey');
  assert.match(cardText(merged), /已并入这条回复/);
  assert.equal(merged.body.elements.some((element) => element.tag === 'button'), false);
  const silent = buildSilentCard({ label: '小同', colleagueLabel: '小同' });
  assert.equal(silent.header.template, 'grey');
  assert.match(cardText(silent), /本轮未回复/);
  assert.notEqual(cardText(merged), cardText(silent));
  const cancelled = buildCancelledCard({ label: '小同' });
  assert.match(cardText(cancelled), /已取消这次回复/);
});

test('step numbers stay plain grey text beyond 99 steps', () => {
  const state = new ProgressState({ label: '小同' });
  for (let index = 1; index <= 120; index += 1) {
    state.apply({ type: 'tool-call', callId: `c${index}`, name: 'pwsh', arguments: JSON.stringify({ command: `step ${index}` }) });
    state.apply({ type: 'tool-result', callId: `c${index}`, isError: false });
  }
  const progress = buildProgressCard({ label: '小同', state });
  const cardkit = buildCardKitProgressCard({ label: '小同', colleagueLabel: '小同', state });
  state.apply({ type: 'turn-end', reason: 'completed' });
  const final = buildFinalCard({ label: '小同', state, text: '完成' });
  for (const card of [progress, cardkit, final]) {
    const json = JSON.stringify(card);
    assert.equal(json.includes('<number_tag>'), false, '飞书 number_tag 只支持 0–99，不得再输出三位数编号');
    const steps = stepsText(panelById(card, 'steps_panel'));
    assert.match(steps, /^<font color='grey'>另有 110 步已省略<\/font>$/m);
    assert.match(steps, /111 运行命令 `step 111`$/m);
    assert.match(steps, /120 运行命令 `step 120`$/m);
  }

  const longState = new ProgressState({ label: '小同' });
  for (let index = 1; index <= 1000; index += 1) {
    longState.apply({ type: 'tool-call', callId: `l${index}`, name: 'pwsh', arguments: JSON.stringify({ command: `step ${index}` }) });
    longState.apply({ type: 'tool-result', callId: `l${index}`, isError: false });
  }
  const longCard = buildCardKitProgressCard({ label: '小同', colleagueLabel: '小同', state: longState });
  assert.equal(JSON.stringify(longCard).includes('<number_tag>'), false);
  assert.match(stepsText(panelById(longCard, 'steps_panel')), /1000 运行命令 `step 1000`$/m);
});

test('tool step pills use rounded non-interactive containers and plain grey step numbers', () => {
  assert.equal(CARD_NOOP_ACTION, 'noop');
  const state = new ProgressState({ label: '小同' });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ description: '查看提交', command: 'git log' }) });
  const card = buildProgressCard({ label: '小同', state });
  const rows = stepRows(panelById(card, 'steps_panel'));
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.tag, 'column_set');
  assert.equal(row.flex_mode, 'none');
  assert.equal(row.horizontal_spacing, '6px');
  assert.equal(row.margin, '0px 0px 0px 12px');
  assert.equal(row.columns.length, 1);
  assert.equal(row.columns[0].width, 'weighted');
  assert.equal(row.columns[0].vertical_align, 'top');
  assert.equal(row.columns[0].vertical_spacing, '4px');
  const content = row.columns[0].elements;
  assert.equal(content.length, 2);
  assert.equal(content[0].tag, 'column_set');
  assert.equal(content[0].horizontal_spacing, '4px');
  assert.equal(content[0].columns.length, 2);
  const numCapsule = content[0].columns[0].elements[0];
  assert.equal(numCapsule.tag, 'interactive_container');
  assert.equal(numCapsule.has_border, true);
  assert.equal(numCapsule.corner_radius, '16px');
  assert.equal(numCapsule.padding, '2px 8px 2px 8px');
  assert.equal(numCapsule.elements[0].tag, 'div');
  assert.equal(numCapsule.elements[0].icon, undefined);
  assert.equal(numCapsule.elements[0].text.content, '1');
  assert.equal(numCapsule.elements[0].text.text_size, 'normal');
  assert.equal(numCapsule.elements[0].text.text_color, 'grey');
  assert.equal(content[0].columns[1].width, 'auto');
  const pill = content[0].columns[1].elements[0];
  assert.equal(pill.tag, 'interactive_container');
  assert.equal(pill.width, 'auto');
  assert.equal(pill.has_border, true);
  assert.equal(pill.border_color, undefined);
  assert.equal(pill.corner_radius, '16px');
  assert.equal(pill.padding, '2px 8px 2px 8px');
  assert.equal(pill.direction, 'horizontal');
  assert.equal(pill.background_style, 'default');
  assert.deepEqual(pill.behaviors, [{ type: 'callback' }]);
  assert.equal(pill.elements[0].tag, 'div');
  assert.equal(pill.elements[0].width, 'auto');
  assert.equal(pill.elements[0].text.tag, 'plain_text');
  assert.equal(pill.elements[0].text.content, '运行命令');
  assert.equal(pill.elements[0].text.text_size, 'normal');
  assert.equal(pill.elements[0].text.text_color, 'grey');
  assert.deepEqual(pill.elements[0].icon, { tag: 'standard_icon', token: 'command_outlined', color: 'grey' });
  assert.equal(content[1].tag, 'markdown');
  assert.equal(content[1].content, '`查看提交` · **进行中**');
  assert.equal(content[1].text_size, 'notation');
});

test('tool step rows use a two-line layout so long descriptions cannot squeeze the pill or narrow the text', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({
    type: 'tool-call',
    callId: 'c1',
    name: 'grep',
    arguments: JSON.stringify({ pattern: 'getIsClient|getIsStandalone|getIsServer|getIsServerOrStandalone|network_as_server' }),
  });
  state.apply({
    type: 'tool-call',
    callId: 'c2',
    name: 'read',
    arguments: JSON.stringify({ file_path: 'Projects/main/Engine/Repositories/Engine/Source/NetManager.h' }),
  });
  const card = buildProgressCard({ label: '小同', state });
  const [grepRow, readRow] = stepRows(panelById(card, 'steps_panel'));
  for (const row of [grepRow, readRow]) {
    assert.equal(row.flex_mode, 'none');
    assert.equal(row.columns.length, 1);
    assert.equal(row.columns[0].width, 'weighted');
    const content = row.columns[0].elements;
    assert.equal(content[0].tag, 'column_set');
    assert.equal(content[0].columns.length, 2);
    assert.equal(content[0].columns[0].elements[0].tag, 'interactive_container');
    assert.equal(content[0].columns[1].elements[0].width, 'auto');
    assert.equal(content[1].tag, 'markdown');
  }
  assert.match(grepRow.columns[0].elements[1].content, /network_as_server/);
  assert.match(readRow.columns[0].elements[1].content, /NetManager\.h/);
});

test('performance panel renders aligned metric tiles and a provenance footer first in the process panel', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' });
  state.apply({ type: 'tool-result', callId: 'c1', isError: false });
  state.apply({ type: 'subtask-start', id: 'sub_1', name: 'reviewer' });
  state.apply({ type: 'subtask-end', id: 'sub_1', status: 'done' });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: {
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 400,
      cacheWriteTokens: 50,
      reasoningTokens: 20,
      totalTokens: 1550,
    },
    startTime: 1000,
    endTime: 1600,
    firstTokenAt: 1200,
    reason: 'stop',
  });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: {
      inputTokens: 2000,
      outputTokens: 300,
      cacheReadTokens: 1500,
      cacheWriteTokens: 0,
      reasoningTokens: 80,
      totalTokens: 3800,
    },
    startTime: 2000,
    endTime: 2600,
    firstTokenAt: 2100,
    reason: 'stop',
  });
  clock = 5000;
  state.apply({ type: 'turn-end', reason: 'completed', incompleteRequests: 0 });
  const final = buildFinalCard({ label: '小同', state, text: '最终结论' });
  const process = processPanel(final);
  assert.ok(process);
  assert.equal(process.elements[0].element_id, 'performance_panel');
  const perf = panelById(final, 'performance_panel');
  assert.equal(perf.tag, 'collapsible_panel');
  assert.equal(perf.expanded, false);
  assert.equal(perf.margin, '0px 0px 0px 12px');
  assert.equal(perf.header.title.content, "性能用量 · <font color='grey'>5.4k tokens · 444 tok/s</font>");
  assert.equal(perf.elements.filter((element) => element.tag === 'column_set').length, 1);
  assert.deepEqual(performanceTiles(perf), [
    { label: '输入 tokens', value: '4,950' },
    { label: '输出 tokens', value: '400' },
    { label: '缓存读取', value: '1,900' },
    { label: '缓存命中', value: '38.4%' },
  ]);
  const row = perf.elements[0];
  assert.equal(row.flex_mode, 'flow');
  assert.equal(row.columns.length, 4);
  const tile = row.columns[0].elements[0];
  assert.equal(tile.tag, 'interactive_container');
  assert.equal(tile.width, 'fill');
  assert.equal(tile.background_style, 'grey');
  assert.equal(tile.has_border, false);
  assert.equal(tile.corner_radius, '8px');
  assert.equal(tile.padding, '8px');
  assert.deepEqual(tile.behaviors, [{ type: 'callback' }]);
  assert.equal(tile.elements.length, 2);
  assert.equal(tile.elements[0].text.text_size, 'notation');
  assert.equal(tile.elements[1].text.text_size, 'heading');
  const footer = perf.elements.at(-1);
  assert.equal(footer.tag, 'markdown');
  assert.equal(footer.content, "<font color='grey'>模型 deepseek/deepseek-chat · 首字延迟 150ms · 模型耗时 1.2s · 缓存写入 50 · 含推理 100 tokens · 不含子任务用量</font>");
  assert.equal(footer.text_size, 'notation');
  assert.equal(elementText(perf).includes('性能与用量'), false);
  const ids = process.elements.map((element) => element.element_id);
  assert.equal(ids[0], 'performance_panel');
  assert.ok(ids.includes('steps_panel'));
});

test('performance panel ignores failed retry attempts that returned no usage', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 0, totalTokens: 1500 },
    startTime: 1000,
    endTime: 1600,
    firstTokenAt: 1200,
    reason: 'stop',
  });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: null,
    startTime: 2000,
    endTime: 2400,
    firstTokenAt: 2100,
    reason: 'error',
  });
  const progress = buildProgressCard({ label: '小同', state });
  const progressPerf = panelById(progress, 'performance_panel');
  assert.ok(progressPerf);
  assert.equal(progressPerf.header.title.content, "性能用量 · <font color='grey'>1.5k tokens · 250 tok/s</font>");
  assert.deepEqual(performanceTiles(progressPerf), [
    { label: '输入 tokens', value: '1,400' },
    { label: '输出 tokens', value: '100' },
    { label: '缓存读取', value: '400' },
    { label: '缓存命中', value: '28.6%' },
  ]);
  assert.equal(progressPerf.elements.at(-1).content, "<font color='grey'>模型 deepseek/deepseek-chat · 首字延迟 200ms · 模型耗时 600ms</font>");
  assert.equal(elementText(progressPerf).includes('未返回用量'), false);
  assert.equal(elementText(progressPerf).includes('未汇总'), false);
  clock = 3000;
  state.apply({ type: 'turn-end', reason: 'completed', incompleteRequests: 0 });
  const final = buildFinalCard({ label: '小同', state, text: '完成' });
  const finalPerf = panelById(final, 'performance_panel');
  assert.ok(finalPerf);
  assert.equal(finalPerf.header.title.content, "性能用量 · <font color='grey'>1.5k tokens · 250 tok/s</font>");
  assert.deepEqual(performanceTiles(finalPerf), performanceTiles(progressPerf));
  assert.equal(elementText(finalPerf).includes('未汇总'), false);
});

test('performance panel withholds totals and explains missing usage on a completed request', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: null,
    startTime: 1000,
    endTime: 1600,
    firstTokenAt: 1200,
    reason: 'stop',
  });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0, totalTokens: 750 },
    startTime: 2000,
    endTime: 2600,
    firstTokenAt: 2100,
    reason: 'stop',
  });
  const progress = buildProgressCard({ label: '小同', state });
  const progressPerf = panelById(progress, 'performance_panel');
  assert.ok(progressPerf);
  assert.equal(progressPerf.header.title.content, "性能用量 · <font color='grey'>首字 150ms</font>");
  assert.deepEqual(performanceTiles(progressPerf), []);
  assert.equal(progressPerf.elements[0].content, "<font color='grey'>部分请求缺少用量或未正常收尾，未汇总 tokens</font>");
  assert.equal(progressPerf.elements[0].text_size, 'notation');
  assert.equal(progressPerf.elements.at(-1).content, "<font color='grey'>模型 deepseek/deepseek-chat · 首字延迟 150ms · 模型耗时 1.2s</font>");
  assert.equal(elementText(progressPerf).includes('输出速度'), false);
  clock = 3000;
  state.apply({ type: 'turn-end', reason: 'completed', incompleteRequests: 0 });
  const final = buildFinalCard({ label: '小同', state, text: '完成' });
  const finalPerf = panelById(final, 'performance_panel');
  assert.ok(finalPerf);
  assert.equal(finalPerf.header.title.content, "性能用量 · <font color='grey'>首字 150ms</font>");
  assert.deepEqual(performanceTiles(finalPerf), []);
  assert.equal(elementText(finalPerf).includes('未汇总 tokens'), true);
});

test('performance panel says when a completed turn returned no usage at all', () => {
  const state = new ProgressState({ label: '小同', now: () => 1000 });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: null,
    startTime: 1000,
    endTime: 1600,
    firstTokenAt: 1200,
    reason: 'stop',
  });
  state.apply({ type: 'turn-end', reason: 'completed', incompleteRequests: 0 });
  const final = buildFinalCard({ label: '小同', state, text: '完成' });
  const perf = panelById(final, 'performance_panel');
  assert.ok(perf);
  assert.equal(perf.header.title.content, "性能用量 · <font color='grey'>首字 200ms</font>");
  assert.deepEqual(performanceTiles(perf), []);
  assert.equal(perf.elements[0].content, "<font color='grey'>本次未返回用量数据</font>");
  assert.equal(perf.elements.at(-1).content, "<font color='grey'>模型 deepseek/deepseek-chat · 首字延迟 200ms · 模型耗时 600ms</font>");
});

test('performance panel respects final outcome rules and optional usage buckets', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    usage: { inputTokens: 500, outputTokens: 50, totalTokens: 550 },
    startTime: 1000,
    endTime: 1600,
    firstTokenAt: 1100,
    reason: 'stop',
  });
  const progress = buildProgressCard({ label: '小同', state });
  const perf = panelById(progress, 'performance_panel');
  assert.equal(perf.header.title.content, "性能用量 · <font color='grey'>550 tokens · 100 tok/s</font>");
  assert.deepEqual(performanceTiles(perf), [
    { label: '输入 tokens', value: '500' },
    { label: '输出 tokens', value: '50' },
  ]);
  assert.equal(perf.elements.filter((element) => element.tag === 'column_set').length, 1);
  assert.equal(perf.elements[0].columns.length, 2);
  assert.equal(perf.elements[0].flex_mode, 'flow');
  assert.equal(performanceTiles(perf).some((tile) => tile.label.includes('缓存')), false);
  assert.equal(elementText(perf).includes('缓存读取与命中率未提供'), true);
  assert.equal(perf.elements.at(-1).content, "<font color='grey'>模型 deepseek/deepseek-reasoner · 首字延迟 100ms · 模型耗时 600ms · 缓存读取与命中率未提供</font>");
  clock = 2000;
  state.apply({ type: 'turn-end', reason: 'completed' });
  const final = buildFinalCard({ label: '小同', state, text: '你好' });
  assert.ok(processPanel(final));
  assert.ok(panelById(final, 'performance_panel'));
  assert.equal(panelById(buildFailureCard({ label: '小同', state }), 'performance_panel'), null);
  assert.equal(panelById(buildCancelledCard({ label: '小同', state }), 'performance_panel'), null);
});

test('performance panel withholds totals and explains when a model attempt never finished', () => {
  const state = new ProgressState({ label: '小同', now: () => 1000 });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0, totalTokens: 750 },
    startTime: 1000,
    endTime: 1600,
    firstTokenAt: 1100,
    reason: 'stop',
  });
  state.apply({ type: 'turn-end', reason: 'completed', incompleteRequests: 1 });
  const final = buildFinalCard({ label: '小同', state, text: '完成' });
  const perf = panelById(final, 'performance_panel');
  assert.ok(perf);
  assert.equal(perf.header.title.content, "性能用量 · <font color='grey'>首字 100ms</font>");
  assert.deepEqual(performanceTiles(perf), []);
  assert.equal(perf.elements[0].content, "<font color='grey'>部分请求缺少用量或未正常收尾，未汇总 tokens</font>");
  assert.equal(perf.elements.at(-1).content, "<font color='grey'>模型 deepseek/deepseek-chat · 首字延迟 100ms · 模型耗时 600ms</font>");
  assert.ok(processPanel(final));
});

test('performance panel keeps a partial cache hit below 100 percent', () => {
  const state = new ProgressState({ label: '小同' });
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 9999, cacheWriteTokens: 0, totalTokens: 10001 },
    startTime: 1000,
    endTime: 2000,
    firstTokenAt: 1100,
    reason: 'stop',
  });
  const card = buildProgressCard({ label: '小同', state });
  const perf = panelById(card, 'performance_panel');
  assert.deepEqual(performanceTiles(perf), [
    { label: '输入 tokens', value: '10,000' },
    { label: '输出 tokens', value: '1' },
    { label: '缓存读取', value: '9,999' },
    { label: '缓存命中', value: '99.9%' },
  ]);
  assert.equal(perf.elements.at(-1).content, "<font color='grey'>模型 deepseek/deepseek-chat · 首字延迟 100ms · 模型耗时 1s</font>");
});

test('final card stays within element and byte budgets with max steps, subtasks, notes and denial', () => {
  let clock = 1000;
  const state = new ProgressState({ label: '小同', now: () => clock });
  for (let i = 1; i <= 6; i += 1) {
    state.apply({ type: 'assistant-message', step: i, text: `思考说明第${i}条，包含一段不算短的解释文本用于占位。`, hasToolCalls: true });
  }
  for (let i = 1; i <= 25; i += 1) {
    const name = i % 3 === 0 ? 'grep' : (i % 3 === 1 ? 'pwsh' : 'read');
    const args = i % 3 === 0
      ? { pattern: 'getIsClient|getIsStandalone|getIsServer|network_as_server' }
      : (i % 3 === 1 ? { description: '检查当前目录中的卡片实现与相关配置', command: 'npm test' } : { file_path: `Projects/main/Engine/Repositories/Engine/Source/file_${i}.h` });
    state.apply({ type: 'tool-call', callId: `c${i}`, name, arguments: JSON.stringify(args) });
    clock += 300;
    state.apply({ type: 'tool-result', callId: `c${i}`, isError: i === 7 });
  }
  for (let i = 1; i <= 5; i += 1) {
    state.apply({ type: 'subtask-start', id: `s${i}`, name: `worker-${i}`, label: '审查相关实现' });
    state.apply({ type: 'subtask-end', id: `s${i}`, status: i === 5 ? 'failed' : 'completed' });
  }
  state.apply({
    type: 'model-request',
    provider: 'deepseek',
    model: 'deepseek-flash',
    usage: { inputTokens: 70000, cacheReadTokens: 85000, cacheWriteTokens: 0, outputTokens: 400, reasoningTokens: 0, totalTokens: 155400 },
    startTime: 1000,
    endTime: 4924,
    firstTokenAt: 2500,
    reason: 'stop',
  });
  state.apply({ type: 'tool-denied', name: 'mcp__dbx__dbx_list_tables', reason: '工具未在授权范围内' });
  state.apply({ type: 'turn-end', reason: 'completed', incompleteRequests: 0 });
  const card = buildFinalCard({ label: '最坏情况', colleagueLabel: '小同', state, text: '最终回答正文。', completedAt: Date.now() });
  const stepsPanel = panelById(card, 'steps_panel');
  assert.equal(stepRows(stepsPanel).length, 10);
  assert.match(panelById(card, 'process_panel').header.title.content, /24 步已完成 · 1 步未成功/);
  assert.ok(countCardElements(card) <= 200, '飞书单卡最多 200 个元素');
  assert.ok(Buffer.byteLength(JSON.stringify(card), 'utf8') <= 29000, '卡片 JSON 应留在 29KB 预算内');
});

test('card titles and subtitles are plain text with mentions rendered as usernames', () => {
  const names = new Map([
    ['ou_demo_sender', 'Alice'],
    ['ou_demo_bot', '[机器人] 小蓝'],
  ]);
  assert.equal(
    sanitizeCardTitle('ou_demo_sender：@', names),
    'Alice',
  );
  assert.equal(
    sanitizeCardTitle('Alice：@小蓝 你好', names),
    'Alice：小蓝 你好',
  );
  assert.equal(
    sanitizeCardTitle('<at id=ou_demo_sender></at> 请看一下', names),
    'Alice 请看一下',
  );
  assert.equal(
    sanitizeCardTitle('<at id="ou_demo_unknown">小王</at> 请看一下', names),
    '小王 请看一下',
  );
  assert.equal(sanitizeCardTitle('联系 @ou_demo_unknown 处理', names), '联系 处理');
  assert.equal(sanitizeCardTitle('邮件发到 alice@example.com 即可'), '邮件发到 alice@example.com 即可');

  const state = new ProgressState({ label: '小同', mentionNames: names });
  state.apply({ type: 'session-title', title: '<at id=ou_demo_sender></at> 排查\n部署' });
  assert.equal(state.sessionTitle, 'Alice 排查 部署');
  const card = buildProgressCard({ label: state.sessionTitle, state, colleagueLabel: '小同' });
  assert.deepEqual(card.header.title, { tag: 'plain_text', content: 'Alice 排查 部署' });
  assert.deepEqual(card.header.subtitle, { tag: 'plain_text', content: '小同' });

  const final = buildFinalCard({
    label: 'ou_demo_sender：@',
    state: null,
    text: '结论',
    colleagueLabel: '小同',
    completedAt: Date.now(),
  });
  assert.deepEqual(final.header.title, { tag: 'plain_text', content: 'AI 同事' });
  assert.deepEqual(final.header.subtitle, { tag: 'plain_text', content: '小同' });
  assert.ok(!JSON.stringify(final.header).includes('ou_'));
  assert.ok(!JSON.stringify(final.header).includes('@'));
});
