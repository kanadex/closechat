/*
 * 云聊倒排索引和复核共用同一套字符规范化。索引只提供候选，最终区间指向
 * 原始 UTF-16 字符串。转发记录沿快照树读取，不跟随来源会话或回复引用。
 */
import { createHmac } from 'node:crypto';
import { MAX_FORWARD_DEPTH, MAX_SEARCH_TEXT, type SearchCommand, type SearchHit, type SearchRange } from '@closechat/shared/protocol';

export interface SnapshotTree {
  items: Array<{ name: string; text: string; at: number; nested?: SnapshotTree }>;
}

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const fold = (s: string) => s.normalize('NFKC').toLowerCase();
export function characters(text: string): string[] {
  const result: string[] = [];
  for (const { segment } of graphemes.segment(text)) {
    for (const ch of fold(segment)) result.push(ch);
  }
  return result;
}

export function parseSearchCommand(value: unknown): SearchCommand | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const only = (...names: string[]) => Object.keys(v).every(k => k === 'action' || names.includes(k));
  const validId = typeof v.conversation === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(v.conversation);
  switch (v.action) {
    case 'preferences': case 'recent': case 'clear':
      return only() ? { action: v.action } : null;
    case 'remember': case 'forget':
      return only('conversation') && validId ? value as SearchCommand : null;
    case 'configure': {
      const pref = v.preferences as Record<string, unknown> | undefined;
      if (!only('preferences') || !pref || Object.keys(pref).length !== 3
        || (pref.gap !== 0 && pref.gap !== 2 && pref.gap !== 6)
        || (pref.order !== 'recent' && pref.order !== 'relevance') || typeof pref.groups !== 'boolean') return null;
      return value as SearchCommand;
    }
    case 'query': {
      if (!only('text', 'scope', 'conversation', 'cursor') || typeof v.text !== 'string' || !v.text.trim()
        || v.text.length > MAX_SEARCH_TEXT || characters(v.text.trim()).length > MAX_SEARCH_TEXT
        || (v.scope !== 'all' && v.scope !== 'contacts' && v.scope !== 'records' && v.scope !== 'hits')
        || (v.scope === 'hits' ? !validId : v.conversation !== undefined)
        || (v.cursor !== undefined && (v.scope === 'all' || typeof v.cursor !== 'string' || !/^[\w-]{1,512}$/.test(v.cursor)))) return null;
      return value as SearchCommand;
    }
    default: return null;
  }
}

export interface Match { score: number; ranges: SearchRange[] }
interface Step { index: number; first: number; previous?: Step }

// 同一前缀只保留结束最晚的路径。倒序推进以免同一个字符被重复消费
export function matchText(text: string, needle: readonly string[], gap: number): Match | undefined {
  if (!needle.length || !text) return;
  const starts: number[] = [], ends: number[] = [];
  const steps: (Step | undefined)[] = [];
  const positions = new Map<string, number[]>();
  for (let i = needle.length - 1; i >= 0; i--) {
    const letter = needle[i]!;
    if (!positions.has(letter)) positions.set(letter, []);
    positions.get(letter)!.push(i);
  }
  let best: Step | undefined;
  let skipped = Infinity;
  for (const { segment, index } of graphemes.segment(text)) {
    for (const letter of fold(segment)) {
      const at = starts.length;
      starts.push(index);
      ends.push(index + segment.length);
      for (const j of positions.get(letter) ?? []) {
        const previous = steps[j - 1];
        if (j && (!previous || at - previous.index - 1 > gap)) continue;
        const first = previous?.first ?? at;
        const step = { index: at, first, ...(previous ? { previous } : {}) };
        steps[j] = step;
        if (j === needle.length - 1 && at - first - j < skipped) {
          best = step;
          skipped = at - first - j;
        }
      }
    }
  }
  if (!best) return;
  const ranges: SearchRange[] = [];
  for (let step: Step | undefined = best; step; step = step.previous) {
    const start = starts[step.index]!, end = ends[step.index]!;
    if (ranges[0] && end >= ranges[0][0]) ranges[0][0] = start;
    else ranges.unshift([start, end]);
  }
  const score = skipped ? 500 - skipped : needle.length === starts.length ? 1200 : best.first === 0 ? 1100 : 1000;
  return { score, ranges };
}

function walk(node: SnapshotTree, visit: (item: SnapshotTree['items'][number], path: number[]) => void, path: number[] = []) {
  if (path.length >= MAX_FORWARD_DEPTH) return;
  node.items.forEach((item, i) => {
    if (item.nested) walk(item.nested, visit, [...path, i]);
    else visit(item, [...path, i]);
  });
}

export function matchSnapshot(tree: SnapshotTree, needle: readonly string[], gap: number) {
  let best: (Match & { snapshot: NonNullable<SearchHit['snapshot']> }) | undefined;
  let matches = 0;
  walk(tree, ({ name, text, at }, path) => {
    const match = matchText(text, needle, gap);
    if (!match) return;
    matches++;
    if (!best || match.score > best.score) best = { ...match, snapshot: { name, text, at, path, matches: 0 } };
  });
  if (best) best.snapshot.matches = matches;
  return best;
}

export function queryTerms(key: Buffer, letters: readonly string[]): Buffer[] {
  return Array.from(new Set(letters), ch => createHmac('sha256', key).update('char:' + ch).digest().subarray(0, 16));
}

// 超大字符集用专用候选标记，避免一张合集放大成数万行写入，也不丢掉尾部命中
export const overflowTerm = Buffer.alloc(16);
export function indexTerms(key: Buffer, text: string, tree?: SnapshotTree): Buffer[] {
  const letters = new Set<string>();
  const collect = (value: string) => {
    if (letters.size > 512) return;
    for (const ch of characters(value)) {
      letters.add(ch);
      if (letters.size > 512) break;
    }
  };
  collect(text);
  if (tree) walk(tree, item => collect(item.text));
  return letters.size > 512 ? [overflowTerm] : queryTerms(key, [...letters]);
}
