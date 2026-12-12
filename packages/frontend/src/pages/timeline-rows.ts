/*
 * Turns the loaded history window into the rows the chat actually renders, and decides
 * which slice of those rows is mounted. Anchored system rows occupy the slot of the
 * message they refer to, so a recall line appears where the bubble was rather than at the
 * end of the list. Height estimates exist only until a row is measured; the measured
 * value wins and the list corrects the scroll offset from it.
 *
 * Separators are decided here, not in the renderer: a calendar change always opens a new
 * block, and inside one day only a real silence does. System rows ride the same decision,
 * so a recall or a friend event can never split or duplicate a day.
 */
import { placedImages } from '@closechat/shared/protocol';
import { calendarDay, separatorKind, type SeparatorKind } from '@closechat/shared/time-format';
import { resolveImagePreview, type TimelineMessage } from './chat-timeline.ts';

export type DisplayRow = (
  | { kind: 'edge'; edge: 'older' | 'start' }
  | { kind: 'divider'; separator: SeparatorKind }
  | { kind: 'message'; message: TimelineMessage }
  | { kind: 'notice'; seq: number; own: boolean; from: string; system: NonNullable<TimelineMessage['system']> }
) & { key: string; at: number };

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
    const kind = separatorKind(previousAt, message.at, options);
    if (kind) {
      const day = calendarDay(message.at, options.timeZone);
      rows.push({
        kind: 'divider', separator: kind, at: message.at,
        key: kind === 'day' && day ? 'day:' + day : 'gap:' + message.at,
      });
    }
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
