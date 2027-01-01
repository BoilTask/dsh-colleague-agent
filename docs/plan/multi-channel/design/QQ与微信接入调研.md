# QQ 与个人微信接入调研（参考 dsh-im）

状态：调研记录（2027-01-01）；只记录公开包 `@xmanrui/dsh-im` v5.16.3 的实现方式，未复制其代码，也未安装或启用新渠道。

什么时候读我：决定第二个聊天平台接 QQ 还是微信、设计对应适配器，或评估协议风险前。

## 结论

- **QQ**：`dsh-im` 走的是腾讯官方 QQ 机器人 SDK，不是 OneBot / NapCat。使用 AppID + AppSecret（或手机 QQ 扫码创建机器人），通过官方 WebSocket 长连接收发消息。
- **个人微信**：`dsh-im` 没有 hook 微信桌面客户端，也没有使用网页版微信协议；它使用腾讯 iLink 机器人服务（`ilinkai.weixin.qq.com`）的 HTTP 接口：扫码绑定机器人、长轮询拉取消息、HTTP 发送消息，媒体走腾讯 CDN。
- 两条路线都能做成独立适配器接入本插件；QQ 官方机器人协议更标准、依赖更简单；个人微信 iLink 需要单独处理扫码登录、长轮询游标、消息加密/媒体 CDN 和令牌失效，接入成本更高。

## QQ 实现方式

来源：`@xmanrui/dsh-im` 的 `src/channels/qq/`（`qq-runtime.mjs`、`qq-bridge.mjs`、`qq-controller.mjs`、`config-store.mjs`、`qr-auth.mjs` 等）。

- 依赖官方 npm 包 `@tencent-connect/qqbot-nodejs`（以及 `@tencent-connect/qqbot-connector`），运行时 `new QQBot(...)`，由 SDK 管理 WebSocket 握手、READY/RESUMED 和重连。
- 绑定方式：
  - 手机 QQ 扫码创建机器人，走扫码授权流程；
  - 或手动填写 AppID + AppSecret。
- 凭据存入 DSH 凭据库，引用名形如 `DSH_QQBOT_APP_SECRET_<摘要>`；配置里只保存 `appId`、`botId`、`secretRef` 等非敏感字段。
- 收发：
  - 私聊和群聊都通过 SDK 的 WebSocket 事件；
  - 私聊显示“正在输入”，以单条 Markdown 回复；群聊被 @ 后发送最终答案；
  - 支持 Markdown 格式消息、按钮/数字菜单、审批卡片、文件/图片/语音（语音在本地转腾讯 SILK）。
- 群聊隔离：按应用来源 `app:${appId}` 隔离群历史和访问策略，因为 QQ 群 openid 按应用维度发放。
- 结论：协议稳定、依赖官方 SDK；限制是 QQ 机器人需要开放平台权限/审核，个人群覆盖取决于平台策略。

## 个人微信实现方式

来源：`@xmanrui/dsh-im` 的 `src/channels/weixin/`（`weixin-api.mjs`、`weixin-runtime.mjs`、`weixin-bridge.mjs`、`weixin-controller.mjs`、`config-store.mjs`、`reply-outbox.mjs` 等）。

- 服务地址与协议：
  - 扫码与 API 基址 `https://ilinkai.weixin.qq.com/`；
  - 协议版本常量 `2.4.6`，请求头带 `iLink-App-Id: bot`、`iLink-App-ClientVersion` 和 `AuthorizationType: ilink_bot_token`；
  - 媒体 CDN 基址 `https://novac2c.cdn.weixin.qq.com/c2c`。
- 绑定流程：
  - 调用 `ilink/bot/get_bot_qrcode?bot_type=3` 获取扫码地址，本机生成二维码；
  - 轮询 `ilink/bot/get_qrcode_status?qrcode=...` 直到确认，支持 `scaned_but_redirect`、`need_verifycode` 等状态；
  - 确认后拿到 bot token，存入 DSH 凭据库（引用名形如 `DSH_WEIXIN_BOT_TOKEN_<摘要>`），配置只保存非敏感账号信息。
- 收发：
  - 使用 `ilink/bot/getupdates` 长轮询（约 35 秒超时）并携带游标，拉取新消息；
  - `ilink/bot/sendmessage` 发送文本，`ilink/bot/sendtyping` 发送“正在输入”，`ilink/bot/msg/notifystart` / `notifystop` 通知会话开始/结束；
  - 媒体通过 `ilink/bot/getuploadurl` 上传后发送，支持图片、文件、视频；图片使用 AES 加密，消息里带加密引用；
  - 文本按 1,800 字符分段发送，发送结果不确定时不自动重发。
- 鉴权与故障处理：
  - 令牌失效需要重新扫码；配置损坏、服务不可达、限流、DNS 失败都有独立诊断码；
  - 配置目录默认是 `DSH_HOME/integrations/dsh-weixin`（未设置时为 `~/.dsh/integrations/dsh-weixin`）。
- 结论：这不是逆向微信客户端，而是腾讯 iLink 机器人接口；接口协议和状态机比 QQ 官方 SDK 更自定义，需要自己实现长轮询游标、媒体上传/解密和登录态维护。

## 对本插件选型的启示

| 维度 | QQ 官方机器人 | 个人微信 iLink |
| --- | --- | --- |
| 协议来源 | 腾讯官方 QQ 机器人 SDK | 腾讯 iLink 机器人 HTTP 接口 |
| 接入依赖 | `@tencent-connect/qqbot-nodejs` | 自行实现 HTTP 长轮询、CDN 上传/解密 |
| 绑定方式 | AppID/AppSecret 或扫码创建机器人 | 微信扫码绑定机器人 + token |
| 消息能力 | 私聊/群聊、Markdown、文件、图片、语音 | 私聊为主、文本分段、图片/文件/视频 |
| 主要风险 | 开放平台权限与审核；群能力受平台限制 | 接口协议变更、登录态失效、媒体加密与分段处理复杂 |
| 与现有框架匹配 | 适合做独立 `qq` 适配器，能力声明可覆盖卡片降级、历史、附件 | 适合做独立 `weixin` 适配器，但需要额外登录管理和长轮询运行时 |

建议顺序：如果目标是尽快接第二个平台并验证多平台框架，先接 **QQ 官方机器人**；个人微信 iLink 的协议和运行时复杂度明显更高，可以放到后续批次，且需要单独设计扫码绑定、token 刷新和长轮询生命周期。
