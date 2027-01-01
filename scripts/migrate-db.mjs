import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openColleagueStore } from '../src/host/sqlite.js';

function usage() {
  console.error('用法：npm run migrate:db -- <state.sqlite 路径>');
}

const target = process.argv[2];
if (typeof target !== 'string' || target.trim() === '') {
  usage();
  process.exit(2);
}
const dbPath = path.resolve(target.trim());
if (!existsSync(dbPath)) {
  console.error(`找不到数据库文件：${dbPath}`);
  process.exit(2);
}

let before = null;
const probe = new DatabaseSync(dbPath, { readOnly: true });
try {
  before = Number(probe.prepare('PRAGMA user_version').get().user_version);
} finally {
  probe.close();
}

let store;
try {
  store = openColleagueStore({ dbPath });
} catch (error) {
  console.error(`迁移失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
try {
  const after = Number(store.db.prepare('PRAGMA user_version').get().user_version);
  const backup = before > 0 ? `${dbPath}.v${before}.bak` : null;
  console.log(`迁移完成：schema ${before} -> ${after}`);
  if (backup && existsSync(backup)) console.log(`迁移前备份：${backup}`);
} finally {
  store.close();
}
