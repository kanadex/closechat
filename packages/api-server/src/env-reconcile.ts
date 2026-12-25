/*
 * Adds configuration keys that a newer version expects but the local .env has never seen,
 * by appending the matching section of .env.example. Existing lines are never rewritten,
 * reordered or duplicated, so a working local configuration survives an upgrade untouched.
 * Values written here are read by the next start, not by the process that wrote them.
 */
import { closeSync, existsSync, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { envSections, renderEnvExample } from './config-schema.ts';
import { syncManagedComments } from './env-comments.ts';

const activeKeyLine = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const commentedKeyLine = /^\s*#\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

// Concurrent starts can compute the same repair. Compare again under the writer lock.
export function replaceEnvFile(path: string, before: string, next: string, prepare?: () => void) {
  const lock = path + '.lock';
  const temporary = path + '.' + randomUUID() + '.tmp';
  let fd: number;
  for (let attempt = 0; ; attempt++) {
    try { fd = openSync(lock, 'wx', 0o600); break; }
    catch (error) {
      if (prepare || (error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 20) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('env_not_regular');
    const current = readFileSync(path, 'utf8');
    if (current === next && !prepare) return;
    if (current !== before) throw Error('env_conflict');
    if (!(stat.mode & 0o200)) throw Error('env_read_only');
    const file = openSync(temporary, 'wx', 0o600);
    try {
      if (process.platform !== 'win32') {
        const created = fstatSync(file);
        if (created.uid !== stat.uid || created.gid !== stat.gid) fchownSync(file, stat.uid, stat.gid);
        fchmodSync(file, stat.mode & 0o777);
      }
      writeFileSync(file, next, 'utf8');
      fsyncSync(file);
    } finally { closeSync(file); }
    prepare?.();
    if (readFileSync(path, 'utf8') !== before) throw Error('env_conflict');
    renameSync(temporary, path);
  } finally {
    closeSync(fd);
    unlinkSync(lock);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/**
 * A commented key still counts as present: the operator wrote it on purpose and the appender
 * must not add a second line. It is reported separately because a commented key is not a
 * working setting.
 */
export function presentKeys(content: string): { active: Set<string>; commented: Set<string> } {
  const active = new Set<string>();
  const commented = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const live = activeKeyLine.exec(line);
    if (live) { active.add(live[1]!); continue; }
    const off = commentedKeyLine.exec(line);
    if (off) commented.add(off[1]!);
  }
  for (const name of active) commented.delete(name);
  return { active, commented };
}

export interface EnvReconcileResult {
  envPath: string | null;
  added: string[];
  /** Keys the local file contains only as a commented-out line; they are not in effect. */
  commented: string[];
  /** True when a managed comment block was refreshed. */
  commentsUpdated?: boolean;
}

export function reconcileEnvFile(workspaceRoot: string, dryRun = false, startup = false): EnvReconcileResult {
  if (process.env.CLOSECHAT_ENV_RECONCILE === '0') return { envPath: null, added: [], commented: [] };
  const envPath = resolve(workspaceRoot, '.env');
  if (!existsSync(envPath)) return { envPath: null, added: [], commented: [] };

  const existing = readFileSync(envPath, 'utf8');
  const { content, ...result } = reconcileContent(existing, startup);
  if (!dryRun && content !== existing) replaceEnvFile(envPath, existing, content);
  return { envPath, ...result };
}

export function reconcileContent(existing: string, startup = false) {
  const normalized = existing.replace(/\r\n/g, '\n');
  const { active, commented } = presentKeys(existing);
  // A commented line still blocks the appender: adding a second line for the same key would
  // leave two truths in one file. The key is reported as dormant instead.
  const known = new Set([...active, ...commented]);

  const blocks: string[] = [];
  const added: string[] = [];
  for (const section of envSections) {
    const missing = section.entries.filter(entry => !known.has(entry.key) && !(startup && entry.explicit));
    if (!missing.length) continue;
    const block: string[] = [];
    if (section.header && !normalized.includes(section.header)) block.push(section.header);
    for (const line of section.intro) if (!normalized.includes(line)) block.push(line);
    for (const entry of missing) {
      block.push(...entry.comments, entry.key + '=' + entry.value);
      added.push(entry.key);
    }
    // 区段末尾的说明也要跟着走，否则追加出来的块只有键、没有上下文。
    for (const line of section.outro ?? []) if (!normalized.includes(line)) block.push(line);
    blocks.push(block.join('\n'));
  }
  const offOnly = [...commented].filter(name => !active.has(name));
  const header = '\n# ===== 以下由启动流程按 .env.example 补齐，既有配置未被改动，请按需填写 =====\n';
  const appended = blocks.length ? existing + header + blocks.join('\n\n') + '\n' : existing;
  // 注释区块可以就地更新；键值行与哨兵之外的任何内容都不动。
  const synced = syncManagedComments(appended.replace(/\r\n/g, '\n'), envSections.flatMap(section => section.entries));
  if (synced.changed) {
    const assignments = (text: string) => text.split(/\r?\n/).filter(line => line.trim() && !/^\s*#/.test(line));
    if (JSON.stringify(assignments(appended)) !== JSON.stringify(assignments(synced.content))) throw Error('env_comment_conflict');
  }
  const content = !added.length && !synced.changed ? existing
    : existing.includes('\r\n') ? synced.content.replace(/\n/g, '\r\n') : synced.content;
  return { content, added, commented: offOnly, commentsUpdated: synced.changed };
}

/**
 * Creates .env on a development host that has none, so a first checkout boots. Production
 * refuses instead: the shipped defaults are development values, and creating them on a
 * server would turn a missing file into a silently downgraded deployment.
 */
export function ensureEnvFile(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): 'created' | 'existing' | 'refused' {
  const envPath = resolve(workspaceRoot, '.env');
  if (existsSync(envPath)) return 'existing';
  if (env.NODE_ENV === 'production') return 'refused';
  try { writeFileSync(envPath, renderEnvExample(), { encoding: 'utf8', mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'existing';
    throw error;
  }
  return 'created';
}
