# 飞书 AI 同事：会话级模型与思考等级切换

状态：已实现（2026-12-31；自动化测试通过，真机验收待执行）
什么时候读我：实现、评审或排查同事主/辅助模型、思考等级、同事默认模型配置与 `chat_model_state` 时读。

## 背景与目标

用户希望像切换工作区一样，在对话中切换同事当前会话使用的模型和思考等级，且不影响其他会话；同时支持为每个同事设置默认模型配置。主模型与辅助模型拆成两套配置，两者都可以在对话中切换。

## 已确认结论

| 主题 | 结论 |
| --- | --- |
| 作用域 | 「同事 + 聊天 + 话题」即 `chatKey`（`colleagueId:chatId` 或带 `threadKey`）。状态存入 SQLite，重启或切换工作区后仍保留。 |
| 角色拆分 | `primary` 为主模型（正式回复）；`auxiliary` 为辅助模型（Gate 判断/计划、记忆摘要、卡片拆分、会话接续判定、附件自动审核）。两者独立解析、独立覆盖。 |
| 生效时机 | 主模型切换从下一条模型请求起生效，不新建会话、不打断当前回复；辅助模型从下一次轻量调用起生效。 |
| 触发方式 | 由同事在对话中调用 `colleague_switch_model` 工具触发，不设管理员限制。用户说「把默认模型设为 X」按切换当前对话处理；同事不得修改同事默认值或 DSH 全局设置。 |
| 优先级 | 对话覆盖 > 同事默认 > DSH 全局默认（主模型）/ DSH 共享辅助模型（辅助模型）。没有显式配置且未被覆盖时，主模型保留 DSH 会话记录的模型；辅助模型共享槽位不可用时回退到当前主模型的最低支持档（优先取当前会话已加载的主模型记录，取不到再回退 DSH 全局默认）。 |
| 同事默认配置 | `models.primary` / `models.auxiliary` 每项为 `{ provider, model, reasoningEffort? }`。保存时校验提供方、模型与思考等级；修改默认或恢复默认后，未单独覆盖的已有对话下一条回复跟随新默认。 |
| 恢复默认 | 工具 `action: "reset"` 或设置界面取消勾选，写入 `following_default = true`（无显式默认时回落到会话记录/共享默认）。清除会话重置不删除模型覆盖；群组被停用（`set_group_allowed` 或配置保存移除 allow）或执行全量清理时清理；删除同事保留本地数据库与工作区，模型覆盖一并保留（与 `chat_workspaces` 一致）。 |
| 校验与降级 | 模型目录由 DSH `listProviders` / `listModels` / `resolveModelInfo` 构建，带 TTL 缓存；刷新失败保留旧缓存并返回错误。模型不可用、档位不支持或目录读取失败时拒绝切换并给出可读原因。 |
| 界面 | 设置页的同事表单增加「默认主模型」「默认辅助模型」两组选择（提供方、模型、思考等级），支持启用/取消、跟随全局/共享默认；模型目录暂不可用时仍可清除已有配置。 |

## 数据模型

SQLite schema 升至 v33，新增 `chat_model_state`：

| 字段 | 说明 |
| --- | --- |
| `chat_key` | 作用域键（`colleagueId:chatId` 或带 `threadKey`） |
| `role` | `primary` / `auxiliary` |
| `following_default` | `1` 表示跟随默认；`0` 表示显式覆盖 |
| `provider` / `model` / `reasoning_effort` | 显式覆盖的选择；跟随默认时为 `NULL` |
| `updated_at` | 更新时间 |

主键为 `(chat_key, role)`。清理接口：`deleteChatModelState`、`deleteChatModelStatesForChat`、`clearColleagueChatModelStates`；`purgeAllContent` 统计加入 `chatModelState`。

## 实现要点

- `src/shared/config.js`：`MODEL_ROLES`、`normalizeModelSelection`、`normalizeModels`、`mergeModelsPatch`；`normalizeColleague` 校验 `models`，`mergeColleaguePatch` 按角色深合并，`null` 清除对应角色或整个 `models`。
- `src/host/model-selection.js`：`ModelSelectionError`、`modelSelectionsEqual`、`selectionFromChatState`、`resolvePrimaryModelState`、`resolveAuxiliaryModelState`、`resolveModelCapabilities`、`assertEffortSupported`、`validateModelSelection`、`validateColleagueModels`、`resolvePrimarySwitch`、`ModelCatalog`。
- `src/host/sqlite.js`：`chat_model_state` 表与 v33 迁移；`getChatModelState`、`listChatModelStates`、`setChatModelOverride`、`setChatModelFollowingDefault`、`deleteChatModelState`、`deleteChatModelStatesForChat`、`clearColleagueChatModelStates`；`purgeAllContent` 清理该表。
- `src/host/llm-client.js`：`DirectLlm` 支持 `resolvePrimary` / `resolveAuxiliary` / `rootCtx`；显式辅助配置优先，其次通过 `AuxiliaryModel.bindSlot(ctx, AUXILIARY_TASK, 'bundle')` 使用 DSH 共享辅助槽位，最后回退到主模型最低思考等级；补充模型目录查询封装。
- `src/host/agent-runtime.js`：注册 `colleague_switch_model`（`role`、`action`、`provider`、`model`、`reasoningEffort`）；系统提示词新增 `colleague:model`（order 185）；`#resolveRunPrimaryModel` / `#applyPrimarySelection` 根据覆盖、同事默认、全局默认或会话记录解析主模型，切换通过 `agent.model.select` 生效；辅助模型独立设置；`threadKey` 透传到 Gate、卡片拆分、接续判定、附件审核、记忆摘要与回复管道。
- `src/host/index.js`：接入 `ModelCatalog`、`resolveScopeModels`、`resolveLivePrimarySelection`；`saveColleague` 通过 `validateColleagueModels` 校验并返回 400 可读错误，更新已有同事统一走 `compareAndWriteColleague` 防并发覆盖，移除 allow 群时清理该群模型覆盖与工作区；`getState` 输出 `modelCatalog`。
- `src/host/config-tools.js`：`colleague_config` 的 schema / update 支持 `models`（按角色、`null` 清除），`sanitizeColleague` 输出已配置的 `models`。
- `client.js`：同事表单新增默认主/辅助模型选择、跟随默认/恢复默认交互、模型目录刷新及中英文 i18n 文案。
- 轻量调用链路（`gate.js`、`memory.js`、`card-split.js`、`card-continuation.js`、`card-mapping-observer.js`、`outbound-review.js`、`reply-pipeline.js`）均传入 `scope`，使辅助模型覆盖按聊天/话题生效。

## 测试覆盖

- `test/model-selection.test.mjs`：配置规范化与合并、主/辅助状态解析、切换档位继承、同事模型校验、`ModelCatalog` 缓存/刷新/部分失败、`DirectLlm` 显式/共享槽位/回退解析。
- `test/agent-runtime.test.mjs`：主模型按对话覆盖与默认解析、旧会话记录保留、`colleague_switch_model` 的 set/reset 与校验、辅助模型切换与重置、系统提示词 `colleague:model` 段落。
- `test/sqlite.test.mjs`：`chat_model_state` 持久化、按角色/聊天/话题隔离、跟随默认、清理与 v33 迁移。
- `test/config-tools.test.mjs`：`colleague_config` 的 models 保存、清除、校验与 state 输出。
- `test/service.test.mjs`：`saveColleague` 按 DSH 模型目录校验、保存、保留与清除。
- `test/service.test.mjs`：并发保存 CAS（校验挂起期间的并发修改不覆盖）、移除 allow 群清理模型覆盖与工作区。
- `test/gate.test.mjs`：模型目录读取失败时的可读警告。

## 已知边界与待验证

- 真机验收待执行：在真实飞书群中切换主/辅助模型与思考等级，确认下一条回复/轻量调用使用新配置，且重启 DSH 或切换工作区后保留。
- 共享辅助模型槽位通过 `AuxiliaryModel.bindSlot` 接入；不同 DSH 版本的 `auxiliaryModel` 服务结构可能变化，失败时回退主模型最低档。
- 同事默认模型变更后，已显式覆盖的会话保持原选择；需要用户在该会话中恢复默认才会跟随新默认。
- 清理范围：群组被禁用或全量清理时清理模型覆盖；会话重置不清理。
