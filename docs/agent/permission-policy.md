# 飞书权限申请与缺失降级规则

状态：现行（2026-12-31 确认；最少权限、补齐提示与缺失降级规则）
什么时候读我：改权限清单、处理缺权限/权限错误或核对 README/技术方案/验收清单与测试是否同步前读。

## 最少权限原则

- 只申请当前功能实际调用的 scope。能用窄权限实现的，不申请包含额外写能力的宽权限（例如不用 `im:chat` 替代群信息/成员查询）。
- 快速创建应用与“补齐权限”统一使用 `src/host/permissions.js` 的 `REGISTRATION_SCOPES`，并保持 `addons.preset = false`，不借飞书默认模板带入未使用的权限。
- 不再需要的旧 scope 及时从清单移除；已经授予的旧权限扫码只能加不能减，需要在飞书开放平台手动收回。
- 不为“以后可能用得到”提前申请权限。确实新增时，同步更新本文、README、技术方案、验收清单与测试。

当前清单按用途分组：

| 用途 | scope |
| --- | --- |
| 群聊/私聊收消息（核心） | `im:message.group_msg`、`im:message.p2p_msg:readonly` |
| 读消息/历史/撤回（核心） | `im:message:readonly` |
| 发消息与卡片（核心） | `im:message:send_as_bot` |
| 群内其他机器人消息 | `im:message.group_msg.include_bot:read` |
| 处理中表情回应 | `im:message.reactions:write_only` |
| 群名/会话模式 | `im:chat:read` |
| 成员回源核验 | `im:chat.members:read` |
| 私聊对方姓名 | `contact:user.base:readonly` |
| CardKit 流式卡片 | `cardkit:card:write` |
| 图片/文件资源 | `im:resource` |

## 新增权限必须主动提示补齐

插件维护新增或替换 scope 后，已有应用的授权不会自动更新，必须让用户看到补齐提示：

1. 注册/补齐扫码成功后，服务把当时的 `REGISTRATION_SCOPES` 写入该同事库的 `permissions.scopes` 作为基线。
2. `getState()` 每次把当前清单与基线比较，缺失项生成 `permissionNotice`（`kind = scopes-updated`）；设置页同事卡片显示“权限不完整”并引导点击“补齐权限”，`colleague_config state` 也返回该提示，供 AI 配置会话主动告知用户。
3. 运行中飞书返回 `99991672`（权限不足）时，网关把缺失 scope 与错误记到同事状态 `permissionError`，状态接口生成 `permission-notice`；成员核验失败记到 `permissions.audit_issue`。这些提示在重新连接/补齐权限或下一次核验成功后清除。
4. 老数据没有权限基线时按当前清单初始化，不对老同事误报；后续运行期权限错误仍会提示。

因此：**往 `REGISTRATION_SCOPES` 加 scope 就是触发用户补齐提示的唯一动作**，不需要另改前端。改完要跑注册、服务状态与网关测试。

## 缺权限时的分级策略

### 必须报错/明确提示（主链路阻断）

- `im:message:send_as_bot`：缺了任何回复都发不出去。
- `im:message.group_msg`、`im:message.p2p_msg:readonly`：缺了收不到对应会话的消息。
- `im:message:readonly`：缺了无法读历史/撤回/回源。

这些权限缺失时必须让失败可见：发送/读取失败要记录权限错误并在同事卡片/状态中提示补齐权限，不能静默吞掉或只写日志。

### 允许降级（不阻塞回复）

- `im:chat.members:read`（成员核验）：权限缺失、跨租户（232010）、限流或网络错误只告警并退避重试，**保留原有授权**；只有明确 `is_in_chat=false` 或成员事件确认不在群才撤销授权。例行审计不预先撤权。
- `im:chat:read`（群名/会话模式）：失败降级为只显示 chatId，缓存 60 秒后重试，不阻塞回复。
- `contact:user.base:readonly`（私聊对象名）：降级显示 open_id。
- `cardkit:card:write`：创建/更新 CardKit 失败时回退 PATCH 卡片，再失败回退文本。
- `im:message.reactions:write_only`：缺了跳过处理中表情。
- `im:resource`：附件下载/上传失败时给出提示并继续文本回复。
- `im:message.group_msg.include_bot:read`：缺了只处理真人消息，忽略其他机器人消息。

原则：**无法确认成员状态不等于成员事实为假**；依赖故障不能把已授权群永久打成未授权。
