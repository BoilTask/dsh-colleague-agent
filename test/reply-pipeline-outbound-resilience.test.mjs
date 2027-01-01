import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createActions,
  createCardKitGateway,
  message,
  setup,
  settle,
  waitFor,
} from './reply-pipeline-test-helpers.mjs';

test('CardKit progress stream retries a local pre-send rejection instead of freezing the card', async (t) => {
  let attempts = 0;
  const gateway = createCardKitGateway({
    onUpdateEntity: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { status: 'rejected', reasonKind: 'pre-send-local', error: new Error('机器人尚未连接') };
      }
      return { cardId: 'card_1' };
    },
  });
  gateway.outbound = {
    updateCardEntity: (...args) => gateway.updateCardEntity(...args),
  };
  let ctx = null;
  const actions = createActions(async ({ onProgress }) => {
    onProgress({ type: 'tool-call', name: 'pwsh', arguments: '{"description":"列出文件"}' });
    await settle();
    assert.equal(attempts, 1);
    ctx.state.now += 1_500;
    await ctx.scheduler.runPending();
    await settle();
    return { text: '完成', sessionId: 'session-retry' };
  });
  ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_retry1' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);

  assert.deepEqual(gateway.cardkitOps.slice(0, 1).map((op) => op.sequence), [1]);
  assert.ok(attempts >= 2, 'first local rejection must be retried');
  assert.ok(gateway.entityUpdates.length >= 1);
  assert.ok(ctx.logger.warnings.some((line) => line.includes('CardKit 进度卡片更新失败')));
});

test('pipeline falls back to direct gateway calls when reading gateway.outbound throws', async (t) => {
  const gateway = createCardKitGateway();
  Object.defineProperty(gateway, 'outbound', {
    configurable: true,
    get() {
      throw new TypeError('读取 outbound 失败');
    },
  });
  const actions = createActions(async ({ onProgress }) => {
    onProgress({ type: 'tool-call', name: 'pwsh', arguments: '{"description":"检查"}' });
    await settle();
    return { text: '已处理', sessionId: 'session-fallback' };
  });
  const ctx = setup(t, { gateway, actions });
  ctx.pipeline.accept(ctx.state.colleague, message({ messageId: 'feishu:om_fallback1' }), ctx.store);
  await ctx.scheduler.runPending();
  await waitFor(() => gateway.reactionsRemoved.length === 1);

  assert.ok(gateway.entityUpdates.length >= 1);
  assert.ok(ctx.logger.warnings.some((line) => line.includes('读取聊天平台出站接口失败')));
  assert.equal(ctx.store.entries().at(-1).status, 'sent');
});
