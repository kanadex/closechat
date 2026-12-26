import { useEffect, useRef, useState } from 'react';
import { Button, PopoverSurface, Text, Tooltip, makeStyles, tokens } from '@fluentui/react-components';
import { Copy20Regular, ArrowClockwise20Regular, Dismiss20Regular, PulseRegular } from '@fluentui/react-icons';
import { clientSnapshot, deploymentSnapshot, type AdminReports, type SocketSnapshot } from './diagnostic-report.ts';
export type { AdminReports, SocketSnapshot } from './diagnostic-report.ts';
import { SettingRow } from './ui.tsx';
import { AppPopover } from './surface-motion.tsx';
import { subscribeTelemetry, telemetryState } from './telemetry.ts';

const styles = makeStyles({
  pop:{display:'flex', flexDirection:'column', width:'min(528px, calc(100vw - 24px))',
    maxWidth:'none', maxHeight:'min(560px, 78dvh)', boxSizing:'border-box', padding:'14px',
    backgroundColor:tokens.colorNeutralBackground2, borderRadius:'18px'},
  top:{display:'flex', alignItems:'center', gap:'4px', flexShrink:0, padding:'0 0 10px 4px',
    '& > span:first-child':{flex:1}},
  details:{display:'block', boxSizing:'border-box', width:'100%', minHeight:0, height:'320px', resize:'none',
    lineHeight:'18px', fontSize:'13px', fontFamily:tokens.fontFamilyMonospace, color:tokens.colorNeutralForeground1,
    backgroundColor:tokens.colorNeutralBackground1, padding:'8px 10px', borderRadius:tokens.borderRadiusMedium,
    border:'1px solid '+tokens.colorNeutralStroke2, borderBottomColor:tokens.colorNeutralStrokeAccessible,
    ':focus':{outlineStyle:'none',borderBottomColor:tokens.colorCompoundBrandStroke,
      boxShadow:'inset 0 -1px '+tokens.colorCompoundBrandStroke},
    userSelect:'text', overflow:'auto', scrollbarWidth:'thin', overscrollBehavior:'contain'},
});

type Copy = (value:string,label:string)=>void;
type Props = {admin:AdminReports|undefined; socket:SocketSnapshot|undefined; copy:Copy};

function ReportBody({admin,socket,copy,close}:Props & {close:()=>void}) {
  const css = styles();
  const [revision,refresh] = useState(0);
  const [snapshot,setSnapshot] = useState(()=>clientSnapshot(socket));
  const [busy,setBusy] = useState(!!admin);
  useEffect(()=>{
    let current = true;
    // Take one snapshot per open or refresh. A live feed would invalidate text selections.
    const read = async () => {
      setBusy(!!admin);
      const service = admin ? await deploymentSnapshot(admin) : '';
      if (!current) return;
      setSnapshot(clientSnapshot(socket) + service);
      setBusy(false);
    };
    void read();
    const unsubscribe = telemetryState().status === 'loading' ? subscribeTelemetry(()=>refresh(n=>n+1)) : undefined;
    return ()=>{current=false;unsubscribe?.();};
  },[admin,socket,revision]);
  const copyReport = () => copy(snapshot,'诊断信息');
  return <>
    <div className={css.top}>
      <Text size={400} weight="semibold">诊断信息</Text>
      <Tooltip relationship="label" content="刷新">
        <Button appearance="subtle" icon={<ArrowClockwise20Regular/>} aria-label="刷新" disabled={busy} onClick={()=>refresh(n=>n+1)}/>
      </Tooltip>
      <Tooltip relationship="label" content="复制诊断信息">
        <Button appearance="subtle" icon={<Copy20Regular/>} aria-label="复制诊断信息" disabled={busy} onClick={copyReport}/>
      </Tooltip>
      <Tooltip relationship="label" content="关闭">
        <Button appearance="subtle" icon={<Dismiss20Regular/>} aria-label="关闭" onClick={close}/>
      </Tooltip>
    </div>
    <textarea className={css.details} aria-label="诊断文本" aria-busy={busy} spellCheck={false}
      readOnly wrap="off" value={snapshot}/>
  </>;
}

export function DiagnosticsRow({admin,socket,copy}:Props) {
  const css = styles();
  const [open,setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus({preventScroll:true});
  };
  return <AppPopover open={open} anchorRef={anchor} onOpenChange={(event,data)=>{
    if (!data.open && event.type==='keydown') close();
    else setOpen(data.open);
  }} trapFocus
    positioning={{position:'above',align:'end',offset:8,autoSize:'height',overflowBoundaryPadding:12}}>
    <SettingRow title="查看诊断信息" icon={<PulseRegular/>} popover={{trigger,anchor}}
      hint={admin ? '查看并复制浏览器、服务运行状态和遥测记录。' : '查看并复制浏览器版本、启动耗时和遥测记录。'}/>
    <PopoverSurface className={css.pop} role="dialog" aria-label="诊断信息">
      <ReportBody admin={admin} socket={socket} copy={copy} close={close}/>
    </PopoverSurface>
  </AppPopover>;
}
