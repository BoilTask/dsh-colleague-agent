# AI 同事受控代发（其他 Agent 以同事身份发送）

- 状态：已实现（2026-12-30）
- 决定人：用户（2026-12-30 确认做 A：代发调用方写好的内容）
- 什么时候读我：修改 `colleague_send_message`、`allowAgentSend` 或 `agent_outbox` 前读。

## 要解决什么

其他 DSH Agent 需要把已经写好的内容通过某位 AI 同事的飞书机器人身份发到群里（如汇总卡片、通知、交接结果）。此前只能靠人在飞书里 @ 同事触发回复，或者绕开插件直接拿机器人凭据调用 OpenAPI，绕过群白名单、出站记录、限频、脱敏与审批。

## 边界（v1）

- **做**：`colleague_send_message` 工具，调用方提供完整的文本或卡片内容，由指定同事的机器人身份发送到该同事 `groups.allow` 中的群。
- **不做**：不让同事 AI 参与生成/改写；不写入同事对话上下文或记忆；不触发 Gate/回复流程；不开放私聊或任意 chatId；不提供配置、人设、工作区修改；不做消息更新、撤回、附件与主题回复。
- **归属**：内容由调用方负责，可传 `attribution` 标注来源；工具输出与 outbox 记录保留来源 Agent id。

## 为什么不做「把任务交给同事 AI 生成」（B）

用户 2026-12-30 定：B 是 A 的更通用形态，但暂不做。其他 Agent 自己就有办事能力，通常无需把任务委派给 AI 同事；只有在同事独占某项能力时才有必要经由它——这次就是只有同事的机器人身份能发卡片（群内机器人发送）。因此通道只承接调用方写好的内容，不承担任务委派、代写或代答。

## 开关与校验

- 同事配置新增 `allowAgentSend`（布尔，默认 `false`）。可在设置页勾选，也可用 `colleague_config` 的 `update` 设置。
- 已显式开启且 `enabled=true`；目标群必须在 `groups.allow`；同事 id 或显示名需唯一。
- 同事自身会话在 `COLLEAGUE_DENIED_TOOL_NAMES` 的 deny 列表与工具执行前校验两处被禁止调用，避免自我触发。

## 工具与通道

工具 `colleague_send_message` 参数：

| 字段 | 说明 |
| --- | --- |
| `colleague` | 同事 id 或显示名 |
| `chatId` | 目标群 `oc_...`，必须在 `groups.allow` |
| `kind` | `text` 或 `card` |
| `text` | `kind=text` 必填，最多 4000 字（含来源标注） |
| `card` | `kind=card` 必填，飞书互动卡片原始 JSON，最多 30KB |
| `attribution` | 可选来源标注，最多 120 字 |
| `idempotencyKey` | 可选幂等键，最多 100 字；已发送则返回原 `message_id` |

发送实现：`FeishuColleagueService.sendAsColleague()` 校验并规范化内容后调用 `FeishuGateway.sendText()` 或新增的 `FeishuGateway.sendCard()`（`im.v1.message.create`，`msg_type=interactive`）。卡片 JSON 由网关既有 `serializeCard()` 序列化并限制 30KB。

## 安全与可靠性

- **脱敏**：文本与 Card JSON 的所有字符串值经 `redactSensitiveText()`（含环境已知密钥）处理后再发送与落库；已知密钥不进入日志。
- **幂等**：每次代发带 `dedupeKey` 写入 SQLite；相同键已 `sent` 返回原 `message_id`，其余状态拒绝并提示“不自动重试”。
- **限频**：同一同事同一群 3 秒内最多一次代发（独立于回复管线的 30 秒 guard）。
- **审计**：新增 `agent_outbox` 表（schema v13），记录 chat、msg_type、脱敏后的 content、attribution、origin、状态、provider_message_id、错误、时间。状态：`pending/sending/sent/failed/unknown`。网关结果未知记 `unknown`，后续同键不重试。
- **上下文隔离**：不写 `outbox`（回复上下文/话题召回所用），不写 `messages`，不经过回复管线。

## 落点

- `src/shared/config.js`：`allowAgentSend` 规范化，默认 `false`。
- `src/host/config-tools.js`：新增 `colleague_send_message` 工具定义、参数 schema、`allowAgentSend` 更新白名单与 state 输出；导出 `AGENT_SEND_TOOL_NAME`、`COLLEAGUE_DENIED_TOOL_NAMES`。
- `src/host/agent-runtime.js`：同事 Agent 的 deny 列表加入代发工具。
- `src/host/feishu-gateway.js`：新增 `sendCard()`。
- `src/host/index.js`：新增 `sendAsColleague()`（校验、脱敏、幂等、限频、审计、归属标注）。
- `src/host/sqlite.js`：schema v13 新增 `agent_outbox` 与读写方法。
- `client.js`：设置页新增“允许其他 Agent 代发消息”勾选与提示文案（中/英）。
- `README.md`：能力说明。
- 测试：`test/agent-send.test.mjs`（新增）、`config.test.mjs`、`config-tools.test.mjs`、`feishu-gateway.test.mjs`、`sqlite.test.mjs`、`agent-runtime.test.mjs`。

## 验收

- `npm test` 全部通过（447 项，含新增）。
- 实测（2026-12-30）：重载插件后为 示例机器人（`colleague-demo01`）开启 `allowAgentSend`；由子代理调用 `colleague_send_message` 向 `oc_demo00000000000000000000000000` 代发测试卡片，返回 `om_demo00000000000000000000000000`。回读消息：`msg_type=interactive`、发送者为 `小同的机器人`、正文末尾自动带来源标注。示例机器人 的 SQLite 升至 `user_version=13`，`agent_outbox` 留有 1 条 `status=sent`、`origin=agent:<子代理会话 id>` 的记录。

## 回退

- 关闭某同事的 `allowAgentSend` 即可停止该同事的代发；完全回退可回滚本次提交。`agent_outbox` 表只增不删，旧版本打开 v13 数据库会因版本高于支持版本拒绝（回退代码前需按既有迁移策略处理）。
