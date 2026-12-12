/*
 * Keeps the comment block above a key in sync without touching anything else. Comments the
 * generator owns live between two sentinels; every line outside them, and every key=value
 * line, is left exactly as the operator wrote it.
 *
 * A key owns exactly one block. Older versions could leave orphan blocks above a key (for
 * example when another key's block sat in between), and a positional check would then add a
 * fresh block on every start. Every block carrying this key's marker is removed before one
 * canonical block is written immediately above the key.
 */
import type { EnvEntry } from './config-schema.ts';

export const openMarker = (key: string) => '# >>> closechat managed: ' + key;
export const closeMarker = '# <<< closechat managed';

const keyLine = (name: string) => new RegExp('^\\s*' + name + '\\s*=');
const isComment = (line: string) => line.trimStart().startsWith('#');

export interface SyncResult { content: string; changed: boolean }

function dropBlocks(lines: string[], key: string): number {
  let removed = 0;
  for (let index = 0; index < lines.length;) {
    if (lines[index] !== openMarker(key)) { index++; continue; }
    const end = lines.indexOf(closeMarker, index);
    if (end < 0) { index++; continue; }
    lines.splice(index, end - index + 1);
    removed += end - index + 1;
  }
  return removed;
}

export function syncManagedComments(content: string, entries: readonly EnvEntry[]): SyncResult {
  const lines = content.split('\n');
  let changed = false;
  for (const entry of entries) {
    if (!entry.comments.length) continue;
    const keyIndex = lines.findIndex(line => keyLine(entry.key).test(line));
    if (keyIndex < 0) continue;

    // 紧贴键上方的完整区块：只替换哨兵之间要维护的那几行。
    if (lines[keyIndex - 1]?.trim() === closeMarker) {
      let open = keyIndex - 2;
      while (open >= 0 && !lines[open]!.startsWith('# >>> closechat managed')) open--;
      if (open >= 0 && lines[open] === openMarker(entry.key)) {
        const current = lines.slice(open + 1, keyIndex - 1);
        if (current.join('\n') !== entry.comments.join('\n')) {
          lines.splice(open + 1, keyIndex - 1 - (open + 1), ...entry.comments);
          changed = true;
        }
        continue;
      }
    }

    // 没有可认领的相邻区块：先清掉这个键遗留的所有孤儿块，再把紧邻的旧注释分成
    // “模板声明的”与“运维自己写的”，前者收进区块，后者留在区块上方。
    const removed = dropBlocks(lines, entry.key);
    if (removed) changed = true;
    const at = lines.findIndex(line => keyLine(entry.key).test(line));
    if (at < 0) continue;
    let top = at;
    while (top > 0 && isComment(lines[top - 1]!) && !lines[top - 1]!.startsWith('# >>>')
      && lines[top - 1]!.trim() !== closeMarker) top--;
    const above = lines.slice(top, at);
    const foreign = above.filter(line => !entry.comments.includes(line));
    lines.splice(top, above.length, ...foreign, openMarker(entry.key), ...entry.comments, closeMarker);
    changed = true;
  }
  return { content: lines.join('\n'), changed };
}
