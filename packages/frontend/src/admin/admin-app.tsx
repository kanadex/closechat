/*
 * Administration application root: first-run bootstrap, password plus TOTP sign-in,
 * enrolment for newly granted operators and the console shell. Sensitive writes ask for
 * a fresh reauthentication and receive a single-use action token.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Field, Input, Spinner, Text } from '@fluentui/react-components';
import {
  can, adminAuditActions, adminPasswordIssues, hasPasswordUsernameOverlap, adminRolesForDisplay, auditActionLabel,
  type AdminActor, type AdminRole, type SensitiveAction,
} from '@closechat/shared/admin';
import { PluginCenter, LogPanel } from '../plugins/center.tsx';
import { appReady, reactMounted } from '../telemetry.ts';
import { AboutPage } from '../pages/about.tsx';
import { TelemetrySettings } from '../telemetry-settings.tsx';
import { EnvironmentPage, InstallationPage, type ConfigSession } from './environment.tsx';
import { ActivityPage } from './activity.tsx';
import { OverviewPage } from './overview.tsx';
import { DatabaseRegular, InfoRegular, ShieldLockRegular, BoardRegular, DataTrendingRegular, SettingsRegular, PuzzlePieceRegular, TextBulletListSquareRegular, PeopleRegular, TicketDiagonalRegular, ShieldCheckmarkRegular, DocumentSearchRegular } from '@fluentui/react-icons';
import { PageTransition, RouteProgress } from '../motion.tsx';
import { AdminError, adminApi } from './admin-api.ts';
import { generateSecret, totpFailureMessage } from './totp.ts';
import { secureCryptoAvailable } from '../platform-crypto.ts';
import { ServerClock, TotpSetup } from './totp-setup.tsx';
import { CopyBlock, EnrollmentCommands } from './setup-guide.tsx';
import { PageHeader, SettingsBody, AuthLayout, ThemeToggle, CredentialInput, FormError } from '../ui.tsx';
import { PluginDatabasePage, DatabasePage, useDatabasePlan } from './plugin-storage.tsx';
import { useActionToken } from './reauth.tsx';
import { navigate, tabResume, useDocumentTitle, usePath } from '../router.tsx';
import { UsersPage, InvitationsPage, GrantsPage, AuditPage } from './console-pages.tsx';
import { AdminShell, adminBasePath, tabFromPath, tabHref, type AdminNavItem, type AdminTab } from './admin-shell.tsx';
import { useAppToast } from '../feedback.tsx';
import { mapBootstrapErrors } from './bootstrap-errors.ts';
import { normalizeUsername, usernameRules } from '@closechat/shared/profile';

const NAV_ITEMS: AdminNavItem[] = [
  { key: 'overview', label: '仪表盘', title: '仪表盘', icon: <BoardRegular/> },
  { key: 'activity', label: '用户活跃', title: '用户活跃', icon: <DataTrendingRegular/> },
  { key: 'environment', label: '环境配置', title: '环境配置', icon: <SettingsRegular/> },
  { key:'database', label:'数据库同步', title:'数据库同步', icon:<DatabaseRegular/> },
  { key: 'users', label: '用户', title: '用户管理', icon: <PeopleRegular /> },
  { key: 'invitations', label: '邀请码', title: '邀请码管理', icon: <TicketDiagonalRegular /> },
  { key: 'grants', label: '授权', title: '授权管理', icon: <ShieldCheckmarkRegular /> },
  { key: 'audit', label: '审计', title: '审计查看', icon: <DocumentSearchRegular /> },
  { key: 'plugins', label:'插件', title:'插件管理', icon:<PuzzlePieceRegular /> },
  { key:'privacy', label:'隐私与遥测', title:'隐私与遥测', icon:<ShieldLockRegular/> },
  { key:'about', label:'关于 CloseChat', title:'关于 CloseChat', icon:<InfoRegular/> },
  { key: 'logs', label:'日志', title:'运行日志', icon:<TextBulletListSquareRegular /> },
];

type Phase = 'loading' | 'setup' | 'bootstrap' | 'login' | 'console';

interface BootstrapState { initialized: boolean; bootstrapAvailable: boolean; rootPresent: boolean; time: number }

const enrollmentHelp='请从管理面板的 HTTPS 入口绑定验证器。尚未配置域名时，可在服务器本机打开回环地址，或通过 SSH 转发管理端口。';

export function AdminApp() {
  const [phase, setPhase] = useState<Phase>('loading');
  useEffect(() => { reactMounted(); if (phase !== 'loading') appReady(); },[phase]);
  const [actor, setActor] = useState<AdminActor | null>(null);
  const [state, setState] = useState<BootstrapState | null>(null);
  const [problem, setProblem] = useState('');
  // The address bar is the source of truth: a refresh keeps the section, and /admin alone
  // is normalized to the first section instead of silently showing it under a bare path.
  const path = usePath();
  const pathname = path.split('?')[0] ?? '/';
  const approval = useActionToken(actor);
  useEffect(() => tabResume.visit(actor?.account_id,path),[actor,path]);
  const [configSession,setConfigSession] = useState<ConfigSession>({saved:null});
  const database = useDatabasePlan(actor?.is_root ? actor.account_id : undefined,tabFromPath(pathname)==='database');
  const items = NAV_ITEMS.filter(item => actor && (actor.is_root || (
    item.key !== 'database' &&
    (item.key !== 'environment' || can(actor.role,'configuration.read')) &&
    (item.key !== 'grants' || can(actor.role,'grants.read'))))).map(item =>
      item.key==='database' && database.attention ? { ...item, attention: database.attention } : item);
  const current = items.find(item => item.key === tabFromPath(pathname));
  const tab: AdminTab = current?.key ?? 'overview';
  useEffect(() => {
    if (phase === 'console' && actor && !current) {
      navigate(tabHref(adminBasePath(pathname), 'overview'), { replace: true });
    }
  }, [phase, pathname, actor, current]);

  const decide = useCallback(async () => {
    setProblem('');
    try {
      const me = await adminApi.me();
      setActor(me.actor);
      setPhase('console');
      return;
    } catch { /* No session; fall through to bootstrap or sign-in. */ }
    try {
      const info = await adminApi.bootstrapState();
      setState(info);
      setPhase(info.setup ? 'setup' : info.initialized ? 'login' : 'bootstrap');
    } catch (error) {
      setState({ initialized: true, bootstrapAvailable: false, rootPresent: true, time: Date.now() });
      setPhase('login');
      setProblem(error instanceof AdminError ? error.message : '管理服务不可用');
    }
  }, []);

  useEffect(() => { void decide(); }, [decide]);

  const signOut = async () => {
    try { await adminApi.logout(); } catch { /* Local state clears even if revocation fails. */ }
    setConfigSession({saved:null});
    setActor(null);
    await decide();
  };

  const pageKey = phase === 'console' && !actor ? 'login' : phase;
  function renderPage() {
    if (phase === 'loading') {
      return <div style={{ display: 'flex', height: '100vh', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
        <Spinner size="small" /><Text>正在连接管理服务</Text>
      </div>;
    }
    if (phase === 'setup') return <InstallationPage/>;
    if (phase === 'bootstrap') {
      if (!secureCryptoAvailable()) return <AuthLayout title="绑定验证器需要安全连接" subtitle={enrollmentHelp}>
        <EnrollmentCommands/>
      </AuthLayout>;
      return <BootstrapPage state={state} onDone={() => { setPhase('login'); setProblem(''); }} />;
    }
    if (phase === 'login' || !actor) {
      return <AdminLoginPage onSignedIn={(next) => { setActor(next); setPhase('console'); }} initialProblem={problem} serverTimeMs={state?.time} />;
    }

    return (
      <AdminShell actor={actor} items={items} tab={tab} onSignOut={() => void signOut()}>
        <PageTransition path={tab}>
          {tab === 'about' && <AboutPage admin={adminApi}/>}
          {tab === 'privacy' && <><PageHeader title="隐私与遥测"/><SettingsBody><TelemetrySettings/></SettingsBody></>}
          {tab === 'activity' && <ActivityPage/>}
          {tab === 'overview' && <OverviewPage actor={actor} base={adminBasePath(pathname)}/>}
          {tab === 'environment' && <EnvironmentPage actor={actor} session={configSession}/>}
          {tab === 'database' && actor.is_root && <DatabasePage state={database} ask={approval.ask}/>}
          {['users','invitations','grants','audit'].includes(tab) && <PageHeader title={current?.title}/>}
          {tab === 'plugins' ? <PluginCenter path={pathname} base={tabHref(adminBasePath(pathname),'plugins')}
            admin={{ actor, api:adminApi, ask:approval.ask, storage:(ready,bundle)=>
              <PluginDatabasePage key={bundle.id} actor={actor} ask={approval.ask} ready={ready} bundle={bundle}/> }} /> : null}
          {tab === 'logs' ? <LogPanel admin={adminApi} /> : null}
          {tab === 'users' ? <UsersPage actor={actor} /> : null}
          {tab === 'invitations' ? <InvitationsPage actor={actor} /> : null}
          {tab === 'grants' ? <GrantsPage actor={actor} /> : null}
          {tab === 'audit' ? <AuditPage /> : null}
        </PageTransition>
        {approval.dialog}
      </AdminShell>
    );
  }

  return <>
    <RouteProgress path={pageKey === 'console' ? path : pageKey} />
    <PageTransition path={pageKey}>{renderPage()}</PageTransition>
  </>;
}

function BootstrapPage({ state, onDone }: { state: BootstrapState | null; onDone: () => void }) {
  useDocumentTitle('初始化管理端');
  const [secret] = useState(generateSecret);
  const [form, setForm] = useState({ token: '', username: '', password: '', confirmation: '', code: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();
  const passwordWarning = hasPasswordUsernameOverlap(form.password, form.username)
    ? '口令与用户名相似，建议更换。' : null;

  const change = (key: keyof typeof form) => (_: unknown, data: { value: string }) => {
    setForm(previous => ({ ...previous, [key]: data.value }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (form.token.trim().length < 20) next.token = '请粘贴管理服务启动后签发的一次性令牌';
    if (!normalizeUsername(form.username)) next.username = `用户名需 ${usernameRules.min}–${usernameRules.max} 位，字母和数字之间可用单个连字符分隔`;
    const issues = adminPasswordIssues(form.password);
    if (issues.includes('password_too_short')) next.password = '口令至少 16 位';
    else if (issues.includes('password_too_simple')) next.password = '口令需包含大写、小写、数字、符号中的至少三类';
    else if (issues.includes('password_too_long')) next.password = '口令不能超过 256 位';
    if (form.password !== form.confirmation) next.confirmation = '两次输入的口令不一致';
    if (!/^[0-9]{6}$/.test(form.code.trim())) next.code = '请输入 6 位验证码';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      await adminApi.bootstrap({
        token: form.token.trim(), username: form.username.trim().toLowerCase(),
        password: form.password, mfa_secret: secret, mfa_code: form.code.trim(),
      });
      onDone();
    } catch (error) {
      if (error instanceof AdminError) {
        const fields = mapBootstrapErrors(error.fields);
        if (error.code === 'invalid_mfa_code' || error.code === 'mfa_clock_skew') {
          fields.code = totpFailureMessage(error);
        }
        if (Object.keys(fields).length) setErrors(fields);
        else toast.notify('error', '初始化失败', error.message);
      } else {
        toast.notify('error', '初始化失败', '请检查与管理服务的连接。');
      }
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title="创建根管理员"
      subtitle={state?.bootstrapAvailable
        ? '用安装账号在服务器上获取初始化令牌。'
        : '当前没有有效令牌。请在服务器上检查服务状态。尚未创建根管理员时，重启管理服务可重新签发令牌。'}
      footer={<Button appearance="secondary" onClick={() => void window.location.reload()}>重新检查状态</Button>}
    >
      <form onSubmit={submit} noValidate>
        {state?.bootstrapAvailable
          ? <CopyBlock label="获取令牌命令" value="clct admin token"/>
          : <CopyBlock label="状态查询命令" value="clct status"/>}
        <Field label="一次性初始化令牌" required validationState={errors.token ? 'error' : 'none'} validationMessage={errors.token ?? null}
          hint="签发后 60 分钟内有效。配置密钥已失效。">
          <CredentialInput value={form.token} autoComplete="off" onChange={change('token')} />
        </Field>
        <Field label="根管理员用户名" required validationState={errors.username ? 'error' : 'none'} validationMessage={errors.username ?? null}>
          <Input value={form.username} onChange={change('username')} autoComplete="off" />
        </Field>
        <Field label="口令" required validationState={errors.password ? 'error' : passwordWarning ? 'warning' : 'none'} validationMessage={errors.password ?? passwordWarning ?? null}
          hint="至少 16 位，且包含大写、小写、数字、符号中的三类">
          <CredentialInput value={form.password} autoComplete="new-password" onChange={change('password')} />
        </Field>
        <Field label="确认口令" required validationState={errors.confirmation ? 'error' : 'none'} validationMessage={errors.confirmation ?? null}>
          <CredentialInput value={form.confirmation} autoComplete="new-password" onChange={change('confirmation')} />
        </Field>
        <TotpSetup secret={secret} account={form.username || 'root'} serverTimeMs={state?.time} />
        <Field label="验证器动态码" required validationState={errors.code ? 'error' : 'none'} validationMessage={errors.code ?? null}
          hint="输入验证器显示的 6 位数字">
          <Input value={form.code} maxLength={6} inputMode="numeric" onChange={change('code')} />
        </Field>
        <Button type="submit" appearance="primary" disabled={busy} icon={busy ? <Spinner size="tiny" /> : null}>
          {busy ? '初始化中…' : '创建根管理员'}
        </Button>
      </form>
    </AuthLayout>
  );
}

function AdminLoginPage({ onSignedIn, initialProblem, serverTimeMs }: {
  onSignedIn: (actor: AdminActor) => void; initialProblem: string; serverTimeMs?: number | undefined;
}) {
  useDocumentTitle('管理登录');
  const [form, setForm] = useState({ username: '', password: '', totp: '' });
  const [problem, setProblem] = useState(initialProblem);
  const [busy, setBusy] = useState(false);
  const [enrollment, setEnrollment] = useState<{ ticket: string; serverTime: number } | null>(null);
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const toast = useAppToast();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setProblem('');
    setBusy(true);
    try {
      const result = await adminApi.login({ username: form.username.trim().toLowerCase(), password: form.password, totp: form.totp.trim() });
      onSignedIn((result as { actor: AdminActor }).actor);
    } catch (error) {
      if (error instanceof AdminError && error.code === 'mfa_enrollment_required') {
        const data = error.data as { ticket?: string; server_time?: number } | null;
        if (!secureCryptoAvailable()) {
          toast.notify('error','绑定验证器需要安全连接',enrollmentHelp);
        } else if (data?.ticket) {
          setEnrollment({ ticket: data.ticket, serverTime: typeof data.server_time === 'number' ? data.server_time : Date.now() });
          setSecret(generateSecret());
        } else {
          toast.notify('error', '需要绑定验证器', '请重新登录后完成绑定。');
        }
      } else if (error instanceof AdminError && error.code === 'mfa_clock_skew') {
        toast.notify('error', '验证器时间与服务器不一致', totpFailureMessage(error));
      } else if (error instanceof AdminError && error.status === 401) {
        toast.notify('error', '登录失败', '口令或动态码不正确。');
      } else {
        toast.error('登录失败', error);
      }
      setBusy(false);
    }
  };

  const enroll = async (event: FormEvent) => {
    event.preventDefault();
    if (!enrollment) return;
    setProblem('');
    setBusy(true);
    try {
      const result = await adminApi.enroll({ ticket: enrollment.ticket, secret, code: code.trim() });
      onSignedIn(result.actor);
    } catch (error) {
      toast.notify('error', '绑定验证器失败', totpFailureMessage(error));
      setBusy(false);
    }
  };

  if (enrollment) {
    return (
      <AuthLayout title="绑定二次验证" subtitle="首次登录需要绑定验证器。">
        <form onSubmit={enroll}>
          <TotpSetup secret={secret} account={form.username || 'admin'} serverTimeMs={enrollment.serverTime} />
          <Field label="验证器动态码" required hint="输入验证器显示的 6 位数字">
            <Input value={code} maxLength={6} inputMode="numeric" onChange={(_, data) => setCode(data.value)} />
          </Field>
          <Button type="submit" appearance="primary" disabled={busy} icon={busy ? <Spinner size="tiny" /> : null}>
            {busy ? '绑定中…' : '绑定并进入'}
          </Button>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="管理端登录">
      {problem && <FormError message={problem} />}
      <form onSubmit={submit} noValidate>
        <Field label="用户名" required>
          <Input value={form.username} autoComplete="username" onChange={(_, data) => setForm(previous => ({ ...previous, username: data.value }))} />
        </Field>
        <Field label="口令" required>
          <CredentialInput value={form.password} autoComplete="current-password" onChange={(_, data) => setForm(previous => ({ ...previous, password: data.value }))} />
        </Field>
        <Field label="验证器动态码" hint="尚未绑定验证器时请留空">
          <Input value={form.totp} maxLength={6} inputMode="numeric" autoComplete="one-time-code" onChange={(_, data) => setForm(previous => ({ ...previous, totp: data.value }))} />
        </Field>
        <ServerClock serverTimeMs={serverTimeMs} />
        <Button type="submit" appearance="primary" disabled={busy} icon={busy ? <Spinner size="tiny" /> : null}>
          {busy ? '登录中…' : '登录'}
        </Button>
      </form>
    </AuthLayout>
  );
}

export { adminAuditActions, auditActionLabel, adminRolesForDisplay };
export type { AdminActor, AdminRole };
