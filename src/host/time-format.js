const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const formatterCache = new Map();

function normalizeMs(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  if (typeof input === 'string' && input.trim() !== '') {
    const value = Number(input);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

function resolveTimeZone(timeZone) {
  if (typeof timeZone === 'string' && timeZone.trim() !== '') return timeZone.trim();
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof zone === 'string' && zone !== '') return zone;
  } catch {
    // Intl 不可用时退回 UTC，保证时间文本仍可生成。
  }
  return 'UTC';
}

function formatterFor(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 模型可见时间统一为本机本地时间，并带上 UTC 偏移与时区名。 */
export function formatModelTime(input, { timeZone = null } = {}) {
  const ms = normalizeMs(input);
  if (ms === null) return '未知时间';
  let zone;
  let parts;
  try {
    zone = resolveTimeZone(timeZone);
    parts = {};
    for (const part of formatterFor(zone).formatToParts(new Date(ms))) {
      if (part.type !== 'literal') parts[part.type] = part.value;
    }
  } catch {
    return '未知时间';
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetMinutes = Math.round((wallAsUtc - Math.trunc(ms / 1000) * 1000) / 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${year}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}:${pad2(second)} ${weekday}（UTC${offset}，${zone}）`;
}

/** 「当前时间」在本地时间之外附带 Unix 毫秒，供模型直接传给历史查询的时间范围。 */
export function formatCurrentTimeForModel(input, options = {}) {
  const ms = normalizeMs(input);
  if (ms === null) return '未知时间';
  return `${formatModelTime(ms, options)}；Unix 毫秒时间戳：${Math.trunc(ms)}`;
}

/**
 * 解析历史查询的 before/after：支持毫秒时间戳（整数或数字字符串）以及 ISO 8601 时间字符串。
 * 不带时区的日期按本机本地时间理解；带偏移或 Z 的字符串按绝对时刻换算。
 */
export function parseTimeBoundaryMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('时间参数无效：需要有限的毫秒时间戳或 ISO 8601 时间字符串');
    return Math.trunc(value);
  }
  if (typeof value !== 'string') {
    throw new Error('时间参数无效：需要毫秒时间戳或 ISO 8601 时间字符串');
  }
  const text = value.trim();
  if (text === '') return null;
  if (/^-?\d+$/.test(text)) return Math.trunc(Number(text));
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const ms = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])).getTime();
    if (!Number.isFinite(ms)) throw new Error(`时间参数无效：${text}`);
    return ms;
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) {
    throw new Error(`时间参数无效：${text}（请传 Unix 毫秒时间戳，或 ISO 8601 时间字符串，如 2027-01-01T00:30:00+08:00）`);
  }
  return Math.trunc(ms);
}
