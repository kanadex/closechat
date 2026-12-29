/*
 * Aggregated console telemetry, without chat content or identifiers. The current
 * hour is partial. Failed reads remain distinguishable from a quiet installation.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Badge, Button, ProgressBar, Tab, TabList, Text, makeStyles, tokens } from '@fluentui/react-components';
import {
  ArrowClockwiseRegular, ClockRegular, DatabaseRegular, DocumentSearchRegular, PeopleRegular,
  ChatRegular, DesktopRegular, PlugConnectedRegular, SettingsRegular, TicketDiagonalRegular, PuzzlePieceRegular, ShieldCheckmarkRegular,
} from '@fluentui/react-icons';
import { can, type AdminActor, type ConsoleOverview, type ProcessSample, type ChatSample } from '@closechat/shared/admin';
import { EmptyState, ErrorState, PageHeader, SettingRow, SettingsBody, SettingsGroup } from '../ui.tsx';
import { Link } from '../router.tsx';
import { formatDateTime } from '../format.ts';
import { adminApi } from './admin-api.ts';
import { tabHref, type AdminTab } from './admin-shell.tsx';

export const useStatsStyles = makeStyles({
  body: { maxWidth:'1560px', fontVariantNumeric:'tabular-nums' },
  row: { display:'flex', flexWrap:'wrap', gap:'8px', alignItems:'center', justifyContent:'space-between', minWidth:0 },
  metrics: { display:'grid', gap:'12px', gridTemplateColumns:'repeat(auto-fit,minmax(172px,1fr))',
    '@media (max-width: 600px)': { gridTemplateColumns:'repeat(2,minmax(0,1fr))', gap:'8px' } },
  metric: { display:'flex', flexDirection:'column', minWidth:0, gap:'8px', color:'inherit', padding:'16px',
    borderRadius:tokens.borderRadiusXLarge, border:'1px solid '+tokens.colorNeutralStroke3, textDecorationLine:'none',
    backgroundColor:tokens.colorNeutralBackground2, overflowWrap:'anywhere',
    '@media (hover: hover)': { ':hover': { backgroundColor:tokens.colorNeutralBackground2Hover } },
    '@media (max-width: 600px)': { padding:'12px' } },
  label: { display:'flex', alignItems:'center', gap:'8px', flexWrap:'wrap',
    '& svg': { fontSize:'18px', color:tokens.colorBrandForeground1 } },
  amount: { fontSize:tokens.fontSizeHero800, lineHeight:'1.25', fontWeight:tokens.fontWeightSemibold,
    '@media (max-width: 600px)': { fontSize:tokens.fontSizeBase600 } },
  muted: { color:tokens.colorNeutralForeground3 },
  split: { display:'grid', gridTemplateColumns:'minmax(0,2fr) minmax(300px,1fr)', gap:'20px', alignItems:'start',
    '@media (max-width: 1100px)': { gridTemplateColumns:'minmax(0,1fr)' } },
  chart: { display:'grid', gridTemplateColumns:'max-content minmax(0,1fr)', gap:'8px', alignItems:'stretch', marginTop:'8px' },
  axis: { display:'flex', flexDirection:'column', justifyContent:'space-between', color:tokens.colorNeutralForeground3,
    fontSize:tokens.fontSizeBase200, height:'210px' },
  legend:{display:'flex',gap:'12px',flexWrap:'wrap','& i':{display:'inline-block',width:'9px',height:'9px',borderRadius:'2px',marginRight:'6px'}},
  tip: {position:'absolute',top:'8px',display:'grid',gap:'4px',pointerEvents:'none',padding:'10px 12px',
    backgroundColor:tokens.colorNeutralBackground1,borderRadius:tokens.borderRadiusLarge,boxShadow:tokens.shadow8},
  process:{ display:'grid',gap:'8px',padding:'14px 0',marginInline:'var(--setting-inset)',
    '& + &': {borderTop:'1px solid '+tokens.colorNeutralStroke2} },
  bars:{transformOrigin:'center 202px','@media (prefers-reduced-motion: no-preference)':{
    animationName:{from:{transform:'scaleY(0)'},to:{transform:'scaleY(1)'}},
    animationDuration:'320ms',animationTimingFunction:tokens.curveDecelerateMid}},
  graph: { height:'210px', width:'100%', touchAction:'pan-y', cursor:'crosshair' },
  segments: { display:'flex', gap:'2px', flexWrap:'wrap', '& button[aria-pressed="true"]': {
    backgroundColor:tokens.colorBrandBackground2, color:tokens.colorBrandForeground1 } },
  stack: { display:'grid', gap:'20px', minWidth:0 },
});

const number = (value:number) => value.toLocaleString('zh-CN');
const bytes = (value:number) => value >= 1024**3 ? (value/1024**3).toFixed(1)+' GiB' : number(Math.round(value/1024**2))+' MiB';
const percent = (value:number|null|undefined) => value == null ? '—' : value.toFixed(1)+'%';
const uptime = (s:number) => s < 60 ? s+' 秒' :
  (s>=86400 ? Math.floor(s/86400)+' 天 ' : '') + Math.floor(s%86400/3600)+' 时 '+Math.floor(s%3600/60)+' 分';

export interface SeriesRow { start:number; values:number[]; minutes:number; total:number; sampleIssue?:string }

export function SeriesChart({rows,legend,colors,title,date,format=number,stamp=formatDateTime,showMinutes=true}:{
  rows:SeriesRow[]; legend:string[]; colors:string[]; title:string; date:(start:number)=>string;
  format?:(value:number)=>string; stamp?:(at:number)=>string; showMinutes?:boolean;
}) {
  const styles = useStatsStyles();
  const [cursor,setCursor] = useState<number|null>(null);
  const [point,setPoint] = useState(false);
  const peak = Math.max(0,...rows.map(row=>row.total));
  const top = Math.max(4,Math.ceil(peak/4)*4);
  const width = 792/rows.length;
  const selected = Math.min(cursor ?? rows.length-1,rows.length-1);
  const row = rows[selected];
  const label = (i:number) => date(rows[i]!.start);
  const description = !row ? '' : stamp(row.start)+'，'+ (!row.minutes && !row.total ? row.sampleIssue ?? '没有采样' :
    legend.map((name,n)=>name+' '+format(row.values[n]!)).join('，')+
    (!showMinutes?'':'，'+(row.sampleIssue ?? '已采样 '+row.minutes+' 分钟')));
  if (!row) return null;
  return <>
    <div className={styles.chart}>
      <div className={styles.axis}>{[4,3,2,1,0].map(n=><span key={n}>{format(top*n/4)}</span>)}</div>
      <div style={{position:'relative',minWidth:0}}>
      <svg className={styles.graph} viewBox="0 0 800 210" preserveAspectRatio="none" role="slider" tabIndex={0}
        aria-label={title} aria-valuenow={selected} aria-valuemin={0} aria-valuemax={rows.length-1}
        aria-valuetext={description} onKeyDown={event=>{
          if (['ArrowRight','ArrowLeft','Home','End'].includes(event.key)) {
            event.preventDefault();
            setCursor(event.key === 'Home' ? 0 : event.key === 'End' ? rows.length-1
              : Math.min(rows.length-1,Math.max(0,selected+(event.key === 'ArrowLeft' ? -1 : 1))));
          }
        }} onPointerMove={event=>{
          const rect = event.currentTarget.getBoundingClientRect();
          setCursor(Math.max(0,Math.min(rows.length-1,Math.floor(((event.clientX-rect.left)*800/rect.width-4)/width))));
          setPoint(true);
        }} onPointerLeave={()=>{setCursor(null);setPoint(false);}}>
        {[4,3,2,1,0].map(n=><line key={n} x1="4" x2="796" y1={202-n*48} y2={202-n*48}
          stroke={tokens.colorNeutralStroke2} vectorEffect="non-scaling-stroke"/>)}
        <g className={styles.bars}>
          {rows.map((item,i)=>{
            const x = 4+i*width;
            let y = 202;
            return <g key={item.start}>
              {(!item.minutes && !item.total || i===selected) && <rect x={x} width={width} y={10} height={192}
                fill={i===selected ? tokens.colorBrandForeground1 : tokens.colorNeutralForeground3} opacity=".11"/>}
              {item.values.map((value,j)=>{
                const height = 192*value/top;
                y -= height;
                return <rect key={j} x={x+width*.18} width={width*.64} y={y} height={height}
                  rx={Math.min(3,height/3)} fill={colors[j]}/>;
              })}
            </g>;
          })}
        </g>
      </svg>
      {point && row && <div className={styles.tip} aria-hidden="true"
        style={selected<rows.length/2?{right:'4px'}:{left:'4px'}}>
        <Text size={200}>{stamp(row.start)}</Text>
        {row.minutes || row.total ? legend.map((name,i)=><Text key={name}>{name}　{format(row.values[i]!)}</Text>) : row.sampleIssue ?? '没有采样'}
      </div>}
      <div className={styles.row}>{[0,1,2,3,4].map(n=><Text key={n} size={200} className={styles.muted}>
        {label(Math.round(n*(rows.length-1)/4))}
      </Text>)}</div>
      </div>
    </div>
    <div className={styles.row}><Text size={200}>{description}</Text>
      <Text size={200} className={styles.muted}>区间峰值 {format(peak)}</Text></div>
  </>;
}

function Trend({data}: {data:ConsoleOverview}) {
  const styles = useStatsStyles();
  const [days,setDays] = useState(1);
  const [kind,setKind] = useState(data.chat?.hours.some(h=>h.minutes || h.text || h.media) ? 'messages' : 'audit');
  const chat = kind === 'messages';
  const step = days===1 ? 1 : days===3 ? 3 : 6;
  const source = chat ? data.chat?.hours.map(h=>({start:h.start,values:[h.text,h.media],minutes:h.minutes}))
    : data.activity?.map(h=>({start:h.start,values:[h.total-h.failed-h.denied,h.denied,h.failed],minutes:60}));
  const series = source?.slice(-24*days) ?? [];
  const legend = chat ? ['文字','含媒体'] : ['成功','拒绝','失败'];
  const colors = [tokens.colorBrandBackground,chat?tokens.colorPaletteTealForeground2:tokens.colorPaletteDarkOrangeBackground3,
    tokens.colorPaletteRedBackground3];
  const rows: { start:number;values:number[];minutes:number;total:number }[] = [];
  for (let i=0;i<series.length;i+=step) {
    const group = series.slice(i,i+step);
    const sums = legend.map((_,n)=>group.reduce((total,row)=>total+(row.values[n]??0),0));
    rows.push({start:group[0]!.start,values:sums,minutes:group.reduce((sum,row)=>sum+row.minutes,0),
      total:sums.reduce((sum,value)=>sum+value,0)});
  }
  const total = rows.reduce((sum,row)=>sum+row.total,0);
  const observed = series.some(h=>h.minutes || h.values.some(Boolean));
  const invalid = chat && data.chat?.hours.slice(-24*days).filter(h=>h.invalid).length || 0;
  return <>
    <div className={styles.row}>
      <TabList selectedValue={kind} aria-label="活动类型" onTabSelect={(_,d)=>{setKind(String(d.value)); }}>
        <Tab value="messages">消息发送</Tab><Tab value="audit">审计活动</Tab>
      </TabList>
      <div className={styles.segments} role="group" aria-label="统计范围">
        {[1,3,7].map(period => <Button key={period} appearance="subtle" size="small" aria-pressed={days === period}
          onClick={()=>{setDays(period);}}>{period} 天</Button>)}
      </div>
    </div>
    {invalid>0 && <Text size={200} role="status">{invalid} 个小时段数据异常，已从统计中排除。</Text>}
    {!observed ? <EmptyState title={chat?'暂无聊天采样':'审计统计暂不可用'}
      description={chat?'检查聊天服务和 Redis 连接，启动采集前的时段没有历史值。':'稍后刷新查看'}/> : <>
    <div className={styles.row}>
      <Text weight="semibold" size={600}>{number(total)} {chat?'条':'次'}</Text>
      <div className={styles.legend}>{legend.map((name,index)=><Text key={name} size={200}>
        <i style={{backgroundColor:colors[index]}}/>{name} {number(rows.reduce((sum,r)=>sum+r.values[index]!,0))}
      </Text>)}</div>
    </div>
    <Text size={200} className={styles.muted}>{chat?'首次提交的消息，含媒体的消息只计一次。':'已投递的审计事件。'}
      每 {step} 小时汇总，末段尚未结束。{chat && '灰底表示没有采样。'}</Text>
    <SeriesChart key={kind+days+data.observedAt} rows={rows} legend={legend} colors={colors} showMinutes={chat}
      title={chat?'消息发送趋势':'审计事件趋势'}
      date={at=>formatDateTime(at).slice(days===1?11:5,days===1?16:10)}/>
    </>}
  </>;
}

function ProcessDetails({title,sample}:{title:string;sample:ProcessSample | ChatSample}) {
  const styles=useStatsStyles();
  return <div className={styles.process}>
    <div className={styles.row}><Text weight="semibold">{title}</Text><Text size={200}>已运行 {uptime(sample.uptime)}</Text></div>
    <div className={styles.row}>
      <Text size={200}>CPU {percent(sample.cpu)}</Text>
      <Text size={200}>事件循环利用率 {percent(sample.loop)}</Text>
    </div>
    {sample.cpu!==null && <ProgressBar aria-label={title+' CPU'} value={sample.cpu/100}/>}
    {'media' in sample && sample.media && <Text size={200}>
      媒体策略　{{idle:'尚无媒体请求',file:'已读取文件',retained:'读取失败，沿用最近有效策略',override:'含进程环境覆盖'}[sample.media.state]}
      {sample.media.version && '，读取版本 '+sample.media.version.slice(0,8)}
    </Text>}
    <div className={styles.row}>
      <Text size={200}>常驻 {bytes(sample.rss)}</Text>
      <Text size={200}>堆已用 {bytes(sample.heap)}</Text>
      <Text size={200}>系统内存 {bytes(sample.hostMemory)}</Text>
    </div>
    <div className={styles.row}>
      <Text size={200} className={styles.muted}>{formatDateTime(sample.at)}</Text>
      <Text size={200} className={styles.muted}>
        {sample.capacity} 个可用逻辑核，{sample.cpu===null?'等待采样':(sample.interval/1000).toFixed(1)+' 秒均值'}
      </Text>
    </div>
  </div>;
}
export function useReport<T>(read:()=>Promise<T>) {
  const [data,setData] = useState<T|null>(null);
  const [problem,setProblem] = useState('');
  const [busy,setBusy] = useState(true);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++generation.current;
    setBusy(true); setProblem('');
    try {
      const result = await read();
      if (generation.current === id) setData(result);
    } catch (error) { if (id === generation.current) setProblem(error instanceof Error ? error.message : '统计暂不可用'); }
    finally { if (id === generation.current) setBusy(false); }
  }, [read]);
  useEffect(()=>{void refresh();return ()=>{generation.current++;};},[refresh]);
  return {data,busy,problem,refresh};
}

export function OverviewPage({actor,base}: {actor:AdminActor; base:string}) {
  const styles = useStatsStyles();
  const {data,busy,problem,refresh} = useReport(adminApi.overview);
  const oldest = data?.chat?.nodes.reduce<ChatSample|undefined>((best,n)=>!best || n.uptime>best.uptime?n:best,undefined);
  const nodes = data?.chat?.nodes ?? [];
  const hours = data?.chat?.hours.slice(-24);
  const cpus = nodes.filter(node=>node.cpu!==null);
  const loops = nodes.flatMap(node=>node.loop===null?[]:[node.loop]);
  const observed = hours?.filter(h=>h.minutes || h.text || h.media) ?? [];
  const cpu = cpus.length ? cpus.reduce((sum,node)=>sum+node.cpu!*node.capacity,0) / cpus.reduce((sum,node)=>sum+node.capacity,0) : null;
  const metric = (icon:ReactNode, label:string, value:string, hint:string, tab?:AdminTab) => {
    const content = <><span className={styles.label}>{icon}<Text weight="medium">{label}</Text></span>
      <span className={styles.amount}>{value}</span><Text size={200} className={styles.muted}>{hint}</Text></>;
    return tab ? <Link intent="tab" to={tabHref(base,tab)} className={styles.metric}>{content}</Link>
      : <div className={styles.metric}>{content}</div>;
  };
  return <>
    <PageHeader title="仪表盘" actions={<Button appearance="secondary" disabled={busy} icon={<ArrowClockwiseRegular/>}
      onClick={()=>void refresh()}>刷新</Button>}/>
    <SettingsBody className={styles.body} loading={busy && !data}>
      {problem && <ErrorState message={problem} onRetry={()=>void refresh()}/>}
      {data && <>
        <div className={styles.row}>
          <Text size={600} weight="semibold" style={{overflowWrap:'anywhere'}}>欢迎回来，{actor.username}</Text>
          <Text size={200} className={styles.muted}>{problem ? '上次成功读取' : '更新于'} {formatDateTime(data.observedAt)}</Text>
        </div>
        {data.chat?.partialNodes && <Text size={200} role="status">部分进程样本不可用，连接和资源仅统计成功读取的 {nodes.length} 个聊天进程。</Text>}
        <section aria-label="服务概况" className={styles.metrics}>
          {metric(<PeopleRegular/>,'用户总数',number(data.accounts),'近 24 小时新增 '+number(data.registrations)+' 个','users')}
          {metric(<PlugConnectedRegular/>,'已认证连接',nodes.length ? number(nodes.reduce((sum,n)=>sum+n.connections,0)) : '—',
            nodes.length ? nodes.length+' 个聊天进程上报' : '暂无聊天进程样本')}
          {metric(<ChatRegular/>,'消息发送',observed.length ? number(observed.reduce((sum,h)=>sum+h.text+h.media,0)) : '—',
            observed.length ? '近 24 小时段已采 '+observed.length+' 段，含媒体 '+number(observed.reduce((sum,h)=>sum+h.media,0))+' 条' : '等待聊天进程采样')}
          {metric(<DesktopRegular/>,'聊天 CPU',percent(cpu),loops.length ? '事件循环峰值 '+percent(Math.max(...loops)) : '等待采样')}
          {metric(<DatabaseRegular/>,'聊天常驻内存',nodes.length ? bytes(nodes.reduce((sum,n)=>sum+n.rss,0)) : '—',nodes.length ? '堆已用 '+bytes(nodes.reduce((sum,n)=>sum+n.heap,0)) : '等待聊天进程采样')}
          {metric(<ClockRegular/>,'运行时间',oldest ? uptime(oldest.uptime) : '—',
            oldest ? '最早启动于 '+formatDateTime(oldest.at-oldest.uptime*1000).slice(5) : '等待聊天进程采样')}
        </section>
        <div className={styles.split}>
          <div className={styles.stack}>
            <SettingsGroup title="活动趋势"><Trend data={data}/></SettingsGroup>
            <SettingsGroup title="进程资源" rows>
              {!nodes.length && <SettingRow title="暂无聊天进程样本" hint={data.chat?.partialNodes ? '请检查进程上报与 Redis 状态' : data.chat ? '未收到最近 40 秒的上报' : '采集服务不可用，请检查 Redis'}/>}
              {nodes.map((node,i)=><ProcessDetails key={node.instance ?? i} title={'聊天进程 '+(node.instance ?? i+1)+'，'+node.connections+' 个连接'} sample={node}/>)}
              <ProcessDetails title="管理进程" sample={data.management}/>
            </SettingsGroup>
          </div>
          <div className={styles.stack}>
            <SettingsGroup title="运行状态" rows>
              <SettingRow title="管理登录限速" hint={data.limiter==='memory' ? '当前进程独立计数' : data.limiter==='redis'?'各管理进程共享计数':'暂时无法获取状态'}>
                <Badge appearance="tint" color={data.limiter === 'redis' ? 'success' : 'warning'}>
                  {{redis:'Redis',memory:'内存降级',unavailable:'不可用'}[data.limiter]}</Badge>
              </SettingRow>
              <SettingRow title="审计队列" hint={'待投递 '+number(data.pending)+' 条，超过 '+number(data.backlogLimit)+' 条暂停敏感操作'}>
                <Badge appearance="tint" color={data.pending>data.backlogLimit?'danger':'success'}>
                  {data.pending>data.backlogLimit?'已超限':'未超限'}</Badge>
              </SettingRow>
            </SettingsGroup>
            <SettingsGroup title="常用入口" rows>
              {can(actor.role,'configuration.read') && <SettingRow title="环境配置" icon={<SettingsRegular/>} to={tabHref(base,'environment')}/>}
              <SettingRow title="邀请记录" icon={<TicketDiagonalRegular/>} hint={number(data.invitations)+' 个有效邀请，剩余 '+number(data.remaining)+' 次注册'} to={tabHref(base,'invitations')}/>
              {data.grants!==null && <SettingRow title="授权记录" icon={<ShieldCheckmarkRegular/>} hint={number(data.grants)+' 条有效授权'} to={tabHref(base,'grants')}/>}
              <SettingRow title="插件管理" icon={<PuzzlePieceRegular/>} hint={data.plugins ? '已启用 '+data.plugins.enabled+' / '+data.plugins.installed : '暂时无法读取'} to={tabHref(base,'plugins')}/>
              <SettingRow title="审计记录" icon={<DocumentSearchRegular/>} to={tabHref(base,'audit')}/>
              <SettingRow title="运行日志" icon={<DatabaseRegular/>} to={tabHref(base,'logs')}/>
            </SettingsGroup>
          </div>
        </div>
      </>}
    </SettingsBody>
  </>;
}
