# 多聊天接入第一阶段：飞书先行

状态：飞书第一适配器基础层已完成（2027-01-01）；卡片/话题内容模型、设置页平台选择与第二个平台设计留到下一步。当前只接入飞书。

什么时候读我：继续把飞书能力迁入适配器、增加平台字段/会话键，或准备接第二个聊天平台前。

## 目标

先把「聊天平台」抽成可替换的适配层，让服务通过统一入口调用平台能力；飞书作为第一个实现接入。第二阶段再考虑第二个平台、平台级会话键与身份关联。

## 已实现

- `src/host/channels/contract.js`：通用 `ChannelError`（含 outcome、code、outbound、platform），飞书网关错误改为继承它。
- `src/host/channels/feishu-adapter.js`：`FeishuChannelAdapter` 暴露飞书能力声明，并把飞书网关的方法和 `outbound` 转发给统一接口；只暴露底层实际存在的方法，避免能力探测误判。
- `src/host/channels/registry.js`：`ChannelRegistry` 按同事的平台选择适配器，转发连接、消息、卡片、反应、附件、历史与清理等调用；`getStatuses` 聚合各适配器，`stopAll` 等调用全部适配器。
- `FeishuColleagueService` 的 `gateway` 现在通过 `ChannelRegistry` 使用飞书适配器；审批、提问、记忆、回复管道等原有调用方不需要改调用形状。
- 归一化消息和飞书历史消息增加 `platform: 'feishu'`；同事配置增加 `channel` 字段，默认 `feishu`，当前只接受 `feishu`。
- 回复管道、卡片映射观察器、会话接续不再直接依赖 `FeishuGatewayError`，改为检查通用 `ChannelError`。
- 回复管道优先通过 `gateway.supports(colleagueId, capability)` 判断卡片、CardKit、表情、附件、历史回源和用户目录能力；旧网关或测试假网关没有 `supports` 时回退到原有方法存在性检查。
- 飞书适配器声明卡片、CardKit、表情、话题、附件、提及、用户目录、卡片回调、撤回和历史能力；能力为假时管道退回文本并跳过对应操作。
- SQLite schema 升到 34：`messages` 和 `memories` 增加 `platform` 字段，旧库迁移默认补 `feishu`；消息与记忆读写保留平台来源。
- `local` 记忆检索按“平台 + 聊天”匹配；`colleague` / `shared` 仍可跨平台召回。同事运行时上下文带上平台，自动记忆召回和记忆工具都按当前平台查询。
- 会话/工作区/模型键增加平台命名：飞书保持原有键格式以兼容存量会话；非飞书平台在聊天 ID 前加平台前缀。`workspaceChatKey` 和 `resolveLivePrimarySelection` 已支持平台参数。
- 平台消息 ID 约定：适配器在入库前使用 `platformMessageId` 为非飞书消息 ID 加平台命名空间，飞书保持原样，避免改动现有 `message_id` 主键和存量数据。

现有 881 项测试全部通过，包括飞书事件、卡片、回复管道、审批、附件、记忆与恢复测试；新增测试覆盖旧库平台字段迁移、平台感知的 `local` 记忆隔离、飞书键兼容和非飞书平台键前缀。

## 尚未完成

- 回复管道仍构造飞书卡片内容和话题路由；能力判断已对齐，但卡片内容构造和话题语义尚未完全收进适配器。当前验证的是能力边界，不代表管道已经平台无关。
- 消息主键仍只有 `message_id`，摘要表仍按 `chat_id` 建键；非飞书平台必须通过适配器的 `platformMessageId` / `platformChatId` 命名空间避免冲突，或另行设计复合主键迁移。
- 设置页尚无平台选择；同事表单仍按飞书应用填写。
- 身份关联、`person` 记忆范围、工作项接续、DSH 作为正式入口，以及第二个平台适配器都未开始。

## 下一步

飞书作为第一适配器的调用边界、能力判断、平台字段和平台感知键已落地。下一步设计第二个平台时，一并处理卡片/话题内容模型和设置页平台选择；在第二个平台确定前，不为未知平台写协议实现。
