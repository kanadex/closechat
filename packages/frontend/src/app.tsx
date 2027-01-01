/*
 * Authentication gate, route table and the authenticated application shell. Boot
 * restores the session through the refresh cookie, then the socket connects and syncs
 * before any page shows live data.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { sessionStore, useStore, conversationsStore, friendsStore, incomingRequests, totalUnread } from './stores.ts';
import { api } from './api.ts';
import { appReady, reactMounted } from './telemetry.ts';
import { bootSession, signOut } from './session.ts';
import { SocketProvider } from './socket-context.tsx';
import { AppShell, ConfirmDialog, type Section } from './ui.tsx';
import { PageTransition, RouteProgress } from './motion.tsx';
import { matchRoute, navigate, tabResume, usePath } from './router.tsx';
import { LoginPage, RegisterPage } from './pages/auth.tsx';
import { OnboardingPage, hasFinishedOnboarding } from './pages/onboarding.tsx';
import { pluginSettingsTarget, searchRoute } from './route-path.ts';
import { MessagesPage } from './pages/messages.tsx';
import { FriendsPage, ClctNotices, DirectorySearch, directoryScope } from './pages/friends.tsx';
import { desktopLayout } from './ui-preferences/layout.ts';
import { invalidateImageReads } from './pages/chat-images.tsx';
import { attachPlugins } from './plugins/runtime.ts';
import { PluginConsent, PluginCenter, LogPanel } from './plugins/center.tsx';
import { PluginPrimaryPage, PluginSettingsEntry } from './plugins/surface.tsx';
import { SettingsPage } from './pages/settings.tsx';
import { QueuePage } from './pages/queue.tsx';
import { FilesPage } from './pages/files.tsx';
import { ProfileCardPage, ProfilePage, profileUsername } from './pages/profile.tsx';
import { BlockingErrorDialog, useAppToast } from './feedback.tsx';

const useStyles = makeStyles({
  boot: {
    minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px',
    backgroundColor: tokens.colorNeutralBackground3,
  },
});

function BootScreen({ label }: { label: string }) {
  const styles = useStyles();
  return (
    <div className={styles.boot}>
      <Spinner size="medium" />
      <Text size={300} style={{ color: tokens.colorNeutralForeground3 }}>{label}</Text>
    </div>
  );
}

/** Parses the query part so the sign-in page can prefill a registered username. */
function queryValue(search: string, key: string): string {
  const query = search.indexOf('?');
  return query < 0 ? '' : new URLSearchParams(search.slice(query + 1)).get(key) ?? '';
}

export function App() {
  const path = usePath();
  const [wide, setWide] = useState(() => matchMedia(desktopLayout).matches);
  useEffect(() => {
    const media = matchMedia(desktopLayout);
    const changed = () => setWide(media.matches);
    media.addEventListener('change',changed);
    return () => media.removeEventListener('change',changed);
  }, []);
  const overlay = wide ? directoryScope(path) : undefined;
  const background = overlay ? tabResume.read<string>('directory:origin') ?? '/friends' : path;
  const session = useStore(sessionStore);
  useEffect(() => {
    if (session.phase === 'authenticated' && session.identity) return attachPlugins(session.identity.account_id, api.plugins);
  },[session.phase, session.identity?.account_id]);
  // Keep the tab behind a desktop dialog as the last visited page.
  useEffect(() => tabResume.visit(session.phase === 'authenticated' ? session.identity?.session_id : undefined, background),
    [session.phase, session.identity, background]);
  const conversations = useStore(conversationsStore);
  const friends = useStore(friendsStore);
  const [projectionRevision, refreshProjection] = useState(0);
  useEffect(() => {
    const invalidate = () => {
      invalidateImageReads();
      refreshProjection(n => n + 1);
    };
    window.addEventListener('closechat:invalidate', invalidate);
    return () => window.removeEventListener('closechat:invalidate', invalidate);
  }, []);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signOutBusy, setSignOutBusy] = useState(false);
  const [sessionDialogOpen, setSessionDialogOpen] = useState(false);
  const toast = useAppToast();
  const shownProblem = useRef('');

  useEffect(() => { reactMounted(); void bootSession(); }, []);
  useEffect(() => { if (session.phase !== 'booting') appReady(); },[session.phase]);

  useEffect(() => {
    if (!session.problem || shownProblem.current === session.problem) return;
    shownProblem.current = session.problem;
    if (/过期|失效/.test(session.problem)) setSessionDialogOpen(true);
    else toast.error('连接失败', session.problem);
  }, [session.problem, toast]);

  const username = profileUsername(path);
  const resume = pluginSettingsTarget(path);
  const continuation = resume ? '?next=' + encodeURIComponent(resume) : '';
  const authRoute = /^\/(login|register)(?:\/?(?:\?|$))/.test(path);
  const requiresAuth = !authRoute && !username;
  useEffect(() => {
    if (session.phase === 'booting') return;
    if (session.phase === 'unauthenticated' && requiresAuth) navigate('/login' + continuation, { replace: true });
    if (session.phase === 'authenticated' && authRoute) {
      const next = queryValue(path, 'next');
      navigate(profileUsername(next) ? next : pluginSettingsTarget(next) ?? '/messages', { replace: true });
    }
  }, [authRoute, continuation, path, requiresAuth, session.phase]);

  useEffect(() => {
    if (session.phase !== 'authenticated' || !session.identity) return;
    if (hasFinishedOnboarding(session.identity.account_id)) return;
    if (path.startsWith('/welcome') || username || authRoute) return;
    navigate('/welcome' + continuation, { replace: true });
  }, [authRoute, continuation, path, session.identity, session.phase, username]);

  const leave = useCallback(async () => {
    setSignOutBusy(true);
    try { await signOut(); } finally {
      setSignOutBusy(false);
      setSignOutOpen(false);
      navigate('/login', { replace: true });
    }
  }, []);

  const authPath = path.startsWith('/register') ? 'register' : 'login';
  const outerPath = session.phase === 'booting' ? 'boot'
    : session.phase !== 'authenticated' || !session.identity || !session.profile ? (username ? 'public-profile:' + username : authPath)
      : path.startsWith('/welcome') ? 'welcome' : 'workspace';

  function renderPage(path: string) {
    if (session.phase === 'booting') return <BootScreen label="正在恢复会话" />;

    if (session.phase !== 'authenticated' || !session.identity || !session.profile) {
      if (username) return <ProfilePage key={username} username={username} authenticated={false} />;
      const route = path.startsWith('/register') ? 'register' : 'login';
      const content = route === 'register'
        ? <RegisterPage />
        : <LoginPage prefill={queryValue(path, 'username')} registered={queryValue(path, 'registered') === '1'} />;
      return content;
    }

    if (path.startsWith('/welcome')) {
      return <OnboardingPage destination={pluginSettingsTarget(queryValue(path, 'next')) ?? '/messages'} />;
    }

    const related = matchRoute('/files/related/:id', path)?.id;
    const scoped = matchRoute('/messages/:conversation/plugins/:id', path);
    const chatPlugin = scoped && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(scoped.conversation!) && /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(scoped.id!) ? scoped : null;
    const pluginPage = matchRoute('/plugins/:id/view/:surface', path);
    const section: Section = pluginPage ? `plugin:${pluginPage.id}:${pluginPage.surface}` : /^\/plugins(?:\/|$)/.test(path) ? 'plugins' : path === '/logs' ? 'logs' : path.startsWith('/queue') ? 'queue'
      : (related || matchRoute('/files', path)) ? 'files'
      : path.startsWith('/friends') ? 'friends' : path.startsWith('/settings') ? 'settings' : 'messages';
    const search = searchRoute(path);
    const origin = search ? tabResume.read<string>('search:origin') ?? '/messages' : path;
    const forwardRecordMatch = matchRoute('/messages/:id/forward/:groupId', origin);
    const conversationMatch = matchRoute('/messages/:id', origin);
    const card = matchRoute('/profiles/card/:username', path);
    const page = card?.username ? <ProfileCardPage username={card.username} />
      : username ? <ProfilePage key={username} username={username} authenticated />
      : chatPlugin ? <PluginSettingsEntry section={'plugins/' + chatPlugin.id} conversation={chatPlugin.conversation!} />
      : pluginPage ? <PluginPrimaryPage key={path.split('?')[0]} pluginId={pluginPage.id!} surfaceId={pluginPage.surface!} />
      : section === 'plugins' ? <PluginCenter base="/plugins" path={path} />
      : section === 'logs' ? <LogPanel />
      : section === 'queue' ? <QueuePage />
      : section === 'files' ? (related ? <FilesPage key={related+projectionRevision} related={related} /> : <FilesPage key={'files'+projectionRevision} />)
      : section === 'friends' ? <FriendsPage path={path} />
      : section === 'settings' ? <SettingsPage projectionRevision={projectionRevision} />
        : search ? <MessagesPage key={'search'+projectionRevision} search={search} {...(conversationMatch?.id ? { conversationId: conversationMatch.id } : {})} />
        : forwardRecordMatch ? <MessagesPage key={'record'+projectionRevision} conversationId={forwardRecordMatch.id!} forwardGroupId={forwardRecordMatch.groupId!} />
          : conversationMatch ? <MessagesPage conversationId={conversationMatch.id!} /> : <MessagesPage />;

    return (
      <SocketProvider>
        <AppShell
          section={section}
          unread={totalUnread(conversations.conversations)}
          pendingRequests={incomingRequests(friends)}
          account={{ username: session.profile.username, nickname: session.profile.nickname, avatar: session.profile.avatar }}
          onSignOut={() => setSignOutOpen(true)}
        >
          <PageTransition path={username || chatPlugin || pluginPage ? path.split('?')[0]! : section === 'plugins' ? '/plugins' : path.startsWith('/settings') ? '/settings' : origin}>{page}</PageTransition>
        </AppShell>
        {overlay && <DirectorySearch key={overlay} scope={overlay} dialogOrigin={background}/>}
        <ClctNotices />
        {(friends.summary || friends.error) && !friends.summary?.options?.pending.length && <PluginConsent/>}
        <ConfirmDialog
          open={signOutOpen}
          options={{ title: '退出登录', message: '退出后需要重新登录才能收发消息。', confirmLabel: '退出', busy: signOutBusy }}
          onCancel={() => setSignOutOpen(false)}
          onConfirm={() => void leave()}
        />
      </SocketProvider>
    );
  }

  return (
    <>
      <RouteProgress path={/^(?:\/settings\/|\/plugins\/[^/]+\/view\/|\/messages\/[^/]+\/plugins\/)/.test(path)
        ? path : path.split('?')[0] ?? path} />
      <PageTransition path={outerPath}>{renderPage(background)}</PageTransition>
      <BlockingErrorDialog open={sessionDialogOpen} title="登录已失效"
        message={session.problem || '请重新登录后继续。'} actionLabel="重新登录"
        onClose={() => setSessionDialogOpen(false)}
        onAction={() => { setSessionDialogOpen(false); navigate('/login', { replace: true }); }} />
    </>
  );
}
