# dsh-feishu-colleague

让 AI 同事以飞书机器人身份参与群聊的 DSH 插件。每位飞书自建应用对应一位独立同事，插件可同时配置多个应用。

当前版本是第一批“接入底座”：打通配置、凭据、长连接、群消息入站与回复链路。**还没有接入正式 AI 判断与回复、摘要索引检索、白名单工具审批**；设置页里的“诊断回声”只用于验证飞书收发闭环，不是正式同事行为。

## 当前可用

- 在 DSH 设置 → **AI 同事** 中添加、编辑、启停、移除多个飞书自建应用；App Secret 只存 DSH 凭据库，不回显、不写入配置文件。
- 用飞书官方 Node SDK 建立长连接，验证应用凭据并显示连接状态、机器人与错误。
- 入站群消息先落 SQLite 再处理，按消息 ID 去重；未允许的群只记为“待启用群”，不处理其消息；白名单与工具审批在后续批次接入。
- 每位同事独立数据目录：`<DSH_HOME>/integrations/feishu-colleague/colleagues/<id>/state.sqlite`，验证了 FTS5/trigram 中文子串检索（短词走关键词过滤）。
- 订阅撤回事件并标记删除、移出全文索引；诊断回声开启时只回复 @ 机器人的文本消息，默认关闭。

## 安装与配置

1. 在 DSH 插件页添加本地插件目录（本仓库根目录），确认“AI 同事”出现在 DSH 设置中。
2. 在飞书开发者后台创建**专用自建应用**，开启机器人能力和长连接事件订阅，订阅接收消息、撤回、机器人入群/离群事件与卡片回调；申请 `im:message.group_msg`、消息读取/附件下载与资源上传等所需权限并完成发布。后续批次还需要卡片回调权限。
3. 在 DSH 设置 → **AI 同事** 点击“添加同事”，填写显示名、App ID 和 App Secret，保存并启用。用“测试连接”确认凭据与长连接状态。
4. 把机器人加入测试群；在设置页的“待启用群”里允许该群，再开启“诊断回声”并 @ 机器人发送文本，应收到一条固定回声。

只把 App Secret 填进设置页的密码框；不要写进仓库、命令行或聊天记录。`@xmanrui/dsh-im` 的机器人、配置与凭据不受本插件影响。

## 开发与测试

要求：DSH Desktop `0.4.0-rc.1`（当前验证环境）、Node.js `>=22.19`（Store 使用内置 `node:sqlite`）。

```sh
npm install
npm test
```

测试覆盖配置校验、SQLite/FTS5 与去重、事件归一化、飞书网关（假 SDK）和设置页入口的冒烟检查。真实飞书群收发需在设置页配置专用应用后验证。

## 文档

- [需求与边界](docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-决策.md)
- [技术方案](docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-技术方案.md)
- [验收清单](docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md)
