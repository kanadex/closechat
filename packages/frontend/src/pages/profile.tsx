/*
 * Public profile route and compact profile dialog share the server's visibility projection.
 * Username is the stable identity in the path; omitted fields stay omitted, while actions
 * follow the authenticated relationship returned by the profile endpoint.
 */
import { useEffect, useState } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  MenuItem, MenuList, MenuPopover, MenuTrigger, Text, makeStyles, tokens,
} from '@fluentui/react-components';
import { matchRoute, useDocumentTitle, navigate } from '../router.tsx';
import { api, describeError, type ProfileView } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { friendsStore, setFriends, upsertConversation, useStore } from '../stores.ts';
import { currentDeviceKey, openConversation, openFriends, openProfileView, openRequests } from '../secure-projection.ts';
import { AppDialog, AppMenu } from '../surface-motion.tsx';
import { AvatarView, ErrorState, LoadingState, PresenceBadge } from '../ui.tsx';

const useStyles = makeStyles({
  page: { flexGrow: 1, minHeight: 0, overflowY: 'auto', padding: '24px 16px' },
  shell: { maxWidth: '960px', marginInline: 'auto', border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge, overflow: 'hidden' },
  header: { display: 'flex', alignItems: 'center', gap: '20px', padding: '24px', backgroundColor: tokens.colorNeutralBackground2, borderBottom: '1px solid ' + tokens.colorNeutralStroke2 },
  avatar: { width: '96px', height: '96px', flexShrink: 0 },
  identity: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0, overflowWrap: 'anywhere' },
  handle: { color: tokens.colorNeutralForeground3 },
  body: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 240px', gap: '24px', padding: '24px', '@media (max-width: 600px)': { gridTemplateColumns: '1fr', padding: '16px 12px' } },
  details: { display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 },
  detail: { display: 'flex', flexDirection: 'column', gap: '4px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' },
  label: { color: tokens.colorNeutralForeground3 },
  actions: { display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '8px' },
});

import { profileHref, profileUsername } from '../route-path.ts';
export { profileHref, profileUsername };

function useProfile(username: string, card: boolean, authenticated: boolean) {
  const [result, setResult] = useState<{ profile?: ProfileView; error?: string }>({});
  const [revision, retry] = useState(0);
  const friends = useStore(friendsStore);
  const isFriend = friends.friends.some(friend => friend.username.toLowerCase() === username.toLowerCase());
  const incoming = friends.requests.some(request => request.username.toLowerCase() === username.toLowerCase());
  useEffect(() => {
    let active = true;
    setResult({});
    const key = currentDeviceKey();
    if (!key) return;
    void api.profileOf(username, card).then(wire => openProfileView(key, wire)).then(profile => {
      if (active) setResult({ profile });
    }).catch(error => {
      if (active) setResult({ error: describeError(error) });
    });
    return () => { active = false; };
  }, [username, card, authenticated, revision, isFriend, incoming]);
  return { ...result, loading: !result.profile && !result.error, retry: () => retry(value => value + 1) };
}

function ProfileActions({ profile, refresh, onClose }: { profile: ProfileView; refresh: () => void; onClose?: () => void }) {
  const [relationship, setRelationship] = useState(profile.relationship);
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();
  useEffect(() => { setRelationship(profile.relationship); }, [profile.relationship]);

  async function act(action: 'request' | 'accept' | 'reject' | 'remove' | 'message') {
    if (busy) return;
    setBusy(true);
    try {
      if (action === 'message') {
        const opened = await api.openConversation(profile.username);
        const key = currentDeviceKey();
        if (opened.conversation && key) upsertConversation(await openConversation(key, opened.conversation));
        onClose?.();
        navigate('/messages/' + opened.conversation_id);
        return;
      }
      const result = await api.friendAction(action, profile.username);
      setRelationship(result.status === 'accepted' ? 'friend' : result.status === 'pending_out' ? 'pending_out' : 'available');
      const [friends, requests] = await Promise.all([api.friends(), api.requests()]);
      const key = currentDeviceKey();
      if (key) setFriends(await openFriends(key, friends.friends), await openRequests(key, requests.requests));
      refresh();
    } catch (error) { toast.error('好友操作失败', error); }
    finally { setBusy(false); }
  }

  return <>
    {relationship === 'guest' ? <Button appearance="primary" onClick={() => navigate('/login?next=' + encodeURIComponent(profileHref(profile.username)))}>登录后添加好友</Button> : null}
    {relationship === 'self' ? <Button onClick={() => { onClose?.(); navigate('/settings/profile'); }}>编辑资料与隐私</Button> : null}
    {relationship === 'available' ? <Button appearance="primary" disabled={busy} onClick={() => void act('request')}>添加好友</Button> : null}
    {relationship === 'pending_in' ? <>
      <Button appearance="primary" disabled={busy} onClick={() => void act('accept')}>接受好友请求</Button>
      <Button disabled={busy} onClick={() => void act('reject')}>拒绝</Button>
    </> : null}
    {relationship === 'pending_out' ? <Text role="status">已发送好友请求</Text> : null}
    {relationship === 'friend' ? <>
      <Button appearance="primary" disabled={busy} onClick={() => void act('message')}>发消息</Button>
      <AppMenu>
        <MenuTrigger disableButtonEnhancement>
          <Button appearance="secondary" disabled={busy} aria-label="好友操作">更多</Button>
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem onClick={() => navigate('/messages')}>打开消息列表</MenuItem>
            <MenuItem onClick={() => void act('remove')}>删除好友</MenuItem>
          </MenuList>
        </MenuPopover>
      </AppMenu>
    </> : null}
  </>;
}

function ProfileDetails({ profile }: { profile: ProfileView }) {
  const styles = useStyles();
  return <div className={styles.details}>
    {profile.bio !== undefined ? <div className={styles.detail}><Text size={200} className={styles.label}>简介</Text><Text>{profile.bio || '暂无简介'}</Text></div> : null}
    {profile.joinedAt !== undefined ? <div className={styles.detail}><Text size={200} className={styles.label}>加入时间</Text><Text>{new Date(profile.joinedAt).toLocaleDateString()}</Text></div> : null}
  </div>;
}

export function ProfilePage({ username, authenticated }: { username: string; authenticated: boolean }) {
  const styles = useStyles();
  const { profile, loading, error, retry } = useProfile(username, false, authenticated);
  useDocumentTitle(profile?.username ? '@' + profile.username : '个人主页');
  if (loading) return <div className={styles.page}><LoadingState label="正在加载个人主页" /></div>;
  if (!profile) return <div className={styles.page}><ErrorState message={error || '个人主页不可访问'} onRetry={retry} /></div>;
  return <div className={styles.page}>
    <article className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.avatar}><AvatarView name={profile.nickname ?? profile.username} src={profile.avatar} size={96} /></div>
        <div className={styles.identity}>
          <Text as="h1" size={600} weight="semibold">{profile.nickname ?? profile.username}</Text>
          <Text size={300} className={styles.handle}>@{profile.username}</Text>
          {profile.relationship === 'friend' && profile.presence ? <PresenceBadge presence={profile.presence} /> : null}
        </div>
      </header>
      <div className={styles.body}>
        <ProfileDetails profile={profile} />
        <div className={styles.actions}><ProfileActions profile={profile} refresh={retry} /></div>
      </div>
    </article>
  </div>;
}

export function ProfileDialog({ username, onClose }: { username: string; onClose: () => void }) {
  const styles = useStyles();
  const { profile, loading, error, retry } = useProfile(username, true, true);
  // Unmount only after the exit motion finishes; closing early is what made the dialog
  // disappear without an animation.
  const [open, setOpen] = useState(true);
  return <AppDialog open={open} onExited={onClose} onOpenChange={(_, data) => { if (!data.open) setOpen(false); }}>
    <DialogSurface>
      <DialogBody>
        <DialogTitle>{profile ? '@' + profile.username : '个人资料'}</DialogTitle>
        <DialogContent>
          {loading ? <LoadingState label="正在加载资料" /> : null}
          {!loading && !profile ? <ErrorState message={error || '资料不可访问'} onRetry={retry} /> : null}
          {profile ? <>
            <div className={styles.header}>
              <AvatarView name={profile.nickname ?? profile.username} src={profile.avatar} size={56} />
              <div className={styles.identity}>
                {profile.nickname !== undefined && profile.nickname !== profile.username ? <Text weight="semibold">{profile.nickname}</Text> : null}
                <Text size={200} className={styles.handle}>@{profile.username}</Text>
                {profile.relationship === 'friend' && profile.presence ? <PresenceBadge presence={profile.presence} /> : null}
              </div>
            </div>
            <ProfileDetails profile={profile} />
            <div className={styles.actions}><ProfileActions profile={profile} refresh={retry} onClose={onClose} /></div>
          </> : null}
        </DialogContent>
        <DialogActions>
          <Button appearance="secondary" onClick={onClose}>关闭</Button>
          {profile?.homepageAvailable ? <Button appearance="secondary" onClick={() => { onClose(); navigate(profileHref(profile.username)); }}>打开个人主页</Button> : null}
        </DialogActions>
      </DialogBody>
    </DialogSurface>
  </AppDialog>;
}