import { redactSensitiveText } from './outbound-policy.js';
import { describeToolCall, stripActionEllipsis } from './tool-title.js';
import { createTranslator, registerTranslations } from './i18n.js';

const t = createTranslator('cards');

registerTranslations('cards', {
  'outcome.thinking': { zh: '正在处理…', en: 'Working…' },
  'outcome.queued': { zh: '已排队', en: 'Queued' },
  'outcome.failure': { zh: '抱歉，这次没能生成回复，请稍后再试。', en: 'Sorry, I could not generate a reply this time. Please try again later.' },
  'outcome.cancelled': { zh: '已取消这次回复。', en: 'This reply was cancelled.' },
  'outcome.interrupted': { zh: '插件正在重载或服务重启，这次回复被中断；请稍后重新发送。', en: 'The plugin is reloading or the service restarted, so this reply was interrupted. Please send it again later.' },
  'outcome.agentInterrupted': { zh: '这次回复被中断；发送「继续」可接着做，或稍后重新发送。', en: 'This reply was interrupted. Send “continue” to resume, or send it again later.' },
  'outcome.interruptedByUser': { zh: '已按你的要求中断这次回复，接下来按新消息继续。', en: 'This reply was interrupted at your request. Continuing with the new message.' },
  'outcome.merged': { zh: '已并入这条回复', en: 'Merged into this reply' },
  'outcome.incorporated': { zh: '已在纳入之前的对话里', en: 'Included in the conversation above' },
  'outcome.silent': { zh: '本轮未回复', en: 'No reply this round' },
  'status.thinking': { zh: '正在处理…', en: 'Working…' },
  'status.answering': { zh: '正在整理回答…', en: 'Drafting the answer…' },
  'status.tool': { zh: '正在调用工具…', en: 'Calling a tool…' },
  'status.waiting-approval': { zh: '等待你的审批…', en: 'Waiting for your approval…' },
  'status.finalizing': { zh: '正在整理回答…', en: 'Finalizing the answer…' },
  'hint.thinking': { zh: '正在理解问题，规划下一步…', en: 'Understanding the request and planning the next step…' },
  'hint.tool': { zh: '正在准备工具调用…', en: 'Preparing a tool call…' },
  'hint.toolRunning': { zh: '正在执行这一步…', en: 'Running this step…' },
  'hint.answering': { zh: '正在组织回答…', en: 'Composing the answer…' },
  'hint.finalizing': { zh: '正在整理回答…', en: 'Finalizing the answer…' },
  'hint.waiting-approval': { zh: '等待你的确认后继续', en: 'Waiting for your confirmation to continue' },
  'reasoningPrefix': { zh: '思考：', en: 'Thinking: ' },
  'aiColleague': { zh: 'AI 同事', en: 'AI colleague' },
  'tool': { zh: '工具', en: 'Tool' },
  'listSeparator': { zh: '、', en: ', ' },
  'elapsed': { zh: '已用时 {duration}', en: 'Elapsed {duration}' },
  'duration.seconds': { zh: '{seconds} 秒', en: '{seconds}s' },
  'duration.minutes': { zh: '{minutes} 分', en: '{minutes}m' },
  'duration.minutesSeconds': { zh: '{minutes} 分 {seconds} 秒', en: '{minutes}m {seconds}s' },
  'truncated': { zh: '{text}\n\n…（内容较长，完成后继续发送）', en: '{text}\n\n… (Long content; continuing in the next card when ready)' },
  'continuation.perfHint': { zh: '性能用量见第 1 张卡', en: 'See card 1 for performance usage' },
  'perf.firstToken': { zh: '首字 {latency}', en: 'First token {latency}' },
  'perf.input': { zh: '输入 tokens', en: 'Input tokens' },
  'perf.output': { zh: '输出 tokens', en: 'Output tokens' },
  'perf.cacheRead': { zh: '缓存读取', en: 'Cache read' },
  'perf.cacheHit': { zh: '缓存命中', en: 'Cache hit' },
  'perf.model': { zh: '模型 {routes}', en: 'Model {routes}' },
  'perf.ttft': { zh: '首字延迟 {latency}', en: 'Time to first token {latency}' },
  'perf.llm': { zh: '模型耗时 {latency}', en: 'Model time {latency}' },
  'perf.cacheWrite': { zh: '缓存写入 {count}', en: 'Cache write {count}' },
  'perf.reasoning': { zh: '含推理 {count} tokens', en: 'Reasoning {count} tokens' },
  'perf.noSubtaskUsage': { zh: '不含子任务用量', en: 'Excludes subtask usage' },
  'perf.incomplete': { zh: '部分请求缺少用量或未正常收尾，未汇总 tokens', en: 'Some requests returned no usage or did not finish; token totals are withheld' },
  'perf.unavailable': { zh: '本次未返回用量数据', en: 'Usage data was not returned for this run' },
  'perf.cacheReadMissing': { zh: '缓存读取与命中率未提供', en: 'Cache read and hit rate not provided' },
  'perf.title': { zh: '性能用量', en: 'Performance' },
  'perf.titleWith': { zh: '性能用量 · <font color=\'grey\'>{summary}</font>', en: 'Performance · <font color=\'grey\'>{summary}</font>' },
  'workspace.new': { zh: '新工作区', en: 'New workspace' },
  'workspace.switched': { zh: '已切换到工作区「{title}」{cwd}', en: 'Switched to workspace “{title}”{cwd}' },
  'workspace.cwdSuffix': { zh: '（{cwd}）', en: ' ({cwd})' },
  'waitingSubtasks': { zh: '等待子任务完成…', en: 'Waiting for subtasks…' },
  'runningAction': { zh: '正在{action}…', en: '{action}…' },
  'step.failed': { zh: '失败', en: 'failed' },
  'step.aborted': { zh: '已中断', en: 'interrupted' },
  'step.running': { zh: '进行中', en: 'in progress' },
  'subtask.callingTool': { zh: '正在调用工具', en: 'Calling a tool' },
  'subtask.working': { zh: '正在{action}', en: '{action}' },
  'subtask.processing': { zh: '正在处理', en: 'Working' },
  'subtask.failed': { zh: '未完成', en: 'Failed' },
  'subtask.aborted': { zh: '已中断', en: 'Interrupted' },
  'subtask.done': { zh: '完成', en: 'Done' },
  'notes.omitted': { zh: '另有 {count} 条较早的过程说明已省略', en: '{count} earlier progress notes omitted' },
  'completedAt': { zh: '完成于 {time}', en: 'Completed {time}' },
  'steps.done': { zh: '{count} 步已完成', en: '{count} done' },
  'steps.running': { zh: '{count} 步进行中', en: '{count} running' },
  'steps.failed': { zh: '{count} 步未成功', en: '{count} failed' },
  'steps.omitted': { zh: '另有 {count} 步已省略', en: '{count} more steps omitted' },
  'subtasks.active': { zh: '{count} 个进行中', en: '{count} active' },
  'subtasks.ended': { zh: '{count} 个已结束', en: '{count} finished' },
  'subtasks.compactActive': { zh: '{count} 进行中', en: '{count} active' },
  'subtasks.compactEnded': { zh: '{count} 已结束', en: '{count} finished' },
  'subtasks.omitted': { zh: '另有 {count} 个子任务已省略', en: '{count} more subtasks omitted' },
  'process.title': { zh: '执行过程', en: 'Progress' },
  'process.summarySubtask': { zh: '子任务 {summary}', en: 'Subtasks: {summary}' },
  'process.summaryThoughts': { zh: '思考 {count} 条', en: '{count} notes' },
  'process.summaryElapsed': { zh: '用时 {elapsed}', en: 'Elapsed {elapsed}' },
  'process.header': { zh: '**执行过程**', en: '**Progress**' },
  'process.headerWith': { zh: '**执行过程** · <font color=\'grey\'>{summary}</font>', en: '**Progress** · <font color=\'grey\'>{summary}</font>' },
  'process.prefix': { zh: '执行过程 · ', en: 'Progress · ' },
  'process.subtasks': { zh: '子任务', en: 'Subtasks' },
  'process.subtasksWith': { zh: '子任务 · <font color=\'grey\'>{summary}</font>', en: 'Subtasks · <font color=\'grey\'>{summary}</font>' },
  'process.tools': { zh: '工具步骤', en: 'Tool steps' },
  'process.toolsWith': { zh: '工具步骤 · <font color=\'grey\'>{summary}</font>', en: 'Tool steps · <font color=\'grey\'>{summary}</font>' },
  'process.notes': { zh: '思考过程 · <font color=\'grey\'>{count} 条</font>', en: 'Reasoning · <font color=\'grey\'>{count} notes</font>' },
  'status.doneSteps': { zh: '已完成 {count} 步', en: '{count} steps done' },
  'recentNote': { zh: '最近说明：{excerpt}', en: 'Latest note: {excerpt}' },
  'denial.title': { zh: '已拒绝的工具调用', en: 'Denied tool calls' },
  'denial.line': { zh: '- 工具 `{name}` 未执行：{reason}', en: '- Tool `{name}` was not run: {reason}' },
  'denial.defaultReason': { zh: '未在授权范围内', en: 'Not authorized' },
  'approval.colleague': { zh: '**同事**：{value}', en: '**Colleague**: {value}' },
  'approval.requester': { zh: '**请求人**：{value}', en: '**Requester**: {value}' },
  'approval.tool': { zh: '**工具**：`{value}`', en: '**Tool**: `{value}`' },
  'approval.action': { zh: '**操作**：{value}', en: '**Action**: {value}' },
  'approval.type': { zh: '**审批类型**：敏感外发（仅管理员可审批）', en: '**Approval type**: Sensitive sharing (administrators only)' },
  'approval.reason': { zh: '**原因**：{value}', en: '**Reason**: {value}' },
  'approval.authorized': { zh: '**可操作人**：{value}', en: '**Authorized people**: {value}' },
  'approval.code': { zh: '**审批码**：**{code}**（{time} 前有效，仅本次有效）', en: '**Approval code**: **{code}** (valid until {time}, for this request only)' },
  'approval.unknownTool': { zh: '未知工具', en: 'Unknown tool' },
  'approval.noSummary': { zh: '（无参数摘要）', en: '(No argument summary)' },
  'approval.approveOnce': { zh: '批准一次', en: 'Approve once' },
  'approval.reject': { zh: '拒绝', en: 'Reject' },
  'approval.hintAdmins': { zh: '仅管理员可操作，其他成员无权限。若按钮无法点击，请在本对话回复：批准 {code} 或 拒绝 {code}。', en: 'Administrators only; other members cannot approve. If the buttons are unavailable, reply in this chat: approve {code} or reject {code}.' },
  'approval.hintMembers': { zh: '仅管理员和本次触发消息的发送者可操作。若按钮无法点击，请在本对话回复：批准 {code} 或 拒绝 {code}。', en: 'Administrators and the sender of the triggering message only. If the buttons are unavailable, reply in this chat: approve {code} or reject {code}.' },
  'approval.status.approved': { zh: '已批准（仅本次有效）', en: 'Approved (this request only)' },
  'approval.status.rejected': { zh: '已拒绝', en: 'Rejected' },
  'approval.status.expired': { zh: '已过期，未执行', en: 'Expired; not executed' },
  'approval.status.cancelled': { zh: '已取消', en: 'Cancelled' },
  'approval.status.ended': { zh: '已结束', en: 'Ended' },
  'approval.state': { zh: '**状态**：{status}{actor}', en: '**Status**: {status}{actor}' },
  'approval.actor': { zh: '\n**操作者**：{actor}', en: '\n**Actor**: {actor}' },
  'question.status.answered': { zh: '已回答', en: 'Answered' },
  'question.status.cancelled': { zh: '已取消', en: 'Cancelled' },
  'question.status.expired': { zh: '已超时', en: 'Timed out' },
  'question.status.ended': { zh: '已结束', en: 'Ended' },
  'question.title': { zh: '**问题 {index}**：{text}', en: '**Question {index}**: {text}' },
  'question.detail': { zh: '> {detail}', en: '> {detail}' },
  'question.option': { zh: '{label}：{description}', en: '{label}: {description}' },
  'question.alwaysHint': { zh: '「始终允许/始终拒绝」会保存为持久授权，可在 DSH 插件设置中管理。', en: '“Always allow” / “Always deny” saves a persistent permission that can be managed in DSH plugin settings.' },
  'question.current': { zh: '当前回答：{value}', en: 'Current answer: {value}' },
  'question.multiHint': { zh: '可多选，选完后点击“提交回答”。', en: 'Select one or more, then click “Submit answer”.' },
  'question.selectMulti': { zh: '请选择（可多选）', en: 'Select one or more' },
  'question.select': { zh: '请选择', en: 'Select' },
  'question.submit': { zh: '提交回答', en: 'Submit answer' },
  'question.typeApproval': { zh: '**类型**：需要审批（批准后才会继续执行）', en: '**Type**: Approval required (execution continues after approval)' },
  'question.typeNotice': { zh: '**类型**：自动电脑操作说明', en: '**Type**: Computer use notice' },
  'question.answerCode': { zh: '**回答码**：**{code}**', en: '**Answer code**: **{code}**' },
  'question.hint': { zh: '仅管理员和本次触发消息的发送者可操作。也可在本对话回复：回答 {code} <答案>{multiple}。', en: 'Administrators and the sender of the triggering message only. You can also reply in this chat: answer {code} <answer>{multiple}.' },
  'question.multipleFormat': { zh: '（多个问题用 1=答案 2=答案）', en: ' (use 1=answer 2=answer for multiple questions)' },
  'question.unanswered': { zh: '未回答', en: 'Unanswered' },
  'question.subtitleApproval': { zh: '需要你审批', en: 'Approval required' },
  'question.subtitleNotice': { zh: '电脑操作说明', en: 'Computer use notice' },
  'question.subtitleQuestion': { zh: '需要你回答', en: 'Answer required' },
  'attachment.checking.title': { zh: '正在检查附件', en: 'Checking attachment' },
  'attachment.checking.detail': { zh: '正在检查附件是否包含敏感信息，可能需要一点时间；检查通过后会随回复发出。', en: 'Checking the attachment for sensitive information. This may take a moment; it will be sent with the reply after it passes.' },
  'attachment.checking.subtitle': { zh: '附件检查中', en: 'Checking attachment' },
  'attachment.passed.title': { zh: '附件检查通过', en: 'Attachment passed checks' },
  'attachment.passed.detail': { zh: '检查通过，附件会在本轮回复后发出。', en: 'The check passed. The attachment will be sent after this reply.' },
  'attachment.passed.subtitle': { zh: '附件检查通过', en: 'Attachment passed checks' },
  'attachment.approval.title': { zh: '附件需要管理员确认', en: 'Attachment requires administrator approval' },
  'attachment.approval.detail': { zh: '检查发现需要管理员确认的内容，已转交管理员审批；批准后会随回复发出。', en: 'The check found content requiring confirmation. It has been sent to administrators and will be delivered after approval.' },
  'attachment.approval.subtitle': { zh: '等待管理员确认', en: 'Waiting for administrator' },
  'attachment.sent.title': { zh: '附件已发出', en: 'Attachment sent' },
  'attachment.sent.detail': { zh: '附件已检查通过，并随本轮回复发出。', en: 'The attachment passed checks and was sent with this reply.' },
  'attachment.sent.subtitle': { zh: '附件已发出', en: 'Attachment sent' },
  'attachment.failed.title': { zh: '附件未发送', en: 'Attachment not sent' },
  'attachment.failed.detail': { zh: '附件检查未通过或本轮未发送该附件。', en: 'The attachment did not pass checks or was not sent this round.' },
  'attachment.failed.subtitle': { zh: '附件未发送', en: 'Attachment not sent' },
  'attachment.unnamed': { zh: '未命名文件', en: 'Unnamed file' },
  'attachment.title': { zh: '**{title}**：「{name}」', en: '**{title}**: {name}' },
  'attachment.approve': { zh: '管理员确认可发送', en: 'Approve sending' },
  'attachment.adminsOnly': { zh: '仅管理员可操作；其他成员点击会提示无权限。', en: 'Administrators only; other members will be told they do not have permission.' },
  'unknown': { zh: '未知', en: 'Unknown' },
  'unknownTime': { zh: '未知时间', en: 'Unknown time' },
  'continuation': { zh: '续 {index}/{total}', en: 'Part {index}/{total}' },
  'question.formField': { zh: '问题 {index}', en: 'Question {index}' },
  'answerJoin': { zh: '；', en: '; ' },
  'role.admin': { zh: '管理员', en: 'administrator' },
  'role.adminTriggerer': { zh: '管理员/触发者', en: 'administrator / triggerer' },
  'role.triggerer': { zh: '触发者', en: 'triggerer' },
  'queued.incorporated': { zh: '已在纳入 {count} 条之前的消息，', en: '{count} earlier messages incorporated, ' },
  'queued.priority': { zh: '{incorporated}已优先处理，轮到后立即开始', en: '{incorporated}prioritized; starting as soon as it is this reply’s turn' },
  'queued.ahead': { zh: '前面还有 {count} 条回复，', en: '{count} replies ahead, ' },
  'queued.merged': { zh: '{incorporated}{prefix}已合并 {count} 条消息，轮到后一起处理', en: '{incorporated}{prefix}{count} messages combined; they will be processed together when it is this reply’s turn' },
  'queued.auto': { zh: '{incorporated}{prefix}轮到后自动开始', en: '{incorporated}{prefix}Starts automatically when it is this reply’s turn' },
  'queued.minInterval': { zh: '等待发送间隔约 {seconds} 秒，随后自动开始', en: 'Waiting about {seconds}s for the send interval, then starting automatically' },
  'attachment.sendFailed': { zh: '附件发送失败：{details}', en: 'Failed to send attachments: {details}' },
  'attachment.sendFailedItem': { zh: '「{name}」{error}', en: '"{name}": {error}' },
  'attachment.generated': { zh: '已生成附件：{names}。', en: 'Attachments generated: {names}.' },
  'attachment.generatedName': { zh: '「{name}」', en: '"{name}"' },
});

export function localizedCardText(key, params = {}) {
  return t(key, params);
}

export const THINKING_TEXT = '正在处理…';
export const QUEUED_TEXT = '已排队';
export const FAILURE_TEXT = '抱歉，这次没能生成回复，请稍后再试。';
export const CANCELLED_TEXT = '已取消这次回复。';
export const INTERRUPTED_TEXT = '插件正在重载或服务重启，这次回复被中断；请稍后重新发送。';
export const AGENT_INTERRUPTED_TEXT = '这次回复被中断；发送「继续」可接着做，或稍后重新发送。';
export const INTERRUPTED_BY_USER_TEXT = '已按你的要求中断这次回复，接下来按新消息继续。';
export const MERGED_TEXT = '已并入这条回复';
export const INCORPORATED_TEXT = '已在纳入之前的对话里';
export const SILENT_TEXT = '本轮未回复';
export const CARDKIT_ELEMENT_IDS = Object.freeze({
  status: 'status',
  statusDetail: 'status_detail',
  statusMeta: 'status_meta',
  process: 'process_panel',
  performance: 'performance_panel',
  subtasks: 'subtasks_panel',
  steps: 'steps_panel',
  notes: 'notes_panel',
  answer: 'answer',
});
// 旧版卡片里圆角胶囊和指标块带过 value.action=noop 的回调；保留标识用于静默忽略这些历史卡片。
export const CARD_NOOP_ACTION = 'noop';
export const CARDKIT_STREAMING_CONFIG = Object.freeze({
  print_frequency_ms: Object.freeze({ default: 70, android: 70, ios: 70, pc: 70 }),
  print_step: Object.freeze({ default: 1, android: 1, ios: 1, pc: 1 }),
  print_strategy: 'fast',
});
export const STATUS_LABELS = Object.freeze({
  thinking: '正在处理…',
  answering: '正在整理回答…',
  tool: '正在调用工具…',
  'waiting-approval': '等待你的审批…',
  finalizing: '正在整理回答…',
});
const PROCESS_PANEL_VISIBLE_STEPS = 10;
const PROCESS_PANEL_VISIBLE_PROGRESS_NOTES = 6;
const PROGRESS_NOTE_STORED_MAX_CHARS = 2000;
const PROGRESS_NOTE_EXCERPT_MAX_CHARS = 300;
const STATUS_MIN_VISIBLE_MS = 1500;
const STATUS_DETAIL_MAX_WIDTH = 48;
const PROCESS_ENTRY_TITLE_MAX_WIDTH = 48;
const REASONING_BUFFER_MAX_CHARS = 1200;
const REASONING_PREVIEW_MIN_WIDTH = 16;
const REASONING_PREVIEW_PREFIX = '思考：';
const RECENT_NOTE_EXCERPT_MAX_WIDTH = 80;
const STATUS_DETAIL_HINTS = Object.freeze({
  thinking: '正在理解问题，规划下一步…',
  tool: '正在准备工具调用…',
  toolRunning: '正在执行这一步…',
  answering: '正在组织回答…',
  finalizing: '正在整理回答…',
  'waiting-approval': '等待你的确认后继续',
});
// 卡片 JSON 与可读性都有限：保留完整任务总数，只展示少量子任务的最新状态。
const SUBTASK_VISIBLE_IN_PANEL = 4;
const SUBTASK_LIST_LIMIT = 12;
const SUBTASK_STEP_HISTORY = 6;
const WAIT_SUBTASK_TOOL_NAMES = new Set(['wait_agent']);

// 过程区步骤行的轻量样式：图标区分工具类别，标签色沿用飞书卡片 text_tag 的枚举。
const TOOL_STYLES = Object.freeze({
  skill: { icon: '📚', label: '技能', color: 'wathet' },
  read: { icon: '📄', label: '文件', color: 'blue' },
  read_image: { icon: '🖼️', label: '图片', color: 'blue' },
  write: { icon: '✏️', label: '文件', color: 'blue' },
  edit: { icon: '✏️', label: '文件', color: 'blue' },
  apply_patch: { icon: '✏️', label: '文件', color: 'blue' },
  grep: { icon: '🔍', label: '搜索', color: 'turquoise' },
  glob: { icon: '🔍', label: '搜索', color: 'turquoise' },
  pwsh: { icon: '⚡', label: '命令', color: 'orange' },
  bash: { icon: '⚡', label: '命令', color: 'orange' },
  web_search: { icon: '🌐', label: '网页', color: 'indigo' },
  web_fetch: { icon: '🌐', label: '网页', color: 'indigo' },
  ask_user_question: { icon: '❓', label: '提问', color: 'yellow' },
  subagent: { icon: '🤖', label: '智能体', color: 'violet' },
  subagent_fork: { icon: '🤖', label: '智能体', color: 'violet' },
  spawn_teammate: { icon: '🤖', label: '智能体', color: 'violet' },
  list_agents: { icon: '🤖', label: '智能体', color: 'violet' },
  send_message: { icon: '✉️', label: '消息', color: 'violet' },
  wait_agent: { icon: '⏳', label: '等待', color: 'violet' },
  team_task_create: { icon: '📋', label: '团队', color: 'violet' },
  team_task_get: { icon: '📋', label: '团队', color: 'violet' },
  team_task_list: { icon: '📋', label: '团队', color: 'violet' },
  team_task_update: { icon: '📋', label: '团队', color: 'violet' },
  cua: { icon: '🖱️', label: '电脑', color: 'purple' },
  cua_run_code: { icon: '🖱️', label: '电脑', color: 'purple' },
  present: { icon: '📦', label: '交付', color: 'green' },
  colleague_send_attachment: { icon: '📎', label: '附件', color: 'green' },
  colleague_read_attachments: { icon: '📎', label: '附件', color: 'green' },
  colleague_memory_search: { icon: '🧠', label: '记忆', color: 'green' },
  colleague_memory_save: { icon: '🧠', label: '记忆', color: 'green' },
  colleague_memory_forget: { icon: '🧠', label: '记忆', color: 'green' },
  colleague_history_search: { icon: '🗂️', label: '历史', color: 'green' },
  colleague_route_midrun_messages: { icon: '🧭', label: '新消息', color: 'green' },
  colleague_switch_workspace: { icon: '📁', label: '工作区', color: 'green' },
  render_ui: { icon: '🧩', label: '插件', color: 'green' },
  validate_dsh_ui: { icon: '🧩', label: '插件', color: 'green' },
  write_visual_file: { icon: '🧩', label: '插件', color: 'green' },
  sidebar_open: { icon: '🧩', label: '插件', color: 'green' },
  enter_worktree: { icon: '📁', label: '工作区', color: 'green' },
  exit_worktree: { icon: '📁', label: '工作区', color: 'green' },
});
const DEFAULT_TOOL_STYLE = Object.freeze({ icon: '🔧', label: '工具', color: 'neutral' });
const TOOL_STYLE_PREFIXES = Object.freeze([
  ['terminal_', { icon: '⚡', label: '命令', color: 'orange' }],
  ['schedule_', { icon: '⏰', label: '自动化', color: 'indigo' }],
  ['job_', { icon: '⚙️', label: '任务', color: 'orange' }],
  ['colleague_', { icon: '🧩', label: '插件', color: 'green' }],
  ['mcp__', { icon: '🧩', label: 'MCP', color: 'green' }],
  ['timeline_', { icon: '📋', label: '时间线', color: 'indigo' }],
  ['deja_', { icon: '🗂️', label: '历史', color: 'green' }],
  ['dsh_im_', { icon: '✉️', label: '消息', color: 'violet' }],
  ['user_terminal_', { icon: '💻', label: '终端', color: 'orange' }],
  ['team_task_', { icon: '📋', label: '团队', color: 'violet' }],
  ['subagent', { icon: '🤖', label: '智能体', color: 'violet' }],
]);

function toolStyle(name) {
  const key = typeof name === 'string' ? name : '';
  if (Object.hasOwn(TOOL_STYLES, key)) return TOOL_STYLES[key];
  for (const [prefix, style] of TOOL_STYLE_PREFIXES) {
    if (key.startsWith(prefix)) return style;
  }
  return DEFAULT_TOOL_STYLE;
}

// 胶囊里的前缀图标：飞书卡片标准图标 token（线性、灰色），比 emoji 更接近原生智能体卡片的观感。
const TOOL_ICON_TOKENS = Object.freeze({
  skill: 'plugin_outlined',
  read: 'doc_outlined',
  read_image: 'image_outlined',
  write: 'edit_outlined',
  edit: 'edit_outlined',
  apply_patch: 'edit_outlined',
  grep: 'search_outlined',
  glob: 'search_outlined',
  pwsh: 'command_outlined',
  bash: 'command_outlined',
  web_search: 'internet_outlined',
  web_fetch: 'internet_outlined',
  ask_user_question: 'maybe_outlined',
  subagent: 'robot_outlined',
  subagent_fork: 'robot_outlined',
  spawn_teammate: 'robot_outlined',
  list_agents: 'robot_outlined',
  send_message: 'mail_outlined',
  wait_agent: 'time_outlined',
  team_task_create: 'list-check_outlined',
  team_task_get: 'list-check_outlined',
  team_task_list: 'list-check_outlined',
  team_task_update: 'list-check_outlined',
  cua: 'mouse_outlined',
  cua_run_code: 'mouse_outlined',
  present: 'attachment_outlined',
  colleague_send_attachment: 'attachment_outlined',
  colleague_read_attachments: 'attachment_outlined',
  colleague_memory_search: 'label-custom_outlined',
  colleague_memory_save: 'label-custom_outlined',
  colleague_memory_forget: 'label-custom_outlined',
  colleague_history_search: 'history_outlined',
  colleague_route_midrun_messages: 'forward_outlined',
  colleague_switch_workspace: 'folder_outlined',
  render_ui: 'plugin_outlined',
  validate_dsh_ui: 'plugin_outlined',
  write_visual_file: 'plugin_outlined',
  sidebar_open: 'plugin_outlined',
  enter_worktree: 'folder_outlined',
  exit_worktree: 'folder_outlined',
  list_mcp_resources: 'plugin_outlined',
  list_mcp_resource_templates: 'plugin_outlined',
  read_mcp_resource: 'plugin_outlined',
});
const TOOL_ICON_PREFIXES = Object.freeze([
  ['terminal_', 'command_outlined'],
  ['schedule_', 'alarm-clock_outlined'],
  ['job_', 'setting_outlined'],
  ['colleague_', 'plugin_outlined'],
  ['mcp__', 'plugin_outlined'],
  ['timeline_', 'list-check_outlined'],
  ['deja_', 'history_outlined'],
  ['dsh_im_', 'mail_outlined'],
  ['user_terminal_', 'command_outlined'],
  ['team_task_', 'list-check_outlined'],
  ['subagent', 'robot_outlined'],
]);
const DEFAULT_TOOL_ICON_TOKEN = 'tool-addblock_outlined';

function toolIconToken(name) {
  const key = typeof name === 'string' ? name : '';
  if (Object.hasOwn(TOOL_ICON_TOKENS, key)) return TOOL_ICON_TOKENS[key];
  for (const [prefix, token] of TOOL_ICON_PREFIXES) {
    if (key.startsWith(prefix)) return token;
  }
  return DEFAULT_TOOL_ICON_TOKEN;
}

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function clampChars(text, maxChars) {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : text;
}

function normalizeProgressNote(value) {
  return clampChars(normalizeText(value), PROGRESS_NOTE_STORED_MAX_CHARS);
}

function charDisplayWidth(ch) {
  const code = ch.codePointAt(0) ?? 0;
  if (code > 0xffff) return 2;
  return /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(ch) ? 2 : 1;
}

function displayWidth(text) {
  let width = 0;
  for (const ch of Array.from(String(text ?? ''))) width += charDisplayWidth(ch);
  return width;
}

function clampDisplayWidth(text, maxWidth) {
  const chars = Array.from(String(text ?? ''));
  const totalWidth = chars.reduce((sum, ch) => sum + charDisplayWidth(ch), 0);
  if (totalWidth <= maxWidth) return chars.join('');
  const ellipsis = '…';
  const limit = Math.max(0, maxWidth - charDisplayWidth(ellipsis));
  let width = 0;
  let kept = '';
  for (const ch of chars) {
    const next = charDisplayWidth(ch);
    if (width + next > limit) break;
    kept += ch;
    width += next;
  }
  return `${kept}${ellipsis}`;
}

function appendRecentText(buffer, delta, maxChars) {
  const combined = `${buffer}${delta}`;
  const chars = Array.from(combined);
  return chars.length > maxChars ? chars.slice(-maxChars).join('') : combined;
}

function mutedDetail(text) {
  return `<font color='grey'>${text}</font>`;
}

function sanitizeStatusText(value) {
  return neutralizeMentions(String(value ?? ''))
    .replace(/`/g, '｀')
    .replace(/</g, '＜')
    .replace(/>/g, '＞');
}

function neutralizeMentions(text) {
  // 模型输出可能带用户内容里的 <at> 标签，避免在卡片里意外 @ 人。
  return text.replace(/<at\b/gi, '＜at').replace(/<\/at>/gi, '＜/at>');
}

function preserveValidatedMentions(text) {
  const placeholders = [];
  const protectedText = String(text ?? '').replace(/<at id=ou_[A-Za-z0-9_]+><\/at>/g, (match) => {
    const token = `\u0000MENTION${placeholders.length}\u0000`;
    placeholders.push(match);
    return token;
  });
  return neutralizeMentions(protectedText)
    .replace(/\u0000MENTION(\d+)\u0000/g, (_, index) => placeholders[Number(index)] ?? '');
}

const CARD_TITLE_OPEN_ID = /(^|[^A-Za-z0-9_])(@?)(ou_[A-Za-z0-9_-]+)/g;

function titleMentionName(attrs, inner, mentionNames) {
  const idMatch = /\b(?:user_id|id|open_id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))/i.exec(attrs);
  const id = (idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3] ?? '').trim();
  const mapped = id !== '' && mentionNames.has(id)
    ? normalizeText(mentionNames.get(id)).replace(/^\[机器人\]\s*/, '')
    : '';
  if (mapped !== '') return mapped;
  return normalizeText(String(inner ?? '').replace(/<[^>]*>/g, '')).replace(/^@+/, '');
}

// 飞书卡片标题与副标题是 plain_text，不解析 <at>；提及标记、@ 和裸 open_id 都还原成直接用户名。
export function sanitizeCardTitle(value, mentionNames = null) {
  const names = mentionNames instanceof Map ? mentionNames : new Map();
  let text = typeof value === 'string' ? value : '';
  if (text === '') return '';
  text = text
    .replace(/<at\b([^>]*?)>([\s\S]*?)<\/at>/gi, (_, attrs, inner) => titleMentionName(attrs, inner, names))
    .replace(/<at\b([^>]*?)\/?>/gi, (_, attrs) => titleMentionName(attrs, '', names))
    .replace(/@_user_\d+/g, '')
    .replace(CARD_TITLE_OPEN_ID, (_, prefix, _at, id) => {
      const mapped = names.has(id) ? normalizeText(names.get(id)).replace(/^\[机器人\]\s*/, '') : '';
      return `${prefix}${mapped}`;
    });
  for (const label of names.values()) {
    const name = normalizeText(String(label ?? '')).replace(/^\[机器人\]\s*/, '');
    if (name !== '') text = text.split(`@${name}`).join(name);
  }
  return text
    .replace(/(^|[\s:：,，。;；、!！?？(（\[【])@(?=\S)/g, '$1')
    .replace(/@(?=[\s:：,，。;；、]|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s:：,，、]+$/, '')
    .trim();
}

function buildCardWithElements({ label, elements, template = 'blue', subtitle = '' }) {
  const normalized = sanitizeCardTitle(label);
  const title = normalized !== '' ? [...normalized].slice(0, 60).join('') : t('aiColleague');
  const subtitleText = sanitizeCardTitle(subtitle);
  const header = {
    title: { tag: 'plain_text', content: title },
    template,
  };
  if (subtitleText !== '') {
    header.subtitle = { tag: 'plain_text', content: [...subtitleText].slice(0, 80).join('') };
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    header,
    body: {
      elements,
    },
  };
}

function colleagueSubtitle(title, colleagueLabel) {
  const colleague = normalizeText(colleagueLabel);
  return colleague !== '' && colleague !== normalizeText(title) ? colleague : '';
}

export function buildCard({ label, content, template = 'blue', subtitle = '', allowMentions = false }) {
  const raw = String(content ?? '').trim();
  const body = allowMentions ? preserveValidatedMentions(raw) : neutralizeMentions(raw);
  return buildCardWithElements({
    label,
    subtitle,
    elements: [{ tag: 'markdown', content: body === '' ? '…' : body }],
    template,
  });
}

export function buildThinkingCard({ label, spinnerImageKey = '' }) {
  return buildCardWithElements({
    label,
    template: 'wathet',
    subtitle: t('outcome.thinking').replace(/…$/, ''),
    elements: initialStatusElements({ spinnerImageKey }),
  });
}

function queuedCardContent(hint, elapsedMs = null) {
  const detail = clampChars(normalizeText(hint), 80);
  const lines = [`**${t('outcome.queued')}**`];
  if (detail !== '') lines.push(`<font color='grey'>${neutralizeMentions(detail)}</font>`);
  if (Number.isFinite(elapsedMs)) lines.push(`<font color='grey'>${t('elapsed', { duration: formatElapsed(elapsedMs) })}</font>`);
  return lines.join('\n');
}

export function buildQueuedCard({ label, hint = '', elapsedMs = null }) {
  return buildCardWithElements({
    label,
    template: 'wathet',
    subtitle: t('outcome.queued'),
    elements: [{ tag: 'markdown', content: queuedCardContent(hint, elapsedMs) }],
  });
}

export function buildAnswerCard({ label, text, colleagueLabel = '' }) {
  return buildCard({
    label,
    content: text,
    template: 'blue',
    subtitle: colleagueSubtitle(label, colleagueLabel),
    allowMentions: true,
  });
}

export function buildFailureCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'red', notice: t('outcome.failure') });
}

export function buildCancelledCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: t('outcome.cancelled') });
}

export function buildMergedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: t('outcome.merged') });
}

export function buildIncorporatedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: t('outcome.incorporated') });
}

export function buildSilentCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'grey', notice: t('outcome.silent') });
}

export function buildInterruptedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: t('outcome.interrupted') });
}

export function buildAgentInterruptedCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: t('outcome.agentInterrupted') });
}

export function buildInterruptedByUserCard({ label, colleagueLabel = '', state = null }) {
  return buildOutcomeCard({ label, colleagueLabel, state, template: 'orange', notice: t('outcome.interruptedByUser') });
}

function sanitizeToolName(name) {
  const value = String(name ?? '').replace(/[`\n\r]/g, ' ').trim().slice(0, 60);
  return value === '' ? t('tool') : value;
}

function truncateForCard(text, maxChars) {
  if (text.length <= maxChars) return text;
  return t('truncated', { text: text.slice(0, maxChars) });
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return '';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return t('duration.seconds', { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0
    ? t('duration.minutes', { minutes })
    : t('duration.minutesSeconds', { minutes, seconds });
}

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  if (totalSeconds < 60) return t('duration.seconds', { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0
    ? t('duration.minutes', { minutes })
    : t('duration.minutesSeconds', { minutes, seconds });
}

function isTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function formatCompactTokenCount(value) {
  if (!Number.isFinite(value) || value < 0) return '';
  const scaled = (candidate) => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10));
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${scaled(value / 1000)}k`;
  return `${scaled(value / 1_000_000)}M`;
}

function formatExactCount(value) {
  const digits = String(Math.max(0, Math.trunc(value)));
  let result = '';
  for (let end = digits.length; end > 0; end -= 3) {
    const chunk = digits.slice(Math.max(0, end - 3), end);
    result = result === '' ? chunk : `${chunk},${result}`;
  }
  return result;
}

function formatLatency(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

function formatRate(tps) {
  if (!Number.isFinite(tps) || tps <= 0) return '';
  return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
}

function formatCacheHitPercent(cacheReadTokens, promptTokens) {
  if (!Number.isFinite(cacheReadTokens) || !Number.isFinite(promptTokens) || promptTokens <= 0 || cacheReadTokens < 0) return '';
  if (cacheReadTokens >= promptTokens) return '100%';
  const rounded = Math.round((cacheReadTokens / promptTokens) * 1000) / 10;
  if (rounded >= 100) return '99.9%';
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function normalizeAttemptUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const {
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens,
  } = raw;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens)) return null;
  if (cacheReadTokens !== undefined && !isTokenCount(cacheReadTokens)) return null;
  if (cacheWriteTokens !== undefined && !isTokenCount(cacheWriteTokens)) return null;
  if (reasoningTokens !== undefined && (!isTokenCount(reasoningTokens) || reasoningTokens > outputTokens)) return null;
  const hasCacheBuckets = cacheReadTokens !== undefined && cacheWriteTokens !== undefined;
  const knownPrompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  let total;
  if (totalTokens !== undefined) {
    if (!isTokenCount(totalTokens)) return null;
    const prompt = totalTokens - outputTokens;
    if (!isTokenCount(prompt) || prompt < knownPrompt) return null;
    if (hasCacheBuckets && prompt !== knownPrompt) return null;
    total = totalTokens;
  } else if (hasCacheBuckets) {
    total = knownPrompt + outputTokens;
  } else {
    return null;
  }
  return {
    promptTokens: total - outputTokens,
    totalTokens: total,
    outputTokens,
    cacheReadTokens: cacheReadTokens ?? null,
    cacheWriteTokens: cacheWriteTokens ?? null,
    reasoningTokens: reasoningTokens ?? null,
  };
}

function summarizeModelRequests(requests) {
  const list = Array.isArray(requests) ? requests : [];
  if (list.length === 0) return null;
  let usageComplete = true;
  let usageAttempts = 0;
  let promptTokens = 0;
  let totalTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let cacheReadComplete = true;
  let cacheWriteComplete = true;
  let reasoningComplete = true;
  let llmMs = 0;
  let llmMsComplete = true;
  let ttftMs = 0;
  let ttftSamples = 0;
  let decodeMs = 0;
  let decodeTokens = 0;
  const routes = [];
  let routesComplete = true;
  for (const request of list) {
    const usage = normalizeAttemptUsage(request?.usage);
    if (!usage) {
      // 失败/中止的重试尝试通常没有 usage，也没有产出，不计入汇总也不拖累完整性。
      if (request?.reason === 'error' || request?.reason === 'aborted') continue;
      usageComplete = false;
    } else {
      usageAttempts += 1;
      promptTokens += usage.promptTokens;
      totalTokens += usage.totalTokens;
      outputTokens += usage.outputTokens;
      if (usage.cacheReadTokens === null) cacheReadComplete = false;
      else cacheReadTokens += usage.cacheReadTokens;
      if (usage.cacheWriteTokens === null) cacheWriteComplete = false;
      else cacheWriteTokens += usage.cacheWriteTokens;
      if (usage.reasoningTokens === null) reasoningComplete = false;
      else reasoningTokens += usage.reasoningTokens;
    }
    const provider = typeof request?.provider === 'string' ? request.provider : '';
    const model = typeof request?.model === 'string' ? request.model : '';
    if (provider !== '' && model !== '') {
      const route = `${provider}/${model}`;
      if (!routes.includes(route)) routes.push(route);
    } else {
      routesComplete = false;
    }
    const start = Number.isFinite(request?.startTime) ? request.startTime : null;
    const end = Number.isFinite(request?.endTime) ? request.endTime : null;
    if (start !== null && end !== null && end >= start) llmMs += end - start;
    else llmMsComplete = false;
    const first = Number.isFinite(request?.firstTokenAt) ? request.firstTokenAt : null;
    if (start !== null && first !== null && first >= start) {
      ttftMs += first - start;
      ttftSamples += 1;
      if (end !== null && end >= first && usage) {
        decodeMs += end - first;
        decodeTokens += usage.outputTokens;
      }
    }
  }
  const usageAvailable = usageComplete && usageAttempts > 0;
  return {
    attempts: list.length,
    usageAttempts,
    usageAvailable,
    totalTokens: usageAvailable ? totalTokens : null,
    promptTokens: usageAvailable ? promptTokens : null,
    outputTokens: usageAvailable ? outputTokens : null,
    cacheReadTokens: usageAvailable && cacheReadComplete ? cacheReadTokens : null,
    cacheWriteTokens: usageAvailable && cacheWriteComplete ? cacheWriteTokens : null,
    reasoningTokens: usageAvailable && reasoningComplete ? reasoningTokens : null,
    cacheHitPercent: usageAvailable && cacheReadComplete && promptTokens > 0
      ? formatCacheHitPercent(cacheReadTokens, promptTokens)
      : '',
    ttftMs: ttftSamples > 0 ? ttftMs / ttftSamples : null,
    tps: usageAvailable && decodeMs > 0 && decodeTokens > 0 ? decodeTokens / (decodeMs / 1000) : null,
    llmMs: llmMsComplete ? llmMs : null,
    routes: routesComplete ? routes : [],
  };
}

function performanceSummaryText(summary) {
  const parts = [];
  if (summary.usageAvailable) parts.push(`${formatCompactTokenCount(summary.totalTokens)} tokens`);
  if (summary.tps !== null) parts.push(`${formatRate(summary.tps)} tok/s`);
  if (parts.length === 0 && summary.ttftMs !== null) {
    parts.push(t('perf.firstToken', { latency: formatLatency(summary.ttftMs) }));
  }
  return parts.join(' · ');
}

function plainTextDiv(content, textSize, textColor) {
  return {
    tag: 'div',
    text: {
      tag: 'plain_text',
      content,
      text_size: textSize,
      text_color: textColor,
      text_align: 'left',
    },
  };
}

function performanceMetricColumn({ label, value }) {
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    vertical_align: 'top',
    elements: [{
      tag: 'interactive_container',
      width: 'fill',
      background_style: 'grey',
      has_border: false,
      corner_radius: '8px',
      padding: '8px',
      vertical_spacing: '4px',
      // 回调不带 value：客户端不会把它当可点击目标，文字也能正常选中。
      behaviors: [{ type: 'callback' }],
      elements: [
        plainTextDiv(label, 'notation', 'grey'),
        plainTextDiv(value, 'heading', 'default'),
      ],
    }],
  };
}

function performanceMetricTiles(summary) {
  const tiles = [];
  if (summary.usageAvailable) {
    tiles.push({ label: t('perf.input'), value: formatExactCount(summary.promptTokens) });
    tiles.push({ label: t('perf.output'), value: formatExactCount(summary.outputTokens) });
    if (summary.cacheReadTokens !== null) {
      tiles.push({ label: t('perf.cacheRead'), value: formatExactCount(summary.cacheReadTokens) });
    }
    if (summary.cacheHitPercent !== '') {
      tiles.push({ label: t('perf.cacheHit'), value: summary.cacheHitPercent });
    }
  }
  return tiles;
}

function performanceMetricColumns(tiles) {
  if (tiles.length === 0) return null;
  return {
    tag: 'column_set',
    horizontal_spacing: '8px',
    horizontal_align: 'left',
    // 宽屏四块等宽一行；窄屏由飞书按 flow 自动换行，避免四列被挤压。
    flex_mode: 'flow',
    columns: tiles.map((tile) => performanceMetricColumn(tile)),
  };
}

function performanceFooterLines(summary, { hasSubtasks = false } = {}) {
  const parts = [];
  if (summary.routes.length > 0) {
    parts.push(t('perf.model', { routes: safeInline(summary.routes.join(t('listSeparator')), 80) }));
  }
  if (summary.ttftMs !== null) parts.push(t('perf.ttft', { latency: formatLatency(summary.ttftMs) }));
  if (summary.llmMs !== null && summary.llmMs > 0) parts.push(t('perf.llm', { latency: formatLatency(summary.llmMs) }));
  if (summary.cacheWriteTokens !== null && summary.cacheWriteTokens > 0) {
    parts.push(t('perf.cacheWrite', { count: formatExactCount(summary.cacheWriteTokens) }));
  }
  if (summary.reasoningTokens !== null && summary.reasoningTokens > 0) {
    parts.push(t('perf.reasoning', { count: formatExactCount(summary.reasoningTokens) }));
  }
  if (summary.usageAvailable && summary.cacheReadTokens === null) parts.push(t('perf.cacheReadMissing'));
  if (hasSubtasks) parts.push(t('perf.noSubtaskUsage'));
  return parts.length > 0 ? [parts.join(' · ')] : [];
}

function performanceBodyElements(summary, { hasSubtasks = false, notice = '' } = {}) {
  const tiles = performanceMetricTiles(summary);
  const elements = [];
  if (notice !== '') {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${notice}</font>`,
      text_size: 'notation',
      margin: '0px',
    });
  }
  const columns = performanceMetricColumns(tiles);
  if (columns) elements.push(columns);
  for (const line of performanceFooterLines(summary, { hasSubtasks })) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${line}</font>`,
      text_size: 'notation',
      margin: tiles.length > 0 ? '8px 0px 0px 0px' : '0px',
    });
  }
  return elements;
}

function buildPerformancePanel(state, { final = false } = {}) {
  const summary = summarizeModelRequests(state?.modelRequests);
  if (!summary) return null;
  const reason = typeof state.turnEndReason === 'string' ? state.turnEndReason : '';
  if (final) {
    if (reason !== '' && reason !== 'completed' && reason !== 'max-tokens') return null;
  }
  const streamsIncomplete = final && state.modelRequestsIncomplete === true;
  const withheld = streamsIncomplete || !summary.usageAvailable;
  if (!final && withheld && summary.ttftMs === null) return null;
  const shown = withheld
    ? {
      ...summary,
      usageAvailable: false,
      totalTokens: null,
      promptTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      cacheHitPercent: '',
      tps: null,
    }
    : summary;
  const notice = withheld
    ? (streamsIncomplete || summary.usageAttempts > 0 ? t('perf.incomplete') : t('perf.unavailable'))
    : '';
  const summaryText = performanceSummaryText(shown);
  const hasSubtasks = Number.isSafeInteger(state.subtaskTotal) && state.subtaskTotal > 0;
  return buildCollapsiblePanel({
    elementId: CARDKIT_ELEMENT_IDS.performance,
    title: summaryText === '' ? t('perf.title') : t('perf.titleWith', { summary: summaryText }),
    expanded: false,
    elements: performanceBodyElements(shown, { hasSubtasks, notice }),
    nested: true,
  });
}

export class ProgressState {
  constructor({ label, now = Date.now, mentionNames = null }) {
    this.label = label;
    this.sessionTitle = '';
    this.titleMentions = mentionNames instanceof Map ? new Map(mentionNames) : null;
    this.status = 'thinking';
    this.steps = [];
    this.notes = [];
    this.progressNotes = [];
    this.denials = [];
    this.currentText = '';
    this.currentStep = null;
    this.waiting = 0;
    this.suppressText = false;
    this.reasoningBuffer = '';
    this.recentNote = '';
    this.statusDisplay = null;
    this.subtasks = [];
    this.subtaskTotal = 0;
    this.modelRequests = [];
    this.modelRequestsIncomplete = false;
    this.turnEndReason = '';
    this.now = typeof now === 'function' ? now : Date.now;
    this.startedAt = this.now();
    this.finishedAt = null;
  }

  #recomputeStatus() {
    if (this.waiting > 0) {
      this.status = 'waiting-approval';
      return;
    }
    if (this.steps.some((step) => step.status === 'running')) {
      this.status = 'tool';
      return;
    }
    if (this.currentText.trim() !== '') {
      this.status = 'answering';
      return;
    }
    this.status = 'thinking';
  }

  #stepOf(event) {
    return Number.isSafeInteger(event?.step) ? event.step : this.currentStep;
  }

  #findDraftProgressNote(step) {
    for (let index = this.progressNotes.length - 1; index >= 0; index -= 1) {
      const note = this.progressNotes[index];
      if (!note.draft) continue;
      if (step === null || note.step === null || note.step === step) return index;
    }
    return -1;
  }

  #rawStatusView() {
    const action = currentStatusText(this).replace(/…$/, '');
    const detail = resolveStatusDetail(this);
    return {
      action,
      detail,
      bypassHold: this.status === 'waiting-approval',
      key: `${action}\u0000${detail}`,
    };
  }

  presentStatus() {
    const now = this.now();
    const raw = this.#rawStatusView();
    const current = this.statusDisplay;
    if (!current) {
      this.statusDisplay = { ...raw, shownAt: now };
      return this.statusDisplay;
    }
    if (raw.key === current.key) return current;
    const canSwitch = raw.bypassHold
      || current.bypassHold
      || now - current.shownAt >= STATUS_MIN_VISIBLE_MS;
    if (canSwitch) this.statusDisplay = { ...raw, shownAt: now };
    return this.statusDisplay;
  }

  #subtaskOf(id) {
    if (typeof id !== 'string' || id === '') return null;
    return this.subtasks.find((item) => item.id === id) ?? null;
  }

  #trimSubtasks() {
    while (this.subtasks.length > SUBTASK_LIST_LIMIT) {
      const endedIndex = this.subtasks.findIndex((item) => item.status !== 'running');
      if (endedIndex < 0) break;
      this.subtasks.splice(endedIndex, 1);
    }
  }

  #keepDraftProgressNote(text, step) {
    const normalized = normalizeProgressNote(text);
    if (normalized === '' || this.#findDraftProgressNote(step) >= 0) return;
    this.progressNotes.push({ step, text: normalized, draft: true });
  }

  #foldProgressNote(text, step) {
    const normalized = normalizeProgressNote(text);
    if (normalized === '') return;
    const draftIndex = this.#findDraftProgressNote(step);
    if (draftIndex >= 0) {
      const draft = this.progressNotes[draftIndex];
      this.progressNotes[draftIndex] = { step: draft.step ?? step, text: normalized, draft: false };
      return;
    }
    const last = this.progressNotes.at(-1);
    if (last && last.text === normalized && (step === null || last.step === null || last.step === step)) {
      last.draft = false;
      return;
    }
    this.progressNotes.push({ step, text: normalized, draft: false });
  }

  apply(event) {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'assistant-start':
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        this.currentText = '';
        this.suppressText = false;
        this.reasoningBuffer = '';
        this.#recomputeStatus();
        break;
      case 'text-delta':
        if (this.suppressText) break;
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        if (typeof event.delta === 'string' && event.delta !== '') {
          this.reasoningBuffer = '';
          if (this.currentText.trim() === '') this.recentNote = '';
          this.currentText += event.delta;
          if (this.waiting === 0) this.status = 'answering';
        }
        break;
      case 'reasoning-delta':
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        if (typeof event.delta === 'string' && event.delta !== '') {
          this.reasoningBuffer = appendRecentText(this.reasoningBuffer, event.delta, REASONING_BUFFER_MAX_CHARS);
        }
        break;
      case 'tool-call-streaming': {
        const step = this.#stepOf(event);
        if (this.currentText.trim() !== '') {
          this.#keepDraftProgressNote(this.currentText, step);
          this.recentNote = normalizeText(this.currentText);
        }
        this.reasoningBuffer = '';
        this.suppressText = true;
        this.currentText = '';
        if (this.waiting === 0) this.#recomputeStatus();
        break;
      }
      case 'assistant-message': {
        const step = this.#stepOf(event);
        if (Number.isSafeInteger(event.step)) this.currentStep = event.step;
        if (event.hasToolCalls) {
          const text = typeof event.text === 'string' && event.text.trim() !== '' ? event.text : this.currentText;
          if (text.trim() !== '') {
            this.#foldProgressNote(text, step);
            this.recentNote = normalizeText(text);
          }
          this.reasoningBuffer = '';
          this.currentText = '';
          this.suppressText = true;
          this.status = this.waiting > 0 ? 'waiting-approval' : 'tool';
        } else if (typeof event.text === 'string' && event.text.trim() !== '') {
          this.reasoningBuffer = '';
          this.recentNote = '';
          this.currentText = event.text;
          this.suppressText = false;
          if (this.waiting === 0) this.status = 'finalizing';
        }
        break;
      }
      case 'tool-call': {
        const callId = typeof event.callId === 'string' ? event.callId : '';
        const name = sanitizeToolName(event.name);
        const described = describeToolCall(name, event.arguments, event.hint ?? null);
        this.reasoningBuffer = '';
        this.suppressText = true;
        this.steps.push({
          callId,
          name,
          action: described.action,
          known: described.known,
          target: described.target,
          targetExtra: described.targetExtra,
          targetAsCode: described.targetAsCode,
          status: 'running',
        });
        if (this.waiting === 0) this.status = 'tool';
        break;
      }
      case 'tool-result': {
        const callId = typeof event.callId === 'string' ? event.callId : '';
        let step = callId ? this.steps.find((item) => item.callId === callId && item.status === 'running') : null;
        if (!step) step = [...this.steps].reverse().find((item) => item.status === 'running');
        if (step) step.status = event.isError ? 'failed' : 'done';
        if (!this.steps.some((item) => item.status === 'running')) this.reasoningBuffer = '';
        if (this.waiting === 0) {
          this.status = this.steps.some((item) => item.status === 'running')
            ? 'tool'
            : (this.currentText.trim() !== '' ? 'answering' : 'thinking');
        }
        break;
      }
      case 'tool-denied': {
        const name = sanitizeToolName(event.name);
        const reason = normalizeText(event.reason).slice(0, 200);
        if (!this.denials.some((item) => item.name === name && item.reason === reason)) {
          this.denials.push({ name, reason });
        }
        break;
      }
      case 'paused':
        this.waiting += 1;
        this.status = 'waiting-approval';
        break;
      case 'resumed':
        this.waiting = Math.max(0, this.waiting - 1);
        if (this.waiting === 0) this.#recomputeStatus();
        else this.status = 'waiting-approval';
        break;
      case 'session-title':
        this.sessionTitle = sanitizeCardTitle(event.title, this.titleMentions);
        break;
      case 'workspace-switch': {
        this.sessionTitle = '';
        this.currentText = '';
        this.currentStep = null;
        this.suppressText = false;
        this.reasoningBuffer = '';
        this.recentNote = '';
        this.statusDisplay = null;
        for (const step of this.steps) {
          if (step.name === 'colleague_switch_workspace' && step.status === 'running') step.status = 'done';
        }
        const title = typeof event.title === 'string' && event.title.trim() !== '' ? event.title.trim() : t('workspace.new');
        const targetCwd = typeof event.cwd === 'string' ? event.cwd.trim() : '';
        const cwd = targetCwd ? t('workspace.cwdSuffix', { cwd: targetCwd }) : '';
        const note = t('workspace.switched', { title, cwd });
        this.notes.push(note.slice(0, 500));
        if (this.notes.length > 3) this.notes = this.notes.slice(-3);
        this.status = this.waiting > 0 ? 'waiting-approval' : 'thinking';
        break;
      }
      case 'turn-end':
        this.finishedAt = this.now();
        this.turnEndReason = typeof event.reason === 'string' ? event.reason : '';
        if (Number.isSafeInteger(event.incompleteRequests) && event.incompleteRequests > 0) {
          this.modelRequestsIncomplete = true;
        }
        this.reasoningBuffer = '';
        if (this.waiting === 0 && this.status !== 'tool') this.status = 'finalizing';
        break;
      case 'model-request': {
        this.modelRequests.push({
          provider: typeof event.provider === 'string' ? event.provider.trim() : '',
          model: typeof event.model === 'string' ? event.model.trim() : '',
          usage: event.usage && typeof event.usage === 'object' ? { ...event.usage } : null,
          startTime: Number.isFinite(event.startTime) ? event.startTime : null,
          endTime: Number.isFinite(event.endTime) ? event.endTime : null,
          firstTokenAt: Number.isFinite(event.firstTokenAt) ? event.firstTokenAt : null,
          reason: typeof event.reason === 'string' ? event.reason : '',
        });
        break;
      }
      case 'subtask-start': {
        if (typeof event.id !== 'string' || event.id === '') break;
        let subtask = this.#subtaskOf(event.id);
        if (!subtask) {
          subtask = {
            id: event.id,
            name: '',
            label: '',
            status: 'running',
            startedAt: this.now(),
            finishedAt: null,
            touchedAt: this.now(),
            steps: [],
            stepCount: 0,
            currentStep: null,
          };
          this.subtasks.push(subtask);
          this.subtaskTotal += 1;
          this.#trimSubtasks();
        }
        const name = normalizeText(event.name).slice(0, 60);
        const label = normalizeText(event.label).slice(0, 120);
        if (name !== '') subtask.name = name;
        if (label !== '') subtask.label = label;
        subtask.status = 'running';
        subtask.finishedAt = null;
        subtask.touchedAt = this.now();
        break;
      }
      case 'subtask-update': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        const name = normalizeText(event.name).slice(0, 60);
        const label = normalizeText(event.label).slice(0, 120);
        if (name !== '') subtask.name = name;
        if (label !== '') subtask.label = label;
        break;
      }
      case 'subtask-tool-call': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        const name = sanitizeToolName(event.name);
        const described = describeToolCall(name, event.arguments, event.hint ?? null);
        const step = {
          callId: typeof event.callId === 'string' ? event.callId : '',
          name,
          action: described.action,
          known: described.known,
          target: described.target,
          targetExtra: described.targetExtra,
          targetAsCode: described.targetAsCode,
          status: 'running',
        };
        subtask.steps.push(step);
        if (subtask.steps.length > SUBTASK_STEP_HISTORY) subtask.steps.shift();
        subtask.stepCount += 1;
        subtask.currentStep = step;
        subtask.status = 'running';
        subtask.finishedAt = null;
        subtask.touchedAt = this.now();
        break;
      }
      case 'subtask-tool-result': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        const callId = typeof event.callId === 'string' ? event.callId : '';
        let step = callId ? subtask.steps.find((item) => item.callId === callId && item.status === 'running') : null;
        if (!step) step = [...subtask.steps].reverse().find((item) => item.status === 'running') ?? null;
        if (step) step.status = event.isError ? 'failed' : 'done';
        if (subtask.currentStep && subtask.currentStep.status !== 'running') subtask.currentStep = null;
        subtask.touchedAt = this.now();
        break;
      }
      case 'subtask-end': {
        const subtask = this.#subtaskOf(event.id);
        if (!subtask) break;
        subtask.status = event.status === 'failed' ? 'failed' : (event.status === 'aborted' ? 'aborted' : 'done');
        subtask.finishedAt = this.now();
        subtask.touchedAt = this.now();
        for (const step of subtask.steps) {
          if (step.status === 'running') step.status = subtask.status === 'done' ? 'done' : subtask.status;
        }
        subtask.currentStep = null;
        this.#trimSubtasks();
        break;
      }
      default:
        break;
    }
  }
}

function runningStep(state) {
  return [...state.steps].reverse().find((step) => step.status === 'running') ?? null;
}

function activeSubtaskCount(state) {
  return (Array.isArray(state?.subtasks) ? state.subtasks : []).filter((item) => item.status === 'running').length;
}

function isWaitingForSubtasks(state) {
  if (activeSubtaskCount(state) === 0) return false;
  if (state.status === 'waiting-approval') return false;
  if (state.status === 'finalizing') return true;
  if (state.status === 'tool') {
    const step = runningStep(state);
    return Boolean(step && WAIT_SUBTASK_TOOL_NAMES.has(step.name));
  }
  return false;
}

function currentStatusText(state) {
  if (isWaitingForSubtasks(state)) return t('waitingSubtasks');
  if (state.status === 'tool') {
    const step = runningStep(state);
    if (step?.known) return t('runningAction', { action: stripActionEllipsis(step.action) });
    if (step) return t('status.tool');
  }
  return t(`status.${state.status}`) !== `status.${state.status}`
    ? t(`status.${state.status}`)
    : t('status.thinking');
}

function formatStatusDetail(step) {
  const targetRaw = sanitizeStatusText(step?.target ?? '');
  if (targetRaw === '') return '';
  const targetText = clampDisplayWidth(targetRaw, STATUS_DETAIL_MAX_WIDTH);
  let detail = step.targetAsCode ? `\`${targetText}\`` : targetText;
  const extraRaw = sanitizeStatusText(step.targetExtra ?? '');
  if (extraRaw !== '' && !targetText.endsWith('…')) {
    const remaining = STATUS_DETAIL_MAX_WIDTH - displayWidth(targetText) - 1;
    if (remaining > 4) detail += ` ${clampDisplayWidth(extraRaw, remaining)}`;
  }
  return detail;
}

function activeSubtaskDetail(state) {
  const running = visibleSubtasks(state).filter((item) => item.status === 'running');
  if (running.length === 0) return '';
  const parts = running.map((item) => {
    const name = safeInline(item.name || item.id.slice(0, 12), 24);
    const label = safeInline(item.label, 24);
    return label === '' ? name : `${name} · ${label}`;
  });
  return clampDisplayWidth(parts.join('、'), STATUS_DETAIL_MAX_WIDTH);
}

function reasoningPreview(state) {
  const sentences = String(state.reasoningBuffer ?? '')
    .split(/[\r\n。！？!?；;]+/)
    .map(normalizeText)
    .filter((item) => item !== '');
  const latest = sentences.at(-1) ?? '';
  if (latest === '') return '';
  const safe = sanitizeStatusText(latest);
  if (displayWidth(safe) < REASONING_PREVIEW_MIN_WIDTH) return '';
  const prefix = t('reasoningPrefix');
  return `${prefix}${clampDisplayWidth(
    safe,
    STATUS_DETAIL_MAX_WIDTH - displayWidth(prefix),
  )}`;
}

function resolveStatusDetail(state) {
  if (state.status === 'waiting-approval') {
    const waitingStep = runningStep(state);
    const target = waitingStep ? formatStatusDetail(waitingStep) : '';
    return target !== '' ? target : mutedDetail(t('hint.waiting-approval'));
  }
  if (isWaitingForSubtasks(state)) {
    const active = activeSubtaskDetail(state);
    if (active !== '') return active;
  }
  const running = state.status === 'tool' ? runningStep(state) : null;
  const target = running ? formatStatusDetail(running) : '';
  if (target !== '') return target;
  if (state.status === 'tool') {
    return mutedDetail(running ? t('hint.toolRunning') : t('hint.tool'));
  }
  if (state.status === 'answering' || state.status === 'finalizing') {
    return mutedDetail(t(`hint.${state.status}`));
  }
  const preview = reasoningPreview(state);
  if (preview !== '') return mutedDetail(preview);
  const key = `hint.${state.status}`;
  const translated = t(key);
  const hint = translated !== key ? translated : t('hint.thinking');
  return mutedDetail(clampDisplayWidth(hint, STATUS_DETAIL_MAX_WIDTH));
}

function formatStepTarget(step) {
  if (!step?.target) return '';
  const target = step.targetAsCode ? `\`${step.target}\`` : step.target;
  return `${target}${step.targetExtra ? ` ${step.targetExtra}` : ''}`;
}

function stepStatusSuffix(status) {
  if (status === 'failed') return `<font color='red'>${t('step.failed')}</font>`;
  if (status === 'aborted') return `<font color='grey'>${t('step.aborted')}</font>`;
  if (status === 'running') return `**${t('step.running')}**`;
  return '';
}

function textTag(content, color) {
  const text = String(content ?? '').replace(/[<>&]/g, (ch) => ({ '<': '＜', '>': '＞', '&': '＆' }[ch]));
  return `<text_tag color='${color}'>${text}</text_tag>`;
}

function visibleSubtasks(state) {
  const subtasks = Array.isArray(state?.subtasks) ? state.subtasks : [];
  const running = subtasks.filter((item) => item.status === 'running');
  const ended = subtasks
    .filter((item) => item.status !== 'running')
    .sort((left, right) => (right.touchedAt ?? 0) - (left.touchedAt ?? 0));
  const shown = new Set([...running, ...ended].slice(0, SUBTASK_VISIBLE_IN_PANEL));
  return subtasks.filter((item) => shown.has(item));
}

function subtaskLine(subtask) {
  const name = safeInline(subtask.name || subtask.id.slice(0, 12), 24);
  const label = safeInline(subtask.label, 24);
  const head = label === '' ? `**${name}**` : `**${name}** · ${label}`;
  if (subtask.status === 'running') {
    const step = subtask.currentStep;
    if (step && step.status === 'running') {
      const icon = toolStyle(step.name).icon;
      if (!step.known) return `- ${head} — ${icon} ${t('subtask.callingTool')}`;
      const target = formatStepTarget(step);
      return `- ${head} — ${icon} ${t('subtask.working', { action: stripActionEllipsis(step.action) })}${target ? ` ${target}` : ''}`;
    }
    return `- ${head} — ${t('subtask.processing')}`;
  }
  if (subtask.status === 'failed') return `- ${head} · <font color='red'>${t('subtask.failed')}</font>`;
  if (subtask.status === 'aborted') return `- ${head} · <font color='grey'>${t('subtask.aborted')}</font>`;
  return `- ${head} · <font color='grey'>${t('subtask.done')}</font>`;
}

function buildProgressNoteLines(progressNotes) {
  const shown = progressNotes.slice(-PROCESS_PANEL_VISIBLE_PROGRESS_NOTES);
  const omitted = progressNotes.length - shown.length;
  const lines = [];
  if (omitted > 0) lines.push(`<font color='grey'>${t('notes.omitted', { count: omitted })}</font>`);
  for (const note of shown) lines.push(`- ${clampChars(note.text, PROGRESS_NOTE_EXCERPT_MAX_CHARS)}`);
  return lines;
}

function buildCollapsiblePanel({ elementId, title, expanded = false, elements, nested = false }) {
  const panel = {
    tag: 'collapsible_panel',
    element_id: elementId,
    expanded,
    header: {
      title: { tag: 'markdown', content: title },
      vertical_align: 'center',
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        color: 'grey',
        size: '16px 16px',
      },
      icon_position: 'follow_text',
      icon_expanded_angle: -180,
    },
    vertical_spacing: '4px',
    elements,
  };
  if (nested) panel.margin = '0px 0px 0px 12px';
  return panel;
}

function markdownElement(content) {
  return { tag: 'markdown', content: neutralizeMentions(content) };
}

function formatCompletionTime(ms) {
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function buildCompletionNote(completedAt) {
  const time = formatCompletionTime(completedAt);
  if (time === '') return null;
  return {
    tag: 'div',
    text: {
      tag: 'plain_text',
      content: t('completedAt', { time }),
      text_size: 'notation',
      text_color: 'grey',
      text_align: 'right',
    },
  };
}

function stepSummaryText(steps) {
  const done = steps.filter((step) => step.status === 'done').length;
  const failed = steps.filter((step) => step.status === 'failed').length;
  const running = steps.filter((step) => step.status === 'running').length;
  const parts = [];
  if (done > 0) parts.push(t('steps.done', { count: done }));
  if (running > 0) parts.push(t('steps.running', { count: running }));
  if (failed > 0) parts.push(t('steps.failed', { count: failed }));
  return parts.join(' · ');
}

function stepTargetMarkup(step, style) {
  if (step.name === 'skill' && step.target !== '') return textTag(step.target, style.color);
  if (step.target === '') return '';
  const extra = step.targetExtra ? ` ${step.targetExtra}` : '';
  return step.targetAsCode ? formatStepTarget(step) : `${textTag(step.target, style.color)}${extra}`;
}

function stepPill(step) {
  return {
    tag: 'interactive_container',
    width: 'auto',
    background_style: 'default',
    has_border: true,
    corner_radius: '16px',
    padding: '2px 8px 2px 8px',
    direction: 'horizontal',
    vertical_align: 'center',
    // 与参考卡片一致：callback 不带 value，客户端按纯展示处理，点不动且可选字。
    behaviors: [{ type: 'callback' }],
    elements: [{
      tag: 'div',
      width: 'auto',
      icon: { tag: 'standard_icon', token: toolIconToken(step.name), color: 'grey' },
      text: {
        tag: 'plain_text',
        content: neutralizeMentions(step.action),
        text_size: 'normal',
        text_color: 'grey',
        text_align: 'left',
      },
    }],
  };
}

function stepNumberCapsule(number) {
  // 序号与工具名同款胶囊：圆角描边、灰字，不带图标。
  return {
    tag: 'interactive_container',
    width: 'auto',
    background_style: 'default',
    has_border: true,
    corner_radius: '16px',
    padding: '2px 8px 2px 8px',
    direction: 'horizontal',
    vertical_align: 'center',
    behaviors: [{ type: 'callback' }],
    elements: [{
      tag: 'div',
      width: 'auto',
      text: {
        tag: 'plain_text',
        content: neutralizeMentions(String(number)),
        text_size: 'normal',
        text_color: 'grey',
        text_align: 'left',
      },
    }],
  };
}

function stepRowElements(step, number) {
  const style = toolStyle(step.name);
  const elements = [{
    tag: 'column_set',
    horizontal_spacing: '4px',
    horizontal_align: 'left',
    flex_mode: 'none',
    vertical_align: 'center',
    columns: [
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [stepNumberCapsule(number)] },
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [stepPill(step)] },
    ],
  }];
  const parts = [];
  const target = stepTargetMarkup(step, style);
  if (target !== '') parts.push(target);
  const status = stepStatusSuffix(step.status);
  if (status !== '') parts.push(status);
  if (parts.length > 0) {
    elements.push({
      tag: 'markdown',
      content: neutralizeMentions(parts.join(' · ')),
      text_size: 'notation',
    });
  }
  // 固定两行式：第一行是序号胶囊 + 工具名胶囊（同一横向 column_set，无额外间距），第二行目标/状态描述。
  return {
    tag: 'column_set',
    horizontal_spacing: '6px',
    horizontal_align: 'left',
    flex_mode: 'none',
    vertical_align: 'top',
    // 整体右缩进，表明这些步骤属于「工具步骤」面板下的内容。
    margin: '0px 0px 0px 12px',
    columns: [{
      tag: 'column',
      width: 'weighted',
      vertical_align: 'top',
      vertical_spacing: '4px',
      elements,
    }],
  };
}

function stepElements(steps) {
  const elements = [];
  const shown = steps.slice(-PROCESS_PANEL_VISIBLE_STEPS);
  const omitted = steps.length - shown.length;
  if (omitted > 0) {
    elements.push({ tag: 'markdown', content: neutralizeMentions(`<font color='grey'>${t('steps.omitted', { count: omitted })}</font>`), text_size: 'notation' });
  }
  for (const [offset, step] of shown.entries()) elements.push(stepRowElements(step, omitted + offset + 1));
  return elements;
}

function subtaskSummaryText(state) {
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const active = activeSubtaskCount(state);
  const ended = Math.max(0, subtaskTotal - active);
  const parts = [];
  if (active > 0) parts.push(t('subtasks.active', { count: active }));
  if (ended > 0) parts.push(t('subtasks.ended', { count: ended }));
  return parts.join(t('listSeparator'));
}

function compactSubtaskSummaryText(state) {
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const active = activeSubtaskCount(state);
  const ended = Math.max(0, subtaskTotal - active);
  const parts = [];
  if (active > 0) parts.push(t('subtasks.compactActive', { count: active }));
  if (ended > 0) parts.push(t('subtasks.compactEnded', { count: ended }));
  return parts.join(t('listSeparator'));
}

function subtaskLines(state) {
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const shownSubtasks = visibleSubtasks(state);
  const omittedSubtasks = Math.max(0, subtaskTotal - shownSubtasks.length);
  const lines = [];
  if (omittedSubtasks > 0) lines.push(`<font color='grey'>${t('subtasks.omitted', { count: omittedSubtasks })}</font>`);
  for (const subtask of shownSubtasks) lines.push(subtaskLine(subtask));
  return lines;
}

function buildProcessPanel(state, { final = false, showPerformance = true } = {}) {
  const performance = showPerformance ? buildPerformancePanel(state, { final }) : null;
  const progressNotes = Array.isArray(state.progressNotes) ? state.progressNotes : [];
  const subtasks = Array.isArray(state.subtasks) ? state.subtasks : [];
  const subtaskTotal = Number.isSafeInteger(state.subtaskTotal) ? state.subtaskTotal : subtasks.length;
  const hasNotes = Array.isArray(state.notes) && state.notes.length > 0;
  if (state.steps.length === 0 && subtaskTotal === 0 && progressNotes.length === 0 && !hasNotes && !performance) return null;
  const summary = [];
  const stepsSummary = stepSummaryText(state.steps);
  if (stepsSummary !== '') summary.push(stepsSummary);
  if (subtaskTotal > 0) {
    const subtaskSummary = final ? subtaskSummaryText(state) : compactSubtaskSummaryText(state);
    if (subtaskSummary !== '') summary.push(t('process.summarySubtask', { summary: subtaskSummary }));
  }
  if (progressNotes.length > 0) summary.push(t('process.summaryThoughts', { count: progressNotes.length }));
  if (final) {
    const elapsed = formatDuration((state.finishedAt ?? state.now()) - state.startedAt);
    if (elapsed !== '') summary.push(t('process.summaryElapsed', { elapsed }));
  }
  const summaryText = summary.join(final ? ' · ' : '·');
  let headerContent = summaryText === ''
    ? t('process.header')
    : t('process.headerWith', { summary: summaryText });
  if (!final && summaryText !== '') {
    const prefix = t('process.prefix');
    const visible = clampDisplayWidth(`${prefix}${summaryText}`, PROCESS_ENTRY_TITLE_MAX_WIDTH);
    headerContent = t('process.headerWith', { summary: visible.slice(prefix.length) });
  }
  const elements = [];
  if (performance) elements.push(performance);
  if (subtasks.length > 0 || subtaskTotal > 0) {
    const subtaskSummary = subtaskSummaryText(state);
    elements.push(buildCollapsiblePanel({
      elementId: CARDKIT_ELEMENT_IDS.subtasks,
      title: subtaskSummary === '' ? t('process.subtasks') : t('process.subtasksWith', { summary: subtaskSummary }),
      expanded: false,
      elements: [markdownElement(subtaskLines(state).join('\n'))],
      nested: true,
    }));
  }
  if (state.steps.length > 0) {
    const summaryLine = stepSummaryText(state.steps);
    elements.push(buildCollapsiblePanel({
      elementId: CARDKIT_ELEMENT_IDS.steps,
      title: summaryLine === '' ? t('process.tools') : t('process.toolsWith', { summary: summaryLine }),
      expanded: false,
      elements: stepElements(state.steps),
      nested: true,
    }));
  }
  if (progressNotes.length > 0) {
    elements.push(buildCollapsiblePanel({
      elementId: CARDKIT_ELEMENT_IDS.notes,
      title: t('process.notes', { count: progressNotes.length }),
      expanded: false,
      elements: [markdownElement(buildProgressNoteLines(progressNotes).join('\n'))],
      nested: true,
    }));
  }
  if (hasNotes) {
    elements.push(markdownElement(state.notes.slice(-3).map((note) => `> ${note.slice(0, 240)}`).join('\n')));
  }
  return buildCollapsiblePanel({
    elementId: CARDKIT_ELEMENT_IDS.process,
    title: headerContent,
    expanded: false,
    elements,
  });
}

function buildStatusParts(state) {
  const displayed = state.presentStatus();
  const elapsed = Math.max(0, state.now() - state.startedAt);
  const base = displayed.action;
  // 固定三个点，只移动加粗位置，保证后续命令文字的水平位置不随动画跳动。
  const lit = 1 + (Math.floor(elapsed / 700) % 3);
  const pulse = lit === 3
    ? `**${base}···**`
    : `**${base}${'·'.repeat(lit)}**<font color='grey'>${'·'.repeat(3 - lit)}</font>`;
  const done = state.steps.filter((step) => step.status === 'done').length;
  const meta = [];
  if (done > 0) meta.push(t('status.doneSteps', { count: done }));
  meta.push(t('elapsed', { duration: formatElapsed(elapsed) }));
  return {
    action: pulse,
    detail: displayed.detail,
    meta: `<font color='grey'>${meta.join(' · ')}</font>`,
  };
}

function buildStatusElements({
  action,
  detail = '',
  meta = '',
  spinnerImageKey = '',
  markdownId = null,
  detailId = null,
  metaId = null,
}) {
  const elements = [];
  const markdown = { tag: 'markdown', content: action };
  if (typeof markdownId === 'string' && markdownId !== '') markdown.element_id = markdownId;
  const imageKey = typeof spinnerImageKey === 'string' ? spinnerImageKey.trim() : '';
  if (imageKey === '') {
    elements.push(markdown);
  } else {
    elements.push({
      tag: 'column_set',
      element_id: 'status_row',
      horizontal_spacing: '4px',
      columns: [
        {
          tag: 'column',
          element_id: 'spinner_col',
          width: 'auto',
          vertical_align: 'center',
          elements: [{
            tag: 'img',
            element_id: 'spinner',
            img_key: imageKey,
            alt: { tag: 'plain_text', content: '' },
            size: '16px 16px',
            scale_type: 'crop_center',
            transparent: true,
            preview: false,
          }],
        },
        {
          tag: 'column',
          element_id: 'status_col',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [markdown],
        },
      ],
    });
  }
  if (typeof detail === 'string' && detail !== '') {
    const detailElement = { tag: 'markdown', content: detail };
    if (typeof detailId === 'string' && detailId !== '') detailElement.element_id = detailId;
    elements.push(detailElement);
  }
  if (typeof meta === 'string' && meta !== '') {
    const metaElement = { tag: 'markdown', content: meta };
    if (typeof metaId === 'string' && metaId !== '') metaElement.element_id = metaId;
    elements.push(metaElement);
  }
  return elements;
}

function initialStatusElements({ spinnerImageKey = '', markdownId = null, detailId = null, metaId = null } = {}) {
  return buildStatusElements({
    action: `**${t('outcome.thinking')}**`,
    detail: mutedDetail(t('hint.thinking')),
    meta: `<font color='grey'>${t('elapsed', { duration: formatElapsed(0) })}</font>`,
    spinnerImageKey,
    markdownId,
    detailId,
    metaId,
  });
}

function buildRecentNoteExcerpt(state) {
  const note = normalizeText(state?.recentNote ?? '');
  if (note === '') return '';
  const excerpt = clampDisplayWidth(sanitizeStatusText(note), RECENT_NOTE_EXCERPT_MAX_WIDTH);
  return mutedDetail(t('recentNote', { excerpt }));
}

function buildDenialNotice(state) {
  const denials = Array.isArray(state?.denials) ? state.denials : [];
  if (denials.length === 0) return null;
  const lines = denials.slice(-3).map((item) => (
    t('denial.line', {
      name: safeInline(item.name, 60),
      reason: safeInline(item.reason || t('denial.defaultReason'), 160),
    })
  ));
  return { tag: 'markdown', content: neutralizeMentions(`**${t('denial.title')}**\n${lines.join('\n')}`) };
}

function buildOutcomeCard({ label, colleagueLabel, state, template, notice }) {
  const elements = [];
  const panel = state ? buildProcessPanel(state, { final: true, showPerformance: false }) : null;
  if (panel) {
    elements.push(panel);
    elements.push({ tag: 'hr' });
  }
  const denial = buildDenialNotice(state);
  if (denial) elements.push(denial);
  elements.push({ tag: 'markdown', content: notice });
  const title = label || state?.sessionTitle || state?.label || '';
  const colleague = colleagueLabel || state?.label || '';
  return buildCardWithElements({ label: title, subtitle: colleagueSubtitle(title, colleague), elements, template });
}

export function buildProgressCard({ label, state, colleagueLabel = '', spinnerImageKey = '' }) {
  const title = label || state.sessionTitle || state.label || '';
  const colleague = colleagueLabel || state.label || '';
  const elements = [];
  const panel = buildProcessPanel(state);
  if (panel) elements.push(panel);
  elements.push(...buildStatusElements({ ...buildStatusParts(state), spinnerImageKey }));
  const current = state.currentText.trim();
  if (current !== '') {
    elements.push({ tag: 'markdown', content: neutralizeMentions(truncateForCard(current, 3500)) });
  } else {
    const excerpt = buildRecentNoteExcerpt(state);
    if (excerpt !== '') elements.push(markdownElement(excerpt));
  }
  return buildCardWithElements({
    label: title,
    subtitle: colleagueSubtitle(title, colleague),
    elements,
    template: state.status === 'waiting-approval' ? 'orange' : 'wathet',
  });
}

function buildCardKitCard({ label, elements, template = 'blue', subtitle = '', streaming = true }) {
  const card = buildCardWithElements({ label, elements, template, subtitle });
  card.config = streaming
    ? { update_multi: true, streaming_mode: true, streaming_config: CARDKIT_STREAMING_CONFIG }
    : { update_multi: true };
  return card;
}

export function buildCardKitThinkingCard({ label, spinnerImageKey = '' }) {
  return buildCardKitCard({
    label,
    subtitle: t('outcome.thinking').replace(/…$/, ''),
    template: 'wathet',
    elements: initialStatusElements({
      spinnerImageKey,
      markdownId: CARDKIT_ELEMENT_IDS.status,
      detailId: CARDKIT_ELEMENT_IDS.statusDetail,
      metaId: CARDKIT_ELEMENT_IDS.statusMeta,
    }),
  });
}

export function buildCardKitQueuedCard({ label, hint = '', elapsedMs = null }) {
  return buildCardKitCard({
    label,
    subtitle: t('outcome.queued'),
    template: 'wathet',
    elements: [{
      tag: 'markdown',
      element_id: CARDKIT_ELEMENT_IDS.status,
      content: queuedCardContent(hint, elapsedMs),
    }],
  });
}

export function buildCardKitProgressCard({ label, state, colleagueLabel = '', spinnerImageKey = '' }) {
  const title = label || state.sessionTitle || state.label || '';
  const colleague = colleagueLabel || state.label || '';
  const elements = [];
  const panel = buildProcessPanel(state);
  if (panel) elements.push(panel);
  elements.push(...buildStatusElements({
    ...buildStatusParts(state),
    spinnerImageKey,
    markdownId: CARDKIT_ELEMENT_IDS.status,
    detailId: CARDKIT_ELEMENT_IDS.statusDetail,
    metaId: CARDKIT_ELEMENT_IDS.statusMeta,
  }));
  const current = state.currentText.trim();
  if (current !== '') {
    elements.push({
      tag: 'markdown',
      element_id: CARDKIT_ELEMENT_IDS.answer,
      content: neutralizeMentions(truncateForCard(current, 3500)),
    });
  } else {
    const excerpt = buildRecentNoteExcerpt(state);
    if (excerpt !== '') elements.push(markdownElement(excerpt));
  }
  return buildCardKitCard({
    label: title,
    subtitle: colleagueSubtitle(title, colleague),
    template: state.status === 'waiting-approval' ? 'orange' : 'wathet',
    elements,
  });
}

export function buildFinalCard({ label, state, text, colleagueLabel = '', completedAt = null }) {
  const elements = [];
  const panel = state ? buildProcessPanel(state, { final: true }) : null;
  if (panel) {
    elements.push(panel);
    elements.push({ tag: 'hr' });
  }
  const body = preserveValidatedMentions(String(text ?? '').trim());
  elements.push({ tag: 'markdown', content: body === '' ? '…' : body });
  const denial = buildDenialNotice(state);
  if (denial) elements.push(denial);
  const completionNote = buildCompletionNote(completedAt);
  if (completionNote) elements.push(completionNote);
  const title = label || state?.sessionTitle || state?.label || '';
  const colleague = colleagueLabel || state?.label || '';
  return buildCardWithElements({
    label: title,
    subtitle: colleagueSubtitle(title, colleague),
    elements,
    template: 'blue',
  });
}

export function buildContinuationCard({ label, text, colleagueLabel = '', index, total }) {
  const body = preserveValidatedMentions(String(text ?? '').trim());
  const title = label || '';
  const colleague = colleagueSubtitle(title, colleagueLabel);
  const continuation = t('continuation', { index: index + 1, total });
  const subtitle = colleague === '' ? continuation : `${colleague} · ${continuation}`;
  const elements = [{ tag: 'markdown', content: body === '' ? '…' : body }];
  if (Number.isInteger(index) && index > 0) {
    elements.push({ tag: 'markdown', content: `<font color='grey'>${t('continuation.perfHint')}</font>`, text_size: 'notation' });
  }
  return buildCardWithElements({
    label: title,
    subtitle,
    elements,
    template: 'blue',
  });
}

function safeInline(value, max = 300) {
  return neutralizeMentions(String(value ?? '').replace(/`/g, '｀').replace(/\s+/g, ' ').trim()).slice(0, max);
}

const MENTION_OPEN_ID = /^ou_[A-Za-z0-9_]+$/;

function mentionMarkup(value) {
  const id = String(value ?? '').trim();
  return MENTION_OPEN_ID.test(id) ? `<at id=${id}></at>` : '';
}

function formatRequesterForCard(requester, requesterId) {
  const mention = mentionMarkup(requesterId) || mentionMarkup(requester);
  if (mention !== '') return mention;
  return safeInline(requester || t('unknown'), 80);
}

function formatActorForCard(value, fallback = t('unknown')) {
  const mention = mentionMarkup(value);
  if (mention !== '') return mention;
  return safeInline(value || fallback, 80);
}

function formatPeopleForCard(people, max = 400) {
  const parts = [];
  for (const person of Array.isArray(people) ? people : []) {
    const id = String(person?.id ?? '').trim();
    const name = String(person?.name ?? '').trim();
    const roleKey = person?.role === 'admin'
      ? 'role.admin'
      : (person?.role === 'admin+triggerer' ? 'role.adminTriggerer' : 'role.triggerer');
    const role = t(roleKey);
    const mention = mentionMarkup(id);
    const who = mention !== '' ? mention : safeInline(name !== '' && name !== id ? name : id, 60);
    const label = [who, role].filter((part) => part !== '').join(' ');
    if (label !== '') parts.push(label);
  }
  const chars = [...parts.join(t('listSeparator'))];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function formatClock(ms) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return t('unknownTime');
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const APPROVAL_TEMPLATES = Object.freeze({
  pending: 'orange',
  approved: 'green',
  rejected: 'red',
  expired: 'grey',
  cancelled: 'grey',
});

const APPROVAL_STATUS_TEXT = Object.freeze({
  approved: '已批准（仅本次有效）',
  rejected: '已拒绝',
  expired: '已过期，未执行',
  cancelled: '已取消',
});

export function buildApprovalCard({
  label,
  requester = '',
  requesterId = '',
  toolName = '',
  summary = '',
  reason = '',
  code = '',
  expiresAt = 0,
  status = 'pending',
  decidedBy = null,
  approvalId = '',
  authorizedPeople = [],
  adminsOnly = false,
}) {
  const colleagueLabel = safeInline(label || t('aiColleague'), 60);
  const lines = [
    t('approval.colleague', { value: colleagueLabel }),
    t('approval.requester', { value: formatRequesterForCard(requester, requesterId) }),
    t('approval.tool', { value: safeInline(toolName || t('approval.unknownTool'), 60) }),
    t('approval.action', { value: safeInline(redactSensitiveText(summary || t('approval.noSummary')).text, 320) }),
  ];
  if (adminsOnly) lines.push(t('approval.type'));
  if (reason) lines.push(t('approval.reason', { value: safeInline(redactSensitiveText(reason).text, 200) }));
  if (status === 'pending' && Array.isArray(authorizedPeople) && authorizedPeople.length > 0) {
    lines.push(t('approval.authorized', { value: formatPeopleForCard(authorizedPeople) }));
  }
  if (status === 'pending') {
    lines.push(t('approval.code', { code: safeInline(code, 12), time: formatClock(expiresAt) }));
  }
  const elements = [{ tag: 'markdown', content: lines.join('\n') }];
  if (status === 'pending') {
    elements.push(
      {
        tag: 'button',
        text: { tag: 'plain_text', content: t('approval.approveOnce') },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { action: 'approve_tool', approvalId, decision: 'allow' } }],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: t('approval.reject') },
        type: 'default',
        behaviors: [{ type: 'callback', value: { action: 'deny_tool', approvalId, decision: 'deny' } }],
      },
      {
        tag: 'markdown',
        content: adminsOnly
          ? t('approval.hintAdmins', { code: safeInline(code, 12) })
          : t('approval.hintMembers', { code: safeInline(code, 12) }),
      },
    );
  } else {
    const statusKey = `approval.status.${status}`;
    const translated = t(statusKey);
    const statusLine = translated !== statusKey ? translated : t('approval.status.ended');
    const actor = decidedBy ? t('approval.actor', { actor: formatActorForCard(decidedBy) }) : '';
    elements.push({
      tag: 'markdown',
      content: t('approval.state', { status: statusLine, actor }),
    });
  }
  return buildCardWithElements({
    label: colleagueLabel,
    elements,
    template: APPROVAL_TEMPLATES[status] ?? 'orange',
  });
}

const QUESTION_TEMPLATES = Object.freeze({
  pending: 'orange',
  answered: 'green',
  cancelled: 'grey',
  expired: 'grey',
});

const QUESTION_STATUS_TEXT = Object.freeze({
  answered: '已回答',
  cancelled: '已取消',
  expired: '已超时',
});

function answerText(answer, question = null) {
  const selected = Array.isArray(answer?.selected) ? answer.selected.filter((item) => typeof item === 'string' && item !== '') : [];
  const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : '';
  const labels = new Map(
    (Array.isArray(question?.options) ? question.options : [])
      .map((option) => [option.label, option.displayLabel ?? option.label]),
  );
  const parts = [];
  if (selected.length > 0) parts.push(selected.map((label) => labels.get(label) ?? label).join(t('listSeparator')));
  if (custom !== '') parts.push(custom);
  return parts.join(t('answerJoin'));
}

const QUESTION_FORM_NAME = 'question_form';
const QUESTION_FORM_FIELD_PREFIX = 'q_';

export function questionFormFieldName(questionIndex) {
  return `${QUESTION_FORM_FIELD_PREFIX}${questionIndex}`;
}

function questionPromptLines(question, questionIndex, { current = '', multiSelectHint = false } = {}) {
  const lines = [t('question.title', {
    index: questionIndex + 1,
    text: safeInline(question.displayQuestion ?? question.question, 300),
  })];
  const detail = question.displayDetail ?? question.detail;
  if (detail) lines.push(t('question.detail', { detail: safeInline(detail, 300) }));
  for (const option of question.options ?? []) {
    if (typeof option.description === 'string' && option.description.trim() !== '') {
      lines.push(`<font color='grey'>${t('question.option', {
        label: safeInline(option.displayLabel ?? option.label, 40),
        description: safeInline(option.description, 120),
      })}</font>`);
    }
  }
  if (question.kind === 'approval' && (question.options ?? []).some((option) => option.label === 'Always allow' || option.label === 'Always deny')) {
    lines.push(`<font color='grey'>${t('question.alwaysHint')}</font>`);
  }
  if (current !== '') lines.push(`<font color='grey'>${t('question.current', { value: safeInline(current, 200) })}</font>`);
  if (multiSelectHint && question.multiSelect === true && (question.options?.length ?? 0) > 0) {
    lines.push(`<font color='grey'>${t('question.multiHint')}</font>`);
  }
  return lines;
}

function buildQuestionFormField(question, questionIndex, questionId) {
  const options = (Array.isArray(question.options) ? question.options : []).map((option, optionIndex) => ({
    text: { tag: 'plain_text', content: safeInline(option.displayLabel ?? option.label, 40) },
    value: String(optionIndex),
  }));
  return {
    tag: question.multiSelect === true ? 'multi_select_static' : 'select_static',
    name: questionFormFieldName(questionIndex),
    required: true,
    width: 'fill',
    placeholder: { tag: 'plain_text', content: question.multiSelect === true ? t('question.selectMulti') : t('question.select') },
    options,
    behaviors: [{ type: 'callback', value: { action: 'form_field', questionId } }],
  };
}

function buildQuestionForm(questions, questionId) {
  const elements = [];
  questions.forEach((question, questionIndex) => {
    elements.push({
      tag: 'markdown',
      content: questionPromptLines(question, questionIndex, { multiSelectHint: true }).join('\n'),
    });
    elements.push(buildQuestionFormField(question, questionIndex, questionId));
  });
  elements.push({
    tag: 'button',
    text: { tag: 'plain_text', content: t('question.submit') },
    type: 'primary',
    form_action_type: 'submit',
    name: 'submit_question',
    behaviors: [{ type: 'callback', value: { action: 'submit_question_form', questionId } }],
  });
  return { tag: 'form', name: QUESTION_FORM_NAME, elements };
}

export function buildQuestionCard({
  label,
  requester = '',
  requesterId = '',
  code = '',
  questions = [],
  answers = [],
  authorizedPeople = [],
  status = 'pending',
  answeredBy = null,
  questionId = '',
}) {
  const colleagueLabel = safeInline(label || t('aiColleague'), 60);
  const answerById = new Map(
    (Array.isArray(answers) ? answers : [])
      .filter((item) => item && typeof item.id === 'string')
      .map((item) => [item.id, item]),
  );
  const isApproval = questions.some((question) => question?.kind === 'approval');
  const isNotice = questions.length === 1 && questions[0]?.kind === 'notice';
  const elements = [];
  const headerLines = [
    t('approval.colleague', { value: colleagueLabel }),
    t('approval.requester', { value: formatRequesterForCard(requester, requesterId) }),
  ];
  if (isApproval) headerLines.push(t('question.typeApproval'));
  else if (isNotice) headerLines.push(t('question.typeNotice'));
  if (status === 'pending') headerLines.push(t('question.answerCode', { code: safeInline(code, 12) }));
  elements.push({ tag: 'markdown', content: headerLines.join('\n') });

  const useForm = status === 'pending'
    && questions.length > 0
    && questions.every((question) => Array.isArray(question.options) && question.options.length > 0)
    && (questions.length > 1 || questions.some((question) => question.multiSelect === true));
  const needsSubmit = !useForm && status === 'pending' && questions.some((question) => question.multiSelect === true);
  if (useForm) {
    elements.push(buildQuestionForm(questions, questionId));
  } else {
    questions.forEach((question, questionIndex) => {
      const answer = answerById.get(question.id) ?? null;
      const selected = new Set(Array.isArray(answer?.selected) ? answer.selected : []);
      const lines = questionPromptLines(question, questionIndex, {
        current: answerText(answer, question),
        multiSelectHint: true,
      });
      elements.push({ tag: 'markdown', content: lines.join('\n') });

      if (status !== 'pending' || !Array.isArray(question.options) || question.options.length === 0) return;
      question.options.forEach((option, optionIndex) => {
        const isSelected = selected.has(option.label);
        elements.push({
          tag: 'button',
          text: { tag: 'plain_text', content: `${isSelected ? '✓ ' : ''}${safeInline(option.displayLabel ?? option.label, 30)}` },
          type: isSelected ? 'primary' : 'default',
          behaviors: [{
            type: 'callback',
            value: {
              action: 'answer_question',
              questionId,
              questionIndex,
              optionIndex,
            },
          }],
        });
      });
    });
  }

  if (status === 'pending') {
    if (needsSubmit) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: t('question.submit') },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { action: 'submit_question', questionId } }],
      });
    }
    if (Array.isArray(authorizedPeople) && authorizedPeople.length > 0) {
      elements.push({
        tag: 'markdown',
        content: t('approval.authorized', { value: formatPeopleForCard(authorizedPeople) }),
      });
    }
    const multiple = questions.length > 1;
    elements.push({
      tag: 'markdown',
      content: t('question.hint', {
        code: safeInline(code, 12),
        multiple: multiple ? t('question.multipleFormat') : '',
      }),
    });
  } else {
    const statusKey = `question.status.${status}`;
    const translated = t(statusKey);
    const statusText = translated !== statusKey ? translated : t('question.status.ended');
    const actor = answeredBy ? t('approval.actor', { actor: formatActorForCard(answeredBy) }) : '';
    const lines = [t('approval.state', { status: statusText, actor })];
    if (status === 'answered') {
      questions.forEach((question, questionIndex) => {
        const text = answerText(answerById.get(question.id), question);
        lines.push(t('question.title', {
          index: questionIndex + 1,
          text: safeInline(text || t('question.unanswered'), 240),
        }));
      });
    }
    elements.push({ tag: 'markdown', content: lines.join('\n') });
  }

  return buildCardWithElements({
    label: colleagueLabel,
    subtitle: status === 'pending'
      ? (isApproval ? t('question.subtitleApproval') : (isNotice ? t('question.subtitleNotice') : t('question.subtitleQuestion')))
      : (() => {
        const key = `question.status.${status}`;
        const translated = t(key);
        return translated !== key ? translated : '';
      })(),
    elements,
    template: QUESTION_TEMPLATES[status] ?? 'orange',
  });
}

const ATTACHMENT_REVIEW_STATES = Object.freeze({
  checking: {
    titleKey: 'attachment.checking.title',
    detailKey: 'attachment.checking.detail',
    subtitleKey: 'attachment.checking.subtitle',
    template: 'wathet',
  },
  passed: {
    titleKey: 'attachment.passed.title',
    detailKey: 'attachment.passed.detail',
    subtitleKey: 'attachment.passed.subtitle',
    template: 'green',
  },
  approval: {
    titleKey: 'attachment.approval.title',
    detailKey: 'attachment.approval.detail',
    subtitleKey: 'attachment.approval.subtitle',
    template: 'orange',
  },
  sent: {
    titleKey: 'attachment.sent.title',
    detailKey: 'attachment.sent.detail',
    subtitleKey: 'attachment.sent.subtitle',
    template: 'green',
  },
  failed: {
    titleKey: 'attachment.failed.title',
    detailKey: 'attachment.failed.detail',
    subtitleKey: 'attachment.failed.subtitle',
    template: 'grey',
  },
});

export function buildAttachmentReviewCard({ label, fileName = '', status = 'checking', reviewId = '' } = {}) {
  const colleagueLabel = safeInline(label || t('aiColleague'), 60);
  const name = safeInline(fileName || t('attachment.unnamed'), 120);
  const state = ATTACHMENT_REVIEW_STATES[status] ?? ATTACHMENT_REVIEW_STATES.checking;
  const elements = [{
    tag: 'markdown',
    content: `${t('attachment.title', { title: t(state.titleKey), name })}\n<font color='grey'>${t(state.detailKey)}</font>`,
  }];
  if (status === 'checking' && typeof reviewId === 'string' && reviewId !== '') {
    elements.push(
      {
        tag: 'button',
        text: { tag: 'plain_text', content: t('attachment.approve') },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { action: 'approve_attachment_review', reviewId } }],
      },
      {
        tag: 'markdown',
        content: t('attachment.adminsOnly'),
      },
    );
  }
  return buildCardWithElements({
    label: colleagueLabel,
    subtitle: t(state.subtitleKey),
    elements,
    template: state.template,
  });
}
