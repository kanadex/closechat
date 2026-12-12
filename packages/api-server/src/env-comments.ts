/*
 * Keeps the comment block above a key in sync without touching anything else. Comments the
 * generator owns live between two sentinels; every line outside them, and every key=value
 * line, is left exactly as the operator wrote it.
 */
import type { EnvEntry } from './config-schema.ts';

export const openMarker = (key: string) => '# >>> closechat managed: ' + key;
export const closeMarker = '# <<< closechat managed';

const keyLine = (name: string) => new RegExp('^\\s*' + name + '\\s*=');
const isComment = (line: string) => line.trimStart().startsWith('#');

export interface SyncResult { content: string; changed: boolean }

export function syncManagedComments(content: string, entries: readonly EnvEntry[]): SyncResult {
  const lines = content.split('\n');
  let changed = false;
  for (const entry of entries) {
    if (!entry.comments.length) continue;
    const keyIndex = lines.findIndex(line => keyLine(entry.key).test(line));
    if (keyIndex < 0) continue;

    // 已有受管区块：只替换哨兵之间的行。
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

    // 没有区块：把紧邻键上方的、与 schema 声明完全一致的行收进区块，其余保留在外。
    let top = keyIndex;
    while (top > 0 && isComment(lines[top - 1]!) && !lines[top - 1]!.startsWith('# >>>') && lines[top - 1]!.trim() !== closeMarker) top--;
    const above = lines.slice(top, keyIndex);
    const owned = above.filter(line => entry.comments.includes(line));
    const foreign = above.filter(line => !entry.comments.includes(line));
    while (lines[keyIndex - 1] !== undefined && isComment(lines[keyIndex - 1]!)) { lines.splice(keyIndex - 1, 1); }
    const block = [openMarker(entry.key), ...entry.comments, closeMarker];
    const at = keyIndex - above.length;
    lines.splice(at, 0, ...foreign, ...block);
    changed = true;
    void owned;
  }
  return { content: lines.join('\n'), changed };
}
