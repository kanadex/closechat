/** A pack can have many sections. Scroll only the grid, keeping the search and section strip reachable. */
import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { PickerSearch } from './picker-search.tsx';
import type { PackSticker, StickerPackSummary } from '@closechat/shared/protocol';
import { PackTile } from '../media/sticker-assets.tsx';
import { usePack } from '../media/sticker-library.ts';
import { sessionStore, useStore } from '../stores.ts';
import { ErrorState, PageSpinner } from '../ui.tsx';

const useStyles = makeStyles({
  strip: { display:'flex', alignItems:'center', overflowX:'auto', gap:'6px', flexShrink:0, scrollbarWidth:'none', padding:'3px 1px 8px',
    '& > button':{flexShrink:0, minWidth:'max-content', padding:'5px 12px', minHeight:'30px',
      borderRadius:tokens.borderRadiusCircular, color:tokens.colorNeutralForeground2 },
    '& > button[aria-pressed="true"]':{backgroundColor:tokens.colorNeutralBackground1Selected,color:tokens.colorBrandForeground1} },
  scroll: { minHeight:0, flexGrow:1, overflowY:'auto', overscrollBehavior:'contain', scrollbarWidth:'none', padding:'2px 3px 16px',
    '& > section':{ paddingTop:'6px', paddingBottom:'10px' },
    '& > section + section': { borderTop:'1px solid ' + tokens.colorNeutralStroke2 } },
  panel: { paddingBottom:'calc(54px + var(--picker-edge, 8px))' },
  grid: { display:'grid', gridTemplateColumns:'repeat(4, minmax(0, 1fr))', gap:'5px', marginTop:'5px' },
  placeholder:{width:'100%',aspectRatio:'1'},
  muted: { color:tokens.colorNeutralForeground3 },
  tiles: {
    '& [data-pack-tile]': { display:'grid', width:'100%', aspectRatio:'1', placeItems:'center', minWidth:0,
      position:'relative',padding:'5px', backgroundColor:'transparent', border:'none', borderRadius:tokens.borderRadiusLarge,
      cursor:'pointer', boxSizing:'border-box', color:'inherit',contain:'size layout paint',
      ':hover': { backgroundColor:tokens.colorNeutralBackground1Hover },
      ':focus-visible': {outline:'2px solid ' + tokens.colorBrandStroke1,outlineOffset:'-2px'},
      ':disabled':{cursor:'default'} },
  },
});

export const usePackStyles = useStyles;
type Choose = (item:PackSticker, preview:Blob) => void;
// Personal picks stay in this device session. Never persist a plaintext history of sticker use.
const frequent = new WeakMap<Uint8Array, Map<string,number>>();
function remember(key: Uint8Array, id:string) {
  const counts = frequent.get(key) ?? new Map<string,number>();
  for (const [name,score] of counts) {
    if (score < .1) counts.delete(name);
    else counts.set(name,score * .94);
  }
  counts.set(id,(counts.get(id) ?? 0) + 1);
  frequent.set(key,counts);
}

// Reserve one square per row before admission. Rows that have been seen keep their
// covers, while the much smaller set of visible tiles owns the animation players.
function rowObserver(root:Element) {
  const rows = new Map<Element,()=>void>();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const admit = rows.get(entry.target);
      if (admit) startTransition(admit);
      observer.unobserve(entry.target);
      rows.delete(entry.target);
    }
  },{root,rootMargin:'120px 0px'});
  return {
    mount(node:Element,admit:()=>void) {
      rows.set(node,admit);
      observer.observe(node);
      return () => { rows.delete(node); observer.unobserve(node); };
    },
    disconnect:()=>observer.disconnect(),
  };
}
type Rows = ReturnType<typeof rowObserver>;

export function useGridRows(root:React.RefObject<HTMLDivElement>, revision?:string) {
  const [rows,setRows] = useState<Rows>();
  useLayoutEffect(()=>{
    const node = root.current;
    if (!node || !revision) return;
    const observer = rowObserver(node);
    setRows(observer);
    return () => observer.disconnect();
  },[root,revision]);
  return rows;
}

export const StickerRow = memo(function StickerRow({items,rows,disabled,choose,rowClass,chosen}:{
  items:PackSticker[]; rows:Rows|undefined; disabled:boolean; rowClass?:string; chosen?:string | undefined;
  choose:(item:PackSticker,preview:Blob,source:HTMLButtonElement)=>void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [admitted,admit] = useState(false);
  const s = useStyles();
  useEffect(()=>{
    if (admitted || !rows) return;
    return rows.mount(ref.current!,()=>admit(true));
  },[admitted,rows]);
  return <div ref={ref} data-pack-row className={rowClass ?? s.grid}>
    {admitted ? items.map(item=><PackTile key={item.id} item={item} disabled={disabled} choose={choose}
        {...(rowClass && {pressed:chosen===item.id})}/>)
      : <span aria-hidden className={s.placeholder}/>}
  </div>;
},(a,b)=>a.rowClass===b.rowClass && a.chosen===b.chosen && a.rows===b.rows && a.disabled===b.disabled && a.choose===b.choose
  && a.items.length===b.items.length && a.items.every((item,i)=>b.items[i]===item));

export function PackGrid({ pack, disabled, choose, panel = false }: {
  pack:StickerPackSummary; disabled?: boolean; choose:Choose; panel?:boolean;
}) {
  const s = useStyles();
  const {detail,failed,retry} = usePack(pack.revision);
  const key = useStore(sessionStore).device?.authKey;
  const [query,search] = useState('');
  const [active,select] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLocaleLowerCase();
  const rows = useGridRows(scroll,detail && pack.revision);
  const action = useRef(choose);
  useLayoutEffect(()=>{ action.current = choose; },[choose]);
  const pick = useCallback((item:PackSticker,preview:Blob)=>{
    if (panel && key) remember(key,item.id);
    action.current(item,preview);
  },[key,panel]);
  useEffect(() => {
    const nav = strip.current;
    const button = nav?.children[active] as HTMLElement | undefined;
    if (!nav || !button) return;
    const bounds = nav.getBoundingClientRect(), rect = button.getBoundingClientRect();
    if (rect.left < bounds.left) nav.scrollLeft += rect.left - bounds.left;
    if (rect.right > bounds.right) nav.scrollLeft += rect.right - bounds.right;
  },[active]);
  if (failed) return <ErrorState message="贴纸加载失败" onRetry={retry}/>;
  if (!detail) return <PageSpinner/>;
  const groups = detail.groups.map((name,index) => ({name,items:detail.items.filter(item => item.group === index &&
    (name + item.name + item.lottie.alt).toLocaleLowerCase().includes(needle))})).filter(group=>group.items.length);
  const scores = key && frequent.get(key);
  if (panel && scores && !needle) {
    const items = detail.items.filter(item=>scores.has(item.id)).sort((a,b)=>scores.get(b.id)! - scores.get(a.id)!).slice(0,10);
    if (items.length) groups.unshift({name:'常用',items});
  }
  return <>
    <PickerSearch label="搜索贴纸" value={query} change={value=>{
      search(value); select(0); if (scroll.current) scroll.current.scrollTop=0;
    }}/>
    <div ref={strip} className={s.strip} role="group" aria-label="贴纸分类">
      {groups.map(({name},index)=><Button key={name} size="small" appearance="subtle"
        aria-pressed={index===active} onClick={()=>{
          const root = scroll.current, target = root?.children[index];
          if (root && target) root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top;
          select(index);
        }}>{name}</Button>)}
    </div>
    <div ref={scroll} data-pack-grid="" className={mergeClasses(s.scroll,s.tiles,panel && s.panel)}
      onScroll={event=>{
        const node = event.currentTarget;
        const edge = node.getBoundingClientRect().top;
        const index = Array.from(node.children).findIndex(child => child.getBoundingClientRect().bottom > edge+5);
        if (index>=0) select(index);
      }}>
      {!groups.length && <Text className={s.muted}>没有匹配的贴纸</Text>}
      {groups.map(({name,items})=><section key={name} aria-label={name}>
        <Text className={s.muted} size={200}>{name}</Text>
        {Array.from({length:Math.ceil(items.length/4)},(_,i)=>
          <StickerRow key={items[i*4]!.id} items={items.slice(i*4,i*4+4)} rows={rows} disabled={!!disabled} choose={pick}/>)}
      </section>)}
    </div>
  </>;
}
