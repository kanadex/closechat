/*
 * Turns the loaded history window into the rows the chat actually renders, and decides
 * where system rows appear. The scroll controller consumes measured sizes only.
 *
 * Separators are decided here, not in the renderer: a calendar change always opens a new
 * block, and inside one day only a real silence does. System rows ride the same decision,
 * so a recall or a friend event can never split or duplicate a day.
 */
import { calendarDay, separatorKind, type SeparatorKind } from '@closechat/shared/time-format';
import type { TimelineMessage } from './chat-timeline.ts';

export type DisplayRow = (
  | { kind: 'edge'; edge: 'older' | 'start' }
  | { kind: 'divider'; separator: SeparatorKind }
  | { kind: 'message'; message: TimelineMessage }
  | { kind: 'notice'; seq: number; own: boolean; from: string; system: NonNullable<TimelineMessage['system']> }
) & { key: string; at: number };

export type RowExtent = {key:string; height:number; message:boolean};

/**
 * Compare the same row's two content offsets. Prefer the last surviving
 * visible message, moving to its successor if that last message itself changed.
 * Reaction snapshots instead preserve the top reader, just like route restoration and paging.
 * This includes adjacent date markers but excludes new rows after the anchor.
 */
export function readingShift(before: readonly RowExtent[], after: readonly RowExtent[], bottom: number,
  readerTop?: number): number {
  if (!before.length || !after.length || bottom <= 0) return 0;
  const positions = new Map<string,{top:number; height:number}>();
  let top = 0;
  for (const row of after) {
    positions.set(row.key,{top,height:row.height});
    top += row.height;
  }
  top = 0;
  let shift = 0, successor = false;
  for (const row of before) {
    if (top >= bottom && !successor) break;
    const next = positions.get(row.key);
    if (row.message && next) {
      if (readerTop !== undefined) {
        if (top + row.height > readerTop) return next.top - top;
        top += row.height;
        continue;
      }
      shift = next.top - top;
      if (top >= bottom) break;
      successor = Math.abs(row.height - next.height) > 0.01;
    } else if (!next && row.message) {
      successor = true;
    }
    top += row.height;
  }
  return shift;
}

export interface RowOptions {
  /** IANA zone used for calendar boundaries; defaults to the host zone. */
  timeZone?: string;
  /** Silence that still counts as one block inside a single day. */
  gapMs?: number;
}

/** Timeline sequence a row can be centred on; dividers and edges have none. */
export function rowSequence(row: DisplayRow): number | undefined {
  if (row.kind === 'message') return row.message.seq;
  if (row.kind === 'notice') return row.seq;
  return undefined;
}

function rowFor(message: TimelineMessage): DisplayRow {
  const base = { key: message.key, at: message.at };
  if (message.is_recalled) {
    return { ...base, kind: 'notice', seq: message.seq, own: message.own, from: message.from,
      system: { kind: 'recall', target_seq: message.seq } };
  }
  if (message.system) return { ...base, kind: 'notice', seq: message.seq, own: message.own, from: message.from, system: message.system };
  return { ...base, kind: 'message', message };
}

// Paging changes the predecessor at the join. Keep the other calendar decisions
// with their immutable messages, without retaining a discarded conversation.
const separators = new WeakMap<TimelineMessage, RowOptions & {
  previous: number | null; at: number; divider: DisplayRow | undefined;
}>();

function dividerBefore(message: TimelineMessage, previous: number | null, options: RowOptions) {
  const saved = separators.get(message);
  if (options.timeZone && saved && saved.previous === previous && saved.at === message.at &&
      saved.timeZone === options.timeZone && saved.gapMs === options.gapMs) return saved.divider;
  const kind = separatorKind(previous, message.at, options);
  const divider: DisplayRow | undefined = kind ? {
    kind: 'divider', separator: kind, at: message.at,
    key: kind === 'day' ? 'day:' + calendarDay(message.at, options.timeZone) : 'gap:' + message.at,
  } : undefined;
  if (options.timeZone) separators.set(message, { ...options, previous, at: message.at, divider });
  return divider;
}

/**
 * A recall row is the event carrier: the redacted message renders its own line, so the
 * carrier is never shown twice. Other system rows pinned to an anchor move next to it,
 * and stay in their own slot only when that anchor is not part of the loaded window.
 */
export function buildDisplayRows(messages: readonly TimelineMessage[], options: RowOptions = {}): DisplayRow[] {
  const present = new Set(messages.map(message => message.seq));
  const attached = new Map<number, TimelineMessage[]>();
  const hidden = new Set<string>();
  for (const message of messages) {
    if (message.system?.kind === 'recall') { hidden.add(message.key); continue; }
    if (!message.system || !message.anchor || !present.has(message.anchor)) continue;
    hidden.add(message.key);
    attached.set(message.anchor, [...attached.get(message.anchor) ?? [], message]);
  }
  const rows: DisplayRow[] = [];
  let previousAt: number | null = null;
  const place = (message: TimelineMessage) => {
    const divider = dividerBefore(message, previousAt, options);
    if (divider) rows.push(divider);
    rows.push(rowFor(message));
    // Out-of-order anchored rows must not invent a negative silence for the next one.
    // A non-finite instant leaves the cursor untouched: letting NaN in would make every
    // later row look like a calendar change.
    if (Number.isFinite(message.at)) {
      previousAt = previousAt === null ? message.at : Math.max(previousAt, message.at);
    }
  };
  for (const message of messages) {
    if (hidden.has(message.key)) continue;
    place(message);
    for (const extra of attached.get(message.seq) ?? []) place(extra);
  }
  return rows;
}
