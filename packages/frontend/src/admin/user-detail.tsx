/*
 * Account detail and profile editor for the admin console. The avatar is selected locally,
 * validated by size and MIME before preview, then the server decodes and normalizes it.
 * Writes are delegated to the parent so permission, reauthentication and toast handling
 * stay in the existing page flow.
 */
import { useEffect, useRef, useState } from 'react';
import { Avatar, Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Tab, TabList, Text } from '@fluentui/react-components';
import { DismissRegular, ImageAddRegular } from '@fluentui/react-icons';
import type { AdminUserRow } from './admin-api.ts';

export function UserDetailDialog({ user, onClose, busy, onChangeStatus, onSaveProfile, statusLabels, formatDateTime }: {
  user: AdminUserRow | null;
  onClose: () => void;
  busy: boolean;
  onChangeStatus: (user: AdminUserRow, status: 'active' | 'suspended') => void;
  onSaveProfile: (user: AdminUserRow, patch: { nickname: string; avatar: string | null }) => Promise<void>;
  statusLabels: Record<string, string>;
  formatDateTime: (value: number) => string;
}) {
  const [tab, setTab] = useState<'profile' | 'status' | 'roles'>('profile');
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
      await onSaveProfile(user, { nickname: value, avatar: avatarChanged ? avatar : user.avatar });
      setAvatarChanged(false);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : '保存失败');
    }
  };
  return (
    <Dialog open onOpenChange={(_, data) => { if (!data.open) onClose(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{user.username}</DialogTitle>
          <DialogContent>
            <TabList selectedValue={tab} onTabSelect={(_, data) => setTab(data.value as 'profile' | 'status' | 'roles')}>
              <Tab value="profile">资料</Tab>
              <Tab value="status">状态</Tab>
              <Tab value="roles">角色</Tab>
            </TabList>
            {tab === 'profile' ? <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', paddingTop: '12px', minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                <Avatar name={name} size={64} {...(avatar ? { image: { src: avatar } } : { initials: name.slice(0, 2).toUpperCase() })} />
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <input ref={fileRef} hidden type="file" accept="image/png,image/jpeg,image/webp"
                    onChange={event => { const file = event.currentTarget.files?.[0]; if (file) readFile(file); event.currentTarget.value = ''; }} />
                  <Button appearance="secondary" icon={<ImageAddRegular />} onClick={() => fileRef.current?.click()}>更换头像</Button>
                  {avatar ? <Button appearance="subtle" icon={<DismissRegular />} onClick={() => { setAvatar(null); setAvatarChanged(true); }}>移除头像</Button> : null}
                </div>
              </div>
              <Field label="用户名" hint="用户名不可修改">
                <Input value={user.username} readOnly />
              </Field>
              <Field label="昵称" hint="最多 48 个字符">
                <Input value={nickname} maxLength={48} onChange={(_, data) => setNickname(data.value)} />
              </Field>
              <Text size={200}>{'加入时间 ' + formatDateTime(user.joined_at)}</Text>
              {problem ? <Text role="alert" size={200} style={{ color: 'var(--colorPaletteRedForeground1)' }}>{problem}</Text> : null}
              <div><Button appearance="primary" disabled={busy} onClick={() => void save()}>保存资料</Button></div>
            </div> : null}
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
            {tab === 'status' && user.status !== 'closed' && !user.is_root ? <Button appearance="secondary" disabled={busy}
              onClick={() => onChangeStatus(user, user.status === 'active' ? 'suspended' : 'active')}>
              {user.status === 'active' ? '停用账号' : '恢复账号'}
            </Button> : null}
            <Button appearance="secondary" onClick={onClose}>关闭</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
