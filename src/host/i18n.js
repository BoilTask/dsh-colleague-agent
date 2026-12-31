import { AsyncLocalStorage } from 'node:async_hooks';
import { localeFromTag, resolveLanguage } from '../shared/language.js';

const storage = new AsyncLocalStorage();
const dictionaries = new Map();
export const DEFAULT_LOCALE = 'zh-CN';

/**
 * Register one independently maintained message namespace.
 * entries: { key: { zh: '…', en: '…' } }
 */
export function registerTranslations(namespace, entries) {
  if (typeof namespace !== 'string' || namespace === '') throw new TypeError('i18n namespace 不能为空');
  if (!entries || typeof entries !== 'object') throw new TypeError('i18n entries 应为对象');
  let table = dictionaries.get(namespace);
  if (!table) {
    table = { 'zh-CN': new Map(), 'en-US': new Map() };
    dictionaries.set(namespace, table);
  }
  for (const [key, value] of Object.entries(entries)) {
    if (!value || typeof value.zh !== 'string' || typeof value.en !== 'string') {
      throw new TypeError(`i18n ${namespace}.${key} 必须同时提供 zh 和 en`);
    }
    table['zh-CN'].set(key, value.zh);
    table['en-US'].set(key, value.en);
  }
}

export function translationKeys(namespace) {
  return [...(dictionaries.get(namespace)?.['zh-CN'].keys() ?? [])].sort();
}

export function missingTranslations(namespace) {
  const table = dictionaries.get(namespace);
  if (!table) return [];
  return [...table['zh-CN'].keys()]
    .filter((key) => typeof table['en-US'].get(key) !== 'string' || table['en-US'].get(key) === '');
}

export function formatMessage(template, params = {}) {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) => (
    Object.hasOwn(params, key) ? String(params[key]) : match
  ));
}

export function translate(namespace, key, params = {}, locale = currentLocale()) {
  const normalized = localeFromTag(locale, DEFAULT_LOCALE);
  const table = dictionaries.get(namespace);
  const template = table?.[normalized]?.get(key)
    ?? table?.[DEFAULT_LOCALE]?.get(key)
    ?? key;
  return formatMessage(template, params);
}

export function createTranslator(namespace) {
  return (key, params, locale) => translate(namespace, key, params, locale);
}

export function currentLocale() {
  return storage.getStore()?.locale ?? DEFAULT_LOCALE;
}

/** Keep one chat's language across awaits, timers and broker callbacks. */
export function withLocale(locale, callback) {
  const normalized = localeFromTag(locale, DEFAULT_LOCALE);
  return storage.run({ locale: normalized }, callback);
}

export function readDshLocalePreference(ctx) {
  try {
    const settings = ctx?.get?.('settings') ?? ctx?.settings;
    const entry = settings?.describe?.({ redactSecrets: true })?.find?.((item) => item.ns === 'locale');
    const preference = entry?.value?.preference;
    return typeof preference === 'string' ? preference : '';
  } catch {
    return '';
  }
}

export function resolveColleagueLocale(colleague, input = {}, { hostPreference = '', hostLocale = DEFAULT_LOCALE } = {}) {
  return resolveLanguage({
    mode: colleague?.language ?? 'auto',
    ...input,
    hostPreference: hostPreference || hostLocale,
    fallback: hostLocale || DEFAULT_LOCALE,
  });
}
