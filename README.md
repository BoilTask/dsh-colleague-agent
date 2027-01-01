# dsh-colleague-agent

**简体中文** | [English](https://github.com/BoilTask/dsh-colleague-agent/blob/main/README.en.md)

[![npm version](https://img.shields.io/npm/v/dsh-colleague-agent.svg)](https://www.npmjs.com/package/dsh-colleague-agent)
[![CI](https://github.com/BoilTask/dsh-colleague-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/BoilTask/dsh-colleague-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/BoilTask/dsh-colleague-agent.svg)](https://github.com/BoilTask/dsh-colleague-agent/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19-brightgreen)](https://nodejs.org/)
[![DSH](https://img.shields.io/badge/DSH-%5E0.4.0--rc.2-blue)](https://github.com/deepseek-ai/deepseek-harness)
[![Platform](https://img.shields.io/badge/platform-Feishu%20%7C%20Lark%20%7C%20QQ-00A3FF)](#平台支持)

让 AI 同事以飞书 / Lark 或 QQ 机器人身份参与群聊与私聊的 DSH 插件。每位飞书自建应用或 QQ 机器人对应一位独立同事，可同时配置多个同事；插件负责收发消息、判断是否该发言、把请求交给 DSH Agent 执行，并把过程与结果发回对应聊天平台。

> **平台支持**：当前版本适配 **飞书 / Lark** 与 **QQ 官方机器人**。QQ 使用纯文本回复（审批 / 提问卡片自动降级为文本命令），暂不支持附件、历史与卡片交互；个人微信等其他平台尚未适配。

---

## 功能特性

- **定位**：接入插件的每个应用，都是一位能独立完成任务的 AI 同事——大多数时候，你可以像对待真人同事一样与它协作。
- **多同事接入**：扫码添加飞书 / Lark 自建应用（新建或选择已有应用），统一补齐权限；也可手动填写 App ID / App Secret。添加同事时选择渠道平台，QQ 机器人填写在 QQ 开放平台获取的 AppID 与 AppSecret。每位同事有独立的凭据引用、工作区、群名单、审批白名单、人设与本地 SQLite。
- **群聊与私聊**：群聊先由 Gate 判断是否在找它，支持合并窗口、同聊天最小间隔、排队与话题独立会话；私聊直接回复；可识别其他机器人的可读消息并有限协作。
- **飞书内交互**：处理中表情、排队 / 进度 / 最终卡片、CardKit 流式卡片与 PATCH 回退、审批与提问卡片、附件收发与敏感外发审核。
- **工具与工作区**：默认受控工具集与白名单审批，可在设置页显式开启全权限模式；支持绑定 DSH 工作区，以及 Agent 通过 `colleague_switch_workspace` 按需切换。
- **编码专家委派（实验性）**：可在设置页开启，让同事按任务需要调用 DSH 已启用的官方 Codex / Claude Code 子智能体；受控模式每次委派需白名单审批。未启用官方插件时不显示委派工具，也不影响正常回复。外部专家在独立 Git 工作树中运行，要求当前工作区干净且 DSH 工作树服务可用；完成后用 `colleague_coding_changes` 查看差异、应用到主工作区或丢弃工作树，应用和丢弃前都需用户确认。工作树记录保存在同事本地 SQLite 中，插件重载后可按原会话恢复；应用后工作树与分支保留，直到显式丢弃。
- **记忆与检索**：会话滚动摘要、同事级 / 仅本聊天 / 公开共享记忆、历史检索、团队公共资料、原文保留期清理与回源校验。
- **AI 配置与代发**：设置页“AI 配置”可在新会话中由 Agent 引导配置；其他 DSH Agent 默认不能代发，开启 `allowAgentSend` 后可通过 `colleague_send_message` 以同事机器人身份发送文本或卡片。
- **中英文本地化**：插件元数据、设置页与 README 均支持中英文；每位同事可单独设置“飞书消息语言”（自动 / 简体中文 / English）。自动模式优先识别本轮消息语言，无法识别时跟随 DSH 界面语言，飞书卡片、审批 / 提问按钮、附件审核、工具步骤标题与注册提示均按该语言输出；模型也被要求始终使用对方本轮消息的语言回复。

## 平台支持

| 接入方式 | 状态 |
| --- | --- |
| 飞书 / Lark 自建机器人（长连接） | **已适配** |
| QQ 官方机器人（WebSocket 长连接） | **已适配**（手机 QQ 扫码绑定或手动填写 AppID / AppSecret；纯文本回复，审批 / 提问用文本命令） |
| 其他消息平台 | 规划中，暂无时间表 |

## 安装

### 环境要求

| 依赖 | 要求 |
| --- | --- |
| DSH Desktop | `>=0.4.0-rc.2` |
| Node.js | `>=22.19`（本地数据存储使用内置 `node:sqlite`） |

### 让 Agent 帮你安装

把下面这段提示词发给任意能调用工具的 DSH Agent，它会自动完成安装与启用：

```text
请帮我在当前 DSH 中安装并启用 dsh-colleague-agent 插件：
1. 通过 DSH 的插件管理能力安装 npm 包 `dsh-colleague-agent`（Plugins → Add plugin 输入 `dsh-colleague-agent`，或调用 plugin_manager 的 install_bundle，target 使用 `dsh-colleague-agent`）；
2. 安装完成后启用插件，并确认 DSH 设置中出现「AI 同事」；
3. 如果安装过程中需要确认依赖安装脚本，请先告诉我并等我确认；不要修改我的飞书应用配置、凭据或已有同事数据；
4. 安装完成后告诉我是否需要重启 DSH。
```

### 手动安装

1. 打开 DSH 的 **Plugins** 页面 → **Add plugin**；
2. 在包名输入框填写 `dsh-colleague-agent`，安装并启用；
3. 确认 **DSH 设置 → AI 同事** 出现。

也可以让 Agent 调用 `plugin_manager` 的 `install_bundle`，`target` 填 `dsh-colleague-agent`；开发者可以在 Add plugin 里直接填本地仓库目录。

插件声明了依赖 `@larksuiteoapi/node-sdk`、`@tencent-connect/qqbot-nodejs`、`@tencent-connect/qqbot-connector` 与 `qrcode`，由插件管理器安装。npm 12 默认会拦截第三方依赖的安装脚本（如 `protobufjs` 的 postinstall），属于正常提示；如安装界面询问是否允许脚本，可按提示确认后重试。

## 首次配置

1. 打开 **DSH 设置 → AI 同事**。
2. 点击“扫码添加应用”，用飞书扫码后选择已有应用或新建应用并确认；插件会预填所需权限、事件订阅与卡片回调。也可以手动创建专用自建应用，在“添加同事”里选择渠道“飞书”，填写 App ID 与 App Secret 后保存。
3. 在飞书开放平台完成机器人发布 / 管理员审批，并用“测试连接”确认凭据与长连接状态。长连接订阅方式、回调地址、加密 Key 等敏感配置仍在飞书后台维护。
4. 把机器人拉进群：默认需要拉它进群的同学在群里发消息后自动启用；也可在设置页“待启用群”里手动允许。私聊不需要群白名单，但应用需具备私聊收消息权限（可用“补齐权限”扫码补上）。
5. 在同事编辑表单中填写“管理员 / 审批人 open_id”白名单。可从“最近入站消息”里复制发送者的 `open_id`；留空表示所有需要审批的操作都会被拒绝。
6. 按需在同事编辑表单的“飞书消息语言”中选择 `自动`、`简体中文` 或 `English`；默认自动。

### QQ 机器人

1. 在 DSH 设置 → AI 同事点击“扫码添加应用”，平台选择 **QQ**，用手机 QQ 扫码并在手机上选择或创建机器人确认绑定；插件会自动保存凭据、创建 QQ 同事并连接。已有 QQ 同事可在卡片上点击“扫码重新绑定”更新机器人凭据。
2. 也可以手动配置：在 QQ 开放平台创建机器人并获取 AppID 与 AppSecret（联调可使用沙箱环境），在“添加同事”选择渠道 **QQ** 填写并保存。凭据只保存到 DSH 凭据库；保存后插件通过腾讯官方 WebSocket 长连接接收消息，同事卡片应显示“已连接”。
3. 私聊可直接给机器人发消息。群聊中 @机器人 发消息即可；未允许的群需要可信成员发送“启用本群”（或管理员在配置里预先写入 `groups.allow` 的 QQ 群 openid）。
4. 管理员 / 审批人白名单填写 QQ 用户 openid（可在“最近入站消息”中复制）。需要审批或提问时，机器人发送带审批码 / 问题码的纯文本通知，回复 `批准 AB12CD`、`拒绝 AB12CD` 或 `回答 AB12CD …` 完成操作。
5. QQ 渠道目前不支持附件、历史消息拉取、表情、话题串与卡片按钮；飞书扫码添加 / 补齐权限仅适用于飞书同事。

### 飞书权限

最少权限清单统一维护在 `src/host/permissions.js`，扫码创建 / 补齐时只申请以下权限：

| 用途 | scope |
| --- | --- |
| 群聊 / 私聊收消息 | `im:message.group_msg`、`im:message.p2p_msg:readonly` |
| 读消息 / 历史 / 撤回 | `im:message:readonly` |
| 发消息与卡片 | `im:message:send_as_bot` |
| 群内其他机器人消息 | `im:message.group_msg.include_bot:read` |
| 处理中表情回应 | `im:message.reactions:write_only` |
| 群名 / 会话模式 | `im:chat:read` |
| 成员回源核验 | `im:chat.members:read` |
| 私聊对方姓名 | `contact:user.base:readonly` |
| CardKit 流式卡片 | `cardkit:card:write` |
| 图片 / 文件资源 | `im:resource` |

新增权限后，已有应用需要在同事卡片点击“补齐权限”扫码增量补齐，并在飞书完成发布或审批。

## 权限与安全

### 默认：受控模式

`unrestrictedAccess` 默认为 `false`。同事 Agent 只暴露受限工具集（文件读写与搜索、命令、网页搜索、技能、提问等），并按以下规则执行：

- 工作区内文件读写 / 搜索、`web_search`、`ask_user_question`、`skill`、`read_image` 自动允许。
- 所有 `pwsh` 命令、CUA 调用、工作区外路径读写与发送工作区外附件需要审批。
- DSH 配置 / 凭据目录与其他同事的专属工作区直接拒绝。
- 审批 / 拒绝只能由该同事的审批白名单管理员操作；空白名单时一律拒绝。仅当本批全部触发者都是已验证真人且全部在白名单中时，管理员触发的回合才自动放行需审批操作。
- 审批 10 分钟过期、仅本次有效；机器人消息和身份未确认的消息不能作为审批或免审批依据。
- 附件外发与敏感信息分享始终经过敏感内容拦截与管理员审批，不受权限模式影响。

### 显式开启全权限模式

在 **DSH 设置 → AI 同事 → 工具权限** 中可显式开启“全权限模式”，由管理员主动选择。开启后：

- 同事可调用标准预设、MCP / 插件工具与 Agent 作用域工具（包括终端、后台任务、子代理 / Team、定时任务、CUA 等），常规操作不再逐次触发插件级审批。
- 仍保留轻量硬保护：拒绝访问 DSH 配置 / 凭据目录；`colleague_send_attachment` 与最终回复仍受敏感信息外发控制。
- 该模式适合可信环境，不建议在包含不受信任成员的群中使用。

切换权限模式会停止所有同事的在途回复并释放会话，使新设置在新会话或下一轮生效。

### 私聊中的审批与提问

首版不在飞书私聊中发送审批或提问卡片。私聊触发需要审批或提问的操作时，插件不拦截，交回 DSH 原生审批 / 提问界面处理。

## 数据处理与隐私

启用插件即表示你了解以下数据流：

- **读取**：群聊与私聊消息、群内最近最多 100 条可见历史、被 @ 或当前轮需要的附件、群名与成员信息、私聊对方姓名。读取范围以应用获得的飞书权限为限。
- **外发**：消息内容、上下文、附件与工具结果会交给你在 DSH 中配置的模型服务商分析；回复与附件通过飞书 API 发送。插件本身不向其他服务发送数据。
- **本地保存**：每位同事的数据保存在 `DSH_HOME/integrations/colleague-agent/colleagues/<id>/state.sqlite`（默认 `DSH_HOME` 为 `~/.dsh`），包含消息元数据、原文缓存、摘要、结构化记忆、出站记录、审批与卡片状态等；App Secret 只保存在 DSH 凭据库。
- **原文保留**：聊天原文默认保留 30 天（`context.originalRetentionDays`，1–365 可配置）；到期清理正文与全文索引，保留来源元数据，读取旧来源前会回源飞书校验。撤回 / 删除的消息会失效相关缓存与记忆。
- **记忆范围**：摘要按聊天 / 话题保存；结构化记忆默认为同事级（同一同事的群聊与私聊可回忆，但不会主动提起或透露来源）；用户明确要求仅本聊天时锁定为 `local`；公开共享 `shared` 内容需管理员在后台确认。DSH 会话本身仍按聊天 / 话题隔离。
- **停用 / 移除 / 卸载**：停用后机器人离线，不再接收或回复消息，未完成的回复不会自动恢复；移除同事只删除插件配置与凭据引用，不删除本地数据库与工作区；卸载插件不会自动删除 `DSH_HOME/integrations/colleague-agent/` 下的数据，如需清理请手动删除。

更多安全说明见 [SECURITY.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/SECURITY.md)。

## 已知限制

- **真机验收**：真实飞书租户中的消息收发、卡片渲染、扫码授权、审批按钮、CUA 授权与真实模型回复需要在专用测试群按验收清单验证；自动化测试（`npm test`）覆盖配置、SQLite、网关、回复管道、卡片、审批、记忆、工作区与客户端冒烟，但不能替代真机验收。验收项与当前状态见 [验收清单](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md)。
- **异常恢复**：设计 v27 目前落地第 0 批（卡片映射、接续与防重复等）；完整出站补发、表情 / 交互卡恢复、断线补拉等 v17+ 能力仍在后续版本。
- **后台管理**：暂不提供配置导出 / 导入 YAML 与“清空全部数据库”入口；按群清空记忆与删除同事已提供。
- **运行方式**：插件随 DSH 运行，DSH 关闭或机器休眠时机器人离线，不提供独立常驻服务。
- **记忆边界**：跨群同事级记忆是设计行为，不是完全隔离；涉及隐私内容请使用 `local` 可见性或团队公共资料策略。
- **全权限模式**：会放开插件级审批，仅应在可信环境显式开启。
- **平台适配**：当前支持飞书 / Lark 与 QQ 官方机器人；QQ 渠道暂不支持附件、历史消息、表情、话题串与卡片交互，个人微信等其他平台后续再评估。

## 开发与测试

```sh
npm ci
npm test
npm run check:privacy
npm pack --dry-run
npm run check:ci
```

当前验证环境：DSH Desktop `0.4.0-rc.2`、Node.js `v26.14.0`；`engines` 要求 Node.js `>=22.19`、DSH `^0.4.0-rc.2`。

测试脚本通过 `test/test-env.mjs` 关闭 SQLite 同步落盘以加快测试；生产环境使用默认同步策略。发布前请在干净环境执行 `npm ci`、`npm test`、`npm run check:privacy` 与 `npm pack --dry-run`，并在实际 DSH profile 中安装发布包做冒烟验证。

推送后运行 `npm run check:ci`：它使用已登录的 GitHub CLI 检查当前提交的 CI，等待运行完成；失败时打印失败日志并以非零状态退出。该命令只检查和报告，不会自动修改代码或推送。

贡献与发布流程见 [CONTRIBUTING.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/CONTRIBUTING.md) 与 [RELEASING.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/RELEASING.md)；安全漏洞请通过 [SECURITY.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/SECURITY.md) 中的私下渠道报告。

## 文档

- [English README](https://github.com/BoilTask/dsh-colleague-agent/blob/main/README.en.md)
- [需求与边界](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-决策.md)
- [技术方案](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-技术方案.md)
- [验收清单](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md)
- [文档索引](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/README.md)
- [变更记录](https://github.com/BoilTask/dsh-colleague-agent/blob/main/CHANGELOG.md)

## 许可证

本项目采用 [MIT License](https://github.com/BoilTask/dsh-colleague-agent/blob/main/LICENSE)。第三方素材（加载转圈 GIF 等）的归属与许可见 [THIRD_PARTY_NOTICES.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/THIRD_PARTY_NOTICES.md)。
