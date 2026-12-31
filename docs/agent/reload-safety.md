# 插件重载与重启前的对话检查

状态：现行（2026-12-30 用户确认，硬性规则）。
什么时候读我：任何会卸载、重载本插件或重启 DSH 的动作之前；由执行重载的 Agent 读，不要跳过。

## 规则

1. **重载前先查进行中的对话，再决定能不能直接重载。** 任何会释放本插件的动作——`plugin_manager` 的 `set_plugin`（停用/启用/重装等）、`install_bundle`、`remove_bundle`、重启 DSH——之前，必须先读活动状态文件：
   - 默认 `~/.dsh/integrations/colleague-agent/activity.json`；设了 `DSH_HOME` 则是 `$DSH_HOME/integrations/colleague-agent/activity.json`（Windows 路径分隔符用 `\`）。
   - 同事 Agent 在工具环境里读不到该文件时（它属于受保护的 DSH 配置目录），改调只读工具 `colleague_activity`：返回与 `activity.json` 同源的内存快照（含 `idle`、`disposed`、`reloadSafe`、`activeReplies`、`queuedBatches`、`pendingMessages`、`planningBatches`、`updatedAt`），不经过文件系统。两种方式都拿不到时按「不能确认空闲」处理，不得绕过目录保护去读。
2. **只有同时满足以下全部条件才算「明确空闲」，可以直接重载：**
   - 文件存在且可解析为 JSON 对象；
   - `disposed === false`（插件服务正在运行，快照是活的）；
   - `idle === true`；
   - `activeReplies` 为空数组、`queuedBatches === 0`、`pendingMessages === 0`。
3. **其余一切情况都算「不能确认空闲」**：`idle === false`、`disposed === true`、文件缺失/读不了/不是合法 JSON、字段缺失或类型不对。
   - 非空闲或不能确认时**不得直接重载**。把状态摘要告诉用户，并让用户明确选择：「等待完成后再重启」（轮询 `activity.json` 直到明确空闲再重载；期间新消息会继续延长等待）或「继续重启」（按现有约 10 秒宽限期收尾，超时中断并标为服务中断）。
   - 用户在检查之前笼统说的「重载一下吧 / 重启吧」不算确认；必须让用户看到当前活动摘要后明确选择。
   - 不要替用户选「继续重启」；只有用户明确选择才可继续。
4. **查询命令**（PowerShell）：

   ```powershell
   $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
   $p = Join-Path $dshHome 'integrations\colleague-agent\activity.json'
   Get-Content -Raw -Encoding UTF8 $p | ConvertFrom-Json | ConvertTo-Json -Depth 6
   ```

   - 看 JSON 字段判断，不要只看文件修改时间：空闲时文件也会很久不更新，`updatedAt` 旧不等于过期或忙碌。
   - 同事 Agent 优先调用 `colleague_activity`（无参数）；`reloadSafe === true` 等价于下列字段全部满足，`render` 文本会给出摘要与可读结论。
5. **摘要至少包含**：`activeReplies` 里每条回复的同事、会话、触发消息、已用时长（`elapsedMs`），以及 `queuedBatches`、`pendingMessages` 的数量。`disposed === true` 时说明插件服务已停止、没有它正在处理的回复，但这不是活快照，仍按「不能确认空闲」向用户说明并确认后再重载。
6. **重载后要验证**：在 `plugin_manager list_plugins`（必要时翻页）里确认 `include:colleague-agent` 的 `fiberPhase` 回到 `active`，再读一次 `activity.json` 确认 `disposed` 回到 `false`；没恢复要如实告诉用户，不要只说「已重载完成」。

## 为什么旧规则没有生效

- 旧规则只写在 `README.md` 的「未完成回复可见与重载前选择 / 重载与中断」和 `docs/plan/feishu-ai-colleague/design/` 的技术方案、验收清单 B20 里，属于产品行为说明；每轮必读的 `AGENTS.md` 没有它，维护时直接调用 `plugin_manager` 就会跳过检查（2026-12-30 就发生过：用户说「重载一下吧」，跳过检查直接停用再启用）。
- 旧规则没有写 `activity.json` 缺失、解析失败、`disposed: true` 时怎么办，执行者容易把「读不到」当成「空闲」。本规则一律按「不能确认空闲」处理。
- 旧规则只在文档里约定，没有可执行的强制点；本规则放进 `AGENTS.md` 的「维护重载（硬性）」，并在执行重载动作前先读本文件。

## 边界

- 「进行中的对话」只指本插件（AI 同事）在飞书侧正在生成、排队或等待合并的回复，以 `activity.json` 为准；其他 DSH 会话、本仓库的开发会话不在这个检查范围。
- 停用/重载插件的其它影响（待合并批次不恢复、审批/提问卡片失效）见 `README.md`「重载与中断」。
