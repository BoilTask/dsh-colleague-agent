// npm test 通过 --import 预加载：测试进程关闭 SQLite 同步落盘，省去每次提交的 fsync；生产不加载本文件。
process.env.DSH_TEST_SQLITE_SYNCHRONOUS = 'OFF';
