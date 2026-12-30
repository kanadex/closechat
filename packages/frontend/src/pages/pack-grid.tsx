/** A pack can have many sections. Scroll only the grid, keeping the search and section strip reachable. */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { PickerSearch } from './picker-search.tsx';
import type { PackSticker, StickerPackSummary } from '@closechat/shared/protocol';
import { cachedPackCover, PackTile, useStickerViewport } from '../media/sticker-assets.tsx';
import { usePack, usePacks } from '../media/sticker-library.ts';
import { sessionStore, useStore } from '../stores.ts';
import { ErrorState, PageSpinner } from '../ui.tsx';

// Both pickers present the same installation order. Only the active pack needs details.
export function useInstalledPacks() {
  const state = usePacks();
  const [selected,select] = useState('');
  const packs = useMemo(() => {
    if (!state.value) return [];
    const catalog = new Map(state.value.packs.map(pack=>[pack.id,pack]));
    return state.value.installed.flatMap(id => catalog.get(id) ?? []);
  },[state.value]);
  const pack = packs.find(p=>p.id===selected) ?? packs[0];
  return {...state,packs,pack,select};
}

const tabSize = 36;
const useTabStyles = makeStyles({
  strip:{flex:1,minWidth:0,overflowX:'auto',scrollbarWidth:'none'},
  track:{position:'relative',height:tabSize+'px'},
  button:{position:'absolute',top:0,width:tabSize+'px',minWidth:tabSize+'px',height:tabSize+'px',padding:'3px'},
  badge:{display:'block',flexShrink:0},
});

// Window the fixed-width tab strip independently of the artwork grid. The extra
// buttons keep tab order continuous as browser focus scrolls the strip.
export const PackTabs = memo(function PackTabs({packs,pack,choose,compact = false}:{
  packs:StickerPackSummary[]; pack:StickerPackSummary | undefined; choose:(id:string)=>void; compact?:boolean;
}) {
  const styles = useTabStyles();
  const root = useRef<HTMLDivElement>(null);
  const step = tabSize + (compact ? 2 : 4);
  const selected = pack ? packs.indexOf(pack) : 0;
  const [start,setStart] = useState(Math.max(0,selected-2));
  const previous = useRef<number>();
  const [count,setCount] = useState(12);
  const [focus,setFocus] = useState<number>();
  const move = useCallback(() => {
    setStart(Math.max(0,Math.floor(root.current!.scrollLeft/step)-2));
  },[step]);
  useLayoutEffect(()=>{
    const node = root.current!;
    // A new strip starts at zero. Writing scrollLeft before the parent has
    // applied its final layout forces another style pass over every player.
    const initial = previous.current === undefined;
    previous.current = selected;
    if (!selected && initial) return;
    const left = selected*step;
    if (left<node.scrollLeft) node.scrollLeft = left;
    else if (left+tabSize>node.scrollLeft+node.clientWidth) node.scrollLeft = left+tabSize-node.clientWidth;
    move();
  },[step,selected,move]);
  useLayoutEffect(()=>{
    if (packs.length <= 5) return;
    const observer = new ResizeObserver(([entry])=>{
      if (entry) setCount(Math.ceil(entry.contentRect.width/step)+5);
    });
    observer.observe(root.current!);
    return ()=>observer.disconnect();
  },[step,packs.length]);
  const indices = packs.slice(start,start+count).map((_,i)=>i+start);
  if (focus !== undefined && packs[focus] && !indices.includes(focus)) {
    if (focus<start) indices.unshift(focus);
    else indices.push(focus);
  }
  const edge = compact ? 24 : 30;
  return <div ref={root} className={styles.strip} role="group" aria-label={compact?'已添加的贴纸包':'我的贴纸包'}
    onScroll={move} onBlur={()=>setFocus(undefined)}>
    <div className={styles.track} style={{width:Math.max(0,(packs.length-1)*step+tabSize)}}>
      {indices.map(index=>{
        const entry = packs[index]!;
        return <Button key={entry.id} className={styles.button} style={{left:index*step}} onFocus={()=>setFocus(index)}
          title={entry.title} aria-label={entry.title} aria-pressed={entry===pack}
          appearance={entry===pack?'secondary':'subtle'} onClick={()=>choose(entry.id)}>
          <span className={styles.badge} style={{width:edge,height:edge}}><PackTile animated={false} item={entry.featured[0]!}/></span>
        </Button>;
      })}
    </div>
  </div>;
});

const useStyles = makeStyles({
  strip: { display:'flex', alignItems:'center', overflowX:'auto', gap:'6px', flexShrink:0, scrollbarWidth:'none', padding:'3px 1px 8px',
    '& > button':{flexShrink:0, minWidth:'max-content', padding:'5px 12px', minHeight:'30px',
      borderRadius:tokens.borderRadiusCircular, color:tokens.colorNeutralForeground2 },
    '& > button[aria-pressed="true"]':{backgroundColor:tokens.colorNeutralBackground1Selected,color:tokens.colorBrandForeground1} },
  scroll: { position:'relative', minHeight:0, flexGrow:1, overflowY:'auto', overscrollBehavior:'contain', scrollbarWidth:'none', padding:'2px 3px 16px',
    '& > section':{ paddingTop:'6px', paddingBottom:'10px' },
    '& > section + section': { borderTop:'1px solid ' + tokens.colorNeutralStroke2 } },
  panel: { paddingBottom:'calc(54px + var(--picker-edge, 8px))' },
  // Keep compositing decisions local to a row of retained canvas surfaces.
  // Unlike paint containment this leaves room for the entrance translation.
  layer: { transform:'translateZ(0)' },
  grid: { display:'grid', gridTemplateColumns:'repeat(4, minmax(0, 1fr))', gap:'5px', marginTop:'5px' },
  slot:{width:'100%',aspectRatio:'1',minWidth:0,minHeight:0,display:'block',contain:'size'},
  cover:{display:'block',width:'100%',height:'100%',boxSizing:'border-box',objectFit:'contain'},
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

// The children of a grid row share its visibility and reserved square height.
export const StickerRow = memo(function StickerRow({items,disabled,choose,rowClass,chosen,enter,firstRow}:{
  firstRow?:boolean;
  enter?:(row:HTMLElement)=>void;
  items:PackSticker[]; disabled:boolean; rowClass?:string; chosen?:string | undefined;
  choose:(item:PackSticker,preview:Blob,source:HTMLButtonElement)=>void;
}) {
  const {root,admitted,near,visible} = useStickerViewport<HTMLDivElement>({firstRow: !!firstRow});
  const s = useStyles();
  // A cached cover can paint before the first intersection report. Keep the
  // same entrance target when a row gains its controls and live players.
  const key = useStore(sessionStore).device?.authKey;
  const covers = admitted ? undefined : items.map(item=>cachedPackCover(key,item.id)?.url);
  const painted = admitted || !!covers?.some(Boolean);
  const hadCover = useRef(!!covers?.some(Boolean));
  useLayoutEffect(()=>{
    if (admitted && !hadCover.current && root.current) enter?.(root.current);
  },[admitted,root,enter]);
  const row = visible ? 'visible' : near ? 'near' : 'far';
  return <div ref={root} data-pack-row className={mergeClasses(rowClass ?? s.grid,admitted && s.layer)}>
    {painted ? items.map((item,i)=><span key={item.id} className={s.slot}>
      {admitted ? <PackTile item={item} row={row} disabled={disabled} choose={choose}
        {...(rowClass && {pressed:chosen===item.id})}/>
        : covers?.[i] && <img src={covers[i]} alt="" draggable={false} className={s.cover} style={{padding:rowClass?1:5}}/>}
    </span>) : <span aria-hidden className={s.slot}/>}
  </div>;
},(a,b)=>a.firstRow===b.firstRow && a.enter===b.enter && a.rowClass===b.rowClass && a.chosen===b.chosen && a.disabled===b.disabled && a.choose===b.choose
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
  const groups = useMemo(() => {
    if (!detail) return [];
    const sections = detail.groups.map(name => ({name, items: [] as PackSticker[]}));
    for (const item of detail.items) {
      const section = sections[item.group];
      if (section && (!needle || (section.name + item.name + item.lottie.alt).toLocaleLowerCase().includes(needle))) {
        section.items.push(item);
      }
    }
    const scores = key && frequent.get(key);
    if (panel && scores && !needle) {
      const items = detail.items.filter(item=>scores.has(item.id)).sort((a,b)=>scores.get(b.id)! - scores.get(a.id)!).slice(0,10);
      if (items.length) sections.unshift({name:'常用',items});
    }
    return sections.filter(group=>group.items.length);
  },[detail,key,panel,needle]);

  // Square placeholders reserve each row. Section boundaries change on resize
  // or filtering, not on each scroll event or each image decode.
  const ends = useRef<number[]>([]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const sections = Array.from(node.children) as HTMLElement[];
    const measure = () => {
      ends.current = sections.map(section => section.offsetTop + section.offsetHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const section of sections) observer.observe(section);
    return () => observer.disconnect();
  },[groups,failed]);

  if (failed) return <ErrorState message="贴纸加载失败" onRetry={retry}/>;
  if (!detail) return <PageSpinner/>;
  return <>
    <PickerSearch label="搜索贴纸" value={query} change={value=>{
      search(value); select(0); if (scroll.current) scroll.current.scrollTop=0;
    }}/>
    <div ref={strip} className={s.strip} role="group" aria-label="贴纸分类">
      {groups.map(({name},index)=><Button key={name} size="small" appearance="subtle"
        aria-pressed={index===active} onClick={()=>{
          const root = scroll.current, target = root?.children[index];
          if (root && target instanceof HTMLElement) root.scrollTop = target.offsetTop;
          select(index);
        }}>{name}</Button>)}
    </div>
    <div ref={scroll} data-pack-grid="" className={mergeClasses(s.scroll,s.tiles,panel && s.panel)}
      onScroll={event=>{
        const edge = event.currentTarget.scrollTop + 5;
        const index = ends.current.findIndex(bottom => bottom > edge);
        if (index>=0 && index!==active) select(index);
      }}>
      {!groups.length && <Text className={s.muted}>没有匹配的贴纸</Text>}
      {groups.map(({name,items},group)=><section key={name} aria-label={name}>
        <Text className={s.muted} size={200}>{name}</Text>
        {Array.from({length:Math.ceil(items.length/4)},(_,i)=>
          <StickerRow key={items[i*4]!.id} firstRow={panel && group===0 && i===0}
            items={items.slice(i*4,i*4+4)} disabled={!!disabled} choose={pick}/>)}
      </section>)}
    </div>
  </>;
}
