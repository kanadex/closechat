import { useEffect, useRef, useState } from 'react';
import { Button, Spinner, makeStyles } from '@fluentui/react-components';
import { LoginDeviceList, type DeviceOrder } from '../login-device-list.tsx';
import type { LoginDevice } from '@closechat/shared/protocol';
import { loginDevices,subscribeDevices } from '../secure-projection.ts';
import { sessionStore } from '../stores.ts';
import { ConfirmDialog, PageHeader } from '../ui.tsx';
import { tabResume, useRouteKey, useRouteScroll } from '../router.tsx';

const useStyles=makeStyles({
  scroll: { minHeight: 0, overflowY: 'auto', flex: '1 1 auto', scrollbarGutter: 'stable', scrollPaddingTop: '46px' },
  loading: { display: 'grid', placeItems: 'center', minHeight: '100%' },
  body: { maxWidth: 'max(960px, calc(100% - 560px))', boxSizing: 'border-box', marginInline: 'auto', padding: '12px 16px 28px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '12px' },
});


export function LoginDevices(){
  const styles=useStyles();
  const current=sessionStore.get().identity?.session_id;
  const [list,setList]=useState<LoginDevice[]>();
  const scroll = useRouteScroll({ready: !!list});
  const sortKey = useRouteKey('device-sort');
  const [order,setOrder]=useState<DeviceOrder>(()=>tabResume.read<DeviceOrder>(sortKey) ?? 'lastSeen');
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
  return <>
    <PageHeader title="登录设备" ancestors={[{label:'设置',to:'/settings'},{label:'资料与账户',to:'/settings/profile'}]}/>
    <div className={styles.scroll} ref={scroll} data-device-list="">
      <div className={styles.body}>
        <LoginDeviceList list={list} current={current} busy={busy} onRevoke={setTarget}
          order={order} onOrder={value=>{setOrder(value);tabResume.save(sortKey,value);}}/>
        {problem?<div role="alert">{problem} <Button onClick={()=>void update()}>重试</Button></div>:!list?<Spinner/>:null}
      </div>
    </div>
    <ConfirmDialog open={!!target} options={{title:'退出设备登录',message:target?'在 '+(target.model||target.platform)+' 上退出登录？该设备需要重新登录。':'',confirmLabel:'退出登录',tintPendingActions:true,busy}}
      onCancel={()=>{if(!busy)setTarget(undefined);}} onConfirm={()=>{if(target&&!busy)void update(target.id);}}/>
  </>;
}
