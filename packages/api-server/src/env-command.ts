/*
 * The local CLI and authenticated console share this file transaction. Only declared
 * public values cross the read boundary. A revision points to a chain of public changes,
 * never to copies of the deployment file or local credentials.
 */
import { createHash, createHmac, randomUUID, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { open } from 'node:fs/promises';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import {
  assignments, documentDiff, encode, EnvironmentDocument, EnvironmentError, idPattern, invalidFormat, marker,
} from './env-document.ts';
export { EnvironmentError } from './env-document.ts';
import {
  controlIssue, type MediaObservation, type ConfigChange, type ConfigDraft, type ConfigField, type ConfigPlan,
  type ConfigDocument, type ConfigTest, type ConfigSnapshot, type ConfigVersion,
} from '@closechat/shared/admin';
import { validateIngressPaths } from '@closechat/shared/endpoints';
import { readListenerConfig, readOriginList, loginProxies } from './listener.ts';
import { envSections, type EnvEntry } from './config-schema.ts';
import { presentKeys, reconcileContent, replaceEnvFile } from './env-reconcile.ts';

const entries = envSections.flatMap(section => section.entries);
const runtime = entries.filter(entry => entry.runtime && !entry.secret);
const sourceKey = 'CLOSECHAT_MEDIA_DOWNLOAD_SOURCE';
const pairKey = 'CLOSECHAT_MEDIA_DOWNLOAD_PAIR';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier = (digest: string) => [digest.slice(0,8), digest.slice(8,12), digest.slice(12,16), digest.slice(16,20), digest.slice(20,32)].join('-');

export function runtimeValues(env: Record<string, string | undefined>) {
  const values: Record<string, string> = {};
  const issues: Record<string, string> = {};
  for (const entry of runtime) {
    const value = env[entry.key] ?? entry.value;
    const problem = controlIssue(entry.runtime!.control, value);
    if (problem) issues[entry.key] = problem;
    else values[entry.key] = value;
  }
  if (Number(values[pairKey]) > Number(values[sourceKey])) issues[pairKey] = '单账号限额不能超过来源限额';
  if (Object.keys(issues).length) throw new EnvironmentError('configuration_invalid', issues);
  return Object.freeze(values);
}

export function mediaPolicy(env: Record<string, string | undefined>) {
  const values = runtimeValues(env);
  return Object.freeze({
    mode: values.CLOSECHAT_MEDIA_DOWNLOAD_MODE as 'direct' | 'relay',
    multipart: values.CLOSECHAT_MEDIA_MULTIPART === '1',
    source: Number(values[sourceKey]), pair: Number(values[pairKey]),
  });
}

export function runtimeOverrides(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(runtime.filter(entry => !!env[entry.key]).map(entry => [entry.key, env[entry.key]!]));
}

const context = new AsyncLocalStorage<ReturnType<typeof mediaPolicy>>();
export const currentMediaPolicy = () => context.getStore();
export const multipartThreshold = 8 * 1024 * 1024;
export function useMultipart(bytes:number,capable:boolean) {
  return capable && (currentMediaPolicy()?.multipart ?? true) && bytes>multipartThreshold;
}
export function downloadPreference(fallback:'direct'|'relay') { return currentMediaPolicy()?.mode ?? fallback; }
export function runWithMediaPolicy<T>(policy:ReturnType<typeof mediaPolicy>,work:()=>T) {
  return context.run(policy,work);
}

/** Capture one immutable policy per request, including asynchronous admission and storage calls. */
export function mediaRuntime(root: string, inherited: NodeJS.ProcessEnv, initial: NodeJS.ProcessEnv, warn: () => void) {
  const external = runtimeOverrides(inherited);
  const file = join(root, '.env');
  let last = mediaPolicy(initial);
  let stamp = '';
  let sequence = 0;
  let published = 0;
  let failed = false;
  let version: string | null = null;
  const overridden = Object.keys(external).length > 0;
  function observation(): MediaObservation {
    return { version, state: failed ? 'retained' : !stamp ? 'idle' : overridden ? 'override' : 'file' };
  }
  async function acquire() {
    const ticket = ++sequence;
    try {
      const handle = await open(file, 'r');
      try {
        const stat = await handle.stat({ bigint: true });
        if (!stat.isFile() || stat.size > 1024n * 1024n) invalidFormat();
        const next = [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('/');
        if (next === stamp && !failed) return last;
        const { values: env, head } = assignments(await handle.readFile('utf8'));
        const after = await handle.stat({ bigint:true });
        if ([after.ino, after.mtimeNs, after.ctimeNs, after.size].join('/') !== next) invalidFormat();
        const policy = mediaPolicy({ ...env, ...external });
        if (published < ticket) {
          published = ticket;
          stamp = next;
          version = head;
          last = policy;
          failed = false;
        }
        return policy;
      } finally { await handle.close(); }
    } catch {
      if (ticket > published) {
        if (!failed) warn();
        failed = true;
        published = ticket;
      }
      return last;
    }
  }
  const run = async <T>(work: () => Promise<T>) => context.run(await acquire(), work);
  return Object.assign(run, { observation });
}

export function deploymentPermissions(input:unknown) {
  const draft = input as Partial<ConfigDraft> | null;
  return {
    credentials: Object.keys(draft?.replacements ?? {}).length > 0,
    restart: Object.keys(draft?.changes ?? {}).some(key=>!selected(key)?.runtime),
  };
}

function validateDraft(input: unknown, full: boolean): ConfigDraft {
  const bad = () => new EnvironmentError('configuration_invalid');
  const record = (value:unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!record(input)) throw bad();
  const { revision, changes, fill, replacements = {}, document } = input as ConfigDraft;
  if (Object.keys(input as object).some(key => !['revision','changes','fill','replacements','document'].includes(key)) ||
      document !== undefined && typeof document !== 'string' || typeof revision !== 'string' || typeof fill !== 'boolean' || !record(changes) || !record(replacements)) throw bad();
  for (const [part, secret] of [[changes,false],[replacements,true]] as const) {
    for (const [key,value] of Object.entries(part)) {
      const entry = entries.find(item => item.key === key);
      if (!entry || !!entry.secret !== secret || (!full && (!entry.runtime || secret)) ||
        !control(entry) || typeof value !== 'string') throw bad();
    }
  }
  return {revision,changes,fill,replacements,...(document===undefined?{}:{document})};
}

const defaults = Object.fromEntries(entries.map(entry=>[entry.key,entry.value]));
const control = (entry:EnvEntry) => entry.runtime?.control ?? entry.control;
const groupName = (header:string) => header.replace(/^# -+\s*|\s*-+$/g,'');
const selected = (key:string) => entries.find(item=>item.key===key);
const fieldModule = (entry:EnvEntry) => entry.runtime?.module ??
  groupName(envSections.find(section=>section.entries.includes(entry))!.header);

function display(entry:EnvEntry, value:string, full:boolean) {
  const spec = control(entry);
  if (entry.secret || !spec || controlIssue(spec,value)) return null;
  if (spec.kind === 'text') {
    if (!full) return null;
    if (spec.format === 'address' && !isIP(value)) return null;
    if (spec.format === 'list' && /[@?#]/.test(value)) return null;
  }
  return value;
}

function verify(env:Record<string,string>, changed:string[], existing:Record<string,string>): ConfigTest {
  const fields:Record<string,string> = {};
  const checks:ConfigTest['checks'] = [];
  const issue = (key:string, message:string) => { fields[key] ??= message; };
  function check(label:string, keys:string[], ok:string, run:()=>string|undefined) {
    const warning = run();
    const key = keys.find(key=>fields[key]);
    checks.push({label, keys, status:key?'error':warning?'warning':'pass',info:key?fields[key]!:warning ?? ok});
  }
  const all = entries.map(entry=>entry.key);
  for (const entry of entries) {
    const spec = control(entry);
    const key = entry.key;
    if (!spec || entry.secret && !changed.includes(key)) continue;
    const problem = controlIssue(spec, env[key]);
    if (problem) issue(key,problem);
    if (changed.includes(key) && !problem) {
      try { encode(env[key]!, ''); } catch { issue(key,'该值无法安全写入单行配置'); }
    }
  }
  check('媒体传输与限流',runtime.map(entry=>entry.key),'下载策略和限额有效',()=>{
    try { runtimeValues(env); }
    catch (error) {
      if (!(error instanceof EnvironmentError)) throw error;
      Object.assign(fields,error.fields);
    }
    return undefined;
  });
  check('监听与路由',all.filter(k=>/PORT$|HOST$|_PATH$|^NODE_ENV$/.test(k) && !k.startsWith('CLOSECHAT_DB_')),
    '开发和生产监听、入口路径互不冲突',()=>{
      for (const kind of ['chat','admin'] as const) for (const dev of [true,false]) {
        try { readListenerConfig(kind,dev,env); }
        catch { issue(kind==='chat'?'CLOSECHAT_HOST':'CLOSECHAT_ADMIN_HOST','请填写有效的监听 IP 和端口'); }
      }
      for (const prefix of ['CLOSECHAT_DEV_','CLOSECHAT_']) if (env[prefix+'HTTP_PORT']===env[prefix+'ADMIN_PORT'])
        issue(prefix+'ADMIN_PORT','管理端口与聊天端口不能相同');
      try { validateIngressPaths(env.CLOSECHAT_WS_PATH!,env.CLOSECHAT_ADMIN_PATH!); }
      catch { issue('CLOSECHAT_ADMIN_PATH','管理路径和实时路径不能重叠或占用保留路径'); }
      if (existing.NODE_ENV === 'production' && env.NODE_ENV !== 'production') issue('NODE_ENV','生产环境降级必须在部署端执行');
      return undefined;
    });
  check('入口与可信代理',all.filter(k=>/_PROX|_ORIGINS|_(PUBLIC|ADMIN)_URL$/.test(k)),'来源与代理范围有效',()=>{
    const seen = new Set<string>();
    for (const prefix of ['CLOSECHAT_PUBLIC','CLOSECHAT_ADMIN']) {
      const key = prefix+'_URL', list = prefix+'_ORIGINS';
      if (!env[key] && env.NODE_ENV !== 'production' && (!env[list] || env[list]==='self')) continue;
      try {
        const origins = readOriginList(env, key,list);
        if (origins.some(origin=>seen.has(origin))) issue(list,'管理和聊天入口不能使用相同来源');
        origins.forEach(origin=>seen.add(origin));
      } catch {
        issue(key,env[key]?.trim()?'请核对 HTTPS 主入口和允许来源，不含路径或凭据':'配置额外来源时，请先填写 HTTPS 主入口');
      }
    }
    try { loginProxies(env.CLOSECHAT_LOGIN_PROXY_IPS,env.CLOSECHAT_LOGIN_CLOUDFLARE_PROXIES,env.CLOSECHAT_LOGIN_XFF_PROXIES); }
    catch { issue('CLOSECHAT_LOGIN_PROXY_IPS','请核对代理 IP、网段和三类代理之间的重叠'); }
    return undefined;
  });
  check('数据库与传输保护',all.filter(k=>k.startsWith('CLOSECHAT_DB_')),'数据库标识和连接参数格式有效',()=>{
    const host = env.CLOSECHAT_DB_MYSQL_HOST!;
    if (!isIP(host) && !/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(host)) issue('CLOSECHAT_DB_MYSQL_HOST','请输入主机名或 IP');
    if (!env.CLOSECHAT_DB_MYSQL_USER) issue('CLOSECHAT_DB_MYSQL_USER','请填写连接账号');
    const db = env.CLOSECHAT_DB_MYSQL_DATABASE;
    if (db && (!/^[a-z][a-z0-9_]{0,62}$/.test(db) || db === 'cloud_notes')) issue('CLOSECHAT_DB_MYSQL_DATABASE','请核对数据库名');
    if (changed.includes('CLOSECHAT_DB_MYSQL_DATABASE') && !db) issue('CLOSECHAT_DB_MYSQL_DATABASE','不能清空数据库名称');
    if (changed.includes('CLOSECHAT_DB_MYSQL_HOST') && !changed.includes('CLOSECHAT_DB_MYSQL_PASSWORD'))
      issue('CLOSECHAT_DB_MYSQL_HOST','更换数据库主机需同时提交新口令');
    if (env.CLOSECHAT_DB_LAYOUT === 'separate' && changed.includes('CLOSECHAT_DB_LAYOUT') &&
        (!env.CLOSECHAT_KEY_DB_MYSQL_DATABASE || !env.CLOSECHAT_AUDIT_DB_MYSQL_DATABASE))
      issue('CLOSECHAT_DB_LAYOUT','请先在部署端准备独立密钥库和审计库参数');
    if (host && !['127.0.0.1','localhost','::1'].includes(host) && !env.CLOSECHAT_DB_MYSQL_SSL_CA_FILE) {
      if (env.CLOSECHAT_DB_MYSQL_TLS !== 'off') issue('CLOSECHAT_DB_MYSQL_TLS','远程 MySQL 需要在部署端配置 CA');
      else return '当前远程连接未校验证书，请在部署端核对';
    }
    return !db || !env.CLOSECHAT_DB_MYSQL_PASSWORD ? '文件未包含完整凭据，请核对独立注入和数据库名' : undefined;
  });
  check('Redis',all.filter(k=>k.startsWith('CLOSECHAT_REDIS_')),'连接地址和命名空间有效',()=>{
    if (!/^closechat:[a-zA-Z0-9:_-]{0,54}$/.test(env.CLOSECHAT_REDIS_PREFIX!)) issue('CLOSECHAT_REDIS_PREFIX','请使用 closechat: 开头的有效命名空间');
    try {
      const redis = new URL(env.CLOSECHAT_REDIS_URL!);
      if (!['redis:','rediss:'].includes(redis.protocol) || !redis.hostname || !/^\/?\d*$/.test(redis.pathname)) throw Error();
    } catch { issue('CLOSECHAT_REDIS_URL','请填写有效的 Redis 连接地址'); }
    return undefined;
  });
  check('媒体存储',all.filter(k=>k.includes('_S3_')||k.endsWith('DATA_ROOT')),'目录及存储字段组合有效',()=>{
    if (env.CLOSECHAT_DATA_ROOT?.split(/[\\/]/).includes('..')) issue('CLOSECHAT_DATA_ROOT','请使用完整目录或项目内相对路径');
    const bucket = env.CLOSECHAT_S3_BUCKET;
    const enabled = !!(bucket || env.CLOSECHAT_S3_ACCESS_KEY || env.CLOSECHAT_S3_SECRET_KEY);
    if (enabled) {
      if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) issue('CLOSECHAT_S3_BUCKET','缺少有效桶名');
      if (!/^[a-z0-9-]{1,63}$/.test(env.CLOSECHAT_S3_REGION!)) issue('CLOSECHAT_S3_REGION','请填写有效区域');
      if (!env.CLOSECHAT_S3_ACCESS_KEY || !env.CLOSECHAT_S3_SECRET_KEY) issue('CLOSECHAT_S3_ACCESS_KEY','需要同时配置两项凭据');
      if (changed.includes('CLOSECHAT_S3_ENDPOINT') && !['CLOSECHAT_S3_ACCESS_KEY','CLOSECHAT_S3_SECRET_KEY'].every(k=>changed.includes(k)))
        issue('CLOSECHAT_S3_ENDPOINT','切换源站需同时提交配套凭据');
    }
    if (enabled || env.CLOSECHAT_S3_ENDPOINT) {
      try {
        const endpoint = new URL(env.CLOSECHAT_S3_ENDPOINT!);
        if (endpoint.pathname !== '/' || endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(endpoint.hostname))) throw Error();
      } catch { issue('CLOSECHAT_S3_ENDPOINT','源站只填写 HTTPS 地址，本机回环可使用 HTTP'); }
    }
    return changed.some(k=>['CLOSECHAT_S3_ENDPOINT','CLOSECHAT_S3_BUCKET','CLOSECHAT_DATA_ROOT'].includes(k))
      ? '切换存储前请确认旧文件和历史桶仍可读取' : undefined;
  });
  return {checks,fields,valid:!Object.keys(fields).length};
}


export class EnvironmentCommand {
  private readonly path: string;
  private readonly versions: string;
  private readonly external: Record<string, string>;
  private readonly canFill: boolean;

  private readonly targetKey: Buffer;
  private readonly overrides: Set<string>;

  constructor(root: string, inherited: NodeJS.ProcessEnv, targetKey: Buffer = randomBytes(32)) {
    this.targetKey = targetKey;
    this.overrides = new Set(entries.filter(entry=>!!inherited[entry.key]).map(entry=>entry.key));
    this.path = join(root, '.env');
    this.versions = join(root, '.local', 'config-versions');
    this.external = runtimeOverrides(inherited);
    this.canFill = inherited.CLOSECHAT_ENV_RECONCILE !== '0';
  }

  private historyDirectory(create: boolean) {
    for (const directory of [dirname(this.versions),this.versions]) {
      if (create) {
        try { mkdirSync(directory,{mode:0o700}); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      if (!lstatSync(directory).isDirectory()) invalidFormat();
    }
  }

  private read(full:boolean) {
    const stat = lstatSync(this.path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1024n * 1024n) invalidFormat();
    const content = readFileSync(this.path, 'utf8');
    const { values, known, head } = assignments(content);
    const { commented } = presentKeys(content);
    const fields: ConfigField[] = envSections.flatMap(section => section.entries.map((entry): ConfigField => {
      const key = entry.key;
      const state = known.has(key) ? values[key] ? 'present' : 'empty' : commented.has(key) ? 'commented' : 'missing';
      const source = this.overrides.has(key) ? 'external' : known.has(key) ? 'file' : 'default';
      return {
        key, title: entry.title ?? key, group: groupName(section.header),
        description: entry.runtime?.description ?? entry.comments.map(line => line.replace(/^#\s*/, '')).join(' '),
        state, source, policy: entry.secret ? 'secret' : entry.runtime ? 'runtime' : 'bootstrap',
        control: control(entry) ?? {kind:'readonly'},
        module: fieldModule(entry),
        value: display(entry, this.external[key] ?? values[key] ?? entry.value, full),
        fallback: display(entry, entry.value, full),
        ...(full && key==='CLOSECHAT_REDIS_URL' && (this.external[key] ?? values[key] ?? entry.value)===entry.value
          ? {defaultConnection:true as const} : {}),
        line: known.has(key) ? known.get(key)!.index+1 : null,
        editable: !!control(entry) && (full || !!entry.runtime) && state !== 'commented'
          && !(source === 'external' && (entry.runtime || entry.secret)),
      };
    }));
    // Only public data and file identity enter the browser's concurrency token.
    const revision = hash([head, String(stat.ino), String(stat.mtimeNs), String(stat.ctimeNs), fields.map(field=>[field.key,field.state,field.source,field.line,field.policy === 'runtime' ? field.value : null])]);
    return { revision, fields, content, known, values, head };
  }

  snapshot(full = false): ConfigSnapshot {
    const { revision, fields, head, content } = this.read(full);
    const document = new EnvironmentDocument(content,fields,full).text;
    const history: ConfigVersion[] = [];
    let id = head;
    let incompleteHistory = false;
    while (id && history.length < 20) {
      try {
        if (!idPattern.test(id) || history.some(version => version.id === id)) invalidFormat();
        if (!history.length) this.historyDirectory(false);
        const file = join(this.versions, id + '.json');
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > 64 * 1024) invalidFormat();
        const record = JSON.parse(readFileSync(file, 'utf8')) as ConfigVersion & { parent: string | null };
        if (record.id !== id || !Number.isSafeInteger(record.at) || typeof record.author !== 'string'
          || !(record.author === 'cli' || idPattern.test(record.author)) || !Array.isArray(record.added) || !Array.isArray(record.changes)
          || !(record.parent === null || typeof record.parent === 'string' && idPattern.test(record.parent))
          || !record.added.every(key => entries.some(entry => entry.key === key))) invalidFormat();
        const changes = record.changes.flatMap(({ key, before, after }) => {
          const entry = selected(key);
          if (!entry || entry.secret || display(entry,before,true) === null || display(entry,after,true) === null) invalidFormat();
          return full || entry.runtime ? [{ key, before, after, module: fieldModule(entry) }] : [];
        });
        const replaced = record.replaced ?? [];
        const restart = record.restart ?? [];
        if (!Array.isArray(replaced) || !Array.isArray(restart) || !replaced.every(key=>selected(key)?.secret)
          || !restart.every(key=>selected(key) && !selected(key)?.runtime)) invalidFormat();
        history.push({ id, lines:Number.isSafeInteger(record.lines)?record.lines:0, at: record.at, author: record.author, changes, added: record.added, replaced, restart });
        id = record.parent;
      } catch { incompleteHistory = true; break; }
    }
    return { revision, fields, document, history, incompleteHistory, canFill: this.canFill };
  }

  private stage(input: unknown, full:boolean, testing=false) {
    const draft = validateDraft(input,full);
    const current = this.read(full);
    if (draft.revision !== current.revision) throw new EnvironmentError('configuration_stale');
    if (draft.fill && !this.canFill) throw new EnvironmentError('configuration_locked');
    const repair = draft.fill ? reconcileContent(current.content)
      : { content: current.content, added: [], commentsUpdated: false };
    const original = assignments(repair.content);
    for (const [key, value] of Object.entries(current.values)) if (original.values[key] !== value) invalidFormat();
    const document = new EnvironmentDocument(repair.content,current.fields,full);
    const source = draft.document?.replace(/\r\n/g,'\n') ?? document.text;
    const restored = draft.document === undefined ? {...original,content:repair.content} : document.restore(source);
    const {known,values} = restored;
    if (known.size !== original.known.size) invalidFormat();
    const fileChanges:Record<string,string> = {};
    for (const key of original.known.keys()) {
      if (!known.has(key)) invalidFormat();
      if (values[key] === original.values[key]) continue;
      const entry = selected(key);
      if (!entry || entry.secret || (!full && !entry.runtime) || values[key] === undefined) invalidFormat();
      fileChanges[key] = values[key]!;
    }
    const edits = {...fileChanges,...draft.changes};
    const changes: ConfigChange[] = [];
    const replacements: Record<string,string> = {};
    const existing:Record<string,string> = {...defaults,...this.external};
    for (const [key,value] of Object.entries(original.values)) {
      if (value === undefined) invalidFormat();
      existing[key] = this.external[key] ?? value;
    }
    const candidate = { ...existing, ...edits, ...draft.replacements };
    const changed: string[] = [];
    for (const field of current.fields) {
      const key = field.key;
      if (!Object.hasOwn(edits,key) && !Object.hasOwn(draft.replacements ?? {},key)) continue;
      if (!field.editable) throw new EnvironmentError('configuration_locked',{[key]:'该配置由部署端管理'});
      if (!known.has(key)) throw new EnvironmentError('configuration_invalid',{[key]:'先勾选补齐缺失项'});
      const after = candidate[key]!;
      if (field.policy === 'secret') replacements[key] = after;
      else {
        if (field.value === null) throw new EnvironmentError('configuration_locked',{[key]:'原值格式异常，请先在部署端核对'});
        if (field.value === after) continue;
        changes.push({key,before:field.value,after,module:field.module});
      }
      changed.push(key);
    }
    const report = verify(candidate,changed,existing);
    // Unrelated pre-existing deployment issues are diagnostic only for a runtime-only change.
    if ((draft.fill || changed.length) && !changed.some(key=>!selected(key)?.runtime)) {
      for (const check of report.checks) if (check.status === 'error' && !check.keys.some(key=>selected(key)?.runtime)) {
        check.status = 'warning';
        for (const key of check.keys) delete report.fields[key];
      }
      report.valid = Object.keys(report.fields).length === 0;
    }
    const { added, commentsUpdated } = repair;
    const replaced = Object.keys(replacements);
    const restart = [...new Set([...changed,...added].filter(key=>!selected(key)?.runtime))];
    const signature = replaced.length ? createHmac('sha256',this.targetKey)
      .update('configuration.apply:').update(JSON.stringify([current.revision,replacements])).digest('hex') : null;
    const before = draft.fill ? new EnvironmentDocument(current.content,current.fields,full).text : document.text;
    const overlay = Object.fromEntries(Object.entries(draft.changes).filter(([key,value])=>values[key]!==value));
    const rendered = report.valid ? document.render(source,overlay) : document.text;
    const diff = documentDiff(before,rendered);
    const target = identifier(hash([current.revision,changes,added,commentsUpdated,draft.fill,signature,hash(diff)]));
    const plan: ConfigPlan = { target, changes, added, commentsUpdated, replaced, restart, diff };
    const editor = { document:rendered, changes:Object.fromEntries(changes.map(change=>[change.key,change.after])),
      added, commentsUpdated, diff, report };
    if (!report.valid) {
      if (!testing) throw new EnvironmentError('configuration_invalid',report.fields);
      return { current, content:current.content, plan, report, editor };
    }
    const newline = current.content.includes('\r\n') ? '\r\n' : '\n';
    const lines = restored.content.split(/\r?\n/);
    for (const key of [...Object.keys(draft.changes),...replaced]) {
      const line = known.get(key)!;
      if (candidate[key] !== values[key]) lines[line.index] = line.prefix + encode(candidate[key]!,line.quote) + line.suffix;
    }
    const content = lines.join(newline);
    if (!testing && !replaced.length && current.content === content) throw new EnvironmentError('configuration_empty');
    const parsed = assignments(content).values;
    for (const key of original.known.keys()) {
      const expected = Object.hasOwn(edits,key) || replaced.includes(key) ? candidate[key] : original.values[key];
      if (parsed[key] !== expected) invalidFormat();
    }
    if (Buffer.byteLength(content)+80 > 1024*1024) invalidFormat();
    report.checks.push({label:'文件回读',keys:changed,status:'pass',info:'候选内容已重新解析，未修改其他键值'});
    return { current, content, plan, report, editor };
  }

  document(input:unknown,full=false):ConfigDocument { return this.stage(input,full,true).editor; }

  trial(input:unknown, full=false) {
    const {report,content} = this.stage(input,full,true);
    const policy = report.valid ? mediaPolicy({...assignments(content).values,...this.external}) : null;
    return {report,policy};
  }

  test(input:unknown, full=false): ConfigTest { return this.stage(input,full,true).report; }

  preview(input: unknown, full=false): ConfigPlan { return this.stage(input,full).plan; }

  // Only the local installer consumes the validated candidate. Never serialize its credentials.
  installationValues(input:unknown, target:string) {
    const {plan,content} = this.stage(input,true);
    if (plan.target!==target) throw new EnvironmentError('configuration_stale');
    return assignments(content).values;
  }

  apply(input: unknown, target: string, author: string, full=false): ConfigVersion {
    const { current, content, plan } = this.stage(input,full);
    if (plan.target !== target) throw new EnvironmentError('configuration_stale');
    if (author !== 'cli' && !idPattern.test(author)) invalidFormat();
    const id = randomUUID();
    const version = { id, author, lines:plan.diff.length, at: Date.now(), changes: plan.changes, added: plan.added, replaced:plan.replaced, restart:plan.restart };
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    const published = current.head ? content.replace(new RegExp('^' + marker + current.head + '$', 'm'), marker + id)
      : content + (content.endsWith('\n') ? '' : newline) + marker + id + newline;
    if (Buffer.byteLength(published) > 1024 * 1024 || assignments(published).head !== id) invalidFormat();
    try {
      replaceEnvFile(this.path, current.content, published, () => {
        this.historyDirectory(true);
        writeFileSync(join(this.versions, id + '.json'), JSON.stringify({ ...version, parent: current.head }),
          { flag: 'wx', mode: 0o600, flush: true });
      });
    } catch (error) {
      if ((error as Error).message === 'env_conflict') throw new EnvironmentError('configuration_stale');
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new EnvironmentError('configuration_locked');
      throw error;
    }
    return version;
  }
}
