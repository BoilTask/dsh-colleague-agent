import { randomBytes, randomUUID } from 'node:crypto';
import { buildQuestionCard, questionFormFieldName } from './cards.js';
import { DEFAULT_LOCALE, createTranslator, currentLocale, registerTranslations, withLocale } from './i18n.js';
import { buildAuthorization, describeAuthorized } from './interaction-auth.js';
import { messageThreadKey } from './topic.js';
import { localeFromTag } from '../shared/language.js';

registerTranslations('question-broker', {
  'cua.detail': {
    zh: 'DeepSeek Harness 现在可以协助你操作桌面应用。智能体访问任何应用前，都会先征得你的同意。操作会尽量在后台完成，除非你允许，否则不会接管你的鼠标和键盘。在对话中点击停止即可终止所有操作。在「插件 → 自动电脑操作」中，你可以随时开启或关闭此功能，并配置应用权限和偏好设置。',
    en: 'DeepSeek Harness can now help you operate desktop apps. The agent will ask for your permission before accessing any app. Actions run in the background where possible, and the agent will not take over your mouse and keyboard unless you allow it. Click Stop in the conversation to end all actions. You can turn this feature on or off at any time under Plugins → Computer Use, and configure app permissions and preferences.',
  },
  'cua.gotIt': { zh: '知道了', en: 'Got it' },
  'role.admin': { zh: '管理员', en: 'administrator' },
  'role.triggerer': { zh: '触发者', en: 'triggerer' },
  'role.adminTriggerer': { zh: '管理员/触发者', en: 'administrator/triggerer' },
  'toast.stopped': { zh: '问答功能已停止', en: 'Questions are no longer available.' },
  'toast.stale': { zh: '这条提问已失效或已回答', en: 'This question has expired or has already been answered.' },
  'toast.unauthorized': { zh: '无权限：本次仅 {people} 可操作', en: 'Permission denied. Authorized responders: {people}' },
  'toast.unrecognized': { zh: '无法识别的回答操作', en: 'This answer action is not recognized.' },
  'toast.missing': { zh: '还有问题未回答：第 {missing} 题', en: 'Unanswered questions: {missing}.' },
  'toast.submitted': { zh: '已提交回答', en: 'Answers submitted.' },
  'toast.selectionUpdated': { zh: '已更新选择：{label}', en: 'Selection updated: {label}' },
  'toast.recorded': { zh: '已记录第 {number} 题', en: 'Recorded answer to question {number}.' },
  'text.unauthorized': { zh: '无权限：本次仅 {people} 可操作。', en: 'Permission denied. Authorized responders: {people}.' },
  'text.usage': { zh: '用法：{usage}', en: 'Usage: {usage}' },
  'usage.single': { zh: '回答 {code} <答案>', en: 'answer {code} <answer>' },
  'usage.multiple': { zh: '回答 {code} 1=答案 2=答案', en: 'answer {code} 1=answer 2=answer' },
  'text.outOfRange': { zh: '题号超出范围：{number}。用法：{usage}', en: 'Question number out of range: {number}. Usage: {usage}' },
  'text.recorded': { zh: '已记录，还需回答第 {missing} 题。', en: 'Recorded. Still waiting for answers to: {missing}.' },
  'error.stopped': { zh: '问答功能已停止', en: 'Questions are no longer available.' },
  'error.empty': { zh: '没有问题需要回答', en: 'There are no questions to answer.' },
  'error.cancelled': { zh: '问题已取消', en: 'The question was cancelled.' },
  'error.missingReplyTarget': { zh: '缺少触发消息，无法发送提问', en: 'A triggering message is required to send the question.' },
  'error.noAuthorized': { zh: '没有可回答的人', en: 'No one is authorized to answer.' },
  'error.sendFailed': { zh: '发送提问卡片失败：{detail}', en: 'Failed to send the question card: {detail}' },
  'error.timedOut': { zh: '问题已超时', en: 'The question timed out.' },
});

const t = createTranslator('question-broker');

function safeMessage(error, locale = DEFAULT_LOCALE) {
  const isEnglish = localeFromTag(locale, DEFAULT_LOCALE) === 'en-US';
  const unknown = isEnglish ? 'Unknown error' : '未知错误';
  const redacted = isEnglish ? '[redacted]' : '[已隐藏]';
  let message = error instanceof Error ? error.message : String(error ?? unknown);
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, `Bearer ${redacted}`);
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, redacted);
  message = message.replace(/\s+/g, ' ').trim();
  return message.length > 250 ? `${message.slice(0, 250)}…` : (message || unknown);
}

function cardEvent(payload) {
  if (payload && typeof payload === 'object' && payload.event && typeof payload.event === 'object') {
    return payload.event;
  }
  return payload;
}

const APPROVAL_OPTION_LABELS = Object.freeze({
  'zh-CN': Object.freeze({
    'Allow for this session': '本会话允许',
    Deny: '拒绝',
    'Always allow': '始终允许',
    'Always deny': '始终拒绝',
  }),
  'en-US': Object.freeze({
    'Allow for this session': 'Allow for this session',
    Deny: 'Deny',
    'Always allow': 'Always allow',
    'Always deny': 'Always deny',
  }),
});

function pickLocalized(value, locale) {
  const field = locale === 'en-US' ? 'en' : 'zh';
  if (value && typeof value === 'object' && typeof value[field] === 'string' && value[field].trim() !== '') {
    return value[field].trim();
  }
  return '';
}

function isCuaFirstUseQuestion(item) {
  return item.id === 'cua-first-use'
    && item.intent === undefined
    && item.question === 'New feature: computer use'
    && Array.isArray(item.options)
    && item.options.length === 1
    && item.options[0]?.label === 'Got it';
}

function localizeQuestion(item, question, locale = currentLocale()) {
  const normalizedLocale = localeFromTag(locale, DEFAULT_LOCALE);
  const isEnglish = normalizedLocale === 'en-US';
  if (isCuaFirstUseQuestion(item)) {
    return {
      ...question,
      kind: 'notice',
      displayQuestion: isEnglish ? question.question : '新功能：自动电脑操作',
      displayDetail: isEnglish && question.detail !== ''
        ? question.detail
        : t('cua.detail', {}, normalizedLocale),
      options: question.options.map((option) => ({
        ...option,
        displayLabel: option.label === 'Got it'
          ? t('cua.gotIt', {}, normalizedLocale)
          : option.label,
      })),
    };
  }
  const intent = item.intent;
  if (!intent || typeof intent !== 'object' || intent.kind !== 'approval') return question;
  const display = intent.display && typeof intent.display === 'object' ? intent.display : {};
  const subject = intent.subject && typeof intent.subject === 'object' ? intent.subject : {};
  const subjectName = typeof subject.name === 'string' ? subject.name.trim() : '';
  const baseQuestion = pickLocalized(display.question, normalizedLocale) || question.question;
  const displayQuestion = subjectName !== '' && !baseQuestion.includes(subjectName)
    ? (isEnglish ? `${baseQuestion} (${subjectName})` : `${baseQuestion}（${subjectName}）`)
    : baseQuestion;
  const displayDetail = pickLocalized(display.detail, normalizedLocale) || question.detail;
  const labelTable = APPROVAL_OPTION_LABELS[normalizedLocale] ?? APPROVAL_OPTION_LABELS[DEFAULT_LOCALE];
  const approveLabel = pickLocalized(display.approve, normalizedLocale) || labelTable[intent.approve] || null;
  const displayLabel = (label) => {
    if (label === intent.approve && approveLabel) return approveLabel;
    return labelTable[label] ?? label;
  };
  return {
    ...question,
    kind: 'approval',
    displayQuestion,
    displayDetail,
    options: question.options.map((option) => ({ ...option, displayLabel: displayLabel(option.label) })),
  };
}

function normalizeQuestions(raw, locale = currentLocale()) {
  if (!Array.isArray(raw)) return [];
  const list = [];
  const seen = new Set();
  for (let index = 0; index < raw.length && list.length < 8; index += 1) {
    const item = raw[index];
    if (!item || typeof item !== 'object') continue;
    const question = typeof item.question === 'string' ? item.question.trim() : '';
    if (question === '') continue;
    let id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : `q${index + 1}`;
    if (seen.has(id)) id = `${id}_${index + 1}`;
    seen.add(id);
    const options = Array.isArray(item.options)
      ? item.options
        .filter((option) => option && typeof option.label === 'string' && option.label.trim() !== '')
        .slice(0, 12)
        .map((option) => ({
          label: option.label.trim(),
          ...(typeof option.description === 'string' && option.description.trim() !== ''
            ? { description: option.description.trim() }
            : {}),
        }))
      : [];
    const base = {
      id,
      question,
      detail: typeof item.detail === 'string' ? item.detail.trim() : '',
      header: typeof item.header === 'string' ? item.header.trim() : '',
      multiSelect: item.multiSelect === true,
      kind: 'question',
      displayQuestion: question,
      displayDetail: typeof item.detail === 'string' ? item.detail.trim() : '',
      options: options.map((option) => ({ ...option, displayLabel: option.label })),
    };
    list.push(localizeQuestion(item, base, locale));
  }
  return list;
}

function formatAuthorizedPeople(people, locale = currentLocale()) {
  const normalizedLocale = localeFromTag(locale, DEFAULT_LOCALE);
  if (normalizedLocale !== 'en-US') return describeAuthorized(people);
  if (!Array.isArray(people) || people.length === 0) return t('role.admin', {}, normalizedLocale);
  const formatted = people.map((person) => {
    const roleKey = person?.role === 'admin'
      ? 'role.admin'
      : (person?.role === 'admin+triggerer' ? 'role.adminTriggerer' : 'role.triggerer');
    const role = t(roleKey, {}, normalizedLocale);
    const name = typeof person?.name === 'string' ? person.name.trim() : '';
    const id = typeof person?.id === 'string' ? person.id.trim() : '';
    return name !== '' && name !== id ? `${name} (${role})` : role;
  });
  return formatted.length > 0 ? formatted.join(', ') : t('role.admin', {}, normalizedLocale);
}

function optionToastLabel(option, locale = currentLocale()) {
  return localeFromTag(locale, DEFAULT_LOCALE) === 'en-US'
    ? (option.displayLabel ?? option.label)
    : option.label;
}

function missingSeparator(locale = currentLocale()) {
  return localeFromTag(locale, DEFAULT_LOCALE) === 'en-US' ? ', ' : '、';
}

function parseTextAnswer(question, text) {
  const value = String(text ?? '').trim();
  const options = Array.isArray(question.options) ? question.options : [];
  if (options.length === 0) return { selected: [], custom: value };
  const matchOption = (token) => {
    const candidate = String(token ?? '').trim();
    if (candidate === '') return null;
    if (/^\d+$/.test(candidate)) {
      const index = Number(candidate) - 1;
      return Number.isInteger(index) && index >= 0 && index < options.length ? options[index].label : null;
    }
    const lower = candidate.toLowerCase();
    return options.find((option) => (
      option.label.toLowerCase() === lower || (option.displayLabel ?? option.label).toLowerCase() === lower
    ))?.label ?? null;
  };
  if (question.multiSelect === true) {
    const tokens = value.split(/[,，、;；]+/).map((item) => item.trim()).filter((item) => item !== '');
    const selected = [];
    const unmatched = [];
    for (const token of tokens) {
      const label = matchOption(token);
      if (label === null) unmatched.push(token);
      else if (!selected.includes(label)) selected.push(label);
    }
    if (selected.length === 0 && unmatched.length === 0) return { selected: [], custom: value };
    const answer = { selected };
    if (unmatched.length > 0) answer.custom = unmatched.join('、');
    return answer;
  }
  const label = matchOption(value);
  return label === null ? { selected: [], custom: value } : { selected: [label] };
}

function parseMultiQuestionAnswers(rest) {
  const parts = [];
  const pattern = /(\d+)\s*[=:：]\s*([\s\S]*?)(?=\s+\d+\s*[=:：]|$)/g;
  for (;;) {
    const match = pattern.exec(rest);
    if (!match) break;
    const text = match[2].trim();
    if (text !== '') parts.push({ index: Number(match[1]) - 1, text });
  }
  return parts;
}

export class QuestionBroker {
  #pending = new Map();
  #byCode = new Map();
  #disposed = false;

  constructor({
    gateway,
    logger = console,
    now = Date.now,
    storeFor = null,
  } = {}) {
    if (!gateway || typeof gateway.replyCard !== 'function' || typeof gateway.updateCard !== 'function') {
      throw new TypeError('QuestionBroker 需要支持卡片的 gateway');
    }
    this.gateway = gateway;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : Date.now;
    this.storeFor = typeof storeFor === 'function' ? storeFor : null;
  }

  #newCode() {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const code = randomBytes(3).toString('hex').toUpperCase();
      if (!this.#byCode.has(code)) return code;
    }
    return randomBytes(4).toString('hex').toUpperCase();
  }

  #remove(entry, { keepPersisted = false } = {}) {
    this.#pending.delete(entry.id);
    if (this.#byCode.get(entry.code) === entry) this.#byCode.delete(entry.code);
    if (keepPersisted) {
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort);
        entry.onAbort = null;
      }
      return;
    }
    this.#deletePersisted(entry);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = null;
    }
  }

  #deletePersisted(entry) {
    try {
      this.storeFor?.(entry.colleagueId)?.deletePendingQuestion?.(entry.id);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 清理持久化提问记录失败：${entry.colleagueId} / ${entry.id} / ${safeMessage(error)}`);
    }
  }

  #persist(entry) {
    if (!entry.messageId) return;
    try {
      this.storeFor?.(entry.colleagueId)?.savePendingQuestion?.({
        ...entry,
        answers: [...entry.answers.entries()].map(([id, value]) => [id, { selected: [...value.selected], custom: value.custom ?? '' }]),
        authorizedIds: [...entry.authorizedIds],
      });
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 保存待回答提问失败：${entry.colleagueId} / ${entry.id} / ${safeMessage(error)}`);
    }
  }

  #answersPayload(entry) {
    return entry.questions.map((question) => {
      const answer = entry.answers.get(question.id) ?? { selected: [], custom: '' };
      const item = { id: question.id, selected: [...answer.selected] };
      const custom = typeof answer.custom === 'string' ? answer.custom.trim() : '';
      if (custom !== '') item.custom = custom;
      return item;
    });
  }

  #allAnswered(entry) {
    return entry.questions.every((question) => {
      const answer = entry.answers.get(question.id);
      if (!answer) return false;
      return answer.selected.length > 0 || (typeof answer.custom === 'string' && answer.custom.trim() !== '');
    });
  }

  #missingQuestions(entry) {
    const missing = [];
    entry.questions.forEach((question, index) => {
      const answer = entry.answers.get(question.id);
      const answered = Boolean(answer) && (answer.selected.length > 0 || (typeof answer.custom === 'string' && answer.custom.trim() !== ''));
      if (!answered) missing.push(index + 1);
    });
    return missing;
  }

  #buildCard(entry, status, decidedBy) {
    return withLocale(entry.locale ?? DEFAULT_LOCALE, () => buildQuestionCard({
      label: entry.colleagueLabel,
      requester: entry.requesterName,
      requesterId: entry.requesterId,
      code: entry.code,
      questions: entry.questions,
      answers: this.#answersPayload(entry),
      authorizedPeople: entry.authorizedPeople,
      status,
      answeredBy: decidedBy,
      questionId: entry.id,
    }));
  }

  #responseCard(entry, status, decidedBy) {
    return { type: 'raw', data: this.#buildCard(entry, status, decidedBy) };
  }

  async #updateCard(entry, status, decidedBy) {
    if (!entry.messageId) return true;
    try {
      await withLocale(entry.locale ?? DEFAULT_LOCALE, () => this.gateway.updateCard(
        entry.colleagueId,
        entry.messageId,
        this.#buildCard(entry, status, decidedBy),
      ));
      return true;
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 更新提问卡片失败：${entry.colleagueId} / ${entry.messageId} / ${safeMessage(error)}`);
      return false;
    }
  }

  async #settle(entry, status, { operator = null, answer = null, error = null, skipCardUpdate = false } = {}) {
    if (!entry || entry.settled) return false;
    entry.settled = true;
    entry.status = status;
    entry.decidedBy = operator;
    this.#remove(entry, { keepPersisted: true });
    if (entry.messageId) {
      this.#persist(entry);
      const updated = skipCardUpdate ? true : await this.#updateCard(entry, status, operator);
      if (updated) this.#deletePersisted(entry);
    }
    try {
      if (status === 'answered') entry.resolve(answer);
      else {
        const message = t(status === 'expired' ? 'error.timedOut' : 'error.cancelled', {}, entry.locale ?? DEFAULT_LOCALE);
        entry.reject(error ?? new Error(message));
      }
    } catch {
      // resolve/reject 不应失败。
    }
    return true;
  }

  async #abortEntry(entry) {
    if (entry.settled) return;
    const reason = entry.signal?.reason;
    const timedOut = Boolean(reason && typeof reason === 'object' && reason.code === 'ASK_TIMED_OUT');
    const message = t('error.cancelled', {}, entry.locale ?? DEFAULT_LOCALE);
    const error = reason instanceof Error ? reason : new Error(message);
    await this.#settle(entry, timedOut ? 'expired' : 'cancelled', { error });
  }

  async #replyNotice(entry, message, text) {
    try {
      await withLocale(entry.locale ?? DEFAULT_LOCALE, () => this.gateway.replyText?.(
        entry.colleagueId,
        message.messageId,
        text,
        {
          replyInThread: messageThreadKey(message) !== '',
        },
      ));
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 发送提问提示失败：${entry.colleagueId} / ${message.messageId} / ${safeMessage(error)}`);
    }
  }

  async request({
    colleague,
    chatId,
    replyToMessageId,
    replyInThread = false,
    requesterName = '',
    requesterId = '',
    triggerers = [],
    questions = [],
    signal = null,
  }) {
    const locale = currentLocale();
    if (this.#disposed) throw new Error(t('error.stopped', {}, locale));
    const normalized = normalizeQuestions(questions, locale);
    if (normalized.length === 0) throw new Error(t('error.empty', {}, locale));
    if (signal?.aborted) throw new Error(t('error.cancelled', {}, locale));
    if (typeof replyToMessageId !== 'string' || replyToMessageId === '') {
      throw new Error(t('error.missingReplyTarget', {}, locale));
    }
    const authorization = buildAuthorization(colleague, triggerers);
    if (authorization.ids.size === 0) throw new Error(t('error.noAuthorized', {}, locale));
    const id = randomUUID();
    const code = this.#newCode();
    const entry = {
      id,
      code,
      colleagueId: colleague.id,
      colleagueLabel: colleague.label,
      chatId,
      replyToMessageId,
      replyInThread: Boolean(replyInThread),
      requesterName,
      requesterId,
      locale,
      questions: normalized,
      answers: new Map(),
      authorizedIds: authorization.ids,
      authorizedPeople: authorization.list,
      status: 'pending',
      createdAt: this.now(),
      messageId: null,
      settled: false,
      signal,
      onAbort: null,
      resolve: null,
      reject: null,
    };
    const decision = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    // Avoid an unhandled rejection if the caller is aborted before it awaits the promise.
    decision.catch(() => {});
    this.#pending.set(id, entry);
    this.#byCode.set(code, entry);
    if (signal) {
      entry.onAbort = () => {
        void this.#abortEntry(entry);
      };
      signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    let sent;
    try {
      const card = this.#buildCard(entry, 'pending', null);
      sent = await this.gateway.replyCard(colleague.id, replyToMessageId, card, {
        replyInThread: entry.replyInThread,
      });
    } catch (error) {
      this.#remove(entry);
      this.logger.warn?.(`[colleague-agent] 发送提问卡片失败：${colleague.id} / ${safeMessage(error)}`);
      throw new Error(t('error.sendFailed', { detail: safeMessage(error, locale) }, locale));
    }
    entry.messageId = sent?.providerMessageId ?? null;
    if (entry.settled) {
      this.#persist(entry);
      const updated = await this.#updateCard(entry, entry.status, entry.decidedBy);
      if (updated) this.#deletePersisted(entry);
    } else {
      this.#persist(entry);
    }
    return decision;
  }

  #applyFormValues(entry, formValue) {
    const values = formValue !== null && typeof formValue === 'object' && !Array.isArray(formValue) ? formValue : {};
    entry.questions.forEach((question, questionIndex) => {
      const raw = values[questionFormFieldName(questionIndex)];
      const picked = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
      const selected = [];
      for (const item of picked) {
        const optionIndex = Number(item);
        const option = Number.isInteger(optionIndex) ? question.options?.[optionIndex] : null;
        if (option && !selected.includes(option.label)) selected.push(option.label);
      }
      if (selected.length > 0) entry.answers.set(question.id, { selected, custom: '' });
    });
  }

  async #submitForm(entry, operator, formValue) {
    this.#applyFormValues(entry, formValue);
    if (!this.#allAnswered(entry)) {
      this.#persist(entry);
      const missing = this.#missingQuestions(entry).join(missingSeparator(currentLocale()));
      return { toast: { type: 'warning', content: t('toast.missing', { missing }, currentLocale()) } };
    }
    await this.#settle(entry, 'answered', {
      operator,
      answer: { answers: this.#answersPayload(entry) },
      skipCardUpdate: true,
    });
    return {
      toast: { type: 'success', content: t('toast.submitted', {}, currentLocale()) },
      card: this.#responseCard(entry, 'answered', operator),
    };
  }

  async decideFromCard(colleagueId, payload) {
    const locale = currentLocale();
    if (this.#disposed) return { toast: { type: 'info', content: t('toast.stopped', {}, locale) } };
    const event = cardEvent(payload);
    const operator = typeof event?.operator?.open_id === 'string' ? event.operator.open_id : null;
    const value = event?.action?.value;
    const action = value !== null && typeof value === 'object' ? value : null;
    const actionName = typeof action?.action === 'string' ? action.action : '';
    if (!operator || !action || (actionName !== 'answer_question' && actionName !== 'submit_question' && actionName !== 'submit_question_form')) {
      return null;
    }
    const chatId = event?.context?.open_chat_id ?? event?.open_chat_id ?? null;
    const entry = this.#pending.get(action.questionId);
    if (!entry || entry.colleagueId !== colleagueId || (chatId && entry.chatId !== chatId)) {
      return { toast: { type: 'info', content: t('toast.stale', {}, locale) } };
    }
    return await withLocale(entry.locale ?? DEFAULT_LOCALE, async () => {
      const entryLocale = currentLocale();
      const unauthorized = () => t('toast.unauthorized', {
        people: formatAuthorizedPeople(entry.authorizedPeople, entryLocale),
      }, entryLocale);
      if (!entry.authorizedIds.has(operator)) {
        this.logger.info?.(`[colleague-agent] 无权限成员尝试回答提问，已忽略：${colleagueId} / ${operator}`);
        return { toast: { type: 'error', content: unauthorized() } };
      }
      if (actionName === 'submit_question_form') {
        return await this.#submitForm(entry, operator, event?.action?.form_value);
      }
      if (actionName === 'submit_question') {
        if (!this.#allAnswered(entry)) {
          const missing = this.#missingQuestions(entry).join(missingSeparator(entryLocale));
          return { toast: { type: 'warning', content: t('toast.missing', { missing }, entryLocale) } };
        }
        await this.#settle(entry, 'answered', {
          operator,
          answer: { answers: this.#answersPayload(entry) },
          skipCardUpdate: true,
        });
        return {
          toast: { type: 'success', content: t('toast.submitted', {}, entryLocale) },
          card: this.#responseCard(entry, 'answered', operator),
        };
      }
      const questionIndex = Number(action.questionIndex);
      const optionIndex = Number(action.optionIndex);
      const question = Number.isInteger(questionIndex) ? entry.questions[questionIndex] : null;
      const option = question && Number.isInteger(optionIndex) ? question.options[optionIndex] : null;
      if (!question || !option) {
        return { toast: { type: 'warning', content: t('toast.unrecognized', {}, entryLocale) } };
      }
      const current = entry.answers.get(question.id) ?? { selected: [], custom: '' };
      if (question.multiSelect === true) {
        const selected = new Set(current.selected);
        if (selected.has(option.label)) selected.delete(option.label);
        else selected.add(option.label);
        entry.answers.set(question.id, { ...current, selected: [...selected] });
        this.#persist(entry);
        return {
          toast: {
            type: 'success',
            content: t('toast.selectionUpdated', {
              label: optionToastLabel(option, entryLocale),
            }, entryLocale),
          },
          card: this.#responseCard(entry, 'pending', null),
        };
      }
      entry.answers.set(question.id, { selected: [option.label], custom: '' });
      if (this.#allAnswered(entry)) {
        await this.#settle(entry, 'answered', {
          operator,
          answer: { answers: this.#answersPayload(entry) },
          skipCardUpdate: true,
        });
        return {
          toast: { type: 'success', content: t('toast.submitted', {}, entryLocale) },
          card: this.#responseCard(entry, 'answered', operator),
        };
      }
      this.#persist(entry);
      return {
        toast: {
          type: 'success',
          content: t('toast.recorded', { number: questionIndex + 1 }, entryLocale),
        },
        card: this.#responseCard(entry, 'pending', null),
      };
    });
  }

  async handleTextCommand(colleague, message) {
    if (this.#disposed) return false;
    const raw = typeof message?.contentText === 'string'
      ? message.contentText.replace(/@_user_\d+/g, ' ').trim()
      : '';
    const match = /^(?:(?:回答|答)\s*|answer\s+)([0-9A-Fa-f]{4,10})(?:\s+([\s\S]*))?$/i.exec(raw);
    if (!match) return false;
    const entry = this.#byCode.get(match[1].toUpperCase());
    if (!entry || entry.colleagueId !== colleague.id || entry.chatId !== message.chatId) return false;
    return await withLocale(entry.locale ?? DEFAULT_LOCALE, async () => {
      const locale = currentLocale();
      if (!entry.authorizedIds.has(message.senderId)) {
        this.logger.info?.(`[colleague-agent] 无权限成员尝试回答提问，已回复提示：${colleague.id} / ${message.senderId}`);
        const people = formatAuthorizedPeople(entry.authorizedPeople, locale);
        await this.#replyNotice(entry, message, t('text.unauthorized', { people }, locale));
        return true;
      }
      const rest = (match[2] ?? '').trim();
      const usage = t(entry.questions.length > 1 ? 'usage.multiple' : 'usage.single', { code: entry.code }, locale);
      if (rest === '') {
        await this.#replyNotice(entry, message, t('text.usage', { usage }, locale));
        return true;
      }
      if (entry.questions.length === 1) {
        const question = entry.questions[0];
        entry.answers.set(question.id, parseTextAnswer(question, rest));
      } else {
        const parts = parseMultiQuestionAnswers(rest);
        if (parts.length === 0) {
          await this.#replyNotice(entry, message, t('text.usage', { usage }, locale));
          return true;
        }
        for (const part of parts) {
          if (!Number.isInteger(part.index) || part.index < 0 || part.index >= entry.questions.length) {
            await this.#replyNotice(entry, message, t('text.outOfRange', {
              number: part.index + 1,
              usage,
            }, locale));
            return true;
          }
        }
        for (const part of parts) {
          const question = entry.questions[part.index];
          entry.answers.set(question.id, parseTextAnswer(question, part.text));
        }
      }
      this.#persist(entry);
      if (this.#allAnswered(entry)) {
        await this.#settle(entry, 'answered', {
          operator: message.senderId,
          answer: { answers: this.#answersPayload(entry) },
        });
        return true;
      }
      await this.#updateCard(entry, 'pending', null);
      const missing = this.#missingQuestions(entry).join(missingSeparator(locale));
      await this.#replyNotice(entry, message, t('text.recorded', { missing }, locale));
      return true;
    });
  }

  pendingCount(colleagueId = null) {
    if (colleagueId === null) return this.#pending.size;
    return [...this.#pending.values()].filter((entry) => entry.colleagueId === colleagueId).length;
  }

  async recoverStale(colleagueId) {
    if (this.#disposed) return 0;
    const store = this.storeFor?.(colleagueId);
    if (!store || typeof store.listPendingQuestions !== 'function') return 0;
    let rows = [];
    try {
      rows = store.listPendingQuestions(colleagueId);
    } catch (error) {
      this.logger.warn?.(`[colleague-agent] 读取遗留提问记录失败：${colleagueId} / ${safeMessage(error)}`);
      return 0;
    }
    let recovered = 0;
    for (const payload of Array.isArray(rows) ? rows : []) {
      if (!payload || typeof payload.id !== 'string' || this.#pending.has(payload.id)) continue;
      const entry = {
        ...payload,
        locale: localeFromTag(payload.locale, DEFAULT_LOCALE),
        questions: Array.isArray(payload.questions) ? payload.questions : [],
        answers: new Map(Array.isArray(payload.answers) ? payload.answers : []),
        authorizedIds: new Set(Array.isArray(payload.authorizedIds) ? payload.authorizedIds : []),
        authorizedPeople: Array.isArray(payload.authorizedPeople) ? payload.authorizedPeople : [],
      };
      const status = payload.settled === true && typeof payload.status === 'string' ? payload.status : 'cancelled';
      const decidedBy = typeof payload.decidedBy === 'string' && payload.decidedBy !== '' ? payload.decidedBy : null;
      const updated = await this.#updateCard(entry, status, decidedBy);
      if (!updated) continue;
      try {
        store.deletePendingQuestion?.(payload.id);
      } catch (error) {
        this.logger.warn?.(`[colleague-agent] 清理遗留提问记录失败：${colleagueId} / ${payload.id} / ${safeMessage(error)}`);
        continue;
      }
      recovered += 1;
    }
    return recovered;
  }

  async cancelColleague(colleagueId) {
    const entries = [...this.#pending.values()].filter((entry) => entry.colleagueId === colleagueId);
    await Promise.allSettled(entries.map((entry) => this.#settle(entry, 'cancelled')));
  }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    const entries = [...this.#pending.values()];
    await Promise.allSettled(entries.map((entry) => this.#settle(entry, 'cancelled')));
  }
}
