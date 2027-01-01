# docs/plan

需求级记录：需求、方案、决策、实施与回退。每个需求可建一个目录；讨论过程不写这里，只写结论 + 依据 + 谁定的。

| 文件 | 现状 | 一句话（什么时候读） |
| --- | --- | --- |
| [feishu-ai-colleague/design/feishu-ai-colleague-决策.md](feishu-ai-colleague/design/feishu-ai-colleague-决策.md) | 已确认（首版已实现；真机验收待执行） | 续写需求、做技术方案或验收前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-技术方案.md](feishu-ai-colleague/design/feishu-ai-colleague-技术方案.md) | 已确认并实现（实现细节见实现记录） | 开始编码、拆任务、架构评审或排查设计偏差前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-技术方案-实现记录.md](feishu-ai-colleague/design/feishu-ai-colleague-技术方案-实现记录.md) | 已实现（实现细节与测试覆盖） | 排查具体实现细节或回溯能力落地范围时读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md](feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md) | 部分可执行（自动化测试通过；真机验收待执行） | 开发自测、测试群验收与交付前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-记忆机制设计.md](feishu-ai-colleague/design/feishu-ai-colleague-记忆机制设计.md) | 已确认并实现（v2 跨场景互通） | 实现、评审或排查记忆相关逻辑前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-AI配置设计.md](feishu-ai-colleague/design/feishu-ai-colleague-AI配置设计.md) | 已确认并实现 | 修改 AI 配置按钮、配置工具或同事 Agent 工具隔离前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-Agent代发设计.md](feishu-ai-colleague/design/feishu-ai-colleague-Agent代发设计.md) | 已实现 | 修改 `colleague_send_message`、`allowAgentSend` 或 `agent_outbox` 前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计.md](feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计.md) | 已确认并分批实现（v27；第 0 批落地，v17+ 后续） | 实现异常退出、重载、断网恢复，修改任务状态、出站投递、卡片或表情清理前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计-数据模型.md](feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计-数据模型.md) | 设计目标（v17+；v16 第 0 批增量已落） | 实现或评审恢复相关表结构、字段与迁移时读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计-恢复规则.md](feishu-ai-colleague/design/feishu-ai-colleague-异常恢复设计-恢复规则.md) | 设计目标（按实施计划分批落齐） | 实现或评审入站、执行、投递、恢复、重试与测试策略时读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-机器人消息与排队分组设计.md](feishu-ai-colleague/design/feishu-ai-colleague-机器人消息与排队分组设计.md) | 已实现（修订 32，2026-12-31） | 实现、评审或排查机器人消息入口、卡片消息解析、Gate 机器人判断、排队合并判断与按组出卡前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-运行中注入与排队优化设计.md](feishu-ai-colleague/design/feishu-ai-colleague-运行中注入与排队优化设计.md) | 已实现（2026-12-31，真机验收待执行） | 实现、评审或排查回复进行中新消息注入、综合判断回写、优先处理与多段答案拆卡前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-完成卡片性能与用量设计.md](feishu-ai-colleague/design/feishu-ai-colleague-完成卡片性能与用量设计.md) | 已实现（2026-12-31，自动化测试通过，真机验收待执行） | 实现、评审或排查完成卡片性能用量指标块（Token 用量、TPS、TTFT、缓存命中与模型耗时展示）前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-流式与多轮交互调研.md](feishu-ai-colleague/design/feishu-ai-colleague-流式与多轮交互调研.md) | 阶段 1、2 已实现 | 准备实现流式回复、工具步骤展示或审批卡片交互前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-模型与思考等级切换设计.md](feishu-ai-colleague/design/feishu-ai-colleague-模型与思考等级切换设计.md) | 已实现（2026-12-31，自动化测试通过，真机验收待执行） | 实现、评审或排查同事主/辅助模型、思考等级、同事默认模型与 `chat_model_state` 前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-本地化设计.md](feishu-ai-colleague/design/feishu-ai-colleague-本地化设计.md) | 已实现（2026-12-31，自动化测试通过） | 修改插件语言设置、文案词典、语言检测或本地化测试前读 |
| [multi-channel/design/multi-channel-讨论稿.md](multi-channel/design/multi-channel-讨论稿.md) | 讨论中（尚未确认方案，未实施） | 继续讨论多平台接入、跨平台记忆、身份关联或 DSH 入口前读 |
| [multi-channel/design/multi-channel-接入第一阶段.md](multi-channel/design/multi-channel-接入第一阶段.md) | 飞书第一适配器基础层与全局 ID 迁移已实现（schema 35） | 继续把飞书能力迁入适配器或准备接第二个平台前读 |
| [multi-channel/design/飞书ID统一迁移.md](multi-channel/design/飞书ID统一迁移.md) | 已实现（schema 35，自动化测试通过） | 接第二个平台、修改 ID/键格式或新增带 chat/message ID 的表前读 |
| [multi-channel/design/QQ与微信接入调研.md](multi-channel/design/QQ与微信接入调研.md) | 调研完成（基于公开包 `@xmanrui/dsh-im` v5.16.3） | 决定接 QQ 还是微信、设计对应适配器前读 |
| [multi-channel/design/QQ渠道接入.md](multi-channel/design/QQ渠道接入.md) | 已实现核心链路与手机 QQ 扫码绑定（官方 QQ 机器人 WebSocket；纯文本降级） | 配置 / 调试 QQ 同事、修改 QQ 群启用规则或扩展 QQ 能力前读 |
| [feishu-ai-colleague/design/feishu-ai-colleague-编码专家委派规划.md](feishu-ai-colleague/design/feishu-ai-colleague-编码专家委派规划.md) | 阶段 1-3 已实现（逐条审批、超时与完整恢复待后续） | 准备让同事调用 Codex / Claude Code、调整权限、隔离工作区或进度展示前读 |
