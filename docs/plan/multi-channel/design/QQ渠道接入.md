# QQ 渠道接入

> 状态：已实现（核心收发链路与手机 QQ 扫码绑定）。相关调研见 [QQ与微信接入调研](QQ与微信接入调研.md)。

## 目标与范围

让 AI 同事以腾讯官方 QQ 机器人身份接入 QQ 私聊与群聊，与现有飞书 / Lark 同事并存：

- 每位同事在配置中选择 `channel: 'feishu' | 'qq'`，QQ 同事保存独立的 `qq.appId` / `qq.appSecretRef`，不要求也不读取飞书配置。
- 在设置页通过手机 QQ 扫码绑定机器人：新建 QQ 同事，或为已有 QQ 同事重新绑定机器人凭据。
- QQ 入站消息经过与飞书相同的白名单、待启用群、审批 / 提问文本命令、去重与回复管线；会话与记忆键按 `qq:` 平台前缀隔离。
- QQ 没有飞书卡片、CardKit、表情回应、话题串、消息编辑与历史接口，回复统一走纯文本；审批 / 提问 / 附件审核卡片会降级为可读文本发送。

不在本轮范围：Guild / 频道与频道私信、历史补读、附件下载与上传、图片 / 文件发送、卡片按钮回调、撤回事件、群成员核验。

## 依赖

- 新增 `@tencent-connect/qqbot-nodejs@1.1.0`（MIT，腾讯官方 QQ 开放平台 Node.js SDK，含 WebSocket 网关、消息与媒体 API）。
- 新增 `@tencent-connect/qqbot-connector@1.2.0`（腾讯官方手机 QQ 扫码连接 SDK，用于换取机器人 AppID/AppSecret）。该包 npm `license` 字段为 `UNLICENSED`，本项目仅把它作为运行时依赖从 npm 安装，不修改或内嵌其源码；如后续合规要求更严格，可移除扫码入口并保留手动填写凭据。

## 配置

QQ 同事的配置形状（写入配置文件的部分）：

```json
{
  "id": "example-colleague",
  "label": "QQ 小同",
  "channel": "qq",
  "qq": { "appId": "190000001", "appSecretRef": "DSH_COLLEAGUE_EXAMPLE_COLLEAGUE_QQ_APP_SECRET" },
  "groups": { "allow": ["qq:GROUP_OPENID_EXAMPLE"] },
  "approvals": { "whitelist": ["USER_OPENID_EXAMPLE"] }
}
```

- `qq.appId`：1–128 位字母、数字、下划线或连字符，首字符必须是字母或数字（`QQ_APP_ID_PATTERN`）。
- `qq.appSecretRef`：由插件生成，基础名为 `DSH_COLLEAGUE_<ID>_QQ_APP_SECRET`，轮换时为 `:v2`、`:v3`…；与飞书 `..._APP_SECRET` 分开，避免切换渠道或删除时互相覆盖。App Secret 只存 DSH 凭据库。
- `groups.allow`：必须为 QQ 群 openid（可带 `qq:` 前缀，存储时统一为 `qq:<groupOpenid>`）；不接受飞书 `oc_` 开头的 ID。非法 ID 报 `groups.allow` 校验错误。
- `approvals.whitelist`：QQ 用户 openid（字母、数字、下划线或连字符，可带 `qq:` 前缀，存储时去掉前缀与入站 `senderId` 对齐）；不接受飞书 `ou_` / `oc_` / `om_` 形态。
- 从飞书切换到 QQ（或反向）时必须重新填写 App Secret；仅编辑同一渠道且留空 App Secret 时保持原凭据引用。

设置页“渠道平台”提供“飞书 / QQ”两个选项：QQ 模式下隐藏飞书平台（brand）字段与飞书二维码入口，展示 QQ AppID 提示与 QQ 审批人 / 群启用说明。

### 手机 QQ 扫码绑定

设置页的扫码面板同时支持飞书与 QQ：

1. 点击“扫码添加应用”，在平台下拉中选择 **QQ**，再点击“获取 QQ 绑定二维码”。服务端调用 `startQrConnect`（`displayQrCodeToConsole: false`，`source: 'dsh-colleague-agent'`），把返回的二维码链接渲染为 SVG 放进 `/qq-registration/status` 快照；组件自动轮询并刷新过期二维码，前端再定时查询状态。
2. 状态从 `starting` 变为 `qr_ready`；二维码约 5 分钟过期，`onQrExpired` 时快照标记 `expired: true`，组件刷新并再次回调 `onQrDisplayed` 后恢复。面板不暴露二维码链接以外的凭据信息；`saving` / `succeeded` / `error` 快照均不包含 AppSecret。
3. 手机 QQ 确认后，`onSuccess` 返回 AppID/AppSecret，状态进入 `saving`，服务端完成保存后进入 `succeeded`：
   - 新建模式（未指定同事）：校验同一 QQ 机器人未绑定其他同事，调用 `saveColleague` 创建 `channel: 'qq'` 的同事（默认显示名“QQ 机器人”），凭据写入 QQ 专用引用并自动连接；AppID 重复时返回 `app_exists`，不产生新同事。
   - 更新模式（已有 QQ 同事）：校验目标同事为 QQ 渠道且目标机器人未绑定其他同事；AppID 或 AppSecret 变化时保存到新的 `...:v2` 级凭据引用、更新配置并登记旧引用延迟退役，随后断开旧连接并按新凭据重连；凭据未变化时不轮换引用。人设、群名单与工作区保持不变。
4. 关闭面板或点击取消会调用 `/qq-registration/cancel`，停止组件轮询并忽略迟到回调；开始飞书扫码会取消进行中的 QQ 扫码，反之亦然。
5. 后台接口：`POST /qq-registration/start`（可带 `{ colleagueId }` 表示重新绑定）、`GET /qq-registration/status`、`POST /qq-registration/cancel`；飞书继续使用原有的 `/registration/*`。

手动填写 QQ AppID/AppSecret 的表单方式仍然保留；扫码失败或网络受限时可直接手动配置。

## 连接与消息流

### QqGateway

`src/host/qq-gateway.js` 封装官方 SDK：

- 连接：`new QQBot({ appId, appSecret, accountId: colleague.id, transport: 'websocket', tokenPrefetch: 'sync', markdownSupport: false })`，监听 `ready` / `resumed` / `disconnected` / `error` / `message`。`ready` 或 `resumed` 后状态才变为 `connected`；连接超时（默认 20 秒）失败并停止实例。
- `bot.start()` 在 WebSocket 模式下直到停止才结束，因此连接流程等待 `ready` / `resumed` 与启动失败 / 超时竞态，不直接等待 `start()` 返回。
- 凭据验证：`POST {tokenBaseUrl}/app/getAppAccessToken`（默认 `https://bots.qq.com`），仅在返回 `access_token` 时通过；错误信息会移除 App Secret。
- 断线与重连：SDK 自动重连期间状态为 `reconnecting`；不再恢复时标记 `failed`。`disconnect` / `stopReceiving` / `stopAll` 调用 `bot.stop()` 并收口状态。
- `createCleanupClient` 提供空实现（QQ 没有 CardKit / 表情记录需要清理）。

### 入站消息

`src/host/qq-content.js` 把 SDK 的 `QQBotInboundMessage` 归一化为内部消息：

| 字段 | QQ 来源 |
| --- | --- |
| `platform` | 固定 `qq` |
| `chatType` | `kind: 'group' → 'group'`；`'c2c' → 'p2p'`；Guild / DM 忽略 |
| `chatId` | 群为 `groupOpenid`，私聊为发送者 openid，统一带 `qq:` 前缀 |
| `messageId` | SDK `messageId`，统一带 `qq:` 前缀 |
| `senderId` / `senderType` | `senderId` 原生 openid（不前缀）；`senderIsBot` 为真时 `bot`，否则 `user` |
| `contentText` | 去掉机器人自身 `<@!id>` 提及后的文本；仅含不可读占位（如图片）时为空 |
| `mentions` / `mentionedAccount` | 由 SDK `mentions`（`is_you` 标记）与 `GROUP_AT_MESSAGE_CREATE` 推导 |
| `createdAt` | `timestamp` 转毫秒；秒级时间戳自动乘 1000 |

服务 `handleQqMessageEvent` 复用飞书共用的入站处理方法（`#handleInboundMessage`）：群白名单 → 待启用群 → 去重入库 → 审批 / 提问文本命令 → 回复管线。`handleMessageEvent`（飞书）行为保持不变。

### QQ 群启用规则

QQ 官方机器人没有“机器人被拉入群”事件，`pending_groups.addedBy` 无法由入群事件填充。首版规则：

- 未允许群中的普通消息只记录待启用群，不进入管线。
- `groups.requireAddedByToEnable`（默认开启）时：未允许群中**首个发送启用指令**（`启用本群`、`启用`、`enable`、`enable this group`）的可信真人被视为添加人并完成启用，随后回复启用确认；其他成员的非启用指令消息仍不会启用群。
- 关闭该选项时：未允许群收到任意可信成员消息即自动启用并处理（与飞书语义一致）。
- 管理员也可提前在配置中写入 `groups.allow`，或通过 `colleague_config` 的 `set_group_allowed` 放行。

### 出站与降级

- 回复优先使用被动回复（带 `msg_id` 与递增 `msg_seq`）。单条入站消息的被动回复额度按 QQ 平台限制：私聊 4 条、群聊 5 条；超出后剩余分段改走主动发送（不带 `msg_id`）。被动发送被平台明确拒绝（4xx）时自动重试一次主动发送；结果为未知（超时 / 网络中断）时不重试，避免重复。
- 长文本按 1500 字符切分，优先换行处断开，不拆代理对。
- `replyCard` / `sendCard` 把飞书卡片结构递归提取可读文本后按纯文本发送；`updateCard` 因 QQ 不支持编辑，改为向同一会话补发一条主动文本（找不到会话路由时静默视为完成）。
- 回复目标路由来自入站消息（消息 ID / chat ID），并在连接时用 `groups.allow` 预置群路由；未知会话的主动发送在发送前被拒绝，不会猜测目标。
- 入站消息的回复路由只保存在内存中：进程重启后仅按 `groups.allow` 恢复群路由，旧入站消息的被动回复路由丢失；重启恢复的未完成回复可能因找不到回复目标而失败，新消息不受影响。
- 只有 `replyText` / `replyCard` / `updateCard` / `sendText` / `sendCard` 提供结构化 `outbound` 结果；其它能力返回安全空实现或明确的“不支持”错误。

### 与飞书链路的差异

- `QqGateway` 不接飞书权限基线、成员核验、历史补读与补拉扫描：`#connectColleague`、`#runCatchupFor`、`#runMembershipAudits`、`#backfillGroupHistory` 对非飞书同事跳过；`permissionNotice` 对 QQ 返回 `null`。
- 飞书扫码注册（`startRegistration`）拒绝 QQ 同事，并提示在表单中填写 QQ AppID 与 AppSecret。
- QQ 扫码通过 `/qq-registration/*` 与 `QqRegistrationManager` 独立管理，不影响飞书 `RegistrationManager` 的权限与事件订阅流程。
- `colleague_config` 状态输出增加 `channel`，`brand` / `appId` 按渠道取 `qq` 或 `feishu` 配置。
- 飞书回归测试全部保留；QQ 另有独立测试（见下）。

## 测试

- `test/qq-gateway.test.mjs`：入站归一化、卡片转文本与分段、连接与状态、被动回复 / 主动发送、被动额度与主动回退、卡片降级与更新、凭据验证、断开与重连、不支持能力的空实现、`QqChannelAdapter` 能力声明 / ID 转换 / 注册表路由与 `outbound`。
- `test/qq-registration.test.mjs`：QQ 扫码状态机（开始、二维码就绪与刷新、过期标记、取消与迟到回调、失败与渲染失败、重复机器人、更新模式、释放）。
- `test/qq-service.test.mjs`：保存并连接 QQ 同事（不触碰飞书网关）、QQ 凭据轮换与旧引用退役、渠道切换需重填凭据、QQ 入站私聊 / 群聊进入管线、未允许群不自动启用、首个启用指令成员启用群、群 ID 校验、审批文本命令端到端、扫码新建 / 重复机器人拒绝、已有同事扫码重新绑定 / 同凭据不轮换 / 冲突拒绝。
- `test/admin-api.test.mjs`、`test/client-smoke.test.mjs`：`/qq-registration/*` 路由转发，设置页 QQ 扫码入口与面板文案断言。
- `test/channels.test.mjs`、`test/config.test.mjs`：QQ 配置规范化、非法 ID 拒绝、QQ secret ref 辅助函数与 `channelCredentials`。

所有测试夹具使用占位 AppID、secret、群 openid 与用户 openid，不含真实 QQ 信息。

## 手动试用步骤

1. DSH 设置 → AI 同事，点击“扫码添加应用”，平台选择 **QQ**，用手机 QQ 扫码并选择或创建机器人确认绑定。也可以手动在“添加同事”中选择渠道 **QQ**，填写 QQ 开放平台机器人 AppID 与 AppSecret（开发 / 沙箱环境可用于联调）。
2. 扫码成功会自动创建 QQ 同事并保存凭据；已有 QQ 同事可在卡片上点击“扫码重新绑定”。保存后插件建立 WebSocket 长连接；同事卡片应显示“已连接”。
3. 在编辑表单中把 `groups.allow` 之外的群留给启用指令，或在允许列表里预先写入群 openid。
4. 手机 QQ 私聊机器人发消息，或在 QQ 群里 @机器人 发消息；私聊无需群白名单。未允许群发送“启用本群”后应收到启用确认。
5. 需要审批 / 提问时，机器人发送的是纯文本通知（含审批码 / 问题码）；在聊天中回复 `批准 AB12CD` / `拒绝 AB12CD` 或 `回答 AB12CD …`。
6. 点击“测试连接”：已启用同事会重新连接并校验凭据；暂停状态调用 token 端点验证 AppID / AppSecret。

## 已知限制

- 不支持卡片交互按钮、CardKit 流式、表情回应、话题串、撤回事件、历史消息拉取与回源校验、附件 / 媒体收发、成员核验与飞书式权限补齐。
- 群名称、群模式与成员资料不读取；会话展示回退为 chatId。
- 主动消息受 QQ 平台主动消息额度限制；被动回复超限后改走主动发送可能失败，届时按平台错误返回。
- 长回复按纯文本发送，Markdown 语法可能原样显示（未申请 markdown 权限，避免 `40034090` 拒绝）。
- 扫码绑定依赖腾讯 connector 服务与网络；未配置接入方标识时扫码页默认显示“第三方机器人”。组件不可用时可改用手动填写 AppID / AppSecret。
- QQ 侧连接状态依赖 SDK 事件；若提供方变更 `ready` / `resumed` / `message` 载荷，需要同步更新 `qq-content.js` 的归一化与测试。
