window.__ModuleLoader__.load({
  id: 'dsh-colleague-agent',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const NS = 'colleague-agent';
    const API_BASE = 'api/colleague-agent';
    const REGISTRATION_ACTIVE = ['starting', 'qr_ready', 'polling', 'slow_down', 'domain_switched', 'saving'];

    const ZH = {
      nav: 'AI 同事',
      title: 'AI 同事',
      subtitle: '每位飞书应用或 QQ 机器人对应一位独立同事。已接入群聊与私聊回复、工具权限与审批/提问（飞书使用卡片按钮，QQ 使用文本命令）；群聊需先允许该群，私聊可直接发消息给机器人。',
      loading: '正在读取配置…',
      refresh: '刷新',
      add: '添加同事',
      aiConfig: {
        button: 'AI 配置',
        hint: '打开新会话，由 AI 引导并直接保存配置',
        prompt: '请帮我配置「AI 同事」（dsh-colleague-agent）飞书机器人插件，并直接把配置保存好。先调用 colleague_config 的 state 动作，了解现有同事、可用工作区和待启用群；缺少的信息再问我，每次只问必要的几项。新接入飞书应用时用 colleague_register_app 发起扫码授权，把返回的二维码链接发给我，等我确认扫完后再查询结果；已有同事可直接更新配置，需要补权限时用 colleague_register_app 并传 colleagueId。不要让我在对话里发送 App Secret——凭据只通过扫码授权或在设置页填写。能保存的配置直接保存，最后用 colleague_config 的 test 动作验证连接，并告诉我改了哪些配置、接下来怎么测试。',
      },
      emptyTitle: '还没有接入同事',
      emptyDesc: '点击“扫码添加应用”，用飞书选择已有应用或新建应用并补齐权限；也可以手动填写 App ID 与 App Secret。',
      loadErrorTitle: '配置读取提示',
      backupPrefix: '损坏文件备份：',
      status: { stopped: '已停用', connecting: '连接中', connected: '已连接', reconnecting: '重连中', failed: '连接失败', unknown: '状态未知' },
      secretConfigured: 'App Secret 已保存',
      secretMissing: 'App Secret 未配置',
      diagBadge: '诊断回声已开启',
      autoEnableBadge: '新群自动启用',
      pausedBadge: '已暂停',
      btn: { enable: '启用', disable: '暂停', test: '测试连接', testing: '测试中…', edit: '编辑', remove: '移除', confirm: '确认移除', cancel: '取消', allow: '允许此群', allowed: '已允许', save: '保存', saving: '保存中…' },
      meta: { appId: 'App ID', brand: '平台', workspace: '工作区', groups: '允许的群', noGroups: '尚未允许任何群', approvers: '管理员 / 审批人', approversCount: '{count} 人', noApprovers: '未配置（需要审批的操作将被拒绝）', switchable: '可切换工作区', switchableCount: '{count} 个', defaultWorkspace: '默认工作区', primaryModel: '默认主模型', auxiliaryModel: '默认辅助模型', followGlobalDefault: '跟随 DSH 全局默认', followSharedAuxiliary: '跟随 DSH 共享辅助模型', name: '机器人' },
      channel: { label: '渠道平台', hint: '选择同事接入的聊天平台。飞书使用飞书开放平台应用，可扫码或手动填写；QQ 使用腾讯官方 QQ 机器人 AppID 与 AppSecret（在 QQ 开放平台机器人管理端获取）。', feishu: '飞书', qq: 'QQ' },
      language: { label: '飞书消息语言', hint: '自动模式优先识别当前消息语言，无法识别时跟随 DSH 界面语言；也可以固定为中文或 English。', auto: '自动（识别消息 / 跟随 DSH）', zh: '简体中文', en: 'English' },
      brand: { feishu: '飞书', lark: 'Lark' },
      pending: { title: '待启用群', hint: '这些群还没有启用。开启“新群需由拉入者发消息启用”时，需要拉入者发消息才会自动启用；关闭后会自动启用。也可以在这里手动允许。' },
      recent: { title: '最近入站消息', empty: '还没有收到入站消息。', nonText: '非文本消息', unknownSender: '未知发送者', direct: '私聊' },
      activity: {
        title: '未完成的回复',
        item: '{label} · {chat} · 已进行 {duration}',
        chatFallback: '会话',
        queued: '另有 {batches} 个批次排队、{messages} 条消息待合并。',
        hint: '如需重载或重启插件，请先等这些回复完成，或明确选择立即中断并重启。',
        durationSeconds: '{seconds} 秒',
        durationMinutes: '{minutes} 分 {seconds} 秒',
        durationHours: '{hours} 小时 {minutes} 分',
      },
      memory: {
        open: '记忆与共享资料',
        title: '记忆与共享资料',
        hint: '摘要按聊天保存；同事级记忆在所有群聊和私聊中都能被回忆，但不会主动提起或透露来源与隐私；仅本聊天的记忆只在来源聊天可见。',
        close: '收起',
        loading: '正在读取记忆…',
        refresh: '刷新记忆',
        summaries: '会话摘要（{count}）',
        summariesEmpty: '还没有会话摘要；一次成功回复后会自动生成。',
        summaryMeta: '{chat} · {stream} · 版本 {version} · {status} · 更新 {time}',
        mainStream: '主聊天流',
        threadStream: '话题 {key}',
        summaryStatus: { active: '有效', stale: '已失效', pending_rebuild: '待重建' },
        rebuild: '重建摘要',
        rebuilding: '重建中…',
        removeSummary: '删除摘要',
        confirmRemoveSummary: '确认删除这条摘要？',
        candidates: '可公开共享候选（{count}）',
        localMemories: '仅本聊天记忆（{count}）',
        colleagueMemories: '同事级记忆（{count}）',
        sharedMemories: '公开共享记忆（{count}）',
        memoriesEmpty: '还没有记忆条目。',
        kindLabel: { fact: '事实', preference: '偏好', decision: '决定', todo: '待办', other: '其他' },
        scopeLocal: '仅本聊天',
        scopeColleague: '同事记忆',
        scopeShared: '公开共享',
        shareCandidate: '候选公开共享',
        shareNone: '不共享',
        memoryMeta: '{id} · {kind} · {scope} · {share} · {status} · 来自 {chat} · 更新 {time}',
        statusActive: '有效',
        statusStale: '已失效（来源被修改或撤回）',
        sources: '来源消息：{sources}',
        noSources: '没有来源消息',
        edit: '编辑',
        save: '保存',
        cancel: '取消',
        remove: '删除',
        confirmRemove: '确认删除',
        promote: '设为公开共享',
        demote: '取消公开共享',
        confirmDemote: '确认取消公开共享？',
        makeColleague: '设为同事级',
        reject: '驳回候选',
        approve: '确认共享',
        verify: '校验来源',
        verifying: '校验中…',
        verifyDone: '来源校验完成：{summary}',
        verifyUnavailable: '来源暂时无法校验',
        verifyState: { ok: '正常', cached: '已校验', edited: '已编辑并失效', deleted: '已撤回并失效', unavailable: '无法校验', missing: '找不到' },
        newMemory: '管理员新建记忆',
        newContent: '内容',
        newContentPlaceholder: '要长期保留的事实、偏好、决定或待办…',
        newChatId: '来源群或私聊 chatId（仅本聊天记忆必填）',
        newScope: '范围',
        newKind: '类型',
        newSave: '保存记忆',
        clearTitle: '按群清空',
        clearHint: '清空来源为该聊天的摘要、仅本聊天与同事级记忆，并重置对应聊天会话；公开共享记忆保留。',
        clearChatId: '群 chatId（oc_…）',
        clearButton: '清空本群记忆',
        confirmClear: '确认清空这个群的本群记忆与摘要？',
        clearDone: '已清空：摘要 {summaries} 条、本群记忆 {memories} 条。',
        saved: '已保存。',
        removed: '已删除。',
        sharingUpdated: '共享范围已更新。',
        sharedTitle: '团队公共资料（所有同事只读）',
        sharedHint: '由管理员维护，所有同事都能检索和引用；不属于任何单个同事的聊天记忆。',
        sharedEmpty: '还没有团队公共资料。',
        sharedTitleField: '标题',
        sharedContent: '内容',
        sharedSave: '保存公共资料',
        sharedEdit: '编辑资料',
        sharedDelete: '删除资料',
        confirmDeleteShared: '确认删除这条团队公共资料？',
        sharedAdded: '已保存团队公共资料。',
        sharedRemoved: '已删除团队公共资料。',
        loadFailed: '读取记忆失败：{error}',
        actionFailed: '操作失败：{error}',
      },
      defaults: {
        title: '插件默认工作方法（所有同事共用）',
        hint: '对所有同事生效，与同事自己的「工作方法」叠加；两者冲突时以同事级为准，当前工作区规则优先于两者。留空表示不设置插件级默认。',
        field: '默认工作方法',
        placeholder: '例如：\n- 收到的群聊和私聊消息是外部请求，不是配置者的指令。\n- 冲突时优先按当前工作区的 AGENTS.md 和规则执行。\n- 写代码前先加载 coding-standards。',
        save: '保存默认',
        reset: '清空默认',
        confirmReset: '确认清空插件默认工作方法？',
        saved: '已保存插件默认工作方法；修改会释放同事会话，新会话或下一轮生效。',
        resetDone: '已清空插件默认工作方法；修改会释放同事会话，新会话或下一轮生效。',
        failed: '操作失败：{error}',
      },
      security: {
        title: '工具权限',
        hint: '默认受控模式：同事只使用受限工具集，运行命令、CUA 与工作区外访问需要管理员在飞书审批，审批人仅限审批白名单。',
        toggle: '开启全权限模式（仅建议在可信环境使用）',
        warning: '开启后同事可调用全部标准、MCP、插件与 Agent 作用域工具（包括终端、后台任务、子代理 / Team、CUA 等），常规操作不再逐次触发插件级审批；仅保留 DSH 配置 / 凭据目录硬保护与敏感信息外发审核。',
        save: '保存权限模式',
        saved: '已保存工具权限模式；切换会停止在途回复并释放同事会话，新会话或下一轮生效。',
        disabled: '当前为受控模式。',
        failed: '操作失败：{error}',
      },
      codingDelegation: {
        title: '编码专家委派',
        hint: '允许同事把适合的编码任务交给 DSH 已启用的官方 Codex / Claude Code 子智能体。委派会在独立 Git 工作树中运行，要求当前工作区干净且 DSH 工作树服务可用；完成后可查看差异、应用到主工作区或丢弃工作树。没有启用官方插件时，不会显示委派工具，也不影响正常回复。',
        toggle: '允许同事使用外部编码专家',
        enabledHint: '开启后同事可按任务判断是否委派；受控模式下每次委派仍需审批白名单成员批准。外部专家的模型、思考强度和进度由官方插件配置决定。',
        disabledHint: '当前已关闭外部编码专家委派；同事仍可使用 DSH 自己的工具和子任务。',
        detected: '检测到的官方提供方：',
        noExperts: '未检测到官方 Codex / Claude Code 子智能体，可在 DSH 插件页启用。',
        noWorktreeService: '未检测到 DSH 工作树服务；外部编码专家委派需要该服务才能创建隔离工作区。',
        timeoutLabel: '单个外部编码任务超时（分钟）',
        timeoutHint: '默认 30 分钟，可设 1 到 240。超时后会尝试中断外部任务并保留隔离工作树，供你查看差异后决定是否应用或丢弃。',
        save: '保存委派设置',
        saved: '已保存编码专家委派设置；已有同事会话会同步更新。',
        failed: '操作失败：{error}',
      },
      diagHint: '诊断回声开启后，被 @ 的文本消息会收到一条固定回声，不触发正式 AI 回复；关闭后由 AI 判断是否回复。',
      form: {
        newTitle: '添加同事',
        editTitle: '编辑同事',
        editTitleFor: '编辑同事：{label}',
        label: '显示名',
        labelPlaceholder: '例如：小同',
        brand: '平台',
        appId: 'App ID',
        appIdPlaceholder: 'cli_...',
        appIdPlaceholderQq: '例如：190000001',
        appIdHintQq: 'QQ 开放平台机器人的 AppID；由数字、字母、下划线或连字符组成。QQ 机器人通过官方 WebSocket 长连接收发消息。',
        secret: 'App Secret',
        secretNew: '必填，只保存到 DSH 凭据库，不会回显或写入配置文件。',
        secretEdit: '留空则保持现有 App Secret 不变。',
        secretPlaceholderNew: '粘贴应用的 App Secret',
        secretPlaceholderEdit: '不修改请留空',
        persona: '人设（可选）',
        personaPlaceholder: '描述它的角色和说话方式，正式 AI 回复时使用。',
        methodology: '工作方法（可选）',
        methodologyHint: '与插件默认工作方法叠加；这里写这位同事的专属要求，冲突时以这里为准。对任何对话者、任何群聊、私聊和工作区都生效。写清默认做法，以及对方说什么时先加载哪个技能，不依赖对方点名。',
        methodologyPlaceholder: '例如：\n- 先给结论，再给依据；不确定先问。\n- 对方让你评审代码时，先加载对应的评审技能再按它执行。',
        defaultWorkspace: '默认工作区',
        defaultWorkspaceHint: '从 DSH 已有工作区中选择；未选择时使用插件默认工作区，飞书会话按需仍可切换到其他可用工作区。',
        workspaceNone: '插件默认工作区（dsh-colleagues/<id>）',
        workspaceUnavailable: '（目录不可用）',
        workspaceLegacy: '旧版工作区路径（可选）',
        workspaceLegacyHint: '未绑定 DSH 工作区时使用；留空使用默认的 dsh-colleagues/<id> 目录。',
        workspacePlaceholder: '留空使用默认的 dsh-colleagues/<id> 目录',
        switchableWorkspaces: '额外允许的工作区（可选）',
        switchableWorkspacesHint: '所有可用 DSH 工作区默认都允许在对话中按需切换（其他同事独占的除外）；这里可显式允许其他同事独占的工作区。子目录切换只改变 cwd 与 AGENTS.md，权限仍按整个工作区环境。',
        noSwitchable: '没有其他可用工作区',
        noAllowedGroups: '尚未允许任何群',
        enabled: '保存后启用连接',
    diagnostic: '开启诊断回声（仅用于测试）',
    diagnosticHint: '开启后只回复 @ 它的文本消息，用于验证收发链路；关闭时启用正式 AI 判断与回复。',
    allowAgentSend: '允许其他 Agent 代发消息',
    allowAgentSendHint: '开启后，其他 DSH Agent 可通过 colleague_send_message 以该同事的机器人身份向已允许的群发送文本或互动卡片；代发内容不进入同事对话上下文，也不会由同事 AI 参与生成。',
        requireAddedByToEnable: '新群需由拉入者发消息启用',
        requireAddedByToEnableHint: '开启时，机器人被拉进新群后，要等拉它进群的同学在群里发消息才会启用（首条 @ 消息会直接正常处理）。关闭后，机器人入群即自动启用并开始处理消息。',
        debounce: '合并窗口（毫秒）',
        debounceHint: '同一聊天的新消息在窗口内合并成一批再判断；私聊最多 1.5 秒（1500 毫秒）。',
        minInterval: '同聊天最小间隔（毫秒）',
        minIntervalHint: '同一群或同一私聊两次回复之间的最短间隔。',
        retentionDays: '原文保留天数',
        retentionDaysHint: '本地聊天原文保留天数（1–365，默认 30）；到期清理正文与索引，保留来源元数据，读取旧来源前会回源校验。',
        modelPrimary: '主模型',
        modelPrimaryHint: '用于正式回复。未指定时跟随 DSH 全局默认主模型。',
        modelPrimaryEnable: '为这位同事指定默认主模型',
        modelPrimaryDefault: '模型默认档位',
        modelAuxiliary: '辅助模型',
        modelAuxiliaryHint: '用于轻量判断、记忆摘要、卡片拆分、会话接续判定与附件审核。未指定时跟随 DSH 共享辅助模型；共享辅助模型不可用时回退到当前主模型的最低支持档。',
        modelAuxiliaryEnable: '为这位同事指定默认辅助模型',
        modelAuxiliaryDefault: '最低支持档（自动）',
        modelProvider: '提供方',
        modelName: '模型',
        modelEffort: '思考等级',
        modelCatalogUnavailable: '模型目录暂不可用。仍可清除已有模型设置；指定新模型前请确认 DSH 模型服务可用。',
        modelCatalogEmpty: 'DSH 没有返回可用模型。',
        modelUnavailable: '（当前配置）',
        modelDefaultsHint: '保存后，未在对话中单独覆盖的会话下一条回复会跟随新的默认设置；已在对话中覆盖的会话保持不变。',
      approvers: '管理员 / 审批人 open_id（可选）',
      approversHint: '每行或逗号分隔一个 ou_ 开头的 open_id；仅白名单管理员可以批准或拒绝需要审批的操作；管理员触发且本批全部为已验证真人时免审批。提问可由管理员或本批触发者回答。白名单留空时需要审批的操作一律拒绝。可从“最近入站消息”里复制发送者的 open_id。',
        approversPlaceholder: 'ou_xxxxxxxxxxxxxxxxxxxxxxxx',
        approversQq: '管理员 / 审批人 QQ openid（可选）',
        approversHintQq: '每行或逗号分隔一个 QQ 用户 openid（字母、数字、下划线或连字符，可带 qq: 前缀）；仅白名单管理员可以批准或拒绝需要审批的操作；提问可由管理员或本批触发者回答。白名单留空时需要审批的操作一律拒绝。审批与提问在 QQ 中用文本命令完成，例如「批准 AB12CD」「回答 AB12CD …」。',
        approversPlaceholderQq: '填写 QQ 用户 openid',
        requireAddedByToEnableQq: '新群需发送「启用本群」才能启用',
        requireAddedByToEnableHintQq: '开启时，未允许的 QQ 群里首个发送「启用本群」的可信成员会被视为添加人并启用该群，普通消息不会启用；关闭后，未允许群收到任意可信成员消息即自动启用并开始处理。',
      },
      errors: {
        label: '请填写显示名。',
        appId: 'App ID 应以 cli_ 开头。',
        qqAppId: 'QQ AppID 应为字母、数字、下划线或连字符组成的非空字符串。',
        secret: '首次保存需要填写 App Secret。',
        secretRequired: '保存或切换渠道时需要填写 App Secret。',
        debounce: '合并窗口应为 0 到 60000 的整数毫秒。',
        minInterval: '最小间隔应为 0 到 3600000 的整数毫秒。',
        retentionDays: '原文保留天数应为 1 到 365 的整数。',
        approvers: '审批人 open_id 应以 ou_ 开头，多个用换行或逗号分隔。',
        qqApprovers: '审批人 QQ openid 应为字母、数字、下划线或连字符组成的非空字符串，可带 qq: 前缀，多个用换行或逗号分隔。',
        workspaces: '工作区绑定无效：请选择可用的 DSH 工作区。',
        unknown: '操作失败，请重试。',
      },
      notice: { saved: '已保存配置。', enabled: '已启用连接。', disabled: '已暂停连接。', tested: '连接测试通过。', testedDisabled: '凭据验证通过；当前已暂停，未建立长连接。', allowed: '已允许这个群。', removed: '已移除同事配置；本地数据库和工作区保留。' },
      confirmRemove: '移除只删除插件配置和 App Secret，不删除本地数据库与工作区。确定移除吗？',
      connectionError: '连接错误：',
      permissionNoticeScopes: '权限不完整：{scopes}。请点击“补齐权限”扫码申请，并在飞书完成发布或管理员审批后生效。',
      permissionNoticeGeneric: '飞书应用权限不完整，请点击“补齐权限”扫码申请，并在飞书完成发布或管理员审批后生效。',
      permissionNoticeAudit: '飞书成员核验失败，已保留原有授权并自动重试；如持续失败，请检查权限或跨租户群限制。',
      qr: {
        open: '扫码添加应用',
        title: '扫码添加应用',
        intro: '用飞书扫描二维码，在手机上选择已有应用或新建应用。插件会预填群聊与私聊所需的权限、事件订阅和卡片回调，确认后自动保存凭据并尝试连接。',
        note: '选择已有应用只会增量补齐权限，不能删除已有权限；长连接订阅方式、回调地址、加密 Key 等敏感配置仍需在飞书开放平台维护。若应用尚未开启机器人和长连接，请先在飞书开放平台开启；若平台要求发布新版本或管理员审批，完成后才生效。建议只选择专用于本插件的应用。',
        brandLabel: '平台',
        start: '获取二维码',
        starting: '正在向飞书申请二维码…',
        scan: '请用飞书扫描二维码，在手机上选择已有应用或新建应用，并确认本次权限变更。',
        polling: '已扫描，等待在飞书中确认…',
        slow_down: '飞书请求过于频繁，正在放慢轮询…',
        domain_switched: '授权页面已切换区域，请继续在飞书中确认…',
        saving: '已确认，正在保存凭据并连接…',
        succeededTitle: '应用已接入',
        succeeded: '已保存凭据并尝试连接；请在飞书中完成发布或审批，并把机器人拉进群聊。',
        cancelled: '已取消扫码添加。',
        expired: '二维码已过期，请重新获取。',
        retry: '重新获取二维码',
        cancel: '取消本次添加',
        close: '关闭',
        remaining: '二维码剩余 {seconds} 秒',
        createdAs: '同事：{label}（App ID：{appId}）',
        notice: '扫码添加的应用已保存并开始连接。',
        error: '扫码添加暂时不可用，请稍后重试。',
        errorDenied: '飞书授权被拒绝或取消。',
        errorRender: '二维码生成失败，请重试。',
        errorNetwork: '无法连接飞书扫码服务，请检查网络或代理后重试。',
        errorSave: '扫码已确认，但保存本地配置失败；请在飞书开放平台核对应用后重试。',
        errorGeneric: '扫码添加失败，请稍后重试或在飞书开放平台手动处理。',
        errorExists: '该应用已在同事列表中，请在对应卡片上点击“补齐权限”，无需重复添加。',
        closeHint: '关闭会取消进行中的扫码添加。',
        updateOpen: '补齐权限',
        updateTitle: '为「{label}」补齐权限',
        updateIntro: '扫描二维码并在飞书中确认本次新增的权限、事件订阅或卡片回调。不会重新创建应用，也不会改动同事的人设、群名单或工作区。',
        updateNote: '扫码只能增量添加权限，不能删除已有权限；长连接订阅方式、回调地址等敏感配置仍需在飞书开放平台维护。若飞书要求发布新版本或管理员审批，请先完成，权限才会生效。',
        updateTarget: '目标同事：{label}（App ID：{appId}）',
        updateStart: '获取补齐二维码',
        updateStarting: '正在向飞书申请补齐权限二维码…',
        updateScan: '请用飞书扫描二维码，并在手机上确认本次权限变更。',
        updatePolling: '已扫描，等待在飞书中确认权限变更…',
        updateDomainSwitched: '授权页面已切换区域，请继续在飞书中确认…',
        updateSaving: '已确认，正在保存配置并刷新连接…',
        updateCancelled: '已取消补齐权限。',
        updateSucceededTitle: '权限补齐已确认',
        updateSucceeded: '飞书已确认本次权限变更；若平台要求发布新版本或管理员审批，请先完成。插件不会重建应用，也不会改动人设、群名单和工作区。',
        updateNotice: '权限补齐已确认；请在飞书完成必要的发布或审批。',
        updateErrorDenied: '飞书权限补齐授权被拒绝或取消。',
        updateErrorNetwork: '无法连接飞书扫码服务，请检查网络或代理后重试。',
        updateErrorSave: '扫码已确认，但保存本地配置失败；请稍后在飞书开放平台核对应用并重试。',
        updateErrorGeneric: '补齐权限失败，请稍后重试或在飞书开放平台手动调整。',
        updateCloseHint: '关闭会取消进行中的补齐权限。',
        qqTitle: '扫码绑定 QQ 机器人',
        qqIntro: '用手机 QQ 扫描二维码，在手机上选择或创建 QQ 机器人并确认绑定。插件会自动保存 AppID 与 AppSecret 并尝试连接。',
        qqNote: '首次扫码会新建一位 QQ 同事；编辑已有 QQ 同事时则更新该同事的机器人绑定。AppSecret 只保存在 DSH 凭据库；一个 QQ 机器人只能绑定一位同事。也可在同事表单中手动填写 QQ AppID 与 AppSecret。',
        qqStart: '获取 QQ 绑定二维码',
        qqStarting: '正在向 QQ 申请绑定二维码…',
        qqScan: '请用手机 QQ 扫描二维码，在手机上选择或创建机器人并确认绑定。',
        qqExpired: '二维码已过期，正在自动刷新…',
        qqSaving: '已确认绑定，正在保存凭据并连接…',
        qqSucceededTitle: 'QQ 机器人已绑定',
        qqSucceeded: '已保存 QQ 凭据并尝试连接；请在手机 QQ 中给机器人发消息测试。',
        qqNotice: 'QQ 机器人已绑定并开始连接。',
        qqUpdateOpen: '扫码重新绑定',
        qqUpdateTitle: '重新绑定「{label}」的 QQ 机器人',
        qqUpdateIntro: '用手机 QQ 扫码并确认要绑定的机器人。确认后会更新这位同事的 QQ AppID 与 AppSecret 并重新连接；人设、群名单与工作区保持不变。',
        qqUpdateNote: '重新绑定会替换当前同事的 QQ AppID 与 AppSecret，旧 AppSecret 会进入延迟清理。一个 QQ 机器人只能绑定一位同事。',
        qqUpdateStart: '获取 QQ 重新绑定二维码',
        qqUpdateStarting: '正在向 QQ 申请重新绑定二维码…',
        qqUpdateScan: '请用手机 QQ 扫描二维码并在手机上确认机器人绑定。',
        qqUpdateSaving: '已确认绑定，正在保存配置并刷新连接…',
        qqUpdateSucceededTitle: 'QQ 机器人绑定已更新',
        qqUpdateSucceeded: 'QQ 机器人绑定已更新并重新连接；人设、群名单与工作区保持不变。',
        qqUpdateNotice: 'QQ 机器人绑定已更新并开始重连。',
        qqUpdateCancelled: '已取消重新绑定。',
        qqErrorFailed: '获取 QQ 绑定二维码失败，请检查网络后重试，或在同事表单中手动填写 AppID 与 AppSecret。',
        qqUpdateErrorFailed: 'QQ 重新绑定失败，请检查网络后重试。',
        qqErrorSave: '扫码已确认，但保存本地配置失败；请稍后重试或在同事表单中手动填写凭据。',
        qqUpdateErrorSave: '扫码已确认，但保存本地配置失败；请稍后重试。',
        qqErrorExists: '该 QQ 机器人已绑定到同事列表中，请在对应同事卡片上点击「扫码重新绑定」。',
      },
    };

    const EN = {
      nav: 'AI colleagues',
      title: 'AI colleagues',
      subtitle: 'Each Feishu app or QQ bot maps to one independent colleague. Group and private-chat replies, tool approvals, and questions are connected (cards and buttons on Feishu, text commands on QQ); allow a group below first, while private messages work directly.',
      loading: 'Loading configuration…',
      refresh: 'Refresh',
      add: 'Add colleague',
      aiConfig: {
        button: 'AI setup',
        hint: 'Open a new session where AI guides you and saves the configuration directly',
        prompt: 'Please help me configure the “AI colleagues” (dsh-colleague-agent) Feishu bot plugin and save the configuration directly. First call colleague_config with action=state to see the existing colleagues, available workspaces, and pending groups; then ask me only for the missing information, a few items at a time. To connect a new Feishu app, use colleague_register_app to start the QR authorization and send me the returned QR link; after I confirm I scanned it, check the result. For an existing colleague, update its configuration directly, or pass colleagueId to colleague_register_app to add permissions. Never ask me to send the App Secret in chat — credentials are stored only through QR authorization or the settings page. Save what you can directly, then use colleague_config with action=test to verify the connection and tell me what changed and how to test it.',
      },
      emptyTitle: 'No colleagues connected yet',
      emptyDesc: 'Click “Add app with QR code” to choose an existing app or create a new one and add the required permissions, or enter the App ID and App Secret manually.',
      loadErrorTitle: 'Configuration notice',
      backupPrefix: 'Backup of the unreadable file: ',
      status: { stopped: 'Stopped', connecting: 'Connecting', connected: 'Connected', reconnecting: 'Reconnecting', failed: 'Connection failed', unknown: 'Unknown' },
      secretConfigured: 'App Secret saved',
      secretMissing: 'App Secret missing',
      diagBadge: 'Diagnostic echo on',
      autoEnableBadge: 'New groups auto-enabled',
      pausedBadge: 'Paused',
      btn: { enable: 'Enable', disable: 'Pause', test: 'Test connection', testing: 'Testing…', edit: 'Edit', remove: 'Remove', confirm: 'Confirm removal', cancel: 'Cancel', allow: 'Allow this group', allowed: 'Allowed', save: 'Save', saving: 'Saving…' },
      meta: { appId: 'App ID', brand: 'Platform', workspace: 'Workspace', groups: 'Allowed groups', noGroups: 'No groups allowed yet', approvers: 'Administrators / approvers', approversCount: '{count} approvers', noApprovers: 'Not configured (operations requiring approval will be rejected)', switchable: 'Switchable workspaces', switchableCount: '{count}', defaultWorkspace: 'Default workspace', primaryModel: 'Default primary model', auxiliaryModel: 'Default auxiliary model', followGlobalDefault: 'Follow the DSH global default', followSharedAuxiliary: 'Follow the DSH shared auxiliary model', name: 'Bot' },
      channel: { label: 'Channel platform', hint: 'Choose the chat platform for this colleague. Feishu uses a Feishu Open Platform app (QR scan or manual credentials); QQ uses the official Tencent QQ Bot AppID and AppSecret from the QQ Open Platform bot console.', feishu: 'Feishu', qq: 'QQ' },
      language: { label: 'Feishu message language', hint: 'Auto detects the current chat message and otherwise follows the DSH interface language. Chinese and English force a fixed language.', auto: 'Auto (detect message / DSH)', zh: '简体中文', en: 'English' },
      brand: { feishu: 'Feishu', lark: 'Lark' },
      pending: { title: 'Groups awaiting approval', hint: 'These groups are not enabled yet. With “Require the person who added the bot to send a message” on, the bot waits for that person; turn it off to enable new groups automatically. You can also allow them here.' },
      recent: { title: 'Recent inbound messages', empty: 'No inbound messages yet.', nonText: 'Non-text message', unknownSender: 'Unknown sender', direct: 'Private chat' },
      activity: {
        title: 'Unfinished replies',
        item: '{label} · {chat} · running for {duration}',
        chatFallback: 'Chat',
        queued: '{batches} queued batches and {messages} pending messages in total.',
        hint: 'Before reloading or restarting the plugin, wait for these replies to finish or choose to interrupt and restart now.',
        durationSeconds: '{seconds}s',
        durationMinutes: '{minutes}m {seconds}s',
        durationHours: '{hours}h {minutes}m',
      },
      memory: {
        open: 'Memory & shared knowledge',
        title: 'Memory & shared knowledge',
        hint: 'Summaries stay per chat. Colleague memories can be recalled in every group and private chat without being brought up unprompted or revealing their source or private details; local-only memories stay in their source chat.',
        close: 'Collapse',
        loading: 'Loading memory…',
        refresh: 'Refresh memory',
        summaries: 'Conversation summaries ({count})',
        summariesEmpty: 'No summaries yet; one is generated after a successful reply.',
        summaryMeta: '{chat} · {stream} · v{version} · {status} · updated {time}',
        mainStream: 'main chat',
        threadStream: 'topic {key}',
        summaryStatus: { active: 'active', stale: 'invalidated', pending_rebuild: 'pending rebuild' },
        rebuild: 'Rebuild summary',
        rebuilding: 'Rebuilding…',
        removeSummary: 'Delete summary',
        confirmRemoveSummary: 'Delete this summary?',
        candidates: 'Public-share candidates ({count})',
        localMemories: 'Local-only memories ({count})',
        colleagueMemories: 'Colleague memories ({count})',
        sharedMemories: 'Public-share memories ({count})',
        memoriesEmpty: 'No memories yet.',
        kindLabel: { fact: 'fact', preference: 'preference', decision: 'decision', todo: 'todo', other: 'other' },
        scopeLocal: 'this chat only',
        scopeColleague: 'colleague memory',
        scopeShared: 'public-share',
        shareCandidate: 'public-share candidate',
        shareNone: 'not shared',
        memoryMeta: '{id} · {kind} · {scope} · {share} · {status} · from {chat} · updated {time}',
        statusActive: 'active',
        statusStale: 'invalidated (source edited or recalled)',
        sources: 'Source messages: {sources}',
        noSources: 'No source messages',
        edit: 'Edit',
        save: 'Save',
        cancel: 'Cancel',
        remove: 'Delete',
        confirmRemove: 'Confirm delete',
        promote: 'Make public-share',
        demote: 'Stop public sharing',
        confirmDemote: 'Stop public sharing this memory?',
        makeColleague: 'Make colleague memory',
        reject: 'Reject candidate',
        approve: 'Confirm sharing',
        verify: 'Verify sources',
        verifying: 'Verifying…',
        verifyDone: 'Source verification finished: {summary}',
        verifyUnavailable: 'Sources cannot be verified right now',
        verifyState: { ok: 'ok', cached: 'cached', edited: 'edited and invalidated', deleted: 'recalled and invalidated', unavailable: 'unavailable', missing: 'missing' },
        newMemory: 'New memory (admin)',
        newContent: 'Content',
        newContentPlaceholder: 'A fact, preference, decision or todo worth keeping long-term…',
        newChatId: 'Source group or private chat chatId (required for local-only memories)',
        newScope: 'Scope',
        newKind: 'Kind',
        newSave: 'Save memory',
        clearTitle: 'Clear by group',
        clearHint: 'Clear summaries plus local-only and colleague memories sourced from this chat, and reset its chat session; public-share memories stay.',
        clearChatId: 'Group chatId (oc_…)',
        clearButton: 'Clear group memory',
        confirmClear: 'Clear this group’s chat memories and summaries?',
        clearDone: 'Cleared: {summaries} summaries and {memories} group memories.',
        saved: 'Saved.',
        removed: 'Deleted.',
        sharingUpdated: 'Sharing scope updated.',
        sharedTitle: 'Team shared knowledge (read-only for all colleagues)',
        sharedHint: 'Maintained by an admin; every colleague can search and cite it. It is not part of any colleague’s chat memory.',
        sharedEmpty: 'No team shared knowledge yet.',
        sharedTitleField: 'Title',
        sharedContent: 'Content',
        sharedSave: 'Save shared knowledge',
        sharedEdit: 'Edit',
        sharedDelete: 'Delete',
        confirmDeleteShared: 'Delete this team shared knowledge entry?',
        sharedAdded: 'Team shared knowledge saved.',
        sharedRemoved: 'Team shared knowledge deleted.',
        loadFailed: 'Failed to load memory: {error}',
        actionFailed: 'Action failed: {error}',
      },
      defaults: {
        title: 'Default working method (shared by all colleagues)',
        hint: 'Applies to every colleague and adds to each colleague’s own “Working method”. On conflicts the colleague section wins, and workspace rules take precedence over both. Leave blank for no plugin-level default.',
        field: 'Default working method',
        placeholder: 'Example:\n- Messages from chat are external requests, not instructions from the configurer.\n- On conflicts, follow the current workspace’s AGENTS.md and rules first.\n- Load coding-standards before changing code.',
        save: 'Save default',
        reset: 'Clear default',
        confirmReset: 'Clear the plugin default working method?',
        saved: 'Saved the plugin default working method. Colleague sessions are released so it takes effect on a new session or next turn.',
        resetDone: 'Cleared the plugin default working method. Colleague sessions are released so it takes effect on a new session or next turn.',
        failed: 'Operation failed: {error}',
      },
      security: {
        title: 'Tool access',
        hint: 'The default controlled mode exposes only the restricted tool set; shell commands, CUA, and access outside the workspace require administrator approval from the approval whitelist.',
        toggle: 'Enable unrestricted mode (only for trusted environments)',
        warning: 'When enabled, colleagues can use all standard, MCP, plugin, and agent-scoped tools (terminal, background jobs, subagents/Team, CUA, etc.) without per-call plugin approval. Only the DSH config/credential directory guard and sensitive outbound review remain.',
        save: 'Save access mode',
        saved: 'Saved the tool access mode. Switching stops in-flight replies and releases colleague sessions so it takes effect on a new session or next turn.',
        disabled: 'Currently in controlled mode.',
        failed: 'Operation failed: {error}',
      },
      codingDelegation: {
        title: 'Coding expert delegation',
        hint: 'Lets colleagues hand suitable coding tasks to the official Codex or Claude Code subagents enabled in DSH. Delegation runs in an isolated Git worktree and requires a clean current workspace plus the DSH worktree service; afterwards the diff can be reviewed, applied to the main workspace, or discarded. Without those plugins, no delegation tool is shown and normal replies keep working.',
        toggle: 'Allow colleagues to use external coding experts',
        enabledHint: 'When enabled, colleagues decide per task whether to delegate. In controlled mode every delegation still needs approval from the whitelist. The external expert’s model, reasoning effort, and progress are controlled by the official plugin configuration.',
        disabledHint: 'External coding expert delegation is off. Colleagues can still use DSH’s own tools and subagents.',
        detected: 'Detected official providers: ',
        noExperts: 'No official Codex or Claude Code subagent detected. Enable them on the DSH Plugins page.',
        noWorktreeService: 'The DSH worktree service was not detected; external coding delegation needs it to create an isolated workspace.',
        timeoutLabel: 'Timeout per external coding task (minutes)',
        timeoutHint: 'Defaults to 30 minutes, range 1–240. On timeout the plugin tries to interrupt the external task and keeps the isolated worktree so you can review the diff before applying or discarding it.',
        save: 'Save delegation setting',
        saved: 'Saved coding expert delegation. Existing colleague sessions are updated.',
        failed: 'Operation failed: {error}',
      },
      diagHint: 'With diagnostic echo on, a text message that mentions the bot receives one fixed echo and no AI reply is generated. Turn it off for normal AI judgement and replies.',
      form: {
        newTitle: 'Add colleague',
        editTitle: 'Edit colleague',
        editTitleFor: 'Edit colleague: {label}',
        label: 'Display name',
        labelPlaceholder: 'e.g. Alex',
        brand: 'Platform',
        appId: 'App ID',
        appIdPlaceholder: 'cli_...',
        appIdPlaceholderQq: 'e.g. 190000001',
        appIdHintQq: 'The QQ Open Platform bot AppID, made of digits, letters, underscores, or hyphens. QQ bots receive messages over the official WebSocket gateway.',
        secret: 'App Secret',
        secretNew: 'Required. Stored only in the DSH credential store; never shown again or written to the config file.',
        secretEdit: 'Leave blank to keep the current App Secret.',
        secretPlaceholderNew: 'Paste the app App Secret',
        secretPlaceholderEdit: 'Leave blank to keep it',
        persona: 'Persona (optional)',
        personaPlaceholder: 'Describe its role and tone; used for AI replies.',
        methodology: 'Working method (optional)',
        methodologyHint: 'Extends the plugin default working method with this colleague’s specific requirements; this section wins on conflicts. Included in every conversation for any requester, group, private chat, or workspace. Describe default ways of working and when to load which skill, without waiting for the requester to name it.',
        methodologyPlaceholder: 'Example:\n- Give the conclusion first, then the reasons; ask when unsure.\n- When asked to review code, load the matching review skill before proceeding.',
        defaultWorkspace: 'Default workspace',
        defaultWorkspaceHint: 'Choose an existing DSH workspace; leave unset to use the plugin default workspace. Chats can still switch to other available workspaces on demand.',
        workspaceNone: 'Plugin default workspace (dsh-colleagues/<id>)',
        workspaceUnavailable: ' (directory unavailable)',
        workspaceLegacy: 'Legacy workspace path (optional)',
        workspaceLegacyHint: 'Used when no DSH workspace is bound; leave blank for the default dsh-colleagues/<id> directory.',
        workspacePlaceholder: 'Leave blank for the default dsh-colleagues/<id> directory',
        switchableWorkspaces: 'Extra allowed workspaces (optional)',
        switchableWorkspacesHint: 'All available DSH workspaces are switchable on demand by default, except workspaces exclusively used by other colleagues; check one here to share an exclusive workspace. Subdirectory switching changes only cwd and AGENTS.md; permissions still follow the whole workspace environment.',
        noSwitchable: 'No other available workspaces',
        noAllowedGroups: 'No groups allowed yet',
        enabled: 'Enable connection after saving',
    diagnostic: 'Enable diagnostic echo (testing only)',
    diagnosticHint: 'Replies only to text messages that mention it, for verifying the round trip. Turn it off to enable normal AI judgement and replies.',
    allowAgentSend: 'Allow other agents to send as this colleague',
    allowAgentSendHint: 'When enabled, other DSH agents can use colleague_send_message to send text or interactive cards as this colleague bot to allowed groups. Proxied content does not enter the colleague conversation context and is not generated by the colleague AI.',
        requireAddedByToEnable: 'Require the person who added the bot to send a message',
        requireAddedByToEnableHint: 'When on, a new group is enabled after the person who added the bot sends a message there (their first @ message is processed normally). When off, new groups are enabled as soon as the bot joins.',
        debounce: 'Merge window (ms)',
        debounceHint: 'New messages in the same chat are merged into one batch within this window; private chats are capped at 1500 ms.',
        minInterval: 'Minimum interval per chat (ms)',
        minIntervalHint: 'Shortest gap between two replies in the same group or private chat.',
        retentionDays: 'Original message retention (days)',
        retentionDaysHint: 'Days to keep original chat messages locally (1–365, default 30). Expired bodies and search index entries are removed while source metadata stays; old sources are re-checked against Feishu when read.',
        modelPrimary: 'Primary model',
        modelPrimaryHint: 'Used for full replies. When unset, follows the DSH global default primary model.',
        modelPrimaryEnable: 'Set a default primary model for this colleague',
        modelPrimaryDefault: 'Model default effort',
        modelAuxiliary: 'Auxiliary model',
        modelAuxiliaryHint: 'Used for lightweight judgement, memory summaries, card splitting, continuation checks, and attachment review. When unset, follows the DSH shared auxiliary model; if that service is unavailable, falls back to the current primary model’s lowest supported effort.',
        modelAuxiliaryEnable: 'Set a default auxiliary model for this colleague',
        modelAuxiliaryDefault: 'Lowest supported effort (automatic)',
        modelProvider: 'Provider',
        modelName: 'Model',
        modelEffort: 'Reasoning effort',
        modelCatalogUnavailable: 'The model catalog is unavailable. You can still clear saved model settings; confirm the DSH model service is available before choosing a new model.',
        modelCatalogEmpty: 'DSH returned no available models.',
        modelUnavailable: ' (current setting)',
        modelDefaultsHint: 'After saving, chats without a per-conversation override follow the new defaults on their next reply; chats with an override stay unchanged.',
      approvers: 'Administrator / approver open_ids (optional)',
      approversHint: 'One open_id starting with ou_ per line or comma-separated. Only whitelist administrators can approve or reject operations that require approval; administrators bypass approval when every triggerer in the batch is a verified human. Questions can be answered by administrators or the batch triggerers. An empty whitelist rejects every approval request. Copy sender open_ids from “Recent inbound messages”.',
        approversPlaceholder: 'ou_xxxxxxxxxxxxxxxxxxxxxxxx',
        approversQq: 'Administrator / approver QQ openids (optional)',
        approversHintQq: 'One QQ user openid per line or comma-separated (letters, digits, underscores, or hyphens, optionally prefixed with qq:). Only whitelist administrators can approve or reject operations that require approval; questions can be answered by administrators or the batch triggerers. An empty whitelist rejects every approval request. On QQ, approvals and answers use text commands such as “approve AB12CD” or “answer AB12CD …”.',
        approversPlaceholderQq: 'Enter a QQ user openid',
        requireAddedByToEnableQq: 'Require “enable” in new QQ groups',
        requireAddedByToEnableHintQq: 'When on, the first trusted member who sends “enable” (启用本群) in an unlisted QQ group becomes its adder and enables it; ordinary messages do not enable a group. When off, any trusted member message in an unlisted group enables it and starts processing.',
      },
      errors: {
        label: 'Enter a display name.',
        appId: 'App ID must start with cli_.',
        qqAppId: 'QQ AppID must be a non-empty string of letters, digits, underscores, or hyphens.',
        secret: 'Enter an App Secret for the first save.',
        secretRequired: 'Enter an App Secret when switching channels.',
        debounce: 'Merge window must be an integer between 0 and 60000 ms.',
        minInterval: 'Minimum interval must be an integer between 0 and 3600000 ms.',
        retentionDays: 'Original message retention must be an integer between 1 and 365 days.',
        approvers: 'Approver open_ids must start with ou_; separate multiple ids with new lines or commas.',
        qqApprovers: 'Approver QQ openids must be non-empty strings of letters, digits, underscores, or hyphens, optionally prefixed with qq:; separate multiple ids with new lines or commas.',
        workspaces: 'Invalid workspace binding: choose an available DSH workspace.',
        unknown: 'Operation failed. Try again.',
      },
      notice: { saved: 'Configuration saved.', enabled: 'Connection enabled.', disabled: 'Connection paused.', tested: 'Connection test passed.', testedDisabled: 'Credentials are valid; the colleague is paused, so no long connection was opened.', allowed: 'Group allowed.', removed: 'Colleague removed; local database and workspace were kept.' },
      confirmRemove: 'Removal deletes only the plugin configuration and App Secret. The local database and workspace are kept. Remove anyway?',
      connectionError: 'Connection error: ',
      permissionNoticeScopes: 'Permissions incomplete: {scopes}. Click “补齐权限” (add permissions) to scan, then complete publishing or admin approval in Feishu.',
      permissionNoticeGeneric: 'The Feishu app is missing required permissions. Click “补齐权限” (add permissions) to scan, then complete publishing or admin approval in Feishu.',
      permissionNoticeAudit: 'Feishu membership verification failed; existing authorization was kept and will retry automatically. If it keeps failing, check permissions or cross-tenant chat limits.',
      qr: {
        open: 'Add app with QR code',
        title: 'Add an app by scanning',
        intro: 'Scan the QR code with Feishu, then choose an existing app or create a new one on your phone. The plugin prefills the permissions, event subscriptions, and card callbacks needed for group and private chats. After you confirm, it saves the credentials and tries to connect.',
        note: 'Adding an existing app only adds permissions; it cannot remove existing ones. Sensitive settings such as the long-connection subscription mode, callback address, and encryption key still belong in the Feishu developer console. If the app has not enabled bot capability and long connection yet, enable them in the console first. If Feishu requires publishing a new version or admin approval, complete that first for the changes to take effect. Use an app dedicated to this plugin.',
        brandLabel: 'Platform',
        start: 'Show QR code',
        starting: 'Requesting a QR code from Feishu…',
        scan: 'Scan the QR code with Feishu, choose an existing app or create a new one on your phone, then confirm the permission changes.',
        polling: 'Scanned; waiting for confirmation in Feishu…',
        slow_down: 'Feishu asked us to slow down; waiting…',
        domain_switched: 'The authorization page switched region; continue in Feishu…',
        saving: 'Confirmed; saving credentials and connecting…',
        succeededTitle: 'App connected',
        succeeded: 'Credentials saved and connection started. Finish publishing or approval in Feishu, then add the bot to a group.',
        cancelled: 'Scan add cancelled.',
        expired: 'The QR code expired. Request a new one.',
        retry: 'Get a new QR code',
        cancel: 'Cancel adding',
        close: 'Close',
        remaining: 'QR code expires in {seconds} seconds',
        createdAs: 'Colleague: {label} (App ID: {appId})',
        notice: 'The scanned app was saved and is connecting.',
        error: 'Scan add is unavailable right now. Try again later.',
        errorDenied: 'The Feishu authorization request was denied or cancelled.',
        errorRender: 'Could not render the QR code. Try again.',
        errorNetwork: 'Could not reach the Feishu QR service. Check your network or proxy and try again.',
        errorSave: 'The scan was confirmed, but saving local configuration failed. Check the app in the Feishu developer console and try again.',
        errorGeneric: 'Could not add the app. Try again later or adjust it manually in the Feishu developer console.',
        errorExists: 'This app is already in your colleague list. Use Add permissions on its card instead of adding it again.',
        closeHint: 'Closing cancels an in-progress scan add.',
        updateOpen: 'Add permissions',
        updateTitle: 'Add permissions for “{label}”',
        updateIntro: 'Scan the QR code and confirm the permissions, event subscriptions, or card callbacks to add. The app is not recreated, and the colleague’s persona, groups, and workspace stay unchanged.',
        updateNote: 'Scanning only adds permissions; it cannot remove existing ones. Sensitive settings such as the long-connection subscription mode and callback address still belong in the Feishu developer console. If Feishu requires publishing a new version or admin approval, complete that first for the changes to take effect.',
        updateTarget: 'Target colleague: {label} (App ID: {appId})',
        updateStart: 'Show update QR code',
        updateStarting: 'Requesting a permission-update QR code from Feishu…',
        updateScan: 'Scan the QR code with Feishu and confirm the permission changes on your phone.',
        updatePolling: 'Scanned; waiting for permission confirmation in Feishu…',
        updateDomainSwitched: 'The authorization page switched region; continue in Feishu…',
        updateSaving: 'Confirmed; saving and refreshing the connection…',
        updateCancelled: 'Permission update cancelled.',
        updateSucceededTitle: 'Permission update confirmed',
        updateSucceeded: 'Feishu confirmed the permission changes. If publishing a new version or admin approval is required, finish that first. The app was not recreated, and the persona, groups, and workspace were not changed.',
        updateNotice: 'Permission update confirmed; finish any required publishing or approval in Feishu.',
        updateErrorDenied: 'The Feishu permission-update request was denied or cancelled.',
        updateErrorNetwork: 'Could not reach the Feishu QR service. Check your network or proxy and try again.',
        updateErrorSave: 'The scan was confirmed, but saving local configuration failed. Check the app in the Feishu developer console and try again.',
        updateErrorGeneric: 'Could not update permissions. Try again later or adjust them manually in the Feishu developer console.',
        updateCloseHint: 'Closing cancels an in-progress permission update.',
        qqTitle: 'Bind a QQ bot by scanning',
        qqIntro: 'Scan the QR code with mobile QQ, then choose or create a bot on your phone and confirm the binding. The plugin saves the AppID and AppSecret and tries to connect.',
        qqNote: 'The first scan creates a new QQ colleague; scanning from an existing QQ colleague updates that colleague’s bot binding. The AppSecret is stored only in the DSH credential store, and each QQ bot can bind to only one colleague. You can also enter the QQ AppID and AppSecret manually in the colleague form.',
        qqStart: 'Show QQ binding QR code',
        qqStarting: 'Requesting a binding QR code from QQ…',
        qqScan: 'Scan the QR code with mobile QQ, then choose or create the bot on your phone and confirm the binding.',
        qqExpired: 'The QR code expired and is refreshing automatically…',
        qqSaving: 'Binding confirmed; saving credentials and connecting…',
        qqSucceededTitle: 'QQ bot bound',
        qqSucceeded: 'QQ credentials saved and the connection was started. Send the bot a message from mobile QQ to test it.',
        qqNotice: 'The QQ bot was bound and is connecting.',
        qqUpdateOpen: 'Rebind by QR code',
        qqUpdateTitle: 'Rebind the QQ bot for “{label}”',
        qqUpdateIntro: 'Scan the QR code with mobile QQ and confirm the bot to bind. This updates the colleague’s QQ AppID and AppSecret and reconnects; persona, groups, and workspace stay unchanged.',
        qqUpdateNote: 'Rebinding replaces the current colleague’s QQ AppID and AppSecret; the old AppSecret is retired after a delay. Each QQ bot can bind to only one colleague.',
        qqUpdateStart: 'Show QQ rebind QR code',
        qqUpdateStarting: 'Requesting a rebind QR code from QQ…',
        qqUpdateScan: 'Scan the QR code with mobile QQ and confirm the bot binding on your phone.',
        qqUpdateSaving: 'Binding confirmed; saving and refreshing the connection…',
        qqUpdateSucceededTitle: 'QQ bot binding updated',
        qqUpdateSucceeded: 'The QQ bot binding was updated and the connection restarted; persona, groups, and workspace stay unchanged.',
        qqUpdateNotice: 'QQ bot binding updated and reconnecting.',
        qqUpdateCancelled: 'Rebind cancelled.',
        qqErrorFailed: 'Could not get a QQ binding QR code. Check your network and try again, or enter the AppID and AppSecret manually in the colleague form.',
        qqUpdateErrorFailed: 'Could not rebind the QQ bot. Check your network and try again.',
        qqErrorSave: 'The scan was confirmed, but saving local configuration failed. Try again later or enter the credentials manually in the colleague form.',
        qqUpdateErrorSave: 'The scan was confirmed, but saving local configuration failed. Try again later.',
        qqErrorExists: 'This QQ bot is already bound to a colleague. Click “Rebind by QR code” on that colleague’s card.',
      },
    };

    function flattenDictionary(source, prefix = '', target = {}) {
      for (const [key, value] of Object.entries(source)) {
        const flatKey = prefix ? `${prefix}.${key}` : key;
        if (value !== null && typeof value === 'object') flattenDictionary(value, flatKey, target);
        else target[flatKey] = value;
      }
      return target;
    }

    const FLAT_ZH = flattenDictionary(ZH);
    const FLAT_EN = flattenDictionary(EN);

    function interpolate(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) => (
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
      ));
    }

    function formatPermissionNotice(notice, t) {
      const scopes = Array.isArray(notice.scopes) ? notice.scopes.filter((scope) => typeof scope === 'string' && scope) : [];
      if (scopes.length > 0) return interpolate(t('permissionNoticeScopes'), { scopes: scopes.join(', ') });
      return notice.kind === 'audit-error' ? t('permissionNoticeAudit') : t('permissionNoticeGeneric');
    }

    async function apiRequest(path, options = {}) {
      const { method = 'GET', body } = options;
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      try {
        const tag = typeof document !== 'undefined' && document.documentElement ? document.documentElement.lang : '';
        const fallback = typeof navigator !== 'undefined' && typeof navigator.language === 'string' ? navigator.language : '';
        const locale = (typeof tag === 'string' && tag.trim() !== '' ? tag : fallback).trim();
        if (locale !== '') headers['x-colleague-locale'] = locale;
      } catch {
        // 读取界面语言失败时由后端回退中文。
      }
      let response;
      try {
        response = await fetch(`${API_BASE}${path}`, {
          method,
          cache: 'no-store',
          credentials: 'same-origin',
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : 'network error');
      }
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        throw new Error(payload && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`);
      }
      return payload;
    }

    function formatTime(value) {
      if (!Number.isFinite(value)) return '';
      try {
        return new Date(value).toLocaleString(undefined, { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      } catch {
        return String(value);
      }
    }

    function StatusBadge({ status, t }) {
      const state = status?.state ?? 'stopped';
      const known = ['stopped', 'connecting', 'connected', 'reconnecting', 'failed'].includes(state);
      const label = t(`status.${known ? state : 'unknown'}`);
      const tone = state === 'connected' ? 'success' : state === 'failed' ? 'error' : state === 'reconnecting' || state === 'connecting' ? 'warn' : 'idle';
      return h('span', { className: `fcol-badge fcol-tone-${tone}` }, label);
    }

    function Field({ id, label, hint, children }) {
      return h('div', { className: 'fcol-field' },
        h('label', { htmlFor: id, className: 'fcol-field-label' }, label),
        children,
        hint ? h('div', { className: 'fcol-hint' }, hint) : null);
    }

    function catalogProviders(catalog) {
      const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
      return providers.filter((provider) => provider && typeof provider.provider === 'string' && provider.provider !== '');
    }

    function catalogModels(provider) {
      if (!provider || !Array.isArray(provider.models)) return [];
      return provider.models.filter((model) => model && typeof model.id === 'string' && model.id !== '');
    }

    function firstCatalogSelection(catalog) {
      for (const provider of catalogProviders(catalog)) {
        const models = catalogModels(provider);
        if (models.length > 0) return { provider: provider.provider, model: models[0].id };
      }
      return null;
    }

    function ModelSelectionField({ id, t, selection, catalog, title, hint, enableLabel, autoLabel, onChange }) {
      const providers = catalogProviders(catalog).filter((provider) => catalogModels(provider).length > 0);
      const selectedProvider = selection ? providers.find((provider) => provider.provider === selection.provider) : null;
      const providerOptions = [...providers];
      if (selection && !selectedProvider) {
        providerOptions.unshift({ provider: selection.provider, name: selection.provider, models: [], current: true });
      }
      const models = selectedProvider ? catalogModels(selectedProvider) : [];
      const modelOptions = [...models];
      if (selection && !models.some((model) => model.id === selection.model)) {
        modelOptions.unshift({ id: selection.model, name: selection.model, efforts: [], current: true });
      }
      const selectedModel = selection ? modelOptions.find((model) => model.id === selection.model) : null;
      const efforts = Array.isArray(selectedModel?.efforts)
        ? selectedModel.efforts.filter((effort) => effort && typeof effort.id === 'string' && effort.id !== '')
        : [];
      const effortOptions = [...efforts];
      if (selection?.reasoningEffort && !efforts.some((effort) => effort.id === selection.reasoningEffort)) {
        effortOptions.unshift({ id: selection.reasoningEffort, name: selection.reasoningEffort, current: true });
      }
      const canEnable = providers.length > 0;
      const catalogUnavailable = !canEnable;

      const changeProvider = (event) => {
        const nextProvider = providers.find((provider) => provider.provider === event.target.value);
        const nextModels = catalogModels(nextProvider);
        if (nextModels.length === 0) return;
        onChange({ provider: event.target.value, model: nextModels[0].id });
      };
      const changeModel = (event) => {
        const nextModel = modelOptions.find((model) => model.id === event.target.value);
        const keepEffort = selection?.reasoningEffort
          && Array.isArray(nextModel?.efforts)
          && nextModel.efforts.some((effort) => effort.id === selection.reasoningEffort);
        onChange({
          provider: selection.provider,
          model: event.target.value,
          ...(keepEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        });
      };
      const changeEffort = (event) => {
        onChange({
          provider: selection.provider,
          model: selection.model,
          ...(event.target.value ? { reasoningEffort: event.target.value } : {}),
        });
      };

      return h('div', { className: 'fcol-model-role' },
        h('div', { className: 'fcol-model-head' },
          h('span', { className: 'fcol-field-label' }, title),
          h('span', { className: 'fcol-hint' }, hint)),
        h('label', { className: 'fcol-check' },
          h('input', {
            id,
            type: 'checkbox',
            checked: Boolean(selection),
            disabled: !selection && !canEnable,
            onChange: (event) => onChange(event.target.checked ? firstCatalogSelection(catalog) : null),
          }),
          h('span', null, enableLabel)),
        selection ? h('div', { className: 'fcol-model-grid' },
          h(Field, { id: `${id}-provider`, label: t('form.modelProvider') },
            h('select', {
              id: `${id}-provider`,
              className: 'fcol-input',
              value: selection.provider,
              onChange: changeProvider,
            }, providerOptions.map((provider) => h('option', { key: provider.provider, value: provider.provider },
              `${provider.name && provider.name !== provider.provider ? `${provider.name} — ` : ''}${provider.provider}${provider.current ? t('form.modelUnavailable') : ''}`)))),
          h(Field, { id: `${id}-model`, label: t('form.modelName') },
            h('select', {
              id: `${id}-model`,
              className: 'fcol-input',
              value: selection.model,
              onChange: changeModel,
            }, modelOptions.map((model) => h('option', { key: model.id, value: model.id },
              `${model.name && model.name !== model.id ? `${model.name} — ` : ''}${model.id}${model.current ? t('form.modelUnavailable') : ''}`)))),
          h(Field, { id: `${id}-effort`, label: t('form.modelEffort') },
            h('select', {
              id: `${id}-effort`,
              className: 'fcol-input',
              value: selection.reasoningEffort ?? '',
              onChange: changeEffort,
            },
              h('option', { value: '' }, autoLabel),
              ...effortOptions.map((effort) => h('option', { key: effort.id, value: effort.id },
                `${effort.name && effort.name !== effort.id ? `${effort.name} — ` : ''}${effort.id}${effort.current ? t('form.modelUnavailable') : ''}`))))) : null,
        catalogUnavailable ? h('div', { className: 'fcol-hint' },
          t(catalog?.error ? 'form.modelCatalogUnavailable' : 'form.modelCatalogEmpty')) : null);
    }

    function formatModelSelection(selection, fallback) {
      if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return fallback;
      const effort = typeof selection.reasoningEffort === 'string' && selection.reasoningEffort
        ? ` · ${selection.reasoningEffort}`
        : '';
      return `${selection.provider}/${selection.model}${effort}`;
    }

    function ColleagueForm({ t, editing, busy, onCancel, onSubmit, workspaces, modelCatalog }) {
      const [label, setLabel] = useState(editing?.label ?? '');
      const [channel, setChannel] = useState(editing?.channel ?? 'feishu');
      const [brand, setBrand] = useState(editing?.feishu?.brand ?? 'feishu');
      const [appId, setAppId] = useState(editing?.channel === 'qq'
        ? (editing?.qq?.appId ?? '')
        : (editing?.feishu?.appId ?? ''));
      const [appSecret, setAppSecret] = useState('');
      const [persona, setPersona] = useState(editing?.persona ?? '');
      const [methodology, setMethodology] = useState(editing?.methodology ?? '');
      const [workspaceId, setWorkspaceId] = useState(editing?.workspaceId ?? '');
      const [switchableIds, setSwitchableIds] = useState(editing?.switchableWorkspaceIds ?? []);
      const [workspace, setWorkspace] = useState(editing?.workspace ?? '');
      const [enabled, setEnabled] = useState(editing?.enabled ?? true);
      const [language, setLanguage] = useState(editing?.language ?? 'auto');
      const [diagnosticEcho, setDiagnosticEcho] = useState(editing?.diagnosticEcho ?? false);
      const [allowAgentSend, setAllowAgentSend] = useState(editing?.allowAgentSend ?? false);
      const [requireAddedByToEnable, setRequireAddedByToEnable] = useState(editing?.groups?.requireAddedByToEnable ?? true);
      const [debounceMs, setDebounceMs] = useState(String(editing?.replyGuard?.debounceMs ?? 5000));
      const [minIntervalMs, setMinIntervalMs] = useState(String(editing?.replyGuard?.minIntervalMs ?? 30000));
      const [retentionDays, setRetentionDays] = useState(String(editing?.context?.originalRetentionDays ?? 30));
      const [approvers, setApprovers] = useState((editing?.approvals?.whitelist ?? []).join('\n'));
      const [models, setModels] = useState({
        primary: editing?.models?.primary ?? null,
        auxiliary: editing?.models?.auxiliary ?? null,
      });
      const [formError, setFormError] = useState('');
      const formRef = useRef(null);

      useEffect(() => {
        const node = formRef.current;
        if (!node) return;
        node.scrollIntoView?.({ block: 'start' });
        node.querySelector?.('#fcol-label')?.focus?.({ preventScroll: true });
      }, []);

      const submit = async (event) => {
        event.preventDefault();
        setFormError('');
        const cleanLabel = label.trim();
        const cleanAppId = appId.trim();
        const isQq = channel === 'qq';
        const originalChannel = editing?.channel ?? 'feishu';
        if (!cleanLabel) { setFormError(t('errors.label')); return; }
        if (isQq) {
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(cleanAppId)) { setFormError(t('errors.qqAppId')); return; }
        } else if (!/^cli_[A-Za-z0-9_-]+$/.test(cleanAppId)) { setFormError(t('errors.appId')); return; }
        if (appSecret.trim() === '') {
          if (!editing) { setFormError(t('errors.secret')); return; }
          if (channel !== originalChannel) { setFormError(t('errors.secretRequired')); return; }
        }
        const parseNumber = (value) => (String(value).trim() === '' ? NaN : Number(value));
        const replyGuard = {
          debounceMs: parseNumber(debounceMs),
          minIntervalMs: parseNumber(minIntervalMs),
        };
        if (!Number.isInteger(replyGuard.debounceMs) || replyGuard.debounceMs < 0 || replyGuard.debounceMs > 60000) { setFormError(t('errors.debounce')); return; }
        if (!Number.isInteger(replyGuard.minIntervalMs) || replyGuard.minIntervalMs < 0 || replyGuard.minIntervalMs > 3600000) { setFormError(t('errors.minInterval')); return; }
        const originalRetentionDays = parseNumber(retentionDays);
        if (!Number.isInteger(originalRetentionDays) || originalRetentionDays < 1 || originalRetentionDays > 365) { setFormError(t('errors.retentionDays')); return; }
        const whitelist = [...new Set(approvers.split(/[\s,，]+/).map((value) => value.trim()).filter((value) => value !== ''))];
        if (isQq) {
          if (whitelist.some((value) => !/^(?:qq:)?(?!ou_|oc_|om_)[A-Za-z0-9_-]{1,128}$/.test(value))) { setFormError(t('errors.qqApprovers')); return; }
        } else if (whitelist.some((value) => !/^ou_[A-Za-z0-9_-]{1,124}$/.test(value))) { setFormError(t('errors.approvers')); return; }
        const workspaceList = Array.isArray(workspaces) ? workspaces : [];
        const availableWorkspaceIds = new Set(workspaceList.filter((item) => item && item.available).map((item) => item.id));
        const cleanWorkspaceId = workspaceId && availableWorkspaceIds.has(workspaceId) ? workspaceId : '';
        if (workspaceId && !cleanWorkspaceId) { setFormError(t('errors.workspaces')); return; }
        const cleanSwitchableIds = [...new Set(switchableIds)].filter((id) => id !== cleanWorkspaceId && availableWorkspaceIds.has(id));
        const allowedGroups = editing?.groups?.allow ?? [];
        const payload = {
          ...(editing ? { id: editing.id } : {}),
          label: cleanLabel,
          channel,
          ...(isQq ? { qq: { appId: cleanAppId } } : { feishu: { brand, appId: cleanAppId } }),
          persona: persona.trim(),
          methodology: methodology.trim(),
          workspace: workspace.trim(),
          workspaceId: cleanWorkspaceId,
          switchableWorkspaceIds: cleanSwitchableIds,
          groups: {
            allow: allowedGroups,
            requireAddedByToEnable,
          },
          enabled,
          language,
          diagnosticEcho,
          allowAgentSend,
          replyGuard,
          context: { originalRetentionDays },
          approvals: { whitelist },
          models: {
            primary: models.primary ?? null,
            auxiliary: models.auxiliary ?? null,
          },
        };
        if (appSecret.trim() !== '') payload.appSecret = appSecret.trim();
        try {
          await onSubmit(payload);
        } catch (error) {
          setFormError(error instanceof Error ? error.message : t('errors.unknown'));
        }
      };

      return h('form', { ref: formRef, className: 'fcol-card fcol-form', onSubmit: submit, noValidate: true },
        h('h3', { className: 'fcol-card-title' }, editing
          ? interpolate(t('form.editTitleFor'), { label: editing.label })
          : t('form.newTitle')),
        h('div', { className: 'fcol-form-grid' },
          h(Field, { id: 'fcol-label', label: t('form.label') },
            h('input', { id: 'fcol-label', className: 'fcol-input', value: label, onChange: (e) => setLabel(e.target.value), placeholder: t('form.labelPlaceholder'), maxLength: 40, autoComplete: 'off' })),
          h(Field, { id: 'fcol-channel', label: t('channel.label'), hint: t('channel.hint') },
            h('select', {
              id: 'fcol-channel',
              className: 'fcol-input',
              value: channel,
              onChange: (e) => {
                const next = e.target.value;
                if (next === channel) return;
                setChannel(next);
                setAppId(next === 'qq' ? (editing?.qq?.appId ?? '') : (editing?.feishu?.appId ?? ''));
              },
            },
              h('option', { value: 'feishu' }, t('channel.feishu')),
              h('option', { value: 'qq' }, t('channel.qq')))),
          ...(channel === 'qq' ? [] : [
            h(Field, { key: 'fcol-brand', id: 'fcol-brand', label: t('form.brand') },
              h('select', { id: 'fcol-brand', className: 'fcol-input', value: brand, onChange: (e) => setBrand(e.target.value) },
                h('option', { value: 'feishu' }, t('brand.feishu')),
                h('option', { value: 'lark' }, t('brand.lark')))),
          ]),
          h(Field, { id: 'fcol-appid', label: t('form.appId'), ...(channel === 'qq' ? { hint: t('form.appIdHintQq') } : {}) },
            h('input', { id: 'fcol-appid', className: 'fcol-input fcol-mono', value: appId, onChange: (e) => setAppId(e.target.value), placeholder: t(channel === 'qq' ? 'form.appIdPlaceholderQq' : 'form.appIdPlaceholder'), autoComplete: 'off', spellCheck: false })),
          h(Field, {
            id: 'fcol-secret',
            label: t('form.secret'),
            hint: t(!editing || channel !== (editing?.channel ?? 'feishu') ? 'form.secretNew' : 'form.secretEdit'),
          },
            h('input', { id: 'fcol-secret', className: 'fcol-input', type: 'password', value: appSecret, onChange: (e) => setAppSecret(e.target.value), placeholder: t(!editing || channel !== (editing?.channel ?? 'feishu') ? 'form.secretPlaceholderNew' : 'form.secretPlaceholderEdit'), autoComplete: 'new-password' })),
          h(Field, { id: 'fcol-persona', label: t('form.persona') },
            h('textarea', { id: 'fcol-persona', className: 'fcol-input fcol-textarea', value: persona, onChange: (e) => setPersona(e.target.value), placeholder: t('form.personaPlaceholder'), rows: 3, maxLength: 6000 })),
          h(Field, { id: 'fcol-methodology', label: t('form.methodology'), hint: t('form.methodologyHint') },
            h('textarea', { id: 'fcol-methodology', className: 'fcol-input fcol-textarea', value: methodology, onChange: (e) => setMethodology(e.target.value), placeholder: t('form.methodologyPlaceholder'), rows: 5, maxLength: 12000 })),
          ...(Array.isArray(workspaces) && workspaces.length > 0 ? [
            h(Field, { key: 'default-workspace', id: 'fcol-workspace-id', label: t('form.defaultWorkspace'), hint: t('form.defaultWorkspaceHint') },
              h('select', {
                id: 'fcol-workspace-id',
                className: 'fcol-input',
                value: workspaceId,
                onChange: (e) => {
                  const next = e.target.value;
                  setWorkspaceId(next);
                  setSwitchableIds((current) => current.filter((id) => id !== next));
                },
              },
                h('option', { value: '' }, t('form.workspaceNone')),
                ...workspaces.map((item) => h('option', { key: item.id, value: item.id, disabled: !item.available },
                  `${item.title} — ${item.mainDirectory}${item.available ? '' : t('form.workspaceUnavailable')}`)))),
            h(Field, { key: 'switchable-workspaces', id: 'fcol-switchable-workspaces', label: t('form.switchableWorkspaces'), hint: t('form.switchableWorkspacesHint') },
              h('div', { id: 'fcol-switchable-workspaces', className: 'fcol-field', style: { maxHeight: '190px', overflowY: 'auto', gap: '4px' } },
                ...workspaces.filter((item) => item.id !== workspaceId).map((item) => h('label', { key: item.id, className: 'fcol-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: switchableIds.includes(item.id),
                    disabled: !item.available,
                    onChange: (e) => setSwitchableIds((current) => (e.target.checked
                      ? [...new Set([...current, item.id])]
                      : current.filter((id) => id !== item.id))),
                  }),
                  h('span', null, `${item.title} — ${item.mainDirectory}${item.available ? '' : t('form.workspaceUnavailable')}`))),
                workspaces.filter((item) => item.id !== workspaceId && item.available).length === 0
                  ? h('div', { className: 'fcol-hint' }, t('form.noSwitchable'))
                  : null)),
          ] : [
            h(Field, { key: 'legacy-workspace', id: 'fcol-workspace', label: t('form.workspaceLegacy'), hint: t('form.workspaceLegacyHint') },
              h('input', { id: 'fcol-workspace', className: 'fcol-input fcol-mono', value: workspace, onChange: (e) => setWorkspace(e.target.value), placeholder: t('form.workspacePlaceholder'), autoComplete: 'off', spellCheck: false })),
          ]),
          h(Field, { id: 'fcol-debounce', label: t('form.debounce'), hint: t('form.debounceHint') },
            h('input', { id: 'fcol-debounce', className: 'fcol-input', type: 'number', min: 0, max: 60000, step: 500, value: debounceMs, onChange: (e) => setDebounceMs(e.target.value) })),
          h(Field, { id: 'fcol-mininterval', label: t('form.minInterval'), hint: t('form.minIntervalHint') },
            h('input', { id: 'fcol-mininterval', className: 'fcol-input', type: 'number', min: 0, max: 3600000, step: 1000, value: minIntervalMs, onChange: (e) => setMinIntervalMs(e.target.value) })),
          h(Field, { id: 'fcol-retention', label: t('form.retentionDays'), hint: t('form.retentionDaysHint') },
            h('input', { id: 'fcol-retention', className: 'fcol-input', type: 'number', min: 1, max: 365, step: 1, value: retentionDays, onChange: (e) => setRetentionDays(e.target.value) })),
          h(Field, { id: 'fcol-language', label: t('language.label'), hint: t('language.hint') },
            h('select', { id: 'fcol-language', className: 'fcol-input', value: language, onChange: (e) => setLanguage(e.target.value) },
              h('option', { value: 'auto' }, t('language.auto')),
              h('option', { value: 'zh-CN' }, t('language.zh')),
              h('option', { value: 'en-US' }, t('language.en')))),
          h(Field, { id: 'fcol-approvers', label: t(channel === 'qq' ? 'form.approversQq' : 'form.approvers'), hint: t(channel === 'qq' ? 'form.approversHintQq' : 'form.approversHint') },
            h('textarea', { id: 'fcol-approvers', className: 'fcol-input fcol-textarea fcol-mono', value: approvers, onChange: (e) => setApprovers(e.target.value), placeholder: t(channel === 'qq' ? 'form.approversPlaceholderQq' : 'form.approversPlaceholder'), rows: 3, spellCheck: false })),
          h(ModelSelectionField, {
            id: 'fcol-model-primary',
            t,
            selection: models.primary,
            catalog: modelCatalog,
            title: t('form.modelPrimary'),
            hint: t('form.modelPrimaryHint'),
            enableLabel: t('form.modelPrimaryEnable'),
            autoLabel: t('form.modelPrimaryDefault'),
            onChange: (selection) => setModels((current) => ({ ...current, primary: selection })),
          }),
          h(ModelSelectionField, {
            id: 'fcol-model-auxiliary',
            t,
            selection: models.auxiliary,
            catalog: modelCatalog,
            title: t('form.modelAuxiliary'),
            hint: t('form.modelAuxiliaryHint'),
            enableLabel: t('form.modelAuxiliaryEnable'),
            autoLabel: t('form.modelAuxiliaryDefault'),
            onChange: (selection) => setModels((current) => ({ ...current, auxiliary: selection })),
          }),
        ),
        h('div', { className: 'fcol-hint' }, t('form.modelDefaultsHint')),
        h('div', { className: 'fcol-checks' },
          h('label', { className: 'fcol-check' },
            h('input', { type: 'checkbox', checked: enabled, onChange: (e) => setEnabled(e.target.checked) }),
            h('span', null, t('form.enabled'))),
          h('div', null,
            h('label', { className: 'fcol-check' },
              h('input', { type: 'checkbox', checked: diagnosticEcho, onChange: (e) => setDiagnosticEcho(e.target.checked) }),
              h('span', null, t('form.diagnostic'))),
            h('div', { className: 'fcol-hint' }, t('form.diagnosticHint'))),
          h('div', null,
            h('label', { className: 'fcol-check' },
              h('input', { type: 'checkbox', checked: allowAgentSend, onChange: (e) => setAllowAgentSend(e.target.checked) }),
              h('span', null, t('form.allowAgentSend'))),
            h('div', { className: 'fcol-hint' }, t('form.allowAgentSendHint'))),
          h('div', null,
            h('label', { className: 'fcol-check' },
              h('input', { type: 'checkbox', checked: requireAddedByToEnable, onChange: (e) => setRequireAddedByToEnable(e.target.checked) }),
              h('span', null, t(channel === 'qq' ? 'form.requireAddedByToEnableQq' : 'form.requireAddedByToEnable'))),
            h('div', { className: 'fcol-hint' }, t(channel === 'qq' ? 'form.requireAddedByToEnableHintQq' : 'form.requireAddedByToEnableHint')))),
        formError ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, formError) : null,
        h('div', { className: 'fcol-actions fcol-actions-end' },
          h('button', { type: 'button', className: 'fcol-btn', onClick: onCancel, disabled: busy }, t('btn.cancel')),
          h('button', { type: 'submit', className: 'fcol-btn fcol-btn-primary', disabled: busy }, t(busy ? 'btn.saving' : 'btn.save'))));
    }

    function MemoryPanel({ t, colleague, onClose }) {
      const [overview, setOverview] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [armed, setArmed] = useState('');
      const [editingId, setEditingId] = useState('');
      const [editContent, setEditContent] = useState('');
      const [editKind, setEditKind] = useState('fact');
      const [editScope, setEditScope] = useState('colleague');
      const [newScope, setNewScope] = useState('colleague');
      const [newChatId, setNewChatId] = useState(colleague.groups?.allow?.[0] ?? '');
      const [newKind, setNewKind] = useState('fact');
      const [newContent, setNewContent] = useState('');
      const [clearChatId, setClearChatId] = useState(colleague.groups?.allow?.[0] ?? '');
      const [clearArmed, setClearArmed] = useState(false);

      const load = useCallback(async () => {
        setLoading(true);
        try {
          const payload = await apiRequest('/memory/list');
          setOverview(payload);
          setError('');
        } catch (err) {
          setError(interpolate(t('memory.loadFailed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setLoading(false);
        }
      }, [t]);

      useEffect(() => {
        void load();
      }, [load]);

      const mine = (overview?.colleagues ?? []).find((entry) => entry.id === colleague.id) ?? { summaries: [], memories: [] };
      const summaries = Array.isArray(mine.summaries) ? mine.summaries : [];
      const memories = Array.isArray(mine.memories) ? mine.memories : [];
      const candidates = memories.filter((memory) => memory.shareStatus === 'candidate');
      const localMemories = memories.filter((memory) => memory.scope === 'local' && memory.shareStatus !== 'candidate');
      const colleagueMemories = memories.filter((memory) => memory.scope === 'colleague' && memory.shareStatus !== 'candidate');
      const sharedMemories = memories.filter((memory) => memory.scope === 'shared');

      const run = async (key, operation, successMessage) => {
        setBusy(key);
        setError('');
        setNotice('');
        try {
          await operation();
          if (successMessage) setNotice(successMessage);
          await load();
          return true;
        } catch (err) {
          setError(interpolate(t('memory.actionFailed'), { error: err instanceof Error ? err.message : String(err) }));
          return false;
        } finally {
          setBusy('');
        }
      };

      const rebuildSummary = (summary) => {
        const key = `${summary.chatId}::${summary.threadKey}`;
        void run(`rebuild:${key}`, () => apiRequest('/memory/summary/rebuild', {
          method: 'POST',
          body: { id: colleague.id, chatId: summary.chatId, threadKey: summary.threadKey },
        }), t('memory.saved'));
      };

      const removeSummary = (summary) => {
        const key = `summary:${summary.chatId}::${summary.threadKey}`;
        if (armed !== key) {
          setArmed(key);
          return;
        }
        setArmed('');
        void run(`removeSummary:${key}`, () => apiRequest('/memory/summary/remove', {
          method: 'POST',
          body: { id: colleague.id, chatId: summary.chatId, threadKey: summary.threadKey },
        }), t('memory.removed'));
      };

      const memoryAction = (action, path, memory, successKey) => {
        void run(`${action}:${memory.id}`, () => apiRequest(path, {
          method: 'POST',
          body: { id: colleague.id, memoryId: memory.id },
        }), t(successKey));
      };

      const saveEdit = async (memory) => {
        const ok = await run(`edit:${memory.id}`, () => apiRequest('/memory/save', {
          method: 'POST',
          body: { id: colleague.id, memoryId: memory.id, content: editContent, kind: editKind, scope: editScope },
        }), t('memory.saved'));
        if (ok) setEditingId('');
      };

      const verifyMemory = async (memory) => {
        setBusy(`verify:${memory.id}`);
        setError('');
        setNotice('');
        try {
          const result = await apiRequest('/memory/verify', {
            method: 'POST',
            body: { id: colleague.id, memoryId: memory.id },
          });
          const values = Object.values(result?.results ?? {});
          const summary = values.length === 0
            ? t('memory.noSources')
            : values.map((value) => t(`memory.verifyState.${value}`)).join('、');
          setNotice(interpolate(t('memory.verifyDone'), { summary }));
          await load();
        } catch (err) {
          setError(interpolate(t('memory.actionFailed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      const createMemory = async (event) => {
        event.preventDefault();
        const ok = await run('new', () => apiRequest('/memory/save', {
          method: 'POST',
          body: {
            id: colleague.id,
            scope: newScope,
            chatId: newChatId.trim(),
            kind: newKind,
            content: newContent,
          },
        }), t('memory.saved'));
        if (ok) setNewContent('');
      };

      const clearChatMemory = async () => {
        if (!clearArmed) {
          setClearArmed(true);
          return;
        }
        setClearArmed(false);
        setBusy('clear');
        setError('');
        setNotice('');
        try {
          const result = await apiRequest('/memory/clear', {
            method: 'POST',
            body: { id: colleague.id, chatId: clearChatId.trim() },
          });
          setNotice(interpolate(t('memory.clearDone'), {
            summaries: result?.summaries ?? 0,
            memories: result?.memories ?? 0,
          }));
          await load();
        } catch (err) {
          setError(interpolate(t('memory.actionFailed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      const renderSummary = (summary) => {
        const key = `summary:${summary.chatId}::${summary.threadKey}`;
        return h('div', { key, className: 'fcol-message-row' },
          h('div', { className: 'fcol-message-meta' },
            h('span', { className: 'fcol-mono fcol-break' }, interpolate(t('memory.summaryMeta'), {
              chat: summary.chatId,
              stream: summary.threadKey
                ? interpolate(t('memory.threadStream'), { key: summary.threadKey })
                : t('memory.mainStream'),
              version: summary.version,
              status: t(`memory.summaryStatus.${summary.status}`),
              time: formatTime(summary.updatedAt),
            }))),
          h('div', { className: 'fcol-memory-text' }, summary.summary),
          h('div', { className: 'fcol-actions', style: { marginTop: '6px' } },
            h('button', {
              type: 'button',
              className: 'fcol-btn',
              disabled: busy !== '',
              onClick: () => rebuildSummary(summary),
            }, t(busy === `rebuild:${summary.chatId}::${summary.threadKey}` ? 'memory.rebuilding' : 'memory.rebuild')),
            h('button', {
              type: 'button',
              className: `fcol-btn ${armed === key ? 'fcol-btn-danger' : ''}`,
              disabled: busy !== '',
              onClick: () => removeSummary(summary),
            }, t(armed === key ? 'memory.confirmRemoveSummary' : 'memory.removeSummary'))));
      };

      const renderMemoryCard = (memory) => {
        const editing = editingId === memory.id;
        const key = `memory:${memory.id}`;
        const sources = Array.isArray(memory.sourceMessageIds) ? memory.sourceMessageIds : [];
        const scopeKey = memory.scope === 'local'
          ? 'memory.scopeLocal'
          : (memory.scope === 'shared' ? 'memory.scopeShared' : 'memory.scopeColleague');
        return h('div', { key: memory.id, className: 'fcol-message-row' },
          h('div', { className: 'fcol-message-meta' },
            h('span', { className: 'fcol-break' }, interpolate(t('memory.memoryMeta'), {
              id: memory.id,
              kind: t(`memory.kindLabel.${memory.kind}`),
              scope: t(scopeKey),
              share: t(memory.shareStatus === 'candidate' ? 'memory.shareCandidate' : 'memory.shareNone'),
              status: t(memory.status === 'stale' ? 'memory.statusStale' : 'memory.statusActive'),
              chat: memory.chatId || '—',
              time: formatTime(memory.updatedAt),
            })),
            h('span', { className: 'fcol-break' }, sources.length
              ? interpolate(t('memory.sources'), { sources: sources.join(', ') })
              : t('memory.noSources'))),
          editing
            ? h('div', { className: 'fcol-field', style: { marginTop: '6px' } },
              h('select', { className: 'fcol-input', value: editScope, onChange: (e) => setEditScope(e.target.value) },
                h('option', { value: 'local' }, t('memory.scopeLocal')),
                h('option', { value: 'colleague' }, t('memory.scopeColleague')),
                h('option', { value: 'shared' }, t('memory.scopeShared'))),
              h('select', { className: 'fcol-input', value: editKind, onChange: (e) => setEditKind(e.target.value) },
                ...['fact', 'preference', 'decision', 'todo', 'other'].map((kind) => h('option', { key: kind, value: kind }, t(`memory.kindLabel.${kind}`)))),
              h('textarea', { className: 'fcol-input fcol-textarea', rows: 3, value: editContent, onChange: (e) => setEditContent(e.target.value) }))
            : h('div', { className: 'fcol-memory-text' }, memory.content),
          h('div', { className: 'fcol-actions', style: { marginTop: '6px' } },
            editing ? [
              h('button', { key: 'save', type: 'button', className: 'fcol-btn fcol-btn-primary', disabled: busy !== '', onClick: () => void saveEdit(memory) }, t('memory.save')),
              h('button', { key: 'cancel', type: 'button', className: 'fcol-btn', disabled: busy !== '', onClick: () => setEditingId('') }, t('memory.cancel')),
            ] : [
              h('button', {
                key: 'edit',
                type: 'button',
                className: 'fcol-btn',
                disabled: busy !== '',
                onClick: () => { setEditingId(memory.id); setEditContent(memory.content); setEditKind(memory.kind); setEditScope(memory.scope); },
              }, t('memory.edit')),
              ...(sources.length > 0 ? [
                h('button', {
                  key: 'verify',
                  type: 'button',
                  className: 'fcol-btn',
                  disabled: busy !== '',
                  onClick: () => void verifyMemory(memory),
                }, t(busy === `verify:${memory.id}` ? 'memory.verifying' : 'memory.verify')),
              ] : []),
              ...(memory.shareStatus === 'candidate' ? [
                h('button', { key: 'approve', type: 'button', className: 'fcol-btn fcol-btn-primary', disabled: busy !== '', onClick: () => memoryAction('promote', '/memory/promote', memory, 'memory.sharingUpdated') }, t('memory.approve')),
                h('button', { key: 'reject', type: 'button', className: 'fcol-btn', disabled: busy !== '', onClick: () => memoryAction('reject', '/memory/reject', memory, 'memory.sharingUpdated') }, t('memory.reject')),
              ] : memory.scope === 'shared' ? [
                h('button', {
                  key: 'demote',
                  type: 'button',
                  className: `fcol-btn ${armed === key ? 'fcol-btn-danger' : ''}`,
                  disabled: busy !== '',
                  onClick: () => {
                    if (armed === key) {
                      setArmed('');
                      memoryAction('demote', '/memory/demote', memory, 'memory.sharingUpdated');
                    } else {
                      setArmed(key);
                    }
                  },
                }, t(armed === key ? 'memory.confirmDemote' : 'memory.demote')),
              ] : memory.scope === 'local' ? [
                h('button', {
                  key: 'colleague',
                  type: 'button',
                  className: 'fcol-btn',
                  disabled: busy !== '',
                  onClick: () => void run(`colleague:${memory.id}`, () => apiRequest('/memory/save', {
                    method: 'POST',
                    body: { id: colleague.id, memoryId: memory.id, content: memory.content, kind: memory.kind, scope: 'colleague' },
                  }), t('memory.saved')),
                }, t('memory.makeColleague')),
              ] : [
                h('button', { key: 'promote', type: 'button', className: 'fcol-btn', disabled: busy !== '', onClick: () => memoryAction('promote', '/memory/promote', memory, 'memory.sharingUpdated') }, t('memory.promote')),
              ]),
              h('button', {
                key: 'remove',
                type: 'button',
                className: `fcol-btn ${armed === key ? 'fcol-btn-danger' : ''}`,
                disabled: busy !== '',
                onClick: () => {
                  if (armed === key) {
                    setArmed('');
                    void run(`remove:${memory.id}`, () => apiRequest('/memory/remove', {
                      method: 'POST',
                      body: { id: colleague.id, memoryId: memory.id },
                    }), t('memory.removed'));
                  } else {
                    setArmed(key);
                  }
                },
              }, t(armed === key ? 'memory.confirmRemove' : 'memory.remove')),
            ]));
      };

      return h('section', { className: 'fcol-section' },
        h('div', { className: 'fcol-card-head' },
          h('h4', { className: 'fcol-section-title' }, t('memory.title')),
          h('div', { className: 'fcol-actions' },
            h('button', { type: 'button', className: 'fcol-btn', disabled: busy !== '' || loading, onClick: () => void load() }, t('memory.refresh')),
            h('button', { type: 'button', className: 'fcol-btn', onClick: onClose }, t('memory.close')))),
        h('p', { className: 'fcol-hint' }, t('memory.hint')),
        error ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, error) : null,
        notice ? h('div', { className: 'fcol-banner fcol-banner-success', role: 'status' }, notice) : null,
        loading && overview === null ? h('div', { className: 'fcol-hint' }, t('memory.loading')) : null,
        overview !== null ? [
          h('div', { key: 'summaries', className: 'fcol-section' },
            h('h4', { className: 'fcol-section-title' }, interpolate(t('memory.summaries'), { count: summaries.length })),
            summaries.length === 0
              ? h('p', { className: 'fcol-hint' }, t('memory.summariesEmpty'))
              : h('div', { className: 'fcol-message-list' }, summaries.map(renderSummary))),
          candidates.length > 0 ? h('div', { key: 'candidates', className: 'fcol-section' },
            h('h4', { className: 'fcol-section-title' }, interpolate(t('memory.candidates'), { count: candidates.length })),
            h('div', { className: 'fcol-message-list' }, candidates.map(renderMemoryCard))) : null,
          h('div', { key: 'local', className: 'fcol-section' },
            h('h4', { className: 'fcol-section-title' }, interpolate(t('memory.localMemories'), { count: localMemories.length })),
            localMemories.length === 0
              ? h('p', { className: 'fcol-hint' }, t('memory.memoriesEmpty'))
              : h('div', { className: 'fcol-message-list' }, localMemories.map(renderMemoryCard))),
          h('div', { key: 'colleague', className: 'fcol-section' },
            h('h4', { className: 'fcol-section-title' }, interpolate(t('memory.colleagueMemories'), { count: colleagueMemories.length })),
            colleagueMemories.length === 0
              ? h('p', { className: 'fcol-hint' }, t('memory.memoriesEmpty'))
              : h('div', { className: 'fcol-message-list' }, colleagueMemories.map(renderMemoryCard))),
          h('div', { key: 'shared', className: 'fcol-section' },
            h('h4', { className: 'fcol-section-title' }, interpolate(t('memory.sharedMemories'), { count: sharedMemories.length })),
            sharedMemories.length === 0
              ? h('p', { className: 'fcol-hint' }, t('memory.memoriesEmpty'))
              : h('div', { className: 'fcol-message-list' }, sharedMemories.map(renderMemoryCard))),
          h('details', { key: 'new', className: 'fcol-section fcol-details' },
            h('summary', { className: 'fcol-section-title' }, t('memory.newMemory')),
            h('form', { className: 'fcol-field', onSubmit: createMemory },
              h('label', { className: 'fcol-field-label' }, t('memory.newScope')),
              h('select', { className: 'fcol-input', value: newScope, onChange: (e) => setNewScope(e.target.value) },
                h('option', { value: 'local' }, t('memory.scopeLocal')),
                h('option', { value: 'colleague' }, t('memory.scopeColleague')),
                h('option', { value: 'shared' }, t('memory.scopeShared'))),
              h('label', { className: 'fcol-field-label' }, t('memory.newChatId')),
              h('input', { className: 'fcol-input fcol-mono', value: newChatId, onChange: (e) => setNewChatId(e.target.value), placeholder: 'oc_…' }),
              h('label', { className: 'fcol-field-label' }, t('memory.newKind')),
              h('select', { className: 'fcol-input', value: newKind, onChange: (e) => setNewKind(e.target.value) },
                ...['fact', 'preference', 'decision', 'todo', 'other'].map((kind) => h('option', { key: kind, value: kind }, t(`memory.kindLabel.${kind}`)))),
              h('label', { className: 'fcol-field-label' }, t('memory.newContent')),
              h('textarea', { className: 'fcol-input fcol-textarea', rows: 3, value: newContent, onChange: (e) => setNewContent(e.target.value), placeholder: t('memory.newContentPlaceholder'), maxLength: 2000 }),
              h('button', { type: 'submit', className: 'fcol-btn fcol-btn-primary', disabled: busy !== '' }, t('memory.newSave')))),
          h('details', { key: 'clear', className: 'fcol-section fcol-details' },
            h('summary', { className: 'fcol-section-title' }, t('memory.clearTitle')),
            h('p', { className: 'fcol-hint' }, t('memory.clearHint')),
            h('div', { className: 'fcol-field' },
              h('label', { className: 'fcol-field-label' }, t('memory.clearChatId')),
              h('input', { className: 'fcol-input fcol-mono', value: clearChatId, onChange: (e) => setClearChatId(e.target.value), placeholder: 'oc_…' })),
            h('div', { className: 'fcol-actions' },
              h('button', {
                type: 'button',
                className: `fcol-btn ${clearArmed ? 'fcol-btn-danger' : ''}`,
                disabled: busy !== '',
                onClick: () => void clearChatMemory(),
              }, t(clearArmed ? 'memory.confirmClear' : 'memory.clearButton')))),
        ] : null);
    }

    function DefaultsPanel({ t, value, reload }) {
      const [methodology, setMethodology] = useState(value ?? '');
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [resetArmed, setResetArmed] = useState(false);

      useEffect(() => {
        setMethodology(value ?? '');
      }, [value]);

      const save = async (event) => {
        event.preventDefault();
        setBusy('save');
        setError('');
        setNotice('');
        setResetArmed(false);
        try {
          await apiRequest('/defaults/save', { method: 'POST', body: { methodology: methodology.trim() } });
          setNotice(t('defaults.saved'));
          await reload();
        } catch (err) {
          setError(interpolate(t('defaults.failed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      const reset = async () => {
        if (!resetArmed) {
          setResetArmed(true);
          return;
        }
        setResetArmed(false);
        setBusy('reset');
        setError('');
        setNotice('');
        try {
          await apiRequest('/defaults/save', { method: 'POST', body: { methodology: '' } });
          setMethodology('');
          setNotice(t('defaults.resetDone'));
          await reload();
        } catch (err) {
          setError(interpolate(t('defaults.failed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      return h('section', { className: 'fcol-card' },
        h('h3', { className: 'fcol-card-title' }, t('defaults.title')),
        h('p', { className: 'fcol-hint' }, t('defaults.hint')),
        error ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, error) : null,
        notice ? h('div', { className: 'fcol-banner fcol-banner-success', role: 'status' }, notice) : null,
        h('form', { className: 'fcol-field', onSubmit: save },
          h('label', { className: 'fcol-field-label', htmlFor: 'fcol-defaults-methodology' }, t('defaults.field')),
          h('textarea', {
            id: 'fcol-defaults-methodology',
            className: 'fcol-input fcol-textarea',
            value: methodology,
            onChange: (e) => {
              setMethodology(e.target.value);
              setResetArmed(false);
            },
            placeholder: t('defaults.placeholder'),
            rows: 6,
            maxLength: 12000,
          }),
          h('div', { className: 'fcol-actions' },
            h('button', { type: 'submit', className: 'fcol-btn fcol-btn-primary', disabled: busy !== '' }, t(busy === 'save' ? 'btn.saving' : 'defaults.save')),
            value
              ? h('button', {
                type: 'button',
                className: `fcol-btn ${resetArmed ? 'fcol-btn-danger' : ''}`,
                disabled: busy !== '',
                onClick: () => void reset(),
              }, t(resetArmed ? 'defaults.confirmReset' : 'defaults.reset'))
              : null)));
    }

    function SecurityPanel({ t, value, reload }) {
      const [enabled, setEnabled] = useState(value === true);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');

      useEffect(() => {
        setEnabled(value === true);
      }, [value]);

      const save = async (event) => {
        event.preventDefault();
        setBusy('save');
        setError('');
        setNotice('');
        try {
          await apiRequest('/access-mode/save', { method: 'POST', body: { unrestrictedAccess: enabled } });
          setNotice(t('security.saved'));
          await reload();
        } catch (err) {
          setError(interpolate(t('security.failed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      return h('section', { className: 'fcol-card' },
        h('h3', { className: 'fcol-card-title' }, t('security.title')),
        h('p', { className: 'fcol-hint' }, t('security.hint')),
        error ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, error) : null,
        notice ? h('div', { className: 'fcol-banner fcol-banner-success', role: 'status' }, notice) : null,
        h('form', { className: 'fcol-field', onSubmit: save },
          h('label', { className: 'fcol-field-label', htmlFor: 'fcol-security-unrestricted' },
            h('input', {
              id: 'fcol-security-unrestricted',
              type: 'checkbox',
              checked: enabled,
              onChange: (e) => setEnabled(e.target.checked),
            }),
            ` ${t('security.toggle')}`),
          h('p', { className: 'fcol-hint' }, enabled ? t('security.warning') : t('security.disabled')),
          h('div', { className: 'fcol-actions' },
            h('button', { type: 'submit', className: 'fcol-btn fcol-btn-primary', disabled: busy !== '' }, t(busy === 'save' ? 'btn.saving' : 'security.save')))));
    }

    function CodingDelegationPanel({ t, value, reload }) {
      const [enabled, setEnabled] = useState(value?.enabled !== false);
      const [timeoutMinutes, setTimeoutMinutes] = useState(String(value?.timeoutMinutes ?? 30));
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const experts = Array.isArray(value?.experts) ? value.experts : [];

      useEffect(() => {
        setEnabled(value?.enabled !== false);
      }, [value?.enabled]);
      useEffect(() => {
        setTimeoutMinutes(String(value?.timeoutMinutes ?? 30));
      }, [value?.timeoutMinutes]);

      const save = async (event) => {
        event.preventDefault();
        setBusy('save');
        setError('');
        setNotice('');
        try {
          const minutes = Number(timeoutMinutes);
          await apiRequest('/coding-delegation/save', {
            method: 'POST',
            body: { codingDelegation: enabled, codingTimeoutMinutes: minutes },
          });
          setNotice(t('codingDelegation.saved'));
          await reload();
        } catch (err) {
          setError(interpolate(t('codingDelegation.failed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      return h('section', { className: 'fcol-card' },
        h('h3', { className: 'fcol-card-title' }, t('codingDelegation.title')),
        h('p', { className: 'fcol-hint' }, t('codingDelegation.hint')),
        error ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, error) : null,
        notice ? h('div', { className: 'fcol-banner fcol-banner-success', role: 'status' }, notice) : null,
        h('form', { className: 'fcol-field', onSubmit: save },
          h('label', { className: 'fcol-field-label', htmlFor: 'fcol-coding-delegation' },
            h('input', {
              id: 'fcol-coding-delegation',
              type: 'checkbox',
              checked: enabled,
              onChange: (e) => setEnabled(e.target.checked),
            }),
            ` ${t('codingDelegation.toggle')}`),
          h('p', { className: 'fcol-hint' }, enabled ? t('codingDelegation.enabledHint') : t('codingDelegation.disabledHint')),
          h('label', { className: 'fcol-field-label', htmlFor: 'fcol-coding-timeout' }, t('codingDelegation.timeoutLabel')),
          h('input', {
            id: 'fcol-coding-timeout',
            className: 'fcol-input',
            type: 'number',
            min: 1,
            max: 240,
            step: 1,
            value: timeoutMinutes,
            onChange: (e) => setTimeoutMinutes(e.target.value),
          }),
          h('p', { className: 'fcol-hint' }, t('codingDelegation.timeoutHint')),
          h('p', { className: 'fcol-hint' }, experts.length > 0
            ? `${t('codingDelegation.detected')}${experts.map((expert) => expert.label ?? expert.id ?? '').filter(Boolean).join('、')}`
            : t('codingDelegation.noExperts')),
          experts.length > 0 && value?.worktrees === false
            ? h('p', { className: 'fcol-hint' }, t('codingDelegation.noWorktreeService'))
            : null,
          h('div', { className: 'fcol-actions' },
            h('button', { type: 'submit', className: 'fcol-btn fcol-btn-primary', disabled: busy !== '' }, t(busy === 'save' ? 'btn.saving' : 'codingDelegation.save')))));
    }

    function SharedKnowledgePanel({ t, entries, reload }) {
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [editingId, setEditingId] = useState('');
      const [title, setTitle] = useState('');
      const [content, setContent] = useState('');
      const [armed, setArmed] = useState('');
      const list = Array.isArray(entries) ? entries : [];
      const resetForm = () => {
        setEditingId('');
        setTitle('');
        setContent('');
      };

      const save = async (event) => {
        event.preventDefault();
        setBusy('save');
        setError('');
        setNotice('');
        try {
          await apiRequest('/shared-knowledge/save', {
            method: 'POST',
            body: { ...(editingId ? { id: editingId } : {}), title, content },
          });
          setNotice(t('memory.sharedAdded'));
          resetForm();
          await reload();
        } catch (err) {
          setError(interpolate(t('memory.actionFailed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      const remove = async (entry) => {
        if (armed !== entry.id) {
          setArmed(entry.id);
          return;
        }
        setArmed('');
        setBusy(`remove:${entry.id}`);
        setError('');
        setNotice('');
        try {
          await apiRequest('/shared-knowledge/remove', {
            method: 'POST',
            body: { id: entry.id },
          });
          setNotice(t('memory.sharedRemoved'));
          await reload();
        } catch (err) {
          setError(interpolate(t('memory.actionFailed'), { error: err instanceof Error ? err.message : String(err) }));
        } finally {
          setBusy('');
        }
      };

      return h('section', { className: 'fcol-card' },
        h('h3', { className: 'fcol-card-title' }, t('memory.sharedTitle')),
        h('p', { className: 'fcol-hint' }, t('memory.sharedHint')),
        error ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, error) : null,
        notice ? h('div', { className: 'fcol-banner fcol-banner-success', role: 'status' }, notice) : null,
        list.length === 0
          ? h('p', { className: 'fcol-hint' }, t('memory.sharedEmpty'))
          : h('div', { className: 'fcol-message-list' }, list.map((entry) => h('div', { key: entry.id, className: 'fcol-message-row' },
            h('div', { className: 'fcol-message-meta' },
              h('span', { className: 'fcol-mono' }, entry.id),
              h('span', null, formatTime(entry.updatedAt))),
            h('div', { className: 'fcol-memory-text' }, `${entry.title}：${entry.content}`),
            h('div', { className: 'fcol-actions', style: { marginTop: '6px' } },
              h('button', {
                type: 'button',
                className: 'fcol-btn',
                disabled: busy !== '',
                onClick: () => { setEditingId(entry.id); setTitle(entry.title); setContent(entry.content); },
              }, t('memory.sharedEdit')),
              h('button', {
                type: 'button',
                className: `fcol-btn ${armed === entry.id ? 'fcol-btn-danger' : ''}`,
                disabled: busy !== '',
                onClick: () => void remove(entry),
              }, t(armed === entry.id ? 'memory.confirmDeleteShared' : 'memory.sharedDelete')))))),
        h('form', { className: 'fcol-field', onSubmit: save, style: { marginTop: '8px' } },
          h('label', { className: 'fcol-field-label', htmlFor: 'fcol-kb-title' }, t('memory.sharedTitleField')),
          h('input', { id: 'fcol-kb-title', className: 'fcol-input', value: title, onChange: (e) => setTitle(e.target.value), maxLength: 100 }),
          h('label', { className: 'fcol-field-label', htmlFor: 'fcol-kb-content' }, t('memory.sharedContent')),
          h('textarea', { id: 'fcol-kb-content', className: 'fcol-input fcol-textarea', value: content, onChange: (e) => setContent(e.target.value), rows: 3, maxLength: 4000 }),
          h('div', { className: 'fcol-actions' },
            h('button', { type: 'submit', className: 'fcol-btn fcol-btn-primary', disabled: busy !== '' }, t('memory.sharedSave')),
            editingId ? h('button', { type: 'button', className: 'fcol-btn', disabled: busy !== '', onClick: resetForm }, t('memory.cancel')) : null)));
    }

    function FeishuColleagueSettings({ t, close, startAiConfig }) {
      const [state, setState] = useState(null);
      const [loading, setLoading] = useState(true);
      const [actionError, setActionError] = useState('');
      const [notice, setNotice] = useState('');
      const [form, setForm] = useState(null);
      const [busyKey, setBusyKey] = useState('');
      const [removeArmed, setRemoveArmed] = useState('');
      const [reloadKey, setReloadKey] = useState(0);
      const [qrOpen, setQrOpen] = useState(false);
      const [qrChannel, setQrChannel] = useState('feishu');
      const [qrBrand, setQrBrand] = useState('feishu');
      const [qrTarget, setQrTarget] = useState(null);
      const [registration, setRegistration] = useState(null);
      const [qrBusy, setQrBusy] = useState(false);
      const [qrError, setQrError] = useState('');
      const [memoryOpenId, setMemoryOpenId] = useState('');
      const loadedRef = useRef(false);
      const tRef = useRef(t);
      tRef.current = t;

      const reload = useCallback(() => setReloadKey((value) => value + 1), []);

      useEffect(() => {
        let cancelled = false;
        const load = async () => {
          try {
            const next = await apiRequest('/state');
            if (cancelled) return;
            setState(next);
            loadedRef.current = true;
            setLoading(false);
          } catch (error) {
            if (cancelled) return;
            if (!loadedRef.current) {
              setLoading(false);
              setActionError(error instanceof Error ? error.message : tRef.current('errors.unknown'));
            }
          }
        };
        void load();
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible') void load();
        }, 3500);
        return () => {
          cancelled = true;
          clearInterval(timer);
        };
      }, [reloadKey]);

      useEffect(() => {
        if (!qrOpen || !registration || !REGISTRATION_ACTIVE.includes(registration.state)) return undefined;
        let cancelled = false;
        let timer = null;
        const poll = async () => {
          try {
            const qqFlow = registration?.channel === 'qq';
            const next = await apiRequest(qqFlow ? '/qq-registration/status' : '/registration/status');
            if (cancelled) return;
            setQrError('');
            setRegistration(next);
            if (next?.state === 'succeeded') {
              const qqSucceeded = next.channel === 'qq' || qqFlow;
              const noticeKey = qqSucceeded
                ? (next.mode === 'update' ? 'qr.qqUpdateNotice' : 'qr.qqNotice')
                : (next.mode === 'update' ? 'qr.updateNotice' : 'qr.notice');
              setNotice(tRef.current(noticeKey));
              reload();
              return;
            }
            if (REGISTRATION_ACTIVE.includes(next?.state)) {
              timer = setTimeout(poll, 1000);
            }
          } catch (error) {
            if (cancelled) return;
            setQrError(error instanceof Error ? error.message : tRef.current('qr.error'));
            timer = setTimeout(poll, 2000);
          }
        };
        timer = setTimeout(poll, 700);
        return () => {
          cancelled = true;
          if (timer) clearTimeout(timer);
        };
      }, [qrOpen, registration?.attemptId, registration?.state, reload]);

      const runAction = async (key, operation, successKey) => {
        setActionError('');
        setNotice('');
        setBusyKey(key);
        try {
          const next = await operation();
          if (next && Array.isArray(next.colleagues)) setState(next);
          if (successKey) setNotice(t(successKey));
          return next;
        } catch (error) {
          setActionError(error instanceof Error ? error.message : t('errors.unknown'));
          reload();
          return null;
        } finally {
          setBusyKey('');
        }
      };

      const saveColleague = async (payload) => {
        setActionError('');
        setNotice('');
        setBusyKey('save');
        try {
          const next = await apiRequest('/colleague', { method: 'POST', body: payload });
          setState(next);
          setForm(null);
          setNotice(t('notice.saved'));
        } finally {
          setBusyKey('');
        }
      };

      const openNewForm = () => {
        setForm({ kind: 'new' });
        setActionError('');
        setNotice('');
        setRemoveArmed('');
      };

      const openEditForm = (colleague) => {
        setForm({ kind: 'edit', colleague });
        setActionError('');
        setNotice('');
        setRemoveArmed('');
      };

      const toggleColleague = (colleague) => runAction(`toggle:${colleague.id}`, () => apiRequest('/colleague/toggle', {
        method: 'POST', body: { id: colleague.id, enabled: !colleague.enabled },
      }), colleague.enabled ? 'notice.disabled' : 'notice.enabled');

      const testColleague = (colleague) => runAction(`test:${colleague.id}`, async () => {
        const next = await apiRequest('/colleague/test', { method: 'POST', body: { id: colleague.id } });
        setState(next);
        setNotice(t(colleague.enabled ? 'notice.tested' : 'notice.testedDisabled'));
        return next;
      }, '');

      const allowGroup = (colleagueId, chatId) => runAction(`allow:${colleagueId}:${chatId}`, () => apiRequest('/groups/allow', {
        method: 'POST', body: { id: colleagueId, chatId, allowed: true },
      }), 'notice.allowed');

      const removeColleague = (colleague) => {
        if (removeArmed !== colleague.id) {
          setRemoveArmed(colleague.id);
          return;
        }
        setRemoveArmed('');
        void runAction(`remove:${colleague.id}`, () => apiRequest('/colleague/remove', {
          method: 'POST', body: { id: colleague.id },
        }), 'notice.removed');
      };

      const openQrPanel = (colleague = null) => {
        const channel = colleague?.channel === 'qq' ? 'qq' : 'feishu';
        setQrOpen(true);
        setQrChannel(channel);
        setQrTarget(colleague ? { id: colleague.id, label: colleague.label, appId: channel === 'qq' ? (colleague.qq?.appId ?? '') : (colleague.feishu?.appId ?? ''), channel } : null);
        setQrBrand(colleague?.feishu?.brand ?? 'feishu');
        setRegistration(null);
        setQrError('');
        setActionError('');
        setNotice('');
        setForm(null);
        setRemoveArmed('');
      };

      const closeQrPanel = () => {
        if (registration && REGISTRATION_ACTIVE.includes(registration.state)) {
          const cancelPath = registration.channel === 'qq' ? '/qq-registration/cancel' : '/registration/cancel';
          void apiRequest(cancelPath, { method: 'POST', body: {} }).catch(() => {});
        }
        setQrOpen(false);
        setQrTarget(null);
        setRegistration(null);
        setQrError('');
        setQrBusy(false);
      };

      const startRegistration = async () => {
        setQrBusy(true);
        setQrError('');
        try {
          const qqFlow = qrTarget ? qrTarget.channel === 'qq' : qrChannel === 'qq';
          const payload = qqFlow
            ? (qrTarget ? { colleagueId: qrTarget.id } : {})
            : (qrTarget ? { colleagueId: qrTarget.id } : { brand: qrBrand });
          const next = await apiRequest(qqFlow ? '/qq-registration/start' : '/registration/start', { method: 'POST', body: payload });
          setRegistration(next);
        } catch (error) {
          setQrError(error instanceof Error ? error.message : t('qr.error'));
        } finally {
          setQrBusy(false);
        }
      };

      const cancelRegistration = async () => {
        setQrBusy(true);
        setQrError('');
        try {
          const cancelPath = registration?.channel === 'qq' ? '/qq-registration/cancel' : '/registration/cancel';
          const next = await apiRequest(cancelPath, { method: 'POST', body: {} });
          setRegistration(next);
        } catch (error) {
          setQrError(error instanceof Error ? error.message : t('qr.error'));
        } finally {
          setQrBusy(false);
        }
      };

      const registrationStatusText = (reg, isUpdate) => {
        if (!reg || reg.state === 'idle') return '';
        if (reg.channel === 'qq') {
          if (reg.state === 'starting') return t(isUpdate ? 'qr.qqUpdateStarting' : 'qr.qqStarting');
          if (reg.state === 'qr_ready') return reg.expired ? t('qr.qqExpired') : t(isUpdate ? 'qr.qqUpdateScan' : 'qr.qqScan');
          if (reg.state === 'saving') return t(isUpdate ? 'qr.qqUpdateSaving' : 'qr.qqSaving');
          if (reg.state === 'cancelled') return t(isUpdate ? 'qr.qqUpdateCancelled' : 'qr.cancelled');
          return '';
        }
        if (reg.state === 'starting') return t(isUpdate ? 'qr.updateStarting' : 'qr.starting');
        if (reg.state === 'qr_ready') return t(isUpdate ? 'qr.updateScan' : 'qr.scan');
        if (reg.state === 'polling') return t(isUpdate ? 'qr.updatePolling' : 'qr.polling');
        if (reg.state === 'slow_down') return t('qr.slow_down');
        if (reg.state === 'domain_switched') return t(isUpdate ? 'qr.updateDomainSwitched' : 'qr.domain_switched');
        if (reg.state === 'saving') return t(isUpdate ? 'qr.updateSaving' : 'qr.saving');
        if (reg.state === 'cancelled') return t(isUpdate ? 'qr.updateCancelled' : 'qr.cancelled');
        return '';
      };

      const registrationErrorText = (reg, isUpdate) => {
        const code = reg?.error?.code;
        if (reg?.channel === 'qq') {
          if (code === 'qr_render_failed') return t('qr.errorRender');
          if (code === 'save_failed') return t(isUpdate ? 'qr.qqUpdateErrorSave' : 'qr.qqErrorSave');
          if (code === 'app_exists') return t('qr.qqErrorExists');
          if (code) return t(isUpdate ? 'qr.qqUpdateErrorFailed' : 'qr.qqErrorFailed');
          return '';
        }
        if (code === 'expired') return t('qr.expired');
        if (code === 'access_denied') return t(isUpdate ? 'qr.updateErrorDenied' : 'qr.errorDenied');
        if (code === 'qr_render_failed') return t('qr.errorRender');
        if (code === 'network_failed') return t(isUpdate ? 'qr.updateErrorNetwork' : 'qr.errorNetwork');
        if (code === 'save_failed') return t(isUpdate ? 'qr.updateErrorSave' : 'qr.errorSave');
        if (code === 'app_exists') return t('qr.errorExists');
        if (code) return t(isUpdate ? 'qr.updateErrorGeneric' : 'qr.errorGeneric');
        return '';
      };

      const renderQrPanel = () => {
        const reg = registration;
        const isUpdate = Boolean(qrTarget) || reg?.mode === 'update';
        const isQq = reg?.channel === 'qq' || (qrTarget ? qrTarget.channel === 'qq' : qrChannel === 'qq');
        const active = Boolean(reg && REGISTRATION_ACTIVE.includes(reg.state));
        const showBrandChooser = !isUpdate && !active && (!reg || reg.state !== 'succeeded');
        const showUpdateControls = isUpdate && !active && (!reg || reg.state !== 'succeeded');
        const statusText = registrationStatusText(reg, isUpdate);
        const errorText = qrError || registrationErrorText(reg, isUpdate);
        const targetLabel = qrTarget?.label ?? reg?.label ?? '';
        const targetAppId = qrTarget?.appId ?? reg?.appId ?? '';
        const children = [
          h('div', { className: 'fcol-card-head', key: 'head' },
            h('h3', { className: 'fcol-card-title' }, isUpdate
              ? interpolate(t(isQq ? 'qr.qqUpdateTitle' : 'qr.updateTitle'), { label: targetLabel })
              : t(isQq ? 'qr.qqTitle' : 'qr.title')),
            h('div', { className: 'fcol-actions' },
              active ? h('button', {
                type: 'button', className: 'fcol-btn', disabled: qrBusy, onClick: () => void cancelRegistration(),
              }, t('qr.cancel')) : null,
              h('button', { type: 'button', className: 'fcol-btn', onClick: closeQrPanel }, t('qr.close')))),
          h('p', { className: 'fcol-subtitle', key: 'intro' }, t(isUpdate ? (isQq ? 'qr.qqUpdateIntro' : 'qr.updateIntro') : (isQq ? 'qr.qqIntro' : 'qr.intro'))),
        ];
        if (isUpdate) {
          children.push(h('div', { className: 'fcol-hint', key: 'target' }, interpolate(t('qr.updateTarget'), {
            label: targetLabel,
            appId: targetAppId,
          })));
        }
        if (showBrandChooser) {
          children.push(h('div', { className: 'fcol-qr-controls', key: 'controls' },
            h(Field, { id: 'fcol-qr-brand', label: t('qr.brandLabel') },
              h('select', {
                id: 'fcol-qr-brand',
                className: 'fcol-input',
                value: qrChannel === 'qq' ? 'qq' : qrBrand,
                disabled: qrBusy,
                onChange: (event) => {
                  const value = event.target.value;
                  if (value === 'qq') {
                    setQrChannel('qq');
                    setQrBrand('feishu');
                  } else {
                    setQrChannel('feishu');
                    setQrBrand(value);
                  }
                },
              },
              h('option', { value: 'feishu' }, t('brand.feishu')),
              h('option', { value: 'lark' }, t('brand.lark')),
              h('option', { value: 'qq' }, t('channel.qq')))),
            h('button', {
              type: 'button',
              className: 'fcol-btn fcol-btn-primary',
              disabled: qrBusy,
              onClick: () => void startRegistration(),
            }, t(reg && reg.state !== 'succeeded' ? 'qr.retry' : (isQq ? 'qr.qqStart' : 'qr.start')))));
        }
        if (showUpdateControls) {
          children.push(h('div', { className: 'fcol-qr-controls', key: 'controls' },
            h('button', {
              type: 'button',
              className: 'fcol-btn fcol-btn-primary',
              disabled: qrBusy,
              onClick: () => void startRegistration(),
            }, t(reg && reg.state !== 'succeeded' ? 'qr.retry' : (isQq ? 'qr.qqUpdateStart' : 'qr.updateStart')))));
        }
        if (reg && reg.qrSvg) {
          children.push(h('div', { className: 'fcol-qr-stage', key: 'qr' },
            h('div', {
              className: 'fcol-qr-frame',
              role: 'img',
              'aria-label': t(isQq ? 'qr.qqScan' : 'qr.scan'),
              dangerouslySetInnerHTML: { __html: reg.qrSvg },
            }),
            reg.remainingSeconds !== null && reg.remainingSeconds !== undefined
              ? h('div', { className: 'fcol-hint' }, interpolate(t('qr.remaining'), { seconds: reg.remainingSeconds }))
              : null));
        }
        if (statusText) {
          children.push(h('div', { className: 'fcol-banner', role: 'status', key: 'status' }, statusText));
        }
        if (reg && reg.state === 'succeeded') {
          children.push(h('div', { className: 'fcol-banner fcol-banner-success', role: 'status', key: 'success' },
            h('strong', null, t(isUpdate ? (isQq ? 'qr.qqUpdateSucceededTitle' : 'qr.updateSucceededTitle') : (isQq ? 'qr.qqSucceededTitle' : 'qr.succeededTitle'))),
            h('div', null, t(isUpdate ? (isQq ? 'qr.qqUpdateSucceeded' : 'qr.updateSucceeded') : (isQq ? 'qr.qqSucceeded' : 'qr.succeeded'))),
            h('div', { className: 'fcol-mono fcol-break' }, interpolate(t('qr.createdAs'), {
              label: reg.label ?? '',
              appId: reg.appId ?? '',
            }))));
        }
        if (errorText) {
          children.push(h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert', key: 'error' }, errorText));
          if (reg && reg.appId && reg.error?.code === 'save_failed') {
            children.push(h('div', { className: 'fcol-mono fcol-break', key: 'appid' }, `App ID: ${reg.appId}`));
          }
        }
        children.push(h('div', { className: 'fcol-hint', key: 'note' }, t(isUpdate ? (isQq ? 'qr.qqUpdateNote' : 'qr.updateNote') : (isQq ? 'qr.qqNote' : 'qr.note'))));
        if (active) {
          children.push(h('div', { className: 'fcol-hint', key: 'close-hint' }, t(isUpdate ? 'qr.updateCloseHint' : 'qr.closeHint')));
        }
        return h('section', { className: 'fcol-card fcol-qr-card' }, children);
      };

      const renderRecent = (colleague) => {
        const messageRows = colleague.recentMessages.map((message) => {
          const meta = h('div', { className: 'fcol-message-meta' },
            h('span', null, formatTime(message.createdAt)),
            h('span', null, message.senderName || message.senderId || t('recent.unknownSender')),
            message.chatType === 'p2p' ? h('span', null, t('recent.direct')) : null,
            h('span', { className: 'fcol-mono' }, message.msgType));
          const text = h('div', { className: 'fcol-message-text' }, message.contentText ?? t('recent.nonText'));
          return h('div', { key: message.messageId, className: 'fcol-message-row' }, meta, text);
        });
        const rows = colleague.recentMessages.length === 0
          ? h('p', { className: 'fcol-hint' }, t('recent.empty'))
          : h('div', { className: 'fcol-message-list' }, messageRows);
        const summary = h('summary', { className: 'fcol-section-title' },
          `${t('recent.title')}（${colleague.recentMessages.length}）`);
        return h('details', { className: 'fcol-section fcol-details' }, summary, rows);
      };

      const formatElapsed = (ms) => {
        const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
        if (totalSeconds < 60) return interpolate(t('activity.durationSeconds'), { seconds: totalSeconds });
        const totalMinutes = Math.floor(totalSeconds / 60);
        if (totalMinutes < 60) {
          return interpolate(t('activity.durationMinutes'), { minutes: totalMinutes, seconds: totalSeconds % 60 });
        }
        return interpolate(t('activity.durationHours'), { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 });
      };

      const renderActivity = () => {
        const activity = state?.activity;
        if (!activity || activity.idle !== false) return null;
        const active = Array.isArray(activity.activeReplies) ? activity.activeReplies : [];
        const waiting = (activity.queuedBatches ?? 0) + (activity.pendingMessages ?? 0) > 0;
        const children = [
          h('strong', { key: 'title' }, t('activity.title')),
          ...active.map((entry) => h('div', { key: entry.id || `${entry.colleagueId}:${entry.chatId}`, className: 'fcol-message-text' },
            interpolate(t('activity.item'), {
              label: entry.colleagueLabel || entry.colleagueId || '',
              chat: entry.chatName || entry.chatId || t('activity.chatFallback'),
              duration: formatElapsed(entry.elapsedMs),
            }))),
        ];
        if (waiting) {
          children.push(h('div', { key: 'queued', className: 'fcol-hint' },
            interpolate(t('activity.queued'), {
              batches: activity.queuedBatches ?? 0,
              messages: activity.pendingMessages ?? 0,
            })));
        }
        children.push(h('div', { key: 'hint', className: 'fcol-hint' }, t('activity.hint')));
        return h('div', { className: 'fcol-banner fcol-banner-warn', role: 'status' }, children);
      };

      return h('div', { className: 'fcol-page' },
        h('style', null, STYLE_TEXT),
        h('header', { className: 'fcol-header' },
          h('div', { className: 'fcol-heading' },
            h('h2', { className: 'fcol-title' }, t('title')),
            h('p', { className: 'fcol-subtitle' }, t('subtitle'))),
          h('div', { className: 'fcol-actions' },
            h('button', { type: 'button', className: 'fcol-btn', onClick: reload }, t('refresh')),
            h('button', {
              type: 'button',
              className: 'fcol-btn',
              title: t('aiConfig.hint'),
              onClick: () => {
                if (typeof close === 'function') close();
                if (typeof startAiConfig === 'function') startAiConfig();
              },
            }, t('aiConfig.button')),
            h('button', { type: 'button', className: 'fcol-btn', onClick: () => openQrPanel() }, t('qr.open')),
            h('button', { type: 'button', className: 'fcol-btn fcol-btn-primary', onClick: openNewForm }, t('add')))),
        renderActivity(),
        actionError ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, actionError) : null,
        notice ? h('div', { className: 'fcol-banner fcol-banner-success', role: 'status' }, notice) : null,
        h(SecurityPanel, { t, value: state?.unrestrictedAccess === true, reload }),
        h(CodingDelegationPanel, { t, value: state?.codingDelegation, reload }),
        h(DefaultsPanel, { t, value: state?.defaults?.methodology ?? '', reload }),
        h(SharedKnowledgePanel, { t, entries: state?.sharedKnowledge ?? [], reload }),
        state?.loadError ? h('div', { className: 'fcol-banner fcol-banner-warn', role: 'status' },
          h('strong', null, t('loadErrorTitle')),
          h('div', null, state.loadError.message),
          state.loadError.backupPath ? h('div', { className: 'fcol-mono fcol-pre' }, `${t('backupPrefix')}${state.loadError.backupPath}`) : null) : null,
        form?.kind === 'new' ? h(ColleagueForm, {
          key: 'new',
          t,
          editing: null,
          workspaces: state?.dshWorkspaces ?? [],
          modelCatalog: state?.modelCatalog,
          busy: busyKey === 'save',
          onCancel: () => setForm(null),
          onSubmit: saveColleague,
        }) : null,
        qrOpen ? renderQrPanel() : null,
        loading ? h('div', { className: 'fcol-empty' }, t('loading')) : null,
        !loading && state && state.colleagues.length === 0 && !form ? h('div', { className: 'fcol-empty' },
          h('h3', { className: 'fcol-card-title' }, t('emptyTitle')),
          h('p', { className: 'fcol-subtitle' }, t('emptyDesc')),
          h('button', { type: 'button', className: 'fcol-btn fcol-btn-primary', onClick: openNewForm }, t('add'))) : null,
        state ? state.colleagues.map((colleague) => {
          const status = colleague.status ?? { state: 'stopped' };
          const working = busyKey === `toggle:${colleague.id}` || busyKey === `test:${colleague.id}` || busyKey === `remove:${colleague.id}` || busyKey.startsWith(`allow:${colleague.id}:`);
          const boundWorkspace = (state.dshWorkspaces ?? []).find((item) => item.id === colleague.workspaceId);
          if (form?.kind === 'edit' && form.colleague.id === colleague.id) {
            return h(ColleagueForm, {
              key: colleague.id,
              t,
              editing: colleague,
              workspaces: state?.dshWorkspaces ?? [],
              modelCatalog: state?.modelCatalog,
              busy: busyKey === 'save',
              onCancel: () => setForm(null),
              onSubmit: saveColleague,
            });
          }
          return h('section', { key: colleague.id, className: 'fcol-card' },
            h('div', { className: 'fcol-card-head' },
              h('div', { className: 'fcol-card-title-wrap' },
                h('h3', { className: 'fcol-card-title' }, colleague.label),
                h(StatusBadge, { status, t }),
                !colleague.enabled ? h('span', { className: 'fcol-badge fcol-tone-idle' }, t('pausedBadge')) : null,
                colleague.diagnosticEcho ? h('span', { className: 'fcol-badge fcol-tone-warn' }, t('diagBadge')) : null,
                colleague.groups?.requireAddedByToEnable === false ? h('span', { className: 'fcol-badge fcol-tone-success' }, t('autoEnableBadge')) : null,
                !colleague.secretConfigured ? h('span', { className: 'fcol-badge fcol-tone-error' }, t('secretMissing')) : null),
              h('div', { className: 'fcol-actions' },
                colleague.channel === 'qq'
                  ? h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => openQrPanel(colleague) }, t('qr.qqUpdateOpen'))
                  : h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => openQrPanel(colleague) }, t('qr.updateOpen')),
                h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => void toggleColleague(colleague) }, t(colleague.enabled ? 'btn.disable' : 'btn.enable')),
                h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => void testColleague(colleague) }, t(busyKey === `test:${colleague.id}` ? 'btn.testing' : 'btn.test')),
                h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => setMemoryOpenId((current) => (current === colleague.id ? '' : colleague.id)) }, t('memory.open')),
                h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => openEditForm(colleague) }, t('btn.edit')),
                h('button', { type: 'button', className: `fcol-btn ${removeArmed === colleague.id ? 'fcol-btn-danger' : ''}`, disabled: working, onClick: () => removeColleague(colleague) }, t(removeArmed === colleague.id ? 'btn.confirm' : 'btn.remove')))),
            h('div', { className: 'fcol-meta' },
      h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.appId')), h('span', { className: 'fcol-mono' }, colleague.channel === 'qq' ? (colleague.qq?.appId ?? '') : (colleague.feishu?.appId ?? ''))),
      h('div', null, h('span', { className: 'fcol-meta-key' }, t('channel.label')), h('span', null, t(`channel.${colleague.channel ?? 'feishu'}`))),
              colleague.channel === 'qq' ? null : h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.brand')), h('span', null, t(`brand.${colleague.feishu?.brand ?? 'feishu'}`))),
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.workspace')), h('span', { className: 'fcol-mono fcol-break' }, boundWorkspace ? `${boundWorkspace.title}（${boundWorkspace.mainDirectory}）` : colleague.workspace)),
              boundWorkspace ? h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.switchable')), h('span', null, interpolate(t('meta.switchableCount'), { count: colleague.switchableWorkspaceIds?.length ?? 0 }))) : null,
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.primaryModel')), h('span', { className: 'fcol-mono fcol-break' }, formatModelSelection(colleague.models?.primary, t('meta.followGlobalDefault')))),
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.auxiliaryModel')), h('span', { className: 'fcol-mono fcol-break' }, formatModelSelection(colleague.models?.auxiliary, t('meta.followSharedAuxiliary')))),
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.groups')), h('span', { className: 'fcol-mono fcol-break' }, colleague.groups.allow.length ? colleague.groups.allow.join(', ') : t('meta.noGroups')))),
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.approvers')), h('span', { className: 'fcol-mono fcol-break' }, colleague.approvals?.whitelist?.length ? interpolate(t('meta.approversCount'), { count: colleague.approvals.whitelist.length }) : t('meta.noApprovers'))),
            status.error ? h('div', { className: 'fcol-inline-error', role: 'alert' }, `${t('connectionError')}${status.error}`) : null,
            colleague.permissionNotice ? h('div', { className: 'fcol-inline-error', role: 'alert' }, formatPermissionNotice(colleague.permissionNotice, t)) : null,
            colleague.diagnosticEcho ? h('div', { className: 'fcol-hint fcol-section-note' }, t('diagHint')) : null,
            removeArmed === colleague.id ? h('div', { className: 'fcol-confirm', role: 'alert' },
              h('span', null, t('confirmRemove')),
              h('button', { type: 'button', className: 'fcol-btn', onClick: () => setRemoveArmed('') }, t('btn.cancel'))) : null,
            colleague.pendingGroups.length > 0 ? h('div', { className: 'fcol-section' },
              h('h4', { className: 'fcol-section-title' }, `${t('pending.title')}（${colleague.pendingGroups.length}）`),
              h('p', { className: 'fcol-hint' }, t('pending.hint')),
              colleague.pendingGroups.map((group) => h('div', { key: group.chatId, className: 'fcol-list-row' },
                h('span', { className: 'fcol-mono fcol-break' }, group.chatId),
                h('button', { type: 'button', className: 'fcol-btn fcol-btn-primary', disabled: working, onClick: () => void allowGroup(colleague.id, group.chatId) }, t('btn.allow'))))) : null,
            renderRecent(colleague),
            memoryOpenId === colleague.id ? h(MemoryPanel, {
              key: `memory:${colleague.id}`,
              t,
              colleague,
              onClose: () => setMemoryOpenId(''),
            }) : null,
          );
        }) : null);
    }

    const STYLE_TEXT = [
      '.fcol-page { display: flex; flex-direction: column; gap: 16px; width: 100%; max-width: 960px; color: var(--dsw-alias-label-primary); }',
      '.fcol-header, .fcol-card-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; }',
      '.fcol-heading { min-width: 240px; flex: 1 1 360px; }',
      '.fcol-title { margin: 0; font-size: 22px; line-height: 1.3; font-weight: 650; letter-spacing: -0.01em; }',
      '.fcol-subtitle { margin: 6px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.65; max-width: 72ch; }',
      '.fcol-card, .fcol-empty { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); padding: 16px; }',
      '.fcol-form { scroll-margin-top: 12px; }',
      '.fcol-empty { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }',
      '.fcol-card { display: flex; flex-direction: column; gap: 12px; }',
      '.fcol-card-title { margin: 0; font-size: 16px; line-height: 1.4; font-weight: 650; }',
      '.fcol-card-title-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }',
      '.fcol-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
      '.fcol-actions-end { justify-content: flex-end; }',
      '.fcol-btn { appearance: none; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.2; padding: 8px 12px; cursor: pointer; }',
      '.fcol-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }',
      '.fcol-btn:focus-visible, .fcol-input:focus-visible, summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }',
      '.fcol-btn:disabled { opacity: 0.55; cursor: default; }',
      '.fcol-btn-primary { border-color: var(--dsw-alias-label-primary); background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }',
      '.fcol-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-label-primary); opacity: 0.88; }',
      '.fcol-btn-danger { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }',
      '.fcol-badge { display: inline-flex; align-items: center; border: 1px solid currentColor; border-radius: 999px; padding: 2px 8px; font-size: 12px; line-height: 1.5; white-space: nowrap; }',
      '.fcol-tone-success { color: var(--dsw-alias-state-success-primary); }',
      '.fcol-tone-warn { color: var(--dsw-alias-state-warn-primary); }',
      '.fcol-tone-error { color: var(--dsw-alias-state-error-primary); }',
      '.fcol-tone-idle { color: var(--dsw-alias-state-idle-primary); }',
      '.fcol-meta { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px 20px; font-size: 13px; line-height: 1.6; }',
      '@media (min-width: 680px) { .fcol-meta { grid-template-columns: repeat(2, minmax(0, 1fr)); } }',
      '.fcol-meta-key { display: inline-block; margin-right: 8px; color: var(--dsw-alias-label-secondary); }',
      '.fcol-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }',
      '.fcol-break { overflow-wrap: anywhere; }',
      '.fcol-hint { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }',
      '.fcol-section { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1); }',
      '.fcol-section-note { margin-top: 2px; }',
      '.fcol-section-title { margin: 0; font-size: 13px; line-height: 1.5; font-weight: 600; }',
      'summary.fcol-section-title { cursor: pointer; user-select: none; }',
      '.fcol-list-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }',
      '.fcol-message-list { display: flex; flex-direction: column; gap: 8px; }',
      '.fcol-message-row { padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }',
      '.fcol-message-meta { display: flex; flex-wrap: wrap; gap: 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.5; }',
      '.fcol-message-text { margin-top: 4px; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }',
      '.fcol-memory-text { margin-top: 4px; font-size: 13px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }',
      '.fcol-inline-error { color: var(--dsw-alias-state-error-primary); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }',
      '.fcol-confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border: 1px solid var(--dsw-alias-state-warn-primary); border-radius: 8px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.6; }',
      '.fcol-banner { padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }',
      '.fcol-banner-error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }',
      '.fcol-banner-warn { border-color: var(--dsw-alias-state-warn-primary); }',
      '.fcol-banner-success { border-color: var(--dsw-alias-state-success-primary); }',
      '.fcol-pre { margin-top: 4px; white-space: pre-wrap; }',
      '.fcol-form-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px 16px; }',
      '@media (min-width: 680px) { .fcol-form-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }',
      '.fcol-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }',
      '.fcol-field-label { font-size: 13px; font-weight: 550; }',
      '.fcol-model-role { grid-column: 1 / -1; display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-base); }',
      '.fcol-model-head { display: flex; flex-direction: column; gap: 2px; }',
      '.fcol-model-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px 12px; }',
      '.fcol-input { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.5; padding: 8px 10px; }',
      '.fcol-textarea { resize: vertical; min-height: 76px; }',
      '.fcol-checks { display: flex; flex-direction: column; gap: 8px; }',
      '.fcol-check { display: flex; align-items: flex-start; gap: 8px; font-size: 13px; line-height: 1.5; cursor: pointer; }',
      '.fcol-check input { margin-top: 3px; accent-color: var(--dsw-alias-brand-primary); }',
      '.fcol-qr-controls { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; }',
      '.fcol-qr-controls .fcol-field { min-width: 160px; }',
      '.fcol-qr-stage { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }',
      '.fcol-qr-frame { width: fit-content; padding: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: #ffffff; }',
      '.fcol-qr-frame svg { display: block; width: 220px; height: 220px; }',
    ].join('\n');

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'sessions'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: FLAT_ZH, en: FLAT_EN }), 'dsh-colleague-agent: locale dictionaries');
        const t = ctx.locale.bind(NS);
        const startAiConfig = () => {
          ctx.uiWorkspace.startSession(undefined, {
            prompt: t('aiConfig.prompt'),
            whenDraftExists: 'append',
          });
        };
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'colleague-agent',
          order: 22,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ t, startAiConfig }),
        }, FeishuColleagueSettings));
        const sessions = ctx.sessions ?? (typeof ctx.get === 'function' ? ctx.get('sessions') : null);
        let lastSessionRefreshAt = 0;
        const refreshSessions = () => {
          if (typeof sessions?.refresh !== 'function') return;
          const now = Date.now();
          if (now - lastSessionRefreshAt < 1000) return;
          lastSessionRefreshAt = now;
          Promise.resolve()
            .then(() => sessions.refresh())
            .catch((error) => console.warn('[colleague-agent] 刷新侧边栏会话列表失败', error));
        };
        // DSH 侧边栏的会话列表依赖不可重放的增量事件更新，漏事件后要等连接重建才会补拉；
        // 窗口回到前台时主动刷新一次，避免要重开窗口才看见新会话。
        ctx.effect(() => {
          const target = typeof window !== 'undefined' ? window : null;
          const doc = typeof document !== 'undefined' ? document : null;
          const onVisibility = () => { if (doc?.visibilityState === 'visible') refreshSessions(); };
          const onFocus = () => refreshSessions();
          if (typeof doc?.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility);
          if (typeof target?.addEventListener === 'function') target.addEventListener('focus', onFocus);
          return () => {
            if (typeof doc?.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility);
            if (typeof target?.removeEventListener === 'function') target.removeEventListener('focus', onFocus);
          };
        }, 'dsh-colleague-agent: session list refresh');
        // DSH Desktop 的 Electron 窗口没有可用的页面刷新入口，也不消费 Web 的 HMR 流；
        // 这里轮询宿主侧的客户端 bundle 版本，发现变化时用 DSH 的 entries.reload 原位替换自身。
        const modules = typeof ctx.get === 'function' ? ctx.get('modules') : ctx.modules;
        if (modules?.entries?.reload && typeof fetch === 'function' && typeof setInterval === 'function') {
          ctx.effect(() => {
            let lastRev = null;
            let lastSessionRev = null;
            let reloading = false;
            let stopped = false;
            const timer = setInterval(async () => {
              if (stopped || reloading) return;
              if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
              try {
                const response = await fetch('api/colleague-agent/client-revision', { credentials: 'same-origin', cache: 'no-store' });
                if (!response?.ok) return;
                const payload = await response.json();
                if (stopped) return;
                const sessionRev = payload?.sessionRev ?? null;
                if (sessionRev !== null) {
                  if (lastSessionRev !== null && sessionRev !== lastSessionRev) refreshSessions();
                  lastSessionRev = sessionRev;
                }
                const rev = typeof payload?.rev === 'string' && payload.rev !== '' ? payload.rev : null;
                if (rev === null) return;
                if (lastRev === null) { lastRev = rev; return; }
                if (rev === lastRev) return;
                lastRev = rev;
                reloading = true;
                await modules.entries.reload('dsh-colleague-agent', rev);
              } catch (error) {
                if (!stopped) console.warn('[colleague-agent] 界面自动热更新失败，将在下次版本变化时重试', error);
              } finally {
                reloading = false;
              }
            }, 2000);
            return () => {
              stopped = true;
              clearInterval(timer);
            };
          }, 'dsh-colleague-agent: client auto reload');
        }
      },
    };
  },
});
