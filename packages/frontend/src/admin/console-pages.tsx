/*
 * Console pages: users, invitations, grants and audit. Each write asks for an action
 * token, reports the outcome next to the control that produced it, and reloads its own
 * page only. Nothing here can read message bodies or key material.
 */
import { useEffect, useState } from 'react';
import { MoreHorizontalRegular, ArrowDownloadRegular, SearchRegular } from '@fluentui/react-icons';
import {
  Badge, Button, Checkbox, Field, Input, MenuItem, MenuList, MenuPopover, MenuTrigger, ProgressBar, Spinner, Text, makeStyles, tokens,
} from '@fluentui/react-components';
import {
  can, adminAuditActions, adminRolesForDisplay, auditActionLabel, userStatusLabels,
  adminRoles, type AdminActor, type AdminRole, type DirectoryFilter, type InvitationFilter, type GrantFilter,
  type UserStatus, type AuditOutcome,
} from '@closechat/shared/admin';
import {
  adminApi, type AccountChoice, type AuditEvent, type GrantRow, type InvitationRow, type AdminUserRow,
} from './admin-api.ts';
import { UserDetailDialog } from './user-detail.tsx';
import { AccountPicker, AdminDataTable, ListTabs, Pager } from './admin-data-table.tsx';
import { useActionToken } from './reauth.tsx';
import { formatDateTime } from '../format.ts';
import { AppCollapse, AppDisclosure, AppMenu, ChoiceMenu, pendingAccentStyle } from '../surface-motion.tsx';
import { AvatarView, EmptyState, ErrorState, FormError, LoadingState, SettingsBody, SettingsGroup } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';

const useStyles = makeStyles({
  page: { maxWidth:'1560px', gap:'16px' },
  controls: { display:'flex', gap:'12px', alignItems:'end', flexWrap:'wrap',
    '& > *': { minWidth:0, maxWidth:'100%' },
    '& > .fui-Field, & > [data-choice-trigger]': { flex:'0 1 200px' },
    '& > .fui-Field[data-search]': { flex:'1 1 280px', maxWidth:'520px' },
    '& > .fui-Field[data-account]': { flex:'0 1 280px' },
    '& > .fui-Checkbox': { alignSelf:'center' },
    '& .fui-Field [data-choice-trigger], & .fui-Input': { width:'100%', minWidth:0, maxWidth:'100%' },
    '& input': { minWidth:0 },
    '@container setting-group (max-width: 460px)': {
      '& > .fui-Field, & > .fui-Field[data-search], & > .fui-Field[data-account], & > [data-choice-trigger]':
        { flexBasis:'100%', maxWidth:'100%' },
    } },
  identityButton: { color:'inherit', font:'inherit', textAlign:'start', minWidth:0, cursor:'pointer', border:'none',
    padding:0, backgroundColor:'transparent', ':hover': { color:tokens.colorBrandForeground1 } },
  muted: { color: tokens.colorNeutralForeground3 },
  user: { display:'flex', gap:'10px', alignItems:'center', minWidth:0 },
  copy: { display:'flex', flexDirection:'column', minWidth:0, gap:'2px', overflowWrap:'anywhere' },
  event: {
    '& dl': { margin:'8px 0 0', display:'grid', gridTemplateColumns:'minmax(0,1fr) minmax(0,2fr)', gap:'4px',
      fontSize:tokens.fontSizeBase200, overflowWrap:'anywhere' }, '& dt': { color:tokens.colorNeutralForeground3 }, '& dd': { margin:0 } },
  code: {
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', wordBreak: 'break-all',
    backgroundColor: tokens.colorNeutralBackground3, padding: '8px 10px', borderRadius: tokens.borderRadiusMedium,
  },
  banner: {
    display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px',
    border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge,
  },
});

const roles = adminRoles.map(value => ({ value, label:adminRolesForDisplay[value] }));
const orders = [{value:'newest',label:'最新在前'}, {value:'expiry',label:'到期时间升序'}] as const;
const inviteLabels = { active:'有效', exhausted:'已用尽', expired:'已过期', revoked:'已撤销' };
const outcomeLabels = { success:'成功', denied:'拒绝', failure:'失败' };
function choices<T extends string>(labels: Record<T, string>, all = '全部') {
  return [{value:'' as const,label:all}, ...Object.keys(labels).map(key => ({value:key as T,label:labels[key as T]}))];
}

type ReadPage<Q,T> = (filter: Q, limit: number, offset: number) => Promise<{rows:T[];total:number}>;
function useAdminList<Q,T>(read: ReadPage<Q,T>, initial: NoInfer<Q>, initialSize=20) {
  const [request, change] = useState({filter:initial, offset:0, size:initialSize});
  const [response, setResponse] = useState<{request:typeof request; rows:T[]; total:number; error?:string}>();
  const {filter, offset, size} = request;
  useEffect(() => {
    let current = true;
    void read(filter,size,offset).then(({rows,total}) => {
      if (!current) return;
      if (offset && offset >= total) {
        const last = Math.max(0,Math.floor((total-1)/size)*size);
        change(prev => prev === request ? {...prev,offset:last} : prev);
      } else setResponse({request,rows,total});
    }).catch(error => {
      if (current) setResponse({request,rows:[],total:0,error:errorText(error)});
    });
    return () => { current=false; };
  }, [read,request,filter,size,offset]);
  const page = response?.request === request ? response : undefined;
  const phase = !page ? 'loading' : page.error !== undefined ? 'error' : 'ready';
  const refresh = () => change(prev=>({...prev}));
  const apply = (next:Q) => change(prev=>({...prev,filter:next,offset:0}));
  const pager = phase === 'ready' && <Pager offset={offset} total={page?.total ?? 0} size={size}
    go={offset=>change(prev=>({...prev,offset}))} resize={size=>change(prev=>({...prev,offset:0,size}))}/>;
  return {filter,apply,refresh,phase,rows:page?.rows ?? [],error:page?.error ?? '',pager,
    summary:{count:phase === 'ready' ? page?.total : undefined, refresh}};
}

type Search = DirectoryFilter & {query:string};
const readUsers: ReadPage<Search,AdminUserRow> = async ({query,...filters},limit,offset) => {
  const {users,total} = await adminApi.users(query,limit,offset,filters);
  return {rows:users,total};
};
const readInvites: ReadPage<InvitationFilter,InvitationRow> = async (filter,limit,offset) => {
  const {invitations,total} = await adminApi.invitations(limit,offset,filter);
  return {rows:invitations,total};
};
const readGrants: ReadPage<GrantFilter,GrantRow> = async (filter,limit,offset) => {
  const {grants,total} = await adminApi.grants(limit,offset,filter);
  return {rows:grants,total};
};
type AuditFilter = Parameters<typeof adminApi.audit>[0];
const readEvents: ReadPage<AuditFilter,AuditEvent> = async (filter,limit,offset) => {
  const {events,total} = await adminApi.audit({...filter,limit,offset});
  return {rows:events,total};
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作未能完成';
}

export function UsersPage({ actor }: { actor: AdminActor }) {
  const styles = useStyles();
  const {rows,phase,error,pager,apply,refresh,filter,summary} = useAdminList(readUsers,{query:''});
  const [query,setQuery] = useState('');
  const canManage = actor.is_root || can(actor.role,'users.status');
  const [busyId, setBusyId] = useState('');
  const [detail, setDetail] = useState<AdminUserRow | null>(null);
  const token = useActionToken(actor);
  const toast = useAppToast();

  useEffect(() => {
    if (phase === 'ready') setDetail(prev => prev ? rows.find(row=>row.account_id===prev.account_id) ?? null : null);
  }, [phase,rows]);

  const changeStatus = async (user: AdminUserRow, status: 'active' | 'suspended') => {
    setBusyId(user.account_id);
    try {
      const actionToken = await token.ask('user.status.change', user.account_id,
        (status === 'active' ? '恢复' : '停用')+'账号 '+user.username);
      if (!actionToken) { setBusyId(''); return; }
      await adminApi.setUserStatus(user.account_id, status, actionToken);
      setDetail(null);
      refresh();
    } catch (failure) {
      toast.error('账号状态变更失败', errorText(failure));
    } finally { setBusyId(''); }
  };

  return (
    <SettingsBody className={styles.page} scrollReady={phase === 'ready'}>
      <SettingsGroup title="账号目录">
      <ListTabs label="账号状态" {...summary} value={filter.status ?? ''} options={choices<UserStatus>(userStatusLabels)}
        select={status=>apply({...filter,status:status || undefined})}/>
      <form className={styles.controls} onSubmit={event => {
        event.preventDefault();
        apply({...filter,query:query.trim().toLowerCase()});
      }}>
        <Field label="账号搜索" data-search=""><Input aria-label="用户名或昵称" value={query} maxLength={48} contentBefore={<SearchRegular/>}
          onChange={(_, data) => setQuery(data.value)} placeholder="用户名或昵称开头" /></Field>
        <Field label="管理角色"><ChoiceMenu value={filter.role ?? ''}
          options={choices({...adminRolesForDisplay,root:'根管理员',none:'普通用户'},'全部角色')}
          onChange={role=>apply({...filter,role:role || undefined})}/></Field>
        <Field label="排序"><ChoiceMenu value={filter.order ?? 'newest'}
          options={[{value:'newest',label:'最近加入'},{value:'oldest',label:'最早加入'},{value:'username',label:'用户名升序'}] as const}
          onChange={order=>apply({...filter,order})}/></Field>
        <Button type="submit">查询</Button>
        <Button type="button" appearance="secondary" onClick={() => {setQuery('');apply({query:''});}}>重置</Button>
      </form>
      {phase === 'loading' ? <LoadingState label="正在加载用户" /> : null}
      {phase === 'error' ? <ErrorState message={error} onRetry={refresh} /> : null}
      {phase === 'ready' && rows.length === 0 ? <EmptyState title="没有匹配的账号" description="按用户名或昵称查询" /> : null}
      {phase === 'ready' && rows.length > 0 ? <AdminDataTable items={rows} getRowId={user => user.account_id} ariaLabel="用户列表" minWidth={740}
        columns={[
          { key: 'username', label: '账号', minWidth: 200, render: user => <button className={styles.identityButton} onClick={()=>setDetail(user)} aria-label={'查看 '+user.username}>
            <div className={styles.user}>
            <AvatarView name={user.nickname || user.username} src={user.avatar} size={32}/>
            <div className={styles.copy}><Text weight="semibold">{user.username}</Text>
              {user.nickname && user.nickname !== user.username && <Text size={200} className={styles.muted}>{user.nickname}</Text>}
            </div></div></button> },
          { key: 'status', label: '状态', minWidth: 90, render: user =>
            <Badge appearance="tint" color={user.status==='active'?'success':user.status==='closed'?'subtle':'warning'}>{userStatusLabels[user.status]}</Badge> },
          { key: 'roles', label: '角色', minWidth: 150, render: user => user.is_root ? <Badge appearance="tint">根管理员</Badge> :
            user.roles.length ? user.roles.map(role => adminRolesForDisplay[role as AdminRole] ?? role).join('、') : <span className={styles.muted}>普通用户</span> },
          { key: 'joined', label: '加入时间', minWidth: 170, render: user => formatDateTime(user.joined_at) },
          { key:'actions', label:'操作', minWidth:74, render:user => <AppMenu>
            <MenuTrigger disableButtonEnhancement><Button data-subtle-menu-trigger="true" appearance="subtle"
              aria-label={'管理 '+user.username} disabled={busyId === user.account_id} icon={<MoreHorizontalRegular/>}/></MenuTrigger>
            <MenuPopover><MenuList>
              <MenuItem onClick={() => setDetail(user)}>账号详情</MenuItem>
              {canManage && !user.is_root && user.status !== 'closed' && <MenuItem
                onClick={() => void changeStatus(user,user.status === 'active' ? 'suspended' : 'active')}>
                {user.status === 'active' ? '停用账号' : '恢复账号'}
              </MenuItem>}
            </MenuList></MenuPopover>
          </AppMenu> },
        ]} /> : null}
      {pager}
      </SettingsGroup>
      {!detail && token.dialog}
      <UserDetailDialog approval={detail && token.dialog} readOnly={!canManage || !!detail?.is_root && !actor.is_root} user={detail} onClose={() => setDetail(null)} busy={busyId === detail?.account_id}
        statusLabels={userStatusLabels} formatDateTime={formatDateTime}
        manageDevices={(actor.is_root||can(actor.role,'users.devices'))&&(!detail?.is_root||actor.is_root)}
        onRevoke={async(user,login)=>{
          setBusyId(user.account_id);
          try{
            const proof=await token.ask('user.device.revoke',login, '退出 '+user.username+' 的这台设备后，需要重新登录。');
            if(proof)await adminApi.revokeDevice(user.account_id,login,proof);
          }catch(error){toast.error('退出设备失败',errorText(error));}
          finally{setBusyId('');}
        }}
        onChangeStatus={(user, status) => { void changeStatus(user, status); }}
        onClear={async user => {
          setBusyId(user.account_id);
          try {
            const proof = await token.ask('user.details.clear',user.account_id,'永久清除 '+user.username+' 的生日、性别和地区，保留隐私设置。');
            if (!proof) return;
            await adminApi.clearDetails(user.account_id,proof);
            toast.success('扩展资料已清除');
          } catch (failure) { toast.error('清除失败',errorText(failure)); }
          finally { setBusyId(''); }
        }}
        onSaveProfile={async (user, patch) => {
          setBusyId(user.account_id);
          try {
            const actionToken = await token.ask('user.profile.update', user.account_id, '保存对 '+user.username+' 资料的修改。');
            if (!actionToken) return false;
            await adminApi.updateUserProfile(user.account_id, { ...patch, action_token: actionToken });
            refresh();
            toast.success('账号资料已保存');
            return true;
          } catch (failure) { toast.error('账号资料保存失败', errorText(failure)); throw failure; }
          finally { setBusyId(''); }
        }} />
    </SettingsBody>
  );
}

export function InvitationsPage({ actor }: { actor: AdminActor }) {
  const styles = useStyles();
  const {rows,phase,error,pager,apply,refresh,filter,summary} = useAdminList(readInvites,{});
  const [creating,setCreating] = useState(false);
  const [maxUses, setMaxUses] = useState('1');
  const [lifetime, setLifetime] = useState('168');
  const [created, setCreated] = useState<{ code: string; expires_at: number } | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const token = useActionToken(actor);
  const toast = useAppToast();
  const canWrite = actor.is_root || can(actor.role,'invitations.write');


  const create = async () => {
    setProblem('');
    setCreated(null);
    const uses = Number(maxUses);
    const hours = Number(lifetime);
    if (!Number.isSafeInteger(uses) || uses < 1 || uses > 100) { setProblem('可用次数需在 1–100 之间'); return; }
    if (!Number.isSafeInteger(hours) || hours < 1 || hours > 8760) { setProblem('有效期需在 1–8760 小时之间'); return; }
    setBusy(true);
    try {
      const actionToken = await token.ask('invitation.create', null);
      if (!actionToken) return;
      const result = await adminApi.createInvitation({ max_uses: uses, lifetime_hours: hours, action_token: actionToken });
      setCreated({ code: result.code, expires_at: result.expires_at });
      apply({});
    } catch (failure) { toast.error('邀请码创建失败', errorText(failure)); }
    finally { setBusy(false); }
  };

  const revoke = async (invitation: InvitationRow) => {
    try {
      const proof = await token.ask('invitation.revoke', invitation.invitation_id,
        '撤销邀请 '+invitation.invitation_id.slice(0,8)+'，剩余 '+(invitation.max_uses-invitation.used_count)+' 次将失效');
      if (!proof) return;
      await adminApi.revokeInvitation(invitation.invitation_id, proof);
      refresh();
    } catch (failure) { toast.error('邀请码撤销失败', errorText(failure)); }
  };


  return (
    <SettingsBody className={styles.page} scrollReady={phase === 'ready'}>
      <ListTabs label="邀请码状态" value={filter.status ?? ''} options={choices(inviteLabels)} {...summary}
        select={status=>apply({...filter,status:status || undefined})}>
        {canWrite && <Button appearance={creating?'secondary':'primary'} disabled={busy} aria-expanded={creating}
          id="invite-toggle" aria-controls="invite-form"
          onClick={()=>{if (!creating) { setCreated(null); setProblem(''); } setCreating(!creating);}}>{creating?'收起创建表单':'创建邀请'}</Button>}
      </ListTabs>
      {canWrite && <AppCollapse open={creating} id="invite-form" labelledBy="invite-toggle">
        <SettingsGroup title="创建邀请">
          <div className={styles.controls}>
            <Field label="可用次数"><Input type="number" value={maxUses} min={1} max={100}
              onChange={(_, data) => setMaxUses(data.value)} /></Field>
            <Field label="有效期（小时）"><Input type="number" value={lifetime} min={1} max={8760}
              onChange={(_, data) => setLifetime(data.value)}/></Field>
            <Button appearance="primary" disabled={busy} style={busy ? pendingAccentStyle : undefined} onClick={() => void create()}
              icon={busy ? <Spinner size="tiny"/> : null}>创建邀请码</Button>
          </div>
          <Text size={200} className={styles.muted}>可用 1–100 次，有效期 1–8760 小时。仅在创建时显示完整邀请码。</Text>
          <FormError message={problem} />
          {created ? (
            <div className={styles.banner}>
              <Text size={200} weight="semibold">新邀请码（只显示这一次）</Text>
              <div className={styles.code}>{created.code}</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <Text size={200} className={styles.muted}>有效期至 {formatDateTime(created.expires_at)}，请立即转存。</Text>
                <Button size="small" appearance="secondary"
                  onClick={() => { void navigator.clipboard.writeText(created.code).then(() => toast.success('邀请码已复制')).catch(() => toast.error('复制失败', '浏览器未授予剪贴板权限')); }}>复制</Button>
              </div>
            </div>
          ) : null}
        </SettingsGroup>
      </AppCollapse>}
      <SettingsGroup title="邀请记录">
      <div className={styles.controls}>
        <ChoiceMenu label="邀请排序" options={orders} value={filter.order ?? 'newest'} onChange={order=>apply({...filter,order})}/>
        <Checkbox label="只看我创建的" checked={!!filter.mine} onChange={(_,data)=>apply({...filter,mine:data.checked?'1':undefined})}/>
      </div>
      {phase === 'loading' ? <LoadingState label="正在加载邀请码" /> : null}
      {phase === 'error' ? <ErrorState message={error} onRetry={refresh} /> : null}
      {phase === 'ready' && !rows.length && (filter.status || filter.mine ? <EmptyState title="没有符合条件的邀请"/> : <EmptyState title="暂无邀请码"/>)}
      {phase === 'ready' && rows.length > 0 ? <AdminDataTable items={rows} mobile="scroll" getRowId={row => row.invitation_id} ariaLabel="邀请码列表" minWidth={780}
        columns={[
          { key: 'id', label: '记录编号', minWidth: 105, render: row => <code title={row.invitation_id}>{row.invitation_id.slice(0,8)}</code> },
          { key: 'status', label: '状态', minWidth: 90, render: row =>
            <Badge appearance="tint" color={row.status==='active'?'success':row.status==='revoked'?'danger':'subtle'}>{inviteLabels[row.status]}</Badge> },
          { key: 'uses', label: '已用 / 上限', minWidth: 110, render: row => <div className={styles.copy}>
            {row.used_count} / {row.max_uses}<ProgressBar aria-label="邀请使用量" value={row.used_count} max={row.max_uses}/></div> },
          { key: 'expires', label: '有效期至', minWidth: 170, render: invitation => invitation.expires_at ? formatDateTime(invitation.expires_at) : '长期' },
          { key: 'created', label: '创建时间', minWidth: 170, render: invitation => formatDateTime(invitation.created_at) },
          { key: 'actions', label: '操作', minWidth: 100, render: invitation => canWrite && invitation.status==='active'
            ? <Button size="small" appearance="secondary" onClick={() => void revoke(invitation)}>撤销</Button>
            : <Text size={200} className={styles.muted}>—</Text> },
        ]} /> : null}
      {pager}
      </SettingsGroup>
      {token.dialog}
    </SettingsBody>
  );
}

export function GrantsPage({ actor }: { actor: AdminActor }) {
  const styles = useStyles();
  const {rows,phase,error,pager,apply,refresh,filter,summary} = useAdminList(readGrants,{});
  const [task,setTask] = useState('records');
  const [user,setUser] = useState<AccountChoice|null>(null);
  const [role,setRole] = useState<AdminRole>('viewer');
  const [days,setDays] = useState('0');
  const [busy,setBusy] = useState(false);
  const [target,setTarget] = useState<AccountChoice|null>(null);
  const [confirmation,setConfirmation] = useState('');
  const invalid = !/^[0-9]{1,3}$/.test(days) || Number(days) > 365;
  const token = useActionToken(actor);
  const toast = useAppToast();
  const canWrite = actor.is_root || can(actor.role,'grants.write');


  const grant = async () => {
    if (!user || user.roles.includes(role) || invalid || busy) return;
    setBusy(true);
    try {
      const actionToken = await token.ask('grant.create', user.account_id,
        '授予 '+user.username+' '+adminRolesForDisplay[role]+' 权限，'+(Number(days) ? '有效 '+days+' 天' : '长期有效'));
      if (!actionToken) return;
      await adminApi.createGrant({username:user.username, role, expires_in_days:Number(days), action_token:actionToken});
      setUser(null); setRole('viewer'); setDays('0'); setTask('records');
      toast.success('授权已生效');
      apply({});
    } catch (failure) { toast.error('授权失败', errorText(failure)); }
    finally { setBusy(false); }
  };

  const revoke = async (row: GrantRow) => {
    try {
      const actionToken = await token.ask('grant.revoke', row.grant_id, '撤销 '+row.username+' 的'+adminRolesForDisplay[row.role as AdminRole]+'权限');
      if (!actionToken) return;
      await adminApi.revokeGrant(row.grant_id, actionToken);
      refresh();
    } catch (failure) { toast.error('撤销授权失败', errorText(failure)); }
  };

  const moveRoot = async () => {
    if (!target || busy || confirmation !== 'TRANSFER') return;
    setBusy(true);
    try {
      const actionToken = await token.ask('root.transfer', target.account_id,
        '将根身份转移给 '+target.username+'。当前管理会话会立即失效。');
      if (!actionToken) return;
      await adminApi.transferRoot({target_username:target.username, confirmation, action_token:actionToken});
      window.location.reload();
    } catch (failure) { toast.error('根身份转移失败', errorText(failure)); }
    finally { setBusy(false); }
  };
  const duplicate = user?.roles.includes(role);
  const blocked = busy || !user || invalid || !!duplicate;
  return (
    <SettingsBody className={styles.page} scrollReady={phase === 'ready'}>
      {canWrite && <ListTabs label="授权任务" value={task}
        options={[{value:'records',label:'授权记录'},{value:'grant',label:'授予角色'},
          ...(actor.is_root ? [{value:'transfer',label:'转移根身份'}] : [])]}
        select={next=>{if(!busy){setTask(next);setTarget(null);setConfirmation('');}}}/>}
      {task==='grant' && canWrite && <SettingsGroup title="授予角色">
        <div className={styles.controls}>
          <Field label="账号" data-account=""><AccountPicker label="选择授权账号" role={role} value={user} onChange={setUser} exclude={actor.account_id} disabled={busy}/></Field>
          <Field label="管理角色"><ChoiceMenu value={role} options={roles}
            onChange={setRole} disabled={busy}/></Field>
          <Field label="有效期（天）"><Input value={days} inputMode="numeric" maxLength={3} disabled={busy}
            onChange={(_,data)=>setDays(data.value)} aria-invalid={invalid}/></Field>
          <Button appearance="primary" disabled={blocked} style={blocked ? pendingAccentStyle : undefined}
            icon={busy ? <Spinner size="tiny"/> : null} onClick={() => void grant()}>授予角色</Button>
        </div>
        {duplicate ? <FormError message="该用户已拥有此角色，请选择其他角色"/> : invalid ? <FormError message="有效期需为 0 至 365 的整数"/> :
          <Text size={200} className={styles.muted}>填 0 表示长期有效。撤销角色会保留账号和其他授权。</Text>}
      </SettingsGroup>}
      {task==='records' && <SettingsGroup title="授权记录">
      <ListTabs label="授权状态" {...summary} value={filter.status ?? ''} options={choices({valid:'有效',expired:'已到期'})}
        select={status=>apply({...filter,status:status || undefined})}/>
      <div className={styles.controls}>
        <ChoiceMenu label="按角色筛选" options={choices(adminRolesForDisplay,'全部角色')} value={filter.role ?? ''}
          onChange={role=>apply({...filter,role:role || undefined})}/>
        <ChoiceMenu label="授权排序" options={orders} value={filter.order ?? 'newest'} onChange={order=>apply({...filter,order})}/>
      </div>
      {phase === 'loading' && <LoadingState label="正在读取授权"/>}
      {phase === 'error' && <ErrorState message={error} onRetry={refresh}/>}
      {phase === 'ready' && !rows.length && (filter.status || filter.role ? <EmptyState title="没有符合条件的授权"/> :
        <EmptyState title="暂无授权" description="除根管理员外，所有管理权限都来自这里"/> )}
      {phase === 'ready' && rows.length > 0 ? <AdminDataTable items={rows} getRowId={row => row.grant_id} ariaLabel="授权列表" minWidth={785}
        columns={[
          { key: 'username', label: '用户名', minWidth: 140, render: row => row.username },
          { key: 'role', label: '角色', minWidth: 120, render: row => adminRolesForDisplay[row.role as AdminRole] ?? row.role },
          { key:'state', label:'状态', minWidth:90, render:row => <Badge appearance="tint" color={row.status==='valid'?'success':'subtle'}>
            {row.status==='valid'?'有效':'已到期'}</Badge> },
          { key: 'granted', label: '授予时间', minWidth: 170, render: row => formatDateTime(row.granted_at) },
          { key: 'expires', label: '到期', minWidth: 160, render: row => row.expires_at ? formatDateTime(row.expires_at) : '长期' },
          { key: 'actions', label: '操作', minWidth: 100, render: row => canWrite ? <Button size="small" appearance="secondary" onClick={() => void revoke(row)}>撤销</Button> : <Text size={200} className={styles.muted}>—</Text> },
        ]} /> : null}
      {pager}
      </SettingsGroup>}
      {task==='transfer' && actor.is_root && <SettingsGroup title="转移根身份">
        <Text>新根将获得全部管理权限。你将失去根身份，当前账号的所有管理会话都会被撤销。</Text>
        <div className={styles.controls}>
          <Field label="接收账号" data-account=""><AccountPicker label="选择新根管理员" value={target} exclude={actor.account_id}
            disabled={busy} onChange={next => {setTarget(next);setConfirmation('');}}/></Field>
          <Field label="输入 TRANSFER 确认"><Input value={confirmation} autoComplete="off" disabled={busy || !target}
            onChange={(_,data)=>setConfirmation(data.value)}/></Field>
          <Button disabled={busy || !target || confirmation !== 'TRANSFER'} onClick={() => void moveRoot()}>转移根身份</Button>
        </div>
      </SettingsGroup>}
      {token.dialog}
    </SettingsBody>
  );
}

export function AuditPage() {
  const styles = useStyles();
  const {rows,phase,error,pager,apply,refresh,filter:applied,summary} = useAdminList(readEvents,{},30);
  const [action, setAction] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [exportProgress, setExportProgress] = useState(0);
  const [exporting, setExporting] = useState(false);
  const toast = useAppToast();

  const [operator,setOperator] = useState<AccountChoice|null>(null);
  function filter(clear=false, outcome=applied.outcome) {
    const filters: AuditFilter = clear ? {} : {outcome};
    if (clear) { setOperator(null); setAction(''); setFromDate(''); setToDate(''); }
    else {
      if (operator) filters.actor_id = operator.account_id;
      if (action) filters.action = action;
      if (fromDate) filters.from = new Date(fromDate+'T00:00:00').getTime();
      if (toDate) {
        const next = new Date(toDate+'T00:00:00');
        filters.to = next.setDate(next.getDate()+1);
      }
      if (filters.from !== undefined && filters.to !== undefined && filters.from >= filters.to) {
        toast.error('日期范围有误','结束日期不能早于开始日期'); return;
      }
    }
    apply(filters);
  }

  const exportAudit = async () => {
    setExporting(true);
    setExportProgress(0);
    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('GET', adminApi.auditExportUrl(168));
        request.withCredentials = true;
        request.responseType = 'blob';
        request.onprogress = event => {
          if (event.lengthComputable) setExportProgress(Math.round(event.loaded / event.total * 100));
        };
        request.onerror = () => reject(new Error('网络不可用，请重试'));
        request.onload = () => request.status === 200
          ? resolve(request.response as Blob)
          : reject(new Error('审计导出失败，状态码 ' + request.status));
        request.send();
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'closechat-audit.ndjson';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      refresh();
      toast.success('审计导出完成', blob.size + ' 字节');
    } catch (failure) { toast.error('审计导出失败', errorText(failure)); }
    finally { setExporting(false); }
  };

  return (
    <SettingsBody className={styles.page} scrollReady={phase === 'ready'}>
      <ListTabs label="审计结果" {...summary} value={applied.outcome ?? ''} options={choices<AuditOutcome>(outcomeLabels)}
        select={value=>apply({...applied,outcome:value || undefined})}/>
      <SettingsGroup title="筛选审计事件">
        <form className={styles.controls} onSubmit={event=>{event.preventDefault();filter();}}>
          <Field label="开始日期"><Input type="date" value={fromDate} onChange={(_,data)=>setFromDate(data.value)}/></Field>
          <Field label="结束日期"><Input type="date" value={toDate} onChange={(_,data)=>setToDate(data.value)}/></Field>
          <Field label="操作者" data-account=""><AccountPicker label="选择操作者" value={operator} onChange={setOperator}/></Field>
          <Field label="操作类型"><ChoiceMenu value={action} selectedLabel={action ? auditActionLabel(action) : '全部操作'}
            options={[{value:'',label:'全部操作'}, ...adminAuditActions.map(value=>({value,label:auditActionLabel(value)}))]}
            onChange={setAction}/></Field>
          <Button type="submit" disabled={exporting}>筛选</Button>
          <Button type="button" appearance="secondary" disabled={exporting} onClick={()=>filter(true)}>重置</Button>
        </form>
      </SettingsGroup>
      <SettingsGroup title="事件记录">
        <div className={styles.controls}>
          <Button disabled={exporting} icon={exporting ? <Spinner size="tiny"/> : <ArrowDownloadRegular/>}
            onClick={()=>void exportAudit()}>导出近 7 天</Button>
          <Text size={200} className={styles.muted}>NDJSON 格式，最多 5000 条。导出范围独立于上方筛选条件。</Text>
        </div>
        {exporting && <ProgressBar value={exportProgress / 100} aria-label="审计导出进度"/>}
      {phase === 'loading' ? <LoadingState label="正在加载审计" /> : null}
      {phase === 'error' && <ErrorState message={error} onRetry={refresh}/>}
      {phase === 'ready' && !rows.length && <EmptyState title="暂无审计记录" description="请核对日期和操作类型" />}
      {phase === 'ready' && rows.length > 0 ? <AdminDataTable items={rows} mobile="scroll" getRowId={event => event.event_id} ariaLabel="审计事件" minWidth={860}
        columns={[
          { key: 'time', label: '时间', minWidth: 165, render: event => formatDateTime(event.occurred_at) },
          { key:'action', label:'操作与详情', minWidth:320, render:event =>
            <AppDisclosure title={auditActionLabel(event.action)} className={styles.event}>
            <dl>{Object.entries({操作:event.action, 请求:event.request_id, 对象:event.target_id, ...event.metadata}).map(([name,value]) =>
              value && <div style={{display:'contents'}} key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
            </AppDisclosure> },
          { key: 'actor', label: '操作者', minWidth: 130, render: event => event.actor_username ?? '—' },
          { key: 'target', label: '对象', minWidth: 130, render: event => event.target_type + (event.target_id ? ' ' + event.target_id.slice(0, 8) : '') },
          { key: 'outcome', label: '结果', minWidth: 80, render: event => <Badge size="small" appearance="tint" color={event.outcome === 'success' ? 'success' : event.outcome === 'denied' ? 'warning' : 'danger'}>{event.outcome === 'success' ? '成功' : event.outcome === 'denied' ? '拒绝' : '失败'}</Badge> },
        ]} /> : null}
      {pager}
      </SettingsGroup>
    </SettingsBody>
  );
}
