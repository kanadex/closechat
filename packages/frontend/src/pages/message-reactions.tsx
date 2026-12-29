/*
 * The picker and the strip observe one reaction entry. Geometry belongs to the
 * measured history, while the two animation tracks follow a live badge anchor.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Spinner, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ChevronDownRegular, ChevronUpRegular, StickerAddRegular } from '@fluentui/react-icons';
import type { PackSticker, ReactionSnapshot } from '@closechat/shared/protocol';
import { chooseReaction, finishFlight, playedReaction, useReactions, type Target } from '../reactions.ts';
import { StickerRow, useGridRows } from './pack-grid.tsx';
import { PackTile, readsFor } from '../media/sticker-assets.tsx';
import { usePacks, usePack, invalidatePacks } from '../media/sticker-library.ts';
import { playReaction } from '../media/lottie.tsx';
import { observePlayback, usePlaybackSurface } from '../media/playback.ts';
import { useThemeMode } from '../theme.tsx';
import { prefersReducedMotion } from '../motion.tsx';
import { sessionStore } from '../stores.ts';
import { ApiError, describeError } from '../api.ts';
import { AvatarView } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';
import { navigate } from '../router.tsx';
import type { RowExtent } from './timeline-rows.ts';

const reactionTiming = { duration:280, easing:'cubic-bezier(.2,.72,.25,1)' };
const surface = {
  backgroundColor:tokens.colorNeutralBackground2, boxShadow: tokens.shadow16, borderRadius:'18px',
  border: '1px solid ' + tokens.colorTransparentStroke, boxSizing:'border-box',
} as const;
const useStyles = makeStyles({
  root: { display:'flex', flexDirection:'column', alignItems:'center', position:'relative', gap:'12px' },
  slot:{width:'100%',height:'54px',position:'relative',zIndex:1},
  rail: { ...surface, position:'absolute', inset:0, borderRadius:'28px',
    '::before':{ content:'""',position:'absolute',width:'17px',height:'17px',right:'14%',bottom:'-8px',
      borderRadius:'50%',backgroundColor:tokens.colorNeutralBackground2 },
    '::after':{ content:'""',position:'absolute',width:'8px',height:'8px',right:'12%',bottom:'-18px',
      borderRadius:'50%',backgroundColor:tokens.colorNeutralBackground2 },
    '&[data-expanded=true]':{borderRadius:'18px',height:'min(344px, calc(100dvh - 24px))',
      '::before': {display:'none'}, '::after': {display:'none'}},
  },
  clip:{ display:'flex',flexDirection:'column',overflow:'hidden',height:'100%',borderRadius:'inherit' },
  head:{ height:'46px',flexShrink:0,display:'flex',alignItems:'center',paddingInline:'6px',gap:'4px',
    borderBottom:'1px solid '+tokens.colorNeutralStroke2 },
  packs:{display:'flex',flex:'1',minWidth:0,overflowX:'auto',scrollbarWidth:'none',gap:'2px',
    '& button':{padding:'5px',width:'36px',minWidth:'36px',height:'36px'}},
  grid:{display:'grid',gridTemplateColumns:'repeat(8,minmax(0,1fr))',alignContent:'start',padding:'6px',
    overflowY:'auto',overscrollBehavior:'contain',scrollbarWidth:'none',minHeight:0,flexGrow:1,
    '& [data-pack-tile]':{display:'grid',placeItems:'center',boxSizing:'border-box',contain:'size layout paint',padding:'1px',backgroundColor:'transparent',border:'0',borderRadius:tokens.borderRadiusLarge,
      minWidth:0, width:'100%',aspectRatio:'1',cursor:'pointer',touchAction:'manipulation',
      ':hover':{backgroundColor:tokens.colorNeutralBackground1Hover}, ':disabled':{cursor:'default'}},
    '& img':{width:'100%',height:'100%',objectFit:'contain'},
    '& [data-pack-tile]:focus-visible': {outlineOffset:'-2px'},
    '& [data-pack-tile][aria-pressed=true]':{backgroundColor:tokens.colorBrandBackground2},
  },
  row:{display:'grid',gridTemplateColumns:'repeat(8,minmax(0,1fr))',gridColumn:'1 / -1',
    '@media (prefers-reduced-motion: no-preference)':{
      '& [data-pack-tile]':{animationDuration:'260ms',animationTimingFunction:'cubic-bezier(.2,.7,.24,1)',
        animationName:{from:{opacity:0,transform:'translateY(-12px) scale(.58)'},to:{opacity:1,transform:'none'}}}}},
  compact:{overflow:'hidden',alignContent:'center',alignItems:'center',paddingBlock:0,
    '& > [data-pack-row]':{display:'none'}},
  full:{height:'calc(var(--reaction-height, 344px) - 48px)',flexShrink:0,boxSizing:'border-box',
    paddingTop:'calc(26px - (100% - 12px) / 16)'},
  folding:{'& [data-reaction-header]':{opacity:0,transform:'translateY(-46px)'},
    '& [data-pack-grid]':{transform:'translateY(-46px)',overflowY:'hidden'}},
  toggle:{minWidth:'28px',width:'32px',height:'32px',padding:0,justifySelf:'center',
    borderRadius:tokens.borderRadiusCircular,backgroundColor:tokens.colorNeutralBackground3},
  blank:{gridColumn:'1 / 8',justifySelf:'start',height:'52px',display:'flex',alignItems:'center'},
  withoutTiles:{paddingTop:0},
  commands:{...surface,padding:'4px',maxWidth:'100%',minWidth:'min(196px,100%)',maxHeight:'calc(100dvh - 88px)',
    overflowY:'auto',overscrollBehavior:'contain',
    '& [role=menuitem]:not(:hover):not(:focus-visible):not(:active)':{backgroundColor:'transparent'}},
  covered:{visibility:'hidden',pointerEvents:'none'},
  slotBody:{display:'flow-root',minWidth:0,maxWidth:'100%',whiteSpace:'normal',
    '&[data-reaction-exit]':{overflow:'clip',opacity:0,height:'0px',pointerEvents:'none'}},
  strip:{display:'flex',flexWrap:'wrap',alignItems:'center',gap:'4px',maxWidth:'100%',marginTop:'6px',
    lineHeight:1,whiteSpace:'normal',fontSize:tokens.fontSizeBase200,':empty':{display:'none'}},
  bare:{marginTop:'2px','& button':{boxShadow:tokens.shadow2}},
  badge:{display:'inline-flex',alignItems:'center',gap:'3px',height:'30px',minWidth:'42px',justifyContent:'center',
    padding:'3px 6px',fontSize:tokens.fontSizeBase300,color:tokens.colorBrandForeground1,fontVariantNumeric:'tabular-nums',
    fontWeight:tokens.fontWeightSemibold,cursor:'pointer',borderRadius:tokens.borderRadiusCircular,
    border:0,backgroundColor:'color-mix(in srgb, '+tokens.colorBrandForeground1+' 14%, transparent)',
    '&[data-dark]':{color:tokens.colorNeutralForeground1},
    '&[aria-pressed=true]':{color:tokens.colorNeutralForegroundOnBrand,backgroundColor:tokens.colorBrandBackground},
    '&[data-outgoing][aria-pressed=true]':{color:'#143c21',backgroundColor:'#7bc377'},
    '&[data-dark][data-outgoing][aria-pressed=true]':{color:'#194f83',backgroundColor:tokens.colorNeutralForegroundStaticInverted},
    ':hover':{boxShadow:'inset 0 0 0 1px '+tokens.colorNeutralStrokeAccessible},
    ':active':{filter:'brightness(.94)'},':disabled':{cursor:'default'},
    '@media (forced-colors: active)':{'&[aria-pressed=true]':{outline:'2px solid Highlight'}},
    '@media (prefers-reduced-motion: no-preference)':{transition:'background-color 180ms ease, color 180ms ease',
      animationDuration:'260ms',animationTimingFunction:'cubic-bezier(.18,.8,.26,1.15)',
      animationName:{from:{opacity:0,transform:'scale(.72)'},to:{opacity:1,transform:'scale(1)'}}}},
  faces:{display:'inline-flex',alignItems:'center',flexDirection:'row-reverse',
    '& > * + *':{marginRight:'-6px'},
    '& > *':{borderRadius:'50%',outline:'1px solid '+tokens.colorNeutralBackground1}},
  icon:{display:'grid',width:'22px',height:'22px',placeItems:'center',
    '& img':{width:'100%',height:'100%',objectFit:'contain'}},
});

interface PickerProps extends Target {
  close: () => void;
  children?: ReactNode;
}

export function ReactionPicker({conversation,seq,close,children}: PickerProps) {
  const styles = useStyles();
  const target = {conversation,seq};
  const state = useReactions(target);
  const {value,failed} = usePacks();
  const packs = value?.installed.flatMap(id => value.packs.filter(p => p.id === id)) ?? [];
  const [selected,select] = useState('');
  const [expanded,expand] = useState(false);
  const [closing,retain] = useState(false);
  const full = expanded || closing;
  const pack = packs.find(p => p.id === selected) ?? packs[0];
  const {detail,failed:badPack,retry} = usePack(pack?.revision);
  const surface = usePlaybackSurface();
  const rail = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const commands = useRef<HTMLDivElement>(null);
  const previous = useRef<DOMRect>();
  const anchor = useRef<HTMLDivElement>(null);
  const rows = useGridRows(grid, full ? pack?.revision : undefined);
  const chosen = state.groups.find(group => group.chosen)?.sticker.id;
  const items = [...(pack?.featured ?? []), ...(detail?.items ?? []).filter(item => !pack?.featured.some(f => f.id === item.id))];

  function toggle() {
    previous.current = rail.current?.getBoundingClientRect();
    retain(expanded && !prefersReducedMotion());
    expand(!expanded);
  }
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = undefined;
    if (commands.current) commands.current.inert = expanded;
    if (!rail.current) return;
    if (!before) {
      if (prefersReducedMotion()) return;
      const entrance = rail.current.animate([
        {opacity:.2, transform:'translateY(10px) scale(.72)'},
        {opacity:1, transform:'translateY(-1px) scale(1.025)',offset:.72},
        {opacity:1, transform:'none'},
      ],{duration:320,easing:'cubic-bezier(.2,.72,.25,1)'});
      return () => entrance.cancel();
    }
    const panel = rail.current;
    const focus = panel.querySelector<HTMLElement>('[data-reaction-toggle]');
    if (expanded) focus?.focus({preventScroll:true});
    else if (commands.current) commands.current.querySelector<HTMLElement>('[role=menuitem]')?.focus({preventScroll:true});
    if (grid.current) grid.current.scrollTop = 0;
    // The Fluent positioning surface always keeps its compact footprint.
    // Grow over the commands. Move the rail only to fit the visible viewport.
    const view = window.visualViewport;
    const prompt = panel.querySelector<HTMLElement>('[data-reaction-prompt]');
    const promptPosition = (height:number) => prompt ?
      'translate('+((panel.clientWidth-12-prompt.offsetWidth)/2)+'px,'+((height-100)/2)+'px)' : 'none';
    const layout = () => {
      const slot = anchor.current!.getBoundingClientRect();
      const top = (view?.offsetTop ?? 0)+8;
      const height = Math.min(344,(view?.height ?? innerHeight)-16);
      const bottom = top+(view?.height ?? innerHeight)-16;
      const dy = expanded ? Math.max(top-slot.top, Math.min(0,bottom-height-slot.top)) : 0;
      panel.style.setProperty('--reaction-height',height+'px');
      panel.style.height = (expanded ? height : 54)+'px';
      panel.style.transform = 'translateY('+dy+'px)';
      if (prompt) prompt.style.transform = expanded ? promptPosition(height) : '';
    };
    layout();
    const animations: Animation[] = [];
    if (!prefersReducedMotion()) {
      const slot = anchor.current!.getBoundingClientRect();
      const timing = {duration:340,easing:'cubic-bezier(.22,.76,.22,1)'};
      const transition = panel.animate([
        {height:before.height+'px',borderRadius:expanded?'28px':'18px',
          transform:'translateY('+(before.top-slot.top)+'px)'},
        {height:panel.style.height,borderRadius:expanded?'18px':'28px',transform:panel.style.transform},
      ],timing);
      animations.push(transition);
      if (!expanded) void transition.finished.then(() => {
        if (!panel.isConnected) return;
        retain(false);
        requestAnimationFrame(()=>panel.querySelector<HTMLElement>('[data-reaction-toggle]')?.focus({preventScroll:true}));
      },()=>{});
      const head = panel.querySelector<HTMLElement>('[data-reaction-header]');
      const from = {transform:'translateY(-46px)'};
      const to = {transform:'translateY(0)'};
      const positions = expanded ? [from,to] : [to,from];
      if (head) animations.push(head.animate(positions.map((position,i) => ({
        ...position, opacity: expanded ? i : 1-i,
      })),timing));
      if (grid.current) animations.push(grid.current.animate(positions,timing));
      if (prompt) {
        const centered = promptPosition(parseFloat(panel.style.getPropertyValue('--reaction-height')));
        const path = [{transform:'translate(0,0)'},{transform:centered}];
        animations.push(prompt.animate(expanded ? path : path.reverse(),timing));
      }
      if (commands.current) animations.push(commands.current.animate([
        {visibility:'visible',opacity:1,transform:'none'},
        {visibility:'visible',opacity:0,transform:'translateY(-12px) scale(.94)'},
      ],{duration:190,direction:expanded ? 'normal' : 'reverse',easing:'ease-out'}));
    } else retain(false);
    window.addEventListener('resize',layout);
    view?.addEventListener('resize',layout);
    view?.addEventListener('scroll',layout);
    return () => {
      window.removeEventListener('resize',layout);
      view?.removeEventListener('resize',layout);
      view?.removeEventListener('scroll',layout);
      animations.forEach(animation => animation.cancel());
    };
  },[expanded]);

  const closeMenu = useRef(close);
  useLayoutEffect(() => { closeMenu.current = close; },[close]);
  const choose = useCallback((sticker: PackSticker, blob: Blob, button: HTMLButtonElement) => {
    const image = button.querySelector('img') ?? button;
    if (chooseReaction({conversation,seq},sticker,image.getBoundingClientRect(),blob,button)) closeMenu.current();
  },[conversation,seq]);
  const manage = () => { close(); navigate('/settings/messages/stickers'); };
  const toggleButton = <Button disabled={closing} className={styles.toggle} appearance="subtle" data-reaction-toggle
    aria-label={full ? '收起回应' : '展开回应'} aria-expanded={full} onClick={toggle}
    icon={full ? <ChevronUpRegular/> : <ChevronDownRegular/>}/>;
  return <div data-reaction-surface className={styles.root} ref={surface} onKeyDownCapture={event => {
    if (expanded && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); toggle(); return; }
    if (!grid.current?.contains(event.target as Node)) return;
    const step = {ArrowUp:-8,ArrowDown:8,ArrowLeft:-1,ArrowRight:1}[event.key];
    if (!step) return;
    const list = [...grid.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const next = list[list.indexOf(event.target as HTMLButtonElement)+step];
    if (next) { event.stopPropagation(); event.preventDefault(); next.focus(); }
  }}>
    <div className={styles.slot} ref={anchor}>
      <div className={styles.rail} ref={rail} data-reaction-picker data-expanded={expanded}>
      <div className={mergeClasses(styles.clip,closing && styles.folding)}>
        {full && <div className={styles.head} data-reaction-header ref={node=>{if (node) node.inert = closing;}}>
          <div className={styles.packs} role="group" aria-label="已添加的贴纸包">
            {packs.map(p => <Button key={p.id} aria-label={p.title} title={p.title} aria-pressed={p === pack}
              appearance={p === pack ? 'secondary' : 'subtle'} onClick={() => {
                select(p.id);
                if (grid.current) grid.current.scrollTop = 0;
              }}><PackTile item={p.featured[0]!} animated={false}/></Button>)}
          </div>
          <Button appearance="subtle" aria-label="管理贴纸包" title="管理贴纸包" onClick={manage} icon={<StickerAddRegular/>}/>
          {toggleButton}
        </div>}
        <div className={mergeClasses(styles.grid,full ? styles.full : styles.compact,!items.length && styles.withoutTiles)} data-pack-grid ref={grid} role="group" aria-label="回应">
          {items.slice(0,full ? 8 : 7).map(item => <PackTile key={item.id} item={item} choose={choose}
            pressed={chosen === item.id} disabled={state.busy}/>)}
          {rows && Array.from({length:Math.max(0,Math.ceil(items.length/8)-1)},(_,i) => {
            const start = (i+1)*8;
            return <StickerRow key={items[start]!.id} rowClass={styles.row} rows={rows}
              items={items.slice(start,start+8)} disabled={state.busy} choose={choose} chosen={chosen}/>;
          })}
          {((expanded && badPack) || !items.length) && <div data-reaction-prompt className={styles.blank}>
            {failed || badPack ? <Button appearance="subtle" onClick={failed ? invalidatePacks : retry}>重新加载贴纸包</Button>
              : !value || pack ? <Spinner size="tiny"/>
              : <Button appearance="subtle" icon={<StickerAddRegular/>} onClick={manage}>添加贴纸包</Button>}
          </div>}
          {!full && <div style={{gridColumn:8,display:'grid'}}>{toggleButton}</div>}
        </div>
        </div>
      </div>
    </div>
    {children && <div ref={commands} className={mergeClasses(styles.commands,expanded && styles.covered)}>{children}</div>}
  </div>;
}

interface Participant { id: string; name: string; avatar: string | null }

export function ReactionStrip({conversation,seq,disabled,people,bare,own}: Target & {
  disabled:boolean; people:Participant[]; bare?:boolean; own?:boolean;
}) {
  const styles = useStyles();
  const target = {conversation,seq};
  const {groups,seen,busy,flight,error} = useReactions(target);
  const {isDark} = useThemeMode();
  const toast = useAppToast();
  const strip = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const last = useRef(groups);
  const height = useRef<number>();
  const shape = groups.map(group=>group.sticker.id).join('/');
  const shown = groups.length ? groups : last.current;
  const playing = useRef(0);
  const [,advance] = useState(0);
  const [poses,setPoses] = useState<Record<string,string>>({});
  const wasBusy = useRef(false);
  useLayoutEffect(()=>{
    if (groups.length) last.current = groups;
  },[groups]);

  // Commit one measured timeline extent. During the sweep the bubble grows by
  // exactly the space released by its outer margin. Text and images never scale.
  useLayoutEffect(()=>{
    const box = slot.current;
    const parent = box?.closest<HTMLElement>('[data-message-bubble]');
    if (!box || !strip.current) { height.current = 0; return; }
    const exit = !shape;
    box.inert = exit;
    const to = exit ? 0 : box.offsetHeight;
    const from = height.current ?? to;
    height.current = to;
    const finish = () => {
      if (exit) { last.current = []; advance(n=>n+1); }
    };
    if (prefersReducedMotion() || from === to) { finish(); return; }
    const delta = to-from;
    const movements:Animation[] = [];
    const timing = {...reactionTiming,fill:'both' as const};
    const resize = box.animate([
      {height:from+'px',overflow:'clip',opacity:from ? 1 : .25},
      {height:to+'px',overflow:'clip',opacity:exit ? 0 : 1},
    ],timing);
    movements.push(resize);
    const shell = parent ?? box;
    movements.push(shell.animate([{marginBottom:delta+'px'},{marginBottom:'0px'}],timing));
    const meta = parent?.closest('[data-seq]')?.querySelector('[data-message-meta]');
    if (meta) movements.push(meta.animate([{transform:'translateY('+(-delta)+'px)'},{transform:'none'}],timing));
    let settled = false;
    const release = () => movements.forEach(animation=>animation.cancel());
    void resize.finished.then(()=>{
      settled = true;
      release();
      finish();
    },()=>{});
    return ()=>{
      if (!settled) height.current = box.offsetHeight;
      release();
    };
  },[shape]);

  const next = groups.filter(g => g.latest > seen).sort((a,b) => a.latest-b.latest)[0];
  const local = flight?.sticker;
  const incoming = groups.find(g => g.latest === playing.current && playing.current > 0);
  const candidate = local ?? incoming?.sticker ?? next?.sticker;
  const pending = flight ? 0 : incoming?.latest ?? next?.latest ?? 0;
  const active = groups.some(g => g.sticker.id === candidate?.id);
  const revision = candidate?.id;
  useEffect(() => {
    if (error && wasBusy.current) toast.notify('error','回应未发送',
      describeError(new ApiError(error,409,''),'请检查连接后重试。'));
    wasBusy.current = busy;
  },[error,busy,toast]);

  useLayoutEffect(() => {
    const anchor = strip.current?.querySelector<HTMLElement>('[data-reaction-id="'+revision+'"]');
    const icon = anchor?.firstElementChild as HTMLElement | null;
    const auth = sessionStore.get().device?.authKey;
    if (!active || !anchor || !icon || !candidate || !auth || disabled) return;
    let intersecting = false, foreground = false, started = false, disposed = false;
    let cancel: (() => void) | undefined;
    const target = {conversation,seq};
    const visible = () => {
      if (!intersecting || !foreground || document.hidden) return false;
      const rect = anchor.getBoundingClientRect();
      return anchor.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
    };
    const consume = () => {
      started = true;
      if (pending) {
        // Receipt publication updates the external store synchronously.
        playing.current = pending;
        playedReaction(target,pending);
      }
    };
    const done = (pose?:string) => {
      cancel = undefined;
      if (disposed) return;
      if (pose) setPoses(prev => ({...prev,[candidate.id]:pose}));
      if (flight) finishFlight(target,flight);
      if (started && pending) {
        playing.current = 0;
        advance(n=>n+1);
      }
    };
    const attempt = () => {
      if (disposed || started || cancel || (!flight && !visible())) return;
      if (prefersReducedMotion()) { consume(); done(); return; }
      cancel = playReaction(icon,candidate,readsFor(auth),flight,visible,consume,done);
    };
    const observer = new IntersectionObserver(entries => {
      intersecting = (entries.at(-1)?.intersectionRatio ?? 0) >= .5;
      attempt();
    },{threshold:[0,.5,1]});
    observer.observe(anchor);
    const release = observePlayback(anchor,allowed => { foreground = allowed; attempt(); });
    document.addEventListener('focusin',attempt);
    document.addEventListener('scroll',attempt,true);
    return () => {
      disposed = true;
      if (playing.current === pending) playing.current = 0;
      document.removeEventListener('scroll',attempt,true);
      document.removeEventListener('focusin',attempt);
      observer.disconnect();
      release();
      cancel?.();
    };
  },[conversation,seq,revision,active,pending,flight,disabled]);

  if (!shown.length) return null;
  const portraits = new Map(people.map(person => [person.id, person]));
  const showFaces = shown.reduce((sum,group)=>sum+group.count,0) <= 3 && shown.every(group =>
    group.actors?.length === group.count && group.actors.every(id => portraits.has(id)));
  return <div ref={slot} className={styles.slotBody} data-reaction-slot data-reaction-exit={!groups.length || undefined}>
    <div className={mergeClasses(styles.strip,bare && styles.bare)} data-reaction-strip ref={strip}>
    {shown.map(group => <button key={group.sticker.id} type="button" className={styles.badge} data-dark={isDark || undefined} data-outgoing={own || undefined}
      data-reaction-id={group.sticker.id} aria-pressed={group.chosen} disabled={disabled || busy}
      aria-label={badgeLabel(group)} onClick={event => {
        event.stopPropagation();
        chooseReaction(target,group.sticker,event.currentTarget.getBoundingClientRect());
      }}>
      <span className={styles.icon}>{poses[group.sticker.id] ? <img src={poses[group.sticker.id]} alt=""/>
        : <PackTile item={group.sticker} animated={false}/>}</span>
      {showFaces ? <span className={styles.faces} data-reaction-avatars aria-hidden>
        {group.actors!.map(id => {
          const person = portraits.get(id)!;
          return <AvatarView key={id} name={person.name} src={person.avatar} size={20}/>;
        })}
      </span> : <span data-reaction-count>{group.count}</span>}
    </button>)}
    </div>
  </div>;
}

function badgeLabel({chosen,sticker,count}:ReactionSnapshot['groups'][number]) {
  return (chosen ? '取消回应' : '回应') + sticker.name + '，共' + count + '人';
}

// The list has already applied readingShift. Invert its measured displacement
// only for this resize, leaving native scroll and the new layout untouched.
export function moveReactionRows(history: HTMLElement, before: RowExtent[], after: RowExtent[], scroll: number) {
  if (prefersReducedMotion() || before.length !== after.length) return;
  let shift = scroll;
  const offsets = new Map<string, number>();
  for (let i=0; i<after.length; i++) {
    const row = after[i]!, old = before[i]!;
    if (row.key !== old.key || !old.height) return;
    if (Math.abs(shift) > .5 && Math.abs(shift) < 160) offsets.set(row.key,shift);
    shift += old.height-row.height;
  }
  for (const node of history.querySelectorAll<HTMLElement>('[data-timeline-row]')) {
    const dy = offsets.get(node.dataset.timelineRow!);
    if (dy) node.animate([{transform:'translateY('+dy+'px)'},{transform:'translateY(0)'}],
      reactionTiming);
  }
}
