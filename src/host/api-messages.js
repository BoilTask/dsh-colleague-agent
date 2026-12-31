import { ConfigValidationError } from '../shared/config.js';
import { localeFromTag } from '../shared/language.js';

export const API_LOCALE_HEADER = 'x-colleague-locale';

const FIELD_LABELS = new Map([
  ['默认工作区', 'default workspace'],
  ['可切换工作区', 'switchable workspace'],
  ['群 ID', 'group ID'],
  ['工作区 ID', 'workspace ID'],
  ['审批人 open_id', 'approver open_id'],
]);

function translateLabel(label) {
  const value = String(label ?? '').trim();
  return FIELD_LABELS.get(value) ?? value;
}

function joinList(text) {
  return String(text ?? '')
    .split('、')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .join(', ');
}

const EN_RULES = [
  // ConfigValidationError details
  [/^应为对象$/, () => 'must be an object'],
  [/^应为字符串$/, () => 'must be a string'],
  [/^长度不能超过 (\d+)（含来源标注）$/, (m) => `must be at most ${m[1]} characters including attribution`],
  [/^长度不能超过 (\d+)$/, (m) => `must be at most ${m[1]} characters`],
  [/^格式不正确$/, () => 'has an invalid format'],
  [/^不能为空$/, () => 'must not be empty'],
  [/^应为 (\d+) 到 (\d+) 的整数$/, (m) => `must be an integer between ${m[1]} and ${m[2]}`],
  [/^应为布尔值$/, () => 'must be a boolean'],
  [/^应为数组$/, () => 'must be an array'],
  [/^最多 (\d+) 项$/, (m) => `must contain at most ${m[1]} items`],
  [/^最多 (\d+) 条$/, (m) => `must contain at most ${m[1]} entries`],
  [/^最多 (\d+) 位同事$/, (m) => `at most ${m[1]} colleagues are allowed`],
  [/^(.+?)应为字符串$/, (m) => `${translateLabel(m[1])} must be a string`],
  [/^(.+?)格式不正确：(.+)$/, (m) => `${translateLabel(m[1])} has an invalid format: ${m[2] === '（空）' ? '(empty)' : m[2]}`],
  [/^无法生成唯一同事 ID，请稍后重试$/, () => 'Could not generate a unique colleague ID. Please try again.'],
  [/^无法生成唯一资料 ID，请稍后重试$/, () => 'Could not generate a unique knowledge ID. Please try again.'],
  [/^资料 ID 重复：(.+)$/, (m) => `Duplicate knowledge ID: ${m[1]}`],
  [/^同事 ID 重复：(.+)$/, (m) => `Duplicate colleague ID: ${m[1]}`],
  [/^不支持字段：(.+)$/, (m) => `Unsupported fields: ${joinList(m[1])}`],
  [/^只能是 feishu 或 lark$/, () => 'must be feishu or lark'],
  [/^应为绝对路径$/, () => 'must be an absolute path'],
  [/^首版只支持 on-demand$/, () => 'only on-demand is supported for now'],
  [/^只能是 auto、zh-CN 或 en-US$/, () => 'must be auto, zh-CN, or en-US'],
  [/^只支持配置版本 (\d+)$/, (m) => `only configuration version ${m[1]} is supported`],
  [/^只能是 local、colleague 或 shared$/, () => 'must be local, colleague, or shared'],
  [/^仅本聊天记忆需要填写 chatId$/, () => 'chatId is required for local-only memories'],
  [/^不能修改同事 ID$/, () => 'the colleague ID cannot be changed'],
  [/^只能是 text 或 card$/, () => 'must be text or card'],
  [/^kind=text 时需要提供非空 text$/, () => 'a non-empty text is required when kind=text'],
  [/^需要提供同事 id 或显示名$/, () => 'a colleague id or label is required'],
  [/^应为可序列化的对象$/, () => 'must be a serializable object'],
  [/^附加 attribution 需要 Card 2\.0 且含 body\.elements；请自行在卡片中标注来源，或省略 attribution$/, () => 'attribution requires a Card 2.0 card with body.elements; add the source to the card yourself or omit attribution'],

  // admin-api.js
  [/^请求体应为合法 JSON$/, () => 'Request body must be valid JSON'],
  [/^请求体应为 JSON 对象$/, () => 'Request body must be a JSON object'],
  [/^处理请求时出现内部错误，请查看 DSH 日志$/, () => 'An internal error occurred while handling the request. Check the DSH log for details.'],
  [/^未知错误$/, () => 'Unknown error'],

  // FeishuColleagueService (index.js)
  [/^记忆服务不可用$/, () => 'Memory service is unavailable'],
  [/^同事的本地数据库不可用$/, () => 'The colleague’s local database is unavailable'],
  [/^重建摘要失败：(.+)$/, (m) => `Failed to rebuild the summary: ${translateDetail(m[1])}`],
  [/^模型返回空内容$/, () => 'the model returned empty content'],
  [/^模型调用失败$/, () => 'the model call failed'],
  [/^找不到记忆：(.+)$/, (m) => `Memory not found: ${m[1]}`],
  [/^找不到待确认的共享候选$/, () => 'No pending shared-memory candidate found'],
  [/^找不到对应的摘要$/, () => 'Summary not found'],
  [/^找不到团队公共资料：(.+)$/, (m) => `Team shared knowledge not found: ${m[1]}`],
  [/^当前 DSH 没有可用的工作区列表，无法绑定工作区$/, () => 'No DSH workspace list is available, so workspaces cannot be bound'],
  [/^(.+?) 指向的工作区不存在：(.+)$/, (m) => `The ${translateLabel(m[1])} does not exist: ${m[2]}`],
  [/^(.+?) 指向的工作区主目录不可用：(.+?)（(.+?)）$/, (m) => `The main directory of the ${translateLabel(m[1])} is unavailable: ${m[2]} (${m[3] === '未配置目录' ? 'not configured' : m[3]})`],
  [/^找不到同事：(.+)$/, (m) => `Colleague not found: ${m[1]}`],
  [/^该同事存在未解析的配置变更，暂时冻结：(.+)$/, (m) => `This colleague has an unresolved configuration change and is temporarily frozen: ${m[1]}`],
  [/^模型配置无效：(.+)$/, (m) => `Invalid model configuration: ${translateDetail(m[1])}`],
  [/^首次保存需要填写 App Secret$/, () => 'App Secret is required on first save'],
  [/^保存 App Secret 失败：(.+)$/, (m) => `Failed to save App Secret: ${m[1]}`],
  [/^登记配置变更失败：(.+)$/, (m) => `Failed to record the configuration change: ${m[1]}`],
  [/^配置已被其他变更修改，请重试$/, () => 'The configuration was changed elsewhere. Please try again.'],
  [/^登记删除意图失败：(.+)$/, (m) => `Failed to record the deletion intent: ${m[1]}`],
  [/^配置已移除，但删除提交标记写入失败，等待启动恢复：(.+)$/, (m) => `The configuration was removed, but writing the deletion commit marker failed; waiting for startup recovery: ${m[1]}`],
  [/^读取 App Secret 失败：(.+)$/, (m) => `Failed to read App Secret: ${m[1]}`],
  [/^尚未保存这个应用的 App Secret$/, () => 'No App Secret has been saved for this app yet'],
  [/^连接测试失败：(.+)$/, (m) => `Connection test failed: ${m[1]}`],
  [/^代发过于频繁：同一同事在同一群至少间隔 (\d+) 毫秒$/, (m) => `Sending too frequently: the same colleague must wait at least ${m[1]} ms between sends to the same group`],
  [/^相同 idempotencyKey 已有记录（状态：(.+?)），不会自动重试；请换新的 idempotencyKey 或先人工确认$/, (m) => `A record already exists for this idempotencyKey (status: ${m[1]}); it will not be retried automatically. Use a new idempotencyKey or confirm manually first`],
  [/^显示名「(.+?)」对应多位同事，请改用 id$/, (m) => `The label “${m[1]}” matches multiple colleagues; use the id instead`],
  [/^同事「(.+?)」已暂停$/, (m) => `Colleague “${m[1]}” is paused`],
  [/^同事「(.+?)」未开启 Agent 代发（allowAgentSend）$/, (m) => `Colleague “${m[1]}” has not enabled agent sending (allowAgentSend)`],
  [/^群 (.+?) 不在同事「(.+?)」的允许列表中$/, (m) => `Group ${m[1]} is not in the allowed list for colleague “${m[2]}”`],
  [/^应用 (.+?) 已在同事列表中（(.+?)）$/, (m) => `App ${m[1]} is already in the colleague list (${m[2]})`],
  [/^保存后未找到新建同事$/, () => 'The new colleague was not found after saving'],
  [/^目标同事不存在或已被移除$/, () => 'The target colleague does not exist or was removed'],
  [/^扫码返回的 App ID 与目标同事不一致$/, () => 'The App ID returned by the QR flow does not match the target colleague'],
  [/^保存补齐权限后的凭据失败：(.+)$/, (m) => `Failed to save credentials after adding permissions: ${m[1]}`],

  // model-selection.js
  [/^当前 DSH 无法校验模型配置$/, () => 'This DSH instance cannot validate model configurations'],
  [/^无法读取模型提供方列表：(.+)$/, (m) => `Could not read the model provider list: ${m[1]}`],
  [/^模型提供方不存在或未启用：(.+)$/, (m) => `Model provider does not exist or is not enabled: ${m[1]}`],
  [/^模型不可用：(.+?)（(.+?)）$/, (m) => `Model unavailable: ${m[1]} (${m[2]})`],
  [/^模型不可用：(.+)$/, (m) => `Model unavailable: ${m[1]}`],
  [/^(主模型|辅助模型)不支持思考等级设置$/, (m) => `${m[1] === '主模型' ? 'The primary model' : 'The auxiliary model'} does not support reasoning effort settings`],
  [/^(主模型|辅助模型)不支持思考等级「(.+?)」；可选：(.+)$/, (m) => `${m[1] === '主模型' ? 'The primary model' : 'The auxiliary model'} does not support reasoning effort “${m[2]}”; available: ${joinList(m[3])}`],

  // config-store.js
  [/^无法读取配置文件 (.+)：(.+)$/, (m) => `Could not read the configuration file ${m[1]}: ${m[2]}`],
  [/^无法保存配置文件 (.+)：(.+)$/, (m) => `Could not save the configuration file ${m[1]}: ${m[2]}`],
  [/^配置文件损坏，且备份失败：(.+)$/, (m) => `The configuration file is corrupted and the backup failed: ${m[1]}`],
  [/^配置文件无法读取，原文件已备份：(.+)$/, (m) => `The configuration file could not be read; the original was backed up: ${m[1]}`],
  [/^(.+?)；新空配置也未能写入：(.+)$/, (m) => `${translateDetail(m[1])}; the new empty configuration could not be written either: ${m[2]}`],
  [/^配置文件损坏$/, () => 'The configuration file is corrupted'],

  // nested ConfigValidationError inside an ApiError message
  [/^([A-Za-z][A-Za-z0-9_.[\]-]*): (.+)$/, (m) => `${m[1]}: ${translateDetail(m[2])}`],
];

function translateDetail(text) {
  const value = String(text ?? '');
  for (const [pattern, replace] of EN_RULES) {
    const match = pattern.exec(value);
    if (match) return replace(match);
  }
  return value;
}

export function translateApiMessage(message, locale = 'zh-CN') {
  if (localeFromTag(locale) !== 'en-US') return String(message ?? '');
  return translateDetail(message);
}

export function localizeApiErrorMessage(error, locale = 'zh-CN') {
  let message = error instanceof Error ? error.message : String(error ?? '未知错误');
  if (localeFromTag(locale) !== 'en-US') return message;
  if (error instanceof ConfigValidationError) {
    const index = message.indexOf(': ');
    if (index > 0) {
      return `${message.slice(0, index)}: ${translateDetail(message.slice(index + 2))}`;
    }
  }
  return translateDetail(message);
}
