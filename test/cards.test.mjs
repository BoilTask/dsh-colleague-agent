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
