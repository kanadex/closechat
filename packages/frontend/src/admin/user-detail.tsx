/*
 * Account detail and profile editor for the admin console. The avatar is selected locally,
 * validated by size and MIME before preview, then the server decodes and normalizes it.
 * Writes are delegated to the parent so permission, reauthentication and toast handling
 * stay in the existing page flow.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { LoginDeviceList, type DeviceOrder } from '../login-device-list.tsx';
import { AppDialog, useDialogContent } from '../surface-motion.tsx';
import { Avatar, Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Tab, TabList, Text } from '@fluentui/react-components';
import { DeleteRegular, ImageAddRegular } from '@fluentui/react-icons';
import { ADMIN_EP } from '@closechat/shared/admin';
import { adminApi, type AdminUserRow } from './admin-api.ts';

export function UserDetailDialog({ user: activeUser, approval, readOnly, manageDevices: allowed, onRevoke, onClose, busy, onChangeStatus, onClear, onSaveProfile, statusLabels, formatDateTime }: {
  user: AdminUserRow | null;
  approval: ReactNode;
  manageDevices:boolean;
  readOnly:boolean;
  onRevoke:(user:AdminUserRow,login:string)=>Promise<void>;
  onClose: () => void;
  busy: boolean;
  onChangeStatus: (user: AdminUserRow, status: 'active' | 'suspended') => void;
  onClear: (user: AdminUserRow) => Promise<void>;
  onSaveProfile: (user: AdminUserRow, patch: { nickname: string; avatar: string | null }) => Promise<boolean>;
  statusLabels: Record<string, string>;
  formatDateTime: (value: number) => string;
}) {
  const {content:user,onExited}=useDialogContent(activeUser);
  const {content:manageDevices,onExited:clearPermissions}=useDialogContent(activeUser?allowed:null);
  const [tab, setTab] = useState<'profile' | 'status' | 'roles' | 'devices'>('profile');
  const [nickname, setNickname] = useState('');
  const [avatar, setAvatar] = useState<string | null>(null);
  const [avatarChanged, setAvatarChanged] = useState(false);
  const [problem, setProblem] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!user) return;
    setNickname(user.nickname || user.username);
    setAvatar(user.avatar);
    setAvatarChanged(false);
    setProblem('');
    setTab('profile');
  }, [user?.account_id, user?.avatar]);
  if (!user) return null;
  const name = nickname.trim() || user.username;
  const readFile = (file: File) => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 512 * 1024) {
      setProblem('请选择 512 KiB 以内的 PNG、JPEG 或 WebP 图片');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setProblem('无法读取所选图片');
    reader.onload = () => {
      if (typeof reader.result !== 'string') { setProblem('无法读取所选图片'); return; }
      setAvatar(reader.result);
      setAvatarChanged(true);
      setProblem('');
    };
    reader.readAsDataURL(file);
  };
  const save = async () => {
    setProblem('');
    const value = nickname.trim();
    if (!value || value.length > 48) { setProblem('昵称需为 1–48 个字符'); return; }
    try {
      if (!await onSaveProfile(user, { nickname: value, avatar: avatarChanged ? avatar : user.avatar })) return;
      setAvatarChanged(false);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : '保存失败');
    }
  };
  return (
    <AppDialog open={!!activeUser} onExited={()=>{onExited();clearPermissions();}} onOpenChange={(_, data) => { if (activeUser && !data.open) onClose(); }}>
      <DialogSurface ref={(node: HTMLDivElement | null)=>{if(node)node.inert=!activeUser;}}>
        <DialogBody>
          <DialogTitle>{user.username}</DialogTitle>
          <DialogContent>
            <TabList selectedValue={tab} onTabSelect={(_, data) => setTab(data.value as 'profile' | 'status' | 'roles' | 'devices')}>
              <Tab value="profile">资料</Tab>
              <Tab value="status">状态</Tab>
              {manageDevices?<Tab value="devices">登录设备</Tab>:null}
              <Tab value="roles">角色</Tab>
            </TabList>
            {tab === 'profile' ? <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', paddingTop: '12px', minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                <Avatar name={name} size={64} {...(avatar ? { image: { src: avatar } } : { initials: name.slice(0, 2).toUpperCase() })} />
                {!readOnly && <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <input ref={fileRef} hidden type="file" accept="image/png,image/jpeg,image/webp"
                    onChange={event => { const file = event.currentTarget.files?.[0]; if (file) readFile(file); event.currentTarget.value = ''; }} />
                  <Button appearance="secondary" icon={<ImageAddRegular />} onClick={() => fileRef.current?.click()}>更换头像</Button>
                  {avatar ? <Button appearance="secondary" aria-label="移除头像" icon={<DeleteRegular color="var(--colorPaletteRedForeground1)" />}
                    onClick={() => { setAvatar(null); setAvatarChanged(true); }} /> : null}
                </div>}
              </div>
              <Field label="用户名">
                <Input value={user.username} readOnly />
              </Field>
              <Field label="昵称" hint="最多 48 个字符">
                <Input readOnly={readOnly} value={nickname} maxLength={48} onChange={(_, data) => setNickname(data.value)} />
              </Field>
              <Text size={200}>{'加入时间 ' + formatDateTime(user.joined_at)}</Text>
              {problem ? <Text role="alert" size={200} style={{ color: 'var(--colorPaletteRedForeground1)' }}>{problem}</Text> : null}
              {!readOnly && <div><Button appearance="primary" disabled={busy} onClick={() => void save()}>保存资料</Button></div>}
              {!readOnly && <>
                <Text size={200}>管理端无法查看性别、生日和地区。清除后年龄和星座也会消失，原值无法恢复。</Text>
                <div><Button icon={<DeleteRegular color="var(--colorPaletteRedForeground1)" />} disabled={busy}
                  onClick={() => void onClear(user)}>清除扩展资料</Button></div>
              </>}
            </div> : null}
            {tab==='devices'&&manageDevices?<AdminDevices key={user.account_id} user={user} busy={busy} revoke={onRevoke}/>:null}
            {tab === 'status' ? <div style={{ paddingTop: '12px' }}>
              <Text size={200}>{user.status === 'active'
                ? '该账号当前可正常使用。停用后聊天入口会被拦截，恢复后立即生效。'
                : '该账号已被停用，所有聊天入口会被拦截。'}</Text>
            </div> : null}
            {tab === 'roles' ? <div style={{ paddingTop: '12px' }}>
              <Text size={200}>{user.is_root
                ? '根管理员身份独立记录，不能通过授权页变更。'
                : user.roles.length ? '当前角色：' + user.roles.join('、') + '；变更请到授权页。' : '没有管理角色；授予请到授权页。'}</Text>
            </div> : null}
          </DialogContent>
          <DialogActions>
            {!readOnly && tab === 'status' && user.status !== 'closed' && !user.is_root ? <Button appearance="secondary" disabled={busy}
              onClick={() => onChangeStatus(user, user.status === 'active' ? 'suspended' : 'active')}>
              {user.status === 'active' ? '停用账号' : '恢复账号'}
            </Button> : null}
            <Button appearance="secondary" onClick={onClose}>关闭</Button>
          </DialogActions>
        </DialogBody>
        {approval}
      </DialogSurface>
    </AppDialog>
  );
}

function AdminDevices({user,busy,revoke}:{user:AdminUserRow;busy:boolean;revoke:(user:AdminUserRow,id:string)=>Promise<void>}){
  const [order,setOrder]=useState<DeviceOrder>('lastSeen');
  const [rows,setRows]=useState<import('@closechat/shared/protocol').LoginDevice[]>();
  const [error,setError]=useState('');
  useEffect(()=>{
    let stopped=false,revision=0,retry=0,delay=1000;
    let ws:WebSocket|undefined;
    const load=async()=>{
      const current=++revision;
      try{
        const result=await adminApi.devices(user.account_id);
        if(stopped||current!==revision)return;
        setRows(result.devices);
        setError('');
      }catch{
        if(stopped||current!==revision)return;
        setError('无法读取登录设备');
        setRows(undefined);
      }
    };
    function connect(){
      ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+ADMIN_EP.userDevices(user.account_id)+'/events');
      ws.onopen=()=>{delay=1000;void load();};
      ws.onmessage=()=>void load();
      ws.onclose=event=>{
        if(stopped)return;
        // Do not allow a late HTTP response to restore IPs after authorization expires.
        revision++;
        setRows(undefined);
        if(event.code===4403){setError('请重新验证权限');return;}
        setError('连接中断，正在重连');
        retry=window.setTimeout(connect,delay);
        delay=Math.min(30000,delay*2);
      };
    }
    connect();
    return ()=>{stopped=true;window.clearTimeout(retry);ws?.close();};
  },[user.account_id]);
  return <div style={{paddingTop:12}}>
    {error?<span role="alert">{error}</span>:!rows?'正在连接…':!rows.length?'暂无登录设备':null}
    {!!rows?.length && <LoginDeviceList list={rows} busy={busy || !!error} order={order} onOrder={setOrder}
      onRevoke={user.is_root ? undefined : row=>void revoke(user,row.id)}/>}
  </div>;
}
