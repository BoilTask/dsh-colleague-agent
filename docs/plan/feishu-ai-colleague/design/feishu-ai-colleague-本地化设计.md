# 插件本地化设计

状态：已实现（2026-12-31）。范围：DSH 插件元数据与设置页、README、飞书侧运行文案、工具步骤标题与模型语言要求。

## DSH 现有能力与边界

- DSH `0.4.0-rc.2` 的 `@deepseek-ai/dsh-client-locale` 是 **Client 服务**：浏览器无显式偏好时按 `navigator.languages` 匹配语言并回退英文；设置页选择会即时生效，并作为 `locale.preference` 持久化到 `$DSH_HOME/cordis.patch.yml`。原生壳可提供 `__DSH_LOCALE__` 供初始化和变更回调。
- Host 没有响应式 `ctx.locale`。需要当前界面语言时，通过 `ctx.get('settings').describe({ redactSecrets: true })` 读取 `locale` 命名空间的 `preference`；本插件用 `readDshLocalePreference(ctx)` 读取，失败则忽略。
- 因此 DSH 自身可以“自动识别界面语言”，但飞书消息面向的聊天参与者语言与 DSH 界面语言不是一回事；插件不能只跟随 DSH 偏好。

## 语言选择

每位同事新增配置 `language`，取值 `auto`（默认）、`zh-CN`、`en-US`，设置页“飞书消息语言”与 `colleague_config.language` 均可修改。

`auto` 的解析顺序（`src/shared/language.js`、`resolveLanguage`）：

1. 当前消息文本（或本轮批次消息）按汉字数与拉丁词数比较判断中英文；纯数字、符号或无文本视为无法判断。
2. 无法判断时使用 DSH 的 `locale.preference`；未设置时由 Host 传入 `Intl.DateTimeFormat().resolvedOptions().locale` 作为系统语言。
3. 仍无法识别时回退 `zh-CN`。

固定 `zh-CN` / `en-US` 时忽略消息语言与 DSH 偏好。当前只支持简体中文与英文；其他 DSH 语言在自动模式下按上述规则回退。

## 运行时实现

- `src/host/i18n.js`：`registerTranslations(namespace, entries)` 注册 `{ zh, en }` 词典，`createTranslator(namespace)` 返回 `t(key, params?, locale?)`；缺失时回退中文 key 或 key 本身。`withLocale(locale, fn)` 基于 `AsyncLocalStorage` 携带语言，`currentLocale()` 默认 `zh-CN`，因此旧测试与未显式指定语言的入口行为不变。
- `ReplyPipeline.accept` / `admitBotMessage` 在入队时按同事配置与消息确定语言，`#processBatch` 也在批次开始时兜底解析；后续排队、心跳、卡片更新、Agent 运行与子代理回调都继承同一异步上下文，不同聊天并发互不影响。
- 审批与提问 broker 在 `request` / `beginReviewOverride` 时把 `locale` 写入 entry；卡片更新、定时器、abort 回调、卡片按钮回调与历史恢复均按 entry.locale 运行，缺失或非法值回退 `zh-CN`。`pending_approvals`、`question_requests`、`attachment_reviews` 的 `payload_json` 持久化 `locale`。
- 文本审批 / 回答命令（`批准/拒绝`、`回答/答`）保持中文兼容，英文模式下支持 `approve/reject`、`answer`；`index.js` 在分派前用 `withLocale` 包裹。入群指引、启用确认、诊断回声与通用卡片回调 toast 走 `service` 词典。
- 卡片词典集中在 `src/host/cards.js` 的 `cards` 命名空间，覆盖进度、排队、最终、取消、失败、中断、审批、提问、附件审核、性能用量与执行过程面板；工具步骤标题在 `src/host/tool-title.js` 的 `tool-title` 命名空间；审批 toast、提问 toast 与注册错误分别在 `approval-broker`、`question-broker`、`registration` 命名空间。内部 logger、面向模型的工具错误和系统提示词主体保持中文（模型可理解并在回复中转述），模型提示词新增“始终使用对方本轮消息的语言回复”。
- 设置页 `client.js` 继续使用 `ctx.locale.register('colleague-agent', { zh, en })`；插件元数据 `locale/zh.json`、`locale/en.json` 保留标题与描述，并分别用 `meta.detail` 指向 `README.md` / `README.en.md`，DSH 详情页按当前语言显示对应说明（两个文件均在 `package.json.files` 中）。
- 审批 / 提问卡片中的授权人角色标签按当前语言显示（管理员 / 触发者 / 管理员·触发者）；卡片回调失败 toast 也在当前语言上下文中返回。
- 设置页后台接口的错误响应按界面语言返回：`client.js` 在请求头 `x-colleague-locale` 携带当前 `<html lang>`（缺失时用 `navigator.language`），`admin-api.js` 在错误边界调用 `src/host/api-messages.js` 的 `localizeApiErrorMessage` 翻译已知的 `ApiError`、`ConfigValidationError`、模型校验与配置存储错误；中文与其它语言保持原文，未登记的消息回退原文，敏感值隐藏标记随语言切换（`[hidden]` / `[已隐藏]`）。

## 测试

- `test/i18n.test.mjs`：语言检测与回退、配置归一化 / patch、翻译插值、异步上下文隔离、全部词典命名空间双语完整性、英文卡片与中文默认、系统提示词、配置工具与状态暴露。
- 既有卡片、回复管道、审批、提问、注册、客户端冒烟测试继续断言中文默认行为；各并行模块新增英文用例覆盖卡片 / toast / 文本命令 / 持久化恢复 / 注册错误。

## 已知边界

- 工具标题中的运行时 `presentCall` 自定义标题按原样透传，不翻译。
- 后台接口错误翻译基于已知中文消息模式匹配；后续新增 `ApiError` / `ConfigValidationError` 文案时需同步在 `src/host/api-messages.js` 登记英文规则，否则英文界面会回退显示原文。
- 审批 / 提问卡片的 `entry.locale` 依赖新写入的持久化记录；升级前遗留记录没有该字段，恢复时回退中文。
- 飞书注册授权页的默认应用名称 / 描述属于外部平台资料，保持中文。
