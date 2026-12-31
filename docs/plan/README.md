# docs/plan

需求级记录：需求、方案、决策、实施与回退。每个需求可建一个目录；讨论过程不写这里，只写结论 + 依据 + 谁定的。

| 文件 | 现状 | 一句话（什么时候读） |
| --- | --- | --- |
| [feishu-ai-colleague/design/feishu-ai-colleague-决策.md](feishu-ai-colleague/design/feishu-ai-colleague-决策.md) | 已确认（进入实施） | 续写需求、做技术方案或验收前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-技术方案.md](feishu-ai-colleague/design/feishu-ai-colleague-技术方案.md) | 已确认（第一批接入底座实施中） | 开始编码、拆任务、架构评审或排查设计偏差前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md](feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md) | 待执行（需专用飞书应用和测试群） | 开发自测、测试群验收与交付前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-记忆机制设计.md](feishu-ai-colleague/design/feishu-ai-colleague-记忆机制设计.md) | 已确认（分批实现中） | 实现、评审或排查记忆相关逻辑前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-AI配置设计.md](feishu-ai-colleague/design/feishu-ai-colleague-AI配置设计.md) | 已确认并实现 | 修改 AI 配置按钮、配置工具或同事 Agent 工具隔离前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-Agent代发设计.md](feishu-ai-colleague/design/feishu-ai-colleague-Agent代发设计.md) | 已实现 | 修改 `colleague_send_message`、`allowAgentSend` 或 `agent_outbox` 前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计.md](feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计.md) | 草案（第 0 批卡片映射与接续已实现，其余待确认） | 实现异常退出、重载、断网恢复，修改任务状态、出站投递、卡片或表情清理前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-机器人消息与排队分组设计.md](feishu-ai-colleague/design/feishu-ai-colleague-机器人消息与排队分组设计.md) | 已实现（修订 32，2026-12-31） | 实现、评审或排查机器人消息入口、卡片消息解析、Gate 机器人判断、排队合并判断与按组出卡前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-运行中注入与排队优化设计.md](feishu-ai-colleague/design/feishu-ai-colleague-运行中注入与排队优化设计.md) | 已实现（2026-12-31，真机验收待执行） | 实现、评审或排查回复进行中新消息注入、综合判断回写、优先处理与多段答案拆卡前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-完成卡片性能与用量设计.md](feishu-ai-colleague/design/feishu-ai-colleague-完成卡片性能与用量设计.md) | 已实现（2026-12-31，自动化测试通过，真机验收待执行） | 实现、评审或排查完成卡片性能用量指标块（Token 用量、TPS、TTFT、缓存命中与模型耗时展示）前读 |
