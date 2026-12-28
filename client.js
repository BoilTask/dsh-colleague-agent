window.__ModuleLoader__.load({
  id: 'dsh-feishu-colleague',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const NS = 'feishu-colleague';
    const API_BASE = 'api/feishu-colleague';

    const ZH = {
      nav: 'AI 同事',
      title: 'AI 同事',
      subtitle: '每位飞书应用对应一位独立同事。当前为第一批接入底座：只验证配置、长连接和收发，尚未接入正式 AI 回复、记忆与工具审批。',
      loading: '正在读取配置…',
      refresh: '刷新',
      add: '添加同事',
      emptyTitle: '还没有接入同事',
      emptyDesc: '先在飞书开发者后台创建自建应用，开启机器人能力和长连接，再把 App ID 与 App Secret 填到这里。',
      loadErrorTitle: '配置读取提示',
      backupPrefix: '损坏文件备份：',
      status: { stopped: '已停用', connecting: '连接中', connected: '已连接', reconnecting: '重连中', failed: '连接失败', unknown: '状态未知' },
      secretConfigured: 'App Secret 已保存',
      secretMissing: 'App Secret 未配置',
      diagBadge: '诊断回声已开启',
      pausedBadge: '已暂停',
      btn: { enable: '启用', disable: '暂停', test: '测试连接', testing: '测试中…', edit: '编辑', remove: '移除', confirm: '确认移除', cancel: '取消', allow: '允许此群', allowed: '已允许', save: '保存', saving: '保存中…' },
      meta: { appId: 'App ID', brand: '平台', workspace: '工作区', groups: '允许的群', noGroups: '尚未允许任何群', defaultWorkspace: '默认工作区', name: '机器人' },
      brand: { feishu: '飞书', lark: 'Lark' },
      pending: { title: '待启用群', hint: '这些群里的消息还没有被处理。允许后，新消息才会写入该同事的本地记录。' },
      recent: { title: '最近入站消息', empty: '还没有收到入站消息。', nonText: '非文本消息', unknownSender: '未知发送者' },
      diagHint: '诊断回声开启后，被 @ 的文本消息会收到一条固定回声，只用于验证飞书收发闭环。',
      form: {
        newTitle: '添加同事',
        editTitle: '编辑同事',
        label: '显示名',
        labelPlaceholder: '例如：小同',
        brand: '平台',
        appId: 'App ID',
        appIdPlaceholder: 'cli_...',
        secret: 'App Secret',
        secretNew: '必填，只保存到 DSH 凭据库，不会回显或写入配置文件。',
        secretEdit: '留空则保持现有 App Secret 不变。',
        secretPlaceholderNew: '粘贴应用的 App Secret',
        secretPlaceholderEdit: '不修改请留空',
        persona: '人设（可选）',
        personaPlaceholder: '描述它的角色和说话方式，后续接入 AI 回复时使用。',
        workspace: '工作区（可选）',
        workspacePlaceholder: '留空使用默认的 dsh-colleagues/<id> 目录',
        enabled: '保存后启用连接',
        diagnostic: '开启诊断回声（仅用于测试）',
        diagnosticHint: '只回复 @ 它的文本消息，不会自动判断是否值得回复。',
      },
      errors: { label: '请填写显示名。', appId: 'App ID 应以 cli_ 开头。', secret: '首次保存需要填写 App Secret。', unknown: '操作失败，请重试。' },
      notice: { saved: '已保存配置。', enabled: '已启用连接。', disabled: '已暂停连接。', tested: '连接测试通过。', testedDisabled: '凭据验证通过；当前已暂停，未建立长连接。', allowed: '已允许这个群。', removed: '已移除同事配置；本地数据库和工作区保留。' },
      confirmRemove: '移除只删除插件配置和 App Secret，不删除本地数据库与工作区。确定移除吗？',
      connectionError: '连接错误：',
    };

    const EN = {
      nav: 'AI colleagues',
      title: 'AI colleagues',
      subtitle: 'Each Feishu app maps to one independent colleague. This first milestone validates config, the long connection, and message I/O only; AI replies, memory, and tool approvals come later.',
      loading: 'Loading configuration…',
      refresh: 'Refresh',
      add: 'Add colleague',
      emptyTitle: 'No colleagues connected yet',
      emptyDesc: 'Create a custom app in the Feishu developer console, enable bot capability and long connection, then enter its App ID and App Secret here.',
      loadErrorTitle: 'Configuration notice',
      backupPrefix: 'Backup of the unreadable file: ',
      status: { stopped: 'Stopped', connecting: 'Connecting', connected: 'Connected', reconnecting: 'Reconnecting', failed: 'Connection failed', unknown: 'Unknown' },
      secretConfigured: 'App Secret saved',
      secretMissing: 'App Secret missing',
      diagBadge: 'Diagnostic echo on',
      pausedBadge: 'Paused',
      btn: { enable: 'Enable', disable: 'Pause', test: 'Test connection', testing: 'Testing…', edit: 'Edit', remove: 'Remove', confirm: 'Confirm removal', cancel: 'Cancel', allow: 'Allow this group', allowed: 'Allowed', save: 'Save', saving: 'Saving…' },
      meta: { appId: 'App ID', brand: 'Platform', workspace: 'Workspace', groups: 'Allowed groups', noGroups: 'No groups allowed yet', defaultWorkspace: 'Default workspace', name: 'Bot' },
      brand: { feishu: 'Feishu', lark: 'Lark' },
      pending: { title: 'Groups awaiting approval', hint: 'Messages in these groups are not processed yet. Allow a group to start storing that colleague’s local records for new messages.' },
      recent: { title: 'Recent inbound messages', empty: 'No inbound messages yet.', nonText: 'Non-text message', unknownSender: 'Unknown sender' },
      diagHint: 'With diagnostic echo on, a text message that mentions the bot receives one fixed echo so you can verify the Feishu round trip.',
      form: {
        newTitle: 'Add colleague',
        editTitle: 'Edit colleague',
        label: 'Display name',
        labelPlaceholder: 'e.g. Alex',
        brand: 'Platform',
        appId: 'App ID',
        appIdPlaceholder: 'cli_...',
        secret: 'App Secret',
        secretNew: 'Required. Stored only in the DSH credential store; never shown again or written to the config file.',
        secretEdit: 'Leave blank to keep the current App Secret.',
        secretPlaceholderNew: 'Paste the app App Secret',
        secretPlaceholderEdit: 'Leave blank to keep it',
        persona: 'Persona (optional)',
        personaPlaceholder: 'Describe its role and tone; used when AI replies are connected.',
        workspace: 'Workspace (optional)',
        workspacePlaceholder: 'Leave blank for the default dsh-colleagues/<id> directory',
        enabled: 'Enable connection after saving',
        diagnostic: 'Enable diagnostic echo (testing only)',
        diagnosticHint: 'Replies only to text messages that mention it; it does not judge whether a reply is warranted.',
      },
      errors: { label: 'Enter a display name.', appId: 'App ID must start with cli_.', secret: 'Enter an App Secret for the first save.', unknown: 'Operation failed. Try again.' },
      notice: { saved: 'Configuration saved.', enabled: 'Connection enabled.', disabled: 'Connection paused.', tested: 'Connection test passed.', testedDisabled: 'Credentials are valid; the colleague is paused, so no long connection was opened.', allowed: 'Group allowed.', removed: 'Colleague removed; local database and workspace were kept.' },
      confirmRemove: 'Removal deletes only the plugin configuration and App Secret. The local database and workspace are kept. Remove anyway?',
      connectionError: 'Connection error: ',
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

    async function apiRequest(path, options = {}) {
      const { method = 'GET', body } = options;
      let response;
      try {
        response = await fetch(`${API_BASE}${path}`, {
          method,
          cache: 'no-store',
          credentials: 'same-origin',
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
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

    function ColleagueForm({ t, editing, busy, onCancel, onSubmit }) {
      const [label, setLabel] = useState(editing?.label ?? '');
      const [brand, setBrand] = useState(editing?.feishu?.brand ?? 'feishu');
      const [appId, setAppId] = useState(editing?.feishu?.appId ?? '');
      const [appSecret, setAppSecret] = useState('');
      const [persona, setPersona] = useState(editing?.persona ?? '');
      const [workspace, setWorkspace] = useState(editing?.workspace ?? '');
      const [enabled, setEnabled] = useState(editing?.enabled ?? true);
      const [diagnosticEcho, setDiagnosticEcho] = useState(editing?.diagnosticEcho ?? false);
      const [formError, setFormError] = useState('');

      const submit = async (event) => {
        event.preventDefault();
        setFormError('');
        const cleanLabel = label.trim();
        const cleanAppId = appId.trim();
        if (!cleanLabel) { setFormError(t('errors.label')); return; }
        if (!/^cli_[A-Za-z0-9_-]+$/.test(cleanAppId)) { setFormError(t('errors.appId')); return; }
        if (!editing && appSecret.trim() === '') { setFormError(t('errors.secret')); return; }
        const payload = {
          ...(editing ? { id: editing.id } : {}),
          label: cleanLabel,
          feishu: { brand, appId: cleanAppId },
          persona: persona.trim(),
          workspace: workspace.trim(),
          enabled,
          diagnosticEcho,
        };
        if (appSecret.trim() !== '') payload.appSecret = appSecret.trim();
        try {
          await onSubmit(payload);
        } catch (error) {
          setFormError(error instanceof Error ? error.message : t('errors.unknown'));
        }
      };

      return h('form', { className: 'fcol-card fcol-form', onSubmit: submit, noValidate: true },
        h('h3', { className: 'fcol-card-title' }, t(editing ? 'form.editTitle' : 'form.newTitle')),
        h('div', { className: 'fcol-form-grid' },
          h(Field, { id: 'fcol-label', label: t('form.label') },
            h('input', { id: 'fcol-label', className: 'fcol-input', value: label, onChange: (e) => setLabel(e.target.value), placeholder: t('form.labelPlaceholder'), maxLength: 40, autoComplete: 'off' })),
          h(Field, { id: 'fcol-brand', label: t('form.brand') },
            h('select', { id: 'fcol-brand', className: 'fcol-input', value: brand, onChange: (e) => setBrand(e.target.value) },
              h('option', { value: 'feishu' }, t('brand.feishu')),
              h('option', { value: 'lark' }, t('brand.lark')))),
          h(Field, { id: 'fcol-appid', label: t('form.appId') },
            h('input', { id: 'fcol-appid', className: 'fcol-input fcol-mono', value: appId, onChange: (e) => setAppId(e.target.value), placeholder: t('form.appIdPlaceholder'), autoComplete: 'off', spellCheck: false })),
          h(Field, { id: 'fcol-secret', label: t('form.secret'), hint: t(editing ? 'form.secretEdit' : 'form.secretNew') },
            h('input', { id: 'fcol-secret', className: 'fcol-input', type: 'password', value: appSecret, onChange: (e) => setAppSecret(e.target.value), placeholder: t(editing ? 'form.secretPlaceholderEdit' : 'form.secretPlaceholderNew'), autoComplete: 'new-password' })),
          h(Field, { id: 'fcol-persona', label: t('form.persona') },
            h('textarea', { id: 'fcol-persona', className: 'fcol-input fcol-textarea', value: persona, onChange: (e) => setPersona(e.target.value), placeholder: t('form.personaPlaceholder'), rows: 3, maxLength: 6000 })),
          h(Field, { id: 'fcol-workspace', label: t('form.workspace') },
            h('input', { id: 'fcol-workspace', className: 'fcol-input fcol-mono', value: workspace, onChange: (e) => setWorkspace(e.target.value), placeholder: t('form.workspacePlaceholder'), autoComplete: 'off', spellCheck: false })),
        ),
        h('div', { className: 'fcol-checks' },
          h('label', { className: 'fcol-check' },
            h('input', { type: 'checkbox', checked: enabled, onChange: (e) => setEnabled(e.target.checked) }),
            h('span', null, t('form.enabled'))),
          h('div', null,
            h('label', { className: 'fcol-check' },
              h('input', { type: 'checkbox', checked: diagnosticEcho, onChange: (e) => setDiagnosticEcho(e.target.checked) }),
              h('span', null, t('form.diagnostic'))),
            h('div', { className: 'fcol-hint' }, t('form.diagnosticHint')))),
        formError ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, formError) : null,
        h('div', { className: 'fcol-actions fcol-actions-end' },
          h('button', { type: 'button', className: 'fcol-btn', onClick: onCancel, disabled: busy }, t('btn.cancel')),
          h('button', { type: 'submit', className: 'fcol-btn fcol-btn-primary', disabled: busy }, t(busy ? 'btn.saving' : 'btn.save'))));
    }

    function FeishuColleagueSettings({ t }) {
      const [state, setState] = useState(null);
      const [loading, setLoading] = useState(true);
      const [actionError, setActionError] = useState('');
      const [notice, setNotice] = useState('');
      const [form, setForm] = useState(null);
      const [busyKey, setBusyKey] = useState('');
      const [removeArmed, setRemoveArmed] = useState('');
      const [reloadKey, setReloadKey] = useState(0);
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
        await runAction('save', async () => {
          const next = await apiRequest('/colleague', { method: 'POST', body: payload });
          setState(next);
          setForm(null);
          setNotice(t('notice.saved'));
          return next;
        }, '');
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

      const editing = form?.kind === 'edit' ? form.colleague : null;

      const renderRecent = (colleague) => {
        const messageRows = colleague.recentMessages.map((message) => {
          const meta = h('div', { className: 'fcol-message-meta' },
            h('span', null, formatTime(message.createdAt)),
            h('span', null, message.senderName || message.senderId || t('recent.unknownSender')),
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

      return h('div', { className: 'fcol-page' },
        h('style', null, STYLE_TEXT),
        h('header', { className: 'fcol-header' },
          h('div', { className: 'fcol-heading' },
            h('h2', { className: 'fcol-title' }, t('title')),
            h('p', { className: 'fcol-subtitle' }, t('subtitle'))),
          h('div', { className: 'fcol-actions' },
            h('button', { type: 'button', className: 'fcol-btn', onClick: reload }, t('refresh')),
            h('button', { type: 'button', className: 'fcol-btn fcol-btn-primary', onClick: () => { setForm({ kind: 'new' }); setRemoveArmed(''); setActionError(''); setNotice(''); } }, t('add')))),
        actionError ? h('div', { className: 'fcol-banner fcol-banner-error', role: 'alert' }, actionError) : null,
        notice ? h('div', { className: 'fcol-banner fcol-banner-success', role: 'status' }, notice) : null,
        state?.loadError ? h('div', { className: 'fcol-banner fcol-banner-warn', role: 'status' },
          h('strong', null, t('loadErrorTitle')),
          h('div', null, state.loadError.message),
          state.loadError.backupPath ? h('div', { className: 'fcol-mono fcol-pre' }, `${t('backupPrefix')}${state.loadError.backupPath}`) : null) : null,
        form ? h(ColleagueForm, {
          t,
          editing,
          busy: busyKey === 'save',
          onCancel: () => setForm(null),
          onSubmit: saveColleague,
        }) : null,
        loading ? h('div', { className: 'fcol-empty' }, t('loading')) : null,
        !loading && state && state.colleagues.length === 0 && !form ? h('div', { className: 'fcol-empty' },
          h('h3', { className: 'fcol-card-title' }, t('emptyTitle')),
          h('p', { className: 'fcol-subtitle' }, t('emptyDesc')),
          h('button', { type: 'button', className: 'fcol-btn fcol-btn-primary', onClick: () => setForm({ kind: 'new' }) }, t('add'))) : null,
        state ? state.colleagues.map((colleague) => {
          const status = colleague.status ?? { state: 'stopped' };
          const working = busyKey === `toggle:${colleague.id}` || busyKey === `test:${colleague.id}` || busyKey === `remove:${colleague.id}` || busyKey.startsWith(`allow:${colleague.id}:`);
          return h('section', { key: colleague.id, className: 'fcol-card' },
            h('div', { className: 'fcol-card-head' },
              h('div', { className: 'fcol-card-title-wrap' },
                h('h3', { className: 'fcol-card-title' }, colleague.label),
                h(StatusBadge, { status, t }),
                !colleague.enabled ? h('span', { className: 'fcol-badge fcol-tone-idle' }, t('pausedBadge')) : null,
                colleague.diagnosticEcho ? h('span', { className: 'fcol-badge fcol-tone-warn' }, t('diagBadge')) : null,
                !colleague.secretConfigured ? h('span', { className: 'fcol-badge fcol-tone-error' }, t('secretMissing')) : null),
              h('div', { className: 'fcol-actions' },
                h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => void toggleColleague(colleague) }, t(colleague.enabled ? 'btn.disable' : 'btn.enable')),
                h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => void testColleague(colleague) }, t(busyKey === `test:${colleague.id}` ? 'btn.testing' : 'btn.test')),
                h('button', { type: 'button', className: 'fcol-btn', disabled: working, onClick: () => { setRemoveArmed(''); setForm({ kind: 'edit', colleague }); } }, t('btn.edit')),
                h('button', { type: 'button', className: `fcol-btn ${removeArmed === colleague.id ? 'fcol-btn-danger' : ''}`, disabled: working, onClick: () => removeColleague(colleague) }, t(removeArmed === colleague.id ? 'btn.confirm' : 'btn.remove')))),
            h('div', { className: 'fcol-meta' },
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.appId')), h('span', { className: 'fcol-mono' }, colleague.feishu.appId)),
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.brand')), h('span', null, t(`brand.${colleague.feishu.brand}`))),
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.workspace')), h('span', { className: 'fcol-mono fcol-break' }, colleague.workspace)),
              h('div', null, h('span', { className: 'fcol-meta-key' }, t('meta.groups')), h('span', { className: 'fcol-mono fcol-break' }, colleague.groups.allow.length ? colleague.groups.allow.join(', ') : t('meta.noGroups')))),
            status.error ? h('div', { className: 'fcol-inline-error', role: 'alert' }, `${t('connectionError')}${status.error}`) : null,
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
      '.fcol-input { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.5; padding: 8px 10px; }',
      '.fcol-textarea { resize: vertical; min-height: 76px; }',
      '.fcol-checks { display: flex; flex-direction: column; gap: 8px; }',
      '.fcol-check { display: flex; align-items: flex-start; gap: 8px; font-size: 13px; line-height: 1.5; cursor: pointer; }',
      '.fcol-check input { margin-top: 3px; accent-color: var(--dsw-alias-brand-primary); }',
    ].join('\n');

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: FLAT_ZH, en: FLAT_EN }), 'feishu-colleague: locale dictionaries');
        const t = ctx.locale.bind(NS);
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'feishu-colleague',
          order: 22,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ t }),
        }, FeishuColleagueSettings));
      },
    };
  },
});
