import { useId, useEffect, useRef, useState } from 'react';
import { Badge, Button, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { formatDayLabel, formatRelativeTime } from '@closechat/shared/time-format';
import { useCalendarClock } from '../calendar-clock.ts';
import type { LoginDevice } from '@closechat/shared/protocol';
import { loginDevices,subscribeDevices } from '../secure-projection.ts';
import { sessionStore } from '../stores.ts';
import { ChoiceMenu, pendingAccentStyle } from '../surface-motion.tsx';
import { ConfirmDialog, PageHeader } from '../ui.tsx';
import { tabResume, useRouteKey, useRouteScroll } from '../router.tsx';

const useStyles=makeStyles({
  scroll: { minHeight: 0, overflowY: 'auto', flex: '1 1 auto', scrollbarGutter: 'stable', scrollPaddingTop: '46px' },
  loading: { display: 'grid', placeItems: 'center', minHeight: '100%' },
  body: { maxWidth: 'max(960px, calc(100% - 560px))', boxSizing: 'border-box', marginInline: 'auto', padding: '12px 16px 28px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '12px' },
  day: { position: 'sticky', top: 0, zIndex: 2, margin: 0, paddingBlock: '10px', textAlign: 'start',
    fontSize: tokens.fontSizeBase300, lineHeight: tokens.lineHeightBase300, fontWeight: tokens.fontWeightSemibold,
    backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1 },
  cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 410px), 1fr))', gap: '12px', paddingBottom: '12px' },
  controls:{display:'flex',alignItems:'center',justifyContent:'space-between',gap:'8px',flexWrap:'wrap'},
  card:{padding:'16px',borderRadius:tokens.borderRadiusXLarge,backgroundColor:tokens.colorNeutralBackground2,border:'1px solid '+tokens.colorNeutralStroke2},
  head:{display:'grid',gridTemplateColumns:'56px minmax(0,1fr) auto',gap:'8px',alignItems:'center',paddingBottom:'14px',overflowWrap:'anywhere'},
  specs:{display:'grid',gridTemplateColumns:'max-content minmax(0,1fr)',gap:'6px 20px',borderTop:'1px solid '+tokens.colorNeutralStroke2,
    margin:0,paddingTop:'12px',fontVariantNumeric:'tabular-nums','& dt':{color:tokens.colorNeutralForeground3},'& dd':{margin:0,overflowWrap:'anywhere'}},
  tag:{minWidth:'80px',boxSizing:'border-box',textAlign:'center',color:tokens.colorNeutralForeground1,backgroundColor:pendingAccentStyle.backgroundColor,borderRadius:tokens.borderRadiusMedium,padding:'6px 8px'},
  sub:{display:'flex',gap:'6px',alignItems:'center',flexWrap:'wrap',marginTop:'4px',color:tokens.colorNeutralForeground2,fontSize:tokens.fontSizeBase200},
  counts:{display:'flex',gap:'4px 14px',flexWrap:'wrap',fontVariantNumeric:'tabular-nums'},
  exitButton:{minWidth:'80px',paddingInline:'10px'},
});

/** Original vector wallpapers. Scope gradients to the card to avoid collisions across rows. */
function Hardware({platform,model}:{platform:string;model:string}){
  const id='screen'+useId().replace(/:/g,'');
  const mobile=platform==='Android'||platform==='iOS';
  const tablet=model==='iPad';
  const apple=platform==='macOS'||platform==='iOS';
  const windows=platform==='Windows';
  const [x,y,w,h]=tablet?[8,3,40,50]:mobile?[14,2,28,52]:[1,8,54,36];
  const paint=(name:string)=>'url(#'+id+name+')';
  return <svg aria-hidden="true" width="56" height="56" viewBox="0 0 56 56">
    <defs>
      <linearGradient id={id+'body'} x2="1" y2="1">
        <stop stopColor="#d6e0ec"/><stop offset=".5" stopColor="#596779"/><stop offset="1" stopColor="#abb5bf"/>
      </linearGradient>
      <linearGradient id={id+'silk'} x1="0" y1="0" x2=".3" y2="1">
        <stop stopColor="#93edff"/><stop offset=".19" stopColor="#219aff"/>
        <stop offset=".53" stopColor="#0648ee"/><stop offset=".85" stopColor="#05158f"/><stop offset="1" stopColor="#020b40"/>
      </linearGradient>
      <linearGradient id={id+'sky'} x2=".25" y2="1">
        <stop stopColor={windows?'#95bbd6':apple?'#472487':mobile?'#10415b':'#642276'}/>
        <stop offset="1" stopColor={windows?'#e0edf9':apple?'#ff947d':mobile?'#4ee4c5':'#ff803d'}/>
      </linearGradient>
    </defs>
    {!mobile&&<path fill={paint('body')} d="M24 43h8l1 5 7 1v2H16v-2l7-1z"/>}
    <rect x={x} y={y} width={w} height={h} rx={mobile?6:3} fill="#11151c" stroke={paint('body')}/>
    <svg x={x+1.6} y={y+1.6} width={w-3.2} height={h-3.2} viewBox="0 0 100 64" preserveAspectRatio="none">
      <rect width="100" height="64" fill={paint('sky')}/>
      {windows?<g stroke="#7edbff" strokeWidth=".38" fill={paint('silk')}>
        {[0,1,2,3,4].map(n=><path key={n} transform={'translate('+n+' '+n*2+') scale('+(1-n*.055)+')'}
          d="M19 35C27 20 38 18 51 10C78 -7 85 20 64 36C55 44 44 41 45 62L19 54Z"/>)}
        <path d="M36 65Q38 44 65 36C89 27 94 49 76 67Z"/>
        <path d="M36 63C44 46 74 30 83 46Q74 38 61 64Z"/>
        <path d="M14 38C30 35 60 9 56 29S34 53 68 59L61 70H24Z"/>
        <path d="M13 51C10 37 45 18 45 38S58 59 71 51Q47 72 13 51Z"/>
        <path d="M17 68C6 52 32 34 36 42C43 56 43 64 61 57L52 69Z"/>
      </g>:apple?<g>
        <ellipse cx="24" cy="49" rx="71" ry="25" fill="#ffb077" transform="rotate(-26 24 49)"/>
        <path d="M-5 20Q41 81 108 14V70H-5" fill="#fd4665"/>
        <path d="M-5 38Q43 71 105 32V70H-5" fill="#7d3dd6"/>
      </g>:<g>
        <circle cx="72" cy="18" r="10" fill="#fff5c3"/>
        <path d="M0 38L40 11L100 48V64H0Z" fill={mobile?'#1e787e':'#832866'}/>
        <path d="M0 52L75 26L100 41V64H0Z" fill={mobile?'#174458':'#43194c'}/>
        <path d="M0 43L100 63H0Z" fill="#182544"/>
      </g>}
    </svg>
    {mobile?<>{!tablet&&<rect x={apple?24:27} y="4" width={apple?8:2} height="2" rx="1"/>}
      <path stroke="white" d="M23 50h10"/></>:windows&&<path stroke="white" strokeWidth="1.5" strokeDasharray="1.5 1" d="M21 41h14"/>}
  </svg>;
}

const status={online:'在线',offline:'离线',unknown:'状态未知'};
export function LoginDevices(){
  const styles=useStyles();
  const now=useCalendarClock();
  const stamp=(value:number|null)=>value==null?'未记录':formatRelativeTime(value,{now,seconds:true}).text;
  const current=sessionStore.get().identity?.session_id;
  const [list,setList]=useState<LoginDevice[]>();
  const scroll = useRouteScroll({ready: !!list});
  const sortKey = useRouteKey('device-sort');
  const [order,setOrder]=useState<'loginAt'|'lastSeen'>(()=>tabResume.read<'loginAt'|'lastSeen'>(sortKey) ?? 'lastSeen');
  const [target,setTarget]=useState<LoginDevice>();
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState('');
  const version=useRef(0);
  async function update(id?:string){
    const generation=++version.current;
    if(id)setBusy(true);
    try{
      const rows=await loginDevices(id);
      if(generation===version.current){setList(rows);setProblem('');}
      if(id)setTarget(undefined);
    }catch{
      if(id)setTarget(undefined);
      if(id||generation===version.current)setProblem(id?'退出失败，请重新查看设备状态':'暂时无法读取设备');
    }finally{if(id)setBusy(false);}
  }
  useEffect(()=>{
    const unsubscribe=subscribeDevices(rows=>{
      if(!rows){void update();return;}
      version.current++;
      setList(rows);
      setProblem('');
      setTarget(previous=>rows.some(row=>row.id===previous?.id)?previous:undefined);
    });
    void update();
    return ()=>{version.current++;unsubscribe();};
  },[current]);
  const groups=new Map<string,LoginDevice[]>();
  const online=list?.filter(row=>row.online==='online').length??0;
  const unknown=list?.some(row=>row.online==='unknown');
  for(const device of [...list??[]].sort((a,b)=>(b[order]??-1)-(a[order]??-1)||b.loginAt-a.loginAt||b.id.localeCompare(a.id))){
    const value=device[order];
    const date=value==null?'未记录':formatDayLabel(value,{now});
    if(!groups.has(date))groups.set(date,[]);
    groups.get(date)!.push(device);
  }
  return <>
    <PageHeader title="登录设备" ancestors={[{label:'设置',to:'/settings'},{label:'资料与账户',to:'/settings/profile'}]}/>
    <div className={styles.scroll} ref={scroll} data-device-list="">
      <div className={styles.body}>
        <div className={styles.controls}>
          <div className={styles.counts}>
            {list&&<Text weight="semibold">已登录 {list.length} 台</Text>}
            {list&&<Text>{unknown?'在线数待确认':online+' 台在线'}</Text>}
            <Text>登录上限 10 台</Text>
          </div>
          <ChoiceMenu<'lastSeen'|'loginAt'> label="设备排序" value={order} onChange={value=>{setOrder(value);tabResume.save(sortKey,value);}}
            options={[{value:'lastSeen',label:'按最后在线时间'},{value:'loginAt',label:'按登录时间'}]}/>
        </div>
        {problem?<div role="alert">{problem} <Button onClick={()=>void update()}>重试</Button></div>:!list?<Spinner/>:null}
        {[...groups].map(([date,rows])=><section key={date}>
          <h2 className={styles.day}>{date}</h2>
          <div className={styles.cards}>{rows.map(row=><article className={styles.card} key={row.id}>
            <div className={styles.head}>
              <Hardware platform={row.platform} model={row.model}/>
              <div><Text size={400} weight="semibold">{row.model||row.platform}</Text>
                <div className={styles.sub}>{row.platform==='Web'?'Web':row.platform+' Web'}
                  <Badge appearance="tint" color={row.online==='online'?'success':'subtle'}>{status[row.online]}</Badge></div>
              </div>
              {row.id===current?<span className={styles.tag}>当前设备</span>:<Button appearance="primary" className={styles.exitButton} style={busy?pendingAccentStyle:undefined} disabled={busy} onClick={()=>setTarget(row)}>退出登录</Button>}
            </div>
            <dl className={styles.specs}>
              <dt>登录时间</dt><dd>{stamp(row.loginAt)}</dd>
              <dt>最后在线</dt><dd>{stamp(row.lastSeen)}</dd>
              <dt>最近 IP</dt><dd>{row.ip||'未记录'}</dd>
              <dt>IP 归属地</dt><dd>{row.location||'未知'}</dd>
            </dl>
          </article>)}</div>
        </section>)}
      </div>
    </div>
    <ConfirmDialog open={!!target} options={{title:'退出设备登录',message:target?'在 '+(target.model||target.platform)+' 上退出登录？该设备需要重新登录。':'',confirmLabel:'退出登录',tintPendingActions:true,busy}}
      onCancel={()=>{if(!busy)setTarget(undefined);}} onConfirm={()=>{if(target&&!busy)void update(target.id);}}/>
  </>;
}
