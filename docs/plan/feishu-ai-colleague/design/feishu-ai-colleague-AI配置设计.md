# AI 配置设计

- 日期：2026-12-29
- 状态：已确认并实现
- 决策人：用户（要 AI 直接保存配置，不只问答；工作区按 DSH 规范）
- 什么时候读我：修改 AI 配置按钮、配置工具或同事 Agent 工具隔离前读。

## 需求

DSH 设置 → **AI 同事** 增加「AI 配置」入口：点击后关闭设置页，打开/复用新会话并把配置向导提示词预填到输入框，用户只需点击发送。发送后由普通 DSH Agent 在对话里补齐信息并**直接保存**插件配置，而不是只给操作建议。

## 方案

### 会话与提示词

- 客户端注入 `uiWorkspace`，点击按钮先调用设置页的 `close()`，再执行 `startSession(undefined, { prompt, whenDraftExists: 'append' })`。
- 工作区沿用 DSH「新会话」规范：当前会话工作区 → 最近工作区；复用已有空白会话；不新建、不改动工作区。没有工作区时由 DSH 自己的提示兜底。
- 提示词按中英文界面本地化，明确要求 Agent 先读状态、再提问、用工具直接保存，并禁止在对话里索要 App Secret。提示词只预填，不自动发送。

### 工具契约

新增两个 Host 工具，注册在根作用域，普通 DSH 会话可见；直接复用服务层现有方法，设置页与 Agent 共用同一套校验和副作用。

| 工具 | action | 行为 |
| --- | --- | --- |
| `colleague_config` | `state` | 读取脱敏后的配置：同事配置、可用 DSH 工作区、待启用群、进行中的扫码状态；不含最近消息、凭据引用、凭据来源与二维码 SVG。 |
|  | `update` | 按字段白名单更新已有同事，复用 `saveColleague`；设置 `workspaceId` 时同步兼容字段 `workspace` 为该工作区主目录。 |
|  | `set_group_allowed` | 允许或取消允许一个群，复用 `setGroupAllowed`（含待启用群清理与历史补读）。 |
|  | `test` | 复用 `testColleague` 测试连接。 |
| `colleague_register_app` | `start` | 复用 `startRegistration`；新建同事传 `brand`，补齐权限传 `colleagueId`；等待二维码就绪（最多约 12 秒）后返回二维码图片链接与状态。 |
|  | `status` | 查询扫码状态；`waitSeconds`（0–30）内等待终态，超时返回当前状态而不是伪造成功。 |
|  | `cancel` | 取消当前扫码流程。 |

- 二维码 PNG 由已有 `qrcode` 依赖生成，后台路由 `GET /api/colleague-agent/registration/qr.png?attempt=...` 只在扫码活动且 attempt 匹配时返回图片；链接使用 DSH Web 对外地址（`webApp.getAdvertisedUrl()`，回退 `webServer.getOrigin()`）。
- 工具链接和提示词让用户用手机扫码授权；飞书返回的应用凭据由插件直接存入 DSH 凭据库，不进入对话。
- 只允许更新已有同事；不提供新建、删除同事或修改 App ID / 平台的工具动作。没有工具参数接收 App Secret 或凭据引用。

### 权限与安全

- 飞书同事 Agent 在开发期和受控模式下都执行 `tools.restrict({ deny: ['colleague_config', 'colleague_register_app'] })`，避免默认开发期继承根作用域工具。
- 工具执行时再通过 `exec.agent` 与 `DshAgentRuntime.isManagedAgent` 兜底拒绝同事会话及其子代理（按运行树、`subagents.rootOf` 与 `parentSession` 链识别）。
- 受控模式原有白名单策略继续拒绝未列出的工具，构成第二层兜底。
- 不直接读写 `config.json`，只走服务层，避免文件修改不生效或被下一次设置页保存覆盖。

### 失败与边界

- 二维码生成超时：返回「仍在生成中」，由 Agent 再次查询；不假装已就绪。
- 二维码过期/取消/网络失败/应用已存在：返回可读原因；`app_exists` 提示改用 `colleagueId` 补齐权限。
- 更新校验失败沿用服务层中文错误；工具输出不回显密钥。
- 当前无法取得 Web 地址时，提示词让用户到设置页「扫码添加应用」完成扫码。

## 改动位置

- `src/host/config-tools.js`：工具定义、状态脱敏、扫码等待与调用方检查。
- `src/host/admin-api.js`：二维码 PNG 路由。
- `src/host/registration.js`：按 attempt 返回当前二维码 PNG。
- `src/host/index.js`：服务方法与工具安装。
- `src/host/agent-runtime.js`：同事 Agent 禁止配置工具，公开 `isManagedAgent`。
- `client.js`、`package.json`：设置页按钮、提示词、客户端注入 `uiWorkspace`。
- 测试：`test/config-tools.test.mjs`，并更新 `admin-api`、`registration`、`agent-runtime`、`client-smoke` 测试。

## 验收

- `npm test` 全部通过，`git diff --check` 无问题。
- 设置页点击「AI 配置」后关闭设置页、打开/复用新会话，输入框带提示词且未发送。
- 发送后 Agent 能读取配置、更新非敏感字段、允许待启用群、测试连接，修改在设置页可见。
- 扫码链接能返回二维码图片；确认后同事被创建或补齐权限。
- 同事 Agent 及其子代理在两种权限模式下都看不到、调不到配置工具；工具输出不含最近消息与凭据信息。

## 明确不做

- 对话里输入或回显 App Secret。
- 删除同事、新建空壳同事、修改飞书应用身份。
- 直接修改配置文件。
- 自动发送提示词。
- 新建或挑选配置会话工作区。
- 共享知识与记忆面板。
