/*
 * Friend list, incoming requests and exact-username discovery. This page shares no
 * store or component with the message list; presence updates arrive as socket frames
 * and only touch the rows they describe.
 */
import { AppDialog, AppMenu } from '../surface-motion.tsx';
import { useCallback, useEffect, useState } from 'react';
import {
  Badge, Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  Field, Input, MenuItem, MenuList, MenuPopover, MenuTrigger, Spinner, Text, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { ProfileDialog } from './profile.tsx';
import { api, describeError, type Friend, type ProfileView } from '../api.ts';
import { currentDeviceKey, openAvatar, openConversation, openFriend, openFriendRequest, openFriends, openRequests } from '../secure-projection.ts';
import { useAppToast } from '../feedback.tsx';
import { friendsStore, upsertConversation, useStore } from '../stores.ts';
import { navigate, useRouteScroll } from '../router.tsx';
import { formatListTime } from '../format.ts';
import { useCalendarClock } from '../calendar-clock.ts';
import {
  AvatarView, ConfirmDialog, EmptyState, ErrorState, LoadingState, PageHeader, PresenceBadge,
} from '../ui.tsx';

const useStyles = makeStyles({
  body: { flexGrow: 1, minHeight: 0, overflowY: 'auto' },
  row: {
    display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px',
    borderBottom: '1px solid ' + tokens.colorNeutralStroke3, minWidth: 0,
  },
  rowMain: { display: 'flex', flexDirection: 'column', minWidth: 0, flexGrow: 1, gap: '2px' },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  sectionTitle: { padding: '12px 16px 4px', color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  requestRow: { display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 14px', borderBottom: '1px solid ' + tokens.colorNeutralStroke3 },
  actions: { display: 'flex', gap: '6px', flexShrink: 0 },
  profileGrid: { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 },
  keyValue: { display: 'flex', gap: '8px', minWidth: 0 },
  key: { color: tokens.colorNeutralForeground3, minWidth: '64px', flexShrink: 0 },
  value: { overflowWrap: 'anywhere', minWidth: 0 },
});

type Lookup = { username: string; avatar: string | null; relationship: 'available' | 'friend' | 'pending' | 'self' };

const relationshipLabel: Record<Lookup['relationship'], string> = {
  available: '可以添加', friend: '已是好友', pending: '已发送请求', self: '这是你自己',
};

export function FriendsPage({ add = false }: { add?: boolean }) {
  const styles = useStyles();
  const now = useCalendarClock();
  const state = useStore(friendsStore);
  const scroll = useRouteScroll({ anchor: 'data-friend', ready: state.phase === 'ready' });
  const [addOpen, setAddOpen] = useState(add);
  useEffect(() => {
    if (add && !addOpen) navigate('/friends', { replace: true });
  }, [add, addOpen]);
  const [query, setQuery] = useState('');
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [lookupProblem, setLookupProblem] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [profile, setProfile] = useState<string | null>(null);
  const toast = useAppToast();
  const [removing, setRemoving] = useState<Friend | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const load = useCallback(async () => {
    friendsStore.set({ ...friendsStore.get(), phase: 'loading', error: '' });
    try {
      const [friends, requests] = await Promise.all([api.friends(), api.requests()]);
      const key = currentDeviceKey();
      if (!key) throw new Error('设备密钥尚未建立');
      friendsStore.set({ phase: 'ready', friends: await openFriends(key, friends.friends), requests: await openRequests(key, requests.requests), error: '' });
    } catch (error) {
      friendsStore.set({ ...friendsStore.get(), phase: 'error', error: describeError(error) });
    }
  }, []);

  useEffect(() => { if (state.phase === 'idle') void load(); }, [load, state.phase]);

  const runLookup = async () => {
    const username = query.trim().toLowerCase();
    setLookup(null);
    if (!username) { setLookupProblem('请输入用户名'); return; }
    setLookupBusy(true);
    setLookupProblem('');
    try {
      const result = await api.lookup(username);
      const key = currentDeviceKey();
      if (!result.result) setLookupProblem('没有找到可添加的账号');
      else if (!key) setLookupProblem('设备密钥尚未建立');
      else setLookup({ ...result.result, avatar: await openAvatar(key, result.result.avatar) } as ProfileView & { relationship: 'available' | 'friend' | 'pending' });
    } catch (error) { setLookupProblem(describeError(error)); }
    finally { setLookupBusy(false); }
  };

  const sendRequest = async () => {
    if (!lookup) return;
    try {
      await api.friendAction('request', lookup.username);
      toast.success('好友请求已发送');
      setLookup({ ...lookup, relationship: 'pending' });
    } catch (error) { toast.error('好友请求发送失败', error); }
  };

  const respond = async (username: string, action: 'accept' | 'reject') => {
    try {
      await api.friendAction(action, username);
      await load();
      toast.success(action === 'accept' ? '已接受好友请求' : '已拒绝好友请求');
    } catch (error) { toast.error(action === 'accept' ? '接受请求失败' : '拒绝请求失败', error); }
  };

  const remove = async (friend: Friend) => {
    setRemoveBusy(true);
    try {
      await api.friendAction('remove', friend.username);
      setRemoving(null);
      await load();
    } catch (error) {
      toast.error('删除好友失败', error);
      setRemoving(null);
    } finally { setRemoveBusy(false); }
  };

  const startChat = async (username: string) => {
    try {
      const opened = await api.openConversation(username);
      const key = currentDeviceKey();
      if (opened.conversation && key) upsertConversation(await openConversation(key, opened.conversation));
      navigate('/messages/' + opened.conversation_id + '?from=friends');
    } catch (error) { toast.error('无法打开会话', error); }
  };

  return (
    <>
      <PageHeader
        title="好友"
        subtitle={state.phase === 'ready' ? state.friends.length + ' 位联系人' : undefined}
        actions={<>
          {state.requests.length > 0 ? <Badge appearance="filled" color="danger">{state.requests.length} 个待处理</Badge> : null}
          <Button appearance="primary" size="small" onClick={() => {
            setAddOpen(true); setQuery(''); setLookup(null); setLookupProblem('');
          }}>添加好友</Button>
        </>}
      />
      <div ref={scroll} className={styles.body} data-friends-list="">
        {state.phase === 'idle' || state.phase === 'loading' ? <LoadingState label="正在加载好友" /> : null}
        {state.phase === 'error' ? <ErrorState message={state.error || '好友列表加载失败'} onRetry={() => void load()} /> : null}

        {state.requests.length > 0 ? (
          <section aria-label="好友请求">
            <div className={styles.sectionTitle}>好友请求</div>
            {state.requests.map(request => (
              <div key={request.account_id} className={styles.requestRow}>
                <AvatarView name={request.nickname || request.username} src={request.avatar} size={32} />
                <div className={styles.rowMain}>
                  <Text className={styles.ellipsis} weight="semibold">{request.username}</Text>
                  <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>
                    {formatListTime(request.requested_at, now)} 请求添加你为好友
                  </Text>
                </div>
                <div className={styles.actions}>
                  <Button size="small" appearance="primary" onClick={() => void respond(request.username, 'accept')}>接受</Button>
                  <Button size="small" appearance="secondary" onClick={() => void respond(request.username, 'reject')}>拒绝</Button>
                </div>
              </div>
            ))}
          </section>
        ) : null}

        {state.phase === 'ready' && state.friends.length === 0
          ? <EmptyState title="暂无好友" description="使用精确用户名搜索并发送好友请求" /> : null}

        {state.friends.map(friend => (
          <div key={friend.account_id} data-friend={friend.account_id} className={styles.row}>
            <AvatarView name={friend.nickname || friend.username} src={friend.avatar} size={40} />
            <div className={styles.rowMain}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                <Text weight="semibold" className={styles.ellipsis}>{friend.username}</Text>
                {friend.nickname && friend.nickname !== friend.username
                  ? <Text size={200} className={styles.ellipsis} style={{ color: tokens.colorNeutralForeground3 }}>{friend.nickname}</Text> : null}
              </span>
              <PresenceBadge presence={friend.presence} />
            </div>
            <div className={styles.actions}>
              <Button size="small" appearance="secondary" onClick={() => void startChat(friend.username)}>发消息</Button>
              <AppMenu>
                <MenuTrigger disableButtonEnhancement>
                  <Button size="small" appearance="secondary" aria-label={'更多操作：' + friend.username}>更多</Button>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    <MenuItem onClick={() => setProfile(friend.username)}>查看资料</MenuItem>
                    <MenuItem onClick={() => setRemoving(friend)}>删除好友</MenuItem>
                  </MenuList>
                </MenuPopover>
              </AppMenu>
            </div>
          </div>
        ))}
      </div>

      <AppDialog open={addOpen} onOpenChange={(_, data) => { if (!lookupBusy) setAddOpen(data.open); }}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>添加好友</DialogTitle>
            <DialogContent>
              <div className={styles.profileGrid}>
                <Field label="精确用户名" validationState={lookupProblem ? 'error' : 'none'} validationMessage={lookupProblem ?? null}
                  hint="只按完整用户名查找，不做模糊匹配">
                  <Input value={query} onChange={(_, data) => setQuery(data.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') void runLookup(); }} />
                </Field>
                <Button appearance="secondary" disabled={lookupBusy} onClick={() => void runLookup()}
                  icon={lookupBusy ? <Spinner size="tiny" /> : null}>{lookupBusy ? '查找中…' : '查找'}</Button>
                {lookup ? (
                  <div className={styles.row} style={{ border: 'none', padding: 0 }}>
                    <AvatarView name={lookup.username} src={lookup.avatar} size={40} />
                    <div className={styles.rowMain}>
                      <Text weight="semibold">{lookup.username}</Text>
                      <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>{relationshipLabel[lookup.relationship]}</Text>
                    </div>
                    {lookup.relationship === 'available'
                      ? <Button size="small" appearance="primary" onClick={() => void sendRequest()}>发送请求</Button> : null}
                  </div>
                ) : null}
              </div>
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setAddOpen(false)} disabled={lookupBusy}>关闭</Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </AppDialog>

      {profile ? <ProfileDialog key={profile} username={profile} onClose={() => setProfile(null)} /> : null}

      <ConfirmDialog
        open={removing !== null}
        options={{
          title: '删除好友',
          message: removing ? '删除后双方好友列表都会移除，会话与历史消息保留并标记为非好友。' : '',
          confirmLabel: '删除', danger: true, busy: removeBusy,
        }}
        onCancel={() => setRemoving(null)}
        onConfirm={() => { if (removing) void remove(removing); }}
      />
    </>
  );
}
