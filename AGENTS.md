# dsh-colleague-agent Agent Guide

路径均相对工作区根。

## 工作副本

| 路径 | VCS / 职责 |
| --- | --- |
| `.` | git 仓库根；DSH 插件（飞书群 AI 同事）的源码、文档与发布物，按对外开源标准维护 |

## 文档布局

| 分区 | 路径 | 放什么 |
| --- | --- | --- |
| 规则（agent 全托管区） | `docs/agent/` | 约定与不可逆决定，以及 agent 的自动任务、脚本、台账、证据 |
| 需求 | `docs/plan/` | 需求、方案、决策、实施与回退记录 |
| 待办 | `docs/issue/` | 待办、临时需求、缺陷分析 |
| 外部 | `docs/other/` | 外部来源原文，只读 |

## 授权与变更安全

**提交节奏**

- **Git 本地提交自主**：每完成一个能独立回退的单元就 commit，不必等用户开口；大改动尤其不要攒到收尾，否则中间节点回不去。`push` / tag / 发布 / deploy 一律等用户明确说。

**这些先问**

- **动手前报改动清单**：多文件改动、改配置、跑命令之前，逐项列出要改什么、影响什么，等确认再动手；单个小改动直接做。
- **新增依赖**：装新包前说一句装什么、为什么。
- **破坏性命令**：删除、重建、批量生成、`git reset --hard`、`git clean` 前先说明影响并取得确认。
- **对外发布**：发布包、改公开接口、改许可证前先确认。

## 怎么跑

本机已验证环境：DSH Desktop `0.4.0-rc.1`、Node.js `v26.14.0`；DSH 自带的 Electron Node `24.22.3` 也跑过测试。

| 目的 | 命令 | 说明 |
| --- | --- | --- |
| 安装本地开发依赖 | `npm install` | 在仓库根目录执行；不修改 DSH profile |
| 跑测试 | `npm test` | `node --test`，覆盖配置、SQLite/FTS5/迁移、事件归一化、飞书网关（含卡片/表情/卡片回调/历史消息）、扫码添加应用（新建或选择已有应用）、重复应用拒绝与权限补齐、Gate 判断、群聊/私聊回复管道与护栏、思考卡片/节流伪流式/工具步骤与回退、群内自助启用、历史补读与同聊天话题召回、工具策略分级与白名单审批、DSH 工作区解析/绑定/群覆盖与 `switch_workspace` 切换、每聊天 Agent 会话、服务编排、后台路由与 Client 入口（含自动热更新）冒烟 |
| 装进 DSH 验证 | DSH 插件页添加本目录，或 `plugin_manager` 的 `install_bundle` 指向仓库根目录 | 会改动当前 profile 的依赖和 bundle 列表；按工具返回的 `application` 判断是否已生效，提示重启时先重启 DSH |

## 文档读取

三层：本文件（每轮，≤150 行）→ 分区 `README.md`（接任务时读一次，≤100 行）→ 单份文档（只读相关小节，≤300 行）。上层只放路由；超预算就下沉一层并加索引行。

| 要做的事 | 先读 |
| --- | --- |
| 接需求、定方案、写实施记录 | `docs/plan/README.md` |
| 查待办、临时需求、缺陷 | `docs/issue/README.md` |
| 查约定、维护规则、登记索引 | `docs/agent/README.md` |
| 查外部来源原文 | `docs/other/README.md` |

## 技能

| 命中场景 | 技能 |
| --- | --- |
| 写 / 改代码 | `coding-standards` |
| 提交信息与拆分 | `commit` |
| 需求澄清与方案设计 | `requirement-analysis`、`grill-me` |
| 代码评审 | `boiltask-code-review` |
| 查 DSH 插件与运行时文档 | `dsh-doc` |

<!-- boiltask-setup: v1 | 2026-12-28 | vcs=git | docs=docs | mode=new | commit=auto -->
