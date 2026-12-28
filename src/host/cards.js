export const THINKING_TEXT = '正在思考…';
export const FAILURE_TEXT = '抱歉，这次没能生成回复，请稍后再试。';
export const CANCELLED_TEXT = '已取消这次回复。';

function neutralizeMentions(text) {
  // 模型输出可能带用户内容里的 <at> 标签，避免在卡片里意外 @ 人。
  return text.replace(/<at\b/gi, '＜at').replace(/<\/at>/gi, '＜/at>');
}

export function buildCard({ label, content, template = 'blue' }) {
  const title = typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 60) : 'AI 同事';
  const body = neutralizeMentions(String(content ?? '').trim());
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    body: {
      elements: [
        { tag: 'markdown', content: body === '' ? '…' : body },
      ],
    },
  };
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
