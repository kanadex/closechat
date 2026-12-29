/*
 * Calendar-day records use the same calendar boundaries as the server. Daily groups
 * are disjoint. Weekly and monthly figures come from distinct-window queries.
 */
import { useState } from 'react';
import { Badge, Button, ProgressBar, Text, Tooltip, tokens } from '@fluentui/react-components';
import { ArrowClockwiseRegular, ArrowDownloadRegular, CalendarRegular, PeopleRegular, DataTrendingRegular, ClockRegular } from '@fluentui/react-icons';
import type { ActivityDay, DeploymentActivity } from '@closechat/shared/admin';
import { EmptyState, ErrorState, PageHeader, SettingRow, SettingsBody, SettingsGroup } from '../ui.tsx';
import { AdminDataTable, ListTabs, Pager, type AdminColumn } from './admin-data-table.tsx';
import { adminApi } from './admin-api.ts';
import { SeriesChart, useReport, useStatsStyles } from './overview.tsx';
import { calendarDay } from '@closechat/shared/time-format';

const stamp = (at:number,timeZone:string) =>
  new Intl.DateTimeFormat('zh-CN',{timeZone,dateStyle:'short',timeStyle:'medium',hour12:false}).format(at);
const number = (value:number|null) => value===null ? '—' : value.toLocaleString('zh-CN');
const compact = new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:1});
function accountMetric(value:number|null,hint:string,confirmed=false) {
  const short=value!==null && value>=10_000;
  const detail=short ? (confirmed?'已确认 ':'')+number(value)+' 个账号，' : confirmed?'已确认，':'';
  return {value:short?compact.format(value):number(value),hint:detail+hint};
}
const volume = (value:number) => {
  const unit = Math.min(5,Math.floor(Math.log2(Math.max(1,value))/10));
  return Number((value/1024**unit).toFixed(1))+' '+['B','KiB','MiB','GiB','TiB','PiB'][unit];
};
const observed = (row:ActivityDay) => Boolean(row.minutes || row.active || row.text || row.media || row.inbound || row.outbound);
function coverage(row:ActivityDay,today:number) {
  if (row.invalid) return '数据异常';
  if (row.sampleIssue==='clock') return '采样时间异常';
  if (row.sampleIssue==='coverage') return '采样分钟异常';
  if (row.historical) return '含旧版下限';
  if (!observed(row)) return '未采集';
  return row.incomplete ? '部分采集' : row.start===today ? '进行中' : '全天覆盖';
}
const breakdown = (row:ActivityDay) => row.historical
  ? [0,0,0,row.active] : [row.active-row.readers,row.senders+row.readers-row.active,row.active-row.senders,0];
const categories = ['仅发送','收发均有','仅读取','旧版活跃'];
const colors = [tokens.colorBrandBackground,tokens.colorPaletteTealForeground2,tokens.colorPaletteDarkOrangeBackground3,tokens.colorNeutralForeground3];
const metrics = [
  {value:'people',label:'活跃账号'}, {value:'messages',label:'消息量'}, {value:'traffic',label:'连接流量'},
] as const;
type Metric = typeof metrics[number]['value'];

function exportDays(days:ActivityDay[],today:number,timeZone:string) {
  const date = (at:number) => calendarDay(at,timeZone);
  const lines = ['日期 '+timeZone+',活跃账号,发送账号,读取账号,文字消息,含媒体消息,上行字节,下行字节,采样分钟,覆盖情况,附件,已读,新增关系人数次,删除关系人数次,在线分钟,HLL估计,已确认活跃账号'];
  for (const row of days) {
    const values = [row.active,row.senders,row.readers,row.text,row.media,row.inbound,row.outbound];
    const extra = row.extra;
    const confirmed=row.historical ? row.confirmedActive : row.active;
    lines.push([date(row.start),...values.map(value=>observed(row)?value:''),row.sampleIssue?'':row.minutes,coverage(row,today),
      extra?.attachments,extra?.reads,extra?.added,extra?.removed,extra?.minutes,extra?.estimate,
      observed(row)?confirmed:''].join(','));
  }
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));
  link.download='closechat-activity-'+date(days[0]!.start)+'-'+date(today)+'.csv';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}

function DailyRecords({days,timeZone}:{days:ActivityDay[];timeZone:string}) {
  const date = (at:number) => calendarDay(at,timeZone);
  const [offset,setOffset]=useState(0);
  const [size,setSize]=useState(10);
  const today=days.at(-1)!.start;
  const measure = (key:'active'|'senders'|'readers'|'inbound'|'outbound',label:string):AdminColumn<ActivityDay> => ({
    key,label,minWidth:92,render:row=>!observed(row)?'—':key==='inbound'||key==='outbound'?volume(row[key]):number(row[key]),
  });
  const columns:AdminColumn<ActivityDay>[]=[
    {key:'date',label:'日期',minWidth:126,render:r=>date(r.start)},
    measure('active','活跃账号'),measure('senders','发送账号'),measure('readers','读取账号'),
    {key:'messages',label:'消息量',minWidth:88,render:r=>observed(r)?number(r.text+r.media):'—'},
    measure('inbound','上行'),measure('outbound','下行'),
    {key:'coverage',label:'采样分钟 / 状态',minWidth:180,render:r=><>
      <Badge appearance="tint" color={!observed(r)?'subtle':r.incomplete?'warning':'success'}>{coverage(r,today)}</Badge>
      {observed(r) && !r.sampleIssue && '　'+number(r.minutes)+' 分钟'}
      {r.confirmedActive!==undefined && <div>已确认 {number(r.confirmedActive)} 个账号</div>}
    </>},
  ];
  return <SettingsGroup title="逐日记录">
    <AdminDataTable items={[...days].reverse().slice(offset,offset+size)} columns={columns} getRowId={d=>date(d.start)}
      minWidth={900} mobile="scroll" ariaLabel="逐日活跃记录"/>
    <Pager offset={offset} total={days.length} size={size} go={setOffset} resize={n=>{setSize(n);setOffset(0);}}/>
  </SettingsGroup>;
}

function windowMetric(data:DeploymentActivity,length:7|30) {
  const key=length===7?'weekly':'monthly';
  const window=data.days.slice(-length);
  const distinct=data[key];
  const limit=data.limits?.[key];
  const sampled=window.filter(day=>day.minutes>0).length;
  const partial=window.filter(day=>day.incomplete).length;
  if (distinct!==null) {
    return accountMetric(distinct,partial ? '有采样 '+sampled+' 天，'+partial+' 天覆盖不足' : '含今日，按账号去重');
  }
  if (limit?.reason==='history' && limit.confirmed===limit.minimum) {
    return accountMetric(limit.confirmed,'旧版记录可能不全',true);
  }
  if (!limit && !window.some(observed)) return {value:'—',hint:'暂无采样'};
  // Older servers only provided the daily counts and a null window.
  const minimum=limit?.minimum ?? Math.max(...window.map(day=>day.active));
  const hint=limit?.reason==='history' ? '已确认 '+number(limit.confirmed)+' 个账号，旧版记录无法完全去重'
    : limit?.reason==='day' ? '逐日数据异常，无法核实跨日人数'
    : limit?.reason==='index' ? '去重人数与逐日记录不符' : '跨日去重数据不足';
  return {value:minimum?'≥ '+number(minimum):'—',hint};
}

function ActivitySummary({data,days}:{data:DeploymentActivity;days:ActivityDay[]}) {
  const styles=useStatsStyles();
  const today=days.at(-1)!;
  const groups=breakdown(today);
  const hasToday=observed(today);
  const sampleHint=today.invalid ? '今日数据异常' : today.sampleIssue==='clock' ? '采样时间异常，请核对各节点时钟'
    : today.sampleIssue==='coverage' ? '采样分钟与上报时间不符'
    : data.lastSample?'最近 '+stamp(data.lastSample,data.timeZone):'等待聊天进程上报';
  const cards=[
    {title:'今日活跃',icon:<PeopleRegular/>,...accountMetric(hasToday?today.active:null,
      hasToday?(today.confirmedActive===undefined?'':'含旧版下限，已确认 '+number(today.confirmedActive)+' 个账号，')+
        '发送 '+number(today.senders)+'，读取 '+number(today.readers):today.invalid?'今日数据异常':'今日暂无采样')},
    {title:'近 7 天活跃',icon:<CalendarRegular/>,...windowMetric(data,7)},
    {title:'近 30 天活跃',icon:<DataTrendingRegular/>,...windowMetric(data,30)},
    {title:'今日采样',icon:<ClockRegular/>,value:hasToday&&!today.sampleIssue?number(today.minutes)+' 分钟':'—',
      hint:sampleHint},
  ];
  const [kind,setKind]=useState<Metric>('people');
  const legend=kind==='people'?categories:kind==='messages'?['文字','含媒体']:['上行','下行'];
  const rows=days.map(row=>{
    const values=kind==='people'?breakdown(row):kind==='messages'?[row.text,row.media]:[row.inbound,row.outbound];
    return {start:row.start,minutes:row.minutes,values,total:values.reduce((a,b)=>a+b,0),
      ...(row.sampleIssue || row.invalid ? {sampleIssue:coverage(row,today.start)} : {})};
  });
  const format=kind==='traffic'?volume:number;
  const title=metrics.find(m=>m.value===kind)!.label;
  return <>
    <section aria-label="按账号去重" className={styles.metrics}>
      {cards.map(card=><div key={card.title} className={styles.metric}>
        <span className={styles.label}>{card.icon}<Text weight="medium">{card.title}</Text></span>
        <span className={styles.amount}>{card.value}</span>
        <Text size={200} className={styles.muted}>{card.hint}</Text>
      </div>)}
    </section>
    <div className={styles.split}>
      <SettingsGroup title="每日趋势">
        <ListTabs label="每日指标" value={kind} options={metrics} select={setKind}/>
        <div className={styles.legend}>
          {legend.map((name,i)=><Text key={name} size={200}><i style={{backgroundColor:colors[i]}}/>{name}</Text>)}
        </div>
        {days.some(observed) ? <SeriesChart key={kind+days.length+data.observedAt} rows={rows} colors={colors} legend={legend}
          format={format} stamp={start=>calendarDay(start,data.timeZone)} title={title+'每日趋势'} date={start=>calendarDay(start,data.timeZone).slice(5)}/> :
          <EmptyState title="尚无样本" description="检查聊天服务和 Redis 连接。启用采集前的日期没有历史记录。"/>}
        <Text size={200} className={styles.muted}>{kind==='people'
          ?'首次发送成功或新增可见已读回执计入活跃。同一账号多台设备只计一次。'
          :kind==='messages'?'首次提交计一条，图文混排计入含媒体。'
          :'已认证 WebSocket 的应用帧字节，含同步与投递，不含 HTTP 上传下载或协议开销。'}
          灰底表示未采集。</Text>
        {days.some(day=>day.historical) && <Text size={200} className={styles.muted}>
          旧版记录可能不完整。跨来源无法确认是否重复时保留已知下限，不推算收发交集。
        </Text>}
      </SettingsGroup>
      <div className={styles.stack}>
        <SettingsGroup title="今日参与情况">
          {(today.historical ? categories : categories.slice(0,3)).map((label,n)=><div key={label}>
            <div className={styles.row}><Text>{label}</Text>
              <Text weight="semibold">{hasToday?number(groups[n]!):'—'}</Text></div>
            <ProgressBar aria-label={label} value={today.active ? groups[n]!/today.active : 0}/>
          </div>)}
          <Text size={200} className={styles.muted}>连接、心跳和后台投递均不计入活跃。</Text>
        </SettingsGroup>
        <SettingsGroup title="今日通信" rows>
          <SettingRow title="消息" hint={hasToday?'含媒体 '+number(today.media)+' 条':undefined}>
            {hasToday?number(today.text+today.media)+' 条':'—'}
          </SettingRow>
          {today.extra && <>
            <SettingRow title="附件 / 已读">{number(today.extra.attachments)} / {number(today.extra.reads)}</SettingRow>
            <SettingRow title="新增 / 删除好友" hint="按双方分别计次">{number(today.extra.added)} / {number(today.extra.removed)}</SettingRow>
            <SettingRow title="在线总时长" hint="同一账号同一分钟只计一次">{number(today.extra.minutes)} 分钟</SettingRow>
            <SettingRow title="HLL 活跃估计" hint="趋势校验用，主指标按账号去重">
              {today.extra.estimate===null?'等待合并':number(today.extra.estimate)}
            </SettingRow>
          </>}
          <SettingRow title="上行" hint="客户端发往服务端">{hasToday?volume(today.inbound):'—'}</SettingRow>
          <SettingRow title="下行" hint="服务端提交发送">{hasToday?volume(today.outbound):'—'}</SettingRow>
        </SettingsGroup>
      </div>
    </div>
  </>;
}

export function ActivityPage() {
  const styles=useStatsStyles();
  const {data,busy,problem,refresh}=useReport(adminApi.engagement);
  const [length,setLength]=useState(7);
  const days=data?.days.slice(-length);
  return <>
    <PageHeader title="用户活跃" actions={<Button appearance="secondary" disabled={busy} icon={<ArrowClockwiseRegular/>}
      onClick={()=>void refresh()}>刷新</Button>}/>
    <SettingsBody className={styles.body} loading={busy && !data}>
      {problem && <ErrorState message={problem} onRetry={()=>void refresh()}/>}
      {data && days && <>
        <div className={styles.row}>
          <Text weight="semibold" size={500}>{calendarDay(days[0]!.start,data.timeZone)} 至 {calendarDay(days.at(-1)!.start,data.timeZone)}（{data.timeZone}）</Text>
          <div className={styles.row}>
            <div className={styles.segments} role="group" aria-label="记录范围">
              {[7,14,30].map(n=><Button appearance="subtle" key={n} aria-pressed={length===n}
                onClick={()=>setLength(n)}>{n} 天</Button>)}
            </div>
            <Tooltip relationship="description" content="包含所选日期范围内的全部页">
              <Button appearance="secondary" icon={<ArrowDownloadRegular/>} disabled={!days.some(observed)}
                onClick={()=>exportDays(days,days.at(-1)!.start,data.timeZone)}>导出 CSV</Button>
            </Tooltip>
          </div>
        </div>
        {(problem || data.stale || !data.lastSample || data.observedAt-data.lastSample>40_000 || days.some(d=>d.incomplete)) &&
          <Text role="status" className={styles.muted}>
            {problem || data.stale?'正在显示 '+stamp(data.observedAt,data.timeZone)+' 的快照。'
              : days.at(-1)?.sampleIssue?'今日采样异常，已保留通过校验的业务计数。'
              : !data.lastSample || data.observedAt-data.lastSample>40_000?'最近 40 秒未收到有效采样。':''}
            缺测时仅统计已收到的活动，未采集或无法核实的数值留空。
          </Text>}
        <ActivitySummary data={data} days={days}/>
        <DailyRecords key={length} days={days} timeZone={data.timeZone}/>
        {data.flushes ? <SettingsGroup title="数据库批量写入日志" rows>
          {!data.flushes.length && <SettingRow title="暂无大批量写入" hint="记录最近 20 批不少于 64 个事件的提交。"/>}
          {data.flushes.map((row,i) => <SettingRow key={row.at+'-'+i} title={stamp(row.at,data.timeZone)} hint={'提交前处理耗时 '+row.duration+' ms'}>
            {row.events} 个事件
          </SettingRow>)}
        </SettingsGroup> : <Text>当前为本机 Redis 统计，尚未读取到共享数据库的活动汇总。</Text>}
      </>}
    </SettingsBody>
  </>;
}
