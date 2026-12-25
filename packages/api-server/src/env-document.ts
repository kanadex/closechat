/*
 * Document boundaries for .env. Reconstruct protected lines only from the current
 * server-side file. Never treat a client-supplied document as a replacement file.
 * The launcher and editor use the same parser for every assignment.
 */
import { parseEnv } from 'node:util';
import type { ConfigField, ConfigLine } from '@closechat/shared/admin';
import { envSections } from './config-schema.ts';

export const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const marker = '# closechat configuration revision ';
export class EnvironmentError extends Error {
  readonly fields: Record<string, string>;
  constructor(code: 'configuration_invalid' | 'configuration_stale' | 'configuration_locked' | 'configuration_format' | 'configuration_empty',
    fields: Record<string, string> = {}) {
    super(code);
    this.fields = fields;
  }
}

export function invalidFormat(): never { throw new EnvironmentError('configuration_format'); }

// A single-line editor cannot safely rewrite multiline or repeated assignments.
export function assignments(content: string) {
  if (content.includes('\uFFFD') || content.includes('\0') || /\r(?!\n)/.test(content)) invalidFormat();
  const known = new Map<string, { prefix: string; quote: string; suffix: string; index: number }>();
  const values = parseEnv(content);
  const heads = content.split(/\r?\n/).filter(line => line.startsWith(marker));
  if (heads.length > 1 || heads.some(line => !idPattern.test(line.slice(marker.length)))) invalidFormat();
  content.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim() || /^\s*#/.test(line)) return;
    const match = /^(\s*(?:export\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*)(.*)$/.exec(line);
    if (!match) invalidFormat();
    const [, prefix, name, raw] = match as unknown as [string, string, string, string];
    if (known.has(name) || !Object.hasOwn(values, name) || parseEnv(line)[name] !== values[name]) invalidFormat();
    const quote = raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('`') ? raw[0]! : '';
    const close = quote ? raw.indexOf(quote,1) : -1;
    if (quote && (close <= 0 || !/^\s*(?:#.*)?$/.test(raw.slice(close + 1)))) invalidFormat();
    const suffix = quote ? raw.slice(close+1) : /\s*(?:#.*)?$/.exec(raw)![0];
    known.set(name, { prefix, quote, suffix, index });
  });
  return { known, values, head: heads[0]?.slice(marker.length) ?? null };
}

// An env value must round-trip through the same parser used by the launchers.
export function encode(value:string, preferred:string) {
  for (const quote of new Set([preferred,'',"'","\"",String.fromCharCode(96)])) {
    if (quote && value.includes(quote)) continue;
    if (!quote && /[\s#'"\x60]/.test(value)) continue;
    const encoded = quote+value+quote;
    if (parseEnv('FIELD='+encoded).FIELD === value) return encoded;
  }
  throw new EnvironmentError('configuration_invalid');
}

const template = new Set(envSections.flatMap(section=>[
  section.header,...section.intro,...section.entries.flatMap(entry=>[
    ...entry.comments,'# >>> closechat managed: '+entry.key,
  ]),...section.outro ?? [],
]));
template.add('# <<< closechat managed');
template.add('# ===== 以下由启动流程按 .env.example 补齐，既有配置未被改动，请按需填写 =====');

function lineError(index:number, message:string):never {
  throw new EnvironmentError('configuration_invalid',{document:'第 '+(index+1)+' 行，'+message});
}

function indexOfKey(line:string) {
  return /^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=/.exec(line)?.[1];
}

// Only comments from the shipped schema are public. The rest may contain operational credentials.
export class EnvironmentDocument {
  readonly text: string;
  private readonly originals = new Map<string,string>();
  private readonly protectedLines: string[] = [];
  private readonly suffixes = new Map<string,{ token:string; suffix:string }>();
  private readonly publicKeys = new Map<string, string>();
  private readonly full: boolean;
  private readonly newline:string;

  constructor(content:string, fields:ConfigField[], full:boolean) {
    this.newline = content.includes('\r\n') ? '\r\n' : '\n';
    this.full = full;
    const {known} = assignments(content);
    const byKey = new Map(fields.map(field=>[field.key,field]));
    let reserved = 0;
    this.text = content.split(/\r?\n/).map(line=>{
      if (!line.trim()) return line;
      const key = indexOfKey(line);
      const field = key ? byKey.get(key) : undefined;
      if (field && field.editable && field.policy !== 'secret' && field.value !== null) {
        const item = known.get(field.key)!;
        const pos = item.suffix.indexOf('#');
        let projected = line;
        if (pos >= 0) {
          const token = '# [本地备注 '+field.key+']';
          const suffix = item.suffix.slice(pos);
          this.suffixes.set(field.key,{token,suffix});
          projected = line.slice(0,-suffix.length)+token;
        }
        this.publicKeys.set(field.key,projected);
        return projected;
      }
      const label = field ? field.key+(field.policy==='secret'?' 凭据':' 只读') : '本地内容';
      const token = template.has(line) ? line : '# [保留 '+(++reserved)+'] '+label;
      this.protectedLines.push(token);
      this.originals.set(token,line);
      return token;
    }).join('\n');
  }

  restore(input:string) {
    if (Buffer.byteLength(input)>1024*1024 || /\r(?!\n)|\0|\uFFFD/.test(input)) invalidFormat();
    const source = input.split(/\r?\n/);
    const baseline = this.text.split('\n');
    const seen = new Set<string>();
    let reserved = 0;
    let managed = false;
    const lines = source.map((line,index)=>{
      const key = indexOfKey(line);
      if (!this.full && line !== baseline[index] && (!key || indexOfKey(baseline[index] ?? '')!==key))
        lineError(index,'仅根管理员能调整文件布局');
      if (this.originals.has(line)) {
        if (line!==this.protectedLines[reserved++]) lineError(index,'请保留受保护行及其顺序');
        if (line.startsWith('# >>>')) managed=true;
        if (line.startsWith('# <<<')) managed=false;
        return this.originals.get(line)!;
      }
      if (managed) lineError(index,'模板注释由补齐命令维护');
      if (!line.trim()) return line;
      if (/^\s*#/.test(line)) {
        if (!this.full || /^\s*#\s*(?:\[保留|>>>|<<<|closechat configuration|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=)/i.test(line))
          lineError(index,'不能伪造保留行、版本标记或注释掉配置项');
        return line;
      }
      if (!key || !this.publicKeys.has(key)) lineError(index,'只允许列表中的可编辑键，缺失键请先补齐，凭据在表单替换');
      if (seen.has(key)) lineError(index,'同一配置项重复出现');
      seen.add(key);
      const suffix = this.suffixes.get(key);
      if (suffix) {
        if (!line.endsWith(suffix.token)) lineError(index,'请保留原有本地备注标记');
        // Validate the public fragment before restoring any hidden bytes.
        const item = assignments(line).known.get(key);
        if (!item?.suffix.endsWith(suffix.token)) lineError(index,'本地备注必须位于赋值之后');
        return line.slice(0,-suffix.token.length)+suffix.suffix;
      }
      if (line.includes('# [本地备注')) lineError(index,'未知备注标记');
      return line;
    });
    if (reserved !== this.protectedLines.length) lineError(source.length-1,'请保留全部受保护行');
    for (const key of this.publicKeys.keys()) if (!seen.has(key)) lineError(source.length-1,'缺少 '+key+'，请保留赋值行');
    const content = lines.join(this.newline);
    const file = assignments(content);
    const submitted = assignments(input);
    for (const key of this.publicKeys.keys()) {
      if (!file.known.has(key) || file.values[key]!==submitted.values[key]) invalidFormat();
    }
    return { content, ...file };
  }

  render(input:string, updates:Record<string,string>) {
    const lines = input.split(/\r?\n/);
    const {known} = assignments(input);
    for (const [key,value] of Object.entries(updates)) {
      const item = known.get(key);
      if (!item || !this.publicKeys.has(key)) invalidFormat();
      lines[item.index] = item.prefix+encode(value,item.quote)+item.suffix;
    }
    return lines.join('\n');
  }
}

// Match unchanged lines in order. Repeated identical lines have independent positions.
export function documentDiff(before:string, after:string) {
  const left = before.split('\n');
  const right = after.split('\n');
  const lines:ConfigLine[] = [];
  const positions = new Map<string,number[]>();
  for (let i=left.length-1;i>=0;i--) {
    const text = left[i]!;
    if (!positions.has(text)) positions.set(text,[]);
    positions.get(text)!.push(i);
  }
  let cursor=0;
  function removed(end:number) {
    while (cursor<end) {
      lines.push({kind:'remove',line:cursor+1,text:left[cursor]!});
      cursor++;
    }
  }
  for (const [index,text] of right.entries()) {
    const matches = positions.get(text);
    while (matches?.length && matches.at(-1)!<cursor) matches.pop();
    const next = matches?.pop();
    if (next===undefined) lines.push({kind:'add',line:index+1,text});
    else { removed(next); cursor=next+1; }
  }
  removed(left.length);
  return lines;
}
