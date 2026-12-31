// npm test 通过 --import 预加载：测试进程关闭 SQLite 同步落盘，省去每次提交的 fsync；生产不加载本文件。
process.env.DSH_TEST_SQLITE_SYNCHRONOUS = 'OFF';

// Node 22 的 test runner 在事件循环清空时会把仍 pending 的用例标记为 cancelledByParent。
// 业务代码的部分超时定时器会 unref()（避免长驻进程被定时器吊住）；测试里等待这些定时器触发时，
// 需要让它们保持引用，否则用例会被误取消。只在测试进程生效，生产代码行为不变。
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const keepReferenced = (create) => function patchedTimerFactory(...args) {
  const timer = create(...args);
  if (timer && typeof timer.unref === 'function') {
    timer.unref = () => timer;
  }
  return timer;
};
globalThis.setTimeout = keepReferenced(realSetTimeout);
globalThis.setInterval = keepReferenced(realSetInterval);
