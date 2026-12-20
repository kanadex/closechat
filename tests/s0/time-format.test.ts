/*
 * 相对时间阶梯与时间轴分隔的判据。基准时刻固定，时区显式传入，因此结果与运行机器的
 * 时区无关；日志按 [time] 前缀输出每个时段的转换结果，便于在 CI 里直接核对星期、月日
 * 与年份三级标签。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calendarDay, formatCompactTime, formatDayLabel, formatRelativeTime, resolveTimeZone,
  separatorKind, separatorLabel, timelineGapMs, zonedDate,
} from '../../packages/shared/src/time-format.ts';

const hour = 3_600_000;
const day = 86_400_000;
const now = Date.parse('2026-12-13T02:00:00Z');

function stamp(value: number, timeZone: string): string {
  const date = zonedDate(value, timeZone);
  if (!date) return 'invalid';
  const pad = (input: number) => String(input).padStart(2, '0');
  return date.year + '-' + pad(date.month) + '-' + pad(date.day) + ' ' + pad(date.hour) + ':' + pad(date.minute);
}

const offsets: Array<[string, number]> = [
  ['0d', 0], ['-1d', -day], ['-2d', -2 * day], ['-3d', -3 * day],
  ['-6d', -6 * day], ['-7d', -7 * day], ['-42d', -42 * day], ['-400d', -400 * day],
];

test('fixture: print the ladder for several zones and periods', () => {
  for (const zone of ['Asia/Shanghai', 'UTC', 'America/New_York']) {
    console.log('[time] zone=' + zone + ' now=' + stamp(now, zone));
    for (const [label, offset] of offsets) {
      const at = now + offset;
      const relative = formatRelativeTime(at, { now, timeZone: zone });
      console.log('[time] offset=' + label + ' at=' + stamp(at, zone)
        + ' kind=' + relative.kind + ' date=' + (relative.date || '-')
        + ' clock=' + (relative.clock || '-') + ' text=' + (relative.text || '-'));
    }
  }
});

test('today keeps the clock and everything older carries its date', () => {
  const zone = 'Asia/Shanghai';
  const today = formatRelativeTime(now - 2 * hour, { now, timeZone: zone });
  assert.equal(today.kind, 'today');
  assert.equal(today.date, '今天');
  assert.equal(today.text, today.clock, '今天只显示时刻');

  const yesterday = formatRelativeTime(now - day, { now, timeZone: zone });
  assert.equal(yesterday.kind, 'yesterday');
  assert.equal(yesterday.date, '昨天');
  assert.match(yesterday.text, /^昨天 \d{2}:\d{2}$/);
});

test('the weekday branch covers the last seven calendar days and then stops', () => {
  const zone = 'Asia/Shanghai';
  for (const offset of [2, 3, 6]) {
    const value = formatRelativeTime(now - offset * day, { now, timeZone: zone });
    assert.equal(value.kind, 'weekday', offset + ' 天前应显示星期');
    assert.match(value.date, /^星期[日一二三四五六]$/);
  }
  const seventh = formatRelativeTime(now - 7 * day, { now, timeZone: zone });
  assert.equal(seventh.kind, 'date', '第八个日历日起改用月日');
  assert.match(seventh.date, /^\d{2}-\d{2}$/);
});

test('a different year is the only reason to print the year', () => {
  const zone = 'Asia/Shanghai';
  const sameYear = formatRelativeTime(now - 42 * day, { now, timeZone: zone });
  assert.equal(sameYear.kind, 'date');
  assert.equal(sameYear.date, '11-01');

  const otherYear = formatRelativeTime(now - 400 * day, { now, timeZone: zone });
  assert.equal(otherYear.kind, 'year-date');
  assert.match(otherYear.date, /^2025-\d{2}-\d{2}$/, '跨年必须带年份');
});

test('the weekday branch wins across a year boundary but the year still appears later', () => {
  const zone = 'Asia/Shanghai';
  const later = Date.parse('2027-01-02T02:00:00Z');
  const acrossNewYear = formatRelativeTime(later - 5 * day, { now: later, timeZone: zone });
  assert.equal(acrossNewYear.kind, 'weekday', '上周仍走星期，不受年份影响');
  const older = formatRelativeTime(later - 30 * day, { now: later, timeZone: zone });
  assert.equal(older.kind, 'year-date');
  assert.match(older.date, /^2026-12-\d{2}$/);
});

test('one instant lands on different calendar days in different zones', () => {
  const instant = Date.parse('2026-12-11T10:00:00Z');
  assert.equal(formatRelativeTime(instant, { now, timeZone: 'Asia/Shanghai' }).kind, 'weekday');
  assert.equal(formatRelativeTime(instant, { now, timeZone: 'America/New_York' }).kind, 'yesterday');
  assert.equal(calendarDay(instant, 'Asia/Shanghai'), '2026-12-11');
  assert.equal(calendarDay(instant, 'America/New_York'), '2026-12-11');
});

test('a daylight-saving shift cannot move a row to the wrong day', () => {
  // 纽约 2026-03-08 02:00 起进入夏令时，当天只有 23 小时。
  const beforeShift = Date.parse('2026-03-08T04:30:00Z');
  const afterShift = Date.parse('2026-03-08T08:30:00Z');
  assert.equal(calendarDay(beforeShift, 'America/New_York'), '2026-03-07');
  assert.equal(calendarDay(afterShift, 'America/New_York'), '2026-03-08');
  const label = formatRelativeTime(afterShift, { now: afterShift, timeZone: 'America/New_York' });
  assert.equal(label.kind, 'today');
});

test('an unusable instant or zone never throws', () => {
  assert.equal(formatRelativeTime(Number.NaN, { now, timeZone: 'UTC' }).kind, 'invalid');
  assert.equal(formatRelativeTime(Number.NaN).text, '—');
  assert.equal(formatDayLabel(Number.NaN), '—');
  assert.equal(formatCompactTime(Number.NaN), '');
  assert.equal(calendarDay(Number.NaN), '');
  assert.equal(zonedDate(Number.POSITIVE_INFINITY), null);
  // 未知时区退回宿主时区，不抛异常，也不改变结果。
  const host = resolveTimeZone();
  assert.equal(resolveTimeZone('not/a-zone'), host);
  assert.equal(
    formatRelativeTime(now - day, { now, timeZone: 'not/a-zone' }).kind,
    formatRelativeTime(now - day, { now, timeZone: host }).kind,
  );
});

test('the compact projection keeps the clock only for today', () => {
  const zone = 'Asia/Shanghai';
  assert.match(formatCompactTime(now - 2 * hour, { now, timeZone: zone }), /^\d{2}:\d{2}$/);
  assert.equal(formatCompactTime(now - day, { now, timeZone: zone }), '昨天');
  assert.match(formatCompactTime(now - 3 * day, { now, timeZone: zone }), /^星期[日一二三四五六]$/);
  assert.match(formatCompactTime(now - 42 * day, { now, timeZone: zone }), /^\d{2}-\d{2}$/);
});

test('separators: calendar change wins, then a real silence, never a reordering', () => {
  const zone = 'UTC';
  const base = Date.parse('2026-12-13T08:00:00Z');
  assert.equal(separatorKind(null, base, { timeZone: zone }), 'day', '首行总要一天界');
  assert.equal(separatorKind(base, base + 4 * 60_000, { timeZone: zone }), null, '同一时间段内不插入');
  assert.equal(separatorKind(base, base + timelineGapMs, { timeZone: zone }), 'gap', '达到间隔阈值插入时刻');
  assert.equal(separatorKind(base, base + 20 * 60_000, { timeZone: zone }), 'gap');
  assert.equal(separatorKind(base, base + day, { timeZone: zone }), 'day', '跨天是日界，不是间隔');
  assert.equal(separatorKind(base, base - hour, { timeZone: zone }), null, '乱序不产生分隔');
  assert.equal(separatorLabel('gap', base, { now: base, timeZone: zone }), '08:00', '今天只显示时刻，不加前缀');
  assert.equal(separatorLabel('day', base, { now: base, timeZone: zone }), '08:00', '跨天元素与气泡同一标签');
  assert.equal(separatorLabel('gap', base - day, { now: base, timeZone: zone }), '昨天 08:00');
  assert.equal(separatorLabel('gap', base - 40 * day, { now: base, timeZone: zone }), '11-03 08:00');
  assert.equal(separatorLabel('day', base - 400 * day, { now: base, timeZone: zone }), '2025-11-08 08:00');
});

test('system rows share the same day boundary as ordinary rows', () => {
  const zone = 'UTC';
  const first = Date.parse('2026-12-12T23:59:00Z');
  const second = Date.parse('2026-12-13T00:01:00Z');
  assert.equal(separatorKind(first, second, { timeZone: zone }), 'day');
  assert.equal(separatorKind(second, second + 1_000, { timeZone: zone }), null);
});

test('device detail keeps the chat calendar ladder with seconds', () => {
  const settings={now,timeZone:'Asia/Shanghai',seconds:true};
  const sample=now+56000;
  const label=(days:number)=>formatRelativeTime(sample-days*day,settings).text;
  assert.equal(label(0),'10:00:56');
  assert.equal(label(1),'昨天 10:00:56');
  assert.equal(label(2),'星期五 10:00:56');
  assert.equal(label(7),'12-06 10:00:56');
  assert.equal(label(365),'2025-12-13 10:00:56');
  assert.equal(formatDayLabel(sample,settings),'今天');
  assert.equal(formatRelativeTime(sample,{now,timeZone:settings.timeZone}).text,'10:00');
});
