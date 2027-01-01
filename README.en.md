# dsh-colleague-agent

[简体中文](https://github.com/BoilTask/dsh-colleague-agent/blob/main/README.md) | **English**

[![npm version](https://img.shields.io/npm/v/dsh-colleague-agent.svg)](https://www.npmjs.com/package/dsh-colleague-agent)
[![CI](https://github.com/BoilTask/dsh-colleague-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/BoilTask/dsh-colleague-agent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/BoilTask/dsh-colleague-agent.svg)](https://github.com/BoilTask/dsh-colleague-agent/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19-brightgreen)](https://nodejs.org/)
[![DSH](https://img.shields.io/badge/DSH-%5E0.4.0--rc.2-blue)](https://github.com/deepseek-ai/deepseek-harness)
[![Platform](https://img.shields.io/badge/platform-Feishu%20%7C%20Lark%20%7C%20QQ-00A3FF)](#platform-support)

A DeepSeek Harness (DSH) plugin that lets AI colleagues join Feishu / Lark and QQ group and private chats as bots. Each Feishu custom app or QQ bot maps to one independent colleague, and multiple colleagues can be configured. The plugin receives and sends messages, decides whether a colleague should reply, routes requests to a DSH Agent, and posts progress and results back to the matching chat platform.

> **Platform support**: this release supports **Feishu / Lark** and **official QQ bots**. QQ replies are plain text (approval and question cards fall back to text commands) and currently have no attachments, history, or card interactions. Other platforms, including personal WeChat, are not supported yet.

---

## Features

- **Positioning**: every app connected through the plugin is an AI colleague that can complete tasks independently — most of the time, you can work with it just like a real colleague.
- **Multiple colleagues**: add Feishu / Lark custom apps by QR code (new or existing apps) with automatic permission setup, or enter App ID / App Secret manually. Each colleague has its own credential reference, workspace, allowed groups, approval whitelist, persona, and local SQLite database.
- **Group and private chats**: group messages are judged by a Gate before replying, with a merge window, per-chat minimum interval, queueing, and per-topic sessions. Private chats reply directly. Readable messages from other bots are recognized for limited collaboration.
- **In-Feishu interaction**: processing reactions, queued / progress / final cards, CardKit streaming cards with PATCH fallback, approval and question cards, attachment send/receive, and sensitive outbound review.
- **Tools and workspaces**: controlled tool set with whitelist approval by default; unrestricted mode can be enabled explicitly in Settings. Supports binding DSH workspaces and `colleague_switch_workspace` to switch workspaces on demand.
- **Coding expert delegation (experimental)**: can be enabled in Settings so colleagues can hand suitable tasks to the official Codex / Claude Code subagents enabled in DSH. In controlled mode each delegation needs whitelist approval. Without those plugins no delegation tool is shown and normal replies keep working. External experts run in an isolated Git worktree, which requires a clean current workspace and the DSH worktree service; after completion use `colleague_coding_changes` to review the diff, apply it to the main workspace, or discard the worktree, confirming with the user before apply or discard. Worktree records are stored in the colleague’s local SQLite database and restored for the same session after a plugin reload; after apply the worktree and branch remain until explicitly discarded.
- **Memory and retrieval**: rolling chat summaries, colleague-wide / chat-local / shared memory, history search, team shared knowledge, retention cleanup, and source re-verification.
- **AI setup and proxied sending**: the “AI setup” button opens a session with a guided prompt. Other DSH agents cannot send as a colleague by default; once `allowAgentSend` is enabled they can use `colleague_send_message` to send text or cards as the colleague bot.
- **Chinese / English localization**: plugin metadata, the settings page, and the README are available in Chinese and English. Each colleague has its own “Feishu message language” setting (Auto / 简体中文 / English). Auto uses the language of the current message first and falls back to the DSH interface language; Feishu cards, approval / question buttons, attachment review, tool step titles, and registration notices follow that language. The model is also instructed to reply in the language of the other party’s current message.

## Platform support

| Integration | Status |
| --- | --- |
| Feishu / Lark custom bot (long connection) | **Supported** |
| QQ official bot (WebSocket long connection) | **Supported** (bind by scanning with mobile QQ or enter AppID / AppSecret manually; plain-text replies, approvals and questions use text commands) |
| Other messaging platforms | Planned, no timeline yet |

## Installation

### Requirements

| Dependency | Requirement |
| --- | --- |
| DSH Desktop | `>=0.4.0-rc.2` |
| Node.js | `>=22.19` (local storage uses built-in `node:sqlite`) |

### Let an agent install it

Send this prompt to any DSH agent that can call tools and it will install and enable the plugin:

```text
Please install and enable the dsh-colleague-agent plugin in this DSH instance:
1. Install the npm package `dsh-colleague-agent` using DSH's plugin management (Plugins → Add plugin and enter `dsh-colleague-agent`, or call plugin_manager's install_bundle with target `dsh-colleague-agent`).
2. Enable the plugin after installation and confirm that "AI colleagues" appears in DSH Settings.
3. If dependency install scripts need approval, ask me first and wait for my confirmation. Do not modify my Feishu app configuration, credentials, or existing colleague data.
4. When done, tell me whether DSH needs a restart.
```

### Manual installation

1. Open **Plugins** in DSH and click **Add plugin**.
2. Enter `dsh-colleague-agent` in the package field, install it, and enable it.
3. Confirm that **DSH Settings → AI colleagues** appears.

You can also call `plugin_manager` with `install_bundle` and `target` set to `dsh-colleague-agent`; developers can enter the local repository directory in Add plugin instead.

The plugin depends on `@larksuiteoapi/node-sdk`, `@tencent-connect/qqbot-nodejs`, `@tencent-connect/qqbot-connector`, and `qrcode`, which the plugin manager installs. npm 12 blocks third-party install scripts by default (for example the `protobufjs` postinstall), which is expected; approve the scripts and retry if the installer asks.

## First-time setup

1. Open **DSH Settings → AI colleagues**.
2. Click “Add app with QR code”, scan with Feishu, then choose an existing or new app and confirm. The plugin pre-fills required permissions, event subscriptions, and card callbacks. You can also create a dedicated custom app manually: choose the “Feishu” channel under “Add colleague” and enter its App ID and App Secret.
3. Publish the bot or complete administrator approval in the Feishu Open Platform, then click “Test connection” to verify credentials and the long connection. Long-connection mode, callback URL, encrypt key, and similar sensitive settings remain in the Feishu console.
4. Add the bot to a group: by default the person who added the bot must send a message in the group to enable it; you can also allow pending groups manually in Settings. Private chats do not need group allowlisting, but the app needs the private-message receive permission (use “Add permissions” to add it by QR code).
5. Fill in the “Administrator / approver open_id” whitelist in the colleague form. You can copy sender open_ids from “Recent inbound messages”; an empty whitelist rejects every operation that requires approval.
6. Optionally choose “Feishu message language” (`Auto`, `简体中文`, or `English`) in the colleague form; the default is Auto.

### QQ bot

1. In DSH Settings → AI colleagues, click “Add app with QR code”, choose **QQ** as the platform, then scan with mobile QQ and choose or create a bot to confirm the binding. The plugin saves the credentials, creates a QQ colleague, and connects. For an existing QQ colleague, click “Rebind by QR code” on its card to update the bot credentials.
2. Alternatively, create a bot on the QQ Open Platform, obtain its AppID and AppSecret (the sandbox environment is available for testing), and add a colleague with the **QQ** channel manually. Credentials are stored only in the DSH credential store; the plugin then receives messages over Tencent’s official WebSocket long connection, and the colleague card should show “Connected”.
3. You can message the bot directly in a private chat. In a group, @-mention the bot. Unlisted groups must be enabled by a trusted member sending “启用本群” (enable), or by an administrator writing the QQ group openid into `groups.allow`.
4. The administrator / approver whitelist takes QQ user openids (copy them from “Recent inbound messages”). When approval or a question is required, the bot sends a plain-text notice containing a code; reply with `批准 AB12CD` / `拒绝 AB12CD` or `回答 AB12CD …`.
5. The QQ channel currently does not support attachments, history fetching, reactions, threads, or card buttons. Feishu QR setup and permission top-up apply only to Feishu colleagues.

### Feishu permissions

The minimal permission list is maintained in `src/host/permissions.js`; QR creation and permission top-up request only these scopes:

| Purpose | Scope |
| --- | --- |
| Group / private chat messages | `im:message.group_msg`, `im:message.p2p_msg:readonly` |
| Read messages / history / recalls | `im:message:readonly` |
| Send messages and cards | `im:message:send_as_bot` |
| Messages from other bots in groups | `im:message.group_msg.include_bot:read` |
| Processing reactions | `im:message.reactions:write_only` |
| Group name / chat mode | `im:chat:read` |
| Member re-verification | `im:chat.members:read` |
| Private chat peer name | `contact:user.base:readonly` |
| CardKit streaming cards | `cardkit:card:write` |
| Image / file resources | `im:resource` |

After new permissions are added to the plugin, existing apps must use “Add permissions” on the colleague card to add them by QR code, then publish or complete approval in Feishu.

## Permissions and security

### Default: controlled mode

`unrestrictedAccess` defaults to `false`. Colleagues only get the restricted tool set (file read/search/write, shell, web search, skills, questions, etc.):

- File read/write/search inside the workspace, `web_search`, `ask_user_question`, `skill`, and `read_image` are allowed automatically.
- Every `pwsh` command, CUA call, path outside the workspace, and attachment from outside the workspace requires approval.
- The DSH config / credential directory and other colleagues’ exclusive workspaces are denied outright.
- Only whitelist administrators can approve or reject requests; an empty whitelist rejects every approval request. Administrator-triggered turns bypass approval only when every triggerer in the batch is a verified human and in the whitelist.
- Approvals expire after 10 minutes and are one-shot; bot messages and messages with unconfirmed identity cannot grant or bypass approval.
- Attachment sending and sensitive-information sharing always go through sensitive-content checks and administrator approval, regardless of access mode.

### Enabling unrestricted mode

Administrators can explicitly enable “Unrestricted mode” in **DSH Settings → AI colleagues → Tool access**. When enabled:

- Colleagues can call standard preset, MCP / plugin, and agent-scoped tools (terminal, background jobs, subagents / Team, schedules, CUA, etc.) without per-call plugin approval.
- Lightweight hard guards remain: the DSH config / credential directory is denied, and `colleague_send_attachment` and final replies are still subject to sensitive outbound review.
- Use this mode only in trusted environments, not in groups with untrusted members.

Switching access mode stops in-flight replies for all colleagues and releases their sessions so the new mode takes effect on a new session or the next turn.

### Approvals and questions in private chats

This release does not send approval or question cards inside Feishu private chats. Private-chat requests that need approval or ask a question are not intercepted; they are handed back to DSH’s native approval / question UI.

## Data handling and privacy

By enabling the plugin you acknowledge these data flows:

- **Reading**: group and private messages, up to the latest 100 visible history messages per group, attachments needed for the current turn, group/member info, and private-chat peer names, limited by the app’s Feishu permissions.
- **Sending**: message content, context, attachments, and tool results are sent to the model provider configured in DSH for analysis; replies and attachments are sent through the Feishu API. The plugin itself sends no data to other services.
- **Local storage**: each colleague’s data lives in `DSH_HOME/integrations/colleague-agent/colleagues/<id>/state.sqlite` (default `DSH_HOME` is `~/.dsh`), including message metadata, original-text cache, summaries, structured memory, outbound records, approval and card state. App Secrets are stored only in the DSH credential store.
- **Retention**: original message text is kept for 30 days by default (`context.originalRetentionDays`, configurable 1–365). Expired bodies and full-text index entries are cleared while source metadata stays; old sources are re-verified against Feishu before use. Recalled / deleted messages invalidate related caches and memories.
- **Memory scope**: summaries are per chat / topic; structured memories default to colleague-wide (shared across the same colleague’s groups and private chats, without proactively mentioning or revealing sources). Explicit “only this chat” requests lock them to `local`; publicly shared `shared` content must be confirmed by an administrator in the console. DSH sessions themselves remain isolated per chat / topic.
- **Disable / remove / uninstall**: disabling takes the bot offline and stops receiving or replying; unfinished replies are not resumed. Removing a colleague deletes only plugin configuration and credential references, not the local database or workspace. Uninstalling the plugin does not delete data under `DSH_HOME/integrations/colleague-agent/`; delete it manually if needed.

See [SECURITY.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/SECURITY.md) for more.

## Known limitations

- **Real-environment acceptance**: live Feishu message send/receive, card rendering, QR authorization, approval buttons, CUA authorization, and real model replies must be verified in a dedicated test group against the acceptance checklist. Automated tests (`npm test`) cover config, SQLite, gateway, reply pipeline, cards, approvals, memory, workspaces, and client smoke tests, but do not replace live verification. See the [acceptance checklist](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md) for status.
- **Recovery**: design v27 batch 0 is implemented (card mapping, continuation, deduplication, etc.); full outbound resend, reaction / interactive-card recovery, and offline catch-up (v17+) remain for later versions.
- **Admin capabilities**: exporting / importing YAML config and a “clear all databases” action are not available yet; per-group memory clearing and colleague removal are provided.
- **Runtime**: the plugin runs with DSH; the bot is offline when DSH is closed or the machine sleeps. There is no standalone daemon.
- **Memory boundary**: colleague-wide cross-chat memory is by design, not full isolation; use `local` visibility or team shared knowledge for private content.
- **Unrestricted mode**: disables plugin-level approvals; enable it only in trusted environments.
- **Platform**: Feishu / Lark and official QQ bots are supported. The QQ channel does not yet support attachments, message history, reactions, threads, or card interactions; personal WeChat and other platforms are not planned yet.

## Development and testing

```sh
npm ci
npm test
npm run check:privacy
npm pack --dry-run
npm run check:ci
```

Current verified environment: DSH Desktop `0.4.0-rc.2`, Node.js `v26.14.0`. `engines` require Node.js `>=22.19` and DSH `^0.4.0-rc.2`.

The test script uses `test/test-env.mjs` to disable synchronous SQLite flushing for speed; production uses the default synchronous mode. Before releasing, run `npm ci`, `npm test`, `npm run check:privacy`, and `npm pack --dry-run` in a clean environment, then install the published package in a real DSH profile for a smoke test.

After pushing, run `npm run check:ci`: it uses an authenticated GitHub CLI to check CI for the current commit and waits for completion; on failure it prints failed logs and exits non-zero. It only checks and reports; it does not modify code or push.

See [CONTRIBUTING.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/CONTRIBUTING.md) and [RELEASING.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/RELEASING.md) for contribution and release workflows; report security issues privately as described in [SECURITY.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/SECURITY.md).

## Documentation

- [简体中文 README](https://github.com/BoilTask/dsh-colleague-agent/blob/main/README.md)
- [Requirements and boundaries](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-决策.md) (Chinese)
- [Technical design](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-技术方案.md) (Chinese)
- [Acceptance checklist](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/plan/feishu-ai-colleague/design/feishu-ai-colleague-验收清单.md) (Chinese)
- [Documentation index](https://github.com/BoilTask/dsh-colleague-agent/blob/main/docs/README.md) (Chinese)
- [Changelog](https://github.com/BoilTask/dsh-colleague-agent/blob/main/CHANGELOG.md)

## License

This project is licensed under the [MIT License](https://github.com/BoilTask/dsh-colleague-agent/blob/main/LICENSE). Third-party assets (including the loading spinner GIF) are attributed in [THIRD_PARTY_NOTICES.md](https://github.com/BoilTask/dsh-colleague-agent/blob/main/THIRD_PARTY_NOTICES.md).
