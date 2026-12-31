# 任务中断与网络故障下的恢复设计

- 状态：v27（2026-12-31；按方案分批实现并落地，各批实现范围与残余边界见 v27 节开头实现说明）
- 决定人：用户（已确认按本方案连续实现并分批交付）
- 关联文档：[技术方案](feishu-ai-colleague-技术方案.md)、[决策](feishu-ai-colleague-决策.md)、[验收清单](feishu-ai-colleague-验收清单.md)、[重载安全规则](../../../agent/reload-safety.md)
- 什么时候读我：实现或评审异常退出、重载、断网恢复，修改任务状态、出站投递、卡片或表情清理前读。

## 结论

DSH 异常退出、插件重载、飞书长连接或模型调用断网时，未完成的对话、未分析完的消息、未更新完的卡片、未清理的表情、排队中的任务，以及断线期间漏掉或平台补发的推送都不能丢、不能永久卡在中间态、也不能重复回复。做法是把当前只在内存里的任务状态、出站投递、卡片句柄和表情记录落到每位同事自己的 SQLite，启动和重连时按固定规则恢复或收尾；恢复只自动做幂等或确定未执行的动作，已开始执行的 Agent 任务不自动重跑，发送结果未知的消息不自动重发。所有自动恢复与重试都有时间上限；能定位卡片的给出可见终态，取不到卡片句柄的残余窗口只记日志并列明。

## 核心不变量与统一入口

1. **续扫必前进**：每页推进游标/扫描版本；只有平台明确返回 `has_more === false` 且无后续 token 才完成冻结区间扫描并推进 `covered_until`，其他响应结构进入可持久化的暂停/锁定状态；token 失效、循环、非法结构、已见 token 容量耗尽统一计入重启次数上限。
2. **最终内容不可覆盖**：物理卡 `final_write_state` 为 `none`/`inflight`/`uncertain`/`confirmed`，其转移由结算结果唯一决定：**`inflight` 必须始终对应一个 `final_card update sending` 单元，结算离开 `sending` 时同事务按转移表落定，绝不留下无在途单元的 `inflight`**。成功 → `confirmed`；明确失败（可重试或不可重试）且此前无 `unknown` → `none`（可再次尝试或按规则回退/选路）；出现 `unknown`/崩溃遗留 `sending` → `uncertain`；此前已 `uncertain` 的后续明确失败仍保持 `uncertain`。`uncertain` 即使任务终态也**永久**保留在卡上，禁止任何覆盖式写卡（终态提示、标题刷新、换代收尾、不同内容）。普通 PATCH 出现过 `unknown` 的卡，即使同内容重试成功，也永久不再写不同内容。
3. **同一物理卡只有一个内容版本可写**：旧内容版本未确定（`sending`/`write_uncertain`）时，新内容版本不得写同一张卡；回复最终答案改发新消息，交互卡更新降级为新消息或 `lost`。只有经核实的 CardKit 更高 `sequence` 能保证晚到旧写不会覆盖新写时，才允许在旧写结果未知后用新序号写新内容。**最终内容单元尚未首次 claim 时，若目标进度卡因旧进度 PATCH `write_uncertain` 而不可写，允许在首次 claim 前做“选路替换”：递增计划版本、把未尝试的 `final_card update` 标 `superseded`，改生成新消息最终单元；这不是失败回退，不受 `final_unknown_seen` 回退限制。** 一旦最终内容单元已 claim/尝试过，只按最终内容保护规则处理。
4. **统一事务入口**：`requestStop`、`settleAttempt`、`releaseAgent`、`tryFinalize`。在线与启动恢复使用同一结算矩阵；所有终态由 `tryFinalize` 有序判定表产生；`replied` 要求 `all_delivered_at` 已写（所有非 `superseded` 的原始交付义务真实送达），被停止取消的 delivery 仍算未完成义务。
5. **授权分版本与时间边界**：全局身份/启用变化用 `identity_epoch` 与 `identity_eligible_from`；聊天用 `chat_auth`（`auth_epoch`、`authorized`、`in_group`、`eligible_from`）。局部变更不误伤其他聊天；停用/移群/机器人被移出后重新生效只处理生效时间之后创建的**新消息**，唯一例外是经过校验的自助启用首条消息。
6. **收尾独立于业务投递**：`stream_close`、终态提示、交互提示不参与完成判定，不随 `replied` 取消；关闭义务绑定物理卡与流式代次。
7. **事务化命令、撤回与中断**：命令语法分类时持久化；重启按持久化记录执行或发失效提示，不交 AI；撤回事件为未知消息留墓碑；用户中断候选（`checking`）、确认目标、最终发送截止点全部持久化。
8. **执行权与释放**：claim 早于第一次 `await`；旧 owner 迟到回调不能复活；`running` 失主只中断不重跑；Agent 真正停止由运行时显式确认（整体取消流程外层统一截止时间，失败/超时返回 `{released:false, timedOut:true}`），超时会话写入按 `session_id` 可查的隔离表，永不复用、不因到期删除。插件重载换 `boot_id` 不等于宿主进程退出：同一宿主进程实例内的旧 `running`/`settling` 一律隔离旧会话，只有宿主进程实例已更换才视为旧 Agent 随进程消失。

## 边界与已知限制

- **做**：单机单 DSH 进程内的任务持久化、启动恢复、出站补发、卡片与表情收尾、连接监督重连、平台补发与断线增量补拉。
- **不做**：跨机器或多实例共享同一数据目录；自动重跑已经进入 Agent 执行的回合；恢复审批/提问背后的 DSH 工具调用；新增常驻服务与依赖；为首次私聊断线补拉新增会话枚举权限。
- **不保证恰好一次**：当前插件未使用飞书消息发送/回复接口的 `uuid` 去重参数（SDK 类型中有），也不依赖平台无限期恰好一次保证；`uuid` 支持范围/有效期/重复返回需实现前核实，核实前保持保守 `unknown`。
- **会话级内存状态**：`#botClosed`、`#deliveryStates`、`#humanEpoch` 本次不持久化；重启后机器人话题由 Gate 重新判断、已注入上下文可能重复注入一次（现有行为）。“SQLite 是事实源”指任务、消息处理、出站、卡片、表情这些恢复相关状态。
- **已知残余窗口**：PATCH 进度卡、提问/审批/审核卡发送成功但写回 `message_id` 前崩溃时可能无法定位卡片；无句柄时只记录日志，卡片可能停在中间态（且因 `write_uncertain` 不再写不同内容）。
- **已知限制：成员查询的观察窗口**：`chatMembers.isInChat` 只返回查询时刻是否在群，没有服务端快照时刻/成员周期。即使回源完成后把 `member_order_boundary_at` 推进到查询完成时刻、并让每次成员事件触发的回源都建立新成员周期，查询读取时刻到查询返回之间若恰好发生退群且事件晚到，仍存在无法单靠该接口完全消除的观察窗口；平台若无快照/排序保证，只能通过更保守的冷却后再核验/缩短放行窗口降低，属已知限制，不假定已验证的强一致成员语义。
- **首次私聊**：断线或停机期间第一次发来的私聊，本地没有 `chat_id`，消息列表接口必须指定会话且当前无会话枚举权限，无法自动补拉，需用户重发。
- **与现有行为的变化**：优雅重载时尚未开始 Agent 执行的待合并/排队/准备中批次从“直接丢弃并显示中断”改为“重启后按 TTL 自动恢复”；`dispose()` 不再对排队项调用 `#abandonQueuedItem(..., 'interrupted')` 或把排队卡改为中断卡，只停计时器并保留待恢复状态；只有 `stopColleague` 走 `requestStop` 并写 `cancelled`。**自助启用/待启用群流程按新意图与资格周期实现，需明确更新并保留验收 A7 的既有行为**（已有待启用群在 `requireAddedByToEnable=false` 时自动启用、首条带实际内容的 @ 消息进入正常回复、崩溃重放不丢首条、退群后旧待启用记录不复活）。需同步更新验收清单 A7、B11、B13、B15、B18、B19、B21、B22、B23 与 README、决策记录。

## 现状缺口

1. **任务状态只在内存**：`#pending`、`#queues`、`#runs`、`#activeReplies` 都是内存结构，`dispose()` 清空队列；重启无扫描与收尾；入站消息虽写 `messages` 但没有处理状态。
2. **事件处理失败被吞与处理中空窗**：`FeishuGateway.dispatch` 捕获异常只记日志，SDK 仍回成功码；`entry.stopping`/generation 不匹配直接 return 也被当成功；`#tryStore()` 失败直接 return。`recordInboundMessage` 先看 `seen_events.event_id`、再看 `message_id`，命中即返回重复：入库后处理前崩溃，平台补发会被忽略；历史回填先插入的消息后来真实事件到达也被忽略。`dispose()` 置 `disposed=true` 后到长连接停止前约 10 秒消息直接返回，被确认后丢弃。
3. **出站只审计不重放，结果未知会再发一遍**：`outbox` 没补发循环，`listOutbox()` 只有定义没使用；进度卡发送成功记 `sent`，与最终回复混在一起，`QUEUED_TEXT` 还会被上下文合并当同事发言；`finalizing` 与拆卡结果不落库。`#finishProgressCard()` 失败后会把整段答案再文本发一遍；`#sendFollowupCard()` 对 `failed` 和 `unknown` 都返回失败，随后同样回退文本。
4. **卡片句柄只在内存，交互卡一次更新后即丢**：进度/排队卡 `message_id`、CardKit `card_id`/`sequence`、附件审核卡 `noticeMessageId` 都不落库；`QuestionBroker` 只有内存待处理表；审批 `pending_approvals` 发卡成功后才写入，结束时先删记录再尝试改卡，改卡失败永久丢失；审批/提问卡片回调直接返回原始卡片，绕开统一写卡串行化。
5. **表情记录只在内存**：`ReactionTracker` 的 `reaction_id` 不落库；删除失败仍置 `done` 并删除内存记录，`reaction_id` 丢失后不再重试；添加失败未与“是否应该显示该表情”分开；`gate_decisions` 无 phase/批次 ID/版本/回复目标/有效性。
6. **断线处理不完整**：SDK 对可重试错误自动重连，但初始连接失败或终态错误把状态置 `failed` 后插件层无退避重试；断线期间丢失事件无增量补拉，现有历史回填每群只做一次且只作上下文。历史归一化把 `chatType` 固定 `group`，读 `mention.id.open_id`（列表是字符串 ID），缺创建时间时用 `Date.now()` 兜底，会绕过时间边界。
7. **失败与超时**：群聊非直接 @ 批次依赖 Gate，模型失败时按沉默处理；多段文本中途失败中断循环，重试遇到已存在出站记录直接跳过；附件在回合 `finally` 删除临时目录；回合无总超时；`activity.json` 无心跳/进程标识且只统计部分内存集合。
8. **出站分类不统一**：多数发送/更新/表情接口把 SDK 异常归 `unknown`，上传接口包装成 `failed`；`#requireEntry()` 只判断 client 存在，不等于长连接正常。
9. **部分缺失**：撤回事件早于消息到达无墓碑；用户中断判定 `#interruptRequests` 只在内存；提前/正式 Gate 无持久批次 ID；`bot_removed` 事件不撤销已允许群的运行授权；`agent_sessions` 映射会被替换，不能按 `session_id` 保留隔离事实；配置写入可并发覆盖。

## 设计原则

1. **先落库，再产生副作用**：发送、改卡、加删表情前先写意图；调用前分配并持久化 CardKit 新序号、卡保护/写入状态，成功后立即写回结果。
2. **只有幂等动作才自动重试**；非幂等动作只在“确定没发生”时重试；结果未知绝不自动重发，也不回退成另一种形式再发一遍；PATCH 的未知旧写可能迟到，不能用同内容重试成功来证明旧写结束。
3. **执行权与“Agent 是否可能已执行”分开**：`running` 只在调用 `runAction()` 前的最后一次持久化写入；之前是可恢复准备阶段；Agent 释放以运行时显式确认为准。
4. **所有持久化状态能回答**：现在谁拥有它、下一步允许做什么、此刻再次崩溃由谁接管。
5. **未开始执行的任务在时间窗口内恢复**；超过窗口转为过期终态。`activity.json` 只是当前进程的观测快照。

## 总体模型

最终目标（v17+）在 v16 的 `reply_runs`/`reply_cards` 基础上继续落齐最终 schema（其余新表、`message_cards` 语义与扩展列），扩展 5 张表（`messages`、`outbox`、`pending_approvals`、`gate_decisions`、`pending_groups`）；自助启用意图与资格证据独立存 `enable_intents`：

| 记录 | 位置 | 回答什么问题 |
| --- | --- | --- |
| 元数据 | `meta`（新表，键值） | `recovery_epoch_at`、`identity_epoch`、`identity_eligible_from`、`pending_config_change`、`queue_seq`、`session_version:<key>` 计数 |
| 聊天运行授权 | `chat_auth`（新表） | 每个群/私聊的 `auth_epoch`、配置允许与 `in_group`（机器人是否在群）、`eligible_from` |
| 撤回墓碑 | `recalled_messages`（新表） | 撤回先于消息到达时按 `message_id` 留记录 |
| 会话隔离 | `quarantined_sessions`（新表） | 按不可变 `session_id` 永久记录隔离（原因、run、创建时间），不随会话映射替换或保留期清理丢失 |
| 自助启用意图 | `enable_intents`（新表） | 按 `intent_id` 保存资格快照（addedBy/策略/app/member_version/enable_eligible_from/触发消息）、状态与 `bound_auth_epoch`；同一群可保留历史意图，当前有效意图另有唯一约束 |
| 消息处理状态 | `messages` 扩展 | 上下文/分类/命令/待合批/回复等状态；授权版本、资格时间、可信创建时间、批次 ID/版本、命令语法、用户中断关系、自助启用意图 |
| 任务 | `reply_runs`（新表） | 状态、拥有者、进度卡、计划物化、`all_delivered_at`、原会话/版本、授权快照、停止/失败原因、Agent 生命周期、留存 |
| 回复卡片状态 | `message_cards`（新表） | 归属/代次、角色、最终内容保护、写入不确定/最近内容哈希、流式代次/关闭义务、CardKit 序号、回查/收尾 |
| 投递单元 | `outbox` 扩展 | 哪段/卡/附件未送达；阶段；未知结果；是否替换；内容哈希；留存 |
| 表情副作用 | `message_reactions`（新表） | 期望、实际、ID、状态（含 `blocked`）、过期 |
| 提问卡 | `question_requests`（新表） | 提问/回答、业务状态、首发/展示状态、版本、期限 |
| 附件审核记录 | `attachment_reviews`（新表） | 每张审核卡的检查/审批/投递状态、首发/展示状态、版本、期限 |
| 补拉水位与扫描 | `chat_watermarks`（新表） | 连续覆盖、扫描区间/游标/版本/已见 token/暂停状态、下次时间 |
| 审批 | `pending_approvals` 扩展 | 业务决议、首发/展示状态、版本、两类载荷、期限、`run_id` |
| Gate 判定 | `gate_decisions` 扩展 | `batch_id`/`batch_version`/`phase`/回复目标/有效性 |
| 待启用群 | `pending_groups` 扩展 | 保存当前待启用群、添加人与**成员周期证据**（`member_version`、`added_by_event_id`、`recorded_at`）；启用成功后删除当前记录，不影响 `enable_intents` 历史 |

`activity.json` 增加 `pid`、`startedAt`、`heartbeatAt`、`instanceId`，运行中每 10 秒刷新；`getActivity()` 合并内存活跃集合与数据库非终态任务、消息、卡片更新与待补发单元。

## 详细设计

- [数据模型](feishu-ai-colleague-异常恢复设计-数据模型.md)：最终目标 schema v17+ 的表结构、字段与第 0 批 v16 增量。
- [恢复规则](feishu-ai-colleague-异常恢复设计-恢复规则.md)：入站、合并与排队、执行与投递、重连补拉、出站重试、场景对照、测试策略与迁移回退。

## 实施计划

三批按竖切，**有依赖**；每批全量 `npm test` 并单独提交；涉及 schema 迁移的批次（含第 0 批）回退均需同时恢复迁移前数据库备份。**v27 第 0 批先落地**：`reply_runs`/`reply_cards` 两张表（schema v15→v16，仅新增这两张表）、固定规则与模型接续判定、**非破坏式新建接续卡**与防重复协议、启动状态收敛（不写旧卡）；原第 1–3 批的其余表与扩展列在其后按迁移版本分批落齐，不改变最终目标与已确认的语义。

1. **持久化基础、执行权、入站与恢复框架**：在后续 v17+ 迁移中分批落齐（v16 已落 `reply_runs`/`reply_cards`，后续在其上扩展；其余表与扩展列、旧数据迁移、备份校验、identity/chat 授权/in_group、enable_intents、pending_config_change 串行、资格时间、gate_decisions 扩展、隔离表、撤回墓碑）、`messages` 阶段/授权/时间可信/命令/批次/中断字段、`reply_runs`（状态/claim/`preparing` 边界/FIFO/重试/会话版本/授权/计划输入/`all_delivered_at`/停止与 agent 生命周期/留存）、`message_cards`（最终内容保护/写入不确定/流式代次）、入站分类优先级与命令语法持久化、提交即确认、`#inboundProcessing`/`#commandProcessing`、命令事务与交互表、配置变更串行/冻结/解析/成员事件、统一 `requestStop`/`settleAttempt`/`releaseAgent`/`tryFinalize`、合并/尾部合并（统一目标批 ID/排除重试与中断）/聊天 FIFO/Gate 批次条件写、`finalizing` 两阶段与计划版本、启动恢复与连接前重建、最小连接状态回调/代次/初始连接退避、`activity.json` 心跳与 DB 积压、文档同步（B11/B13/B15/B18/B19/B21/B22/B23、README、决策、reload 规则、AGENTS.md 待确认项）。
2. **出站可靠投递与卡片生命周期**：`outbox` 阶段/状态/用途/顺序/计划替换/结算矩阵、错误形态统一、附件两阶段、`unknown` 不回退与 `final_unknown_seen`、`message_cards` 所有权/`sequence`/回查/最终内容保护/`write_uncertain` 内容版本永久封锁/`stream_close` 义务与代次、最终卡/续卡/终态提示/收尾、授权与撤回复核、在途结算与重试按钮、严格会话执行、reconciler 出站抢占与到期收敛（最终卡不确定到期落终态）、快照目录与清理、移除旧文本回退路径。
3. **交互卡展示、表情对账、补拉与平台补发**：审批/提问/审核首发与展示 revision/回调只 toast、可重复 `recoverStale`、`message_reactions` 期望/墓碑/无 ID 核对/过期、`chat_watermarks` 扫描状态机（paused_retry/locked、严格响应表、token 循环/版本 CAS/重启计数）/周期补拉/`mentions` 与 `time_trusted` 归一化/撤回复核、平台补发完整处理、可选 `unknown` 消息回查与回合总超时。

真实飞书人工验收：第 1 批杀进程看排队/准备恢复、执行中中断、命令失效提示、配置并发/退群/时间边界、Agent 释放与隔离；第 2 批断网看终态卡补发、`unknown` 不重发不覆盖、附件续发、停止在途结算与重试、卡片换代与同卡 PATCH 内容乱序、最终卡到期收敛；第 3 批看表情收敛、交互卡补更新、平台补发与补拉（同秒/超 200 条/重启续扫/异常 token）。

## 待确认决策

| 问题 | 推荐方案 | 备选 |
| --- | --- | --- |
| 已开始的回合被异常中断后怎么办 | 不自动重跑，只显示中断卡与“重试”按钮（用户点击才沿用最后绑定的原会话继续；会话已变化/用户明确中断不重试） | 自动从 DSH 会话续跑（有重复副作用风险） |
| 未开始执行的恢复窗口 | 10 分钟，从触发消息时间算；超时过期提示 | 更长或可配置 |
| 出站补发过期时间 | 最终答案与卡片更新 1 小时；终态/交互/清理 24 小时 | 统一 24 小时或可配置 |
| 发送结果 `unknown` | 不自动重发、不回退文本、不提供普通重试；卡片句柄恢复可用消息列表回查定位卡片，但不据此补发文本消息 | 用消息列表核对发送结果后再决定补发 |
| 过期/中断卡重试按钮 | 显示；仅原触发人或审批白名单可点；已部分送达/结果未确认/会话变化/用户中断不显示 | 只提示重新发送 |
| 是否为表情核对新增飞书只读权限 | 实现前核对 `messageReaction.list` 权限；需要则接受小概率残留/墓碑或补权限 | 新增只读权限彻底清理 |
| 是否现在做回合总超时 | 暂不做自动超时，先心跳与告警、保留中断/重试入口；Agent 取消等待沿用 10 秒截止并隔离超时会话 | 可配置默认 30 分钟，超时自动中断 |
| 重连补拉范围与频率 | 私聊+明确 @ 本机器人，10 分钟内入队；启动/重连立即，在线每 5 分钟推进覆盖水位，单 tick 200 条/20 秒续扫 | 只在重连补拉或群内所有消息重新判断 |
| 重载后恢复未开始执行的排队/待合并 | 是，TTL 内恢复（改变 B19/B11/B13/B23 行为） | 维持重载后丢弃，仅崩溃恢复 |
| 重载安全三态（pid 不存在视为已退出可直接重载） | 建议改，但需同步 `AGENTS.md` 与 `reload-safety.md` 后生效 | 维持现行规则：不能确认空闲先请用户选择 |
| 恢复投递时无法回源复核撤回 | 暂缓重试直到复核成功或 TTL 到期，不按未撤回继续 | 按本地状态继续发送 |
| 发送结果一旦出现 `unknown` 后是否允许自动改用文本/新卡送达 | 不允许，只重试原卡直至确认或过期标不确定 | 回查确认未送达后可改用新形式 |
| 迁移前创建、从未入库的旧消息是否允许补拉后自动回复 | 不允许：迁移时两个 `eligible_from` 设为迁移时刻，只处理之后创建的新消息 | 允许回补迁移前限定窗口 |
| 迁移备份是否允许有限地在原文留存期之外额外保留（整库快照无法逐条满足原文期限） | 允许有限例外：备份保存 `min(7 天, 当时原文保留期)` 后自动销毁，期间旧原文在备份中最多额外保留该窗口 | 不接受例外：缩短备份保留期或不做迁移前备份（需接受回退风险） |
| 用户中断是否在最终发送开始后仍生效 | 沿用 B21：第一个最终业务 delivery 被 claim 或送达后不再中断，记录 ignored | 改为即使已发首段也取消后续 |
| 同事停用/撤权后是否允许用原身份做有限收尾 | 允许（仅原 appId/凭据可确认时创建限时 cleanup HTTP client：原卡终态/失效提示、关闭流式、删/核对表情与回查；不发新消息、不跑 Agent、不连业务长连接）；凭据不可确认则标 `lost` | 停用后完全停止访问飞书，未完成收尾只标 `lost` |

## 最终 schema 字典要点（最终目标 schema v17+；v16 第 0 批增量见 v27 节）

- v27 增量（第 0 批 v16）：`reply_runs`（持久任务状态、接续来源 `continued_from_run_id`、旧 run 占用 `continuation_claimed_by/at/kind`、`delivery_unknown`、`planned_parts`、会话/摘要）与 `reply_cards`（每张物理卡或文本回复的 `run_id`、会话/触发消息/`message_state`/句柄/`state`/`final_write_state`/`final_unknown_seen`/`progress_sealed`/`answer_exposure`/`write_state`/`write_uncertain`/内容写入屏障 `write_token`/`write_kind`/`continued_from_card_id`/`continued_from_run_id`/`part_index`/`sub_index`）；`reply_cards.card_message_id` 非空唯一、`dedupe_key` 唯一；第 0 批**不复用、不覆盖旧卡**（无 owner/generation/lease 复用字段）；时间字段为 `interrupted_at`/`continuation_until`/`retention_until`；后续 v16+ 字段映射见 v26 节。
- 枚举：`outbox.status` = `pending`/`retry_wait`/`sending`/`sent`/`failed`/`unknown`/`cancelled`/`superseded`/`expired`；`outbox.purpose`/`kind` 见 outbox；`message_cards.handle_state` = `known`/`unresolved`/`lost`，`cleanup_state` 含 `lost`，`final_write_state` = `none`/`inflight`/`uncertain`/`confirmed`；`message_reactions.state` 含 `blocked`；`messages.command_json` 存 `{kind, code, text}`，`interrupt_status` 含 `checking`，`time_trusted` 整数；`question_requests`/`attachment_reviews`/`pending_approvals` 均有 `send_status`、`business_state`、`card_state`、`revision`、`payload_expires_at`，审批增加 `run_id`；`attachment_reviews` 有 `reply_to_message_id`，其 `business_state` 含终态 `delivery_unknown`（`media_send` 结果未确认，不自动重发、不显示普通失败重试）；审批首发 kind `approval_card`；`purpose='system'` 的 `run_id IS NULL`。
- 唯一键与关联：`outbox.dedupe_key`；`message_cards.message_id`/`cardkit_card_id` 唯一可空，`message_cards` 以 `owner_type`/`owner_id`/`generation`/`revision` 统一承载 run 与三类交互卡，交互表以 `card_row_id` 外键关联；`message_reactions(message_id, emoji_type)`；`recalled_messages.message_id`；`quarantined_sessions.session_id`（永久保留）；`chat_auth.chat_id`（含 `allowed_config`/`in_group`/`authorized`/`eligible_from`/`enable_eligible_from`/`chat_type`/`chat_type_source`/`membership_evidence`/`membership_evidence_event_id`/`membership_evidence_connection_gen`/`member_version`/`last_member_event_at/id/kind`/`membership_verification_pending`/`membership_verify_generation`/`membership_verify_reason`/`membership_requires_new_cycle`/`member_order_boundary_at`/`membership_last_audited_at`/`membership_audit_next_at`，`authorized = allowed_config && in_group && !membership_verification_pending`）；`meta.lifecycle_state`（active/deleting/deleted）、`meta.db_instance_id`、`meta.lifecycle_epoch`、`meta.deleting_change_id`、`meta.deleting_colleague_id`、`meta.deleting_config_fingerprint_before`、`meta.deleting_identity_epoch`、`meta.identity_versions`（epoch→app_id/brand/credential_ref 历史映射）；`reply_runs/message_cards/message_reactions/outbox/question_requests/attachment_reviews/pending_approvals` 均含创建时不可变 `credential_ref`；；`enable_intents.intent_id` 为主键（含 addedBy/policy/app_id/auth_epoch/member_version/enable_eligible_from/trigger_message_id/bound_auth_epoch/`status`（pending/completed/cancelled/compensation_pending）/`verification_state`（none/ready/waiting_membership_verification/waiting_recall_verification）/verify_deadline/next_attempt_at，同群当前有效意图唯一，历史意图保留，截止时间首次进入等待时一次计算、重启不延长）；`pending_groups` 扩展 member_version/added_by_event_id/recorded_at/auto_enable_consumed/auto_enable_consumed_at/auto_enable_consumed_intent_id，`cleanup-registry.json` 独立字典含 changeId/db_instance_id/deleting_lifecycle_epoch/阶段/提交指纹/占用/清理义务；`meta.pending_config_change` 含完整 operation_set/chat_changes/逐项 status/compensation_auth_epoch/compensated_at；`reply_runs` 含 `first_delivery_claimed_at`、`queue_deadline`、`finalized_at`、`delivery_deadline`、`recall_required_generation`/`recall_verified_generation`/`recall_verify_token`；`chat_auth` 含 `last_member_event_at/id/kind`、`membership_verification_pending`、`membership_verify_generation`；`message_reactions` 含 `add_unknown_seen`/`removed`；`message_cards` 含 `phase`/`progress_sealed_at`；`messages` 含中断候选批次/版本/目标消息/期限字段；`gate_decisions` 以 `(batch_id, batch_version, phase)` 唯一；任务单元去重键含 `plan_version`/`sub_index`，交互首发 `interaction:<type>:<id>:send`，交互更新含 `revision`，关闭义务含 `cardRowId` 与 `stream_generation`。
- 计数与流失：`meta.queue_seq` 分配器；`outbox.attempt` 用于结算 CAS；`reply_runs.retention_days`/`payload_expires_at` 创建时写入；`chat_watermarks.scan_version` 用于扫描请求 CAS；`session_version:<key>` 持久会话版本；`boot_id` 仅恢复归属判断。

## 落点清单

- `src/shared/config.js`、`src/host/config-store.js`、`src/host/credentials.js`：凭据版本化引用（普通保存/加载往返保留现有 versioned `appSecretRef`，不归一化回无版本 ref；旧无版本引用兼容；外部输入不可指定其他同事 ref）、新引用写入与旧 ref 延迟退役、退役义务持久化、凭据版本证据；新增 ConfigStore 往返测试覆盖“更新凭据 → 保存其他配置 → 重启 → 仍使用新版本 → 旧引用按义务退役”。同时实现 `removeColleague(id, {changeId})` 在配置原子删除成功后写独立删除提交标记（`cleanup-commits/<changeId>.json`），未写成功不返回成功；新增/扫码入口查询 `cleanup-registry` 占用，删除义务未完成时拒绝复用同 ID；清理完成后复用必须初始化独立新数据库与不冲突的新凭据引用。
- `src/host/sqlite.js`：v16 落 `reply_runs`/`reply_cards`（第 0 批）；后续 v17+ 分批落齐最终 schema（在 `reply_runs`/`reply_cards` 上补齐最终字段与 `message_cards` 语义、其余新表与全部扩展列、备份/校验、旧行迁移、meta/identity/chat_auth/配置变更/资格时间/墓碑/隔离表、留存分层清理、各表读写与条件 claim/CAS）。启用意图、`pending_config_change` 操作类型（manual_allow/self_enable/auto_enable/revoke/identity_change/credential_change）与幂等 `commitEnableIntent`、确定性目标 epoch。
- `src/host/index.js`：启动恢复编排（连接前重建）、配置变更异步互斥与单槽待决/解析/成员事件（`bot_removed`/`bot_added`）、入站分类优先级/命令语法持久化/撤回墓碑/时间可信/自助启用单消息例外/提交即确认/`#inboundProcessing`/`#commandProcessing`、命令事务与交互记录、统一 `requestStop`/`releaseAgent` 调度、连接监督/代次/重连回调、补拉调度、reconciler、活动心跳与 DB 积压、`handleCardAction` 的 `retry_run`、审批/提问/审核恢复编排。
- `src/host/reply-pipeline.js`：任务状态机/claim/`preparing` 边界/FIFO/尾部合并事务化（统一目标批次、排除重试与中断）、`finalizing` 两阶段与计划替换、义务集合/`all_delivered_at`、回退判定、进度卡/终态收尾、卡片所有权/`sequence`/最终内容保护/`write_uncertain` PATCH 永久封锁/CardKit 核实语义/`stream_close` 义务、发送前授权与撤回复核、在途结算与 Agent 释放、`dispose()` 不再中断排队/准备/投递、严格会话重试、表情期望对账、`reply_sends`、用户中断 `checking`/确认/截止点持久化。
- `src/host/feishu-gateway.js`：事件异常与停止窗口落库/抛出、连接代次/状态回调/关闭旧客户端（本地所有权释放判定）、统一错误分类与连接真实状态、时间升序补拉（严格响应/items/has_more 校验、token CAS/seen 检测/时间参数/私聊）、表情列表分页核对、消息回查匹配、卡片回调只 toast。
- `src/host/feishu-history.js`、`message-source.js`：`mentions` 两种形态、`chatType` 元数据、创建时间缺失/非法标记 `time_trusted=0` 且不用本地时间兜底、撤回标记与墓碑查询配合。
- `src/host/feishu-gateway.js`、`src/host/message-source.js`、`src/host/memory.js`：撤回复核三态在网关层统一输出 `present/confirmed_deleted/indeterminate`（不再把空结果/缺字段/错 message_id 包装成 `deleted=true`）；`message-source`、`memory` 与恢复消费者统一按三态处理：仅 `confirmed_deleted` 写墓碑/删除/失效记忆与摘要，`indeterminate` 不写墓碑、不删除原文、不更新成功验证缓存、不失效记忆摘要，退避重试。补三个消费者对空响应/错 ID/缺字段的相同测试。
- `src/host/event-normalizer.js`：实时消息创建时间缺失/非法/单位不明时不再直接抛错丢弃，统一产出 `time_trusted=false`/`createdAt=0`，由入站层保存为 `none`；与历史/回源归一化共享时间可信度判断；`normalizeBotMembershipEvent` 输出规范化可信事件时间（`create_time` 统一毫秒/秒）、`event_id` 归属与事件类型，无事件 ID 时不得用“类型+聊天”固定 ID 作为跨周期永久去重键（改用时间+类型+聊天复合或回源）。同步扩展 `test/event-normalizer.test.mjs`（或现有对应测试）覆盖缺失/非法/单位不明时间与成员事件时间戳、乱序/缺失 ID 场景。
- `src/host/agent-runtime.js`：会话绑定回调/接口（获取/恢复/新建/切换工作区/映射重置前持久化版本）、严格会话模式与 `quarantined_sessions` 查询、Agent 停止显式结果（含超时 `released:false`）、附件快照写插件数据目录、审核记录驱动更新；`question-broker.js`、`approval-broker.js`：意图先行与首发单元、命令语法与持久化记录匹配、业务决议与卡片更新同事务、revision、可重复 `recoverStale`、回调只 toast。
- `src/host/cards.js`：中断/失败/过期/失效卡与重试按钮、结果未确认提示、交互卡 revision 文案。
- `src/host/registration.js`：根据成员核验（`chatMembers.isInChat`）、表情核对（`messageReaction.list`）及消息三态复核的实际平台权限核实结果，必要时更新权限申请列表、扫码补权与缺权提示；缺权按对应保守策略处理（冻结/失去核对能力标 `lost`/不误判），不再仅限表情一项。
- `README.md`、`AGENTS.md`、`docs/agent/reload-safety.md`、验收清单（A7、B11、B13、B15、B18、B19、B20、B21、B22、B23 等）、`feishu-ai-colleague-决策.md`、`feishu-ai-colleague-技术方案.md`：行为变化与验收条目同步。
- 测试：见“测试策略”，修改旧断言并新增恢复与故障矩阵用例。
