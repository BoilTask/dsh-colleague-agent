# 飞书 AI 同事：完成卡片性能用量面板

状态：已实现（2026-12-31，用户确认：在「执行过程」最上方增加默认折叠的「性能用量」子面板，展示 Token 用量、TPS、TTFT 及明细；同日确认改名为「性能用量」并改版为对齐的指标块；自动化测试通过，真机验收待执行）
什么时候读我：实现、评审或排查完成卡片的 Token 用量、TPS、TTFT、缓存命中、模型耗时展示时读。

## 背景与目标

完成卡片已经有可折叠的「执行过程」面板，内含子任务、工具步骤、思考过程，摘要行显示步骤数、子任务数、思考条数和用时。用户希望在同一面板最上方增加一个可折叠的「性能用量」区域，展示本次回复的 Token 用量、TPS、TTFT，并补充能让这些数字可解释的信息。

## 已确认结论

| 主题 | 结论 |
| --- | --- |
| 位置与样式 | 在 `buildProcessPanel` 的最前面插入嵌套 `collapsible_panel`（`element_id: performance_panel`），默认折叠、沿用 `margin: 0px 0px 0px 12px`。标题栏为「性能用量」+ 灰色摘要（`12.3k tokens · 42 tok/s`），嵌套子面板标题不加粗；外层「执行过程」标题保持加粗，卡片底部完成时间和其它面板不变。正文为一行等宽紧凑指标块（单个 `column_set`，`flex_mode: flow`；每格是 `width: fill`、灰底、`corner_radius: 8px`、`padding: 8px` 的 `interactive_container`，`behaviors` 为不带 `value` 的 `[{ type: 'callback' }]`，客户端按纯展示处理、点不动且可选字；块内两行：标签 notation 灰色、数值 heading 默认色；单位并入标签）+ 单行灰色 notation 页脚：按可用数据依次生成「输入 tokens」「输出 tokens」「缓存读取」「缓存命中」至多四块；页脚依次展示模型、首字延迟、模型耗时、缓存写入、含推理 token 与「不含子任务用量」（按数据存在性追加）。原正文中与标题摘要重复的第一行已删除。 |
| 数据来源 | 只统计当前主会话根 Agent 的模型请求：在 `runAction` 中监听 DSH 的 `agent/request-finish` waterfall 事件（保持 `next()` 链路），读取 `usage`、`config.provider/model`、`startTime`、`endTime`；在 `agent/assistant-stream` 的 chunk 帧记录每个 `attemptId` 的首个 token 时间（与 DSH `isTokenDelta` 同口径：非空文本/推理增量，或带名称/非空参数的 tool-call 增量）。 |
| Token 用量口径 | 汇总每次已完成请求的精确 provider 用量：总用量 = 输入侧（未缓存输入 + 缓存读取 + 缓存写入）+ 输出；缓存命中率 = 缓存读取 / 输入侧总量；推理 token 作为输出的子集展示。不折算金额。DSH 的 `TokenUsage.inputTokens` 只含未缓存输入；缺缓存桶但提供 `totalTokens` 时仍可展示输入/输出，只是不展示缓存明细。 |
| TPS / TTFT / 模型耗时 | TPS（界面标签「输出速度」）= 输出 token / 首字后的解码时长（`endTime - firstTokenAt`），不含 TTFT 与工具时间，与 DSH `sessionStats` 口径一致；TTFT（「首字延迟」）= 每次有首字的请求 `firstTokenAt - startTime` 的平均值，明细里带请求次数；模型耗时为每次请求 `endTime - startTime` 之和。 |
| 完整性降级 | 沿用 DSH「不拿部分总量充数」的原则：失败或中止且未返回 usage 的重试尝试不参与汇总，也不影响完整性；已完成请求缺少有效 usage、或存在没有走完 `request-finish` 的流（取消/中断）时，扣留 token 总量、速率与指标块，但保留面板并展示可确定的模型、首字延迟、模型耗时等信息，同时写明「部分请求缺少用量或未正常收尾，未汇总 tokens」或「本次未返回用量数据」。进度卡在已观察请求都完整时展示当前累计值，出现不完整 usage 后同样只保留可确定信息。失败、取消、合并等结果卡（`buildOutcomeCard`）不展示该子面板；多张卡片的续段（`buildContinuationCard`）注明性能用量见第 1 张卡；已汇总但部分请求未上报缓存读取时，页脚注明「缓存读取与命中率未提供」。 |
| 附加信息 | 输入/输出指标块展示精确用量（标签带 tokens 单位）；缓存读取块展示精确读取量；缓存命中块展示命中率；页脚依次展示模型（`provider/model`，多条用顿号连接）、首字延迟（平均值）、模型耗时、缓存写入、含推理 token；主会话存在子任务时追加「不含子任务用量」。模型请求次数不对用户展示（2026-12-31 确认删除）。 |
| 范围边界 | 不含子代理会话、Gate、分组计划、中断识别、附件审核等插件直连模型调用；不做 SQLite 持久化与后台统计；不改外层执行过程摘要与卡片底部。 |
| 过程面板出现条件 | 性能数据本身算过程内容：原本没有过程面板的简单回复也会因此出现一行折叠的「执行过程」，让所有完成卡片都能看到用量。 |

## 实现要点

- `src/host/agent-runtime.js`：`isTokenDeltaChunk`、`plainTokenUsage` 辅助函数；`runAction` 在 `onProgress` 订阅块内维护 `attemptFirstTokenAt`、`startedAttempts`、`finishedAttempts`、`unfinishedAttempts`，新增 `agent/request-finish` 监听并发出 `model-request` 进度事件；失败尝试先发 `assistant/attempt` end 帧再派发 `request-finish`，收到 `request-finish` 时把尝试从 `unfinishedAttempts` 移除；`turn-end` 进度事件附带 `incompleteRequests`。监听器沿用现有 `disposers` 释放。
- `src/host/cards.js`：`CARDKIT_ELEMENT_IDS.performance`；`ProgressState` 收集 `modelRequests`、`turnEndReason`、`modelRequestsIncomplete`；`normalizeAttemptUsage` / `summarizeModelRequests` 校验并汇总；`buildPerformancePanel` 生成嵌套面板；`buildProcessPanel` 支持 `showPerformance` 并把它放在最前面，`buildOutcomeCard` 关闭展示；新增 Token/延迟/速率/缓存命中格式化函数。
- `src/host/cards.js` 指标块：`performanceMetricTiles` 生成指标块数据，`performanceMetricColumns` 生成单行 `column_set`（`flex_mode: flow`），`performanceMetricColumn` 生成灰底圆角 `interactive_container`，`performanceFooterLines` 生成单行页脚；`plainTextDiv` 统一普通文本字号与颜色。`interactive_container` 的 `behaviors` 不带 `value`（参考卡片验证：客户端不把它当可点击目标，文字可选中）；`src/host/index.js` 的 `handleCardAction` 对缺少 `value` 的回调直接返回 `undefined`，旧卡片遗留的 `action === 'noop'` 也静默忽略。
- 测试：`test/agent-runtime.test.mjs` 覆盖 `request-finish` 透传与 `next()` 保留、首字时间、重试/多请求、畸形 usage、流未收尾计数和监听释放；`test/cards.test.mjs` 覆盖面板顺序与指标块结构、指标计算、usage 不完整降级、可选缓存桶、子任务提示、简单回复出现过程面板、结果卡隐藏和缓存命中率不四舍五入到 100%。

## 已知边界与待验证

- `agent/request-finish` 在 `agent.ctx` 上的监听与真实 DSH 事件字段（`attemptId`、`config`、`usage`、`startTime`、`endTime`、`reason`）已按 DSH 0.4.0-rc.1 源码核对，但尚未在真实飞书群完成真机验收。
- TTFT/TPS 使用实时流帧时间与 `request-finish` 的起止时间；与 DSH 客户端用持久事件时间计算的 `sessionStats` 可能有毫秒级差异。
- 子代理与插件直连模型调用不计入；如后续需要「本次总成本」，需另做跨会话归集。
- 并发多请求（重试、工具循环）按请求累加，TTFT 为平均值、TPS 为解码阶段合计值。
