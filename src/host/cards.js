export const THINKING_TEXT = '正在思考…';
export const FAILURE_TEXT = '抱歉，这次没能生成回复，请稍后再试。';
export const CANCELLED_TEXT = '已取消这次回复。';
export const STATUS_LABELS = Object.freeze({
  thinking: '正在思考…',
  answering: '正在整理回答…',
  tool: '正在调用工具…',
  'waiting-approval': '等待审批或确认…',
  finalizing: '正在整理回答…',
});

function neutralizeMentions(text) {
  // 模型输出可能带用户内容里的 <at> 标签，避免在卡片里意外 @ 人。
  return text.replace(/<at\b/gi, '＜at').replace(/<\/at>/gi, '＜/at>');
}

function buildCardWithElements({ label, elements, template = 'blue' }) {
  const title = typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 60) : 'AI 同事';
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    body: {
      elements,
    },
  };
}

export function buildCard({ label, content, template = 'blue' }) {
  const body = neutralizeMentions(String(content ?? '').trim());
  return buildCardWithElements({
    label,
    elements: [{ tag: 'markdown', content: body === '' ? '…' : body }],
    template,
  });
}

export function buildThinkingCard({ label }) {
  return buildCard({ label, content: THINKING_TEXT, template: 'blue' });
}

export function buildAnswerCard({ label, text }) {
  return buildCard({ label, content: text, template: 'blue' });
}

export function buildFailureCard({ label }) {
  return buildCard({ label, content: FAILURE_TEXT, template: 'grey' });
}

export function buildCancelledCard({ label }) {
  return buildCard({ label, content: CANCELLED_TEXT, template: 'grey' });
}

function sanitizeToolName(name) {
  const value = String(name ?? '').replace(/[`\n\r]/g, ' ').trim().slice(0, 60);
  return value === '' ? '工具' : value;
}

function truncateForCard(text, maxChars) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n…（内容较长，完成后继续发送）`;
}

export class ProgressState {
  constructor({ label }) {
    this.label = label;
    this.status = 'thinking';
    this.steps = [];
    this.notes = [];
    this.currentText = '';
    this.waiting = 0;
  }

  #recomputeStatus() {
    if (this.waiting > 0) {
      this.status = 'waiting-approval';
      return;
    }
    if (this.steps.some((step) => step.status === 'running')) {
      this.status = 'tool';
      return;
    }
    if (this.currentText.trim() !== '') {
      this.status = 'answering';
      return;
    }
    this.status = 'thinking';
  }

  apply(event) {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'assistant-start':
        this.currentText = '';
        this.#recomputeStatus();
        break;
      case 'text-delta':
        if (typeof event.delta === 'string' && event.delta !== '') {
          this.currentText += event.delta;
          if (this.waiting === 0) this.status = 'answering';
        }
        break;
      case 'assistant-message':
        if (event.hasToolCalls) {
          const note = (typeof event.text === 'string' ? event.text : this.currentText).replace(/\s+/g, ' ').trim();
          if (note !== '') {
            this.notes.push(note.slice(0, 500));
            if (this.notes.length > 3) this.notes = this.notes.slice(-3);
          }
          this.currentText = '';
          this.status = this.waiting > 0 ? 'waiting-approval' : 'tool';
        } else if (typeof event.text === 'string' && event.text.trim() !== '') {
          this.currentText = event.text;
          if (this.waiting === 0) this.status = 'finalizing';
        }
        break;
      case 'tool-call': {
        const callId = typeof event.callId === 'string' ? event.callId : '';
        this.steps.push({
          callId,
          name: sanitizeToolName(event.name),
          status: 'running',
        });
        if (this.steps.length > 20) this.steps = this.steps.slice(-20);
        if (this.waiting === 0) this.status = 'tool';
        break;
      }
      case 'tool-result': {
        const callId = typeof event.callId === 'string' ? event.callId : '';
        let step = callId ? this.steps.find((item) => item.callId === callId && item.status === 'running') : null;
        if (!step) step = [...this.steps].reverse().find((item) => item.status === 'running');
        if (step) step.status = event.isError ? 'failed' : 'done';
        if (this.waiting === 0) {
          this.status = this.steps.some((item) => item.status === 'running')
            ? 'tool'
            : (this.currentText.trim() !== '' ? 'answering' : 'thinking');
        }
        break;
      }
      case 'paused':
        this.waiting += 1;
        this.status = 'waiting-approval';
        break;
      case 'resumed':
        this.waiting = Math.max(0, this.waiting - 1);
        if (this.waiting === 0) this.#recomputeStatus();
        else this.status = 'waiting-approval';
        break;
      case 'turn-end':
        if (this.waiting === 0 && this.status !== 'tool') this.status = 'finalizing';
        break;
      default:
        break;
    }
  }
}

function buildProcessElements(state) {
  const elements = [];
  if (state.steps.length > 0) {
    const shown = state.steps.slice(-6);
    const lines = shown.map((step) => {
      const mark = step.status === 'done' ? '完成' : (step.status === 'failed' ? '失败' : '进行中');
      return `- 工具 \`${sanitizeToolName(step.name)}\`：${mark}`;
    });
    if (state.steps.length > shown.length) {
      lines.unshift(`- 另有 ${state.steps.length - shown.length} 步已省略`);
    }
    elements.push({ tag: 'markdown', content: neutralizeMentions(lines.join('\n')) });
  }
  if (state.notes.length > 0) {
    const notes = state.notes.slice(-2).map((note) => `> ${note.slice(0, 240)}`);
    elements.push({ tag: 'markdown', content: neutralizeMentions(notes.join('\n')) });
  }
  return elements;
}

export function buildProgressCard({ label, state }) {
  const statusText = STATUS_LABELS[state.status] ?? STATUS_LABELS.thinking;
  const elements = [{ tag: 'markdown', content: `**${statusText}**` }];
  elements.push(...buildProcessElements(state));
  const current = state.currentText.trim();
  if (current !== '') {
    elements.push({ tag: 'markdown', content: neutralizeMentions(truncateForCard(current, 3500)) });
  }
  return buildCardWithElements({ label, elements, template: 'blue' });
}

export function buildFinalCard({ label, state, text }) {
  const elements = [];
  if (state && (state.steps.length > 0 || state.notes.length > 0)) {
    elements.push(...buildProcessElements(state));
  }
  const body = neutralizeMentions(String(text ?? '').trim());
  elements.push({ tag: 'markdown', content: body === '' ? '…' : body });
  return buildCardWithElements({ label, elements, template: 'blue' });
}
