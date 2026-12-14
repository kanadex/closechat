/*
 * Time and identity formatting for list rows and chat bubbles. Calendar-relative labels
 * are delegated to @closechat/shared/time-format so the DIVIDER, the bubble stamp and the
 * conversation list cannot drift apart. Every function takes the reference time so the
 * output is stable in tests and never depends on render order.
 */
import {
  formatCompactTime as compactInZone, formatDayLabel as dayLabelInZone, formatRelativeTime as relativeInZone,
} from '@closechat/shared/time-format';

const pad = (value: number): string => String(value).padStart(2, '0');

export function startOfDay(value: number): number {
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function browserTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/** 明确按 IANA 时区格式化，测试与跨时区显示共用同一条规则。 */
export function formatClockInZone(value: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
    }).formatToParts(new Date(value));
    const hour = parts.find(part => part.type === 'hour')?.value ?? '00';
    const minute = parts.find(part => part.type === 'minute')?.value ?? '00';
    return hour + ':' + minute;
  } catch {
    const date = new Date(value);
    return pad(date.getHours()) + ':' + pad(date.getMinutes());
  }
}

export function formatClock(value: number): string {
  return formatClockInZone(value, browserTimeZone());
}

export function previousStartOfDay(value: number): number {
  const date = new Date(value);
  date.setDate(date.getDate() - 1);
  return startOfDay(date.getTime());
}

/** Day divider label: 今天 / 昨天 / 星期三 / 12-09 / 2024-12-09. */
export function formatDayDivider(value: number, now = Date.now(), timeZone = browserTimeZone()): string {
  return dayLabelInZone(value, { now, timeZone });
}

/** Conversation row label: the clock today, the date afterwards. */
export function formatListTime(value: number, now = Date.now(), timeZone = browserTimeZone()): string {
  if (!value) return '';
  return compactInZone(value, { now, timeZone });
}

/** Bubble stamp: 今天 keeps the clock alone, older rows carry their date. */
export function formatMessageStamp(value: number, now = Date.now(), timeZone = browserTimeZone()): string {
  return relativeInZone(value, { now, timeZone }).text;
}

export function formatJoined(value: string | undefined): string {
  if (!value) return '未公开';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未公开';
  return date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

export function initials(name: string): string {
  const clean = name.trim();
  if (!clean) return '?';
  const parts = clean.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function normalizeMessageEnding(text: string, copying = false): string {
  return text.replace(/(?:\r\n|\r|\n)+$/u, ending =>
    copying || /^(?:\r\n|\r|\n)$/u.test(ending) ? '' : ending);
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return Math.round(value) + ' B';
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KiB';
  if (value < 1024 * 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MiB';
  return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GiB';
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

/** Absolute stamp for the administration console, where an audit needs the full date. */
export function formatDateTime(value: number): string {
  if (!value) return '—';
  const date = new Date(value);
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}