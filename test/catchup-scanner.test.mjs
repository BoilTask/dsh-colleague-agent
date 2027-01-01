import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CatchupScanner } from '../src/host/catchup-scanner.js';

const NOW = 1_800_000_000_000;

function makeHarness({ pages, now = NOW, allowedGroups = ['feishu:oc_g'] } = {}) {
  const db = new DatabaseSync(':memory:');
  const calls = [];
  let clock = now;
  let pageIndex = 0;
  const inserted = [];
  const eligible = [];
  const gateway = {
    getStatus() { return { state: 'connected', botOpenId: 'ou_bot', appId: 'cli_x' }; },
    async listChatMessagesWindow(colleagueId, chatId, options) {
      calls.push({ colleagueId, chatId, ...options });
      const handler = typeof pages === 'function' ? pages : () => pages[pageIndex++];
      return await handler(options);
    },
  };
  const store = {
    recordInboundMessage(message) {
      inserted.push(message);
      return { inserted: true };
    },
  };
  const scanner = new CatchupScanner({
    db, colleagueId: 'col1', gateway, store, allowedGroups,
    logger: { info() {}, warn() {} }, now: () => clock,
    normalize: (item, chatId, chatType) => ({
      messageId: item.message_id,
      chatId,
      chatType,
      senderType: item.sender_type ?? 'user',
      mentionedAccount: item.mentioned === true,
      contentText: item.text ?? '',
      createdAt: item.createdAt ?? clock - 1000,
    }),
    onEligible: (message) => eligible.push(message),
  });
  return {
    db, scanner, calls, inserted, eligible,
    setNow(value) { clock = value; },
    get now() { return clock; },
  };
}

test('catchup scanner paginates, enqueues only fresh eligible messages, and completes watermark', async () => {
  const old = { message_id: 'feishu:om_old', text: '旧消息', mentioned: true, createdAt: NOW - 30 * 60 * 1000 };
  const fresh = { message_id: 'feishu:om_fresh', text: '@_user_1 帮我处理', mentioned: true, createdAt: NOW - 1000 };
  const p2p = { message_id: 'feishu:om_p2p', text: '私聊问题', mentioned: false, sender_type: 'user', createdAt: NOW - 500 };
  let call = 0;
  const h = makeHarness({
    pages: () => {
      call += 1;
      if (call === 1) return { items: [old], hasMore: true, pageToken: 'p1' };
      if (call === 2) return { items: [fresh], hasMore: true, pageToken: 'p2' };
      return { items: [{ message_id: 'feishu:om_bot', sender_type: 'bot', mentioned: true, createdAt: NOW - 100 }], hasMore: false, pageToken: '' };
    },
  });
  const result = await h.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(result.status, 'idle');
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.calls.map((item) => item.pageToken), ['', 'p1', 'p2']);
  assert.deepEqual(h.eligible.map((message) => message.messageId), ['feishu:om_fresh']);
  const row = h.scanner.getRow('feishu:oc_g');
  assert.equal(row.scan_status, 'idle');
  assert.equal(row.covered_until, NOW);
  assert.equal(row.last_scan_finished_at, NOW);
  assert.deepEqual(row.seen, []);
  assert.equal(row.scan_restarts, 0);
});

test('catchup scanner resumes persisted scanning token after transport failure', async () => {
  let failNext = false;
  const h = makeHarness({
    pages: (options) => {
      if (options.pageToken === '') {
        if (failNext) throw Object.assign(new Error('network timeout'), { outcome: 'unknown' });
        return { items: [{ message_id: 'feishu:om_1', mentioned: true, createdAt: NOW - 1000 }], hasMore: true, pageToken: 'next' };
      }
      if (failNext) throw Object.assign(new Error('network down'), { outcome: 'unknown' });
      return { items: [{ message_id: 'feishu:om_2', mentioned: true, createdAt: NOW - 500 }], hasMore: false, pageToken: '' };
    },
  });
  // Force budget pause after first page by returning 201 items on the first page.
  let first = true;
  const h2 = makeHarness({
    pages: (options) => {
      if (options.pageToken === '') {
        if (failNext) throw Object.assign(new Error('network timeout'), { outcome: 'unknown' });
        return { items: Array.from({ length: 201 }, (_, index) => ({ message_id: `om_${index}`, mentioned: true, createdAt: NOW - 1000 })), hasMore: true, pageToken: 'next' };
      }
      if (failNext) throw Object.assign(new Error('network down'), { outcome: 'unknown' });
      return { items: [{ message_id: 'feishu:om_last', mentioned: true, createdAt: NOW - 500 }], hasMore: false, pageToken: '' };
    },
  });
  failNext = true;
  const failed = await h2.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(failed.status, 'paused_retry');
  const afterFail = h2.scanner.getRow('feishu:oc_g');
  assert.equal(afterFail.scan_status, 'paused_retry');
  assert.ok(afterFail.scan_next_at > NOW);
  assert.equal(afterFail.transport_failures, 1);
  assert.equal(afterFail.covered_until, 0);
  // Retry after backoff: gateways returns first page again; budget pause leaves scanning with token.
  failNext = false;
  h2.setNow(afterFail.scan_next_at);
  const retried = await h2.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(retried.status, 'scanning');
  const paused = h2.scanner.getRow('feishu:oc_g');
  assert.equal(paused.scan_page_token, 'next');
  assert.ok(paused.seen.includes('next'));
  // New scanner instance resumes from persisted token and completes.
  const resumed = new CatchupScanner({
    db: h2.db, colleagueId: 'col1', gateway: h2.scanner.gateway, store: h2.scanner.store,
    allowedGroups: ['feishu:oc_g'], logger: { info() {}, warn() {} }, now: () => NOW + 100_000,
    normalize: (item, chatId, chatType) => ({
      messageId: item.message_id, chatId, chatType, senderType: 'user', mentionedAccount: true, createdAt: NOW - 10,
    }), onEligible: () => {},
  });
  const done = await resumed.scanChat('feishu:oc_g', 'group');
  assert.equal(done.status, 'idle');
  assert.equal(resumed.getRow('feishu:oc_g').covered_until, NOW);
  assert.equal(h2.calls.at(-1).pageToken, 'next');
  void h; void first;
});

test('catchup scanner treats token loops and invalid responses as protocol failures and locks after three', async () => {
  let pages = [];
  const h = makeHarness({ pages: (options) => pages(options) });
  pages = () => ({ items: [], hasMore: true, pageToken: 'loop' });
  const first = await h.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(first.status, 'paused_retry');
  let row = h.scanner.getRow('feishu:oc_g');
  assert.equal(row.scan_restarts, 1);
  assert.equal(row.scan_page_token, null);
  assert.equal(row.scan_error, 'page_token_loop');
  const firstNext = row.scan_next_at;
  assert.equal(firstNext, NOW + 30_000);
  // Retry 2 -> paused_retry (new version restarts from scan_start_at).
  h.setNow(firstNext);
  const second = await h.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(second.status, 'paused_retry');
  row = h.scanner.getRow('feishu:oc_g');
  assert.equal(row.scan_restarts, 2);
  assert.equal(row.scan_next_at, firstNext + 120_000);
  // Retry 3 -> paused_locked, no automatic unlock.
  h.setNow(row.scan_next_at);
  const third = await h.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(third.status, 'paused_locked');
  row = h.scanner.getRow('feishu:oc_g');
  assert.equal(row.scan_status, 'paused_locked');
  assert.equal(row.scan_restarts, 3);
  const beforeCalls = h.calls.length;
  h.setNow(NOW + 24 * 60 * 60 * 1000);
  const locked = await h.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(locked.status, 'paused_locked');
  assert.equal(h.calls.length, beforeCalls);
});

test('catchup scanner handles protocol errors from gateway and invalid end token', async () => {
  const h = makeHarness({
    pages: () => {
      const error = new Error('bad response');
      error.protocol = true;
      throw error;
    },
  });
  const result = await h.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(result.status, 'paused_retry');
  const row = h.scanner.getRow('feishu:oc_g');
  assert.equal(row.scan_restarts, 1);
  assert.match(row.scan_error, /bad response/);

  const h2 = makeHarness({ pages: () => ({ items: [], hasMore: false, pageToken: 'unexpected' }) });
  const ended = await h2.scanner.scanChat('feishu:oc_g', 'group');
  assert.equal(ended.status, 'paused_retry');
  assert.equal(h2.scanner.getRow('feishu:oc_g').scan_error, 'end_with_token');
});

test('paused_locked chat can be unlocked by explicit rescan and records a new version', async () => {
  const h = makeHarness({
    pages: () => {
      const error = new Error('bad response');
      error.protocol = true;
      throw error;
    },
  });
  await h.scanner.scanChat('feishu:oc_g', 'group');
  let retryRow = h.scanner.getRow('feishu:oc_g');
  h.setNow(retryRow.scan_next_at);
  await h.scanner.scanChat('feishu:oc_g', 'group');
  retryRow = h.scanner.getRow('feishu:oc_g');
  h.setNow(retryRow.scan_next_at);
  await h.scanner.scanChat('feishu:oc_g', 'group');
  const row = h.scanner.getRow('feishu:oc_g');
  assert.equal(row.scan_status, 'paused_locked');
  const versionBefore = row.scan_version;
  const unlockAt = row.scan_next_at + 60_000;
  const unlocked = h.scanner.unlockChat('feishu:oc_g', { now: unlockAt });
  assert.equal(unlocked.scan_status, 'scanning');
  assert.equal(unlocked.scan_version, versionBefore + 1);
  assert.equal(unlocked.scan_restarts, 0);
  assert.equal(unlocked.scan_error, null);
  assert.equal(unlocked.scan_start_at, Math.max(row.covered_until, unlockAt - 10 * 60 * 1000));
  assert.equal(unlocked.scan_upper_at, unlockAt);
  assert.equal(h.scanner.unlockChat('feishu:oc_missing'), null);
});
