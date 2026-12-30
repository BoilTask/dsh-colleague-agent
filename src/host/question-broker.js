import { randomBytes, randomUUID } from 'node:crypto';
import { buildQuestionCard, questionFormFieldName } from './cards.js';
import { buildAuthorization, describeAuthorized } from './interaction-auth.js';
import { messageThreadKey } from './topic.js';

function safeMessage(error) {
  let message = error instanceof Error ? error.message : String(error ?? '未知错误');
  message = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [已隐藏]');
  message = message.replace(/\b[tTuU]-[A-Za-z0-9._-]{12,}\b/g, '[已隐藏]');
  message = message.replace(/\s+/g, ' ').trim();
  return message.length > 250 ? `${message.slice(0, 250)}…` : (message || '未知错误');
}

function cardEvent(payload) {
  if (payload && typeof payload === 'object' && payload.event && typeof payload.event === 'object') {
    return payload.event;
  }
  return payload;
}

const CUA_FIRST_USE_DETAIL = 'DeepSeek Harness 现在可以协助你操作桌面应用。智能体访问任何应用前，都会先征得你的同意。操作会尽量在后台完成，除非你允许，否则不会接管你的鼠标和键盘。在对话中点击停止即可终止所有操作。在「插件 → 自动电脑操作」中，你可以随时开启或关闭此功能，并配置应用权限和偏好设置。';
const APPROVAL_OPTION_LABELS = Object.freeze({
  'Allow for this session': '本会话允许',
  Deny: '拒绝',
  'Always allow': '始终允许',
  'Always deny': '始终拒绝',
});

function pickZh(value) {
  if (value && typeof value === 'object' && typeof value.zh === 'string' && value.zh.trim() !== '') {
    return value.zh.trim();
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

function localizeQuestion(item, question) {
  if (isCuaFirstUseQuestion(item)) {
    return {
      ...question,
      kind: 'notice',
      displayQuestion: '新功能：自动电脑操作',
      displayDetail: CUA_FIRST_USE_DETAIL,
      options: question.options.map((option) => ({
        ...option,
        displayLabel: option.label === 'Got it' ? '知道了' : option.label,
      })),
    };
  }
  const intent = item.intent;
  if (!intent || typeof intent !== 'object' || intent.kind !== 'approval') return question;
  const display = intent.display && typeof intent.display === 'object' ? intent.display : {};
  const subject = intent.subject && typeof intent.subject === 'object' ? intent.subject : {};
  const subjectName = typeof subject.name === 'string' ? subject.name.trim() : '';
  const baseQuestion = pickZh(display.question) || question.question;
  const displayQuestion = subjectName !== '' && !baseQuestion.includes(subjectName)
    ? `${baseQuestion}（${subjectName}）`
    : baseQuestion;
  const displayDetail = pickZh(display.detail) || question.detail;
  const approveLabel = pickZh(display.approve) || APPROVAL_OPTION_LABELS[intent.approve] || null;
  const displayLabel = (label) => {
    if (label === intent.approve && approveLabel) return approveLabel;
    return APPROVAL_OPTION_LABELS[label] ?? label;
  };
  return {
    ...question,
    kind: 'approval',
    displayQuestion,
    displayDetail,
    options: question.options.map((option) => ({ ...option, displayLabel: displayLabel(option.label) })),
  };
}

function normalizeQuestions(raw) {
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
    list.push(localizeQuestion(item, base));
  }
  return list;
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
    return buildQuestionCard({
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
    });
  }

  #responseCard(entry, status, decidedBy) {
    return { type: 'raw', data: this.#buildCard(entry, status, decidedBy) };
  }

  async #updateCard(entry, status, decidedBy) {
    if (!entry.messageId) return true;
    try {
      await this.gateway.updateCard(entry.colleagueId, entry.messageId, this.#buildCard(entry, status, decidedBy));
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
      else entry.reject(error ?? new Error(status === 'expired' ? '问题已超时' : '问题已取消'));
    } catch {
      // resolve/reject 不应失败。
    }
    return true;
  }

  async #abortEntry(entry) {
    if (entry.settled) return;
    const reason = entry.signal?.reason;
    const timedOut = Boolean(reason && typeof reason === 'object' && reason.code === 'ASK_TIMED_OUT');
    const error = reason instanceof Error ? reason : new Error('问题已取消');
    await this.#settle(entry, timedOut ? 'expired' : 'cancelled', { error });
  }

  async #replyNotice(entry, message, text) {
    try {
      await this.gateway.replyText?.(entry.colleagueId, message.messageId, text, {
        replyInThread: messageThreadKey(message) !== '',
      });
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
    if (this.#disposed) throw new Error('问答功能已停止');
    const normalized = normalizeQuestions(questions);
    if (normalized.length === 0) throw new Error('没有问题需要回答');
    if (signal?.aborted) throw new Error('问题已取消');
    if (typeof replyToMessageId !== 'string' || replyToMessageId === '') throw new Error('缺少触发消息，无法发送提问');
    const authorization = buildAuthorization(colleague, triggerers);
    if (authorization.ids.size === 0) throw new Error('没有可回答的人');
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
      sent = await this.gateway.replyCard(colleague.id, replyToMessageId, buildQuestionCard({
        label: colleague.label,
        requester: requesterName,
        requesterId,
        code,
        questions: normalized,
        answers: [],
        authorizedPeople: entry.authorizedPeople,
        status: 'pending',
        questionId: id,
      }), { replyInThread: entry.replyInThread });
    } catch (error) {
      this.#remove(entry);
      this.logger.warn?.(`[colleague-agent] 发送提问卡片失败：${colleague.id} / ${safeMessage(error)}`);
      throw new Error(`发送提问卡片失败：${safeMessage(error)}`);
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
      const missing = this.#missingQuestions(entry).join('、');
      return { toast: { type: 'warning', content: `还有问题未回答：第 ${missing} 题` } };
    }
    await this.#settle(entry, 'answered', {
      operator,
      answer: { answers: this.#answersPayload(entry) },
      skipCardUpdate: true,
    });
    return { toast: { type: 'success', content: '已提交回答' }, card: this.#responseCard(entry, 'answered', operator) };
  }

  async decideFromCard(colleagueId, payload) {
    if (this.#disposed) return { toast: { type: 'info', content: '问答功能已停止' } };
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
      return { toast: { type: 'info', content: '这条提问已失效或已回答' } };
    }
    if (!entry.authorizedIds.has(operator)) {
      this.logger.info?.(`[colleague-agent] 无权限成员尝试回答提问，已忽略：${colleagueId} / ${operator}`);
      return { toast: { type: 'error', content: `无权限：本次仅 ${describeAuthorized(entry.authorizedPeople)} 可操作` } };
    }
    if (actionName === 'submit_question_form') {
      return await this.#submitForm(entry, operator, event?.action?.form_value);
    }
    if (actionName === 'submit_question') {
      if (!this.#allAnswered(entry)) {
        const missing = this.#missingQuestions(entry).join('、');
        return { toast: { type: 'warning', content: `还有问题未回答：第 ${missing} 题` } };
      }
      await this.#settle(entry, 'answered', {
        operator,
        answer: { answers: this.#answersPayload(entry) },
        skipCardUpdate: true,
      });
      return { toast: { type: 'success', content: '已提交回答' }, card: this.#responseCard(entry, 'answered', operator) };
    }
    const questionIndex = Number(action.questionIndex);
    const optionIndex = Number(action.optionIndex);
    const question = Number.isInteger(questionIndex) ? entry.questions[questionIndex] : null;
    const option = question && Number.isInteger(optionIndex) ? question.options[optionIndex] : null;
    if (!question || !option) return { toast: { type: 'warning', content: '无法识别的回答操作' } };
    const current = entry.answers.get(question.id) ?? { selected: [], custom: '' };
    if (question.multiSelect === true) {
      const selected = new Set(current.selected);
      if (selected.has(option.label)) selected.delete(option.label);
      else selected.add(option.label);
      entry.answers.set(question.id, { ...current, selected: [...selected] });
      this.#persist(entry);
      return { toast: { type: 'success', content: `已更新选择：${option.label}` }, card: this.#responseCard(entry, 'pending', null) };
    }
    entry.answers.set(question.id, { selected: [option.label], custom: '' });
    if (this.#allAnswered(entry)) {
      await this.#settle(entry, 'answered', {
        operator,
        answer: { answers: this.#answersPayload(entry) },
        skipCardUpdate: true,
      });
      return { toast: { type: 'success', content: '已提交回答' }, card: this.#responseCard(entry, 'answered', operator) };
    }
    this.#persist(entry);
    return { toast: { type: 'success', content: `已记录第 ${questionIndex + 1} 题` }, card: this.#responseCard(entry, 'pending', null) };
  }

  async handleTextCommand(colleague, message) {
    if (this.#disposed) return false;
    const raw = typeof message?.contentText === 'string'
      ? message.contentText.replace(/@_user_\d+/g, ' ').trim()
      : '';
    const match = /^(?:回答|答)\s*([0-9A-Fa-f]{4,10})(?:\s+([\s\S]*))?$/.exec(raw);
    if (!match) return false;
    const entry = this.#byCode.get(match[1].toUpperCase());
    if (!entry || entry.colleagueId !== colleague.id || entry.chatId !== message.chatId) return false;
    if (!entry.authorizedIds.has(message.senderId)) {
      this.logger.info?.(`[colleague-agent] 无权限成员尝试回答提问，已回复提示：${colleague.id} / ${message.senderId}`);
      await this.#replyNotice(entry, message, `无权限：本次仅 ${describeAuthorized(entry.authorizedPeople)} 可操作。`);
      return true;
    }
    const rest = (match[2] ?? '').trim();
    const usage = entry.questions.length > 1
      ? `回答 ${entry.code} 1=答案 2=答案`
      : `回答 ${entry.code} <答案>`;
    if (rest === '') {
      await this.#replyNotice(entry, message, `用法：${usage}`);
      return true;
    }
    if (entry.questions.length === 1) {
      const question = entry.questions[0];
      entry.answers.set(question.id, parseTextAnswer(question, rest));
    } else {
      const parts = parseMultiQuestionAnswers(rest);
      if (parts.length === 0) {
        await this.#replyNotice(entry, message, `用法：${usage}`);
        return true;
      }
      for (const part of parts) {
        if (!Number.isInteger(part.index) || part.index < 0 || part.index >= entry.questions.length) {
          await this.#replyNotice(entry, message, `题号超出范围：${part.index + 1}。用法：${usage}`);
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
    const missing = this.#missingQuestions(entry).join('、');
    await this.#replyNotice(entry, message, `已记录，还需回答第 ${missing} 题。`);
    return true;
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
