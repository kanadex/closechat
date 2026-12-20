/*
 * Console pages: users, invitations, grants and audit. Each write asks for an action
 * token, reports the outcome next to the control that produced it, and reloads its own
 * page only. Nothing here can read message bodies or key material.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Avatar, Badge, Button, Field, Input, ProgressBar, Spinner, Text, makeStyles, tokens,
} from '@fluentui/react-components';
import {
  can, adminAuditActions, adminRolesForDisplay, auditActionLabel, userStatusLabels,
  type AdminActor, type AdminRole, type AdminAuditAction,
} from '@closechat/shared/admin';
import {
  AdminError, adminApi, type AuditEvent, type GrantRow, type InvitationRow, type AdminUserRow,
} from './admin-api.ts';
import { UserDetailDialog } from './user-detail.tsx';
import { AdminDataTable } from './admin-data-table.tsx';
import { useActionToken } from './reauth.tsx';
import { formatDateTime } from '../format.ts';
import { ChoiceMenu } from '../surface-motion.tsx';
import { EmptyState, ErrorState, FormError, LoadingState } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';

const useStyles = makeStyles({
  page: {
    padding: '16px', overflowY: 'auto', overflowX: 'hidden', minHeight: 0,
    display: 'flex', flexDirection: 'column', gap: '16px',
    '@media (max-width: 600px)': { padding: '12px 8px' },
  },
  header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
  section: { display: 'flex', flexDirection: 'column', gap: '10px' },
  formRow: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' },
  toolbarInput: { minWidth: '180px' },
  field: { minWidth: '160px' },
  table: { width: '100%' },
  cell: { verticalAlign: 'top', overflowWrap: 'anywhere' },
  muted: { color: tokens.colorNeutralForeground3 },
  pager: { display: 'flex', alignItems: 'center', gap: '8px' },
  code: {
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', wordBreak: 'break-all',
    backgroundColor: tokens.colorNeutralBackground3, padding: '8px 10px', borderRadius: tokens.borderRadiusMedium,
  },
  banner: {
    display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px',
    border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge,
  },
  filterRow: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' },
});

const pageSize = 20;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作未能完成';
}

export function UsersPage({ actor }: { actor: AdminActor }) {
  const styles = useStyles();
  const [rows, setRows] = useState<AdminUserRow[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [detail, setDetail] = useState<AdminUserRow | null>(null);
  const token = useActionToken();
  const toast = useAppToast();

  const load = useCallback(async (prefix: string, nextOffset: number) => {
    setPhase('loading');
    setError('');
    try {
      const result = await adminApi.users(prefix, pageSize, nextOffset);
      setRows(result.users);
      setTotal(result.total);
      setPhase('ready');
    } catch (failure) {
      setError(errorText(failure));
      setPhase('error');
    }
  }, []);

  useEffect(() => { void load('', 0); }, [load]);

  const changeStatus = async (user: AdminUserRow, status: 'active' | 'suspended') => {
    setBusyId(user.account_id);
    try {
      const actionToken = await token.ask('user.status.change', user.account_id);
      if (!actionToken) { setBusyId(''); return; }
      await adminApi.setUserStatus(user.account_id, status, actionToken);
      await load(query, offset);
    } catch (failure) {
      toast.error('账号状态变更失败', errorText(failure));
    } finally { setBusyId(''); }
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <Text size={200} className={styles.muted}>共 {total} 个账号 · 角色来自授权表，根身份独立记录</Text>
      </div>
      <form className={styles.formRow} onSubmit={(event) => { event.preventDefault(); setOffset(0); void load(query.trim().toLowerCase(), 0); }}>
        <Input className={styles.toolbarInput} aria-label="用户名前缀" value={query}
          onChange={(_, data) => setQuery(data.value)} placeholder="用户名前缀，留空为全部" />
        <Button type="submit" appearance="secondary">查询</Button>
      </form>
      {phase === 'loading' ? <LoadingState label="正在加载用户" /> : null}
      {phase === 'error' ? <ErrorState message={error} onRetry={() => void load(query, offset)} /> : null}
      {phase === 'ready' && rows.length === 0 ? <EmptyState title="没有匹配的账号" description="按用户名前缀查询" /> : null}
      {rows.length > 0 ? <AdminDataTable items={rows} getRowId={user => user.account_id} ariaLabel="用户列表" minWidth={820}
        columns={[
          { key: 'username', label: '用户名', minWidth: 170, render: user => <div><Text weight="semibold">{user.username}</Text>{user.is_root ? <Badge size="small" appearance="outline" color="brand">根</Badge> : null}{user.nickname && user.nickname !== user.username ? <Text size={100} className={styles.muted}>{user.nickname}</Text> : null}</div> },
          { key: 'avatar', label: '头像', minWidth: 80, render: user => <Avatar name={user.nickname || user.username} size={28} {...(user.avatar ? { image: { src: user.avatar } } : { initials: (user.nickname || user.username).slice(0, 2).toUpperCase() })} /> },
          { key: 'status', label: '状态', minWidth: 90, render: user => userStatusLabels[user.status] },
          { key: 'roles', label: '角色', minWidth: 120, render: user => user.is_root ? '根管理员' : user.roles.length ? user.roles.map(role => adminRolesForDisplay[role as AdminRole] ?? role).join('、') : '—' },
          { key: 'joined', label: '加入时间', minWidth: 170, render: user => formatDateTime(user.joined_at) },
          { key: 'actions', label: '操作', minWidth: 180, render: user => <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}><Button size="small" appearance="subtle" onClick={() => setDetail(user)}>详情</Button>{user.is_root || user.status === 'closed' ? <Text size={200} className={styles.muted}>不可操作</Text> : <Button size="small" appearance="secondary" disabled={busyId === user.account_id} icon={busyId === user.account_id ? <Spinner size="tiny" /> : null} onClick={() => void changeStatus(user, user.status === 'active' ? 'suspended' : 'active')}>{user.status === 'active' ? '停用' : '恢复'}</Button>}</div> },
        ]} /> : null}
      <div className={styles.pager}>
        <Button size="small" appearance="secondary" disabled={offset === 0}
          onClick={() => { const next = Math.max(0, offset - pageSize); setOffset(next); void load(query, next); }}>上一页</Button>
        <Text size={200} className={styles.muted}>{offset + 1}–{Math.min(offset + pageSize, total)} / {total}</Text>
        <Button size="small" appearance="secondary" disabled={offset + pageSize >= total}
          onClick={() => { const next = offset + pageSize; setOffset(next); void load(query, next); }}>下一页</Button>
      </div>
      {token.dialog}
      <UserDetailDialog user={detail} onClose={() => setDetail(null)} busy={busyId === detail?.account_id}
        statusLabels={userStatusLabels} formatDateTime={formatDateTime}
        manageDevices={(actor.is_root||can(actor.role,'users.devices'))&&(!detail?.is_root||actor.is_root)}
        onRevoke={async(user,login)=>{
          setBusyId(user.account_id);
          try{
            const proof=await token.ask('user.device.revoke',login);
            if(proof)await adminApi.revokeDevice(user.account_id,login,proof);
          }catch(error){toast.error('退出设备失败',errorText(error));}
          finally{setBusyId('');}
        }}
        onChangeStatus={(user, status) => { void changeStatus(user, status); }}
        onSaveProfile={async (user, patch) => {
          setBusyId(user.account_id);
          try {
            const actionToken = await token.ask('user.profile.update', user.account_id);
            if (!actionToken) return;
            await adminApi.updateUserProfile(user.account_id, { ...patch, action_token: actionToken });
            const result = await adminApi.users(query, pageSize, offset);
            setRows(result.users);
            setTotal(result.total);
            setDetail(result.users.find(row => row.account_id === user.account_id) ?? null);
            toast.success('账号资料已保存');
          } catch (failure) { toast.error('账号资料保存失败', errorText(failure)); throw failure; }
          finally { setBusyId(''); }
        }} />
    </div>
  );
}

export function InvitationsPage({ actor }: { actor: AdminActor }) {
  const styles = useStyles();
  const [rows, setRows] = useState<InvitationRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [maxUses, setMaxUses] = useState('1');
  const [lifetime, setLifetime] = useState('168');
  const [created, setCreated] = useState<{ code: string; expires_at: number } | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const token = useActionToken();
  const toast = useAppToast();
  const canWrite = actor.is_root || actor.role === 'admin' || actor.role === 'superadmin';

  const load = useCallback(async (nextOffset: number) => {
    setPhase('loading');
    try {
      const result = await adminApi.invitations(pageSize, nextOffset);
      setRows(result.invitations);
      setTotal(result.total);
      setPhase('ready');
    } catch (failure) {
      setError(errorText(failure));
      setPhase('error');
    }
  }, []);

  useEffect(() => { void load(0); }, [load]);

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
      await load(0);
      setOffset(0);
    } catch (failure) { toast.error('邀请码创建失败', errorText(failure)); }
    finally { setBusy(false); }
  };

  const revoke = async (invitation: InvitationRow) => {
    try {
      const actionToken = await token.ask('invitation.revoke', invitation.invitation_id);
      if (!actionToken) return;
      await adminApi.revokeInvitation(invitation.invitation_id, actionToken);
      await load(offset);
    } catch (failure) { toast.error('邀请码撤销失败', errorText(failure)); }
  };

  const status = (invitation: InvitationRow): { label: string; color: 'success' | 'danger' | 'warning' } => {
    if (invitation.revoked_at) return { label: '已撤销', color: 'danger' };
    if (invitation.expires_at !== null && invitation.expires_at <= Date.now()) return { label: '已过期', color: 'warning' };
    if (invitation.used_count >= invitation.max_uses) return { label: '已用尽', color: 'warning' };
    return { label: '有效', color: 'success' };
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <Text size={200} className={styles.muted}>库中只保存摘要，明文仅在创建时返回一次</Text>
      </div>
      {canWrite ? (
        <section className={styles.section}>
          <div className={styles.formRow}>
            <Input className={styles.toolbarInput} type="number" aria-label="可用次数" value={maxUses} min={1} max={100}
              contentBefore={<Text size={200} className={styles.muted}>可用次数</Text>}
              onChange={(_, data) => setMaxUses(data.value)} />
            <Input className={styles.toolbarInput} type="number" aria-label="有效期（小时）" value={lifetime} min={1} max={8760}
              contentBefore={<Text size={200} className={styles.muted}>有效期</Text>}
              contentAfter={<Text size={200} className={styles.muted}>小时</Text>}
              onChange={(_, data) => setLifetime(data.value)} />
            <Button appearance="primary" disabled={busy} onClick={() => void create()}
              icon={busy ? <Spinner size="tiny"/> : null}>{busy ? '创建中…' : '创建邀请码'}</Button>
          </div>
          <Text size={100} className={styles.muted}>可用次数 1–100 次；有效期 1–8760 小时，默认 168（7 天）</Text>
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
        </section>
      ) : <Text size={200} className={styles.muted}>当前角色只能查看邀请码。</Text>}

      {phase === 'loading' ? <LoadingState label="正在加载邀请码" /> : null}
      {phase === 'error' ? <ErrorState message={error} onRetry={() => void load(offset)} /> : null}
      {phase === 'ready' && rows.length === 0 ? <EmptyState title="暂无邀请码" description="创建邀请码后才能注册新账号" /> : null}
      {rows.length > 0 ? <AdminDataTable items={rows} getRowId={row => row.invitation_id} ariaLabel="邀请码列表" minWidth={680}
        columns={[
          { key: 'status', label: '状态', minWidth: 90, render: invitation => { const view = status(invitation); return <Badge size="small" appearance="tint" color={view.color}>{view.label}</Badge>; } },
          { key: 'uses', label: '使用', minWidth: 90, render: invitation => invitation.used_count + ' / ' + invitation.max_uses },
          { key: 'expires', label: '有效期至', minWidth: 170, render: invitation => invitation.expires_at ? formatDateTime(invitation.expires_at) : '长期' },
          { key: 'created', label: '创建时间', minWidth: 170, render: invitation => formatDateTime(invitation.created_at) },
          { key: 'actions', label: '操作', minWidth: 100, render: invitation => canWrite && !invitation.revoked_at
            ? <Button size="small" appearance="secondary" onClick={() => void revoke(invitation)}>撤销</Button>
            : <Text size={200} className={styles.muted}>—</Text> },
        ]} /> : null}
      <div className={styles.pager}>
        <Button size="small" appearance="secondary" disabled={offset === 0}
          onClick={() => { const next = Math.max(0, offset - pageSize); setOffset(next); void load(next); }}>上一页</Button>
        <Text size={200} className={styles.muted}>{offset + 1}–{Math.min(offset + pageSize, total)} / {total}</Text>
        <Button size="small" appearance="secondary" disabled={offset + pageSize >= total}
          onClick={() => { const next = offset + pageSize; setOffset(next); void load(next); }}>下一页</Button>
      </div>
      {token.dialog}
    </div>
  );
}

export function GrantsPage({ actor }: { actor: AdminActor }) {
  const styles = useStyles();
  const [rows, setRows] = useState<GrantRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [form, setForm] = useState<{ username: string; role: AdminRole; days: string }>({ username: '', role: 'viewer', days: '0' });
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [transfer, setTransfer] = useState({ target: '', confirmation: '' });
  const token = useActionToken();
  const toast = useAppToast();
  const canWrite = actor.is_root || actor.role === 'superadmin';

  const load = useCallback(async (nextOffset: number) => {
    setPhase('loading');
    try {
      const result = await adminApi.grants(pageSize, nextOffset);
      setRows(result.grants);
      setTotal(result.total);
      setPhase('ready');
    } catch (failure) {
      setError(errorText(failure));
      setPhase('error');
    }
  }, []);

  useEffect(() => { void load(0); }, [load]);

  const grant = async () => {
    setProblem('');
    const days = Number(form.days);
    if (!form.username.trim()) { setProblem('请输入用户名'); return; }
    if (!Number.isFinite(days) || days < 0 || days > 365) { setProblem('有效期需在 0–365 天之间，0 表示长期'); return; }
    setBusy(true);
    try {
      const actionToken = await token.ask('grant.create', null);
      if (!actionToken) return;
      await adminApi.createGrant({
        username: form.username.trim().toLowerCase(), role: form.role, expires_in_days: days, action_token: actionToken,
      });
      setForm(previous => ({ ...previous, username: '' }));
      await load(offset);
      toast.success('角色已授予');
    } catch (failure) { toast.error('授权失败', errorText(failure)); }
    finally { setBusy(false); }
  };

  const revoke = async (row: GrantRow) => {
    try {
      const actionToken = await token.ask('grant.revoke', row.grant_id);
      if (!actionToken) return;
      await adminApi.revokeGrant(row.grant_id, actionToken);
      await load(offset);
    } catch (failure) { toast.error('撤销授权失败', errorText(failure)); }
  };

  const moveRoot = async () => {
    try {
      const actionToken = await token.ask('root.transfer', null);
      if (!actionToken) return;
      await adminApi.transferRoot({
        target_username: transfer.target.trim().toLowerCase(), confirmation: transfer.confirmation, action_token: actionToken,
      });
      setTransfer({ target: '', confirmation: '' });
      window.location.reload();
    } catch (failure) { toast.error('根身份转移失败', errorText(failure)); }
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <Text size={200} className={styles.muted}>角色来自授权表；撤销只删除授权，不影响账号本身</Text>
      </div>
      {canWrite ? (
        <section className={styles.section}>
          <div className={styles.formRow}>
            <Input className={styles.toolbarInput} aria-label="用户名" placeholder="用户名" value={form.username}
              onChange={(_, data) => setForm(previous => ({ ...previous, username: data.value }))} />
            <ChoiceMenu value={form.role}
              options={(Object.keys(adminRolesForDisplay) as AdminRole[]).map(value => ({ value, label: adminRolesForDisplay[value] }))}
              onChange={role => setForm(previous => ({ ...previous, role }))} />
            <Input className={styles.toolbarInput} type="number" aria-label="有效期（天，0 为长期）" value={form.days} min={0} max={365}
              contentBefore={<Text size={200} className={styles.muted}>有效期</Text>}
              contentAfter={<Text size={200} className={styles.muted}>天</Text>}
              onChange={(_, data) => setForm(previous => ({ ...previous, days: data.value }))} />
            <Button appearance="primary" disabled={busy} onClick={() => void grant()}
              icon={busy ? <Spinner size="tiny" /> : null}>{busy ? '授予中…' : '授予角色'}</Button>
          </div>
          <FormError message={problem} />
        </section>
      ) : <Text size={200} className={styles.muted}>当前角色只能查看授权。</Text>}

      {phase === 'loading' ? <LoadingState label="正在加载授权" /> : null}
      {phase === 'error' ? <ErrorState message={error} onRetry={() => void load(offset)} /> : null}
      {phase === 'ready' && rows.length === 0 ? <EmptyState title="暂无授权" description="除根管理员外，所有管理权限都来自这里" /> : null}
      {rows.length > 0 ? <AdminDataTable items={rows} getRowId={row => row.grant_id} ariaLabel="授权列表" minWidth={680}
        columns={[
          { key: 'username', label: '用户名', minWidth: 140, render: row => row.username },
          { key: 'role', label: '角色', minWidth: 120, render: row => adminRolesForDisplay[row.role as AdminRole] ?? row.role },
          { key: 'granted', label: '授予时间', minWidth: 170, render: row => formatDateTime(row.granted_at) },
          { key: 'expires', label: '到期', minWidth: 160, render: row => row.expires_at ? formatDateTime(row.expires_at) : '长期' },
          { key: 'actions', label: '操作', minWidth: 100, render: row => canWrite ? <Button size="small" appearance="secondary" onClick={() => void revoke(row)}>撤销</Button> : <Text size={200} className={styles.muted}>—</Text> },
        ]} /> : null}
      <div className={styles.pager}>
        <Button size="small" appearance="secondary" disabled={offset === 0}
          onClick={() => { const next = Math.max(0, offset - pageSize); setOffset(next); void load(next); }}>上一页</Button>
        <Text size={200} className={styles.muted}>{offset + 1}–{Math.min(offset + pageSize, total)} / {total}</Text>
        <Button size="small" appearance="secondary" disabled={offset + pageSize >= total}
          onClick={() => { const next = offset + pageSize; setOffset(next); void load(next); }}>下一页</Button>
      </div>

      {actor.is_root ? (
        <section className={styles.section}>
          <Text weight="semibold" size={400}>转移根身份</Text>
          <Text size={200} className={styles.muted}>
            转移后原根立即失去根权限且其管理会话被撤销，新根获得全部权限。此操作需要再认证并输入确认词 TRANSFER。
          </Text>
          <div className={styles.formRow}>
            <Field label="目标用户名" className={styles.field}>
              <Input value={transfer.target} onChange={(_, data) => setTransfer(previous => ({ ...previous, target: data.value }))} />
            </Field>
            <Field label="确认词" className={styles.field}>
              <Input value={transfer.confirmation} onChange={(_, data) => setTransfer(previous => ({ ...previous, confirmation: data.value }))} placeholder="TRANSFER" />
            </Field>
            <Button appearance="secondary" onClick={() => void moveRoot()}>转移根身份</Button>
          </div>
        </section>
      ) : null}
      {token.dialog}
    </div>
  );
}

export function AuditPage({ actor }: { actor: AdminActor }) {
  const styles = useStyles();
  const [rows, setRows] = useState<AuditEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [action, setAction] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [exportProgress, setExportProgress] = useState(0);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const toast = useAppToast();

  const load = useCallback(async (nextOffset: number, nextAction: string) => {
    setPhase('loading');
    try {
      const from = fromDate ? new Date(fromDate + 'T00:00:00').getTime() : undefined;
      const to = toDate ? new Date(toDate + 'T00:00:00').getTime() + 24 * 60 * 60 * 1000 : undefined;
      const result = await adminApi.audit({ limit: 30, offset: nextOffset, ...(nextAction ? { action: nextAction } : {}), ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) });
      setRows(result.events);
      setTotal(result.total);
      setPhase('ready');
    } catch (failure) {
      setError(errorText(failure));
      setPhase('error');
    }
  }, [fromDate, toDate]);

  useEffect(() => { void load(0, ''); }, [load]);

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
      await load(offset, action);
      toast.success('审计导出完成', blob.size + ' 字节');
    } catch (failure) { toast.error('审计导出失败', errorText(failure)); }
    finally { setExporting(false); }
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <Button appearance="secondary" disabled={exporting} onClick={() => void exportAudit()}
          icon={exporting ? <Spinner size="tiny" /> : null}>{exporting ? '正在导出…' : '导出近 7 天（NDJSON）'}</Button>
      </div>
      {exporting ? <ProgressBar value={exportProgress / 100} aria-label="审计导出进度" /> : null}
      <div className={styles.filterRow}>
        <Input className={styles.toolbarInput} type="date" aria-label="开始日期" value={fromDate}
          contentBefore={<Text size={200} className={styles.muted}>开始</Text>}
          onChange={(_, data) => setFromDate(data.value)} />
        <Input className={styles.toolbarInput} type="date" aria-label="结束日期" value={toDate}
          contentBefore={<Text size={200} className={styles.muted}>结束</Text>}
          onChange={(_, data) => setToDate(data.value)} />
        <ChoiceMenu value={action} selectedLabel={action ? auditActionLabel(action) : '全部操作'}
          options={[{ value: '', label: '全部操作' }, ...adminAuditActions.map(value => ({ value, label: auditActionLabel(value) + '（' + value + '）' }))]}
          onChange={next => setAction(next)} />
        <Button appearance="secondary" onClick={() => { setOffset(0); void load(0, action); }}>筛选</Button>
        <Text size={200} className={styles.muted}>共 {total} 条 · 导出字段为白名单，不含消息正文与密钥</Text>
      </div>
      {phase === 'loading' ? <LoadingState label="正在加载审计" /> : null}
      {phase === 'error' ? <ErrorState message={error} onRetry={() => void load(offset, action)} /> : null}
      {phase === 'ready' && rows.length === 0 ? <EmptyState title="暂无审计记录" description="管理写操作与认证事件会出现在这里" /> : null}
      {rows.length > 0 ? <AdminDataTable items={rows} getRowId={event => event.event_id} ariaLabel="审计事件" minWidth={820}
        columns={[
          { key: 'time', label: '时间', minWidth: 165, render: event => formatDateTime(event.occurred_at) },
          { key: 'action', label: '操作', minWidth: 220, render: event => <div>{auditActionLabel(event.action)}<Text size={100} className={styles.muted}>{event.action}</Text>{Object.keys(event.metadata).length ? <Text size={100} className={styles.muted}>{Object.entries(event.metadata).map(([key, value]) => key + '=' + value).join(' · ')}</Text> : null}</div> },
          { key: 'actor', label: '操作者', minWidth: 130, render: event => event.actor_username ?? '—' },
          { key: 'target', label: '对象', minWidth: 130, render: event => event.target_type + (event.target_id ? ' · ' + event.target_id.slice(0, 8) : '') },
          { key: 'outcome', label: '结果', minWidth: 80, render: event => <Badge size="small" appearance="tint" color={event.outcome === 'success' ? 'success' : event.outcome === 'denied' ? 'warning' : 'danger'}>{event.outcome === 'success' ? '成功' : event.outcome === 'denied' ? '拒绝' : '失败'}</Badge> },
        ]} /> : null}
      <div className={styles.pager}>
        <Button size="small" appearance="secondary" disabled={offset === 0}
          onClick={() => { const next = Math.max(0, offset - 30); setOffset(next); void load(next, action); }}>上一页</Button>
        <Text size={200} className={styles.muted}>{offset + 1}–{Math.min(offset + 30, total)} / {total}</Text>
        <Button size="small" appearance="secondary" disabled={offset + 30 >= total}
          onClick={() => { const next = offset + 30; setOffset(next); void load(next, action); }}>下一页</Button>
      </div>
      {actor.role ? null : <Text size={200} className={styles.muted}>只读角色仅能查看审计。</Text>}
    </div>
  );
}
