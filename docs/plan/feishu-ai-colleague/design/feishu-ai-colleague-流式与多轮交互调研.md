# 飞书流式回复与多轮工具交互调研

状态：阶段 1 与阶段 2 均已实现（2026-12-28/29；无新权限的节流伪流式、卡片头折叠过程区、工具动作摘要、隐藏思考与中间说明、等待审批状态与语义色；2026-12-29 加入 CardKit 流式卡片实体作为主路径，PATCH 卡片保留为回退；状态行动画改为固定三点宽度）
什么时候读我：准备实现流式回复、工具步骤展示或审批卡片交互前读。

## 当前已实现的交互基线

- 群聊通过 Gate 后、私聊通过合并窗口后，先引用触发消息回一张 `schema: "2.0"`、`config.update_multi: true` 的“正在处理…”卡片；Agent 完成后用 `PATCH /open-apis/im/v1/messages/:message_id` 把同一张卡片原位更新为最终回答（Markdown）。
- 生成失败/被暂停取消时把卡片更新为简短说明；卡片发送或更新失败回退为普通文本回复；长回答首段在卡片里、其余分段用文本回复。
- 处理期间对触发消息添加 `OnIt` 表情回应，结束时移除；需要 `im:message.reactions:write_only`。
- 以上只使用现有 `im:message:send_as_bot`（卡片发送、更新）与表情权限，不依赖 CardKit 或卡片回调。

### 阶段 1 补充（2026-12-28 已实现）

- `DshAgentRuntime.runAction` 可传入 `onProgress`：在回合期间通过 `agent.ctx.on` 订阅 `agent/assistant-stream`（`start`/`chunk`/`end`，只转发可见 `text-delta`，`tool-call-delta` 归一化为 `tool-call-streaming`）、`session/event`（`assistant/message`、`tool/call`、`tool/result`、`turn/end`）以及 `agent/paused`/`agent/resumed`，归一化为进度事件；回合结束在 `finally` 中释放监听器。
- `ReplyPipeline` 在已有“正在处理…”卡片上用约 800ms 节流（`PATCH /im/v1/messages/:message_id`）更新正文；工具调用、工具结果、步骤完成、等待/恢复审批等重要事件立即排队更新，更新串行执行并保证最终卡片在最后。
- `ProgressState`（`src/host/cards.js`）维护进度状态（正在处理/正在读取、修改、运行命令等当前动作/等待你的审批/正在整理回答）、工具步骤（动作 + 短目标摘要，最多展示最近 20 步）、系统注记（切换工作区）与当前可见回答文本；模型思考正文不转发、不展示；调用工具前的中间步骤说明在 `tool-call-streaming` 或 `tool-call` 到达时立即清空，且本步骤后续 `text-delta` 不再追加，不作为过程记录保留。工具步骤与系统注记放在紧贴标题栏下方、默认收起的 `collapsible_panel` 中：进行中显示步数摘要，最终卡片在面板之后直接展示答案并显示步数、未成功步数与用时（≥1 秒时）；无工具调用时不显示过程面板。完成蓝、等待审批橙、失败红、取消灰，失败/取消保留折叠过程。主标题用会话标题（无标题回退同事名），副标题保留同事名与进行中状态。
- 流式中间更新失败只记一次日志并跳过后续中间更新，最终更新仍会重试；最终更新失败按既有逻辑回退文本回复。超长流式文本在卡片内截断并提示“完成后继续发送”，最终回答仍按 3800 字分段。
- 限制：工具权限与白名单审批第一阶段（2026-12-28）已把 Action Agent 的工具集从空放开为受控的 9 个预设工具（挂载 `standard` 预设后裁剪）；2026-12-29 又加入了 Agent 作用域的 CUA 工具（`cua_run_code` / `cua`，逐次审批），因此工具步骤与等待审批状态可以由真实工具调用触发；真实审批卡片按钮、白名单校验后的继续执行、CUA 真实桌面操作与授权交互、CardKit 真流式与折叠面板在整卡 PATCH 更新后的展开状态仍待联调/验证。

## 飞书侧能力

### 1. 消息卡片 PATCH（当前方案）

- 接口：`PATCH /open-apis/im/v1/messages/:message_id`，只更新 `interactive` 卡片；要求更新前后卡片都声明 `config.update_multi: true`。
- 权限：`im:message:send_as_bot`、`im:message` 或 `im:message:update` 任一即可，当前已具备。
- 限制：单条消息更新频控 5 QPS、14 天内可更新、卡片 JSON ≤30KB。
- 结论：**无需新权限即可实现“节流伪流式”**（每约 0.8–1 秒 PATCH 一次累积文本），但不是飞书原生打字机效果。

### 2. CardKit 流式更新（真流式）

- 流程（2026-12-29 已实现）：`POST /open-apis/cardkit/v1/cards` 创建开启 `streaming_mode` 的卡片实体 → 通过消息回复引用 `{"type":"card","data":{"card_id":"..."}}` 发送卡片 → 正文用 `PUT /open-apis/cardkit/v1/cards/:card_id/elements/answer/content` 传**全量文本**并带严格递增 `sequence`（约 150ms 合并，飞书客户端按 `print_frequency_ms=70`、`print_step=1`、`print_strategy=fast` 做原生打字机效果）；状态行/过程面板/标题用卡片实体全量更新（约 250ms 合并），全部操作共用同一递增 `sequence` → 结束后更新最终卡片并调用 `PATCH /open-apis/cardkit/v1/cards/:card_id/settings` 将 `streaming_mode` 置为 `false`。
- 权限：`cardkit:card:write`（创建与更新卡片），已加入 `REGISTRATION_SCOPES`；已有应用需通过“补齐权限”扫码并完成发布/审批后生效。
- 特点：飞书原生打字机效果、增量渲染更平滑；`sequence` 必须严格递增（同一张卡片的所有 OpenAPI 操作共用）；卡片实体 14 天有效且只能发送一次；流式模式下卡片不能转发，结束必须关闭流式模式；卡片客户端需 7.20 及以上。
- 回退：创建卡片实体失败时回退 PATCH 卡片并暂停尝试 CardKit 5 分钟；CardKit 发送被明确拒绝时回退 PATCH 卡片；发送结果未知时不重发，最终答案以文本兜底；CardKit 进度更新失败后由最终更新重试，最终更新失败仍回退文本。
- 结论：实现“CardKit 优先、PATCH 回退、文本兜底”的三层方案；没有 CardKit 权限不会阻塞回复。

### 3. 卡片按钮回调（审批卡片前置）

- `card.action.trigger` 回调可在**长连接**上接收（开发者后台“回调配置 → 使用长连接接收回调”并订阅该回调；需发布生效）。
- 回调必须在 3 秒内响应（toast / 更新卡片）；操作者身份取 `event.operator.open_id`，按钮值取 `event.action.value`，会话取 `event.context.open_chat_id`。
- 可用于后续工具审批卡片与群启用卡片；本批群内启用先用群消息完成，不依赖回调配置。

## DSH 侧多轮与流式信号

### 1. 实时流式文本

- 事件：`agent/assistant-stream`（`@deepseek-ai/dsh-agent`），按 `agent` 作用域分发，payload 为 `{ agent, frame }`。
- `frame.type`：`start`（`attemptId`、`turn`、`step`）、`chunk`（`chunk: StreamChunk`，含 `text-delta` / `reasoning-delta` / `tool-call-delta` 等）、`end`（`outcome: committed | abandoned`）。
- 注意：`text-delta` 与 `reasoning-delta` 分开；只把可见 `text` 送入正文，思考过程与调用工具前的中间步骤文本均不展示；工具调用参数只提取脱敏短目标摘要。

### 2. 多轮工具与审批信号

- 实时/生命周期事件：`agent/status`、`agent/paused`、`agent/resumed`、`agent/error`；其中 `agent/paused`/`agent/resumed` 标记一次阻塞等待（如等待工具审批或用户回答）的开始与结束。
- 持久化会话事件：`step/start`、`step/end`、`tool/call`（`name`、`arguments` 原始 JSON）、`tool/result`（`isError`、`error`）、`assistant/message`（含 `tool-call` 内容块）、`turn/end`。
- 一次用户消息可能经历多个步骤：模型先输出文本/工具调用 → 工具执行（可能等待审批）→ 下一模型步骤 → 最终回答。**最终回复应取最后一个不包含工具调用的 assistant 文本；中间步骤文本不能混进最终答案。**

## 多轮交互设计（2026-12-28 已确认并实现）

### 1. 一条批次 = 一张“工作卡片”

卡片分为三块区域，按“答案优先、过程降噪、思考隐身”排列：

1. **状态行**（仅进行中）：`正在处理…` → `正在读取/修改/运行命令…` → `等待你的审批…` → `正在整理回答…`；等待审批时标题变橙。完成/失败/取消不再显示状态行，改用标题色与简短说明。
2. **过程区**（仅在有工具调用或系统注记时出现）：紧贴标题栏下方、默认收起的折叠面板，标题摘要显示已完成/进行中/未成功步数（最终态另显示用时）；展开后按步骤列出“动作 + 短目标摘要 + 状态”。文件只显示文件名，命令与搜索词截断到 28 字并遮蔽 Bearer/token/密码样式内容；最多展示最近 20 步，其余提示省略；失败步骤红字。
3. **回答区**：流式显示最终可见文本；模型思考正文与调用工具前的中间步骤说明不展示，也不进入最终答案；最终答案在折叠过程面板之后。

审批仍使用**独立卡片**（按钮“批准/拒绝”），工作卡片等待审批时标题变橙、状态行显示“等待你的审批…”，审批结束后继续。审批卡片绑定真实工具参数与白名单 `open_id`，工作卡片只展示摘要，不能代替审批。

### 2. 事件到卡片状态的映射

| DSH 信号 | 卡片表现 |
| --- | --- |
| 开始处理 | 创建“正在处理…”浅蓝卡片，副标题“正在处理”，加 `OnIt` 表情 |
| `agent/assistant-stream` `text-delta` | 追加到当前步骤可见文本；节流更新回答区；状态“正在整理回答…” |
| `agent/assistant-stream` `reasoning-delta` | 不转发、不展示 |
| `agent/assistant-stream` `tool-call-delta` | 清空当前暂存文本并抑制本步骤后续 `text-delta`，避免中间说明留在卡片 |
| `step/start` | 状态回到“正在处理…”，开启新步骤文本 |
| `assistant/message` 含 `tool-call` | 清空当前回答文本；丢弃中间步骤说明，等待下一模型步骤 |
| `tool/call` | 折叠面板新增一行“动作 + 短目标摘要 · 进行中”；状态行显示当前动作；面板保持默认收起 |
| `tool/result` | 对应行标记完成（灰）/失败（红）；失败步数计入面板摘要 |
| `agent/paused` | 标题变橙，状态行“等待你的审批…”；审批卡片独立发送 |
| `agent/resumed` | 恢复进行中状态 |
| `turn/end` `completed` | 最终卡片：折叠过程面板置顶（默认收起，摘要显示步数/未成功数/用时）→ 最终回答；移除状态行 |
| `turn/end` `error`/`max-tokens`/`aborted` | 失败（红）或取消（灰）卡片，简短说明 + 可展开过程明细 |
| `agent/error` | 记录脱敏错误日志；卡片最终显示简短失败说明 |
| `session/title` | 更新卡片主标题；副标题保留同事名 |

### 3. 节流、顺序与落库

- 流式更新节流约 800ms（或遇到换行/句末提前刷新），最终必定刷新一次；CardKit 的 `sequence` 严格递增，PATCH 方案受 5 QPS 限制。
- 一张批次只有一条出站消息：`outbox` 记录 `provider_message_id`、最终文本与状态；流式中间态不落库、不重复计数。长回答超出卡片预算时，首段卡片、其余分段文本回复。
- 崩溃/重启时卡片可能停在中间态：可在启动时按 outbox 中“处理中”记录补一条“已中断”更新（后续实现）。
- 流式失败降级顺序：CardKit 流式失败 → 退化为 PATCH 更新 → 再失败 → 最终文本回复；任何一层失败都不丢最终答案。

### 4. 分阶段实施建议

- **阶段 1（已实现，无新权限）**：用现有 `im:message:patch` 做节流“伪流式”+ 卡片头折叠过程区 + 等待审批状态；`onProgress` 回调由 `DshAgentRuntime` 订阅 `agent/assistant-stream` 与 `agent/paused`/`resumed`，把归一化事件交给 `ReplyPipeline` 的卡片展示器。审批卡片与白名单已另行实现。PATCH 路径在 2026-12-29 改为单飞行合并 + 1 秒心跳刷新 + 收尾只等待当前在途请求，避免更新队列积压。
- **阶段 2（已实现，2026-12-29）**：申请并加入 `cardkit:card:write`，默认使用 CardKit 流式卡片实体（`answer` 元素流式文本 + 卡片实体全量更新的状态/过程/标题 + 结束时关闭 `streaming_mode`），CardKit 不可用或创建/发送失败时自动回退到 PATCH 卡片，最终失败回退文本。
- **状态区布局（2026-12-29）**：状态区拆成两行——第一行当前动作 + 固定三个点且只移动加粗位置 + 目标细节（仅在工具执行且有目标时显示命令/搜索词/文件名等细节）；第二行显示已完成步数与已用时（如“已完成 3 步 · 已用时 12 秒”）。动画不改变行宽，命令目标位置稳定。CardKit 卡片只在存在可见回答文本时才包含 `answer` 元素，避免空白正文占位造成大片空白。

## 待确认

- 真机验证：CardKit 打字机效果、折叠面板在整卡/元素更新后的展开状态、回复消息引用卡片实体在话题中的表现、转发限制与流式关闭、旧客户端（<7.20）降级表现，仍需在真实测试群确认。
- 流式更新总览一处写“流式模式下不触发接口 QPS 限制”，注意事项又写单卡片实体操作上限 10 次/秒；当前实现按保守值 10 次/秒以下合并更新（正文约 150ms、全量约 250ms）。
