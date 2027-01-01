/*
 * The compact card and the global profile use the same visibility projection.
 * Only the full profile asks for activity. Activity details are projected by the server.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Textarea,
  MenuItem, MenuList, MenuPopover, MenuTrigger, PopoverSurface, Text, Tooltip, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import {
  ArrowPreviousRegular, AttachRegular, BookOpenRegular, CalendarLtrRegular, ChatRegular, ClockRegular, DeleteRegular, HistoryRegular,
  LockClosedRegular, LocationRegular, MoreHorizontalRegular, PersonAddRegular, PersonDeleteRegular, PersonRegular,
} from '@fluentui/react-icons';
import { requestDays, verificationLimit, type ActivityCalendar, type ActivitySlice, type ActivityTarget, type FriendAction } from '@closechat/shared/profile';
import { useDocumentTitle, navigate, currentPath, tabResume } from '../router.tsx';
import { api, describeError, type Conversation, type ProfileView, type UserProfile } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { conversationsStore, friendsStore, sessionStore, upsertConversation, useStore } from '../stores.ts';
import { currentDeviceKey, friendAction, openConversation, openProfileView } from '../secure-projection.ts';
import { AppDialog, AppDisclosure, AppPopover, AppMenu, ChoiceMenu } from '../surface-motion.tsx';
import { AvatarView, ConfirmDialog, ErrorState, LoadingState, PageHeader, PageSpinner, PresenceBadge, SettingsBody, SettingsGroup, useSettingsStyles } from '../ui.tsx';
import { desktopLayout } from '../ui-preferences/layout.ts';
import { profileHref, profileUsername } from '../route-path.ts';
import { formatJoined } from '../format.ts';
import { useActivityTimeline } from './activity-timeline.ts';
export { profileHref, profileUsername };

const useStyles = makeStyles({
  requestDialog: { width: 'min(400px, 100vw - 32px)', maxHeight: 'calc(100dvh - 40px)' },
  recipient: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM, minWidth: 0,
    marginBlock: tokens.spacingVerticalS + ' ' + tokens.spacingVerticalL, overflowWrap: 'anywhere' },
  pop: { width: 'min(360px, 90vw)', maxHeight: 'min(540px, 85dvh)', overflowY: 'auto',
    borderRadius: '18px', padding: '20px', boxSizing: 'border-box', backgroundColor: tokens.colorNeutralBackground2 },
  header: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalL, minWidth: 0 },
  identity: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0,
    maxWidth: '100%', overflowWrap: 'anywhere', gap: tokens.spacingVerticalXXS },
  centerIdentity: { alignItems: 'center', gap: 0, '& > h1': { margin: 0 } },
  pagePresence: { marginTop: tokens.spacingVerticalS },
  profile: {
    display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center',
    gap: tokens.spacingVerticalM, paddingBlock: tokens.spacingVerticalL, overflowWrap: 'anywhere',
    width: '100%', maxWidth: '560px', marginInline: 'auto',
    '& > .fui-Avatar': {
      width: 'clamp(128px, 22vw, 208px)', height: 'clamp(128px, 22vw, 208px)',
      fontSize: 'clamp(48px, 8vw, 76px)',
    },
    '@media (max-width: 600px)': { paddingBlock: tokens.spacingVerticalS },
  },
  profileMeta: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center',
    columnGap: tokens.spacingHorizontalL, rowGap: tokens.spacingVerticalXS, maxWidth: '100%',
    color: tokens.colorNeutralForeground3, '&:empty': { display: 'none' } },
  metaItem: { display: 'inline-flex', gap: tokens.spacingHorizontalXS, alignItems: 'center', minWidth: 0,
    '& > svg': { flexShrink: 0, fontSize: tokens.fontSizeBase400 } },
  profileActions: { display: 'flex', gap: tokens.spacingHorizontalS, width: 'min(272px, 100%)',
    flexWrap: 'wrap', marginBlock: tokens.spacingVerticalXS,
    '& > button:not([aria-haspopup])': { flexGrow: 1 } },
  handle: { color: tokens.colorNeutralForeground3 },
  info: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  detail: { display: 'flex', alignItems: 'center', gap: '6px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap',
    minWidth: 0, maxWidth: '100%', '& > svg': {flexShrink: 0} },
  facts: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: '16px', rowGap: '4px',
    color: tokens.colorNeutralForeground2, '& > span': {whiteSpace: 'nowrap'} },
  centered: { justifyContent: 'center' },
  actions: { display: 'flex', justifyContent: 'center', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginTop: '16px' },
  footer: { flexShrink: 0, borderTop: '1px solid '+tokens.colorNeutralStroke3 },
  footerActions: { paddingBlock: '12px max(12px, env(safe-area-inset-bottom))',
    display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS,
    '& > button': { flexGrow: 1 } },
  avatar: { display: 'flex', flexShrink: 0, padding: 0, border: 'none', borderRadius: tokens.borderRadiusCircular,
    cursor: 'pointer', backgroundColor: 'transparent' },
  danger: { color: tokens.colorPaletteRedForeground1 },
  heat: { position: 'relative', overflowX: 'auto', padding: '4px 2px 12px', minWidth: 0 },
  graph: { display: 'grid', gridTemplateRows: '20px repeat(7, 12px)', gridAutoColumns: '12px', gap: '3px', width: 'max-content' },
  dayTip: { pointerEvents: 'none' },
  tile: { border: 0, borderRadius: '3px', width: '12px', height: '12px', padding: 0,
    ':enabled': { cursor: 'pointer' }, ':hover': { outline: '1px solid '+tokens.colorNeutralForeground2 },
    '&[data-outside=true]:not(:hover):not(:focus-visible)': { opacity: 0.55 },
    '&[data-boundary=true]': { outline: '2px solid '+tokens.colorNeutralForeground1 } },
  line: { display: 'flex', alignItems: 'center', gap: '8px', justifyContent: 'space-between', flexWrap: 'wrap' },
  period: { contentVisibility: 'auto', containIntrinsicSize: 'auto 160px' },
  periodHeading: { margin: 0, textWrap: 'balance' },
  wholeMonth: { flexShrink: 0, whiteSpace: 'nowrap' },
  calendarHeader: {
    display:'grid', gridTemplateColumns:'auto minmax(0,1fr) auto', alignItems:'center',
    columnGap:tokens.spacingHorizontalM, rowGap:tokens.spacingVerticalS,
    paddingBottom:tokens.spacingVerticalM, borderBottom:'1px solid '+tokens.colorNeutralStroke3,
    '@container setting-group (max-width: 520px)': { gridTemplateColumns:'1fr auto' },
    '@container setting-group (max-width: 274px)': { gridTemplateColumns:'1fr', justifyItems:'start' },
  },
  summary: {
    color:tokens.colorNeutralForeground2,
    '@container setting-group (max-width: 520px)': { gridRow:2, gridColumn:'1 / -1' },
  },
  selection: {
    display:'inline-flex', alignItems:'center', padding:tokens.spacingHorizontalXXS, gap:tokens.spacingHorizontalXXS,
    backgroundColor:tokens.colorNeutralBackground3, borderRadius:tokens.borderRadiusLarge,
    '& > button': { minWidth:0, paddingInline:tokens.spacingHorizontalS, minHeight:'28px',
      whiteSpace:'nowrap', color:tokens.colorNeutralForeground2, borderRadius:tokens.borderRadiusMedium },
    '& > button[aria-pressed=true]': { backgroundColor:tokens.colorNeutralBackground1,
      color:tokens.colorBrandForeground1, boxShadow:tokens.shadow2 },
  },
  legend: { display:'flex', alignItems:'center', gap:tokens.spacingHorizontalXS, color:tokens.colorNeutralForeground3 },
  more: {
    display:'flex', marginTop:tokens.spacingVerticalL, borderRadius:tokens.borderRadiusMedium,
    border:'1px solid '+tokens.colorNeutralStroke2,
    '& > button': {
      minHeight:'34px', color:tokens.colorBrandForegroundLink, fontSize:tokens.fontSizeBase200,
      ':hover': { color:tokens.colorBrandForegroundLinkHover, backgroundColor:tokens.colorSubtleBackgroundHover },
    },
    '& > button:first-child': { flexGrow:1 },
    '& > button:not(:first-child)': {
      borderInlineStartWidth:'1px', borderInlineStartStyle:'solid',
      borderInlineStartColor:tokens.colorNeutralStroke2, borderRadius:0,
    },
  },
  dayTitle: { display:'flex', alignItems:'center', gap:'12px', marginBlock:'22px 12px',
    '::after': { content:'""', flexGrow:1, height:'1px', backgroundColor:tokens.colorNeutralStroke2 } },
  timeline: { listStyleType:'none', margin:0, padding:'0 0 0 14px',
    '& > li': { position:'relative', borderInlineStartWidth:'1px', borderInlineStartStyle:'solid', borderInlineStartColor:tokens.colorNeutralStroke2,
      paddingInlineStart:'24px', paddingBlock:'5px 18px', minWidth:0, overflowWrap:'anywhere' } },
  marker: { position:'absolute', insetInlineStart:'-15px', top:0, display:'grid', placeItems:'center',
    width:'29px', height:'29px', borderRadius:tokens.borderRadiusCircular, backgroundColor:tokens.colorNeutralBackground5,
    color:tokens.colorNeutralForeground2, fontSize:'17px' },
  entry: { marginTop:'5px', display:'grid', alignItems:'center', gridTemplateColumns:'minmax(0,1fr) auto min(22%, 140px)',
    columnGap:'12px', '@media (max-width: 500px)': { columnGap:'6px', gridTemplateColumns:'minmax(0,1fr) auto 32px' } },
  peer: { color:tokens.colorBrandForegroundLink, minWidth:0, justifySelf:'start', justifyContent:'flex-start',
    paddingInline:'3px', maxWidth:'100%', gap:'8px', '& .fui-Button__icon': { flexShrink:0, width:'24px' } },
  peerName: { textOverflow:'ellipsis', overflow:'hidden', whiteSpace:'nowrap' },
  track: { display:'block', height:'7px', borderRadius:tokens.borderRadiusCircular, backgroundColor:tokens.colorNeutralBackground5,
    '& > span': { display:'block', minWidth:'3px', borderRadius:'inherit', height:'100%', backgroundColor:tokens.colorBrandBackground } },
});

function useProfile(username: string, card: boolean, authenticated: boolean) {
  const [result, setResult] = useState<{ username: string; authenticated: boolean; profile?: ProfileView; error?: string }>();
  const [revision, retry] = useState(0);
  const changed = useStore(friendsStore).revision;
  useEffect(() => {
    if (!username) return;
    let active = true;
    const key = currentDeviceKey();
    void api.profileOf(username, card).then(async wire => {
      if (authenticated && !key) throw Error('device_unknown');
      const { display: _packet, ...basic } = wire;
      const profile = authenticated && key ? await openProfileView(key, wire) : { ...basic, avatar: null };
      if (active && key === currentDeviceKey()) setResult({ username, authenticated, profile });
    }).catch(error => {
      if (active) setResult({ username, authenticated, error: describeError(error) });
    });
    return () => { active = false; };
  }, [username, card, authenticated, revision, changed]);
  const current = result?.username === username && result.authenticated === authenticated ? result : undefined;
  return { profile: current?.profile, error: current?.error, retry: () => retry(value => value + 1) };
}

const activityKinds = [
  { field:'messages', title:(n: number) => `发送了 ${n} 条消息`, unit:'条', Icon:ChatRegular },
  { field:'attachments', title:(n: number) => `发送了 ${n} 个附件`, unit:'个', Icon:AttachRegular },
  { field:'reads', title:(n: number) => `阅读了 ${n} 条消息`, unit:'条', Icon:BookOpenRegular },
  { field:'added', title:(n: number) => `建立了 ${n} 次好友关系`, unit:'次', Icon:PersonAddRegular },
  { field:'removed', title:(n: number) => `解除了 ${n} 次好友关系`, unit:'次', Icon:PersonDeleteRegular },
] as const;

function activityIdentity(target: ActivityTarget | undefined, viewer: UserProfile | null, conversation?: Conversation) {
  // Older servers sent a viewer-relative peer, which cannot identify the recipient.
  if (target?.kind === 'group') return {name:target.title || '群聊', avatar:null};
  if (target?.kind !== 'direct' || !target.counterpart) return {name:'', avatar:null};
  if (target.counterpart === 'viewer') {
    return {name:'你', avatar:viewer?.avatar ?? null, initials:viewer?.nickname || viewer?.username};
  }
  const { accountId, username } = target.counterpart;
  const local = conversation?.peer_account_id === accountId ? conversation : undefined;
  return {name:username, avatar:local?.peer_avatar ?? null};
}

function activityLabel(field: typeof activityKinds[number]['field'], name: string, target?: ActivityTarget) {
  if (!name) return '查看会话';
  if (target?.kind === 'group') {
    if (field === 'reads') return '在 ' + name + ' 中阅读';
    return '发送至 ' + name;
  }
  const self = target?.kind === 'direct' && target.counterpart === 'viewer';
  const person = self ? '你' : ' ' + name;
  switch (field) {
    case 'messages':
    case 'attachments': return '发给' + person;
    case 'reads': return '来自' + person;
    case 'added': return self ? '与你成为好友' : `与 ${name} 成为好友`;
    case 'removed': return self ? '与你解除好友关系' : `与 ${name} 解除好友关系`;
  }
}

const ActivityTimeline = memo(function ActivityTimeline({ detail, byId }: {
  detail: Detail; byId: ReadonlyMap<string, Conversation>;
}) {
  const styles = useStyles();
  const {identity, profile} = useStore(sessionStore);
  const viewer = profile?.account_id === identity?.account_id ? profile : null;
  const { own } = detail;
  const blocks = activityKinds.map(({field,title,unit,Icon})=>{
    const rows = detail.conversations.filter(item=>item[field]>0).sort((a,b)=>b[field]-a[field]);
    const visible = rows.reduce((total,row)=>total+row[field],0);
    const total = Math.max(own?.[field] ?? 0,visible);
    if (!total) return null;
    const limit = 6;
    const entries = rows.map(row=>{
      const person = activityIdentity(row.target, viewer, byId.get(row.id));
      const label = activityLabel(field, person.name, row.target);
      const count = row[field];
      return <div className={styles.entry} key={row.id}>
        <Button appearance="transparent" className={styles.peer} onClick={()=>navigate('/messages/'+row.id)}
          aria-label={label+'，打开会话'}
          icon={<AvatarView size={24} name={person.initials || person.name || '会话'} src={person.avatar}/>}>
          <span className={styles.peerName}>{label}</span>
        </Button>
        <Text size={200} className={styles.handle}>{count} {unit}</Text>
        <span className={styles.track} aria-hidden="true"><span style={{width:(100*count/rows[0]![field])+'%'}}/></span>
      </div>;
    });
    return <li key={field} data-activity-kind={field}>
      <span className={styles.marker}><Icon/></span>
      <div className={styles.line}>
        <Text weight="semibold">{title(total)}</Text>
        {rows.length>1 && <Text className={styles.handle} size={200}>{rows.length} 个会话</Text>}
      </div>
      {entries.slice(0,limit)}
      {rows.length>limit && <AppDisclosure title={'另有 '+(rows.length-limit)+' 个会话'}>
        {entries.slice(limit)}
      </AppDisclosure>}
      {total>visible && <Text size={200} className={styles.handle}>
        {total-visible} {unit}无可查看的会话明细
      </Text>}
    </li>;
  }).filter(Boolean);
  if (own?.minutes) blocks.push(<li key="online">
    <span className={styles.marker}><ClockRegular/></span>在线约 {own.minutes} 分钟
  </li>);
  if (own?.historical) blocks.push(<li key="legacy">
    <span className={styles.marker}><HistoryRegular/></span>
    旧版记录另有至少 {own.historical} 次活动，未保留可核实的明细
  </li>);
  if (detail.privateCount) blocks.push(<li key="private" className={styles.handle}>
    <span className={styles.marker}><LockClosedRegular/></span>
    {detail.privateCount} 次私有活动
  </li>);
  return blocks.length ? <ol className={styles.timeline}>{blocks}</ol>
    : <Text className={styles.handle}>{detail.month ? '该月暂无活动记录'
      : detail.date===detail.endDate ? '当天暂无活动记录' : '所选时段暂无活动记录'}</Text>;
});

function activityDate(date: string) {
  const [year, month, day] = date.split('-').map(Number);
  return `${year}年${month}月${day}日`;
}

function monthName(month: string) {
  return month.slice(0,4)+'年'+Number(month.slice(5))+'月';
}

type Detail = NonNullable<ActivityCalendar['detail']>;
function periodName(detail: Detail) {
  if (detail.month) return monthName(detail.month);
  const start = activityDate(detail.date);
  const end = detail.endDate;
  if (!end || detail.date===end) return start;
  const sameYear = detail.date.slice(0,4)===end.slice(0,4);
  const sameMonth = detail.date.slice(0,7)===end.slice(0,7);
  const suffix = sameMonth ? Number(end.slice(8))+'日'
    : sameYear ? Number(end.slice(5,7))+'月'+Number(end.slice(8))+'日' : activityDate(end);
  return start+'至'+suffix;
}

const colors = [tokens.colorNeutralBackground5,...[26,50,75,100].map(percent=>
  'color-mix(in srgb, '+tokens.colorBrandBackground+' '+percent+'%, '+tokens.colorNeutralBackground5+')')];

const ActivityGrid = memo(function ActivityGrid({ data, head, picking, anchor, choose }: {
  data: ActivityCalendar; head: Detail; picking: boolean; anchor: string | undefined;
  choose: (date: string, extend: boolean) => void;
}) {
  const styles = useStyles();
  const { year } = data;
  const latest = Number(data.today.slice(0,4));
  const grid = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const view=grid.current;
    const tile=view?.querySelector<HTMLElement>('[tabindex="0"]');
    if (view && tile) view.scrollLeft=tile.offsetLeft-view.clientWidth/2;
  },[data]);
  const firstDay = data.recentFrom ?? year+'-01-01';
  const lastDay = data.recentFrom ? data.today : year+'-12-31';
  const first = Date.parse(firstDay);
  const length = (Date.parse(lastDay)-first)/86400000+1;
  const offset = (new Date(first).getUTCDay()+6)%7;
  const columns = Math.ceil((length+offset)/7);
  // The first partial month must leave three columns before the next label.
  const labelFirst = new Date(first+20*86400000).getUTCMonth()===new Date(first).getUTCMonth();
  const days = new Map(data.days.map(day => [day.date,day]));
  const start = head.rangeStart ?? head.date;
  const range = !picking && !head.month && start!==head.endDate;
  const focus = [picking && anchor,!head.month && start,head.endDate].find(date=>
    date && date>=firstDay && date<=lastDay) || (latest===year ? data.today : lastDay);
  const cells = [];
  for (let i=0; i<length; i++) {
    const date = new Date(first+i*86400000).toISOString().slice(0,10);
    const column = Math.floor((i+offset)/7)+1;
    const row = (i+offset)%7+2;
    const item = days.get(date);
    if ((date.endsWith('-01') || (!i && labelFirst)) && column+2<=columns) {
      cells.push(<Text size={200} key={'month'+date} className={styles.handle}
        style={{gridColumn: column+' / span 3',gridRow: 1}}>{Number(date.slice(5,7))} 月</Text>);
    }
    const tip = activityDate(date) + (item ? (item.partial ? '至少有 ' : '有 ') + item.count + ' 次活动' : '没有活动');
    const selected = picking ? anchor===date : !head.month && date>=start && date<=head.endDate!;
    const boundary = selected && (picking || date===start || date===head.endDate);
    cells.push(<Tooltip key={date} content={{ children: tip, className: styles.dayTip }} relationship="description" positioning="above" withArrow>
      <button type="button" className={styles.tile} aria-pressed={selected} data-boundary={boundary} data-outside={range && !selected} aria-label={tip}
        tabIndex={focus===date ? 0 : -1} data-day={i}
        style={{gridColumn:column,gridRow:row,backgroundColor:colors[item?.level ?? 0]}}
        onKeyDown={event=>{
          const delta = ({ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1} as Record<string,number>)[event.key];
          if (!delta) return;
          event.preventDefault();
          grid.current?.querySelector<HTMLButtonElement>('[data-day="'+(i+delta)+'"]')?.focus();
        }}
        onClick={event=>choose(date,event.shiftKey)}/>
    </Tooltip>);
  }
  return <div ref={grid} className={styles.heat}>
    <div className={styles.graph} data-activity-calendar role="group"
      aria-label={activityDate(firstDay)+'至'+activityDate(lastDay)}>{cells}</div>
  </div>;
});

function Contributions({ username }: { username: string }) {
  const revision = useStore(friendsStore).revision;
  const identity = useStore(sessionStore).identity;
  return <ActivityPanel key={identity?.session_id+':'+revision} username={username}/>;
}

function ActivityPanel({ username }: { username: string }) {
  const styles = useStyles();
  const { calendar:data,pages,select,changeYear,append,busy,error,retry } = useActivityTimeline(username);
  const [anchor,setAnchor] = useState<string>();
  const [picking,setPicking] = useState(false);
  const conversations = useStore(conversationsStore).conversations;
  const byId = useMemo(()=>new Map(conversations.map(row=>[row.conversation_id,row])),[conversations]);
  const choose = useCallback((date: string, extend: boolean) => {
    if (picking && !anchor) {
      setAnchor(date);
      return;
    }
    const other = (picking || extend) && anchor ? anchor : date;
    const [from,to] = date<other ? [date,other] : [other,date];
    setPicking(false);
    setAnchor(other);
    select({from,to});
  },[anchor,picking,select]);
  if (data?.hidden) return null;
  if (!data?.detail) return error ? <ErrorState message={error} onRetry={retry}/> : <PageSpinner/>;
  const year = data.year;
  const head = pages[0] ?? data.detail;
  const tail = pages.at(-1) ?? head;
  const previous = tail.previous;
  const jump = tail.previousActiveMonth;
  function showPeriod(window: ActivitySlice, mode: 'calendar' | 'period') {
    setPicking(false);
    setAnchor(undefined);
    select(window,mode);
  }
  const latest = Number(data.today.slice(0,4));
  const years = [{value:'recent',label:'近一年'},...Array.from({length: latest-Math.min(year,data.firstYear,latest)+1},
    (_,i) => ({ value: String(latest-i), label: latest-i+' 年' }))];
  const total = data.days.reduce((sum,item)=>sum+item.count,0);
  const yearEnd = year===latest ? data.today : year+'-12-31';
  const wholeYear = !data.recentFrom && !picking && !head.month && !head.rangeStart && head.date===year+'-01-01' && head.endDate===yearEnd;
  return <SettingsGroup title="年度活动">
    <div className={styles.calendarHeader}>
      <ChoiceMenu inline label="活动年份" value={data.recentFrom ? 'recent' : String(year)} options={years}
        onChange={changeYear}/>
      <Text className={styles.summary}>{total
        ? `活跃 ${data.days.length} 天，${data.days.some(day=>day.partial) ? '至少有' : '共有'} ${total} 次活动`
        : data.recentFrom ? '近一年没有活动' : '本年没有活动'}</Text>
      <div className={styles.selection} role="group" aria-label="活动时段">
        <Button size="small" appearance="subtle" icon={<CalendarLtrRegular/>} aria-pressed={picking} onClick={()=>{
          setAnchor(undefined);
          setPicking(!picking);
        }}>{picking ? '取消选择' : '选择时段'}</Button>
        <Button size="small" appearance="subtle" aria-pressed={wholeYear}
          onClick={()=>showPeriod({from:year+'-01-01',to:yearEnd},'calendar')}>查看全年</Button>
      </div>
    </div>
    <ActivityGrid data={data} head={head} picking={picking} anchor={anchor} choose={choose}/>
    <div className={styles.line}>
      <Text size={200} className={styles.handle} role="status">{picking
        ? anchor ? '从'+activityDate(anchor)+'起，选择另一日期' : '选择起始日期'
        : head.rangeStart ? '已选'+activityDate(head.rangeStart)+'至'+activityDate(head.endDate!) : '选择日期查看活动'}</Text>
      <Text size={200} className={styles.legend}>少 {colors.map((backgroundColor,i) =>
        <span key={i} className={styles.tile} style={{backgroundColor}}/>)} 多</Text>
    </div>
    <div aria-live="polite" aria-busy={busy}>
      {pages.map((detail,index)=><section key={detail.date+'/'+detail.endDate} className={styles.period}
        data-activity-period={detail.month ?? detail.date} aria-label={periodName(detail)}>
        <div className={styles.dayTitle}>
          <Text weight="semibold" as="h3" className={styles.periodHeading}>{periodName(detail)}</Text>
          {!index && !detail.month && detail.date.slice(0,7)===detail.endDate?.slice(0,7) &&
            <Button className={styles.wholeMonth} size="small" appearance="subtle"
              onClick={()=>showPeriod({month:detail.date.slice(0,7)},'period')}>查看整月</Button>}
        </div>
        <ActivityTimeline detail={detail} byId={byId}/>
      </section>)}
      {error ? <ErrorState message={error} onRetry={retry}/> :
        busy ? <PageSpinner/> :
        previous && <div className={styles.more}>
          <Button appearance="transparent" onClick={()=>append(previous)}>显示更多活动</Button>
          {jump && <Tooltip relationship="label" content={'跳至'+monthName(jump)}>
            <Button appearance="transparent" icon={<ArrowPreviousRegular/>} onClick={()=>append({month:jump})}/>
          </Tooltip>}
        </div>}
    </div>
  </SettingsGroup>;
}

function ProfileIdentity({ username, nickname, presence, mode }: {
  username: string; nickname?: string | undefined; presence?: ProfileView['presence'];
  mode: 'page' | 'card' | 'mobile' | 'request';
}) {
  const styles = useStyles();
  const full = mode === 'page';
  const compact = mode === 'request';
  const display = nickname?.trim();
  const showNickname = display && display !== username;
  return <div className={mergeClasses(styles.identity, full && styles.centerIdentity)} data-profile-identity={mode}>
    {showNickname && <Text as={full ? 'h1' : 'span'} dir="auto" size={full ? 600 : compact ? 300 : 500}
      weight="semibold">{display}</Text>}
    <Text as={full && !showNickname ? 'h1' : 'span'} size={full ? 400 : compact ? 200 : 300}
      className={styles.handle}>{username}</Text>
    {presence && <PresenceBadge presence={presence} className={full ? styles.pagePresence : undefined}/>}
  </div>;
}

type Recipient = { username: string; nickname?: string | undefined; portrait: ReactNode; previous?: string | undefined };

export function useFriendRequest() {
  const styles = useStyles();
  const toast = useAppToast();
  const [recipient, setRecipient] = useState<Recipient>();
  const [open, setOpen] = useState(false);
  const [verification, setVerification] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  function start(person: Recipient) {
    setRecipient(person);
    setVerification(person.previous ?? '');
    setError('');
    setOpen(true);
  }
  async function send() {
    if (!recipient || sending || !open) return;
    setSending(true);
    setError('');
    try {
      const result = await friendAction('request', recipient.username, verification.trim());
      setOpen(false);
      toast.success(result.status === 'accepted' ? '已成为好友' : '好友申请已发送');
    } catch (reason) {
      setError(describeError(reason));
    } finally { setSending(false); }
  }
  const dialog = recipient && <AppDialog open={open}
    onOpenChange={(_, data) => { if (!sending) setOpen(data.open); }}
    onExited={() => { setRecipient(undefined); setVerification(''); }}>
    <DialogSurface className={styles.requestDialog}>
      <DialogBody>
        <DialogTitle>申请添加好友</DialogTitle>
        <DialogContent>
          <div className={styles.recipient}>
            {recipient.portrait}
            <ProfileIdentity mode="request" username={recipient.username} nickname={recipient.nickname}/>
          </div>
          <Field label="验证信息" hint={'可留空，申请有效期为 '+requestDays+' 天'} validationMessage={error || null}>
            <Textarea value={verification} maxLength={verificationLimit} resize="vertical" rows={4}
              placeholder="向对方介绍一下自己" disabled={sending}
              onChange={(_, data) => setVerification(data.value)} />
          </Field>
        </DialogContent>
        <DialogActions>
          <Button disabled={sending} onClick={() => setOpen(false)}>取消</Button>
          <Button appearance="primary" disabled={sending} onClick={() => void send()}>发送</Button>
        </DialogActions>
      </DialogBody>
    </DialogSurface>
  </AppDialog>;
  return { start, dialog };
}

function ProfileContent({ username, mode, authenticated = true, close }: {
  username: string; mode: 'page' | 'mobile' | 'card'; authenticated?: boolean; close?: () => void;
}) {
  const styles = useStyles();
  const layout = useSettingsStyles();
  const request = useFriendRequest();
  const { profile, error, retry } = useProfile(username,mode!=='page',authenticated);
  const [busy,setBusy] = useState(false);
  const [confirm,setConfirm] = useState(false);
  const toast = useAppToast();
  const origin = tabResume.read<string>('card:origin') ?? '/messages';
  const ancestors = [{ label: origin.startsWith('/friends') ? '好友' : '消息', to: origin }];
  if (!profile) return <>
    {mode === 'mobile' && <PageHeader title="个人资料" ancestors={ancestors}/>}
    {error ? <ErrorState message={error} onRetry={retry}/> : <LoadingState label="正在加载个人资料"/>}
  </>;
  const relationship = profile.relationship;
  const fields = profile.display;
  function visit(path: string) { close?.(); navigate(path); }
  async function act(action: Exclude<FriendAction,'request'> | 'message') {
    if (busy) return;
    setBusy(true);
    try {
      if (action === 'message') {
        const opened = await api.openConversation(username);
        const key = currentDeviceKey();
        if (opened.conversation && key) upsertConversation(await openConversation(key,opened.conversation));
        visit('/messages/'+opened.conversation_id);
      } else {
        await friendAction(action,username);
        retry();
      }
    } catch (reason) { toast.error('好友操作失败',reason); }
    finally { setBusy(false); setConfirm(false); }
  }
  const menu = <AppMenu><MenuTrigger disableButtonEnhancement>
    <Button icon={<MoreHorizontalRegular/>} aria-label="更多操作" disabled={busy} />
  </MenuTrigger><MenuPopover><MenuList>
    {mode!=='page' && profile.homepageAvailable && <MenuItem icon={<PersonRegular/>} onClick={() => visit(profileHref(username))}>打开个人主页</MenuItem>}
    <MenuItem icon={<ChatRegular/>} onClick={() => visit('/messages')}>打开消息列表</MenuItem>
    {relationship==='friend' && <MenuItem className={styles.danger} icon={<DeleteRegular/>} onClick={() => setConfirm(true)}>删除好友</MenuItem>}
  </MenuList></MenuPopover></AppMenu>;
  const actionStyle = mode === 'page' ? styles.profileActions
    : mode === 'mobile' ? mergeClasses(layout.contentWidth, styles.footerActions) : styles.actions;
  const actions = <div className={actionStyle}>
    {mode === 'card' && authenticated && menu}
    {relationship==='friend' && <Button appearance="primary" disabled={busy} onClick={() => void act('message')}>发消息</Button>}
    {relationship==='guest' && <Button appearance="primary" onClick={() => visit('/login?next='+encodeURIComponent(profileHref(username)))}>登录后添加好友</Button>}
    {relationship==='self' && <Button onClick={() => visit('/settings/profile/edit')}>编辑资料</Button>}
    {relationship==='pending_in' && <>
      <Button disabled={busy} onClick={() => void act('reject')}>拒绝</Button>
      <Button appearance="primary" disabled={busy} onClick={() => void act('accept')}>接受好友请求</Button>
    </>}
    {relationship==='pending_out' && <Button disabled={busy} onClick={() => void act('cancel')}>撤销申请</Button>}
    {(relationship==='available' || relationship==='pending_out') && <Button appearance="primary" disabled={busy}
      onClick={() => request.start({username, nickname:profile.nickname ?? '', portrait:
        <AvatarView name={profile.nickname || username} src={profile.avatar} size={48} />})}>
      {relationship==='pending_out' ? '重新申请' : '添加好友'}
    </Button>}
    {mode === 'page' && authenticated && menu}
    {request.dialog}
    <ConfirmDialog open={confirm} options={{title:'删除好友',message:'删除 '+username+' 后将无法继续发送消息，已有记录仍保留。',confirmLabel:'删除',danger:true,busy}}
      onConfirm={() => void act('remove')} onCancel={() => setConfirm(false)}/>
  </div>;
  const name = profile.nickname || profile.username;
  const avatar = <AvatarView name={name} src={profile.avatar} size={mode === 'page' ? 128 : 72}/>;
  const identity = <ProfileIdentity mode={mode} username={profile.username} nickname={profile.nickname}
    presence={profile.presence}/>;
  const facts = fields && (fields.gender || fields.age !== undefined || fields.monthDay || fields.zodiac) &&
      <div className={styles.facts + (mode === 'page' ? ' '+styles.centered : '')} aria-label="基本资料">
        {fields.gender && <Text>{({female:'女', male:'男', other:'其他'} as const)[fields.gender]}</Text>}
        {fields.age !== undefined && <Text>{fields.age} 岁</Text>}
        {fields.monthDay && <Text>{Number(fields.monthDay.slice(0,2))} 月 {Number(fields.monthDay.slice(3))} 日</Text>}
        {fields.zodiac && <Text>{fields.zodiac}</Text>}
      </div>;
  if (mode === 'page') return <SettingsBody>
    <article className={styles.profile}>
      {avatar}
      {identity}
      {actions}
      {profile.bio && <Text block dir="auto" style={{ whiteSpace: 'pre-wrap' }}>{profile.bio}</Text>}
      {facts}
      <div className={styles.profileMeta}>
        {fields?.region && <span className={styles.metaItem}>
          <LocationRegular aria-hidden="true"/><span>{fields.region}</span>
        </span>}
        {profile.joinedAt && <span className={styles.metaItem}>
          <CalendarLtrRegular aria-hidden="true"/>加入于 {formatJoined(profile.joinedAt)}
        </span>}
      </div>
    </article>
    {authenticated && <Contributions key={username} username={username}/>}
  </SettingsBody>;
  const info = <div className={styles.info}>
    <div className={styles.header}>
      {profile.homepageAvailable ? <button className={styles.avatar} aria-label="打开个人主页" onClick={() => visit(profileHref(username))}>{avatar}</button> : avatar}
      {identity}
    </div>
    {facts}
    {profile.bio && <div className={styles.detail}>{profile.bio}</div>}
    {fields?.region && <div className={styles.detail}><LocationRegular aria-hidden="true"/><span>{fields.region}</span></div>}
    {profile.joinedAt && <Text size={200} className={styles.handle}>加入于 {formatJoined(profile.joinedAt)}</Text>}
  </div>;
  if (mode==='card') return <>{info}{actions}</>;
  return <>
    <PageHeader title="个人资料" actions={menu} ancestors={ancestors}/>
    <SettingsBody>{info}</SettingsBody>
    <div className={styles.footer}>{actions}</div>
  </>;
}

export function ProfilePage({ username, authenticated }: { username: string; authenticated: boolean }) {
  useDocumentTitle(username);
  return <ProfileContent username={username} authenticated={authenticated} mode="page"/>;
}

export function ProfileCardPage({ username }: { username: string }) {
  useDocumentTitle('个人资料');
  return <ProfileContent username={username} mode="mobile"/>;
}

export function useProfileCard() {
  const styles = useStyles();
  const [target,setTarget] = useState<{username:string; anchor:HTMLElement}>();
  const [open,setOpen] = useState(false);
  const show = useCallback((username:string,anchor:HTMLElement) => {
    if (!username) return;
    if (!matchMedia(desktopLayout).matches) {
      tabResume.save('card:origin',currentPath());
      navigate('/profiles/card/'+encodeURIComponent(username));
      return;
    }
    setTarget({username,anchor});
    setOpen(true);
  },[]);
  const card = target && <AppPopover open={open} positioning={{target:target.anchor,position:'after',align:'start',offset:8}}
    onOpenChange={(_,data) => setOpen(data.open)}>
    <PopoverSurface className={styles.pop} aria-label="个人资料">
      <ProfileContent key={target.username} username={target.username} mode="card" close={() => setOpen(false)}/>
    </PopoverSurface>
  </AppPopover>;
  return { show, card };
}
