/*
 * The two applications share the view and scroll protocol. Only the admin entry
 * injects the management API and action-ticket dialog. Manuals render as React text.
 */
import { useMemo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { DialogSurface,DialogBody,DialogTitle,DialogContent,DialogActions,Button, Field, Input, Textarea, Switch, Text, Spinner, Badge, makeStyles, tokens } from '@fluentui/react-components';
import { AddRegular, ArrowClockwiseRegular, BookOpenRegular, DatabaseRegular, LockClosedRegular, PaintBrushRegular,
  PuzzlePieceRegular, SearchRegular, SettingsRegular, ShieldCheckmarkRegular } from '@fluentui/react-icons';
import { can, type AdminActor } from '@closechat/shared/admin';
import type { adminApi } from '../admin/admin-api.ts';
import type { ActionTokenControl } from '../admin/reauth.tsx';
import type { PluginForm, PluginFormField } from '@closechat/shared/plugins';
import { distribution, usable } from '../../../plugin-loader/catalog.ts';
import { compatibility, digest, hostVersion,storageChanges,
  pluginStorageTables, type Bundle, type Change, type PluginLog, type Policy, type Registry } from '../../../plugin-loader/registry.ts';
import { PLUGIN_PACKAGE_LIMIT, packageToBundle } from '../../../plugin-loader/package-file.ts';
import { activateClient, runTool } from '../../../plugin-loader/isolate.ts';
import { clientFrames,clientBindings, changeLocal, clearToolDraft, githubBundle, logs, peekToolDraft, pluginState, record, type Entry } from './runtime.ts';
import { useStore } from '../stores.ts';
import { CredentialInput, PageHeader, PageSpinner, ConfirmDialog } from '../ui.tsx';
import { type Consent, consentStore, nextReview, pendingApproval, finishConsent, reviewEntry, allowConversations, requestRight, conversationRight, useConversationAccess } from './runtime.ts';
import { AppDisclosure, ChoiceMenu, AppDialog, useDialogContent, dialogAnchor, pendingAccentStyle, triggerCenter } from '../surface-motion.tsx';
import { PageTransition } from '../motion.tsx';
import { navigate, tabResume, useRouteScroll } from '../router.tsx';
import { useAppToast } from '../feedback.tsx';
import { describeError } from '../api.ts';
import { runPluginCommand } from '../secure-projection.ts';

type Admin = { actor: AdminActor; api: typeof adminApi; ask: ActionTokenControl['ask']; storage:(ready:boolean,bundle:Bundle)=>ReactNode };
const policyNames: Record<Policy,string> = { recommended:'推荐启用',required:'功能必需',optional:'自行启用',forbidden:'禁止启用' };
const compatNames = {compatible:'兼容',incompatible:'不兼容',undeclared:'未验证', 'invalid-range':'声明有误'};
const permissions = {
  'ui.message.bubble.v1':'调整消息气泡外观和快捷按钮','ui.feedback.v1':'操作成功时短暂显示全屏动画',
  'ui.view.v1':'生成交互式设置页','ui.message.badge.v1':'显示消息保护状态',
  'storage.sealed.v1':'读写本插件的账号加密设置','auth.password.v1':'生成和校验独立口令及恢复码',
  'auth.passkey.v1':'请求系统登记和验证通行密钥','message.selection.v1':'读取本人选中的消息',
  'message.authorize.v1':'验证受保护消息的操作，决定本人副本是否继承保护',
  'message.scan.v1':'按请求扫描本人可见的历史文字','message.collection.v1':'统计本人受保护的消息，经验证后分页查看与定位','message.active.v1':'仅为已打开的会话临时显示新命中的消息',
  'message.observe.v1':'在入库时检查新消息文字',
  'events.protection.v1':'将保护变更通知本账号的其他设备',
  'theme.tokens.v1':'为隔离页面定义主题令牌别名','theme.palette.v1':'提供强调色', 'settings.page.v1':'添加设置页面', 'ui.surface.v1':'在隔离框架中提供自定义界面',
  'message.validate.v1':'按长度、图片数量及转发类型检查新消息', 'message.limit.v1':'限制发送长度', 'message.protect.v1':'检查新消息并保护内容',
  'message.before_send.v1':'在消息写入前检查或改写正文', 'message.after_send.v1':'在消息写入后接收发送事件',
  'ui.shortcut.v1':'在聊天顶栏、消息菜单和多选操作栏添加入口',
  'ui.interaction.v1':'响应聊天操作并读取所选消息的序号、类型和发送方向',
  'message.text.v1':'操作时读取所选未保护消息的部分正文',
  'ui.action.v1':'在聊天顶栏、消息菜单或多选操作栏直接执行服务端命令',
  'ui.chat.toolbar.v1':'在会话顶栏添加操作入口',
  'ui.message.menu.v1':'在消息菜单与气泡上添加标记',
  'ui.selection.menu.v1':'在多选操作栏添加批量操作',
  'server.command.v1':'执行服务端命令', 'storage.kv.v1':'保存按账号隔离的插件数据', 'storage.objects.v1':'按账号读写插件私有对象桶', 'storage.schema.v1':'声明插件数据表结构',
  'storage.data.v1':'读写自己声明的插件数据表',
  'client.conversations.v1':'在设置页读取会话名称列表',
  'http.route.v1':'提供需要登录的服务器 HTTP 接口', 'http.public.v1':'提供无需登录的公开 HTTP 接口',
  'server.task.v1':'按固定周期在服务器运行任务', 'network.fetch.v1':'访问清单声明的外部 HTTPS 地址',
  'server.rpc.v1':'调用清单声明过的其他插件服务', 'server.rpc.provide.v1':'向其他插件提供声明过的服务',
};
const slots = { 'appearance.accent':'个性化', 'settings.page':'设置导航', 'chat.toolbar':'会话顶栏',
  'primary.navigation':'主导航', 'message.context':'消息菜单', 'selection.toolbar':'多选操作栏', 'message.badge':'气泡标记', 'message.bubble':'消息气泡' };
const categories = { appearance:'外观', privacy:'隐私', productivity:'效率', integration:'集成', utility:'工具' };
const dependencyLabel = (list: Bundle['requires']) => list.map(dep => typeof dep === 'string' ? dep : dep.id + ' ' + dep.version).join('、') || '无';
const useStyles = makeStyles({
  scroll:{flexGrow:1,minHeight:0,overflowY:'auto',overflowX:'hidden',backgroundColor:tokens.colorNeutralBackground2},
  body:{display:'flex',flexDirection:'column',minHeight:'100%',gap:'16px',margin:'0 auto',maxWidth:'1080px',padding:'18px 24px 40px',
    boxSizing:'border-box',width:'100%',overflowWrap:'anywhere','@media (max-width:600px)':{padding:'12px'}},
  grid:{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(min(390px,100%),1fr))',gap:'14px'},
  card:{display:'flex',flexDirection:'column',minWidth:0,gap:'12px',padding:'18px',backgroundColor:tokens.colorNeutralBackground1,
    border:'1px solid '+tokens.colorNeutralStroke2,borderRadius:tokens.borderRadiusLarge},
  row:{display:'flex',flexWrap:'wrap',gap:'8px',alignItems:'center',minWidth:0},
  form:{display:'grid',gap:'14px',minWidth:0},
  foot:{display:'flex',flexWrap:'wrap',marginTop:'auto',alignItems:'center',gap:'8px'},
  fill:{flex:'1 1 100px',minWidth:0},
  icon:{display:'grid',placeItems:'center',height:'54px',width:'54px',fontSize:'30px',flexShrink:0,backgroundColor:tokens.colorBrandBackground2,
    color:tokens.colorBrandForeground1,borderRadius:tokens.borderRadiusLarge},
  title:{display:'block',margin:'0',fontSize:'16px',lineHeight:'22px',fontWeight:tokens.fontWeightSemibold},
  sticky:{position:'sticky',top:0,zIndex:2,backgroundColor:tokens.colorNeutralBackground2,margin:0,padding:'12px 0',fontSize:'16px'},
  muted:{color:tokens.colorNeutralForeground3,fontSize:tokens.fontSizeBase200},
  identity:{display:'grid',gridTemplateColumns:'auto minmax(0,1fr)',alignItems:'center',
    columnGap:tokens.spacingHorizontalM,marginBlock:'8px 16px',overflowWrap:'anywhere'},
  byline:{display:'grid',gridTemplateColumns:'max-content minmax(0,1fr)',alignItems:'baseline',
    columnGap:tokens.spacingHorizontalS,rowGap:tokens.spacingVerticalXXS,margin:'4px 0 0',
    fontSize:tokens.fontSizeBase200,lineHeight:tokens.lineHeightBase200,
    color:tokens.colorNeutralForeground3,'& dd':{margin:0,color:tokens.colorNeutralForeground2}},
  pair:{display:'grid',gridTemplateColumns:'minmax(72px,25%) minmax(0,1fr)',gap:'10px',borderBottom:'1px solid '+tokens.colorNeutralStroke2,paddingBottom:'10px'},
  manual:{lineHeight:'1.75',fontSize:'15px','& h3':{margin:'22px 0 8px',fontSize:'18px'},
    '& h3[data-depth="1"]':{fontSize:'24px',marginTop:'4px'},'& p':{margin:'6px 0'},'& a':{color:tokens.colorBrandForegroundLink},
    '& code':{fontFamily:tokens.fontFamilyMonospace,backgroundColor:tokens.colorNeutralBackground3,padding:'2px 4px'},
    '& pre':{backgroundColor:tokens.colorNeutralBackground3,padding:'12px',overflowX:'auto'},
    '& blockquote':{margin:'8px 0',paddingLeft:'12px',borderLeft:'3px solid '+tokens.colorBrandStroke1}},
  tags:{display:'flex',gap:'8px',flexWrap:'wrap',alignItems:'center',color:tokens.colorNeutralForeground2,fontSize:'12px'},
  hero:{display:'flex',flexWrap:'wrap',gap:'14px',alignItems:'center',paddingBlock:'8px'},
  intro:{display:'grid',justifyItems:'center',textAlign:'center',gap:'18px',margin:'clamp(12px,9vh,120px) auto',maxWidth:'430px'},
  warn:{padding:'14px',backgroundColor:tokens.colorStatusWarningBackground1,borderRadius:tokens.borderRadiusMedium,textAlign:'left'},
  storageNotice:{display:'grid',gap:'4px',padding:'10px 12px',borderRadius:tokens.borderRadiusMedium,backgroundColor:tokens.colorStatusDangerBackground1,color:tokens.colorStatusDangerForeground1,textAlign:'left',overflowWrap:'anywhere'},
  storageNoticeTitle:{display:'block',fontWeight:tokens.fontWeightSemibold},
  storageNoticeDetail:{display:'block',lineHeight:'1.55'},
  console:{flexGrow:1,minHeight:0,overflowY:'auto',padding:'14px',fontFamily:tokens.fontFamilyMonospace,backgroundColor:tokens.colorNeutralBackground3,
    fontSize:'13px',lineHeight:'1.8',overflowWrap:'anywhere',borderRadius:tokens.borderRadiusMedium,'& [data-level=error]':{color:tokens.colorStatusDangerForeground1},
    '& [data-level=warning]':{color:tokens.colorStatusWarningForeground1},'& [data-level=info]':{color:tokens.colorBrandForeground1}},
  logBody:{display:'flex',flexDirection:'column',gap:'14px',padding:'16px',flexGrow:1,minHeight:0},
  badgeWrap:{position:'relative',display:'inline-flex',flexShrink:0},
  dbBadge:{position:'absolute',top:'-7px',right:'-7px',pointerEvents:'none'},
});

function Intro({admin, accept}:{admin:boolean;accept:()=>void}) {
  const s=useStyles();
  return <div className={s.intro}><span className={s.icon}><PuzzlePieceRegular /></span>
    <Text weight="semibold" size={600}>开始使用插件</Text>
    <Text>{admin?'在这里管理服务器能力、分发版本和客户端策略。':'本机插件只影响此账号在当前浏览器的体验。托管版本由服务器维护。'}</Text>
    <div className={s.warn}>安装前请核对来源、权限与版本。摘要只能用于对比内容。未签名的插件无法证明作者身份。{admin?'启用发送限制会影响所有账号。':'关闭本机入口不会撤销服务端的访问限制。'}</div>
    <Button appearance="primary" onClick={accept}>我已了解，进入插件管理</Button></div>;
}

function ScrollBody({children,ready}:{children:ReactNode;ready:boolean}) {
  const s=useStyles();
  const body=useRouteScroll({anchor:'data-plugin', ready});
  return <div className={s.scroll} ref={body} data-plugin-scroll=""><div className={s.body}>{children}</div></div>;
}

// Public manuals use a bounded, text-only Markdown subset. Never mount HTML or fetch images.
function Manual({text}:{text:string}) {
  const styles=useStyles();
  const nodes:ReactNode[]=[];
  const lines=text.split(/\r?\n/);
  function inline(line:string) {
    return line.split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*|!?\[[^\]]{1,160}\]\(https:\/\/[^)\s]+\))/g).map((part,i)=>{
      if (part.startsWith('\x60') && part.endsWith('\x60')) return <code key={i}>{part.slice(1,-1)}</code>;
      if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{part.slice(2,-2)}</strong>;
      const link=/^!?\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/.exec(part);
      if (link) return <a key={i} href={link[2]} rel="noreferrer noopener" target="_blank">{link[1]}</a>;
      return part;
    });
  }
  for (let i=0;i<lines.length;i++){
    const line=lines[i]!;
    const heading=/^(#{1,4})\s+(.+)$/.exec(line);
    if (line.startsWith('\x60\x60\x60')) {
      const code:string[]=[];
      while (++i<lines.length && !lines[i]!.startsWith('\x60\x60\x60')) code.push(lines[i]!);
      nodes.push(<pre key={i}><code>{code.join('\n')}</code></pre>);
    } else if (heading) {
      nodes.push(<h3 key={i} data-depth={heading[1]!.length}>{inline(heading[2]!)}</h3>);
    } else if (/^[-*] /.test(line)) {
      const items=[];
      while(i<lines.length && /^[-*] /.test(lines[i]!)) {
        items.push(<li key={i}>{inline(lines[i]!.slice(2))}</li>); i++;
      }
      nodes.push(<ul key={--i}>{items}</ul>);
    } else if (line.startsWith('> ')) nodes.push(<blockquote key={i}>{inline(line.slice(2))}</blockquote>);
    else if (line.trim()) nodes.push(<p key={i}>{inline(line)}</p>);
  }
  return <article className={styles.manual} data-plugin-readme="">{nodes}</article>;
}

function PluginIcon({id,icon}:{id:string;icon?:Bundle['icon']}) {
  const s=useStyles();
  const kind=icon;
  return <span className={s.icon} aria-hidden="true">{kind==='palette'?<PaintBrushRegular/>:kind==='lock'?<LockClosedRegular/>:kind==='shield'?<ShieldCheckmarkRegular/>:<PuzzlePieceRegular/>}</span>;
}

type Review = {bundle:Bundle;rights:readonly string[];title:string;detail:string;approve:string;anchor?:Consent['anchor']};
function PermissionDialog({item,busy,cancel,approve}:{item:Review|null;busy:boolean;cancel:()=>void;approve:()=>void}){
  const s=useStyles();
  const {content,onExited}=useDialogContent(item);
  if(!content)return null;
  const b=content.bundle;
  return <AppDialog open={!!item} onExited={onExited} onOpenChange={(_,d)=>{if(item&&!d.open&&!busy)cancel();}}>
    <DialogSurface ref={(node:HTMLDivElement|null)=>{if(node){node.inert=!item;dialogAnchor(node,content.anchor);}}}>
      <DialogBody>
        <DialogTitle>{content.title}</DialogTitle>
        <DialogContent>
          <div className={s.identity}>
            <PluginIcon id={b.id} icon={b.icon}/>
            <div>
              <div className={s.row}>
                <strong className={s.title}>{b.name}</strong>
                <Badge appearance="outline" aria-label={'插件版本 '+b.version}>v{b.version}</Badge>
              </div>
              <dl className={s.byline}>
                <dt>作者</dt><dd><bdi>{b.author}</bdi></dd>
                <dt>插件标识</dt><dd dir="ltr">{b.id}</dd>
              </dl>
            </div>
          </div>
          <Text>{content.detail}</Text>
          <ul style={{listStyle:'none',padding:0,margin:'12px 0 0'}}>
            {content.rights.map(k=><li key={k} style={{borderTop:'1px solid '+tokens.colorNeutralStroke2,paddingBlock:10,overflowWrap:'anywhere'}}>
              {permissions[k as keyof typeof permissions]??k}
            </li>)}
          </ul>
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={cancel}>稍后再说</Button>
          <Button appearance="primary" disabled={busy} style={busy?pendingAccentStyle:undefined}
            icon={busy?<Spinner size="tiny"/>:null} onClick={approve}>{content.approve}</Button>
        </DialogActions>
      </DialogBody>
    </DialogSurface>
  </AppDialog>;
}

// Render once above the route tree. Hidden tabs and existing modal operations
// yield priority. No focus polling or component-owned catalog requests.
export function PluginConsent(){
  const state=useStore(pluginState),current=useStore(consentStore);
  const [busy,setBusy]=useState(false);
  const toast=useAppToast();
  useEffect(()=>{
    if(busy)return;
    if(current){
      if(!state.entries.includes(current.entry)||current.valid?.()===false)finishConsent(current,false);
      return;
    }
    if(state.failed||state.syncing||state.pending)return;
    const show=()=>{
      if(document.hidden||!document.hasFocus()||document.querySelector('[role="dialog"],[role="alertdialog"]'))return;
      const entry=nextReview(state.entries);
      if(entry)reviewEntry(entry);
    };
    if(!nextReview(state.entries))return;
    const observer=new MutationObserver(show);
    const watch=()=>{
      observer.disconnect();
      if(!document.hidden&&document.hasFocus()){
        show();
        if(!consentStore.get())observer.observe(document.body,{childList:true,subtree:true});
      }
    };
    window.addEventListener('focus',watch);
    window.addEventListener('blur',watch);
    document.addEventListener('visibilitychange',watch);
    watch();
    return ()=>{
      observer.disconnect();
      window.removeEventListener('focus',watch);
      window.removeEventListener('blur',watch);
      document.removeEventListener('visibilitychange',watch);
    };
  },[state,current,busy]);
  const item=useMemo(()=>{
    if(!current)return null;
    const {entry:e,permission,anchor}=current;
    return {bundle:e.bundle,anchor,rights:permission?[permission]:e.added?.length?e.added:e.bundle.permissions,
      title:permission?'允许插件访问？':e.added?.length?'确认新增权限':'重新确认插件权限',
      detail:permission?'仅对当前账号在此浏览器生效，可在插件详情中撤回。':
        (e.added?.length?'此版本需要以下新增权限。':'管理员已更新分发策略，请重新确认以下权限。')+
        (e.hasServer?'你的选择仅影响本机客户端，服务端由管理员管理。':'确认后才会在本机启用。'),
      approve:permission?'允许':'允许并启用'};
  },[current]);
  async function approve(){
    if(!current||busy||consentStore.get()!==current)return;
    const e=current.entry;
    setBusy(true);
    try{
      if(current.valid?.()===false)throw Error('plugin_stale');
      if(current.permission)allowConversations(e,true);
      else await changeLocal({action:'configure',id:e.bundle.id,revision:state.revision,enabled:true,policy:e.policy,reason:e.reason},e);
      finishConsent(current,true);
    }catch(error){
      toast.error('未能授权',error);
      if(!pluginState.get().entries.includes(e))finishConsent(current,false);
    }finally{setBusy(false);}
  }
  return <PermissionDialog item={item} busy={busy} cancel={()=>{if(current&&!busy)finishConsent(current,false,true);}} approve={()=>void approve()}/>;
}

function ConversationAccess({entry}:{entry:Entry}){
  const granted=useConversationAccess(entry),toast=useAppToast();
  return <Switch checked={granted} aria-label="允许读取会话列表" onChange={(event,d)=>{
    if(d.checked)void requestRight(entry,conversationRight,triggerCenter(event.target),()=>true);
    else try{allowConversations(entry,false);}catch(error){toast.error('未能撤回权限',error);}
  }}/>;
}

function Readiness({entry,admin,ready}:{entry:Entry;admin:boolean;ready:boolean|undefined}) {
  const s=useStyles();
  if (ready!==false) return null;
  if (entry.hasServer) return <div role="status" className={s.warn}>{admin?'插件基础表尚未建立。请在部署主机审阅并应用基础结构计划，插件数据结构可在本页另行同步。':'插件存储尚未就绪。请联系管理员完成升级，随后刷新此插件。'}</div>;
  if (admin) return <div role="status" className={s.muted}>服务器尚未建立分发目录。本机使用不受影响。</div>;
  return null;
}

function StorageNotice({tables,detail}:{tables:readonly string[];detail:string}) {
  const s=useStyles();
  return <div role="alert" className={s.storageNotice} data-plugin-storage-alert="true">
    <Text className={s.storageNoticeTitle}>数据库尚未同步，插件已停止加载</Text>
    <Text size={200} className={s.storageNoticeDetail}>缺少数据表：{tables.join('、') || '未返回表名'}。{detail}</Text>
  </div>;
}

function Manifest({bundle:b,server,entry}:{bundle:Bundle;server:boolean;entry?:Entry}) {
  const s=useStyles();
  const range=(server && b.server)||!b.client ? b.engines.server : b.engines.client;
  const fields = [
    ['插件标识',b.id],['版本',b.version],['作者',b.author],['宿主 API',String(b.apiVersion)],
    ['类别',b.category?categories[b.category]:undefined],['许可证',b.license],['主页',b.homepage],
    ['当前宿主',hostVersion+'（'+compatNames[compatibility(range)]+'）'],['服务端范围',b.engines.server],['客户端范围',b.engines.client],
    ['支持平台',b.platforms.join('　')],['宿主服务',b.services?.join('、')||'无'],['必需插件',dependencyLabel(b.requires)],['可选插件',dependencyLabel(b.optional)],
    ['扩展位置',b.client?.slots.map(k=>slots[k]).join('、')],['消息长度限制',b.server?.maxLength?.toString()],
    ['插件界面',b.client?.surfaces?.map(s=>s.title+'（'+s.slot+'）').join('；')],
    ['HTTP 路由',b.server?.routes?.map(r=>r.method+' '+r.path+(r.auth==='public'?'（公开）':'（需登录）')).join('；')],
    ['定时任务',b.server?.tasks?.map(t=>t.name+'，每 '+t.every+' 秒').join('；')],
    ['出网来源',b.server?.network?.map(o=>{try{return new URL(o).origin;}catch{return o;}}).join('；')],
    ['运行范围',b.client ? (b.server || b.engines.server ? '客户端与服务端' : '客户端') : '服务端'],
  ];
  return <><article className={s.card}>
    <div className={s.hero}><PluginIcon id={b.id} icon={b.icon}/><div className={s.fill}><Text size={500} weight="semibold">{b.name}</Text>
      <div className={s.tags}><span>作者 {b.author}</span><Badge appearance="outline">插件版本 {b.version}</Badge></div></div></div>
    <Text>{b.description}</Text></article>
    <section><h2 className={s.sticky}>插件行为</h2><div className={s.card}>
      {b.storage?.buckets?.map(bucket=><div key={bucket.name} className={s.pair}><strong>对象桶 {bucket.name}</strong>
        <span>每账号 {bucket.quotaBytes.toLocaleString()} 字节</span></div>)}
      {b.permissions.map(k=><div key={k} className={s.pair}><strong>{permissions[k]}</strong><code>{k}</code>
        {entry?.active&&!server&&k===conversationRight?<ConversationAccess entry={entry}/>:null}</div>)}
      {b.client?.slots.map(k=><div key={k} className={s.pair}><span>{slots[k]}</span><code>{k}</code></div>)}
    </div></section>
    <section><h2 className={s.sticky}>信息与依赖</h2><div className={s.card}>
      {fields.map(([label,value])=>value?<div key={label} className={s.pair}><span>{label}</span><span>{value}</span></div>:null)}
    </div></section><section><h2 className={s.sticky}>使用文档</h2><div className={s.card}>
      <Text size={200} className={s.muted}>README.md</Text><Manual text={b.readme}/></div></section></>;
}

function PolicyForm({entry,save,busy}:{entry:Entry;save:(policy:Policy,reason:string,config:ReturnType<typeof distribution>)=>void;busy:boolean}) {
  const s=useStyles();
  const [policy,setPolicy]=useState(entry.policy);
  const [reason,setReason]=useState(entry.reason);
  const [config,setConfig]=useState(()=>distribution(entry));
  const changed=JSON.stringify(config)!==JSON.stringify(distribution(entry));
  const missing=['required','forbidden'].includes(policy)&&!reason.trim();
  return <section className={s.card}><Text weight="semibold">{entry.bundle.name}</Text>
    <Field label="客户端策略"><ChoiceMenu value={policy} options={(Object.keys(policyNames) as Policy[]).map(value=>({value,label:policyNames[value]}))} onChange={setPolicy}/></Field>
    <Field label="向使用者说明原因" validationMessage={missing?'此策略需要说明原因':null} validationState={missing?'error':'none'}>
      <Input maxLength={200} value={reason} onChange={(_,v)=>setReason(v.value)}/></Field>
    <Switch label="自动下载客户端资源" checked={config.automatic} disabled={policy==='forbidden'} onChange={(_,d)=>setConfig({...config,automatic:d.checked})}/>
    <Switch label="默认启用" checked={policy==='required'||(policy!=='forbidden'&&config.defaultEnabled)} disabled={policy==='required'||policy==='forbidden'} onChange={(_,d)=>setConfig({...config,defaultEnabled:d.checked})}/>
    <Switch label="重新提示已选择的用户" checked={config.prompt!==distribution(entry).prompt}
      onChange={(_,d)=>setConfig({...config,prompt:distribution(entry).prompt+Number(d.checked)})}/>
    <Text>启用时按需下载。重新提示会请求用户再次选择。已有授权不涵盖新增权限。</Text>
    <div><Button disabled={busy||missing||(!changed&&policy===entry.policy&&reason===entry.reason)} appearance="primary" onClick={()=>save(policy,reason.trim(),config)}>保存策略</Button></div></section>;
}

type FormValue = string | boolean;
type FormResult = string | number | boolean | null;

function emptyForm(form: PluginForm): Record<string, FormValue> {
  const values: Record<string, FormValue> = {};
  for (const field of form.fields) {
    values[field.name] = field.type === 'boolean' ? false : field.type === 'select' ? (field.options?.[0]?.value ?? '') : '';
  }
  return values;
}

function loadedForm(form: PluginForm, output: unknown): Record<string, FormValue> | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null;
  const record = output as Record<string, unknown>;
  const values = emptyForm(form);
  for (const field of form.fields) {
    if (!(field.name in record)) continue;
    const value = record[field.name];
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') return null;
      values[field.name] = value;
    } else if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      values[field.name] = String(value);
    } else if (field.type === 'select') {
      if (typeof value !== 'string' || !field.options?.some(option => option.value === value)) return null;
      values[field.name] = value;
    } else if (typeof value === 'string' && (field.maxLength === undefined || value.length <= field.maxLength)) {
      values[field.name] = value;
    } else return null;
  }
  return values;
}

function formPayload(form: PluginForm, values: Record<string, FormValue>): { payload: Record<string, FormResult>; errors: Record<string, string> } {
  const payload: Record<string, FormResult> = {};
  const errors: Record<string, string> = {};
  for (const field of form.fields) {
    const value = values[field.name];
    if (field.type === 'boolean') {
      if (field.required && value !== true) errors[field.name] = '请确认此项';
      payload[field.name] = value === true;
    } else if (field.type === 'number') {
      const text = String(value ?? '').trim();
      if (!text) {
        if (field.required) errors[field.name] = '请填写此项';
        payload[field.name] = null;
      } else {
        const number = Number(text);
        if (!Number.isFinite(number)) errors[field.name] = '请输入有效数字';
        payload[field.name] = number;
      }
    } else {
      const text = String(value ?? '');
      if (field.required && !text.trim()) errors[field.name] = field.type === 'select' ? '请选择一项' : '请填写此项';
      if (field.maxLength !== undefined && text.length > field.maxLength) errors[field.name] = '最多 ' + field.maxLength + ' 个字符';
      if (field.type === 'select' && !field.options?.some(option => option.value === text)) errors[field.name] = '请选择一项';
      payload[field.name] = text;
    }
  }
  return { payload, errors };
}

function PluginFormCard({bundle, form}:{bundle:Bundle;form:PluginForm}) {
  const s=useStyles(), toast=useAppToast();
  const [values,setValues]=useState<Record<string,FormValue>>(()=>emptyForm(form));
  const [errors,setErrors]=useState<Record<string,string>>({});
  const [result,setResult]=useState<string>();
  const [busy,setBusy]=useState(false);
  const [loading,setLoading]=useState(Boolean(form.load));
  const [loadFailed,setLoadFailed]=useState(false);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    let live=true;
    setErrors({});setResult(undefined);setLoadFailed(false);
    const defaults=emptyForm(form);
    setValues(defaults);
    if(!form.load){setLoading(false);return;}
    setLoading(true);
    void runPluginCommand(bundle.id,form.load,{values:defaults}).then(output=>{
      if(!live)return;
      const next=loadedForm(form,output);
      if(!next)throw Error('plugin_response');
      setValues(next);setLoading(false);
    }).catch(()=>{
      if(live){setLoading(false);setLoadFailed(true);}
    });
    return ()=>{live=false;};
  },[bundle.id,form,attempt]);
  function field(field:PluginFormField) {
    const error=errors[field.name];
    const value=values[field.name];
    const invalid:{validationState:'error'|'none';validationMessage:string|null}={validationState:error?'error':'none',validationMessage:error??null};
    if(field.type==='boolean') return <div key={field.name}>
      <Switch label={field.label} checked={value===true} disabled={busy||loading||loadFailed} onChange={(_,d)=>setValues(prev=>({...prev,[field.name]:d.checked}))}/>
      {error?<Text role='alert'>{error}</Text>:null}</div>;
    if(field.type==='select') return <Field key={field.name} label={field.label} required={field.required===true} {...invalid}>
      <ChoiceMenu options={field.options ?? []} value={String(value??'')} disabled={busy||loading||loadFailed}
        onChange={next=>setValues(prev=>({...prev,[field.name]:next}))}/></Field>;
    if(field.type==='textarea') return <Field key={field.name} label={field.label} required={field.required===true} {...invalid}>
      <Textarea value={String(value??'')} placeholder={field.placeholder} maxLength={field.maxLength??4096} disabled={busy||loading||loadFailed}
        onChange={(_,d)=>setValues(prev=>({...prev,[field.name]:d.value}))}/></Field>;
    if(field.type==='secret') return <Field key={field.name} label={field.label} required={field.required===true} {...invalid}>
      <CredentialInput value={String(value??'')} placeholder={field.placeholder} maxLength={field.maxLength??4096} autoComplete='off' disabled={busy||loading||loadFailed}
        onChange={(_,d)=>setValues(prev=>({...prev,[field.name]:d.value}))}/></Field>;
    return <Field key={field.name} label={field.label} required={field.required===true} {...invalid}>
      <Input type={field.type==='number'?'number':'text'} value={String(value??'')} placeholder={field.placeholder} maxLength={field.maxLength??4096} disabled={busy||loading||loadFailed}
        onChange={(_,d)=>setValues(prev=>({...prev,[field.name]:d.value}))}/></Field>;
  }
  function submit() {
    if(busy||loading||loadFailed)return;
    const {payload,errors:invalid}=formPayload(form,values);
    setErrors(invalid);
    if(Object.keys(invalid).length)return;
    setBusy(true);
    void runPluginCommand(bundle.id,form.action,{values:payload}).then(output=>{
      setResult(typeof output==='string'?output:'已保存');
      record(bundle.id,'设置表单已保存 '+form.id);
      setValues(prev=>{const next={...prev};for(const field of form.fields)if(field.type==='secret')next[field.name]='';return next;});
    }).catch(error=>{toast.error(bundle.name,error);record(bundle.id,'设置表单保存失败 '+form.id,'error');})
      .finally(()=>setBusy(false));
  }
  return <section className={s.card} data-plugin-form={form.id}>
    <Text weight='semibold'>{form.title}</Text>
    {form.description?<Text className={s.muted}>{form.description}</Text>:null}
    {loading?<PageSpinner/>:loadFailed?<div role='alert' className={s.row}>
      <Text>无法读取当前设置，请检查插件状态后重试。</Text>
      <Button onClick={()=>setAttempt(n=>n+1)}>重新读取</Button></div>:<form className={s.form} onSubmit={event=>{event.preventDefault();submit();}}>
      {form.fields.map(field)}
      <div><Button type='submit' appearance='primary' disabled={busy}>{busy?'保存中…':(form.submitLabel??'保存')}</Button></div>
    </form>}
    {result?<Text role='status'>{result}</Text>:null}
  </section>;
}

function ToolPage({entry,preview=false}:{entry:Entry;preview?:boolean}) {
  const s=useStyles();
  const [input,setInput]=useState(()=>peekToolDraft(entry.bundle.id) ?? '');
  useEffect(()=>{ clearToolDraft(entry.bundle.id); },[entry.bundle.id]);
  const [result,setResult]=useState<string>();
  const [busy,setBusy]=useState(false);
  const b=entry.bundle;
  const commands=entry.commands ?? [];
  const description=preview?b.client?.page:clientBindings(b).page ?? b.client?.page;
  if (!entry.active) return <Text>请先启用插件。</Text>;
  const execute=async()=>{
    setBusy(true);
    try {
      const output=await runTool(b,input);
      setResult(output);
      record(b.id,'工具运行完成');
    } catch(error) {
      setResult('运行失败。请检查插件入口、输出类型和运行时限。');
      record(b.id,'工具运行失败','error',clientFrames(b,error));
    } finally { setBusy(false); }
  };
  const executeCommand=async(name:string)=>{
    setBusy(true);
    try {
      const output=await runPluginCommand(b.id,name,{ text: input });
      setResult(typeof output==='string' ? output : JSON.stringify(output));
      record(b.id,'服务端命令已执行 '+name);
    } catch (error) {
      setResult(describeError(error));
      record(b.id,'服务端命令失败 '+name,'error');
    } finally { setBusy(false); }
  };
  return <><article className={s.card}>
    <Text weight="semibold">{b.name}</Text>
    {description?<Text>{description}</Text>:null}
    {b.client?.program && b.client?.page && <><Field label="本次输入" hint="只有此处的文字会交给插件，最多 4096 个字符。">
      <Textarea value={input} maxLength={4096} onChange={(_,d)=>setInput(d.value)}/></Field>
      <div><Button appearance="primary" disabled={busy} onClick={()=>void execute()}>运行</Button></div>
      </>}
    {commands.length>0 && <><Text>服务端命令</Text><div className={s.row}>{commands.map(command=><Button key={command.name}
      data-plugin-command={command.name} disabled={busy} onClick={()=>void executeCommand(command.name)}>{command.label}</Button>)}</div>
      {commands.some(command=>command.description) && <Text size={200} className={s.muted}>{commands.map(command=>command.description).filter(Boolean).join('　')}</Text>}</>}
    {result!==undefined && <Text role="status">{result}</Text>}
  </article>
    {!preview && (b.client?.forms ?? []).map(form=><PluginFormCard key={b.id+':'+form.id} bundle={b} form={form}/>)}</>;
}

type FileAccess = {getFile:()=>Promise<File>};
function DebugPanel() {
  const s=useStyles();
  const [handle,setHandle]=useState<FileAccess>();
  const [current,setCurrent]=useState<{entry:Entry;hash:string;info:string}>();
  const [issue,setIssue]=useState('');
  const picker=(window as Window & {showOpenFilePicker?:()=>Promise<FileAccess[]>}).showOpenFilePicker;
  useEffect(()=>{
    if (!handle) return;
    let live=true,previous='',running=false,approved='';
    async function read() {
      if (!handle || running) return;
      running=true;
      try {
        const file=await handle.getFile();
        if (file.size>PLUGIN_PACKAGE_LIMIT) throw Error();
        const bundle=packageToBundle(new Uint8Array(await file.arrayBuffer()),true);
        if (!bundle.client?.program || bundle.requires.length) throw Error();
        const signature=[bundle.id,...bundle.permissions.slice().sort()].join('/');
        if (approved && approved!==signature) throw Error();
        approved=signature;
        const hash=await digest(bundle);
        if (!live || hash===previous) return;
        const output=await activateClient(bundle);
        if (!live) return;
        previous=hash;
        setIssue('');
        setCurrent({hash,info:output.page??output.appearance?.hint??'',entry:{
          bundle,active:true,enabled:true,source:'本机安装',policy:'optional',reason:'',hasServer:!!bundle.server,
          commands:bundle.server?.commands ?? [],
        }});
        record(bundle.id,'调试版本已重载');
      } catch {
        if (live) setIssue('无法重载。请检查文件、标识、权限和入口，变更权限后须重新选择文件。');
      } finally {running=false;}
    }
    void read();
    const timer=window.setInterval(read,1200);
    return ()=>{live=false;clearInterval(timer);};
  },[handle]);
  if (!picker) return <Text>此浏览器不支持文件监听。可在独立工程运行 pnpm run debug。</Text>;
  return <section className={s.card}><Text weight="semibold">开发调试</Text>
    <Text>选择自己构建的安装包，监听内容变化。只试运行无依赖的客户端入口，不写入安装目录，不执行服务端代码。</Text>
    <div className={s.row}><Button onClick={async()=>{
      try {
        const [next]=await picker.call(window);
        if (next){setHandle(next);setCurrent(undefined);setIssue('');}
      } catch {setIssue('未能打开安装包。');}
    }}>选择调试包</Button>
    {handle && <Button onClick={()=>{setHandle(undefined);setCurrent(undefined);setIssue('');}}>停止调试</Button>}</div>
    {issue && <Text role="alert">{issue}</Text>}
    {current && <><code>{current.hash}</code><Text>{current.info}</Text>
      {current.entry.bundle.client?.page && <ToolPage key={current.hash} entry={current.entry} preview/>}
      <div className={s.row}>{current.entry.bundle.client?.colors?.map(([id,label,color])=>
        <span key={id} style={{borderBottom:'6px solid '+color,padding:'8px'}}>{label}</span>)}</div></>}
  </section>;
}

export function PluginCenter({base,path,admin}:{base:string;path:string;admin?:Admin}) {
  const s=useStyles(), toast=useAppToast();
  const client=useStore(pluginState);
  const [registry,setRegistry]=useState<(Registry & {ready:boolean})|null>(null);
  const [error,setError]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const [review,setReview]=useState<{bundle:Bundle;hash:string}|null>(null);
  const [approval,setApproval]=useState<(Review&{change:Change})|null>(null);
  useEffect(()=>setApproval(null),[path,review]);
  const [source,setSource]=useState('');
  const [remove,setRemove]=useState<Entry|null>(null);
  const [query,setQuery]=useState(()=>tabResume.read<string>(base+':query')??'');
  const consent='closechat.plugins.notice.v1.'+(admin?'admin':'client');
  const [intro,setIntro]=useState(()=>{try{return !localStorage.getItem(consent);}catch{return true;}});
  const [id,sub]=path.slice(base.length).split('?')[0]!.split('/').filter(Boolean);
  const api=admin?.api;
  useEffect(()=>{
    if(!api) return;
    let valid=true;
    setError(false);
    void api.plugins().then(data=>{if(valid)setRegistry(data);}).catch(()=>{if(valid)setError(true);});
    return ()=>{valid=false;};
  },[api,refresh]);
  useEffect(()=>{ if(id!=='install') setReview(null); },[id]);
  const entries:Entry[]=admin?(registry?.items??[]).map(i=>({...i,active:i.enabled,hasServer:!!i.bundle.server,
    commands:i.bundle.server?.commands ?? [],
    source:i.preinstalled?'内置':'服务器托管'})):client.entries;
  const pending=admin?!registry&&!error:client.pending;
  const ready=admin?registry?.ready:client.ready;
  const readyForEntry=client.failed&&!admin?undefined:ready;
  const allowed=!admin || (ready && (admin.actor.is_root || can(admin.actor.role,'plugins.write')));
  const selected=entries.find(e=>e.bundle.id===id);
  const revision=admin?registry?.revision??0:client.revision;

  const databasePage=admin && sub==='database';
  const title=databasePage?'数据库':id==='client-install'&&admin?'客户端自动安装':id==='install'?'安装与更新':id==='policy'?'客户端策略':selected?.bundle.name??'插件管理';
  const actions=(entry:Entry,action:Change['action']='configure'):Change=>({ action,id:entry.bundle.id,revision,
    enabled:entry.active,policy:entry.policy,reason:entry.reason });
  const save=async (change:Change,reviewed?:Bundle)=>{
    if(!allowed||busy)return;
    setBusy(true);
    try{
      if(admin){
        const result=await admin.api.changePlugin(change,reviewed?await digest(reviewed):undefined);
        setRegistry({...result,ready:true});
        record(change.id,'管理配置已更新');
      } else await changeLocal(change);
      toast.success('插件配置已保存');
      if(change.action==='install'&&admin&&change.bundle&&pluginStorageTables(change.bundle).length)navigate(base+'/'+change.id+'/database');
      else if(change.action==='install'||change.action==='remove')navigate(base);
    }catch(err){toast.error('插件操作失败',err);record(change.id,'操作未完成','error');}
    finally{setBusy(false);}
  };
  function reviewChange(change:Change,target:HTMLElement){
    const old=entries.find(i=>i.bundle.id===change.id);
    const bundle=change.bundle??(change.action==='rollback'?old?.previous:old?.bundle);
    if(!bundle)return;
    const extra=bundle.permissions.filter(k=>!old?.bundle.permissions.includes(k));
    setApproval({change,bundle,anchor:triggerCenter(target),title:old&&extra.length?'确认新增权限':'确认插件权限',
      detail:(admin?'此操作将更改服务器插件目录。':'此操作仅影响当前浏览器。')+(old&&extra.length?'此版本新增以下权限。':'请核对以下权限。'),
      rights:extra.length?extra:bundle.permissions,approve:change.action==='rollback'?'确认恢复':change.action==='configure'?'确认启用':old?'确认更新':'确认安装'});
  }
  async function inspect(file?:File){
    setBusy(true);setReview(null);
    try{
      if(file&&file.size>PLUGIN_PACKAGE_LIMIT)throw Error('size');
      const bundle=file?packageToBundle(new Uint8Array(await file.arrayBuffer())):await githubBundle(source);
      if(!admin&&(bundle.server||bundle.release))throw Error('server');
      setReview({bundle,hash:await digest(bundle)});
    }catch{toast.notify('error','未能读取插件','请检查来源、大小、宿主范围及插件类型。');}
    finally{setBusy(false);}
  }
  function card(e:Entry){
    const b=e.bundle,details=base+'/'+b.id;
    const managed=!admin&&e.source!=='本机安装';
    const canSwitch=allowed&&!busy&&(!managed||(usable(e.negotiation)&&!e.added?.length&&!e.reprompt&&
      !['required','forbidden'].includes(e.policy)&&(e.enabled||!!e.preinstalled&&!e.hasServer)));
    const n=e.negotiation;
    const kind=e.hasServer?b.client?'双端':'服务端':'客户端';
    const hasPage=Boolean(b.client?.page||b.client?.forms?.length||b.client?.surfaces?.length);
    const surfaceSettings=b.client?.surfaces?.find(surface=>surface.slot==='settings.page');
    const webSettings=b.client?.view?{path:'/settings/plugins/'+b.id}:surfaceSettings?{path:'/settings/plugins/'+b.id+'/'+surfaceSettings.id}:undefined;
    const settings=admin?base+'/policy/'+b.id:b.client?.colors && !b.client.page?'/settings/appearance':webSettings?webSettings.path:hasPage?details+'/page':undefined;
    const controls=admin?!!b.client:e.active&&(hasPage||!!b.client?.colors||Boolean(webSettings));
    const storageBlocked=e.storageReady===false;
    return <article className={s.card} key={b.id} data-plugin={b.id}>
      <div className={s.row}><PluginIcon id={b.id} icon={b.icon}/>
        <div className={s.fill}><div className={s.row}><strong className={s.title}>{b.name}</strong><Badge appearance="outline" aria-label={"插件版本 "+b.version}>v{b.version}</Badge></div><span className={s.muted}>作者 {b.author}</span></div>
        {!admin&&pendingApproval(e)?<Button appearance="primary" onClick={event=>reviewEntry(e,triggerCenter(event.currentTarget))}>查看权限</Button>:admin||b.client?<Switch aria-label={'启用'+b.name} checked={e.active} disabled={!canSwitch || (storageBlocked && !e.active)}
          onChange={(event,v)=>admin&&v.checked?reviewChange({...actions(e),enabled:true},event.target):void save({...actions(e),enabled:v.checked})}/>:<Badge appearance="outline">只读</Badge>}</div>
      <div className={s.row}><Badge appearance="tint">{kind}</Badge>
        <span>{n?({full:'完整可用',partial:'部分可用',unavailable:'不可用',unknown:'协议未知'})[n.state]:compatNames[compatibility((admin&&b.server)||!b.client?b.engines.server:b.engines.client)]}</span>
        {e.source==='服务器托管'&&b.client?<span>{policyNames[e.policy]}</span>:null}</div>
      <div>{b.description}</div>
      {n?.omitted.length?<Text>当前客户端不提供 {n.omitted.map(k=>slots[k as keyof typeof slots]??'扩展入口').join('、')}</Text>:null}
      {n?.missing.length?<Text role="status">{({upgrade:'请升级客户端',dependency:'请检查依赖',storage:'请同步存储结构',platform:'请切换平台',policy:'管理员已停用',none:''})[n.recovery]}{n.recovery==='dependency'?'，缺少 '+n.missing.join('、'):''}</Text>:null}
      <Readiness entry={e} admin={!!admin} ready={readyForEntry}/>
      {storageBlocked?<StorageNotice tables={e.missingTables??[]} detail={admin?'请在插件详情中同步数据库结构。':''} />:null}
      {e.fault?<Text role="alert">入口装载失败，已暂停此版本。请更新或恢复上一版本。</Text>:null}
      {e.blocked?<Text>缺少已启用的依赖 {e.blocked}</Text>:null}
      {e.reason?<Text>{e.reason}</Text>:null}
      <footer className={s.foot}>
        <div className={s.fill}><div className={s.row}>
          <span>{b.permissions.length} 项权限</span>
          <span>{b.services?.length??0} 项宿主服务</span>
          <span>{b.requires.length+b.optional.length} 项插件依赖</span>
        </div></div>
        {controls&&settings?<Button icon={<SettingsRegular/>} appearance="secondary" onClick={()=>navigate(settings)}>{admin?'策略':'设置'}</Button>:null}
        {admin&&pluginStorageTables(b).length?<span className={s.badgeWrap}>
          <Button appearance="secondary" icon={<DatabaseRegular/>} onClick={()=>navigate(details+'/database')}>数据库</Button>
          {(e.pendingFields??0)>0?<Badge size="small" appearance="filled" color="danger" className={s.dbBadge}
            aria-label={'未同步数据库字段 '+(e.pendingFields??0)+' 项'}>{(e.pendingFields??0)>99?'99+':(e.pendingFields??0)}</Badge>:null}
        </span>:null}
        <Button appearance="secondary" icon={<BookOpenRegular/>} onClick={()=>navigate(details)}>详情</Button></footer>
    </article>;
  }
  function content(){
    if(intro)return <Intro admin={!!admin} accept={()=>{try{localStorage.setItem(consent,'1');}catch{}setIntro(false);}}/>;
    // Cold start publishes local entries before the hosted catalog has been
    // verified. Only a background sync has a complete list to keep on screen.
    if(pending)return <PageSpinner/>;
    if(error)return <Button onClick={()=>setRefresh(x=>x+1)}>读取失败，重试</Button>;
    if(id==='client-install'&&admin){
      const hosted=entries.filter(e=>!!e.bundle.client);
      return <><Text className={s.muted}>这里列出托管的客户端与双端插件。下载策略、本机选择与服务端运行状态分别生效。</Text>
        {hosted.map(e=><article className={s.card} key={e.bundle.id} data-client-install={e.bundle.id}>
          <div className={s.row}><PluginIcon id={e.bundle.id} icon={e.bundle.icon}/>
            <div className={s.fill}><div className={s.row}><strong className={s.title}>{e.bundle.name}</strong><Badge appearance="outline">v{e.bundle.version}</Badge></div>
            <span className={s.muted}>作者 {e.bundle.author}</span></div></div>
          <div className={s.row}><Badge appearance="tint">{e.hasServer?'双端':'客户端'}</Badge><span>{policyNames[e.policy]}</span>
            <span>{e.storageReady===false?'数据库尚未同步，客户端不会安装':(e.enabled||e.preinstalled&&!e.hasServer)&&e.policy!=='forbidden'?(distribution(e).automatic?'自动下载':'按需下载'):'已停止分发'}</span></div>
          <div className={s.foot}><span className={s.fill}></span>
            <Button appearance="secondary" onClick={()=>navigate(base+'/policy/'+e.bundle.id)}>策略</Button>
            <Button appearance="secondary" onClick={()=>navigate(base+'/'+e.bundle.id)}>详情</Button></div>
        </article>)}
        {!hosted.length?<Text>没有由服务端分发的客户端插件。</Text>:null}</>;
    }
    if(id==='install'&&allowed){
      const old=entries.find(e=>e.bundle.id===review?.bundle.id);
      const blockers=old&&review?storageChanges(old.bundle,review.bundle):[];
      return <><section className={s.card}><Field label="本地插件包　.ccplug，最多 4 MiB">
        <input type="file" accept=".ccplug" disabled={busy} onChange={e=>{const file=e.target.files?.[0];if(file)void inspect(file);}}/></Field>
        <Field label="GitHub 固定提交" hint="仓库根目录包含构建产物 closechat.plugin.ccplug；格式 https://github.com/作者/仓库/tree/40 位提交摘要">
          <Input value={source} onChange={(_,d)=>{setSource(d.value);setReview(null);}}/></Field>
        <div><Button disabled={busy||!source} onClick={()=>void inspect()}>读取插件</Button></div></section>
        {!admin && import.meta.env.DEV && <DebugPanel/>}
        {review?<><Manifest bundle={review.bundle} server={!!admin}/><section className={s.card}>
          <div className={s.warn}>{review.bundle.release?'签名待核验　'+review.bundle.release.source:'未签名'}　规范化清单 SHA-256 {review.hash}</div>
          {old?<Text>从 {old.bundle.version} 更新至 {review.bundle.version}。新增权限为 {review.bundle.permissions.filter(p=>!old.bundle.permissions.includes(p)).join('、')||'无'}</Text>:null}
          {blockers.length?<Text role="alert">存储结构不兼容，请审阅迁移方案并备份数据。涉及 {blockers.length} 处变化。</Text>:null}
          <Button appearance="primary" disabled={busy||!!blockers.length} onClick={event=>reviewChange({action:'install',bundle:review.bundle,id:review.bundle.id,revision,
            enabled:old?.active??false,policy:old?.policy??'optional',reason:old?.reason??''},event.currentTarget)}>{old?'审核更新':'审核安装'}</Button>
        </section></>:null}</>;
    }
    if(id==='policy'&&admin)return entries.filter(i=>i.bundle.client&&(!sub||sub===i.bundle.id)).map(e=>
      <PolicyForm key={e.bundle.id+revision} entry={e} busy={!allowed||busy} save={(policy,reason,config)=>void save({...actions(e),policy,reason,distribution:config})}/>);
    if(id){
      if(!selected)return <Text>此插件当前不可用，请返回插件列表。</Text>;
      if(sub==='page'&&!admin)return <ToolPage key={selected.bundle.id+selected.bundle.version} entry={selected}/>;
      if(sub==='database'&&admin)return admin.storage(Boolean(ready),selected.bundle);
      return <>{allowed&&(admin?selected.source!=='内置':selected.source==='本机安装')?<div className={s.row}>
        <Button onClick={()=>navigate(base+'/install')}>从新版本更新</Button>
        {selected.previous?<Button disabled={busy} onClick={event=>reviewChange(actions(selected,'rollback'),event.currentTarget)}>恢复 v{selected.previous.version}</Button>:null}
        <Button disabled={busy} onClick={()=>setRemove(selected)}>卸载</Button></div>:null}
        <Readiness entry={selected} admin={!!admin} ready={readyForEntry}/>
        {selected.storageReady===false?<StorageNotice tables={selected.missingTables??[]} detail="同步数据库结构后刷新插件列表。" />:null}
        {admin&&pluginStorageTables(selected.bundle).length?<div className={s.row}>
          <span className={s.badgeWrap}>
            <Button icon={<DatabaseRegular/>} appearance="secondary" onClick={()=>navigate(base+'/'+selected.bundle.id+'/database')}>查看数据库结构</Button>
            {(selected.pendingFields??0)>0?<Badge size="small" appearance="filled" color="danger" className={s.dbBadge}
              aria-label={'未同步数据库字段 '+(selected.pendingFields??0)+' 项'}>{(selected.pendingFields??0)>99?'99+':(selected.pendingFields??0)}</Badge>:null}
          </span>
        </div>:null}
        {admin&&selected.bundle.administration?<section><h2 className={s.sticky}>{selected.bundle.administration.title}</h2>
          <div className={s.card}><Manual text={selected.bundle.administration.manual}/></div></section>:null}
        <Manifest entry={selected} bundle={selected.bundle} server={!!admin}/></>;
    }
    const visible=entries.filter(e=>[e.bundle.name,e.bundle.id,e.bundle.description,e.bundle.author].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
    return <><div className={s.row}><Input className={s.fill} aria-label="搜索插件" placeholder="搜索插件或作者" contentBefore={<SearchRegular/>}
      value={query} onChange={(_,d)=>{setQuery(d.value);tabResume.save(base+':query',d.value);}}/>
      <Button icon={!admin && client.syncing ? <Spinner size="tiny"/> : <ArrowClockwiseRegular/>} aria-label="刷新插件" onClick={()=>admin?setRefresh(x=>x+1):window.dispatchEvent(new Event('closechat:plugins'))}/>
      <Button appearance="secondary" onClick={()=>setIntro(true)}>使用说明</Button>
      {admin?<Button icon={<ShieldCheckmarkRegular/>} onClick={()=>navigate(base+'/policy')}>策略</Button>:null}
      {admin?<Button icon={<PuzzlePieceRegular/>} onClick={()=>navigate(base+'/client-install')}>客户端自动安装</Button>:null}
      <Button disabled={!allowed} icon={<AddRegular/>} appearance="primary" onClick={()=>navigate(base+'/install')}>安装</Button></div>
      {!admin&&!client.failed&&client.lastSync?<Text size={200} className={s.muted}>
        上次同步 {new Date(client.lastSync).toLocaleTimeString()}，目录版本 {client.revision}</Text>:null}
      {!admin&&client.failed?<div role="status">无法同步服务器目录，请刷新重试。</div>:null}
      {admin&&ready&&!allowed?<Text>当前角色仅可查看插件。</Text>:null}
      {['内置','服务器托管','本机安装'].map(group=>{
        const rows=visible.filter(e=>e.source===group);
        return rows.length?<section key={group}><h2 className={s.sticky}>{group}　{rows.length}</h2><div className={s.grid}>{rows.map(card)}</div></section>:null;
      })}
      {!visible.length?<Text>没有匹配的插件，请修改搜索条件。</Text>:null}</>;
  }
  const ancestors=id&&!intro?[{label:'插件管理',to:base},...(selected&&(sub==='database'||sub==='page')?[{label:selected.bundle.name,to:base+'/'+id}]:[])]:[];
  return <PageTransition path={path}><PageHeader title={intro?'插件':title} ancestors={ancestors}/>
    <ScrollBody key={path} ready={!intro&&!pending}>{content()}</ScrollBody>
    <PermissionDialog item={approval} busy={busy} cancel={()=>setApproval(null)} approve={()=>{
      if(!approval||busy)return;
      void save(approval.change,approval.bundle).finally(()=>setApproval(null));
    }}/>
    <ConfirmDialog open={!!remove} options={{title:'卸载插件',message:'将移除插件及保留的上一版本。依赖它的插件须先卸载。',danger:true}}
      onCancel={()=>setRemove(null)} onConfirm={()=>{if(remove)void save(actions(remove,'remove'));setRemove(null);}}/>
  </PageTransition>;
}

// 旧版和服务端诊断仍用间隔号拼接字段。只规范展示和检索，保留事件原文。
function logText(value: string) {
  return value.replaceAll(' · ', '　');
}

export function LogPanel({admin}:{admin?:typeof adminApi}) {
  const s=useStyles(), events=useStore(logs);
  type DisplayLog=PluginLog & {channel:string};
  const [remote,setRemote]=useState<DisplayLog[]>([]);
  const [channel,setChannel]=useState('');
  const [failed,setFailed]=useState(false);
  const [follow,setFollow]=useState(true);
  const [query,setQuery]=useState('');
  const [level,setLevel]=useState('all');
  const [source,setSource]=useState('');
  const root=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!admin)return;
    let live=true;
    let updating=false;
    const update=async()=>{
      if(updating)return;
      updating=true;
      try{
        const [audit,server,activity]=await Promise.allSettled([
          admin.audit({limit:100}), admin.pluginLogs(), admin.engagement(),
        ]);
        if(!live)return;
        const audited:DisplayLog[]=audit.status==='fulfilled'?audit.value.events.map(e=>{
          const op=e.metadata.operation;
          const operation=op&&/^[a-zA-Z][a-zA-Z0-9_.:-]{0,80}$/.test(op)?op:'';
          return {at:e.occurred_at,source:e.metadata.plugin??'管理端',
            level:e.outcome==='success'?'info':e.outcome==='denied'?'warning':'error',
            channel:'审计',message:[e.action,operation,e.outcome,
              e.request_id?'#'+e.request_id.slice(0,12):''].filter(Boolean).join('　')};
        }):[];
        const batches:DisplayLog[]=activity.status==='fulfilled'
          ? (activity.value.flushes ?? []).map(row=>({
            at:row.at, source:'活跃统计', channel:'服务端', level:'info',
            message:'已提交 '+row.events+' 个事件　提交前处理耗时 '+row.duration+' ms',
          })) : [];
        if(server.status==='fulfilled'||audit.status==='fulfilled'||activity.status==='fulfilled') {
          const services=server.status==='fulfilled'?server.value.events.map(e=>({...e,channel:'服务端'})):[];
          setRemote([...services,...audited,...batches]);
        }
        setFailed(audit.status==='rejected'||server.status==='rejected'||activity.status==='rejected'||!!activity.value.stale);
      }catch{if(live)setFailed(true);}
      finally{updating=false;}
    };
    void update();
    const timer=setInterval(update,15000);
    return ()=>{live=false;clearInterval(timer);};
  },[admin]);
  const all=[...events.map(e=>({...e,channel:admin?'管理端':'客户端'})),...remote].sort((a,b)=>a.at-b.at);
  const sources=Array.from(new Set([...all.map(e=>e.source),...(source?[source]:[])])).sort();
  const search=logText(query.trim()).toLowerCase();
  const rows=all.filter(e=>(!channel||channel===e.channel)&&(!source||source===e.source)&&(level==='all'||level===e.level)
    && (!search || logText([e.source, e.message, ...e.frames??[]].join(' ')).toLowerCase().includes(search)));
  useLayoutEffect(()=>{if(follow&&root.current)root.current.scrollTop=root.current.scrollHeight;},[follow,events,remote,channel,source,level,query]);
  return <><PageHeader title={admin?'管理日志':'客户端日志'}/>
    <div className={s.logBody}><div className={s.row}>
      <Input className={s.fill} aria-label="筛选日志" placeholder="筛选来源或事件" value={query} onChange={(_,d)=>setQuery(d.value)}/>
      {admin?<ChoiceMenu label="记录类型" value={channel} onChange={setChannel}
        options={[{value:'',label:'全部类型'},...['管理端','服务端','审计'].map(value=>({value,label:value}))]}/>:null}
      <ChoiceMenu label="日志来源" value={source} onChange={setSource}
        options={[{value:'',label:'全部来源'},...sources.map(value=>({value,label:value}))]}/>
      <ChoiceMenu label="级别" value={level} onChange={setLevel} options={[{value:'all',label:'全部级别'},{value:'info',label:'信息'},{value:'warning',label:'警告'},{value:'error',label:'错误'}]}/>
      <Text size={200} className={s.muted}>{rows.length} / {all.length}</Text>
      <Switch checked={follow} label="自动滚动" onChange={(_,d)=>setFollow(d.checked)}/></div>
      {failed?<Text role="alert">部分日志暂时无法读取，将自动重试。</Text>:null}
      <div className={s.console} ref={root} role="log" aria-label="运行事件" tabIndex={0}>
        {rows.map((e,i)=><div data-channel={e.channel} data-source={e.source} data-level={e.level} key={e.at+'-'+i}>
          {new Date(e.at).toLocaleString()}.{String(e.at%1000).padStart(3,'0')} [{e.channel}] [{e.level.toUpperCase()}] [{e.source}] {logText(e.message)}
          {e.frames?.length ? <AppDisclosure title={'调用堆栈（'+e.frames.length+'）'}>
            {e.frames.map((frame, index) => <div key={index}>{logText(frame)}</div>)}
          </AppDisclosure> : null}
        </div>)}
        {!rows.length?'当前筛选范围没有记录':null}
      </div></div></>;
}
