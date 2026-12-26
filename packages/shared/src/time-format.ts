/*
 * Calendar-relative time labels shared by every surface that renders a timestamp.
 * One ladder drives three projections: the bubble stamp, the day divider and the
 * conversation list. Day boundaries come from the target zone's calendar, never from
 * 24-hour arithmetic, so a DST shift or an offset change cannot move a row to the wrong
 * day. Pure: no DOM, no locale negotiation, no ambient server state.
 */

const dayMs = 86_400_000;
/** Silence longer than this inside one day starts a new visual block. */
export const timelineGapMs = 5 * 60 * 1000;
const weekdays = ['日', '一', '二', '三', '四', '五', '六'] as const;
const pad = (value: number): string => String(value).padStart(2, '0');

export type RelativeKind = 'today' | 'yesterday' | 'weekday' | 'date' | 'year-date' | 'invalid';

export interface RelativeTime {
  kind: RelativeKind;
  /** Date part alone: 今天 / 昨天 / 星期三 / 12-09 / 2024-12-09 */
  date: string;
  /** Wall clock in the target zone: 08:15 */
  clock: string;
  /** Full stamp; today keeps the clock alone because the divider already names the day. */
  text: string;
}

export interface ZonedDate {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday, matching Date#getDay. */
  weekday: number;
}

export interface TimeOptions {
  /** IANA name; defaults to the host's resolved zone. */
  timeZone?: string;
  /** Reference instant for the ladder; defaults to now. */
  now?: number;
  /** Keep existing chat labels at minute precision unless explicitly requested. */
  seconds?: boolean;
}

export interface SeparatorOptions extends TimeOptions {
  gapMs?: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const validZones = new Set<string>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  formatters.set(timeZone, created);
  validZones.add(timeZone);
  return created;
}

/** Falls back to the host zone when the caller names an unknown zone. */
export function resolveTimeZone(timeZone?: string): string {
  if (timeZone) {
    if (validZones.has(timeZone)) return timeZone;
    try {
      formatterFor(timeZone);
      return timeZone;
    } catch { /* unknown zone falls through to the host */ }
  }
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** UTC-midnight index of a calendar date, so ordering is exact and DST-free. */
function dayIndex(date: { year: number; month: number; day: number }): number {
  return Math.round(Date.UTC(date.year, date.month - 1, date.day) / dayMs);
}

/** Zone-local calendar date of an instant, or null when the input is unusable. */
export function zonedDate(value: number, timeZone?: string): ZonedDate | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const zone = resolveTimeZone(timeZone);
  let parts: Intl.DateTimeFormatPart[];
  try { parts = formatterFor(zone).formatToParts(new Date(value)); } catch { return null; }
  const read = (type: string): number => {
    const found = parts.find(part => part.type === type);
    return found ? Number(found.value) : Number.NaN;
  };
  const year = read('year');
  const month = read('month');
  const day = read('day');
  const hour = read('hour');
  const minute = read('minute');
  if (![year, month, day, hour, minute].every(Number.isFinite)) return null;
  return { year, month, day, hour, minute, weekday: weekdayOf(year, month, day) };
}

/** Local calendar arithmetic for process-wide reporting. A day can have 23 or 25 hours. */
export function localDayStart(value: number, offset = 0): number {
  const date = new Date(value);
  if (offset) date.setDate(date.getDate() + offset);
  return date.setHours(0, 0, 0, 0);
}

/** Zone-local YYYY-MM-DD, used as a grouping key rather than a display string. */
export function calendarDay(value: number, timeZone?: string): string {
  const date = zonedDate(value, timeZone);
  return date ? date.year + '-' + pad(date.month) + '-' + pad(date.day) : '';
}

/**
 * The ladder: 今天 → 昨天 → 最近七个日历日走星期 → 同年走月日 → 跨年带年份。
 * Yesterday is checked before the weekday branch so it never renders as 星期六 by accident.
 */
export function formatRelativeTime(value: number, options: TimeOptions = {}): RelativeTime {
  const target = zonedDate(value, options.timeZone);
  const today = zonedDate(options.now ?? Date.now(), options.timeZone);
  if (!target || !today) return { kind: 'invalid', date: '', clock: '', text: '—' };
  const clock = pad(target.hour) + ':' + pad(target.minute)
    + (options.seconds ? ':' + pad(new Date(value).getUTCSeconds()) : '');
  const difference = dayIndex(today) - dayIndex(target);
  let kind: RelativeKind;
  let date: string;
  if (difference === 0) { kind = 'today'; date = '今天'; }
  else if (difference === 1) { kind = 'yesterday'; date = '昨天'; }
  else if (difference > 1 && difference < 7) { kind = 'weekday'; date = '星期' + weekdays[target.weekday]!; }
  else if (target.year === today.year) { kind = 'date'; date = pad(target.month) + '-' + pad(target.day); }
  else { kind = 'year-date'; date = target.year + '-' + pad(target.month) + '-' + pad(target.day); }
  return { kind, date, clock, text: kind === 'today' ? clock : date + ' ' + clock };
}

/** Projection for a day divider: the date part of the same ladder. */
export function formatDayLabel(value: number, options: TimeOptions = {}): string {
  return formatRelativeTime(value, options).date || '—';
}

/** Projection for a conversation row: the clock today, the date afterwards. */
export function formatCompactTime(value: number, options: TimeOptions = {}): string {
  const label = formatRelativeTime(value, options);
  if (label.kind === 'invalid') return '';
  return label.kind === 'today' ? label.clock : label.date;
}

export type SeparatorKind = 'day' | 'gap';

/**
 * Decides the separator in front of a row. A calendar change always wins; inside one day
 * only a real silence (>= gapMs) opens a new block. Out-of-order rows never produce one.
 */
export function separatorKind(previous: number | null, current: number, options: SeparatorOptions = {}): SeparatorKind | null {
  const next = zonedDate(current, options.timeZone);
  if (!next) return null;
  if (previous === null) return 'day';
  const before = zonedDate(previous, options.timeZone);
  if (!before) return 'day';
  if (dayIndex(before) !== dayIndex(next)) return 'day';
  return current - previous >= (options.gapMs ?? timelineGapMs) ? 'gap' : null;
}

/**
 * Label for the separator element. Both kinds share one label so the stream reads as a
 * single timeline: 今天 shows the bare clock, 昨天 and older carry their date. The kind
 * only decides why the element was inserted, never what it says.
 */
export function separatorLabel(kind: SeparatorKind, value: number, options: TimeOptions = {}): string {
  void kind;
  const label = formatRelativeTime(value, options);
  return label.kind === 'invalid' ? '—' : label.text;
}
