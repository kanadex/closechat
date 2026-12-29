/* History is retained by the timeline. Only measured rows can leave the DOM.
 * Offsets belong to this conversation and never contain guessed row heights. */
import { rowSequence, type DisplayRow, type RowExtent } from './timeline-rows.ts';

const compactRows = 64;

export type HistorySlot = DisplayRow | { kind: 'space'; key: string; height: number };

function firstGreater(values: readonly number[], value: number) {
  let low = 0, high = values.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (values[mid]! <= value) low = mid + 1;
    else high = mid;
  }
  return low;
}

export class TimelineLayout {
  private indices = new Map<string, number>();
  private sequences = new Map<number, number>();
  private dividers: number[] = [];
  private unmeasured = new Set<number>();
  private offsets: number[] = [0];
  private band: { top: number; bottom: number; height: number } | undefined;
  extents: RowExtent[];

  private readonly rows: readonly DisplayRow[];

  constructor(rows: readonly DisplayRow[], previous?: TimelineLayout) {
    this.rows = rows;
    this.extents = rows.map((row, index) => {
      this.indices.set(row.key, index);
      const seq = rowSequence(row);
      if (seq !== undefined) this.sequences.set(seq, index);
      if (row.kind === 'divider') this.dividers.push(index);
      const old = previous?.indices.get(row.key);
      const measured = old === undefined ? undefined : previous?.extents[old];
      if (measured?.height) return measured;
      this.unmeasured.add(index);
      return { key: row.key, height: 0, message: seq !== undefined };
    });
    this.reindex(0);
  }

  get measuredHeight() {
    return this.rows.length > compactRows ? this.offsets[this.rows.length]! : 0;
  }

  private reindex(first: number) {
    for (let i = first; i < this.rows.length; i++) {
      this.offsets[i + 1] = this.offsets[i]! + this.extents[i]!.height;
    }
    this.band = undefined;
  }

  // Keep the previous snapshot intact for readingShift. Re-entering at the same
  // height does not allocate a snapshot or trigger any scroll compensation.
  measure(changes: Iterable<readonly [string, number]>) {
    let first = this.rows.length;
    for (const [key, height] of changes) {
      const index = this.indices.get(key);
      if (index === undefined || !Number.isFinite(height) || height <= 0) continue;
      const old = this.extents[index]!;
      if (old.height === height) continue;
      if (first === this.rows.length) this.extents = this.extents.slice();
      first = Math.min(first, index);
      this.extents[index] = { ...old, height };
      this.unmeasured.delete(index);
    }
    if (first < this.rows.length) this.reindex(first);
    return !this.unmeasured.size;
  }

  // Refill before the viewport reaches the edge, without scheduling React work
  // for each scroll event. Small conversations keep their native DOM throughout.
  viewport(top: number, height: number): Set<string> | undefined {
    if (this.rows.length <= compactRows || this.unmeasured.size || height <= 0 || top < 0) return;
    const band = this.band;
    if (band && band.height === height && top >= band.top && top <= band.bottom) return;
    this.band = { top: top - height / 2, bottom: top + height / 2, height };
    const first = Math.max(0, firstGreater(this.offsets, top - height * 1.5) - 1);
    const end = Math.min(this.rows.length, firstGreater(this.offsets, top + height * 2.5));
    const keys = new Set<string>();
    for (let i = first; i < end; i++) keys.add(this.rows[i]!.key);
    // The clock still needs the preceding separator on days longer than a screen.
    const marker = this.dividers[firstGreater(this.dividers, first) - 1];
    if (marker !== undefined) keys.add(this.rows[marker]!.key);
    return keys;
  }

  slots(visible: ReadonlySet<string> | undefined, target?: number): readonly HistorySlot[] {
    if (!visible || this.rows.length <= compactRows) return this.rows;
    const indices = new Set(this.unmeasured);
    indices.add(0); // the paging control
    for (const key of visible) {
      const index = this.indices.get(key);
      if (index !== undefined) indices.add(index);
    }
    const destination = target === undefined ? undefined : this.sequences.get(target);
    if (destination !== undefined) indices.add(destination);
    const result: HistorySlot[] = [];
    let start = 0;
    const gap = (end: number) => {
      if (start < end) result.push({ kind: 'space', key: 'space:' + start, height: this.offsets[end]! - this.offsets[start]! });
    };
    for (const index of [...indices].sort((a, b) => a - b)) {
      gap(index);
      result.push(this.rows[index]!);
      start = index + 1;
    }
    gap(this.rows.length);
    return result;
  }
}
