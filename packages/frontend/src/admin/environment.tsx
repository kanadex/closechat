/*
 * Both controls and the file editor submit a single versioned draft.
 * The server restores protected lines and parses the candidate. Only a fresh server preview can authorize a publication.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button, Checkbox, DrawerHeader, DrawerHeaderTitle, DrawerBody, DrawerFooter, OverlayDrawer, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Input,
  Field, Spinner, Switch, Text, Textarea, Tooltip, makeStyles, tokens,
} from '@fluentui/react-components';
import { ArrowLeftRegular, ArrowRightRegular, ArrowClockwiseRegular, CodeRegular, DismissRegular, BeakerRegular, SaveRegular, HistoryRegular, SearchRegular, WarningRegular } from '@fluentui/react-icons';
import {
  can, controlIssue, type AdminActor, type ConfigDraft, type ConfigField, type ConfigPlan,
  type ConfigDocument, type ConfigTest, type ConfigSnapshot, type ConfigVersion, type InstallationFields, type InstallationPlan,
} from '@closechat/shared/admin';
import { localBrowserOrigin } from '@closechat/shared/endpoints';
import { PageTransition } from '../motion.tsx';
import { AuthLayout, ConfirmDialog, CredentialInput, ErrorState, EmptyState, FormError, PageHeader, SettingRow, SettingsBody, SettingsGroup, SettingsPanel, ThemeToggle } from '../ui.tsx';
import { AppDisclosure, AppDialog, ChoiceMenu, pendingAccentStyle, useDialogContent } from '../surface-motion.tsx';
import { useAppToast } from '../feedback.tsx';
import { CopyBlock, RootInstructions } from './setup-guide.tsx';
import { formatDateTime } from '../format.ts';
import { AdminError, adminApi } from './admin-api.ts';
import { SchemaReview } from './plugin-storage.tsx';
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
  warning: {
    color:tokens.colorPaletteDarkOrangeForeground1, display:'flex', alignItems:'flex-start', gap:tokens.spacingHorizontalS,
    '& svg': { flexShrink:0, marginTop:'2px' },
  },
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
  changes: { minWidth:0, overflowWrap:'anywhere',
    '& [data-setting-row]': { display:'grid', gridTemplateColumns:'minmax(0,1fr) minmax(0,1fr)',
      '& > div': { justifyContent:'flex-end', textAlign:'end' },
      '@container setting-group (max-width: 550px)': { gridTemplateColumns:'minmax(0,1fr)',
        '& > div': { justifyContent:'flex-start', textAlign:'start' } } } },
  report: { display:'grid', gap:'6px', paddingBlock:'12px', borderBottom:'1px solid '+tokens.colorNeutralStroke2 },
  review: {display:'grid',gap:'12px',minWidth:0,overflowWrap:'anywhere',
    '& pre': {whiteSpace:'pre-wrap',marginBlock:'6px',fontFamily:tokens.fontFamilyMonospace,
      fontSize:tokens.fontSizeBase200,backgroundColor:tokens.colorNeutralBackground2,padding:'12px',borderRadius:tokens.borderRadiusMedium}},
  guide: { maxWidth:'940px', paddingInline:'48px', paddingBottom:'108px', '--setup-block':tokens.colorNeutralBackground3,
    '@media (max-width: 760px)': { paddingInline:'12px', paddingBottom:'112px' } },
});

const policies = { runtime:'热更新', bootstrap:'重启生效', secret:'替换后重启' };
const states = { missing:'缺失', present:'已填写', empty:'空值', commented:'已注释' };
type Dialog = { kind:'lines'; original:string } | {kind:'repair';file:ConfigDocument} | { kind:'discard' }
  | { kind:'preview'; plan:ConfigPlan; draft:ConfigDraft; report:ConfigTest };
export interface ConfigSession { saved: ConfigDraft | null }
const category = (field:ConfigField) => field.policy === 'runtime' ? '媒体策略'
  : field.group === '运行时' ? '服务入口' : field.group;
const editable = (field:ConfigField) => field.editable && field.policy !== 'secret' && field.value !== null;

function TransportWarning() {
  const styles=useStyles();
  if (window.isSecureContext) return null;
  return <Text role="note" className={styles.warning}>
    <WarningRegular aria-hidden/>当前使用 HTTP。配置密钥和新凭据将以明文传输，建议改用 HTTPS 或 SSH 转发。
  </Text>;
}

function entryDefault(key:string,setting:(name:string)=>string|undefined) {
  if (key!=='CLOSECHAT_ADMIN_URL' && key!=='CLOSECHAT_PUBLIC_URL') return;
  const admin=key==='CLOSECHAT_ADMIN_URL';
  const host=setting(admin?'CLOSECHAT_ADMIN_HOST':'CLOSECHAT_HOST');
  const port=Number(setting(admin?'CLOSECHAT_ADMIN_PORT':'CLOSECHAT_HTTP_PORT'));
  if (host && Number.isInteger(port) && port>0 && port<=65535) return localBrowserOrigin(host,port);
}

function defaultNotice(field:ConfigField,value:string,entry?:string) {
  if (value.trim()) return;
  if (entry) return '未设置对外入口，使用 '+entry;
  switch (field.key) {
    case 'CLOSECHAT_REDIS_URL': return field.defaultConnection ? '使用默认的本机 Redis 连接' : undefined;
    case 'CLOSECHAT_S3_BUCKET': return '未启用 S3，使用本地存储';
  }
}

function FieldRow({ field, value, error, update, write, installing=false, entry }: {
  field:ConfigField; value:string; error:string|undefined; update:(value:string)=>void; write:boolean; installing?:boolean;
  entry:string|undefined;
}) {
  const styles = useStyles();
  const { key, title, control, policy } = field;
  const disabled = !write || !(policy === 'secret' ? field.editable : editable(field));
  const notice=field.editable && !error && defaultNotice(field,value,entry);
  const long = field.description.length > 68;
  const hint = <><span className={styles.key}>{key}</span>
    {field.description && (long
      ? <AppDisclosure title={field.description.slice(0,58)+'…'}>{field.description}</AppDisclosure>
      : <span>{field.description}<br/></span>)}
    {!installing && <>{policies[policy]}{field.line !== null && '，第 '+field.line+' 行'}，</>}
    {installing && value ? '已填写' : states[field.state]}
    {field.source === 'external' && '，管理进程有外部覆盖'}
    {field.fallback && '，默认 '+field.fallback}
    {control.kind === 'integer' && '，范围 '+control.min+'–'+control.max}
    {notice && <span className={styles.issue}>{notice}</span>}
    {error && <span role="alert" className={styles.issue}>{error}</span>}
  </>;
  return <SettingRow name={key} title={title} hint={hint}>
    {control.kind === 'password' ? !field.editable ? <Text className={styles.hint}>{field.source==='external' || field.state==='commented'?'部署端管理':'仅限根管理员替换'}</Text> :
        <Input type="password" className={styles.input} disabled={disabled}
          placeholder={field.state==='present'?'填写新凭据，留空保留原值':'未填写'} value={value} aria-label={title}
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
          placeholder={entry || field.fallback || '未填写'} onChange={(_,data) => update(data.value)}/>}
  </SettingRow>;
}

function Changes({ data, fields }: {fields?:ConfigField[];data:Pick<ConfigPlan,'changes'|'added'|'replaced'|'restart'>}) {
  const styles = useStyles();
  const changes=new Map(data.changes.map(change=>[change.key,change]));
  const keys=new Set([...changes.keys(),...data.replaced,...data.added,...data.restart]);
  return <div className={styles.changes}>
    {[...keys].map(key=>{
      const change=changes.get(key);
      const field=fields?.find(item=>item.key===key);
      const detail=[change?.module ?? field?.group,data.added.includes(key) && '按模板补齐',
        data.restart.includes(key) && (fields?'启动时生效':'重启生效')].filter(Boolean).join(' · ');
      return <SettingRow key={key} name={key} title={field?.title ?? key}
        hint={<>{field && <span className={styles.key}>{key}</span>}{detail}</>}>
        <Text>{data.replaced.includes(key)?'替换凭据，不保留可回退副本':
          change?(change.before || '空值')+' → '+(change.after || '空值'):null}</Text>
      </SettingRow>;
    })}
    {!keys.size && <Text className={styles.hint}>配置未变更</Text>}
    {!fields && data.restart.length>0 && <Text>请在部署端重启相关服务并核对外部覆盖。</Text>}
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

function installationHelp(section:string) {
  switch (section) {
    case '服务入口': return '对外入口可以稍后设置。使用域名时，聊天和管理面板需填写不同的 HTTPS 地址，省略路径。';
    case 'MySQL': return '单库将所有表放在同一个数据库中。请填写已创建的库名和连接账号。';
    case 'Redis': return '共用 Redis 时，为每个实例设置不同的命名空间。';
    default: return '保存前可以核对所有分类下的改动。';
  }
}

function ConfigActions({busy,canSubmit,label,submit,back,children,save=false}:{
  busy:boolean;canSubmit:boolean;label:string;submit:()=>void;
  back?:{label:string;run:()=>void} | undefined;children?:React.ReactNode;save?:boolean;
}) {
  const styles=useStyles();
  return <div className={styles.actions} role="group" aria-label="配置操作">
    {children}
    {back && <Tooltip content={back.label} relationship="label">
      <Button shape="circular" appearance="secondary" icon={<ArrowLeftRegular/>} aria-label={back.label}
        disabled={busy} onClick={back.run}/>
    </Tooltip>}
    <Tooltip content={label} relationship="label">
      <Button shape="circular" appearance="primary" icon={busy?<Spinner size="tiny"/>:save?<SaveRegular/>:<ArrowRightRegular/>}
        aria-label={save?'全部保存':label} disabled={!canSubmit || busy}
        style={!canSubmit || busy ? pendingAccentStyle : undefined} onClick={submit}/>
    </Tooltip>
  </div>;
}

function EditorTools({blocked,canEdit,test,edit}:{
  blocked:boolean;canEdit:boolean;test:()=>void;edit:()=>void;
}) {
  return <>
    <Tooltip content="测试配置" relationship="label">
      <Button shape="circular" icon={<BeakerRegular/>} aria-label="测试配置" disabled={blocked} onClick={test}/>
    </Tooltip>
    <Tooltip content="编辑配置文件" relationship="label">
      <Button shape="circular" icon={<CodeRegular/>} aria-label="编辑配置文件" disabled={!canEdit} onClick={edit}/>
    </Tooltip>
  </>;
}

function ConfigText({lines,busy,change}:{lines:string;busy:boolean;change:(value:string)=>void}) {
  const styles=useStyles();
  const gutter=useRef<HTMLPreElement>(null);
  return <div className={styles.editor}>
    <pre aria-hidden ref={gutter}>{lines.split('\n').map((_,i)=>i+1).join('\n')}</pre>
    <textarea aria-label="配置文件内容" spellCheck={false} wrap="off" disabled={busy} value={lines} maxLength={1048576}
      onScroll={event=>{if(gutter.current)gutter.current.scrollTop=event.currentTarget.scrollTop;}}
      onChange={event=>{change(event.target.value);}}/>
  </div>;
}

function ConfigReport({test,revision,dirty,busy,problem,close,locate,children}:{
  test:ConfigTest|null;revision:string;dirty:boolean;busy:boolean;problem?:string;close:()=>void;
  locate:(key:string)=>void;children?:React.ReactNode;
}) {
  const styles=useStyles();
  const {content:display}=useDialogContent(test);
  return <OverlayDrawer aria-label="测试配置" position="end" size="medium" open={!!test} className={styles.drawer}
      onOpenChange={(_,data)=>{if(!data.open && !busy)close();}}>
      {display && <>
        <DrawerHeader>
          <DrawerHeaderTitle action={<Button icon={<DismissRegular/>} appearance="secondary" disabled={busy}
            aria-label="关闭测试" onClick={()=>close()}/>}>
            {!display.valid ? '请修正配置' : display.services?.some(item=>item.status!=='pass')?'草稿有效，当前连接异常':'配置测试通过'}
          </DrawerHeaderTitle>
          <Text size={200} className={styles.hint}>.env　{revision.slice(0,10)}　{dirty?'未发布的草稿':'当前文件'}</Text>
        </DrawerHeader>
        <DrawerBody>
          {problem && <FormError message={problem}/>}
          {children && <Text>检查草稿并试运行媒体策略。连接检查只针对当前管理进程，未连接草稿指定的新地址。</Text>}
          {children}
          {display.services && <div className={styles.report}>
            <Text weight="semibold">当前服务连接</Text>
            {display.services.map(result=><div className={styles.line} key={result.label}>
              <Text>{result.label}</Text>
              <Text>{{pass:'正常',error:'不可用',timeout:'超时'}[result.status]}</Text>
              <Text>{result.latency} ms</Text>
              <Text className={styles.hint}>{formatDateTime(result.at)}</Text>
            </div>)}
            {!display.services.length && <Text>当前环境未提供连接检查</Text>}
          </div>}
          <Text>候选文件检查不写入磁盘。</Text>
          {display.checks.map(check=><div className={styles.report} key={check.label}>
            <Text weight="semibold" className={check.status==='error'?styles.issue:undefined}>
              {{pass:'通过',warning:'提醒',error:'错误'}[check.status]}　{check.label}
            </Text>
            <Text>{check.info}</Text>
            {check.keys.filter(key=>display.fields[key]).map(key=><Button key={key} appearance="secondary"
              onClick={()=>{locate(key);close();}}>{key}（{display.fields[key]}）</Button>)}
          </div>)}
        </DrawerBody>
        <DrawerFooter>
          <Button disabled={busy} onClick={()=>close()}>返回配置</Button>
          {busy && <Spinner size="tiny" label="正在测试"/>}
        </DrawerFooter>
      </>}
  </OverlayDrawer>;
}

function ConfigEditor({fields,section,setSection,query,setQuery,write,busy,value,error,update,
  installing=false,root=false,history,tools,children}:{
  fields:ConfigField[];section:string;setSection:(value:string)=>void;query:string;setQuery:(value:string)=>void;
  write:boolean;busy:boolean;value:(field:ConfigField)=>string;error:(field:ConfigField)=>string|undefined;
  update:(field:ConfigField,value:string)=>void;installing?:boolean;root?:boolean;
  history?:{count:number;content:React.ReactNode};tools?:React.ReactNode;children?:React.ReactNode;
}) {
  const styles=useStyles();
  const term = query.trim().toLowerCase();
  const matches = fields.filter(field => [field.key,field.title,field.module,field.group,field.description].join(' ').toLowerCase().includes(term));
  const categories = [...new Set([...(installing?[]:['媒体策略']),...fields.map(category),...(history?['历史记录']:[])])];
  const visible = matches.filter(field => term || category(field) === section);
  const groups = Array.from(new Set(visible.map(field => field.group)));
  function setting(key:string) {
    const field=fields.find(item=>item.key===key);
    return field && value(field);
  }

  const current = term ? '搜索结果' : section;
  return <>
    <div className={styles.line}>
      <Input className={styles.search} contentBefore={<SearchRegular/>} placeholder="搜索字段、说明或模块"
        aria-label="搜索配置" value={query} onChange={(_,data) => setQuery(data.value)}/>
      {query && <Button appearance="secondary" onClick={()=>setQuery('')}>清除</Button>}
      {tools}
    </div>
    {children}
    <div className={styles.layout}>
      <nav aria-label="配置分类" className={styles.sections}>
        {categories.map(key => <Button appearance="subtle" key={key}
          aria-pressed={current === key} onClick={()=>{setSection(key);setQuery('');}}>
          {key}<Text size={200}>{key === '历史记录' ? history?.count : matches.filter(field => category(field) === key).length}</Text>
        </Button>)}
      </nav>
      <PageTransition path={current}>
        <div className={styles.stack}>
          {current === '历史记录' ? <>
            {history?.content}
          </> : <>
            <Text className={styles.hint} size={200}>
              {term ? '跨分类匹配 '+matches.length+' 项' : current === '媒体策略'
                ? '共享此文件的服务从下一次媒体请求开始使用新策略。正在传输的请求保持原策略。'
                : installing ? installationHelp(current)
                : root ? '保存将更新 .env 文件。重启对应服务后生效，外部环境优先。凭据只接受新值。'
                : '只有根管理员可修改启动参数和替换凭据。'}
            </Text>
            {write && visible.some(field=>field.editable && field.policy==='secret') && <TransportWarning/>}
            {!groups.length && <EmptyState title="未找到配置项" description="请更换关键词或选择其他分类"/>}
            {groups.map(group => <SettingsGroup key={group} title={group==='运行时'?'监听与访问控制':group} rows>
              {visible.filter(field => field.group === group).map(field => <FieldRow key={field.key} field={field}
                entry={entryDefault(field.key,setting)}
                value={value(field)} error={error(field)} write={write && !busy} installing={installing}
                update={value=>update(field,value)}/>)}
            </SettingsGroup>)}
          </>}
        </div>
      </PageTransition>
    </div>
  </>;
}

function InstallationReview({form,plan,saved=false}:{form:InstallationFields;plan:ConfigPlan;saved?:boolean}) {
  const styles=useStyles();
  const summary=new Set(['CLOSECHAT_PUBLIC_URL','CLOSECHAT_ADMIN_URL','CLOSECHAT_HTTP_PORT','CLOSECHAT_HOST',
    'CLOSECHAT_ADMIN_PORT','CLOSECHAT_ADMIN_HOST','CLOSECHAT_DB_LAYOUT','CLOSECHAT_DB_MYSQL_HOST',
    'CLOSECHAT_DB_MYSQL_PORT','CLOSECHAT_DB_MYSQL_DATABASE','CLOSECHAT_DB_MYSQL_USER','CLOSECHAT_DB_MYSQL_PASSWORD',
    'CLOSECHAT_REDIS_URL','CLOSECHAT_REDIS_PREFIX']);
  const fields=form.fields.filter(field=>summary.has(field.key) || plan.replaced.includes(field.key) ||
    plan.changes.some(change=>change.key===field.key));
  const setting=(key:string)=>plan.changes.find(item=>item.key===key)?.after ?? form.fields.find(field=>field.key===key)?.value ?? '';
  return <>
    {!saved && <Text>核对服务入口和连接信息。保存后，配置密钥失效。</Text>}
    {[...new Set(fields.map(category))].map(group=><SettingsGroup key={group} title={group} rows>
      {fields.filter(field=>category(field)===group).map(field=>{
        const value=setting(field.key);
        const notice=!plan.replaced.includes(field.key) && defaultNotice(field,value,entryDefault(field.key,setting));
        const label=field.control.kind==='select'?field.control.options.find(item=>item.value===value)?.label:undefined;
        return <SettingRow key={field.key} title={field.title} name={field.key} stack>
          <Text className={notice?styles.issue:styles.hint}>{notice || (plan.replaced.includes(field.key)?(saved?'已替换':'已填写，保存后替换'):
            field.policy==='secret'?states[field.state]:label || value || '留空')}</Text>
        </SettingRow>;
      })}
    </SettingsGroup>)}
    <SettingsPanel>
      <AppDisclosure title="查看完整配置差异">
        <Changes data={plan} fields={form.fields}/>
      </AppDisclosure>
    </SettingsPanel>
  </>;
}

function InstallationSchema({plan}:{plan:InstallationPlan}) {
  const groups=new Map<string,InstallationPlan['plans']>();
  for (const item of plan.plans) {
    const group=groups.get(item.name)??[];
    group.push(item);
    groups.set(item.name,group);
  }
  return <>{[...groups].map(([name,items])=>{
    const [host,port,database]=JSON.parse(name) as [string,number,string];
    return <SchemaReview key={name} database={database+'　'+host+':'+port}
      plan={{digest:plan.digest,checkedAt:plan.checkedAt,
        tables:items.flatMap(item=>plan.tables[item.role]??[]),
        actions:items.flatMap(item=>item.actions),blockers:items.flatMap(item=>item.blockers)}}/>;
  })}</>;
}

function setupError(error:unknown) {
  if (!(error instanceof AdminError)) return '请运行 clct status 核对管理面板状态。';
  switch (error.code) {
    case 'setup_denied': return '请核对安装时显示的配置密钥。遗失后可用 clct setup 重新获取。';
    case 'setup_busy': return '数据库操作正在进行，请等待完成。';
    case 'setup_expired': return '本次配置已结束，请运行 clct status 核对状态。';
    case 'setup_stale': return '数据库计划已变化，请重新检查。';
    case 'setup_database': return '请核对 MySQL 连接与账号权限，再重新检查。已执行的变更会保留。';
    case 'network': return '连接已中断，请运行 clct status 核对管理面板地址和运行状态。';
    default: return '请核对配置后重新预览。';
  }
}

function RootGuide({form,url,host,review}:{form:InstallationFields;url:string;host:string;review:ConfigPlan}) {
  const styles=useStyles();
  const [previous,setPrevious]=useState(false);
  const [checking,setChecking]=useState(false);
  const [problem,setProblem]=useState(false);
  const entry=new URL(url);
  const managed=form.startup==='managed';
  const manual=!form.rehearsal && !managed;
  async function proceed() {
    if (previous) { setPrevious(false); return; }
    if (entry.origin===location.origin) {
      setChecking(true);
      setProblem(false);
      try {
        // A setup response on this port does not mean the administration service has taken over.
        const state=await adminApi.bootstrapState(AbortSignal.timeout(4000));
        if (state.setup || typeof state.initialized!=='boolean') throw Error();
      } catch {
        setProblem(true);
        return;
      } finally { setChecking(false); }
    }
    location.replace(url);
  }

  return <div className={styles.frame} style={{height:'100dvh'}}>
    <PageHeader title={previous?'已保存的配置':'创建根管理员'} actions={<ThemeToggle/>}/>
    <SettingsBody key={String(previous)} className={previous?styles.body:styles.guide}>
      {previous ? <InstallationReview form={form} plan={review} saved/> : <>
        {problem && <FormError message="管理服务尚未就绪。请稍后重试，或运行 clct status 查看状态。"/>}
        <RootInstructions url={url} host={host} manual={manual} managed={managed}/>
      </>}
    </SettingsBody>
    <ConfigActions busy={checking} canSubmit label={previous?'返回初始化指引':'继续创建根管理员'}
      back={previous?undefined:{label:'查看已保存的配置',run:()=>setPrevious(true)}}
      submit={()=>void proceed()}/>
  </div>;
}

type Confirmation = 'save' | 'skip' | 'sync';
export function InstallationPage() {
  const styles = useStyles();
  const toast = useAppToast();
  const [key,setKey] = useState('');
  const [form,setForm] = useState<InstallationFields>();
  const [draft,setDraft] = useState<ConfigDraft>();
  const [preview,setPreview] = useState<ConfigPlan>();
  const [schema,setSchema] = useState<InstallationPlan>();
  const [errors,setErrors] = useState<Record<string,string>>({});
  const [busy,setBusy] = useState(false);
  const [confirm,setConfirm] = useState<Confirmation|'back'|null>(null);
  const [result,setResult] = useState<{step:Confirmation;url:string;host:string}>();
  const [section,setSection]=useState('服务入口');
  const [query,setQuery]=useState('');
  const fieldValue=(field:ConfigField)=>draft?.replacements?.[field.key]??draft?.changes[field.key]??field.value??'';
  const stored=(key:string)=>form?.fields.some(field=>field.key===key && field.state==='present');
  const count=schema?.plans.reduce((n,p)=>n+p.actions.length,0)??0;
  const blocked=!!schema?.plans.some(p=>p.blockers.length>0);
  const fixture=!!form?.rehearsal;
  const canPlan=!form?.sandbox && (draft?.changes.CLOSECHAT_DB_MYSQL_DATABASE ?? stored('CLOSECHAT_DB_MYSQL_DATABASE'))
    && (draft?.replacements?.CLOSECHAT_DB_MYSQL_PASSWORD ?? stored('CLOSECHAT_DB_MYSQL_PASSWORD'));
  const needsDatabase=!canPlan && (fixture || form?.startup==='managed');
  const title=(schema?'数据库同步':preview?'核对配置':'环境配置')+(fixture?'（测试）':'');

  const [report,setReport]=useState<ConfigTest|null>(null);
  const [original,setOriginal]=useState<string|null>(null);
  const [lines,setLines]=useState('');
  const [issue,setIssue]=useState('');
  const [problem,setProblem]=useState('');
  const editing=original!==null;
  const {content:initialText,onExited}=useDialogContent(original);

  async function inspect(intent:'test'|'open'|'edit') {
    if (!draft || busy) return;
    setBusy(true);
    setProblem('');
    setIssue('');
    try {
      if (intent==='test') {
        const result=await adminApi.setupTest(key,draft);
        setErrors(result.fields);
        setReport(result);
      } else if (intent==='open') {
        const {document}=await adminApi.setupDocument(key,draft);
        setOriginal(document);
        setLines(document);
      } else {
        const {changes}=await adminApi.setupEdit(key,draft,lines);
        const first=form?.fields.find(field=>changes[field.key]!==draft.changes[field.key]);
        if (first) {setQuery('');setSection(category(first));}
        setDraft({...draft,changes});
        setErrors({});
        setOriginal(null);
      }
    } catch (error) {
      if (intent==='edit') setIssue(error instanceof AdminError && error.fields.document || '请保留模板中的字段和凭据标记。');
      else setProblem(setupError(error));
    } finally {setBusy(false);}
  }

  async function submit(action:'next'|'plan'|Confirmation='next') {
    if (busy) return;
    setBusy(true);
    setErrors({});
    setProblem('');
    try {
      if (!draft) {
        const fields = await adminApi.setupFields(key);
        setForm(fields);
        setDraft({revision:fields.revision,changes:fields.proposed,fill:false});
      } else if (action==='next') {
        setPreview(await adminApi.setupPreview(key,draft));
      } else if (action==='plan' && preview) {
        setSchema(await adminApi.setupPlan(key,draft,preview.target));
      } else if (action==='skip' || action==='save' || action==='sync') {
        const setting=(key:string)=>draft.changes[key]??form?.fields.find(field=>field.key===key)?.value??'';
        const entry=setting('CLOSECHAT_ADMIN_URL') || entryDefault('CLOSECHAT_ADMIN_URL',setting);
        const host=setting('CLOSECHAT_ADMIN_HOST');
        const url=new URL(action==='skip'?location.origin:entry || location.origin);
        url.pathname=(setting('CLOSECHAT_ADMIN_PATH')||location.pathname).replace(/\/?$/,'/');
        if (action==='skip') await adminApi.setupSkip(key);
        else if (preview && (action!=='sync' || schema))
          await adminApi.setupApply(key,draft,preview.target,action==='sync'?schema?.digest:undefined,form?.startup==='managed');
        else return;
        setKey('');
        setDraft(undefined);
        if (action!=='sync') setPreview(undefined);
        setSchema(undefined);
        setResult({step:action,url:url.href,host});
      }
    } catch (error) {
      if (error instanceof AdminError) {
        setErrors(error.fields);
        const first=form?.fields.find(field=>error.fields[field.key]);
        if (first) { setQuery('');setSection(category(first)); }
      }
      const message=error instanceof AdminError && Object.keys(error.fields).length
        ? '请修改标出的配置项后重新预览。' : setupError(error);
      if (form) setProblem(message);
      else toast.notify('error','部署未完成',message);
      setSchema(undefined);
      if (action!=='plan' && action!=='sync') setPreview(undefined);
    } finally { setBusy(false); setConfirm(null); }
  }

  function update(field:ConfigField,value:string) {
    if (!draft) return;
    const slot = field.policy==='secret'?'replacements':'changes';
    const values = {...draft[slot]};
    if (value===field.value || (slot==='replacements' && !value)) delete values[field.key];
    else values[field.key] = value;
    setDraft({...draft,[slot]:values});
    setErrors(previous=>({...previous,[field.key]:''}));
  }

  function content() {
    if (result) {
      const skipped=result.step==='skip';
      if (result.step==='sync' && form && preview)
        return <RootGuide form={form} url={result.url} host={result.host} review={preview}/>;
      const trial=form?.sandbox;
      return <AuthLayout title={skipped?'已退出向导':'配置已保存'}
        subtitle={skipped?'未保存配置。重新开始请运行 '+(fixture?'pnpm -s run install:live --wizard':trial?'pnpm cli setup':'clct setup')+'。':
          trial?'试装配置已保存。运行 pnpm cli status 查看实例。':'本次仅保存配置。准备好数据库后，在服务器上继续部署。'}>
        {!skipped && !trial && <CopyBlock label="继续配置命令" value="closechat setup --finish"/>}
      </AuthLayout>;
    }
    if (!form || !draft) return <AuthLayout title="欢迎使用 CloseChat" subtitle="请输入安装时显示的配置密钥，开始设置你的服务器。">
      <form onSubmit={event=>{event.preventDefault();void submit();}}>
        <TransportWarning/>
        <Field label="配置密钥" required>
          <CredentialInput value={key} autoComplete="off" onChange={(_,data)=>setKey(data.value.trim())}/>
        </Field>
        <Button type="submit" appearance="primary" disabled={!key || busy}>{busy?'正在验证':'继续'}</Button>
      </form>
    </AuthLayout>;
    return <div className={styles.frame} style={{height:'100dvh'}}>
      <PageHeader title={title} actions={<>
        {!preview && <Button disabled={busy} onClick={()=>setConfirm('skip')}>退出向导</Button>}
        {preview && !schema && (canPlan || needsDatabase) && !fixture && <Button disabled={busy} onClick={()=>setConfirm('save')}>仅保存配置</Button>}
        {schema && <Button icon={<ArrowClockwiseRegular/>} disabled={busy} onClick={()=>void submit('plan')}>重新检查</Button>}
        <ThemeToggle/>
      </>}/>
      <SettingsBody key={title} className={styles.body}>
        {problem && <FormError message={problem}/>}
        {schema ? <InstallationSchema plan={schema}/> : preview ? <InstallationReview form={form} plan={preview}/> :
          <ConfigEditor fields={form.fields} section={section} setSection={setSection} query={query} setQuery={setQuery}
            installing busy={busy} write value={fieldValue} update={update}
            tools={<Text size={200} className={styles.hint}>.env　{form.revision.slice(0,10)}</Text>}
            error={field=>errors[field.key] || (Object.hasOwn(draft.changes,field.key) || draft.replacements?.[field.key]
              ? controlIssue(field.control,fieldValue(field)) : undefined)}/>
        }
        {blocked && <FormError message="请先处理阻塞项，再重新检查。"/>}
        {preview && !schema && !canPlan && !form.sandbox && <Text>要在面板同步数据库，请返回填写 MySQL 库名和口令。</Text>}
      </SettingsBody>
      <ConfigActions busy={busy} canSubmit={!blocked}
        label={schema?(count?'同步并保存':'保存并继续'):!preview?'预览配置':
          needsDatabase?'填写 MySQL 连接':canPlan?'检查数据库':'保存配置'}
        back={schema?{label:'返回核对配置',run:()=>{setSchema(undefined);setProblem('');}}:
          preview?{label:'返回修改',run:()=>{setPreview(undefined);setProblem('');}}:
          {label:'返回密钥验证',run:()=>setConfirm('back')}}
        submit={()=>{
          if (schema) setConfirm('sync');
          else if (!preview) void submit();
          else if (needsDatabase) {
            setPreview(undefined);
            setQuery('');
            setSection('MySQL');
            setProblem('');
          }
          else if (canPlan) void submit('plan');
          else setConfirm('save');
        }}>
        {!preview && <EditorTools blocked={busy} canEdit={!busy} test={()=>void inspect('test')} edit={()=>void inspect('open')}/>}
      </ConfigActions>
    </div>;
  }
  const startup=form?.startup==='managed'?'保存后将注册并启动聊天和管理服务。':fixture?'保存后将启动聊天和管理服务。':'';
  const warning=confirm==='back'
    ? {title:'返回密钥验证？',message:'本次填写的内容将清空。可用原配置密钥重新进入向导。',confirmLabel:'返回验证'}
    : confirm==='skip'
    ? {title:'退出部署向导？',message:fixture?'试装会结束，临时数据库和实例将被清除。':'本次输入不会保存，配置密钥将失效。稍后可在终端重新运行 '+(form?.sandbox?'pnpm cli setup':'closechat setup')+'。',confirmLabel:'退出向导'}
    : confirm==='sync' && count
    ? {title:'同步数据库并保存配置？',message:'将执行已列出的 '+count+' 项变更。请确认目标库无误，已有数据已备份。MySQL 中断后会保留已完成的变更。'+startup,confirmLabel:'确认同步'}
    : {title:'保存配置？',message:form?.sandbox?'仅写入试装目录，不连接数据库。保存后配置密钥失效。':
      confirm==='sync'?'数据库结构已就绪。保存后配置密钥失效。'+startup:'本次不建表。保存后配置密钥失效，随后可在终端继续部署。',confirmLabel:'确认保存'};
  return <>
    {content()}
    <ConfigReport test={report} revision={draft?.revision??''} dirty busy={busy}
      close={()=>setReport(null)} locate={setQuery}/>
    <AppDialog open={editing} onExited={()=>{onExited();setLines('');}} onOpenChange={(_,data)=>{if(!data.open && !busy)setOriginal(null);}}>
      <DialogSurface className={styles.full}>
        <DialogBody>
          <DialogTitle>编辑配置文件 .env</DialogTitle>
          <DialogContent>
            <div className={styles.stack}>
              <Text>可修改普通配置值。请保留模板注释和保留标记，凭据在表单中填写。应用到表单后可继续预览。</Text>
              {issue && <FormError message={issue}/>}
              <ConfigText lines={lines} busy={busy} change={value=>{setLines(value);setIssue('');}}/>
            </div>
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={()=>{setLines(initialText??'');setIssue('');}}>还原文本</Button>
            <Button disabled={busy} onClick={()=>setOriginal(null)}>取消</Button>
            <Button appearance="primary" disabled={busy} onClick={()=>void inspect('edit')}>应用到表单</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </AppDialog>
    <ConfirmDialog open={!!confirm} options={{...warning,busy}} onCancel={()=>setConfirm(null)}
      onConfirm={()=>{
        if (confirm==='back') {
          setKey('');
          setDraft(undefined);
          setForm(undefined);
          setQuery('');
          setSection('服务入口');
          setProblem('');
          setErrors({});
          setConfirm(null);
        } else if (confirm) void submit(confirm);
      }}/>
  </>;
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
  return <>{header}
    <div className={styles.frame}>
      <SettingsBody className={styles.body}>
        <ConfigEditor fields={fields} section={section} setSection={setSection} query={query} setQuery={setQuery}
          write={write} busy={busy || stale} root={actor.is_root} value={linesValue}
          update={update} error={field=>details[field.key] ?? problems[field.key]}
          history={{count:history.length,content:<>
                <Text>最近 20 条记录。撤销会反向修改所选记录中的可见普通配置。凭据、补齐项和注释保留。</Text>
                {snapshot.incompleteHistory && <FormError message="版本文件缺失或无法校验，历史在此中断。"/>}
                {!history.length && <EmptyState title="暂无版本" description="通过面板或发布命令保存后会产生记录"/>}
                {history.map(version => <SettingsGroup key={version.id} title={formatDateTime(version.at)+'  /  '+version.id.slice(0,8)}>
                  <Text size={200}>操作者 {version.author === actor.account_id ? actor.username : version.author}</Text>
                  <Changes data={version}/>
                  {write && version.changes.length > 0 && <div><Button disabled={dirty || busy} onClick={()=>revert(version)}>撤销此次变更</Button></div>}
                </SettingsGroup>)}
          </>}} tools={<>
          <Text size={200} className={styles.hint}>.env　{snapshot.revision.slice(0,10)}{!write && '（只读）'}</Text>
          {dirty && <Button appearance="secondary" disabled={busy} onClick={()=>setDialog({kind:'discard'})}>放弃草稿（{count}）</Button>}
          {write && canFill && <Button disabled={busy || stale} onClick={()=>void fileRequest('repair')}>预览补齐</Button>}
          {write && <Checkbox checked={draft.fill} disabled={!canFill || busy || stale || !!draft.document}
            label={canFill ? '补齐缺失项（'+missing.length+'）并同步注释' : '部署端已禁用补齐'}
            onChange={(_,data)=>{if (data.checked) void fileRequest('repair');else change(draft.changes,false);}}/>}
          {draft.document && <Text size={200}>文件草稿已暂存，补齐范围已固定。</Text>}
          </>}>
        {message && <FormError message={message+' '+Object.values(details).join('，')}/>}
        {Object.keys(replacements).length>0 && <Text role="status">新凭据仅在本页暂存，离开环境配置将清除。保存后请在部署端重启并验证连接。</Text>}
        </ConfigEditor>
      </SettingsBody>
      {write && <ConfigActions save busy={busy} canSubmit={!blocked && dirty} label={'全部保存，预览 '+count+' 项变更'}
        submit={()=>void review(true)}>
        <EditorTools blocked={blocked} canEdit={!busy && !stale} test={()=>void review(false)} edit={()=>void fileRequest('open')}/>
      </ConfigActions>}
    </div>
    <ConfigReport test={test} revision={snapshot.revision} dirty={dirty} busy={busy}
      problem={problem} close={()=>setTest(null)} locate={setQuery}>
          {test?.trial && <div className={styles.report}>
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
    </ConfigReport>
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
              <ConfigText lines={lines} busy={busy} change={value=>{setLines(value);setIssue('');}}/>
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
