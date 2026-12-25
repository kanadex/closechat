/** Settings and the input panel use the same pack directory and operations. */
import { useState, useSyncExternalStore } from 'react';
import { Button, DialogBody, DialogContent, DialogSurface, DialogTitle, MenuItem, MenuList, MenuPopover,
  MenuTrigger, PopoverSurface, PopoverTrigger, Switch, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { AddCircleRegular, ArchiveRegular, ArrowLeftRegular, DeleteRegular, DismissRegular, EyeRegular, StickerAddRegular,
  MoreVerticalRegular, SettingsRegular, StickerRegular } from '@fluentui/react-icons';
import { MAX_STICKER_PACKS, type PackSticker, type StickerChange, type StickerPackSummary } from '@closechat/shared/protocol';
import { usePlaybackSurface } from '../media/playback.ts';
import { PackTile } from '../media/sticker-assets.tsx';
import { changePack, invalidatePacks, usePacks } from '../media/sticker-library.ts';
import { useAppToast } from '../feedback.tsx';
import { navigate } from '../router.tsx';
import type { SettingsSection } from '../route-path.ts';
import { PickerSearch } from './picker-search.tsx';
import { AppDialog, AppMenu, AppPopover, useDialogContent } from '../surface-motion.tsx';
import { ConfirmDialog, ErrorState, PageHeader, PageSpinner, SettingRow, SettingsBody, SettingsGroup } from '../ui.tsx';
import { PackGrid, usePackStyles } from './pack-grid.tsx';

const settings = '/settings/messages/stickers';
const popular = settings + '/popular';
const mobileQuery = '(max-width: 767px)';
function watchLayout(notify:()=>void) {
  const query = matchMedia(mobileQuery);
  query.addEventListener('change',notify);
  return () => query.removeEventListener('change',notify);
}
const narrow = () => matchMedia(mobileQuery).matches;
const useStyles = makeStyles({
  top:{display:'flex',alignItems:'center',gap:'6px',marginBottom:'6px',flexShrink:0},
  tabs:{display:'flex',alignItems:'center',gap:'4px',flex:1,minWidth:0,overflowX:'auto',scrollbarWidth:'none'},
  badge:{width:'30px',height:'30px',display:'block',flexShrink:0},
  cover:{width:'44px',height:'44px',display:'grid',placeItems:'center',flexShrink:0},
  thumb:{minWidth:'36px',width:'36px',height:'36px',padding:'3px'},
  muted:{color:tokens.colorNeutralForeground3},
  empty:{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:'10px',paddingBottom:'52px'},
  pop:{display:'flex',flexDirection:'column',gap:'6px',width:'min(398px, 88vw)',maxWidth:'none',boxSizing:'border-box',
    height:'min(472px, 78dvh)',backgroundColor:tokens.colorNeutralBackground2,borderRadius:'18px',padding:'14px'},
  list:{minHeight:0,overflowY:'auto',overscrollBehavior:'contain',flex:1},
  samples:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(48px,1fr))',gap:'6px',marginTop:'8px', maxWidth:'460px'},
  title:{display:'flex',flexDirection:'column',alignItems:'start',gap:'3px',flex:1,minWidth:0,overflowWrap:'anywhere'},
  card:{paddingBlock:'12px','& + &':{borderTop:'1px solid '+tokens.colorNeutralStroke2}},
  dialog:{width:'min(530px,94vw)',padding:'18px'},
  detail:{display:'flex',flexDirection:'column',height:'min(510px,65dvh)',minHeight:0,overflow:'hidden'},
  focus:{width:'min(280px,62vw)',aspectRatio:'1',margin:'auto'},
  name:{fontWeight:tokens.fontWeightSemibold},
  danger:{color:tokens.colorPaletteRedForeground1,'& svg':{color:tokens.colorPaletteRedForeground1}},
});

function useActions() {
  const toast = useAppToast();
  return async (input: StickerChange) => {
    try {
      await changePack(input);
      if ('pack' in input) toast.success(input.action === 'archive' ? '贴纸包已归档' : input.action === 'install' ? '已添加贴纸包' : '已移除贴纸包');
    } catch (error) { toast.error('无法更新贴纸设置',error); }
  };
}

function PackAction({id}: {id:string}) {
  const {value,busy} = usePacks();
  const perform = useActions();
  const [removing,remove] = useState(false);
  const styles = useStyles();
  if (!value) return null;
  const added = value.installed.includes(id);
  const archived = value.archived.includes(id);
  const full = !archived && value.installed.length + value.archived.length >= MAX_STICKER_PACKS;
  return added ? <>
    <Button disabled={!!busy} className={styles.danger} icon={<DeleteRegular/>} aria-label="移除" title="移除贴纸包"
      onClick={()=>remove(true)}/>
    <ConfirmDialog open={removing} options={{title:'移除贴纸包', message:'所有设备将移除此贴纸包。已发送的消息会保留。',
      danger:true,confirmLabel:'移除',busy:!!busy}} onCancel={()=>remove(false)}
      onConfirm={()=>{remove(false);void perform({action:'remove',pack:id});}}/>
  </> : <Button appearance="primary" shape="circular" disabled={!!busy || full} onClick={()=>void perform({action:'install',pack:id})}>
    {full ? '数量已满' : archived ? '恢复' : '添加'}
  </Button>;
}

function PreviewSurface({children,className}:{children:React.ReactNode; className:string}) {
  const surface = usePlaybackSurface();
  return <div ref={surface} className={className}>{children}</div>;
}

function PackDialog({pack,close}: {pack:StickerPackSummary|null;close:()=>void}) {
  const s = useStyles();
  const [focus,setFocus] = useState<PackSticker>();
  const {content,onExited} = useDialogContent(pack);
  return <AppDialog open={!!pack} onOpenChange={(_,data)=>{if(!data.open)close();}}
    onExited={()=>{setFocus(undefined);onExited();}}>
    <DialogSurface className={s.dialog}><DialogBody>
      <DialogTitle action={<Button appearance="subtle" aria-label="关闭预览" icon={<DismissRegular/>} onClick={close}/>}>
        {focus?.name ?? content?.title}
      </DialogTitle>
      <DialogContent>{content && <PreviewSurface className={s.detail}>
        <div className={s.top}>
          {focus && <Button icon={<ArrowLeftRegular/>} onClick={()=>setFocus(undefined)}>返回贴纸包</Button>}
          <Text className={s.title} size={200}>{content.count} 张贴纸</Text>
          <PackAction id={content.id}/>
        </div>
        {focus && <div className={s.focus}><PackTile item={focus}/></div>}
        <div style={{display:focus?'none':'contents'}}><PackGrid key={content.revision} pack={content} choose={setFocus}/></div>
      </PreviewSurface>}</DialogContent>
    </DialogBody></DialogSurface>
  </AppDialog>;
}

function LibraryError() {
  return <ErrorState message="贴纸包加载失败" onRetry={invalidatePacks}/>;
}

function PopularList({popup=false}: {popup?:boolean}) {
  const s = useStyles();
  const surface = usePlaybackSurface();
  const packStyles = usePackStyles();
  const [query,search] = useState('');
  const [selected,select] = useState<StickerPackSummary|null>(null);
  const {value,failed} = usePacks();
  const packs = value?.packs.filter(pack=>pack.title.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <PickerSearch label="搜索热门表情包" value={query} change={search}/>
    <div ref={surface} data-pack-list="" className={mergeClasses(packStyles.tiles,popup && s.list)}>
      {failed ? <LibraryError/> : !packs ? <PageSpinner/> : !packs.length ? <Text>没有匹配的贴纸包</Text> :
        packs.map(pack=><section key={pack.id} className={s.card} data-settings-group={pack.id}>
          <div className={s.top}>
            <div className={s.title}>
              <Text weight="semibold">{pack.title}</Text>
              <Text size={200} className={s.muted}>{pack.count} 张贴纸</Text>
            </div>
            <Button icon={<EyeRegular/>} title="预览贴纸包" aria-label={'预览'+pack.title} onClick={()=>select(pack)}/>
            <PackAction id={pack.id}/>
          </div>
          <div className={s.samples}>
            {pack.featured.map(item=><PackTile key={item.id} item={item} choose={()=>select(pack)}/>)}
          </div>
        </section>)}
    </div>
    <PackDialog pack={selected} close={()=>select(null)}/>
  </>;
}

function Browse({mobile,compact=false}: {mobile?:boolean; compact?:boolean}) {
  const s = useStyles();
  const [open,setOpen] = useState(false);
  const trigger = compact
    ? <Button icon={<AddCircleRegular/>} appearance="subtle" title="热门表情" aria-label="热门表情"
        onClick={mobile ? ()=>navigate(popular) : undefined}/>
    : <Button appearance="secondary" aria-label="热门表情">浏览</Button>;
  if (mobile) return trigger;
  return <AppPopover open={open} onOpenChange={(_,data)=>{
    if (data.open && narrow()) return;
    setOpen(data.open);
  }} positioning={{position:'after',align:'end',offset:8,autoSize:'height'}}>
    <PopoverTrigger disableButtonEnhancement>{trigger}</PopoverTrigger>
    <PopoverSurface className={s.pop} aria-label="热门表情" data-pack-popover="">
      <div className={s.top}><Text weight="semibold" className={s.title}>热门表情</Text>
        <Button appearance="subtle" icon={<DismissRegular/>} aria-label="关闭热门表情" onClick={()=>setOpen(false)}/></div>
      <PopularList popup/>
    </PopoverSurface>
  </AppPopover>;
}

export function PackPanel({mobile,disabled,failed,retry,choose,close}: {
  mobile:boolean; disabled:boolean; failed:boolean; retry:()=>void; choose:(item:PackSticker,blob:Blob)=>void; close:()=>void;
}) {
  const s = useStyles();
  const state = usePacks();
  const [current,select] = useState('');
  const packs = state.value?.installed.flatMap(id=>state.value?.packs.filter(pack=>pack.id===id) ?? []) ?? [];
  const pack = packs.find(item=>item.id===current) ?? packs[0];
  return <>
    <div className={s.top}>
      <Browse mobile={mobile} compact/>
      <div className={s.tabs} role="group" aria-label="我的贴纸包">
        {packs.map(entry=><Button appearance={entry===pack?'secondary':'subtle'} aria-pressed={entry===pack}
          title={entry.title} key={entry.id} aria-label={entry.title} className={s.thumb} onClick={()=>select(entry.id)}>
          <span className={s.badge}><PackTile animated={false} item={entry.featured[0]!}/></span>
        </Button>)}
      </div>
      <Button appearance="subtle" icon={<SettingsRegular/>} title="贴纸与表情" aria-label="贴纸与表情"
        onClick={()=>{close();navigate(settings);}}/>
      {mobile && <Button appearance="subtle" icon={<DismissRegular/>} title="关闭贴纸" aria-label="关闭贴纸"
        onClick={close}/>}
    </div>
    {state.failed ? <LibraryError/> : failed ? <ErrorState message="发送设置读取失败" onRetry={retry}/> :
      !state.value ? <PageSpinner/> : pack ? <PackGrid key={pack.revision} panel pack={pack} disabled={disabled} choose={choose}/>
      : <div className={s.empty}><StickerRegular fontSize={36}/><Text weight="semibold">还没有贴纸包</Text>
        <Text className={s.muted}>点击左上角的加号，从热门表情中添加</Text></div>}
  </>;
}

function Installed({archived}: {archived:boolean}) {
  const s = useStyles();
  const {value,busy} = usePacks();
  const [selected,select] = useState<StickerPackSummary|null>(null);
  const [remove,ask] = useState<string|null>(null);
  const perform = useActions();
  const ids = (archived ? value?.archived : value?.installed) ?? [];
  return <SettingsGroup title={archived?'已归档贴纸包':'我的贴纸包'} rows>
    {!ids.length && <SettingRow title={archived?'暂无归档':'还没有贴纸包'} hint={archived?'归档后可以从这里恢复。':'从热门表情中添加贴纸包。'}/>}
    {ids.map(id=>{
      const pack = value?.packs.find(entry=>entry.id===id);
      return <SettingRow key={id} name={id} title={pack?.title ?? id}
        icon={<span className={s.cover}>{pack ? <PackTile item={pack.featured[0]!} animated={false}/> : <StickerRegular/>}</span>}
        hint={pack ? pack.count+' 张贴纸' : '此版本暂未提供该贴纸包'}
        onPreview={pack ? ()=>select(pack) : undefined}>
        <AppMenu><MenuTrigger disableButtonEnhancement>
          <Button disabled={!!busy} appearance="subtle" icon={<MoreVerticalRegular/>} aria-label={'管理'+(pack?.title ?? id)}/>
        </MenuTrigger><MenuPopover><MenuList>
          <MenuItem icon={<ArchiveRegular/>} disabled={archived && !pack}
            onClick={()=>void perform({action:archived?'install':'archive',pack:id})}>{archived?'恢复':'归档'}</MenuItem>
          <MenuItem className={s.danger} icon={<DeleteRegular/>} onClick={()=>ask(id)}>移除</MenuItem>
        </MenuList></MenuPopover></AppMenu>
      </SettingRow>;
    })}
    <PackDialog pack={selected} close={()=>select(null)}/>
    <ConfirmDialog open={!!remove} options={{title:'移除贴纸包',message:'所有设备将移除此贴纸包。已发送的消息会保留。',
      confirmLabel:'移除',danger:true,busy:!!busy}} onCancel={()=>ask(null)}
      onConfirm={()=>{if(remove)void perform({action:'remove',pack:remove});ask(null);}}/>
  </SettingsGroup>;
}

export function StickerSettings({section}: {section:SettingsSection}) {
  const {value,failed,busy} = usePacks();
  const mobile = useSyncExternalStore(watchLayout,narrow);
  const perform = useActions();
  const list = section === 'messages/stickers/popular', archive = section === 'messages/stickers/archived';
  const ancestors = [{label:'设置',to:'/settings'},{label:'消息',to:'/settings/messages'}];
  if (archive || list) ancestors.push({label:'贴纸与表情',to:settings});
  return <>
    <PageHeader title={list?'热门表情':archive?'已归档贴纸包':'贴纸与表情'} ancestors={ancestors}/>
    <SettingsBody loading={!value && !failed}>
      {failed ? <LibraryError/> : list ? <PopularList/> : archive ? <Installed archived/> : value && <>
        <SettingsGroup title="贴纸库" rows>
          <SettingRow title="热门表情" icon={<StickerAddRegular/>} hint={value.packs.length+' 个贴纸包'}
            {...(mobile ? {to:popular} : {})}>{!mobile && <Browse/>}</SettingRow>
          <SettingRow title="已归档贴纸包" hint={value.archived.length+' 个贴纸包'} icon={<ArchiveRegular/>} to={settings+'/archived'}/>
        </SettingsGroup>
        <SettingsGroup title="设置" rows>
          <SettingRow title="大号表情" hint="放大单独发送的贴纸和只有一至三个表情符号的消息。">
            <Switch aria-label="大号表情" checked={value.large} disabled={!!busy} onChange={(_,data)=>void perform({action:'large',enabled:data.checked})}/>
          </SettingRow>
          <SettingRow title="贴纸包动态顺序" hint="发送成功后，将最近使用的贴纸包移到最前。">
            <Switch aria-label="贴纸包动态顺序" checked={value.dynamic} disabled={!!busy} onChange={(_,data)=>void perform({action:'dynamic',enabled:data.checked})}/>
          </SettingRow>
        </SettingsGroup>
        <Installed archived={false}/>
      </>}
    </SettingsBody>
  </>;
}
