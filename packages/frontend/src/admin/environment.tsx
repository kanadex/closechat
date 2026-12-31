/*
 * Both controls and the file editor submit a single versioned draft.
 * The server restores protected lines and parses the candidate. Only a fresh server preview can authorize a publication.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button, Checkbox, DrawerHeader, DrawerHeaderTitle, DrawerBody, DrawerFooter, OverlayDrawer, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Input,
  Field, Spinner, Switch, Text, Textarea, Tooltip, makeStyles, tokens,
} from '@fluentui/react-components';
import { ArrowClockwiseRegular, CodeRegular, DismissRegular, BeakerRegular, SaveRegular, HistoryRegular, SearchRegular } from '@fluentui/react-icons';
import {
  can, controlIssue, type AdminActor, type ConfigDraft, type ConfigField, type ConfigPlan,
  type ConfigDocument, type ConfigTest, type ConfigSnapshot, type ConfigVersion, type InstallationFields,
} from '@closechat/shared/admin';
import { PageTransition } from '../motion.tsx';
import { AuthLayout, CredentialInput, ErrorState, EmptyState, FormError, PageHeader, SettingRow, SettingsBody, SettingsGroup, ThemeToggle } from '../ui.tsx';
import { AppDisclosure, AppDialog, ChoiceMenu, pendingAccentStyle, useDialogContent } from '../surface-motion.tsx';
import { useAppToast } from '../feedback.tsx';
import { formatDateTime } from '../format.ts';
import { AdminError, adminApi } from './admin-api.ts';
import { useActionToken } from './reauth.tsx';

const useStyles = makeStyles({
  drawer: { maxWidth:'100vw', overflowWrap:'anywhere',
    '& label': { display:'grid', flex:'1 1 150px', gap:'6px' },
    '& button': { maxWidth:'100%', overflowWrap:'anywhere' } },
  frame: { display:'flex', position:'relative', minHeight:0, flexGrow:1, flexDirection:'column' },
  body: { maxWidth:'1250px', paddingInlineEnd:'90px', paddingBottom:'88px',
    '@media (max-width: 760px)': { paddingInlineEnd:'12px', paddingInlineStart:'12px', paddingBottom:'112px' } },
  line: { display:'flex', alignItems:'center', flexWrap:'wrap', gap:'10px', minWidth:0,
    '& > *': { minWidth:0, maxWidth:'100%' } },
  search: { flex:'1 1 240px', maxWidth:'480px', '& input': { minWidth:0 } },
  layout: { display:'grid', gridTemplateColumns:'164px minmax(0,1fr)', gap:'26px', alignItems:'start',
    '@media (max-width: 1050px)': { gridTemplateColumns:'minmax(0,1fr)', gap:'16px' } },
  sections: { position:'sticky', top:0, display:'flex', flexDirection:'column', gap:'4px',
    '& button': { justifyContent:'space-between', padding:'10px 12px', fontWeight:tokens.fontWeightRegular,
      borderLeft:'3px solid transparent', transitionProperty:'background-color, border-color', transitionDuration:'160ms' },
    '& button[aria-pressed="true"]': { fontWeight:tokens.fontWeightSemibold, color:tokens.colorBrandForeground1,
      borderLeftColor:tokens.colorBrandStroke1, backgroundColor:tokens.colorNeutralBackground1Selected },
    '@media (max-width: 1050px)': { position:'static', display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(128px,1fr))' } },
  stack: { display:'flex', flexDirection:'column', gap:'20px', minWidth:0, overflowWrap:'anywhere',
    '& [data-setting-row]': { display:'grid', gridTemplateColumns:'minmax(0,1fr) 44%', paddingBlock:'16px',
      '& > div': { justifyContent:'start', width:'100%' },
      '& [data-choice-trigger]': { width:'100%' },
      '@container setting-group (max-width: 550px)': { gridTemplateColumns:'minmax(0,1fr)' } } },
  hint: { color:tokens.colorNeutralForeground3, overflowWrap:'anywhere' },
  key: { display:'block', fontFamily:tokens.fontFamilyMonospace, overflowWrap:'anywhere' },
  issue: { color:tokens.colorPaletteRedForeground1, display:'block' },
  input: { width:'100%', minWidth:0, '& input': { minWidth:0 }, '& textarea': { minWidth:0,resize:'vertical' } },
  actions: { position:'absolute', zIndex:2, right:'24px', bottom:'max(20px,env(safe-area-inset-bottom))',
    display:'flex', alignItems:'center', gap:'14px', flexDirection:'column',
    '& button': { width:'46px', minWidth:'46px', height:'46px', boxShadow:tokens.shadow8 },
    '@media (max-width: 760px)': { right:'14px', flexDirection:'row', gap:'10px' } },
  editor: { display:'flex', minHeight:0, height:'max(180px,60dvh)', overflow:'hidden',
    backgroundColor:tokens.colorNeutralBackground2, borderRadius:tokens.borderRadiusMedium,
    border:'1px solid '+tokens.colorNeutralStroke2,
    ':focus-within': { outline:'1px solid '+tokens.colorBrandStroke1 },
    '& textarea, & pre': { boxSizing:'border-box', margin:0, padding:'12px', fontFamily:tokens.fontFamilyMonospace,
      fontSize:'13px', lineHeight:'22px', whiteSpace:'pre', color:tokens.colorNeutralForeground1 },
    '& pre': { textAlign:'end', overflow:'hidden', userSelect:'none', color:tokens.colorNeutralForeground3,
      borderRight:'1px solid '+tokens.colorNeutralStroke2 },
    '& textarea': { resize:'none', flexGrow:1, minWidth:0, outlineStyle:'none', backgroundColor:'transparent', border:'none' } },
  dialog: { width:'min(750px,94vw)', maxWidth:'94vw' },
  full: { width:'96vw',maxWidth:'96vw',maxHeight:'96dvh', padding:'min(24px,4vw)' },
  changes: { display:'grid', gap:'10px', marginBlock:'12px', overflowWrap:'anywhere',
    '& code': { fontSize:tokens.fontSizeBase200, display:'block', color:tokens.colorNeutralForeground3 } },
  report: { display:'grid', gap:'6px', paddingBlock:'12px', borderBottom:'1px solid '+tokens.colorNeutralStroke2 },
});

const policies = { runtime:'热更新', bootstrap:'重启生效', secret:'替换后重启' };
const states = { missing:'缺失', present:'已填写', empty:'空值', commented:'已注释' };
type Dialog = { kind:'lines'; original:string } | {kind:'repair';file:ConfigDocument} | { kind:'discard' }
  | { kind:'preview'; plan:ConfigPlan; draft:ConfigDraft; report:ConfigTest };
export interface ConfigSession { saved: ConfigDraft | null }
const category = (field:ConfigField) => field.policy === 'runtime' ? '媒体策略'
  : field.group === '运行时' ? '服务入口' : field.group;
const editable = (field:ConfigField) => field.editable && field.policy !== 'secret' && field.value !== null;

function FieldRow({ field, value, error, update, write }: {
  field:ConfigField; value:string; error:string|undefined; update:(value:string)=>void; write:boolean;
}) {
  const styles = useStyles();
  const { key, title, control, policy } = field;
  const disabled = !write || !(policy === 'secret' ? field.editable && window.isSecureContext : editable(field));
  const long = field.description.length > 68;
  const hint = <><span className={styles.key}>{key}</span>
    {field.description && (long
      ? <AppDisclosure title={field.description.slice(0,58)+'…'}>{field.description}</AppDisclosure>
      : <span>{field.description}<br/></span>)}
    {policies[policy]}{field.line !== null && '，第 '+field.line+' 行'}
    {(field.state !== 'present' || policy === 'secret') && '，'+states[field.state]}
    {field.source === 'external' && '，管理进程有外部覆盖'}
    {field.fallback && '，默认 '+field.fallback}
    {control.kind === 'integer' && '，范围 '+control.min+'–'+control.max}
    {policy === 'secret' && write && !window.isSecureContext && <span className={styles.issue}>请通过 HTTPS 替换凭据</span>}
    {error && <span role="alert" className={styles.issue}>{error}</span>}
  </>;
  return <SettingRow name={key} title={title} hint={hint}>
    {control.kind === 'password' ? disabled ? <Text className={styles.hint}>仅限根管理员在安全连接中替换</Text> :
        <Input type="password" className={styles.input} placeholder="填写新凭据，留空保留原值" value={value} aria-label={title}
          autoComplete="new-password" maxLength={4096} aria-invalid={!!error} onChange={(_,data)=>update(data.value)}/>
      : field.value === null ? <Text className={styles.hint}>部署端管理</Text>
      : control.kind === 'select' ? <ChoiceMenu label={title} value={value} disabled={disabled} options={control.options} onChange={update}/>
      : control.kind === 'switch' ? <Switch aria-label={title} checked={value === '1'} disabled={disabled}
          onChange={(_,data) => update(data.checked ? '1' : '0')}/>
      : control.kind === 'text' && control.format === 'list' ?
        <Textarea aria-label={title} value={value.split(',').join('\n')} className={styles.input} rows={3}
          disabled={disabled} aria-invalid={!!error} placeholder="每行一项，也可以使用逗号分隔" spellCheck={false}
          onChange={(_,data)=>update(data.value.replace(/\r?\n/g,','))}/>
      : <Input aria-label={title} className={styles.input} inputMode={control.kind==='integer'?'numeric':'text'} autoComplete="off"
          disabled={disabled} value={value} maxLength={control.kind==='text'?control.max:12} aria-invalid={!!error}
          placeholder={field.fallback || '未填写'} onChange={(_,data) => update(data.value)}/>}
  </SettingRow>;
}

function Changes({ data }: {data:Pick<ConfigPlan,'changes'|'added'|'replaced'|'restart'>}) {
  const styles = useStyles();
  return <div className={styles.changes}>
    {data.changes.map(change => <div key={change.key}>
      <code>{change.key}</code><Text weight="semibold">{change.before || '空值'} → {change.after || '空值'}</Text>　{change.module}
    </div>)}
    {data.replaced.map(key=><div key={key}><code>{key}</code>替换凭据，不保留可回退副本</div>)}
    {data.added.length > 0 && <div>按模板补齐 {data.added.length} 项
      {data.added.map(key => <code key={key}>{key}</code>)}
    </div>}
    {data.restart.length > 0 && <div>请在部署端重启相关服务并核对外部覆盖
      {data.restart.map(key=><code key={key}>{key}</code>)}
    </div>}
  </div>;
}

function FileChanges({lines}:{lines:ConfigPlan['diff']}) {
  if (!lines.length) return <Text size={200}>普通配置行与文件一致</Text>;
  return <pre aria-label="文件行差异" style={{overflow:'auto',maxHeight:'40dvh',padding:'12px',background:tokens.colorNeutralBackground2}}>
    {lines.map(item=><div key={item.kind+item.line}
      style={{color:item.kind==='add'?tokens.colorPaletteGreenForeground1:tokens.colorPaletteRedForeground1}}>
      {item.kind==='add'?'+ ':'− '}{String(item.line).padStart(4)}　{item.text}
    </div>)}
  </pre>;
}

export function InstallationPage() {
  const styles = useStyles();
  const toast = useAppToast();
  const [key,setKey] = useState('');
  const [form,setForm] = useState<InstallationFields>();
  const [draft,setDraft] = useState<ConfigDraft>();
  const [preview,setPreview] = useState<ConfigPlan>();
  const [errors,setErrors] = useState<Record<string,string>>({});
  const [busy,setBusy] = useState(false);
  const [saved,setSaved] = useState(false);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setErrors({});
    try {
      if (!draft) {
        const fields = await adminApi.setupFields(key);
        setForm(fields);
        setDraft({revision:fields.revision,changes:fields.proposed,fill:false});
      } else if (!preview) {
        setPreview(await adminApi.setupPreview(key,draft));
      } else {
        await adminApi.setupApply(key,draft,preview.target);
        setKey('');
        setDraft(undefined);
        setSaved(true);
      }
    } catch (error) {
      if (error instanceof AdminError) setErrors(error.fields);
      if (!(error instanceof AdminError) || !Object.keys(error.fields).length)
        toast.error('首次配置未完成',error instanceof AdminError ? error.message : '请返回安装终端核对状态。');
      else toast.error('请核对标出的配置项','修改后重新预览。');
      setPreview(undefined);
    } finally { setBusy(false); }
  }
  if (saved) return <AuthLayout title="配置已保存" subtitle={form?.sandbox?'试装完成，可以关闭此窗口。':'接下来，请在服务器上运行 clct setup --finish。'}>
    <Text>{form?.sandbox?'测试配置保存在试装目录中。运行 pnpm cli status 查看实例。':
      '启动管理服务后，使用终端显示的初始化令牌创建根管理员并绑定验证器。'}</Text>
  </AuthLayout>;
  if (!form || !draft) return <AuthLayout title="欢迎使用 CloseChat" subtitle="请输入安装时显示的配置密钥，开始设置你的服务器。">
    <form onSubmit={event=>{event.preventDefault();void submit();}}>
      <Field label="配置密钥" required>
        <CredentialInput value={key} autoComplete="off" onChange={(_,data)=>setKey(data.value.trim())}/>
      </Field>
      <Button type="submit" appearance="primary" disabled={!key || busy}>{busy?'正在验证':'继续'}</Button>
    </form>
  </AuthLayout>;
  function update(field:ConfigField,value:string) {
    if (!draft) return;
    const slot = field.policy==='secret'?'replacements':'changes';
    const values = {...draft[slot]};
    if (value===field.value || (slot==='replacements' && !value)) delete values[field.key];
    else values[field.key] = value;
    setDraft({...draft,[slot]:values});
    setErrors(previous=>({...previous,[field.key]:''}));
  }
  return <div className={styles.frame}>
    <PageHeader title="首次部署" actions={<ThemeToggle/>}/>
    <SettingsBody>
      {preview ? <SettingsGroup title="确认保存">
        <Text>{form.sandbox?'配置将保存到试装目录。保存后本页关闭，不会连接数据库。':
          '保存后，本页和配置密钥将失效。你可以在终端查看建表计划。'}</Text>
        <Changes data={preview}/>
      </SettingsGroup> : <div className={styles.stack}>
        <Text>分别填写聊天和管理面板的 HTTPS 地址。请使用两个不同的域名或端口，省略路径。</Text>
        <Text>可先保存入口，稍后在服务器补齐数据库连接。Redis 留空则沿用本机默认连接。</Text>
        {[...new Set(form.fields.map(category))].map(group=><SettingsGroup title={group} key={group} rows>
          {form.fields.filter(field=>category(field)===group).map(field=>
            <FieldRow key={field.key} field={field} error={errors[field.key]} write={!busy}
              value={draft.replacements?.[field.key]??draft.changes[field.key]??field.value??''}
              update={value=>update(field,value)}/>)}
        </SettingsGroup>)}
      </div>}
      <div className={styles.line}>
        {preview && <Button disabled={busy} onClick={()=>setPreview(undefined)}>返回修改</Button>}
        <Button appearance="primary" disabled={busy} onClick={()=>void submit()}>
          {busy?'正在处理':preview?'保存并关闭':'预览配置'}
        </Button>
      </div>
    </SettingsBody>
  </div>;
}

export function EnvironmentPage({actor, session}: {actor:AdminActor; session:ConfigSession}) {
  const styles = useStyles();
  const toast = useAppToast();
  const proof = useActionToken(actor);
  const write = actor.is_root || can(actor.role,'configuration.write');
  const [snapshot,setSnapshot] = useState<ConfigSnapshot|null>(null);
  const [draft,setDraft] = useState<ConfigDraft|null>(session.saved);
  const [problem,setProblem] = useState('');
  const [details,setDetails] = useState<Record<string,string>>({});
  const [section,setSection] = useState<string>('媒体策略');
  const [query,setQuery] = useState('');
  const [busy,setBusy] = useState(false);
  const [dialog,setDialog] = useState<Dialog|null>(null);
  const {content,onExited} = useDialogContent(dialog);
  const [lines,setLines] = useState('');
  const [issue,setIssue] = useState('');
  const [test,setTest]=useState<ConfigTest|null>(null);
  const [size,setSize]=useState('12');
  const [times,setTimes]=useState('3');
  const gutter = useRef<HTMLPreElement>(null);
  const [replacements,setReplacements] = useState<Record<string,string>>({});
  const generation = useRef(0);
  const load = useCallback(async () => {
    const id = ++generation.current;
    setProblem(''); setDetails({}); setBusy(true);
    try {
      const next = await adminApi.environment();
      if (id !== generation.current) return;
      setSnapshot(next);
      setDraft(session.saved ?? { revision:next.revision, changes:{}, fill:false });
    } catch (error) {
      if (id === generation.current) setProblem(error instanceof Error ? error.message : '读取配置失败');
    } finally { if (id === generation.current) setBusy(false); }
  }, [session]);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  const count = Object.keys(draft?.changes ?? {}).length + Object.keys(replacements).length;
  const dirty = count > 0 || !!draft?.fill || !!draft?.document;
  const stale = draft?.revision !== snapshot?.revision;
  useEffect(()=>{
    function leave(event:BeforeUnloadEvent) { event.preventDefault(); event.returnValue=true; }
    if (dirty) window.addEventListener('beforeunload',leave);
    return ()=>window.removeEventListener('beforeunload',leave);
  },[dirty]);
  const reset = () => {
    session.saved = null;
    setDialog(null); setDraft(null); setSnapshot(null); setReplacements({});
    void load();
  };
  function change(changes:Record<string,string>, fill=!!draft?.fill) {
    if (!draft || !snapshot) return;
    const next = { ...draft, changes, fill };
    setProblem(''); setDetails({}); setDraft(next);
    session.saved = fill || next.document || Object.keys(changes).length ? next : null;
  }
  function update(field:ConfigField,value:string) {
    const changes = { ...draft?.changes };
    if (field.policy === 'secret') {
      const next = {...replacements};
      if (value) next[field.key]=value;
      else delete next[field.key];
      setReplacements(next);
    } else if (value === field.value && !draft?.document) delete changes[field.key];
    else changes[field.key] = value;
    change(changes,!!draft?.fill || !!snapshot?.canFill && field.state==='missing' && value!==field.value);
  }
  const header = <PageHeader title="环境配置" actions={<>
    <Button appearance="subtle" icon={<HistoryRegular/>} aria-label="版本历史" title="版本历史" onClick={()=>{setQuery('');setSection('历史记录');}}/>
    <Button appearance="subtle" icon={<ArrowClockwiseRegular/>} aria-label="重新读取" title="重新读取" disabled={busy}
      onClick={() => dirty ? setDialog({kind:'discard'}) : reset()}/>
  </>}/>;
  if (!snapshot || !draft) return <>{header}<SettingsBody loading={busy}>
    {problem && <ErrorState message={problem} onRetry={() => void load()}/>}
  </SettingsBody></>;
  const {fields,history,canFill} = snapshot;
  const missing = fields.filter(field => field.state === 'missing');
  const linesValue = (field:ConfigField) => replacements[field.key] ?? draft.changes[field.key] ?? field.value ?? '';
  const submission = {...draft, replacements};
  const problems = Object.fromEntries(fields.filter(field=>Object.hasOwn(draft.changes,field.key) || Object.hasOwn(replacements,field.key))
    .map(field => [field.key,controlIssue(field.control,linesValue(field))]));
  const needsFill = missing.some(field => Object.hasOwn(draft.changes,field.key) || Object.hasOwn(replacements,field.key));
  const blocked = !write || busy || stale || needsFill && !draft.fill;
  const term = query.trim().toLowerCase();
  const matches = fields.filter(field => [field.key,field.title,field.module,field.group,field.description].join(' ').toLowerCase().includes(term));
  const categories = [...new Set(['媒体策略',...fields.map(category),'历史记录'])];
  const visible = matches.filter(field => term || category(field) === section);
  const groups = Array.from(new Set(visible.map(field => field.group)));
  const handleError = (error:unknown) => {
    setProblem(error instanceof Error ? error.message : '操作未完成');
    if (error instanceof AdminError) setDetails(error.fields);
  };
  async function fileRequest(intent:'open'|'repair'|'accept') {
    if (!draft || !snapshot || busy || stale) return;
    const id=generation.current;
    setBusy(true); setIssue(''); setProblem('');
    try {
      const input = intent==='repair' ? {revision:draft.revision,fill:true,changes:{}}
        : intent==='accept' ? {...submission,document:lines,changes:{}} : submission;
      const file = await adminApi.environmentDocument(input);
      if (id!==generation.current) return;
      if (intent==='repair') { setDialog({kind:'repair',file}); return; }
      if (!file.report.valid) {
        if (intent==='accept') setIssue(Object.entries(file.report.fields).map(([key,value])=>key+' '+value).join('，'));
        else setTest(file.report);
        return;
      }
      if (intent==='open') {
        setLines(file.document);
        setDialog({kind:'lines',original:file.document});
        return;
      }
      const first = fields.find(field=>file.changes[field.key]!==draft.changes[field.key]);
      if (first) setSection(category(first));
      const next:ConfigDraft = {revision:draft.revision,fill:draft.fill,changes:file.changes};
      if (file.diff.length) next.document=file.document;
      setDraft(next); session.saved=next.fill || next.document ? next : null;
      setQuery('');setDialog(null);setDetails({});
    } catch (error) {
      if (intent==='accept') setIssue(error instanceof AdminError ? Object.values(error.fields).join('，') || error.message : '未能检查文件');
      else handleError(error);
    } finally { setBusy(false); }
  }
  const [sampleBytes,sampleRequests]=[Number(size)*1024*1024,Number(times)];
  const sampleValid = Number.isSafeInteger(sampleBytes) && sampleBytes>=1048576 && sampleBytes<=64*1024*1024
    && Number.isInteger(sampleRequests) && sampleRequests>=1 && sampleRequests<=100;
  async function review(save:boolean) {
    if (blocked || (save && !dirty)) return;
    const id = generation.current;
    setBusy(true); setProblem(''); setDetails({});
    try {
      const report = save ? (await adminApi.environmentDocument(submission)).report
        : await adminApi.testEnvironment(submission,sampleValid ? {bytes:sampleBytes,requests:sampleRequests} : {bytes:12582912,requests:3});
      if (id !== generation.current) return;
      setDetails(report.fields);
      if (!report.valid || !save) { setTest(report); return; }
      const plan = await adminApi.previewEnvironment(submission);
      if (id === generation.current) setDialog({kind:'preview',plan,draft:submission,report});
    } catch (error) { handleError(error); }
    finally { setBusy(false); }
  }
  async function apply(data:Extract<Dialog,{kind:'preview'}>) {
    setDialog(null); setBusy(true);
    try {
      const token = await proof.ask('configuration.apply',data.plan.target,
        '修改 '+data.plan.changes.length+' 项，替换 '+data.plan.replaced.length+' 项凭据，补齐 '+data.plan.added.length+' 项。将写入 .env 文件。');
      if (!token) return;
      const result = await adminApi.applyEnvironment(data.draft,data.plan.target,token);
      session.saved = null; setReplacements({});
      if (result.auditRecorded) toast.success('已保存配置','版本 '+result.version.id.slice(0,8)
        +(result.version.restart.length?'，请重启相关服务并检查外部覆盖':'，下一次媒体请求生效'));
      else toast.error('已保存，审计结果写入失败','请核对版本 '+result.version.id+' 与审计队列，勿重复提交。');
      setDraft(null); setSnapshot(null);
      await load();
    } catch (error) { handleError(error); }
    finally { setBusy(false); }
  }
  function revert(version:ConfigVersion) {
    const changes: Record<string,string> = {};
    for (const item of version.changes) {
      const field = fields.find(entry => entry.key === item.key);
      if (!field || !editable(field) || field.value !== item.after) {
        setProblem('当前配置与所选版本不一致，请逐项核对后编辑');
        return;
      }
      changes[item.key] = item.before;
    }
    change(changes); setQuery(''); setSection(category(fields.find(entry=>entry.key===version.changes[0]!.key)!));
    toast.success('已生成回退草稿','预览并确认后才会保存。凭据、补齐项和注释会保留。');
  }
  const message = stale ? '草稿对应的版本已变化，请先核对并重新读取。'
    : problem || (needsFill && !draft.fill ? '草稿包含文件缺失项，请先勾选补齐。' : '');
  const current = term ? '搜索结果' : section;
  return <>{header}
    <div className={styles.frame}>
      <SettingsBody className={styles.body}>
        <div className={styles.line}>
          <Input className={styles.search} contentBefore={<SearchRegular/>} placeholder="搜索字段、说明或模块"
            aria-label="搜索配置" value={query} onChange={(_,data) => setQuery(data.value)}/>
          {query && <Button appearance="secondary" onClick={()=>setQuery('')}>清除</Button>}
          <Text size={200} className={styles.hint}>.env　{snapshot.revision.slice(0,10)}{!write && '（只读）'}</Text>
          {dirty && <Button appearance="secondary" disabled={busy} onClick={()=>setDialog({kind:'discard'})}>放弃草稿（{count}）</Button>}
          {write && canFill && <Button disabled={busy || stale} onClick={()=>void fileRequest('repair')}>预览补齐</Button>}
          {write && <Checkbox checked={draft.fill} disabled={!canFill || busy || stale || !!draft.document}
            label={canFill ? '补齐缺失项（'+missing.length+'）并同步注释' : '部署端已禁用补齐'}
            onChange={(_,data)=>{if (data.checked) void fileRequest('repair');else change(draft.changes,false);}}/>}
          {draft.document && <Text size={200}>文件草稿已暂存，补齐范围已固定。</Text>}
        </div>
        {message && <FormError message={message+' '+Object.values(details).join('，')}/>}
        {Object.keys(replacements).length>0 && <Text role="status">新凭据仅在本页暂存，离开环境配置将清除。保存后请在部署端重启并验证连接。</Text>}
        <div className={styles.layout}>
          <nav aria-label="配置分类" className={styles.sections}>
            {categories.map(key => <Button appearance="subtle" key={key}
              aria-pressed={current === key} onClick={()=>{setSection(key);setQuery('');}}>
              {key}<Text size={200}>{key === '历史记录' ? history.length : matches.filter(field => category(field) === key).length}</Text>
            </Button>)}
          </nav>
          <PageTransition path={current}>
            <div className={styles.stack}>
              {current === '历史记录' ? <>
                <Text>最近 20 条记录。撤销会反向修改所选记录中的可见普通配置。凭据、补齐项和注释保留。</Text>
                {snapshot.incompleteHistory && <FormError message="版本文件缺失或无法校验，历史在此中断。"/>}
                {!history.length && <EmptyState title="暂无版本" description="通过面板或发布命令保存后会产生记录"/>}
                {history.map(version => <SettingsGroup key={version.id} title={formatDateTime(version.at)+'  /  '+version.id.slice(0,8)}>
                  <Text size={200}>操作者 {version.author === actor.account_id ? actor.username : version.author}</Text>
                  <Changes data={version}/>
                  {write && version.changes.length > 0 && <div><Button disabled={dirty || busy} onClick={()=>revert(version)}>撤销此次变更</Button></div>}
                </SettingsGroup>)}
              </> : <>
                <Text className={styles.hint} size={200}>
                  {term ? '跨分类匹配 '+matches.length+' 项' : current === '媒体策略'
                    ? '共享此文件的服务从下一次媒体请求开始使用新策略。正在传输的请求保持原策略。'
                    : actor.is_root ? '保存将更新 .env 文件。重启对应服务后生效，外部环境优先。凭据只接受新值。'
                    : '只有根管理员可修改启动参数和替换凭据。'}
                </Text>
                {!groups.length && <EmptyState title="未找到配置项" description="请更换关键词或选择其他分类"/>}
                {groups.map(group => <SettingsGroup key={group} title={group==='运行时'?'监听与访问控制':group} rows>
                  {visible.filter(field => field.group === group).map(field => <FieldRow key={field.key} field={field}
                    value={linesValue(field)} error={details[field.key] ?? problems[field.key]} write={write && !busy && !stale}
                    update={value=>update(field,value)}/>)}
                </SettingsGroup>)}
              </>}
            </div>
          </PageTransition>
        </div>
      </SettingsBody>
      {write && <div className={styles.actions} role="group" aria-label="配置操作">
        <Tooltip content="测试配置" relationship="label">
          <Button shape="circular" icon={<BeakerRegular/>} aria-label="测试配置" disabled={blocked} onClick={()=>void review(false)}/>
        </Tooltip>
        <Tooltip content="编辑配置文件" relationship="label">
          <Button shape="circular" icon={<CodeRegular/>} aria-label="编辑配置文件" disabled={busy || stale}
            onClick={()=>void fileRequest('open')}/>
        </Tooltip>
        <Tooltip content={'全部保存，预览 '+count+' 项变更'} relationship="label">
          <Button shape="circular" appearance="primary" icon={busy?<Spinner size="tiny"/>:<SaveRegular/>}
            aria-label="全部保存" disabled={blocked || !dirty} style={blocked || !dirty ? pendingAccentStyle : undefined}
            onClick={()=>void review(true)}/>
        </Tooltip>
      </div>}
    </div>
    <OverlayDrawer aria-label="测试配置" position="end" size="medium" open={!!test} className={styles.drawer}
      onOpenChange={(_,data)=>{if(!data.open && !busy)setTest(null);}}>
      {test && <>
        <DrawerHeader>
          <DrawerHeaderTitle action={<Button icon={<DismissRegular/>} appearance="subtle" disabled={busy}
            aria-label="关闭测试" onClick={()=>setTest(null)}/>}>
            {!test.valid ? '请修正配置' : test.services?.some(item=>item.status!=='pass')?'草稿有效，当前连接异常':'配置测试通过'}
          </DrawerHeaderTitle>
          <Text size={200} className={styles.hint}>.env　{snapshot.revision.slice(0,10)}　{dirty?'未发布的草稿':'当前文件'}</Text>
        </DrawerHeader>
        <DrawerBody>
          {problem && <FormError message={problem}/>}
          <Text>检查草稿并试运行媒体策略。连接检查只针对当前管理进程，未连接草稿指定的新地址。</Text>
          {test.trial && <div className={styles.report}>
            <Text weight="semibold">媒体策略试运行</Text>
            <div className={styles.line}>
              <label>样本大小（1–64 MiB）<Input className={styles.input} type="number" min={1} max={64} value={size}
                onChange={(_,data)=>setSize(data.value)}/></label>
              <label>同账号请求（1–100 次）<Input className={styles.input} type="number" min={1} max={100} value={times}
                onChange={(_,data)=>setTimes(data.value)}/></label>
              <Button disabled={!sampleValid || busy} onClick={()=>void review(false)}>重新测试</Button>
            </div>
            <Text>上次样本 {test.trial.bytes/1048576} MiB，假定客户端与存储均支持分片，
              {test.trial.multipart?'分片上传':'单次上传'}，{test.trial.mode==='direct'?'优先直连':'强制中转'}。</Text>
            <Text>独立内存窗口放行 {test.trial.accepted} / {test.trial.requests} 次。
              单账号额度 {test.trial.pair}，来源额度 {test.trial.source}。不上传内容，不消耗线上配额。</Text>
          </div>}
          {test.services && <div className={styles.report}>
            <Text weight="semibold">当前服务连接</Text>
            {test.services.map(result=><div className={styles.line} key={result.label}>
              <Text>{result.label}</Text>
              <Text>{{pass:'正常',error:'不可用',timeout:'超时'}[result.status]}</Text>
              <Text>{result.latency} ms</Text>
              <Text className={styles.hint}>{formatDateTime(result.at)}</Text>
            </div>)}
            {!test.services.length && <Text>当前环境未提供连接检查</Text>}
          </div>}
          <Text>候选文件检查不写入磁盘。</Text>
          {test.checks.map(check=><div className={styles.report} key={check.label}>
            <Text weight="semibold" className={check.status==='error'?styles.issue:undefined}>
              {{pass:'通过',warning:'提醒',error:'错误'}[check.status]}　{check.label}
            </Text>
            <Text>{check.info}</Text>
            {check.keys.filter(key=>test.fields[key]).map(key=><Button key={key} appearance="secondary"
              onClick={()=>{setQuery(key);setTest(null);}}>{key}（{test.fields[key]}）</Button>)}
          </div>)}
        </DrawerBody>
        <DrawerFooter>
          <Button disabled={busy} onClick={()=>setTest(null)}>返回配置</Button>
          {busy && <Spinner size="tiny" label="正在测试"/>}
        </DrawerFooter>
      </>}
    </OverlayDrawer>
    <AppDialog open={!!dialog} onExited={()=>{onExited();setLines('');}} onOpenChange={(_,data)=>{if(!data.open && !busy)setDialog(null);}}>
      <DialogSurface className={content?.kind==='lines'?styles.full:styles.dialog}>
        <DialogBody>
          <DialogTitle>{content?.kind === 'lines' ? '编辑配置文件 .env' : content?.kind === 'preview' ? '确认配置差异'
            : content?.kind === 'repair' ? '预览补齐与注释同步'
            : '放弃未保存的草稿？'}</DialogTitle>
          <DialogContent>
            {content?.kind === 'repair' ? <>
              <Text>按当前磁盘文件计算，将补齐 {content.file.added.length} 项。已注释的键保留，后续表单改动在全部保存时合并。</Text>
              <FileChanges lines={content.file.diff}/>
              {content.file.commentsUpdated && <Text>将同步模板受管注释。</Text>}
              {draft.document && <Text>已有文件草稿，请先保存或放弃草稿再修改补齐范围。</Text>}
            </> : content?.kind === 'lines' ? <div className={styles.stack}>
              <Text>保留标记、模板注释与赋值行不可删除。根管理员可调整普通行排版、引号和增加备注。凭据请在表单替换。应用到表单后，全部保存才写入 .env。</Text>
              {issue && <FormError message={issue}/>}
              <div className={styles.editor}>
                <pre aria-hidden ref={gutter}>{lines.split('\n').map((_,i)=>i+1).join('\n')}</pre>
                <textarea aria-label="配置文件内容" spellCheck={false} wrap="off" disabled={busy} value={lines} maxLength={1048576}
                  onScroll={event=>{if(gutter.current)gutter.current.scrollTop=event.currentTarget.scrollTop;}}
                  onChange={event=>{setLines(event.target.value);setIssue('');}}/>
              </div>
            </div> : content?.kind === 'preview' ? <>
              <Changes data={content.plan}/>
              <FileChanges lines={content.plan.diff}/>
              {content.report.checks.filter(check=>check.status==='warning').map(check=>
                <p key={check.label}>{check.label}　{check.info}</p>)}
              {content.plan.commentsUpdated && <Text>同时更新模板管理的注释区块。</Text>}
              <Text>将写入服务器的 .env 文件，既有请求按原策略完成。</Text>
            </> : '将重新读取服务器上的配置，未保存的改动会丢失。'}
          </DialogContent>
          <DialogActions>
            {content?.kind === 'lines' && <Button disabled={busy} appearance="secondary" onClick={()=>{setLines(content.original);setIssue('');}}>还原文本</Button>}
            <Button disabled={busy} onClick={()=>setDialog(null)}>取消</Button>
            {content?.kind === 'repair' ? <Button appearance="primary" disabled={!!draft.document || draft.fill || !content.file.diff.length}
              onClick={()=>{change(draft.changes,true);setDialog(null);}}>加入草稿</Button>
              : content?.kind === 'lines' ? <Button appearance="primary" disabled={busy} onClick={()=>void fileRequest('accept')}>应用到表单</Button> : content?.kind === 'preview' ?
              <Button appearance="primary" onClick={()=>void apply(content)}>验证并发布</Button> :
              content?.kind==='discard' && <Button appearance="primary" onClick={reset}>放弃并重新读取</Button>}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </AppDialog>
    {proof.dialog}
  </>;
}
