# 飞书 ID 统一迁移（schema 35）

状态：已实现（2027-01-01，schema 35，自动化测试通过，真机重载验收待执行）。

什么时候读我：准备接第二个聊天平台、修改 ID/键格式、新增带 `chat_id`/`message_id` 的表，或排查迁移后会话、卡片、outbox 对不上时。

## 结论

- 内部统一使用全局唯一字符串 ID：`平台:原生ID`。飞书 chat/message/thread 统一为 `feishu:oc_xxx`、`feishu:om_xxx`、`feishu:omt_xxx`。
- 只迁 chat 和 message 类 ID；用户 ID（`ou_...`）、App ID、CardKit 卡片实体 ID、表情 ID、上传资源 key 保持原生格式。
- 飞书适配器是平台边界：出站调用前剥掉 `feishu:`，读取结果和入站事件补回 `feishu:`。业务代码只处理统一 ID。
- 旧裸飞书 ID 在入口和存储层自动补前缀，存量 DSH 会话日志不需要改写。

## 为什么不按平台分表

会话、工作区和模型键都包含同事 ID，而一个同事只绑定一个渠道，这些键本来就按同事隔离。真正需要全局唯一的位置是主键/唯一键只由 ID 构成的表和以 ID 为键的内存映射；`colleague` / `shared` 记忆还要求跨平台共享。按平台分表只能解决存储层主键冲突，内存映射、共享表、配置和工具参数仍然需要平台维度，而且每接一个平台都要复制表结构和迁移。统一带前缀的字符串 ID 在所有位置（SQLite、Map、Set、JSON、配置、日志）一次生效，新增平台只需要适配器。

## 统一 ID 规则

实现集中在 `src/shared/platform-ids.js`，`src/host/channels/conversation.js` 继续导出给宿主代码：

- `platformChatId(platform, id)` / `platformMessageId(platform, id)`：没有命名空间时加 `${platform}:`；已有任意命名空间时保持不变（幂等）。
- `canonicalChatId` / `canonicalMessageId` / `canonicalThreadKey`：默认平台 `feishu`，供存储和工具输入双读。
- `toNativeChatId` / `toNativeMessageId` / `nativeId`：只剥掉当前平台的命名空间，供网关出站使用。
- `rewriteFeishuTokens`：把字符串里未带前缀的 `oc_` / `om_` / `omt_` 片段补成 `feishu:`，用于迁移旧拼接键和事件 ID。

## 边界转换

- **出站**：`FeishuChannelAdapter` 对回复、发消息、更新卡片、表情、媒体、历史读取、聊天信息、回源、清理客户端和 `outbound` 结构化调用统一把第一个 chat/message 参数转成原生 ID；返回值里的 `providerMessageId`、`messageId` 和消息对象的 `message_id`/`chat_id`/`thread_id`/`root_id`/`parent_id` 转回统一 ID。同步网关方法保持同步返回。
- **入站事件**：服务在归一化后把消息、撤回、机器人入群/离群、群信息更新事件里的 chat/message/thread ID 转成统一 ID；由 ID 派生的兜底事件 ID 同步改写。
- **卡片回调**：服务在交给审批/提问 broker 前改写回调里的 `open_chat_id`（含 `event.context`）。
- **历史与回源**：`normalizeHistoryMessage` 和适配器读取结果都会补齐统一 ID。
- **配置**：`groups.allow` 在加载和写入时规范为 `feishu:oc_...`；输入仍接受旧裸 `oc_...`。配置文件在下次保存时落盘为统一格式。
- **会话键**：`workspaceChatKey`、`resolveLivePrimarySelection` 和 `agent-runtime` 的会话键都由统一 chat/thread ID 组成；`runAction` 入口先规范化 `chatId` 和 `threadKey`。

## schema 35 迁移

`migrateFeishuIds` 在 `sqlite.js` 的升级事务内、所有辅助表 ensure 之后执行；旧库仍走已有的迁移前备份（`.v<旧版本>.bak` + 清单校验），整个升级单事务，失败回滚并保留备份。

覆盖的表和字段：

- `messages`：`message_id`、`chat_id`、`thread_id`、`root_id`、`parent_id`；`messages_fts.message_id` 同步改写，保证 FTS 联表仍能命中。旧版本缺少 `thread_id` 等列时只迁移实际存在的列。
- `seen_events`：`message_id`、`event_id`（含 `recall:`、`history-backfill:`、`recall-tombstone:` 等派生事件 ID）。
- `pending_groups`：`chat_id`、`added_by_event_id`。
- `outbox`：`chat_id`、`reply_to_message_id`、`provider_message_id`、`dedupe_key`、`[final-carrier:card:...]` 控制文本。
- `agent_outbox`：`chat_id`、`provider_message_id`；用户提供的 `dedupe_key` 不改。
- `agent_sessions` / `chat_workspaces` / `chat_model_state`：`session_key` / `chat_key` 中的聊天与话题 ID。
- `chat_auth`、`chat_watermarks`、`chat_summaries`、`summary_generations`：`chat_id`、话题键、消息指针。
- `enable_intents`、`gate_decisions`、`reply_guard_events`、`reply_sends`：`chat_id`、触发消息、JSON 消息数组。
- `reply_runs` / `reply_cards`：`chat_id`、`thread_key`、触发/回复/卡片消息 ID、触发消息 JSON 数组、`dedupe_key`。
- `pending_approvals` / `question_requests` / `attachment_reviews`：`chat_id`、`message_id` 和 `payload_json` 里的 `chatId`、`messageId`、`replyToMessageId`。
- `pending_config_change`：`chat_id`、`operation_json` 里的 `chatId`。
- `message_reactions`、`protected_messages`、`memories`（`chat_id` 与 `source_message_ids` JSON）。
- 非飞书记忆和消息按各自 `platform` 补前缀，不会变成 `feishu:`；`memories.chat_id = 'global'` 是同事级/共享记忆的哨兵值，保持原样。

结构化键（回复键、outbox/卡片去重键、会话键）先按行内已知的旧 chat/message ID 做精确替换，再用 `rewriteFeishuTokens` 兜底。键解析正则允许 chat/message 前带一个平台命名空间；`parseAnswerBaseKey` / `parseCardKey` 仍接受旧裸键并在解析时补齐。

## 双读兼容

- 存储层主要读写入口（消息、群、outbox、会话/工作区/模型键、摘要、记忆、审批/提问/附件记录）接受旧裸飞书 ID；返回统一 ID。
- `colleague_history_search` 的 `message_ids`、`colleague_memory_save` 的 `source_message_ids`、`colleague_read_attachments` 的 `message_id` 都会规范化后再查询。
- 旧 DSH 会话日志里的裸 ID 不会重写；DSH sessionId 保持不变，只更新 SQLite 中的会话映射键。旧日志中的裸 ID 再次交给工具时按上面的入口规则解析。
- 迁移前已有的待处理配置变更若因 `groups.allow` 指纹变化无法确认，会按既有安全路径拒绝而不是误写。

## 验证与回退

- `test/feishu-id-migration.test.mjs` 构造带全部相关表和拼接键的 v34 数据库，验证升级到 35 后所有字段、JSON、FTS 搜索、其他平台数据和非飞书保留规则；同时验证再次打开幂等、`.v34.bak` 可读且仍为 v34。
- 同一文件验证迁移冲突时事务回滚、数据库版本仍为 34、原始行未被改写、备份保留。
- `test/channels.test.mjs` 验证适配器出站剥前缀、入站读取补前缀、同步方法保持同步、清理客户端和结构化出站结果；并验证旧配置 `groups.allow` 规范化。
- `test/service.test.mjs` 验证服务接收旧裸 ID 的消息、配置和代发请求后按统一 ID 存储。
- 手动迁移：`npm run migrate:db -- <state.sqlite 路径>` 会先读取当前 schema、调用同一套迁移逻辑并打印迁移前后版本与备份路径；失败时非零退出且不提交事务。可用于插件未启动的旧库，或不在当前配置中的遗留库。
- 回退：停止插件后，把迁移前的 `state.sqlite.v<旧版本>.bak` 复制回 `state.sqlite`（同时删除同目录的 `state.sqlite-wal` / `state.sqlite-shm`），再回退代码并启动插件。由于新代码仍接受旧裸 ID，回退后旧版本数据可继续被旧代码读取。

## 接下一个平台的检查单

1. 在适配器构造和读取方法处使用 `platformChatId` / `platformMessageId` 与 `toNative*` 做同样的双向转换；同步方法不要包成 async。
2. 入站事件归一化后立即补齐统一 ID；由 ID 派生的兜底事件 ID 一并处理。
3. 新表凡保存 chat/message/thread ID，都直接存统一 ID；旧数据迁移先按行内已知 ID 精确替换拼接键，再用平台前缀规则兜底。
4. 键解析正则允许一个平台命名空间；需要解析旧键的函数先做前缀补齐。
5. 提供带旧表数据的迁移夹具、FTS/JSON/拼接键断言、失败回滚断言和适配器边界测试。
