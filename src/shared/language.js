export const LANGUAGE_MODES = Object.freeze(['auto', 'zh-CN', 'en-US']);
export const SUPPORTED_LOCALES = Object.freeze(['zh-CN', 'en-US']);

export function normalizeLanguageMode(raw) {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  if (raw === 'zh' || raw === 'zh-CN') return 'zh-CN';
  if (raw === 'en' || raw === 'en-US') return 'en-US';
  if (raw === 'auto') return 'auto';
  throw new Error('language 只能是 auto、zh-CN 或 en-US');
}

export function localeFromTag(tag, fallback = 'zh-CN') {
  const value = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
  if (value.startsWith('zh')) return 'zh-CN';
  if (value.startsWith('en')) return 'en-US';
  return fallback;
}

export function detectTextLocale(text) {
  const value = String(text ?? '');
  const han = (value.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latinWords = (value.match(/[A-Za-z][A-Za-z'-]*/g) ?? []).length;
  if (han === 0 && latinWords === 0) return null;
  if (han > 0 && latinWords === 0) return 'zh-CN';
  if (latinWords > 0 && han === 0) return 'en-US';
  // 中文句子常带工具名、ID 和英文术语；按实际文字数量判断，而不是见到英文就切换。
  return han >= latinWords ? 'zh-CN' : 'en-US';
}

export function detectMessagesLocale(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  let han = 0;
  let latinWords = 0;
  for (const message of list) {
    const text = typeof message === 'string'
      ? message
      : (message?.contentText ?? message?.text ?? '');
    const value = String(text ?? '');
    han += (value.match(/[\u3400-\u9fff]/g) ?? []).length;
    latinWords += (value.match(/[A-Za-z][A-Za-z'-]*/g) ?? []).length;
  }
  if (han === 0 && latinWords === 0) return null;
  return han >= latinWords ? 'zh-CN' : 'en-US';
}

export function resolveLanguage({ mode = 'auto', text = '', messages = null, hostPreference = '', fallback = 'zh-CN' } = {}) {
  const normalized = mode ?? 'auto';
  if (normalized === 'zh-CN') return 'zh-CN';
  if (normalized === 'en-US') return 'en-US';
  const detected = messages ? detectMessagesLocale(messages) : detectTextLocale(text);
  if (detected) return detected;
  return localeFromTag(hostPreference, localeFromTag(fallback, 'zh-CN'));
}
