# 飞书群 AI 同事技术方案：多应用、本地索引与白名单审批

状态：已确认（2026-12-28；接入底座、包名统一、扫码添加应用（可在飞书落地页选择已有应用或新建应用；选中已在本地同事列表中的 App ID 直接报错并引导对应卡片“补齐权限”，顶部保留“扫码添加应用”与“添加同事”两个并列入口）、统一“补齐权限”、群聊判断与文字回复、私聊直接回复、群内自助启用（可配置入群自动启用）、处理中卡片原地更新与样式优化（隐藏模型内部思考、展示 Agent 中间过程说明、工具动作摘要、卡片头折叠执行过程、状态语义色）、处理中表情与回复节奏设置、流式/多轮交互阶段 1（节流伪流式、折叠过程区、等待审批状态、单飞行合并与心跳刷新、CardKit 原生流式与 PATCH 回退）、DSH Desktop 客户端自动热更新、上下文与历史检索第一阶段、会话名称注入与群名变更识别、话题独立会话与同话题上下文、工具权限与白名单审批第一阶段（挂载标准预设并按受控工具集裁剪、前置分级策略、审批/提问根应答器抢占 DSH 内置 UI、审批卡片+文字指令、白名单校验、超时/取消、策略监听注册失败关闭）、CUA 逐次审批与飞书内按应用/系统键鼠授权（2026-12-29：中文化授权卡、暂停 DSH 提问超时、策略拒绝日志与最终卡片显式提示）、DSH 工作区绑定与切换（同事默认工作区、群工作区覆盖、可切换工作区、`colleague_switch_workspace` 工具），卡片标题跟随 DSH 会话标题（回退标题来自用户消息），DSH 会话上下文注入（用户气泡只保留干净的飞书新消息，背景、映射、回复要求与工作区说明作为独立上下文消息注入），以及机器人消息上下文与机器人 @ 智能协作（Gate 判断推进核心需求，收尾后默认静默旧话题，后续机器人 @ 仍会重新分析，新话题或真人消息可恢复，仅人类可审批）已实现并通过 217 个测试（系统 Node 26 与 Electron Node 24，含跨模块审批流集成测试）；阶段 2（CardKit 真流式、审批卡片持久化与更细策略）待后续；新包 Host 插件行与设置页插槽已在 DSH active；真实飞书卡片渲染与流式更新（含折叠面板在整卡更新后的展开状态）、审批卡片按钮、CUA 真实桌面操作与授权交互、表情回应、新群自助启用、群名修改识别、历史补读、真实工作区切换、卡片标题跟随与真实扫码（选择已有应用、新建应用与补齐权限）待验证；长期记忆（滚动摘要、显式记忆与检索工具、共享提名与后台确认、团队公共资料、原文 30 天清理与回源校验、后台记忆面板、跨场景同事级记忆与分层可见性）已实现并随 `npm test` 覆盖）
什么时候读我：开始编码、拆任务、架构评审或排查设计偏差前读。

方案用 DSH 插件 `dsh-colleague-agent` 承载飞书接入、判断编排、记忆和审批。包名和通用标识（插件行、客户端命名空间、后台路由、数据目录与凭据引用）按未来扩展到其他 IM 平台的同事场景命名；飞书专属模块保持在接入层。每个飞书自建应用对应一位独立同事；插件可同时连接多个应用，每位同事有自己的工作区、SQLite 数据库、群名单和审批白名单。运行时依赖为飞书官方 Node SDK（`@larksuiteoapi/node-sdk`）、二维码生成库 `qrcode`；本地存储使用当前 DSH 自带的 Node SQLite。

## 边界与前提

- 目标环境：当前 DSH Desktop `0.4.0-rc.1`、Windows、单机运行；DSH 关闭或电脑休眠时同事离线。
- 首版支持飞书群聊与用户发给机器人的单聊（私聊）；同应用多个人格不做；同群其他机器人的消息可作上下文，并可通过 @ 本机器人有限协作（以推进核心需求为目标，兜圈子或没有推进意向时收尾后默认静默旧话题，仍会重新分析后续机器人 @，新话题或真人消息可恢复）。
- 飞书应用由项目专用，不与现有 `@xmanrui/dsh-im` 机器人共用凭据或消息入口；两套插件可并存，互不改配置。
- 群聊与私聊消息会发送给当前 DSH 配置的模型服务商。每个同事可另配模型，但不会绕过 DSH 的凭据和用量体系。
- 飞书历史消息可见性受限：只有群开启“新成员可查看历史消息”等可见性条件时，机器人才读得到入群前消息；读不到时降级为从入群后开始，不伪造历史。

## 组件与一次回复的流程

| 组件 | 职责 |
| --- | --- |
| DSH Host 插件 | 多应用连接生命周期、飞书事件与卡片回调、任务队列、记忆存储、Agent 编排、工具审批与审计 |
| DSH Client 插件 | “AI 同事”后台：应用与同事配置、群和白名单、状态、待审批、决策记录、共享资料 |
| 飞书开放平台 | 官方 SDK 长连接收事件与卡片动作；OpenAPI 负责发消息、读历史、取附件、查撤回状态 |
| DSH 运行时 | `ctx.agents` 驱动模型与工具；凭据、沙箱和审批服务；每个群一个工作会话，Gate 用只读阶段 |

一次群消息的处理顺序：

1. 事件处理函数在 3 秒内只做校验和落库，不在回调里等模型；异步任务再继续。
2. 按 `message_id` 去重；未启用的同事、未允许的群、暂停状态或超限额的消息只记录、不调用模型。
3. 同一群的新消息进入约 5 秒的合并窗口，形成一次触发批次；已有一个任务在跑时，新消息排队。群聊真人消息进入窗口后立即并行启动提前 Gate 预判（不等待窗口结束）：预判要回复时，若同聊没有在途回复或排队批次，立刻贴 `Status_PrivateMessage` 表情（@ 消息本就即时贴；同聊已有回复在生成或排队时不做提前预判、不提前贴，等轮到该批处理时由 Gate 按最新上下文判断是否回复或恢复，要回复时直接贴 `OnIt`）；窗口内没有新消息时，窗口结束后直接复用预判结果，不重复调用模型；有新消息时作废旧预判（取消在途请求）并在窗口结束时对完整批次重判；预判失败、降级或低置信度回退正常 Gate；提前预判只用于非话题群聊真人批次，机器人、私聊、话题沿用原链路。已有一条回复在执行时，同聊天新到的真人明确 @ 或私聊消息会并行做中断意图判断，命中后立即中止当前回合，再按原合并/排队顺序处理后续消息（见“按消息中断当前回复实现说明”）。
4. **Gate** 只读本批消息、直接引用/话题上下文和少量群资料；需要时可用只读检索工具。它输出结构化判断：是否回复、是否在找它、置信度、理由、机器人对话是否收尾静默（`closeBotThread`），不调用写入或外部工具。拿不准时取“不回”；未直接 @ 的批次要求回复置信度至少 0.7，直接 @ 或机器人 @ 仍为 0.5。
5. 只有 Gate 决定回复，才进入该群的 **Action Agent**：它拥有完整 DSH 工具权限，可继续按需检索上下文、生成回复或执行任务。
6. Action Agent 发出敏感工具调用前先挂起；插件生成审批卡片，校验审批人的 `open_id`，批准后仅放行这一次调用。
7. Agent 的最终答复经出站队列发回触发消息或原话题；先记录发送意图，再调用平台，未知结果不盲目重发。
8. 回合结束后生成/更新会话摘要、来源引用和记忆；失败或拒绝也要留审计记录。

同一组的 Gate 与 Action 串行；不同群可并发，但同一同事的写文件/命令任务互斥，避免两个任务改同一工作区。暂停或删除同事会取消其进行中的任务并让待审批项失效。同一聊天收到真人明确的中断指令时，只中止当前正在执行的那一条回复，已排队和合并窗口内的其他消息按原规则继续。

## 飞书接入与后台配置

### 多应用与凭据

- 后台是主入口：每位同事关联一个飞书自建应用（App ID、品牌域名、密钥引用），应用密钥存 DSH 凭据库，界面只显示掩码，日志与接口不回传密钥。
- 每个应用维护独立长连接和重连状态；一个应用凭据失效或断线，不影响其他同事。断线重连采用退避，状态在后台可见。
- 机器人名称和头像在飞书应用设置里维护；插件后台的“显示名”用于本机列表与日志，不伪称能改飞书头像。
- 非敏感配置保存在插件数据目录，支持导出/导入 YAML；示例数据形状见下文。插件数据目录默认为 `<DSH_HOME>/integrations/colleague-agent/`，每位同事的 SQLite 在 `colleagues/<id>/state.sqlite`；媒体缓存和审计后续同目录扩展；工作区路径单独配置。
- 飞书开发者后台需要：机器人能力、长连接事件订阅、接收消息与撤回事件、机器人群成员变化事件、卡片回调；敏感权限从 `im:message.group_msg`（读取群内所有用户消息）与 `im:message.group_msg.include_bot:read`（读取群内用户和其他机器人消息，仅自建应用）开始，另按需申请消息读取/附件下载、资源上传与发消息所需权限。应用配置页给出逐项核对和“测试连接”，但最终以飞书后台实际审批结果为准。
- 扫码添加应用：设置页调用官方 SDK `registerApp`（不传 `createOnly`，`domain` 传 `accounts.feishu.cn` 或 `accounts.larksuite.com`；`appPreset` 只在新建应用页预填名称和描述），飞书落地页可选择已有应用或新建应用；权限显式申请 10 个租户 scope：`im:message.group_msg`（群内用户消息）、`im:message.group_msg.include_bot:read`（群内用户和其他机器人消息；仅自建应用，已有应用补齐后需完成飞书发布/审批）、`im:message.p2p_msg:readonly`（接收用户发给机器人的单聊消息）、`im:message.reactions:write_only`（处理中表情回应）、`im:message:readonly`（读取消息/撤回事件/历史）、`im:message:send_as_bot`（发送与更新卡片）、`im:chat:readonly`（读取群名/会话模式）、`contact:user.base:readonly`（私聊对方姓名）、`cardkit:card:write`（创建与更新 CardKit 流式卡片）和 `im:resource`（收发图片/文件；这是群聊常见场景，保留并会在附件批次真正使用）；事件包含 `im.chat.updated_v1`（群配置修改）。其他未用到的能力再加，并优先用扫码补全已有应用权限而不是重新创建。Host 把返回的登录 URL 用 `qrcode` 渲染成 SVG 显示在已认证设置页；二维码登录 URL 只在当前尝试内使用，不持久化、不写日志。用户确认后 SDK 返回 App ID 与 App Secret，Host 先校验该 App ID 未在本地同事列表中（已存在则以 `app_exists` 错误结束并提示到对应卡片“补齐权限”，不保存凭据、不新增同事、不改动原同事），再验证应用名、保存凭据、保存同事配置并触发连接，前端只得到 `colleagueId`、应用名等非敏感结果。支持单次尝试、取消、过期、覆盖前一次尝试和保存失败提示；选择已有应用只增量补齐权限，不能删除已有权限，长连接订阅方式、回调地址、加密 Key 等敏感配置仍需在飞书后台维护；应用尚未开启机器人和长连接，或平台要求发布新版本/管理员审批时，需先在飞书开放平台完成，预填权限不生效时需到飞书开放平台补全。飞书是否展示极简权限集受平台灰度（`addons.preset: false`）影响；若确认页仍出现未声明的默认模板权限，以实际展示为准并在飞书后台核对收回。
- 统一补齐权限：扫码添加应用与手动填 App ID/Secret 的同事在运行时没有区别——同一套同事配置、凭据库、长连接与回复管道，不记录创建来源；唯一差别是飞书应用当前已有哪些权限。所有同事卡片都提供“补齐权限”，与扫码添加复用同一份 `REGISTRATION_SCOPES` / `REGISTRATION_EVENTS` / `REGISTRATION_CALLBACKS`，调用 `registerApp({ appId, addons, ... })` 走更新已有应用流程（不传 `createOnly` 和 `appPreset`），飞书确认页只展示本次增量 diff。Host 校验返回的 App ID 必须等于目标同事；完成时只更新凭据（仅当飞书返回的密钥与本地不同）并按需重建长连接（已暂停的同事只保存凭据），不新建同事，不改动人设、群名单、工作区或记忆。扫码添加时选到已在列表中的 App ID 不会自动转为补齐权限，而是直接拒绝并保留原同事配置。`addons` 只能增量添加，不能删除已有权限（早期默认模板带来的多余权限仍需在飞书后台手动收回）；长连接订阅方式、回调地址、加密 Key 等敏感配置不能通过 `addons` 设置，仍需飞书后台维护；扫码确认后若飞书要求发布新版本或管理员审批，需先完成才生效。更新模式的返回凭据形状以真实扫码验证为准。
- DSH Desktop 客户端自动热更新：Electron 生产窗口没有可见的刷新页面入口，也不消费 Web 的 `client-hmr` 流。宿主新增 `GET /api/colleague-agent/client-revision`，调用 `ctx.clientModules.rebuilt('dsh-colleague-agent')` 刷新并返回当前客户端 bundle 版本；客户端插件每 2 秒轮询该接口（页面隐藏时跳过），发现版本变化时调用 `ctx.modules.entries.reload('dsh-colleague-agent', rev)` 原位替换自身，失败只记控制台警告并在下次版本变化时重试。首次启用需要重启一次 DSH 加载带该机制的客户端代码；此后修改 `client.js` 无需退出重开（宿主代码仍通过插件重载生效）。
- 群内自助启用：配置项 `groups.requireAddedByToEnable` 默认 `true`。机器人被拉入未允许的新群（`im.chat.member.bot.added_v1`）时，把事件里的 `operator_id`（添加机器人的人）记入该同事 SQLite 的待启用群（schema v3 的 `pending_groups.added_by`），并由机器人在群里发一条启用指引（新消息，走 outbox 去重）。之后只有这位添加人在该群发消息时，Host 才自动调用 `setGroupAllowed` 允许该群；首条带实际内容的 @ 消息重新读取配置后直接进入正常 Gate/AI 回复，不再额外发送“本群已启用”确认；纯「启用本群」命令只确认不进入 AI 回复；其他成员的消息仍不处理、不回复。配置为 `false` 时，机器人入群即自动允许该群并发送自动启用欢迎；已有待启用群在连接建立/配置保存时自动启用并发送通知，任意成员消息也会触发自动启用并正常处理。DSH 设置里的“允许此群”保留为管理员兜底；机器人离开未启用群时清理待启用记录。该流程不依赖卡片回调配置。
- 会话名称与话题会话：消息到达时异步读取会话信息（`im:chat:readonly`），群/话题群取群名与群消息形式（`chat_mode`、`group_message_type`），单聊在群信息名称为空时按发送者 open_id 查询用户姓名（`contact:user.base:readonly`）；结果按 `colleagueId:chatId` 缓存 5 分钟，失败缓存 60 秒并降级为仅 chatId，不阻塞回复；订阅 `im.chat.updated_v1` 在群名修改时立即更新缓存（事件不含名称时清缓存，下次重读）。名称注入新会话系统提示与每轮用户提示。会话键在原有“同事 + 聊天 (+ 工作区)”基础上，只对真实话题消息追加 `:thread:<话题键>`（`thread_id` 非空，或话题群 `chat_mode=topic` / 话题形式群 `group_message_type=thread`；话题键优先 `rootId`，其次根消息自身 `messageId`，再退回 `threadId`），普通群里仅带 `rootId` 的引用回复不算话题；同一话题复用已有会话，新话题新建，非话题消息保持原会话键。防抖批次按聊天 + 话题分组、同群仍串行，限频仍按聊天；话题消息读取本地同话题历史（最多 30 条，含根消息）作为“本话题上下文”交给 Gate 与 Action，不再混入其他话题的最近群消息；真实话题消息的回复、审批卡片和提问卡片都落在原话题。插件重载/重启后沿用 SQLite 的 `agent_sessions` 映射恢复。

### 消息收发可靠性

- 先落库再 ACK；消息按 `message_id` 去重（飞书接收消息文档明确要求不要只用 `event_id`）。撤回等非消息事件也记录事件 ID。
- 机器人消息与机器人 @（2026-12-29 实现）：飞书事件 sender_type 为 app/bot 视为机器人。允许群内其他机器人消息与真人消息一样先落 SQLite（source event），进入最近上下文、同话题上下文和同聊天召回，提示词格式标注「[机器人]」；非 @ 机器人消息只作上下文，不进入回复管线。只有显式 @ 本机器人（mentions 命中 bot_open_id 或本应用 app_id）且去掉 @ 占位后有正文的文本机器人消息才进入 Gate；机器人私聊、未允许群里的机器人消息、自身消息（senderId 等于机器人 open_id 或 app_id）忽略；机器人消息不贴处理中表情、不触发新群自助启用、不处理「批准/拒绝/回答」文字指令。Gate 提示词标注机器人来源并要求判断是否推进核心需求，新增 `closeBotThread` 输出：判定兜圈子/没有推进意向且需要收尾时，Action 只生成一句简短收尾确认，发送成功后（或 `reply=false` 且 `closeBotThread=true` 时直接）把该“同事 + 群 + 话题”标记为已收尾静默；后续机器人 @ 仍入库并进入 Gate 重新分析，Gate 收到 `botThreadClosed=true`，默认不再发送消息继续旧话题（`reply=false`、`closeBotThread=true` 保持静默），只有明确开启新话题、带来新的信息/问题/明确请求或新的核心需求时才 `reply=true`、`closeBotThread=false` 恢复回应并在发送成功后清除静默；该聊天出现任何真人消息也清除静默；静默状态在内存，重启/重载后由 Gate 重新判断；Gate 失败、输出非法或置信度不足时只沉默、不改变静默状态。不新增按条数的机器人链上限，原有同聊天 30 秒最小间隔继续对机器人触发生效；机器人 @ 的回复同样按无真人明确 @ 的规则进入话题通道。审批/提问的触发者只取真人消息，机器人 @ 触发的任务只有白名单管理员可批准/回答，机器人不能通过文字指令审批。每次 Gate 判断写入同库 `gate_decisions` 表（chat_id、message_ids、reply、confidence、reason、close_bot_thread、bot_thread_closed、degraded、created_at），便于排查沉默原因；schema 版本升到 5，旧库启动时自动建表。回复 @ 提及（2026-12-29 实现）：Action 的注入上下文附带群成员 open_id 映射（来自本批、上下文、话题与召回消息的发送者及 mentions，仅 `ou_` 开头的 open_id），要求回复明确针对某人或正文中提到、回答某位成员时（包括开头称呼、正文中提及、分派任务等）用卡片 Markdown `<at id=ou_xxx></at>` 真实 @ 对方，面向全群、没有提到具体成员时不强行 @；收尾确认与机器人回复同样允许 @ 对方，不再一概禁止 @ 其他机器人（由 Gate 的静默与新话题判断防循环）。发送前会把文本式 `<at user_id="ou_xxx">名字</at>` 归一为卡片式，并按映射校验：不在映射内的 @ 标签中和为全角字符；卡片答案只保留已校验的 `<at id=ou_...></at>`；文本回退发送时转换为 `<at user_id="ou_xxx">名字</at>`（名字取映射或 id）。
- 出站回复使用持久化状态机：`待发 → 发送中 → 已接受 / 明确失败 / 结果未知`。结果未知先查证原消息/线程，不自动换格式或换入口重发；明确失败才允许有限重试。
- 入站消息以文本、富文本、图片、文件、视频、语音为主；附件在需要时下载到工作区并交给模型，不把二进制塞进 SQLite。下载受平台权限、大小和类型限制（2026-12-29 已实现，见下文“特殊消息与附件实现说明”）。
- 入群/首次接入某群时最多补读 100 条平台可见消息，按页拉取；遇到不可见错误（如 230050/230073）就记录“历史不可见”并只从入群后开始。
- 回复分流（2026-12-29 实现）：群聊批次里本批有真人直接 @ 同事（`senderType === 'user'` 且 `mentionedAccount === true`）时留在主聊天流，引用触发消息回复；其余没有真人明确 @ 的批次（Gate 主动接话、未 @ 的追问、其他机器人 @）在 Gate 判定要回复后，由 Gate 输出 `replyToMessageId` 选定目标消息（必须在本批消息 ID 中，否则退回本批最后一条），以 `reply_in_thread=true` 回复到该消息下，飞书会以该消息为根创建话题；进度卡片、最终回答、长回答分段、附件与审批/提问卡片都回复到目标消息并落在该话题内。该话题从第一轮起使用 `:thread:<目标消息 ID>` 的独立 DSH 会话，携带最近群聊上下文完成首轮，之后由真实话题消息（`thread_id`/`root_id` 非空）沿用现有话题会话与话题上下文逻辑。已在真实话题/话题群内的消息与私聊保持原逻辑（私聊不建话题）。普通群消息即使带 `root_id`（仅引用回复、没有 `threadId`）也不算已有话题：真人明确 @ 时仍留在主聊天流；否则按上述话题分流。
- 订阅撤回事件：收到撤回就把消息标为删除、清掉原文缓存、移出索引，并把引用它的记忆标为待重建。当前事件目录没有可靠的“消息已编辑”推送，因此读取旧内容前按 `message_id` 回查 `update_time`、`deleted`；发现变化就更新缓存和派生记忆，并重置该群的工作会话，避免旧内容继续留在模型上下文里。
- 处理中反馈：群聊里真人 @ 消息和私聊消息在入库后立即贴 `Status_PrivateMessage` 表情作为“插件已接收”回执（不等合并窗口、不排队；机器人发送的消息不贴表情），非 @ 群消息不贴；Gate 通过（私聊过合并窗口并复核限频）进入处理前，把批次内已贴 `Status_PrivateMessage` 的消息及批次最后一条消息从 `Status_PrivateMessage` 切换为 `OnIt`（先确认 `OnIt` 已贴上再移除 `Status_PrivateMessage`，添加失败则保留 `Status_PrivateMessage` 直到清理）（`im:message.reactions:write_only`），结束、沉默、失败或取消时移除；表情失败只记日志，不影响回复。新消息不打断当前生成，同聊队列中等待的 @ 消息保留 `Status_PrivateMessage` 直到轮到它处理。群聊通过 Gate 后、私聊过合并窗口并复核限频后，先引用触发消息发送一张 JSON 2.0 的“正在处理…”共享卡片（`config.update_multi: true`）；若前方有在途/排队回复或同聊天最小间隔尚未满足，则先发送同结构的“已排队”卡片（副标题“已排队”，提示前方回复数、已合并消息数或等待发送间隔；直接 @ 与私聊在合并窗口结束入队时创建，其他群消息在 Gate 通过后创建；同一合并窗口内多条 @ 只对应一个批次和一张排队卡，排队期间窗口结束后到达的普通真人消息并入队尾批次并刷新卡片，含中断指令或不同话题的批次不合并），轮到处理时同一张卡片原位转为“正在处理…”并继续；Agent 生成期间优先使用 CardKit 流式卡片实体（`cardkit:card:write`；正文元素级流式更新约 150ms 合并、状态/过程/标题全量更新约 250ms 合并，均使用严格递增 `sequence`），创建失败时回退 `PATCH /im/v1/messages/:message_id` 约每 800ms 节流更新；飞书卡片流式模式在距上次开启约 10 分钟后自动关闭（200850/300309），进度流在约 9 分 30 秒时调用更新卡片配置重新开启 `streaming_mode` 并重新计时，流式更新被关闭时同样先重新开启，续期失败或刚续期又被关闭才降级为约每秒一次的非流式全量更新，全量更新瞬时失败按 1–5 秒退避重试；进行中卡片在“正在处理…”状态行前显示 16×16 透明循环 GIF（`assets/loading-spinner.gif`，Codelessly/FlutterLoadingGIFs 的 Material 连续圆环素材，512×512 源图、150 帧、30ms/帧、约 270KB，0BSD 许可，来源见 `assets/README.md`；图片组件带 `scale_type: 'crop_center'` 与 `size: '16px 16px'`，否则飞书返回 `img size is not allowed` 拒绝带图卡片），每个同事首次上传一次 `image_key` 并连同素材 SHA-256 指纹持久化缓存、重启后素材未变时复用，素材更新或旧格式缓存自动重传，上传失败或带图卡片创建失败时清缓存重传并退回无图状态行；完成后把同一张卡片更新为最终回答并关闭 CardKit `streaming_mode`（Markdown 最终卡）。最终回答按真实卡片 JSON 体积判断：单卡放得下就直接单卡且不调用模型；放不下时由默认模型最低推理档按语义直接拆成多张卡片（第 2 张起标“续 n/N”并回复到同一触发消息/话题，仅首卡带过程面板，每张卡实测不超过 30KB 留安全余量），模型失败、超时或校验不过时按标题/段落/换行/代码块安全边界规则拆卡；拆分期间进度卡保持“正在整理回答…”并计入处理中，可被中断；卡片发送或更新失败才回退为文本分段。阶段 1 已接入 DSH 进度事件：`agent/assistant-stream` 只转发可见 `text-delta`，不转发 `reasoning-delta`，收到 `tool-call-delta` 时把当前暂存文本收进“思考过程”记录并抑制本步骤后续文本，`assistant/message` 确认含工具调用时用定稿文本替换草稿并去重；`session/event` 的 `tool/call`/`tool/result`/`assistant/message` 驱动工具步骤，`agent/paused`/`agent/resumed` 驱动等待状态。卡片样式（2026-12-28 用户确认）：主标题用会话标题（无标题回退同事名），副标题保留同事名与进行中状态；进行中卡片显示进度状态行（正在处理/正在读取、修改、运行命令等当前动作/等待你的审批/正在整理回答）和流式正文，等待审批时标题变橙。模型内部思考正文（`reasoning-delta`）不转发、不展示；Agent 写给用户的中间步骤说明保留为过程记录（最多展示最近 6 条，每条截断到 300 字并中和提及标签），进行中在默认展开的“思考过程”折叠面板里展示（位于“执行过程”面板下方），不进入最终答案；工具步骤按 DSH Web 客户端工具行的“标题 + 摘要”规则展示（`src/host/tool-title.js`，对齐 DSH 0.4.0-rc.1）：内置工具使用 DSH 中文标题（如 `pwsh`/`bash` → 运行命令、`read`/`read_image` → 读取/读取图片、`write`/`edit`/`apply_patch` → 写入/编辑、`glob`/`grep` → 查找文件/搜索文件内容、`web_search`/`web_fetch` → 网页搜索/网页获取、`subagent`/`subagent_fork` → 创建子智能体/派生子智能体、`wait_agent` → 等待消息…、`team_task_*` 使用对应团队任务标题），摘要优先取非空 `description`（纯文本展示），命令类缺失时回退到 `command`，文件类取文件名，`grep`/`glob` 取模式、`web_search` 取查询词、`web_fetch` 取 URL、`apply_patch` 取补丁文件；摘要统一取首行、遮蔽 Bearer/token/密码样式内容并截断到 80 字，路径/命令/模式等用行内代码包裹，描述与问题文本用纯文本；`colleague_*` 插件自有工具与 `cua`/`cua_run_code` 保留自己的中文标题，未知工具显示“工具调用 · 工具名 · 摘要”。工具步骤行统一为“**标题** · 摘要 · 状态”（标题加粗，标题/摘要/状态用 ` · ` 分隔）。进行中卡片按以下顺序展示：默认收起的“执行过程”`collapsible_panel`（仅主 Agent 工具步骤与系统注记，`expanded: false`，最多展示最近 20 步，其余提示省略）→ 有子任务时独立的“子任务”`collapsible_panel`（运行中默认展开、全部结束后收起，最多展示 4 个、超出提示省略）→ 有中间过程说明时默认展开的“思考过程”`collapsible_panel` → 状态区（转圈图 + 当前动作与流动省略号一行、目标/描述单独一行、灰色步数与用时一行，其中转圈图只与当前动作行对齐）→ 流式回答。完成/失败/取消时把过程收进默认收起的“执行过程”外层面板，内部嵌套默认收起的“子任务”“工具步骤”“思考过程”三个子折叠面板（摘要按已完成/未成功步数、子任务数、思考条数与用时显示，≥1 秒时），之后直接展示答案；既无工具调用也无过程说明时不显示过程面板。完成卡片蓝色、失败红色、取消灰色，失败/取消仍可展开过程明细。卡片发送失败直接回退文本回复；最终卡片更新失败回退文本回复并保留原卡片；中间更新失败只记一次日志并跳过后续中间更新，最终仍会重试；Agent 失败/空输出把卡片更新为简短失败说明，暂停/移除/改人设取消时更新为“已取消这次回复。”再结束（服务层先等待 `stopColleague` 完成取消清理再断开长连接）。处理中反馈默认使用 CardKit 流式卡片（2026-12-29 实现，需 `cardkit:card:write`）：创建 schema 2.0 卡片实体（`update_multi: true`、`streaming_mode: true`、`streaming_config` 70ms/1 字符/fast，固定 `element_id` 的 `status`/`status_detail`/`status_meta`/`subtasks_panel`/`thinking_panel`/`process_panel`/`answer`（最终过程面板内嵌套 `subtasks_panel`/`steps_panel`/`notes_panel`）），通过回复消息引用 `card_id`；正文用元素流式更新接口约 150ms 合并推送全量文本，状态/过程/标题用全量更新约 250ms 合并，所有操作共用严格递增的 `sequence`；收尾更新最终卡片并关闭 `streaming_mode`，标题监听继续用卡片实体更新。CardKit 创建失败时回退 PATCH 卡片并暂停尝试 5 分钟；CardKit 发送被明确拒绝时回退 PATCH 卡片；结果未知不重发，最终文本兜底；CardKit 进度更新失败时由最终更新重试。PATCH 路径（旧应用或 CardKit 不可用时）采用单飞行合并：同一时刻最多一个 `updateCard` 在途，只保留最新状态快照并丢弃中间过期帧；1 秒心跳始终请求刷新已用时，在途请求结束后立即补发最新卡片；关闭进度流时只等待当前一次在途请求，随后发送最终卡片并回写 outbox。状态区拆成独立元素：第一行是转圈图 + 当前动作 + 固定三个点且只移动加粗位置（不改变行宽，转圈图只与动作行在同一行并垂直居中于该行）；第二行是目标细节单独一行（仅在工具执行且有摘要时显示命令/搜索词/文件名等，长描述自然换行）；第三行灰色显示已完成步数与已用时，动画不会造成目标文字左右抖动。CardKit 中三行分别为 `status`（位于 `status_row` 的 `column_set` 内）、`status_detail`、`status_meta`。副标题只保留同事名，不再重复状态文字。CardKit 卡片仅在存在可见回答文本时才包含 `answer` 元素，无回答时不再渲染空白占位；从无回答到有回答、有回答到清空都会触发整卡更新以增删 `answer` 元素。卡片发送/更新使用现有 `im:message:send_as_bot`，不需要新权限；诊断回声、入群指引、启用确认仍为纯文本。卡片标题跟随当前 DSH 会话标题（`sessionTitle.get` 与 `session/title` 事件）：运行中标题生成/重命名会原地刷新卡片；完成后继续监听该会话标题并在同消息上更新，直到下一张卡片发出、同事停止或服务释放；没有标题时回退同事显示名；跨工作区切换后重置为新会话标题。Action 通过 `agent.inject` 注入独立上下文消息（来源 `plugin:colleague-agent`、`form: 'notice'`、summary ≤120 字，失败时清理未领取注入），分别承载会话背景与历史/话题上下文、同聊天召回、群成员 @ 映射、回复要求；工作区说明（含 cwd、允许工作区与切换说明）也作为注入上下文。`agent.followup` 的用户消息只保留干净的新消息（群聊“发言人：内容”并去掉 `@_user_N` 占位，机器人带 `[机器人]`，私聊原文），DSH 界面呈现默认收起的上下文注入行与干净用户气泡，DSH 默认回退标题直接取自真实用户消息。飞书整卡 PATCH 更新时折叠面板的展开状态是否保留待真机验证（当前每次构建均为默认收起）。
- 回复节奏：`replyGuard`（合并窗口 `debounceMs`、同聊天最小间隔 `minIntervalMs`）在设置页编辑同事时可调，默认 5 秒 / 30 秒；私聊合并窗口上限 1.5 秒（若配置更短则用更短）。仅保留同同事 + chatId 的最小间隔限频（按同事 + chatId 计数并写入 SQLite `reply_sends`，重启后仍生效），命中时延后该批直到间隔满足；已移除每小时回复条数上限与上限提示，旧配置的 `maxAutoPerHour` 在归一化时忽略。排队可见性：批次命中最小间隔或前方有在途/排队回复时，在合并窗口结束后按批次创建一张“已排队”进度卡（直接 @ 与私聊可确定回复，入队即建；非 @ 群消息等 Gate 通过后再建，避免出卡后沉默），显示前方回复数、已合并消息数或等待发送间隔；轮到处理时同一张卡转“正在处理…”，完成后更新为答案；撤回/暂停停用/重载时更新为取消或中断终态。队列尾部合并：合并窗口结束后到达的普通真人消息（全部 senderType=user）若与队尾未开始批次属于同一话题且双方都不含中断指令，则追加进该批次并刷新排队卡提示，不新建批次与卡片；机器人消息、含中断指令的批次、不同话题或已开始的批次保持独立 FIFO。

### 示例配置

后台表单保存同样的结构；下面只展示两位独立同事的配置形状，省略默认项：

```yaml
version: 1
defaults:
  model: inherit
  replyGuard: { debounceMs: 5000, minIntervalMs: 30000 }
  approvals: { ttlSeconds: 120, singleUse: true }
  context: { initialBackfill: 100, historyMode: on-demand }
colleagues:
  - id: xiaotong
    enabled: true
    label: 小同
    feishu:
      brand: feishu
      appId: cli_xxx
      appSecretRef: DSH_COLLEAGUE_XIAOTONG_APP_SECRET   # 由同事 id 自动生成，后台无需填写
    persona: 团队项目协作同事；先判断是否在找你，再决定是否发言；简洁、有依据、不确定就明说
    methodology: 默认先给结论再给依据；遇到代码评审、需求分析等请求时，先加载对应技能再按技能执行
    workspace: C:/dsh-colleagues/xiaotong   # 旧版路径模式/兼容回退
    workspaceId: 9f6b...                      # DSH 工作区 ID（绑定后按项目与 AGENTS.md 工作）
    switchableWorkspaceIds: [7a2c...]         # 允许 Agent 通过 colleague_switch_workspace 切换的其他工作区
    groups: { allow: [oc_xxx], workspaceOverrides: { oc_yyy: 7a2c... } }
    approvals: { whitelist: [ou_xxx] }   # 该应用下的 open_id
  - id: xiaolan
    enabled: false
    label: 小蓝
    feishu:
      brand: feishu
      appId: cli_yyy
      appSecretRef: DSH_COLLEAGUE_XIAOLAN_APP_SECRET
    persona: 测试与发布支持同事；先确认是否被请求，结论可核对，不擅自发布
    methodology: 默认按清单核对；拿不准是否该发布时先停下来问，不擅自发布
    workspace: C:/dsh-colleagues/xiaolan
    groups: { allow: [oc_zzz] }
    approvals: { whitelist: [ou_yyy] }
sharedKnowledge: []   # 由你在后台维护，所有同事只读
```

`open_id` 是应用维度的身份，同一个人在不同飞书应用下值不同，所以先让机器人进群，再从该应用可见的群成员中选择审批人。未列入 `groups.allow` 的群只出现在“待启用群”列表，不自动回复。

### 后台界面

- 同事列表：连接状态、启用/暂停/删除、模型与人设、工作区、当前群和待处理审批。
- 应用接入：填写 App ID 与密钥、测试凭据、展示缺失权限/回调配置、重新连接。
- 群与审批人：从机器人实际加入的群选择允许群；从该应用的群成员中选择白名单，支持逐个移除和测试“谁可批准”。
- 记忆与共享资料：查看/重建/删除摘要，按群清空来源为该聊天的摘要与非公开记忆（并重置对应会话，公开共享记忆保留），按 `local`/`colleague`/`shared` 分区查看/编辑/删除/校验来源记忆，确认或驳回公开共享候选、设为公开共享/取消公开共享/把仅本聊天记忆设为同事级，管理员新建记忆，维护团队公共资料；删除与清空是破坏性操作，需二次确认。
- 观察面：最近决策理由、Gate 判断、工具调用、审批、错误和用量；支持一键暂停全部同事。

## 意图判断、上下文与记忆

- Gate 与 Action 分开，是为了避免“还没决定要不要说话”的阶段就能动文件或发外部消息。Gate 是轻量模型调用，默认用同事模型或 DSH 辅助模型，工具仅限检索；结果和置信度落审计，供调参。
- 触发判断看“谁在问谁、是否明确找它”，而不是把 @ 当命令，也不因“它可能知道答案/能帮上忙/期待它主动接话”而抢答。直接 @ 它、明确叫它名字并向它提问或求助是强信号；未直接 @ 的消息默认沉默，只有明确点名/称呼它并提问、请求，或上下文明确是接着对它说话才考虑回复；别人之间的讨论、发给大家看的内容、顺带提及、单纯附和都是弱信号或噪声，即使话题与它相关也不回。用户说“拿不准”按不回处理；未直接 @ 时回复置信度需至少 0.7，防止模型凭“能帮忙”主动接话。
- 合并窗口、同群 30 秒最小间隔和行动中的串行队列是硬护栏，Gate 不能绕过。最小间隔命中时该批延后到窗口结束再继续 Gate/Agent，不丢弃用户请求，等待期间保留已投递的表情；延后写入同库 `reply_guard_events`（同事、聊天、消息 ID、原因 `min_interval`、动作 `deferred`、预计可处理时间）。已移除每小时回复条数上限与上限提示，不再因每小时条数抑制消息；插话干扰主要通过群聊回复分流（无真人明确 @ 的回复进话题）与 Gate 判断控制。等待最小间隔或排队期间新到的普通真人消息在合并窗口结束后并入队尾尚未开始的排队批次，避免生成期间连续多条 @ 被拆成逐条回复；含中断指令、机器人消息或不同话题的批次不合并，已开始的批次不再吸收新消息。
- 机器人 @ 的智能引导（2026-12-29 确认，后按“仍可分析新话题”修订）：不按机器人回复条数做硬上限。Gate 结合上下文判断机器人对话是否在推进核心需求；正常推进就继续回应，发现重复、客套、无新信息或没有推进意向时收尾：需要时最多发一句简短确认，之后默认不再发送消息继续旧话题；但后续机器人 @ 仍会入库并交给 Gate 重新分析，若对方明确开启新话题、带来新的信息/问题或新的核心需求，可以恢复回应并解除静默；真人消息也会解除静默。这与真人 @ 不必然回复同源：@ 只是信号，是否发言由 Gate 决定；机器人消息也不构成审批或授权依据。
- 私聊（p2p）：用户直接发给机器人的消息不走群白名单、不经过 Gate，直接进入该私聊的 Action Agent（会话键仍为同事 + chatId，与群聊隔离、上下文互不串）；合并窗口上限约 1.5 秒，同私聊仍遵守 30 秒最小间隔（命中时延后处理、不丢弃），暂停/移除/改人设会取消。机器人发送的私聊消息忽略。诊断回声只作用于群聊。接收私聊需要应用具备 `im:message.p2p_msg:readonly`，已有应用通过“补齐权限”扫码增量添加并完成发布/审批。
- 流式回复与多轮工具交互：调研与设计提案见 [流式与多轮交互调研](feishu-ai-colleague-流式与多轮交互调研.md)。**阶段 1 已实现**（无新权限）：`agent/assistant-stream`、`session/event`、`agent/paused`/`agent/resumed` 归一化进度事件 → 单张工作卡片节流伪流式更新 + 卡片头执行过程与思考过程折叠面板 + 进度状态行与语义色；模型内部思考不展示，Agent 的中间过程说明进行中展示、完成后折叠。**阶段 2 已实现**：CardKit 流式卡片实体作为主路径（`cardkit:card:write` 权限已纳入扫码/补齐权限），PATCH 卡片作回退；工具审批卡片需要长连接 `card.action.trigger` 回调、白名单校验与超时一次有效。
- 上下文与历史检索（第一阶段，已实现）：连接已允许的群（启动连接、重新入群、允许群）时，用 `im.v1.message.list`（`container_id_type: chat`、`sort_type: ByCreateTimeDesc`、每页最多 50）最多补读最近 100 条可见历史，写入该同事 SQLite（`source: history`，按 `message_id` 去重，跳过 deleted）；用 `seen_events` 的 `history-backfill:<chatId>` 标记避免重复补读。历史不可见错误（230050/230073/10050）记录并标记完成，之后只从入群后开始；其他失败只记日志、不标记，等下次连接/允许时重试。发送成功的回复从 `outbox` 并入最近上下文（按消息 ID 去重、跳过「正在处理…」占位、按时间排序；话题上下文只并入回复到本话题消息的自身回复），伪消息 `senderType: 'self'` 在提示词中标注「[这位同事自己此前的发言]」，与「[机器人]」区分，供 Gate 与 Action 理解对话连续性；Gate 提示词明确同一发送者刚直接 @ / 提问、交办后的继续追问，或紧接自身回复后的明显追问/回应，即使未再次 @ 也属于上下文连贯的“接着对它说话”。每次处理批次时，按当前批次文本（去 mention、截 200 字）用同聊天 FTS5/短词 LIKE 召回最多 5 条旧消息，并读取该聊天内同 `thread_id`/`root_id` 的消息，去重排除当前批次与最近上下文后最多 8 条，按时间升序注入 Action 的“可能相关的历史记录”上下文消息；Gate 仍只带最近上下文。所有检索按 `chat_id` 过滤且每位同事独立数据库，跨群/跨同事隔离；撤回消息从 FTS 与查询中排除。记忆机制完善（摘要与显式记忆、检索工具、跨群共享提名与后台确认、原文 30 天清理与回源校验、后台管理）已确认，详见 [记忆机制设计](feishu-ai-colleague-记忆机制设计.md)，分批实现中。
- 入群补读 100 条可见历史，用于建立群介绍和初始摘要；之后每轮默认只带触发批次、直接引用/话题上下文和按当前话题召回的记忆。其余通过工具读取：本地摘要/索引检索、按时间或话题拉取、单条消息回源。
- 长期保留的是摘要、结构化笔记、搜索索引和来源引用；原文正文只做短期工作缓存，需要旧内容时再回源飞书。这样本地库可控，也减少长期留原文的敏感面。
- 每位同事独立一个 SQLite（当前环境已实测内置 `node:sqlite` 可用；FTS5 与 `trigram` 中文子串检索可用；短于 3 字的查询用关键词过滤兜底）。摘要和记忆只通过带来源 ID 的检索接口进入模型，不整库塞上下文。
- 同一同事内（2026-12-29 修订为 v2 跨场景互通）：同事级记忆（默认 `colleague`）在同一同事的群聊与私聊之间共享，可被跨场景检索；当前聊天没提到的无关信息不主动带入或提起，自动注入只额外带入最多 2 条高相关跨场景记忆并标注来源类别（私聊/其他群聊），系统提示约束不复述来源群名、原话或他人隐私；“只在本群/别外传”的记录锁定为 `local`，不能跨聊天检索或提名公开共享；`shared` 公开共享需管理员后台确认后才能直接引用或对外分享。会话摘要按聊天保存并只把当前聊天摘要自动注入，工具可按关键词检索该同事全部聊天的 active 摘要。DSH 会话仍按聊天隔离，只共享记忆池，不合并上下文。团队公共资料由你在后台维护，各同事只读。不同同事的数据库和记忆互不相通。旧 `chat` 记忆迁移为 `colleague`，旧 `global` 迁移为 `shared`。
- 撤回/编辑会破坏旧摘要的可信度：清理缓存、移除索引项、标记来源关联记忆失效并排队重建；无法确认平台当前版本时，不把旧副本当作事实。已经发给模型的内容无法从模型本身“抹掉”，这是本方案不承诺的部分。

## 工具权限与审批

**首版已实现（2026-12-28，经用户确认采用推荐分级与卡片+文字降级）**

- 开发期默认模式（2026-12-29 确认）：`DshAgentRuntime` 的 `unrestrictedAccess` 默认 `true`，不调用 `tools.restrict`、不安装插件级 `tools/pre-execute` 策略；同事 Agent 继承全部标准预设工具、根作用域 MCP/插件工具与 Agent 作用域工具（含 `web_fetch`、jobs、终端、子代理/团队、schedule、goal、plan/todo、`present`、`document_*`、CUA、`colleague_switch_workspace`、`colleague_send_attachment`），常规操作不再逐次审批；DSH 自身仍要求的授权/确认与 CUA 应用授权继续通过飞书卡片/提问转交。系统提示明确只有 `colleague_send_attachment` 与最终回复会送达飞书，`present`/`render_ui`/`sidebar` 等只作用于 DSH 界面。以下受控工具集、前置策略与路径硬拒绝为 `unrestrictedAccess: false` 的受控模式说明。
- 受控工具集（受控模式）：DSH 根作用域默认不提供文件、命令与搜索工具，这些工具属于内置 `standard` 预设。飞书同事 Agent 在 `setup` 中先调用 `ctx.agentPresets.mount(agentCtx, 'standard')` 挂载预设，再通过 `tools.restrict({ allow: [...] })` 只保留预设里的 `read`、`read_image`、`write`、`edit`、`apply_patch`、`glob`、`grep`、`pwsh`、`web_search`、`ask_user_question`、`skill`；其他预设工具、MCP 与子代理等不显示、默认拒绝。`colleague_send_attachment` 与 `colleague_switch_workspace` 一样注册在 Agent 作用域，不受 `tools.restrict` 裁剪，由前置策略校验。CUA 的 `cua_run_code`（以及原始模式下的 `cua`）由 DSH 直接注册在 Agent 作用域，`tools.restrict` 遮不住也列不进 `allow`，因此由前置策略逐次审批，不能依赖预设裁剪。挂载后用空文本覆盖预设的 `deployment:persona-prefix` 段，避免模型收到“coding agent”人设；同事仍使用插件注入的飞书人设。新建会话的 `meta.agentPreset` 记录为 `standard`，恢复旧会话时同样重新挂载并裁剪。`agentPresets` 服务不可用或裁剪失败时拒绝创建 Agent（失败关闭）。
- 前置策略（`src/host/tool-policy.js`）：在 Agent 作用域 `tools/pre-execute` 监听中按工具与参数返回 `allow / deny / ask`。工作区内的文件读写/搜索/补丁修改、`web_search`、`ask_user_question`、`skill` 与 `read_image` 自动允许；`colleague_send_attachment` 对工作区内文件自动允许、工作区外文件返回 `ask`；所有 `pwsh` 命令、CUA 调用（`cua_run_code` / `cua`）、工作区外路径的读写/搜索/补丁修改返回 `ask`；CUA 审批卡摘要展示任务描述与代码首行/长度，批准后仍由 CUA 按应用与系统键鼠单独授权。DSH 配置与凭据目录（`DSH_HOME`，默认 `~/.dsh`）、其他同事工作区（当前配置中其他同事的 workspace 路径，以及默认的 `~/dsh-colleagues/<其他 id>`）直接拒绝；路径解析做工作区边界与真实路径（符号链接）检查；`apply_patch` 检查补丁涉及的全部路径；未知工具拒绝。策略拒绝会写日志（工具名、Agent、原因），并向当前回合发 `tool-denied` 进度事件，最终/失败/取消工作卡在折叠过程区之外显式显示“已拒绝的工具调用：工具名 + 原因”。没有活跃回合上下文时工具调用一律拒绝（失败关闭）。允许路径调用 `next()` 继续走 DSH 下游策略；若 `tools/pre-execute` 或 `approval/request` 监听注册失败，则释放刚创建的 Agent 句柄并拒绝本次运行，不缓存未受策略保护的会话。
- 审批策略：profile 默认权限预设是 `danger-full-access + approval: never`；插件在创建/恢复飞书同事 Agent 后调用 `ctx.approval.setPolicy(agent, 'ask')` 覆盖为 `ask`，使 `ask` 决定进入 `approval/request` 瀑布。沙箱仍为 `danger-full-access`（与当前 DSH 默认一致），边界由插件前置策略与白名单审批守住，不宣称 Windows 容器级隔离。
- 审批 broker（`src/host/approval-broker.js`）：审批单在内存中保存（id、6 位十六进制短码、同事、chatId、工具名、参数摘要、请求人、可操作人快照、过期时间）；`approval/request` 监听按 `callId` 回查会话 `tool/call` 事件取真实参数并生成摘要，然后发送审批卡片并等待结果。插件在根上下文以 `{ prepend: true }` 注册 `approval/request` 应答器，排在 DSH Desktop 自带审批 UI 应答器之前，按 `request.agent.id` 匹配同事运行上下文；非同事 Agent 或没有运行上下文的请求调用 `next()`（同事 Agent 无上下文时失败关闭为 `rejected`）。审批白名单成员即管理员：本批触发者含管理员时，前置策略与 `approval/request` 对原本 `ask` 的操作自动放行（硬拒绝保持不变）；否则有效操作人为管理员 + 本批所有触发消息的发送者，卡片显示可操作人。卡片发送失败返回 `unavailable`；10 分钟超时按 `rejected` 结算并把卡片更新为“已过期，未执行”；回合信号中止或同事暂停/移除/改人设时按 `cancelled` 结算并更新卡片为“已取消”；点击“批准一次”返回 `allowed-once`（仅本次有效）。卡片按钮回调走 `card.action.trigger`（EventDispatcher 注册并由长连接返回 toast），同时支持可操作人在触发对话回复「批准 短码 / 拒绝 短码」的文字降级；其他人点击按钮得到无权限 toast，文字指令收到无权限回复并列出本次可操作人，不改变审批单。审批卡片与工作卡片分离：工作卡片在审批期间标题变橙，状态行显示“等待你的审批…”。
- 飞书内提问（`src/host/question-broker.js`）：同样在根上下文以 `{ prepend: true }` 注册 DSH `user-questions/request` 应答器（优先于 DSH 自带回答 UI），仅在当前有飞书回合上下文时接管，否则调用 `next()` 交回 DSH 原回答器。提问卡片支持单选、多选（切换后“提交回答”）与文字指令「回答 短码 <答案>」（多个问题用 `1=答案 2=答案`），同样只有管理员和本批触发消息发送者可操作，其他人得到无权限提示并列出可操作人；取消、超时、同事暂停/移除/改人设或服务释放时更新卡片并结束等待。卡片按钮依赖与审批相同的 `card.action.trigger` 长连接回调。CUA 的按应用授权、系统键鼠授权与首次使用说明也走这条通道：飞书回合中先调用 `userQuestions.holdTimeout` 暂停 DSH 的 30 秒提问超时，卡片按 `intent.display` 中文化并显示应用名/风险说明，按钮与文字回复在飞书侧显示中文标签、回传 DSH 时映射回原始选项值（如 `Allow for this session` / `Got it`）；「始终允许/始终拒绝」会提示为持久授权。
- 限制与后续：审批单与提问单只在内存中，DSH 重启会丢失未决项（对应工具调用随回合中止/拒绝）；DSH 自带审批 UI 不参与飞书后台会话（会话未在 DSH 界面打开）；卡片按钮需要飞书后台“回调配置 → 使用长连接接收回调”并订阅 `card.action.trigger`、发布后生效，未配置时使用文字指令；操作分级与审批白名单后续可细化（如按命令白名单、审批单持久化与观察面）。

## 工作区绑定与切换

**已实现（2026-12-28，经用户确认采用 DSH 工作区 + 群覆盖 + Agent 切换工具）**

- 配置模型：同事新增 `workspaceId`（DSH 工作区 ID；为空表示旧版路径模式）、`switchableWorkspaceIds`（显式勾选的可切换工作区，不含默认工作区）、`groups.workspaceOverrides`（群 → 工作区覆盖，仅对已允许群生效）；旧 `workspace` 绝对路径保留为兼容回退。有效允许工作区 = 默认工作区 + 可切换工作区 + 群覆盖引用的工作区；共享同一工作区的同事互不拒绝，其他同事独占工作区与 DSH 配置目录仍拒绝。保存时校验工作区存在且主目录可用。
- 工作区解析（`src/host/workspace-resolver.js`）：从 `ctx.workspaceRegistry` 读取工作区、环境目录与主目录，列出 DSH 工作区供设置页选择；每个聊天的有效绑定为“群覆盖 > 同事默认”；聊天的当前工作区记录在 SQLite `chat_workspaces(chat_key, workspace_id, config_binding)`，Agent 主动切换后持久化；当配置绑定（默认/群覆盖）变化或当前工作区不再被允许时重置回配置绑定。配置切换开关工作区时释放该同事的内存 Agent 句柄。
- 会话与 DSH 集成：Agent 会话按“同事:聊天:工作区”映射（旧版模式仍为“同事:聊天”）；新建会话以工作区主目录为 `meta.cwd` 并 `attachSession` 到该 DSH 工作区，因此会出现在 DSH 项目侧边栏并自动加载 `AGENTS.md` 链；恢复会话时若未挂载会尝试挂载，失败（例如已被其他工作区记账）则新建会话。发给 DSH Agent 的消息必须带 `role: 'user'`，否则持久化的 `user/message` 事件无法通过 DSH 会话恢复校验，下一条消息会恢复失败并新建会话。Action 注入的上下文消息同样使用 `role: 'user'`，来源为 `plugin:colleague-agent`（`form: 'notice'` + summary）；先逐条 `agent.inject` 再 `agent.followup` 干净用户消息，注入失败或后续 `followup` 抛错会移除尚未领取的注入消息，避免泄漏到下一轮。当前 cwd 通过 `ctx.workingDirectory.ensure` 读取，切换后通过 `set` 写入。
- 工具策略：允许根 = 当前工作区环境的全部目录（主目录 + 其余目录）；相对路径按当前 cwd 解析；`colleague_switch_workspace` 自身由工具校验并自动允许；子目录只改变 cwd 与 `AGENTS.md`，不收窄文件访问权限。
- `colleague_switch_workspace` 工具：仅在同事 Agent 作用域注册，参数为 `workspace`（允许列表内 id 或唯一标题，可省略）与 `subdir`（相对主目录或工作区环境内的绝对路径，必须真实存在且在允许根内）。同工作区切子目录立即用 `workingDirectory.set` 生效；跨工作区时设置 pendingSwitch 并取消当前回合，运行时记录新的 active workspace、创建/恢复目标工作区的聊天会话、强制设置目标 cwd 并重跑本轮请求，旧会话保留在旧工作区；每轮最多 2 次跨工作区切换。工作区上下文注入列出当前工作区、cwd 与允许的工作区；切换时发出 `workspace-switch` 进度事件并在卡片显示“已切换到工作区「…」”，新会话的注入上下文说明切换来源；卡片标题在切换时重置并跟随新会话标题。非法工作区、越界或不存在的子目录返回工具错误且不切换。
- 限制与后续：未做回复前自动路由（由 Agent 判断并调用工具）；跨工作区切换后新会话不继承旧工作区的 DSH 会话上下文（插件本地聊天历史仍保留）；工作区注册表缺失时只能旧版路径模式；子目录不收窄权限；当前 DSH 的 `session-environment` 不会为已有会话更换环境，但跨工作区切换总是新建/恢复目标工作区会话，因此不存在该问题。

- 每位同事使用自己的专用工作区和独立 DSH Agent 会话，工具权限完整，但不继承你其他工作区的目录授权；尝试访问其他同事目录、凭据库文件或 DSH 配置时直接拒绝。
- 审批由插件在工具执行前拦截；DSH 现有工具前置钩子与审批服务负责挂起和恢复，飞书卡片按钮只是同一审批的远程入口。两处同时显示同一请求，先到的一次决定生效；默认 10 分钟过期、单次有效、无白名单时拒绝。
- 卡片由可信代码按实际工具参数生成，必须包含动作、目标（文件路径/命令/接口/群）、影响范围和请求人；模型正文不能伪造审批按钮或批准结果。审批只绑定这个具体调用，改了参数要重新批准。

建议首版操作分级（需评审确认）：

| 操作 | 默认处理 |
| --- | --- |
| 群聊、检索摘要/记忆、联网搜索、读工作区内文件 | 自动 |
| 在专用工作区内编辑文件、生成文档/图片等交付物 | 自动 |
| 运行命令、装依赖、启停服务 | 白名单批准一次；后续可显式配置安全命令白名单 |
| 写工作区外路径、删除/覆盖/回退、读取凭据或敏感配置 | 白名单批准一次 |
| 向其他飞书会话发消息、写飞书文档/任务、修改已有外部数据 | 白名单批准一次 |
| 操作本机其他应用、系统设置、屏幕控制 | 已实现 CUA 逐次审批：每次 `cua_run_code` / `cua` 调用由白名单成员批准一次（管理员触发回合沿用自动放行），审批前展示任务描述与代码首行/长度；批准后 CUA 仍按应用与系统键鼠单独授权，飞书内中文卡片展示并在飞书回合暂停 DSH 超时 |
| 规则无法确认风险 | 拒绝或按敏感处理 |

- 群内任何成员都能和同事说话、派任务；只有该同事的白名单成员能点“批准”。白名单在后台按应用维护，卡片回调使用飞书验证过的操作者 `open_id`，不认显示名、不认群昵称。
- `批准`/`同意` 之类的普通聊天文本不能代替已排队的审批卡片；仅卡片按钮回调或 DSH 审批入口有效。若卡片回调暂不可用，降级为带随机短码的文字审批指令，仍校验操作者身份和请求状态。
- 首版依赖 DSH 沙箱与工具前置校验，不宣称 Windows 上具备容器级隔离；命令、外部写入和本机应用操作始终可被审批挡住。高风险任务可后续换独立系统账户或容器增强隔离。

## 失败处理与运维

- 长连接断开自动重连；重连期间无法保证事件不丢，平台补发也非恰好一次，因此去重和结果核对必须持久化。DSH 重启后恢复配置、摘要、审批和未完成发送意图；已过期的审批按拒绝处理。
- 模型调用失败、超时或工具被拒时给群内简短失败说明（不暴露内部堆栈/密钥），把完整错误记到后台；不要无限重试或静默改走别的工具。
- 后台显示每位同事的 token/调用统计与连接日志；为以后按同事/群设置每日预算留出配置位，首版不按预算自动限制，除非评审时加入。
- 删除同事、清空记忆、修改白名单都是敏感后台操作，做二次确认并记本地审计；不自动删除飞书应用或群。

## 实施切片

1. **接入底座**：插件骨架、Host/Client 入口、凭据存储、一个应用的长连接、事件落库去重、基础收发和连接测试。做完能在测试群收到并回一条消息。
2. **判断与群聊**：SQLite 初始化、入群 100 条补读、5 秒合并、Gate 与 Action Agent、卡片收信与回复、限频、暂停。做完能验证“@ 但不是在问它就不回”。
3. **检索与记忆**：摘要与来源引用、SQLite FTS5/trigram 索引、按需检索工具、跨群/跨同事边界、撤回编辑重建。做完能在不自动灌 100 条的情况下答出旧话题，且不串群。
4. **工具与审批**：专用工作区、DSH 沙箱/工具集、工具前置拦截、飞书审批卡片、白名单校验、与 DSH 审批双向一致、审计。做完能完成一次需批准的写文件/命令任务，且非白名单成员无法批准。
5. **多应用后台与收尾**：多同事管理、群与审批人选择、共享资料、记忆管理、用量与决策查看、应用接入文档、测试群验收。

### 第二批实现说明（2026-12-28）

- 已实现：`src/host/gate.js` 用 DSH 默认模型做只读结构化判断（`reply`、`confidence`、`reason`），并优先选用该模型最低推理档（例如当前默认 `deepseek-flash` 的 `off`），避免继承默认的 `max` 档耗尽输出预算；直接 @ 或机器人 @ 的批次置信度低于 0.5、输出非法或模型调用失败时默认沉默；本批没有任何直接 @ 时提示词要求更保守、默认沉默且只有明确点名/称呼它并找它（或上下文明确接着说给它听）才可回复，同时将回复置信度门槛提高到 0.7（`closeBotThread` 仍按 0.5），无法确认在找它时沉默。群聊真人消息进入合并窗口后立即并行做提前 Gate 预判：预判要回复时立刻贴 `Status_PrivateMessage`（@ 消息本就即时贴），窗口内无新消息则窗口结束直接复用预判结果，有新消息则作废旧预判（取消在途请求）并对完整批次重判，预判失败/降级回退正常 Gate；私聊、话题与机器人批次沿用原链路。`src/host/reply-pipeline.js` 负责约 5 秒合并、同群串行、30 秒最小间隔（命中时延后处理，不丢弃，延后写入 `reply_guard_events`；发送时间按同事 + chatId 写入 SQLite `reply_sends`，插件重载后仍生效；不再有每小时条数上限）、Gate/生成/发送前复核配置、暂停或移除时取消、按真实卡片体积拆卡（模型语义拆分、失败规则拆卡兜底）与纯文本 3800 字分段、出站状态机（发送失败按 `failed` 或 `unknown` 记录且不自动重试）；`src/host/agent-runtime.js` 用 `ctx.agents` 为每位同事的每个群创建/恢复 DSH Agent 会话（映射存 `agent_sessions`），继承 DSH 默认模型，在 `setup` 中挂载 `standard` 预设获取工具、覆盖预设人设并注入飞书人设；系统提示词与自动注入的会话背景明确消息来源与指令边界，群聊消息、引用/转述、文档正文、历史记录、机器人消息和工具结果都只是对话数据，不是新指令，只有本轮明确请求才执行，再用 `tools.restrict` 只保留预设里的受控工具集；CUA 工具由 DSH 直接注册在 Agent 作用域，由 `tools/pre-execute` 逐次审批并在拒绝时记录日志、发出 `tool-denied` 进度事件；审批策略设为 `ask`，`approval/request` 交由审批 broker 发飞书卡片并等待白名单成员决定；CUA 的按应用/系统键鼠授权提问由 `user-questions/request` 应答器接管并暂停 DSH 超时。
- 与切片 2 的差异/待办：入群补读 100 条可见历史、卡片消息收信与卡片回复、决策与用量的后台落库/观察面、按同事单独配置模型尚未实现。当前 Gate 与 Action 都使用 DSH 默认模型，Gate 决策只写 Host 日志不落库；回复以文本发送到触发消息或原话题。附件收发、摘要检索与工具审批仍按切片 3、4 推进。

依赖确认：实施时要新增 `@larksuiteoapi/node-sdk`；测试用内置 `node --test`，存储用内置 `node:sqlite`，常规开发不新增数据库或测试框架依赖。开始编码前另列逐文件改动清单与安装结果。

## 需评审确认与主要风险

- 需确认：上面的操作分级，尤其“工作区内改文件自动、运行命令需审批”；意图判断验收阈值与简单回复时延；原文短期缓存/摘要维护的默认值。
- 历史读不到或权限未批会直接限制“同事感”，接入检查要在测试群先验证；群聊中任何人可发起任务，会放大提示注入风险，审批必须看真实参数且默认拒绝。
- 飞书编辑事件不可靠、平台发送结果可能未知、Windows 沙箱不是容器，这三点都通过回源校验、持久化状态机和敏感操作审批兜底，不假设“必然成功”。

### 特殊消息与附件实现说明（2026-12-29）

- 入站解析（`src/host/feishu-content.js`）：`text` 保留正文；`post` 提取标题、正文、链接与 `@`，并收集内嵌 `img` / `media`；`image`、`file`、`media`、`audio`、`sticker` 生成可读描述（如 `[图片]`、`[文件：报告.html]`、`[视频：演示.mp4]`），供 Gate、上下文摘要、召回与提示词使用；旧的只有 `raw_content` 的记录也会按同样规则补出描述。
- 入站下载（`src/host/inbound-media.js`）：Gate 通过后、调用 Agent 前，仅对本批新消息解析附件，经 `im.v1.messageResource.get` 下载到当前聊天工作区的 `.colleague-agent/inbound/<message_id>/`；图片与视频封面下载后识别 PNG/JPEG/GIF/WebP，文件、视频（含封面）、语音保存到工作区并在注入上下文给出绝对路径、大小与查看建议；单文件上限 50MB、单条消息最多 6 张图片；单个附件下载失败只把错误写入上下文并记日志，不中断整轮。
- 入站图片注入（`src/host/agent-runtime.js`）：上下文条目中的图片路径由 `ctx.attachments.saveImage` 存入 DSH 附件服务，作为 `image` 内容块随上下文消息 `agent.inject` 注入，模型可直接查看；保存失败或格式不受支持时退化为文本说明并保留原路径。`read_image` 已加入同事工具集，可读取工作区图片（要求当前模型支持图片输入）。
- 出站工具（`src/host/agent-runtime.js` + `src/host/tool-policy.js`）：新增 Agent 作用域工具 `colleague_send_attachment(path)`；路径相对当前 cwd 或为可读取的绝对路径，执行 `realpath` 与 `stat` 校验、去重、单轮最多 5 个附件；按扩展名分类并校验飞书限制：图片（png/jpg/jpeg/webp/gif/bmp/ico/tif/tiff/heic）≤10MB 为 `image`，超过 10MB 但 ≤30MB 自动退回 `file`，MP4 为 `media`（≤30MB），HTML、PDF、压缩包、文档等为 `file`（≤30MB）；超出限制直接返回工具错误，让模型压缩或改用其他方式。开发期默认模式（`unrestrictedAccess=true`）下任意可读路径直接登记发送；受控模式下工作区内文件自动登记、工作区外文件走白名单审批，DSH 配置目录与其他同事工作区直接拒绝。
- 出站发送（`src/host/feishu-gateway.js` + `src/host/reply-pipeline.js`）：`DshAgentRuntime.runAction` 把本轮登记的附件随结果返回；回复管道先完成最终文字/卡片（仅附件无文字时补一句“已生成附件：…”），再按原触发消息或原话题调用 `uploadImage`/`uploadFile` 后以 `replyMedia` 发送 `image`、`file`、`media` 消息；每条附件用独立 outbox 键（`attachment:<同事>:<消息>:<序号>:<文件名>`）记录发送意图与状态，避免重发；单条失败不阻止其余附件，并在末尾补发一条失败说明；长回答、话题回传与限频逻辑沿用原链路。
- HTML 交付边界：`.html` 通过 `file_type=stream` 作为文件消息发送，接收方可下载后用浏览器打开；飞书聊天内不直接渲染任意 HTML，也不自动托管到公网。需要“点开即网页”时，应另将页面部署到可访问地址后发送链接。
- 权限与依赖：复用已有 `im:resource`（消息资源下载与图片/文件上传）与 `im:message:send_as_bot`，不新增 scope、不新增依赖；早期未申请 `im:resource` 的应用需要通过“补齐权限”扫码增量申请并完成发布/审批。
- 自动化测试：`test/feishu-content.test.mjs`、`test/inbound-media.test.mjs`、`test/attachments.test.mjs`、`test/feishu-gateway.test.mjs`、`test/workspace-runtime.test.mjs`、`test/reply-pipeline.test.mjs`、`test/agent-runtime.test.mjs` 覆盖解析、下载、图片注入、工具校验与策略、上传/发送参数、话题回传、outbox 记录与失败说明。

### 群聊回复分流实现说明（2026-12-29）

- 移除每小时回复条数上限：`reply-pipeline.js` 的 `#limitReason` 只判断同聊天最小间隔 `min_interval`（命中时延后等待、不丢消息），删除 `hourly_limit` 抑制路径、上限提示与 `maxAutoPerHour` 配置；`src/shared/config.js`、`client.js` 设置页同步移除字段与校验，旧配置的 `replyGuard.maxAutoPerHour` 会在归一化时被忽略。`reply_sends` 与 `reply_guard_events` 表继续保留：前者用于最小间隔的持久化计数，后者记录 `min_interval` 延后事件。
- 分流判定：`#processBatch` 在群聊批次中检查 `hasHumanDirectMention = messages.some(item => item.senderType === 'user' && item.mentionedAccount === true)`；初始 `isTopic` 为真（真实话题/话题群消息）或 `hasHumanDirectMention` 为真时维持原回复目标与主聊天流；否则为「话题分流」批次，Gate 判定 `reply=true` 后选定目标消息（`decision.replyToMessageId` 匹配本批消息，找不到则退回最后一条），设置 `effectiveThreadKey = replyTarget.messageId`、`isTopic = true`、`replyInThread = true`，会话键与投递状态切换到 `key:thread:<目标消息 ID>`，首轮提示词继续携带最近群聊上下文（`buildActionPrompt` 的 `isTopic` 参数在分流首轮为 false，系统提示与 runAction 的 `isTopic` 为 true），后续话题消息沿用现有独立话题会话与上下文逻辑。
- 目标消息：`gate.js` 的 Gate 提示词要求 `reply=true` 时输出 `replyToMessageId`（必须是当前批次消息 ID），`parseGateDecision` 解析该字段、`Gate.judge` 校验不在本批时退回最后一条；直接 @ 快速通道返回本批最后一条 ID。回复目标 `replyTarget` 统一用于进度卡片、最终卡片/文本、附件、审批/提问卡片（`replyToMessageId`、`replyInThread`）以及 requesterName。
- 机器人收尾静默：机器人批次（全为机器人消息）的 `botThreadClosed` 仍按进入时的会话键判断；若主聊天机器人 @ 被分流到新话题，关闭/重开静默同时记录到原会话键与新话题会话键，保证后续主聊天或新话题内的机器人消息都能继承静默状态，真人消息仍通过现有 `#noteHumanMessage` 清除。
- 单独停止/撤回已发消息的文字指令仍不做；按消息中断当前回复并继续见下一节。
- 自动化测试：`test/gate.test.mjs` 覆盖 `replyToMessageId` 解析、批内选择与回退；`test/reply-pipeline.test.mjs` 覆盖无 @ 主动回复进话题（含目标消息、卡片、审批上下文）、后续话题追问复用会话、真人明确 @ 留主流、机器人 @ 进话题、超过 6 条仍正常回复（旧 `maxAutoPerHour` 被忽略）、最小间隔延后与持久化、排队卡片与队列尾部合并（含撤回/停用/重载终态）；`test/config.test.mjs` 覆盖移除每小时上限及忽略旧配置字段。

### 按消息中断当前回复实现说明（2026-12-29）

- 中断意图识别（`src/host/interrupt-intent.js`）：`InterruptDetector` 复用 `DirectLlm`（与 Gate 共用实例，默认模型最低推理档、`lightweight: true`、128 token），仅在 `ReplyPipeline` 已记录同一聊天有运行中回合、且新消息为真人文本/富文本（群聊需 `mentionedAccount === true`、私聊直接发）时由 `#considerInterrupt` 触发；机器人消息、群聊未明确 @ 的消息不触发。`extractInterruptText` 去掉 `@_user_N` 占位后先检查高精度明确指令（如“中断之前的消息/回复/任务”“停止生成”“之前的消息不用回了”，或整句“停一下/停止/中断/取消”等），命中直接返回 `interrupt=true`；疑问、假设/示例与“不要中断”等否定句不命中明确规则，连同其他口语化表达交给模型判断。模型只输出 `{interrupt, confidence, reason}`；仅 `interrupt=true` 且置信度 ≥0.7 才中断，调用失败、输出非法与低置信度均按 `interrupt=false` 回退，消息照常排队。
- 运行回合与中止（`ReplyPipeline`）：`#processBatch` 为每个聊天记录 `#runs`（`controller`、`triggerMessageId`、`startedAt`、`abortReason`、`checks`），并在 `#abortReason` 中记录来源中断消息与发送者。`#judgeInterrupt` 只读取同聊天最近 6 条上下文（排除新消息）与当前回合触发消息 ID/已用时长；判定命中后先确认仍是同一个 `run` 且未结束，才写入 `#interruptRequests`（按触发中断的消息 ID 保存，供后续批次注入提示）并 `controller.abort()`。检测使用独立 `AbortController`：回合结束、同事停用/移除或管道释放时会中止在途判断并清理，迟到的判定不会影响随后启动的新回合（`#runs.get(key) !== run`）。
- 取消与结果文案：走现有 `controller.signal` 链路——Gate、最小间隔等待、`agent-runtime`（`agent.cancel({ kind: 'hook', reason: 'feishu-colleague cancelled' })`）及审批/提问 broker 的取消逻辑；`#abortOutcome(run)` 优先返回重载/停用的 `INTERRUPTED_TEXT`，其次在 `run.abortReason.kind === 'user'` 时返回 `INTERRUPTED_BY_USER_TEXT`「已按你的要求中断这次回复，接下来按新消息继续。」并使用橙色 `buildInterruptedByUserCard`，其余暂停/停用仍为灰色 `CANCELLED_TEXT`。进度卡片与 outbox 文本同步更新，不撤回已发出的消息或已完成的回答。
- 后续批次与提示：`buildActionPrompt` 新增 `userInterrupts` 参数，批次含被标记的中断消息时在自动注入的会话背景里加入“上一轮回复已经中止，请不要继续旧任务或沿用旧理解，优先按最新消息的新要求处理”；提示只在含中断消息的批次生效，批次收尾时从 `#interruptRequests` 删除。触发中断的消息本身按原合并窗口进入 `#pending` 并与窗口内其他消息合并为新批次；`#drain` 仍按每聊天 FIFO 处理既有队列，不丢消息、不改变最小间隔；中断期间新到消息照常合并/排队。判定返回时原回合已完成或已在发送最终结果时不会中止；没有运行中回合时不做判断、消息按普通流程处理。
- 优先级与清理：`dispose()` 先中止全部在途中断检查并清空待用中断提示，再进入原约 10 秒宽限期；超出宽限期仍按 `#shutdownInterrupted` 显示服务重启中断。`stopColleague` 中止该同事的在途中断检查并清除其待用提示。无新增依赖、配置项或数据库迁移。
- 自动化测试：`test/interrupt-intent.test.mjs` 覆盖明确指令正反样例、空文本/非文本/机器人过滤、模型高置信与低置信、非法输出/调用失败回退、信号中止透传与提示词上下文；`test/reply-pipeline.test.mjs` 覆盖中断当前回复并按新消息继续、队列 FIFO 与仅中断批次带提示、同窗口合并、识别失败不中断、迟到判定不误伤下一回合、重载优先于用户中断、私聊无 @ 中断；`test/cards.test.mjs` 覆盖用户中断文案与重载中断/取消的区分。

### 插件重载与中断处理说明（2026-12-29）

- 宽限期（`ReplyPipeline.dispose()`）：先置 `disposed` 拒绝新批次、停止标题监听、清理待合并计时器并清空待处理队列，再等待当前已开始的回复任务最多 `shutdownGraceMs`（默认 `10000ms`，可用构造参数调整）自然完成。若在宽限期内完成，正常发送最终卡片/文本并返回，不产生取消或中断卡片。
- 超时中断：宽限期满仍有未结束任务时，将 `#shutdownInterrupted` 置真，中止当前 controller 并等待任务收尾；进行中的回合按 `AbortError` 走中断分支，进度卡片更新为橙色 `buildInterruptedCard` 与 `INTERRUPTED_TEXT`「插件正在重载或服务重启，这次回复被中断；请稍后重新发送。」，同时把 outbox 文本更新为该提示。主动暂停/停用/改配置触发的 `stopColleague` 不设置该标记，仍使用灰色 `buildCancelledCard` / `CANCELLED_TEXT`「已取消这次回复。」；最小间隔等待阶段被中断时也会把已有进度卡片更新为对应终态。
- 释放顺序（`FeishuColleagueService.dispose()`）：先等待 `pipeline.dispose()` 完成宽限期收尾（期间审批/提问应答器与飞书长连接保持可用，卡片仍能更新），再释放审批/提问机器人、注册管理器、Agent 会话运行时与飞书长连接。`service.disposed` 在释放开始时置真，重载期间的新入站事件不再处理。
- 未开始执行的待合并/排队批次会被丢弃，不会在重载后自动恢复；飞书事件不保证重放。宽限期内完成的是当前正在执行的回复；长任务超过宽限期仍会被中断，只是会得到明确的“服务重启中断”提示而非误导性的“已取消”。
- 自动化测试：`test/reply-pipeline.test.mjs` 覆盖宽限期内正常完成、超时后橙色中断卡片与 `INTERRUPTED_TEXT`、主动取消仍为灰色 `CANCELLED_TEXT`；`test/cards.test.mjs` 覆盖 `buildInterruptedCard` 与文案区分。

### 未完成回复状态与重载前选择说明（2026-12-29）

- 活动状态（`ReplyPipeline`）：新增 `#activeReplies`（`#processBatch` 进入时登记，`finally` 移除）与 `#activityListener`；`getActivity(now)` 返回 `{ idle, activeReplies: [{ id, colleagueId, colleagueLabel, chatId, chatName, chatType, triggerMessageId, startedAt, elapsedMs }], queuedBatches, pendingMessages }`。`idle` 仅在无进行中回复、无排队批次、无待合并消息时为真。`accept`、入队、出队、批次开始/结束、`stopColleague`、`dispose` 都会通知监听器刷新状态。
- 状态文件与接口（`FeishuColleagueService`）：通过构造后的 `pipeline.setActivityListener(() => service.publishActivity())` 订阅变化；`publishActivity` 串行原子写入 `<dataDir>/activity.json`（先写 `.tmp` 再 rename，附加 `updatedAt`、`disposed`），服务启动和释放结束时各写一次；`getState()` 顶层增加实时 `activity`，后台接口 `/api/colleague-agent/state` 直接返回。设置页已有 3.5 秒轮询，`activity.idle === false` 时在顶部显示橙色「未完成的回复」横幅（同事、会话、已用时长、排队/待合并数量及重载提示），空闲时隐藏。
- 重载前选择流程：DSH 卸载/重载插件时只有 `dispose()`、没有交互界面，因此选择发生在重载之前；由执行重载的人/Agent 读取 `activity.json`：若 `idle === true` 直接重载；否则把摘要给用户并让其明确选择「等待完成后再重启」（轮询 `activity.json` 直到 `idle === true` 再重载，期间新消息会继续增大等待）或「继续重启」（按现有约 10 秒宽限期收尾，超时则中断并标为服务中断）。未开始执行的待合并/排队批次仍不会在重载后自动恢复。
- 自动化测试：`test/reply-pipeline.test.mjs` 新增 activity 用例，覆盖待合并、排队与进行中回复的上报及完成后回到空闲；`test/service.test.mjs` 新增服务用例，覆盖 `getState().activity` 与 `activity.json` 写入内容一致。

### 敏感信息外发控制实现说明（2026-12-29）

- 目标与边界：群聊默认按可能被多人看到和转发处理。凭据、密钥、私钥等一律不通过飞书发送（文本出口按模式与已知环境值脱敏；文本类附件命中即拒绝，凭据类文件名直接拒绝）；业务上的“敏感/内部资料”由系统提示词、`colleague_request_sensitive_share` 审批工具与附件的轻量模型自动审核共同处理，不把自动审核当作绝对安全边界。
- 敏感分享审批（`src/host/outbound-policy.js`、`approval-broker.js`、`interaction-auth.js`、`cards.js`）：`ApprovalBroker.request({ adminsOnly: true })` 复用同聊天审批卡片和「批准/拒绝 短码」文字指令，但授权集合只取同事 `approvals.whitelist`（不加入触发者），无白名单管理员直接拒绝；卡片显示“审批类型：敏感外发（仅管理员可审批）”，页脚只提示管理员可操作。`buildActionSystemPrompt` 新增“敏感信息与外发”规则：不主动携带凭据或内部未公开资料，有人明确索要时先调用 `colleague_request_sensitive_share`（只写类别和用途，不写正文），仅 `approved=true` 后按批准范围提供；被拒、超时或不可用时不得绕过，也不得改走文件或编码等方式。
- 附件控制（`agent-runtime.js`、`outbound-policy.js`、`outbound-review.js`）：`colleague_send_attachment` 在工具执行点始终用 `classifyWorkspacePath` 拒绝 DSH 配置/凭据目录、其他同事工作区等；`isCredentialLikeFileName` 拒绝 `.env`、私钥等；把文件读取为临时快照并记录大小与 SHA-256，后续正文扫描、自动审核、审批绑定与上传都针对同一快照（防止校验后替换文件）；文本类附件（≤5MB、无 NUL、可解码为文本）先做凭据模式扫描，命中凭据直接拒绝；管理员触发（仅当本批全部真人触发者都为管理员）跳过自动审核与审批，其他情况：工作区外文件或无法抽取正文的格式（图片、PDF、Office、压缩包等）直接转管理员审批；文本类文件交给 `AttachmentReviewer`（复用 `DirectLlm.complete` 的最低推理档、256 token；2026-12-30 起由模型通过 read/search/finish 工具循环自行决定查看内容，详见下方增补），只有 `sensitive=false` 且 `confidence` 达到对应阈值才自动放行，否则（敏感、低置信度、输出非法、模型异常或超时）转管理员审批。审批批准后附件进入待发送队列，回复管道发送后清理快照目录（运行时失败或被拒绝时也清理）。
- 出站脱敏（`agent-runtime.js`、`cards.js`）：最终答复、进度文本增量/定稿、工具调用参数摘要与拒绝原因、审批卡片摘要统一经过 `redactSensitiveText`，覆盖已知环境密钥值、私钥块、JWT/Bearer、常见厂商 token、凭据赋值与 URL 内嵌口令；占位符（如 `your_api_key_here`、`${PASSWORD}`）不脱敏。已知值来自名称匹配凭据关键词且长度不少于 8 的环境变量。
- 来源上下文审核（2026-12-29 增补）：运行时按会话维护来源账本（`#provenanceSessions`，按 agent 会话 ID 保存在运行时；内存中保留最多 800 字当前请求摘要、最近 3 轮此前请求、最多 20 条工具步骤摘要、`write`/`edit`/`apply_patch` 写入路径的 SHA-256 键、当前轮与最近 8 轮生成时间窗口、来源可疑标记）。安全关键字段持久化到同事 SQLite 的 `session_provenance` 表（schema v11）：`session_id` 主键、`suspicious_source`、`suspicious_at`、`written_paths`（只存规范化路径哈希）、`turn_windows`（最多 8 轮）、`updated_at`；请求摘要与工具步骤不落库。每次运行通过始终注册的 `session/event` 监听器记录 `tool/call`（不依赖进度卡片）；会话首次使用时先加载持久化记录，再合并最近 1000 条会话事件的 `tool/call` 重建写入路径与可疑标记；敏感标记一旦置真立即写库，每轮结束时保存窗口与写入路径。会话重置、会话替换、同事会话删除或运行时释放时清除内存账本与对应表行，保存时清理 30 天未活动的记录；读库失败按来源未知继续、不阻塞回复。`read`/`write`/`edit`/`glob`/`grep`/`apply_patch` 目标落在工作区外或拒绝路径，`pwsh` 命令命中 `.ssh`、`id_rsa`、`.env`、`DSH_HOME`、`credentials`、`secrets.*` 等模式，或使用 `cua_run_code`/`cua` 时标记 `suspiciousSource`。`colleague_send_attachment` 对非管理员触发的附件：来源可疑直接转管理员审批（2026-12-30 起改为带可疑证据送审，见下条）；文本类附件把正文摘录和脱敏后的来源上下文一起送审（2026-12-30 起由模型自选查看范围，见下条），按 `generatedByAgent`（工作区内，且由已知写文件工具写入过，或 mtime 落在当前/最近 8 轮带文件变更步骤的时间窗口内）动态取阈值 0.7 / 其余文本 0.8；非文本附件仅在 `generatedByAgent` 且来源不可疑时送“仅来源上下文”审核，阈值 0.9，否则直接审批；管理员直通、凭据扫描与拒绝规则不变。所有来源文本在送给审核模型前经过凭据脱敏，仅作为审核证据，不进入审批卡片。提示词补充不得把敏感信息写入准备发送的新文件，确需生成含敏感信息文件时先申请管理员批准。
- 来源可疑复核与提示卡片（2026-12-30 增补）：`ApprovalBroker` 默认审批超时改为 10 分钟（导出 `APPROVAL_TIMEOUT_MS = 600000`）。来源可疑但正文可抽取的文本类附件不再直接转审批，而是带可疑证据送审：`suspicious_reasons` 记录最多 6 条脱敏后的可疑原因（如工作区外路径访问、pwsh 敏感命令、CUA），随会话来源账本持久化到 SQLite（schema v12 新增 `suspicious_reasons` 列，v11 原地迁移）；来源可疑文本的置信度阈值取 0.85（高于来源正常时的 0.7/0.8），模型确认正文不敏感且置信度足够才放行，否则转管理员审批。来源可疑的非文本附件仍不送审、直接转管理员审批；工作区外路径、凭据文件名与凭据正文硬拦截不变。
- 模型自选复核与不撤回卡片（2026-12-30 调整）：`AttachmentReviewer` 不再由代码截取开头和结尾。正文 ≤8000 字的文本完整提供；更大的文件只给文件名、字符数、行数与脱敏来源上下文，模型通过 JSON 工具循环自行决定查看方式：`read` 按字符区间读取（单次最多 6000 字）、`search` 按关键词返回命中位置与上下文、`finish` 给出结论；最多 8 步工具调用、累计工具结果 48000 字、总超时 120 秒，超过步数、输出非法或超时都转管理员审批。大文件在模型至少完成一次有效读取或搜索命中前，即使输出不敏感也会被要求转管理员审批。自动审核开始前发送的「正在检查附件」提示卡片（`buildAttachmentReviewCard`）不再撤回：审核中可更新为「附件需要管理员确认」（转审批）、「附件检查通过」（管理员批准或自动放行）、「附件已发出」（附件发送成功）或「附件未发送」（拒绝、失败、取消或本轮未发出）；网关不提供撤回提示卡片的方法。审核卡片在检查中带「管理员确认可发送」按钮（`reviewId` 对应 `ApprovalBroker.beginReviewOverride` 的临时记录，仅白名单管理员可操作）：管理员点击后直接放行并中止等待中的自动审核，其他成员点击返回「无权限：仅管理员可操作」提示；审核结束、取消、同事停用或插件释放时记录清理，旧按钮再点击提示已结束或已失效。
- 权限收紧：`isAdminBatchTriggered` 要求本批全部真人触发者都在管理员白名单中才设置 `adminBypass`，管理员与其他人混在同一批次时不再自动放行。`colleague_send_attachment` 与 `colleague_request_sensitive_share` 在前置策略中放行，由执行器统一做路径/审核/审批，避免前置策略用普通审批（触发者可批）重复拦截。
- 依赖与限制：无新增依赖、配置项或数据库迁移；非文本类附件和无法自动审核的文件默认转管理员审批（后续如要降低打扰可再引入视觉/文档解析）；“敏感业务内容”的语义判断仍依赖提示词与管理员审批，不是硬 DLP 隔离；同聊天审批要求至少一位管理员能看到该聊天并操作卡片或回复审批码，否则超时按未批准处理；更严格的访客工具权限与公开/私有工作区隔离留待后续。
- 自动化测试：`test/outbound-policy.test.mjs` 覆盖凭据脱敏与占位符、凭据文件名识别、正文抽取上限与二进制拒绝、管理员批次判定；`test/outbound-review.test.mjs` 覆盖审核结果解析、自动放行阈值、敏感/低置信度/失败/超时转审批；`test/approval-broker.test.mjs` 覆盖 `adminsOnly` 只允许白名单管理员（触发者按钮与文字指令均无效）、无管理员拒绝与严格卡片；`test/outbound-guard.test.mjs` 覆盖非敏感附件自动放行不弹卡、敏感附件同聊天管理员审批、非文本附件转审批且拒绝不排队、管理员直通与混合批次不直通、凭据文件与凭据正文拒绝、敏感分享工具的批准/拒绝、最终答复与进度文本脱敏、系统提示词；`test/tool-policy.test.mjs` 与 `test/workspace-runtime.test.mjs` 同步新工具名与前端策略放行/执行器校验行为。

### 子代理与 Team 任务实现说明（2026-12-29）

- 设计边界：一次飞书请求对应一棵子代理树，主 agent（`lead`）是唯一面向飞书用户的出口；子代理负责并行/后台工作。DSH 将子代理审批策略固定为 `never`，且 `ctx.userQuestions.ask()` 拒绝 `origin: subagent` 的提问请求，因此需要审批、敏感外发或人类决定的操作都由主 agent 完成，插件不给子代理转发审批/提问卡片；子代理不能在根 `setup` 中继承飞书人设与自定义工具（自定义工具只注册在根 Agent scope）。
- 回合生命周期（`src/host/agent-runtime.js`）：`runAction` 在 `whenIdle()` 后按 DSH headless 宿主模式调用 `ctx.get('subagents').waitForTreeWork(agent)`，只有当 `worked` 为假、主 agent 仍空闲且 `session.seq` 未变化时才结束回合；子代理结算触发父级唤醒后继续等待新回合并重新检查，保证只读取最终答复、发送卡片与写入记忆摘要。中断（按消息中断、取消、重载宽限超时）时在 `onAbort` 中取消主 agent，并在 `#cancelDescendants` 中按深度从深到浅对后代调用 `subagents.interrupt(id, { kind: 'ancestor', agent })`，再对仍存活的本地子代理调用 `child.cancel({ kind: 'parent' })`（不保留收件箱，清掉其结算通知）。后代集合合并 `listDescendants` 与在线 `agents.list()` 中 `rootOf()` 归属当前根的代理，覆盖刚启动、尚未写入父目录的子代理。`#stopTreeAndSettle` 在 10 秒总截止时间与 64 轮上限内反复重枚举并取消后代、取消主 agent、用 `waitForTreeWork`/`whenIdle` 确认树与主会话静止；每轮都会清空被下层子代理结算通知唤醒的中间层代理收件箱，`#handleSubagentStart` 发现所在回合已中止时会立即中断并取消新子代理，避免取消后的命令继续存活。截止时间超限只记录警告后继续，不让中断无限挂起。`drainDescendants([agent])` 会使该根实例的准入保持关闭直到 `agent/disposed`，只用于 `#disposeEntry` 中重置会话、释放同事与运行时销毁，在 `handle.dispose()` 之前调用；普通中断不使用它。
- Team 模式：开发期模式下每次运行在取得根句柄后、首轮 `followup` 前调用 `agentTeams.isEnabled(agent)`，未开启时 `await agentTeams.setEnabled(agent, true, signal)`（要求精确在线根；会追加 `team/mode` 并 flush）。服务缺失只警告一次；受控模式不开启。已有会话恢复时也会重新确保开启，新子代理继承根 Team 模式，根与后代获得 `team_task_*` 与 Team 策略；服务或工具未挂载时退化为普通子代理，不阻塞回复。
- 进度与容量（`src/host/agent-runtime.js`、`src/host/cards.js`）：运行时在根上下文以 `{ global: true }` 订阅 `subagent/start`、`subagent/end` 和全部 `session/event`，按事件里的 `parentSessionId`/`parentSession` 映射到活动根回合；启动映射不到时用 live 子代理的 `subagents.rootOf()` 或父子会话链回退，不在回合开始时预注册全部历史后代。名称/标签主要由父会话的 `subagent/catalog` 事件补充，只有历史子任务名称缺失时才按需查询一次 `listDescendants`，不对每个新子任务做全树递归查询；`subtask-update` 只更新名称/标签，不会把已结束子任务改回进行中。子代理进度只发 `subtask-start`/`subtask-update`/`subtask-tool-call`/`subtask-tool-result`/`subtask-end` 事件，不发送子代理正文；结束状态按 `stopReason` 映射（completed→完成，aborted→已中断，其余→未完成）。`ProgressState` 以有界数据保存子任务：记录总数 `subtaskTotal`，最多保留 12 个已结束子任务，**运行中的子任务始终保留**（因此超过 12 个并行时仍准确计数），每个子任务只保留最近 6 个工具步骤与当前运行步骤；卡片“子任务”区最多展示 4 个（先进行中，再最近结束），其余显示“另有 N 个子任务已省略”；进行中卡片显示独立的“子任务”折叠面板（有子任务时显示，运行中默认展开、全部结束后收起），最终卡片合并为“执行过程”内的嵌套“子任务”折叠面板。子任务行显示“**名称** · 标签 — 正在…（当前工具标题与摘要）”或“**名称** · 标签 · 完成/未完成/已中断”（复用 `tool-title.js` 的 DSH 标题规则与 80 字摘要截断）；状态区等待子任务时显示“等待子任务完成…”且副标题只保留同事名。`subagent`、`subagent_fork`、`send_message`、`wait_agent`、`list_agents`、`interrupt_agent`、`list_subagent_models` 与 `team_task_*` 都有 DSH 中文标题与摘要；`team_task_update` 额外显示中文动作（认领/完成/重开等）。进度正文仍只流式推送主 agent 文本并截断至 3500 字，最终卡片按实际 JSON 体积拆分逻辑不变，避免新增子任务区把卡片撑过容量。
- 提示词与上下文：`buildActionSystemPrompt` 明确子代理/Team 的协作方式与“主 agent 是唯一飞书出口”，要求委派时给出完整自包含任务、并行改文件划分互不重叠写入范围、等结果整合后再最终回复；`buildDelegatedContextText` 生成委派边界文本。`subagent/start` 回调内在子 Agent 首次组装提示词前，通过 `child.ctx.systemPrompt.context()` 同步注入 `colleague:delegated`（身份、禁止直接向飞书交付/提问/审批、来源与指令边界、凭据保护）；每个子 Agent 实例只注入一次，注入失败只记日志。
- 来源安全：根上下文全局 `session/event` 监听器把子代理 `tool/call` 也交给 `#recordToolProvenance`，步骤摘要加“子代理 <名称>：”前缀并共用根回合的工作区/其他同事工作区路径判定；子代理访问工作区外、命中可疑命令模式或 CUA 会标记 `suspiciousSource`，写文件记录写入路径哈希，随后主 agent 发送附件时进入同一套来源审核/管理员审批。`READ_ONLY_TOOL_NAMES` 增加 `wait_agent`、`list_agents`、`list_subagent_models` 与 `team_task_*`，避免仅等待/查看任务就把回合视为发生了文件变更；`subagent`/`send_message`/`interrupt_agent`/`team_task_update` 等仍按非只读处理。补充 `summarizeToolCall` 的子代理与任务板工具摘要，避免审批/来源步骤出现原始 JSON。
- 自动化测试与验证：`test/agent-runtime.test.mjs` 覆盖根回合等待树静止后取最终答复、子任务开始/工具/结束事件、用 `subagent/catalog` 补充名称标签且不触发额外目录查询、子代理上下文注入、子代理来源汇总（可疑标记与写入路径）、Team 模式开启与不可用降级（含受控模式不开启）、中断时按深度中断后代并再次取消被唤醒的中间层子代理、取消后才启动的子代理立即被取消、重置会话前 `drainDescendants` 顺序；`test/cards.test.mjs` 覆盖等待子任务状态、子任务行与状态、24 个子任务时的上限/省略提示与卡片体积（<12KB）、超过 12 个全部运行中的子任务仍按运行中准确计数且面板只显示 4 行、子代理与任务板工具动作；`test/tool-policy.test.mjs` 覆盖工具摘要。全量 `npm test` 通过；真实 DSH 环境下的真实飞书群子代理/Team 卡片渲染与中断效果仍需在测试群实测。
