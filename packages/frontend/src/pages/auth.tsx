/*
 * Sign-in and invitation registration. Field errors are reported at the field that
 * produced them and the submit button is locked while a request is in flight.
 */
import { hasPasswordUsernameOverlap } from '@closechat/shared/admin';
import { useEffect, useState, type FormEvent } from 'react';
import { Button, Field, Input, Spinner, Text } from '@fluentui/react-components';
import { AuthLayout, AuthSecondaryButton, CredentialInput } from '../ui.tsx';
import { ApiError, api } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { signIn } from '../session.ts';
import { navigate, useDocumentTitle } from '../router.tsx';

const fieldText: Record<string, string> = {
  invalid_username: '用户名需 3–39 位，只能包含字母、数字和单个连字符，首尾为字母或数字',
  password_too_short: '密码至少 12 位',
  password_too_long: '密码过长',
  password_mismatch: '两次输入的密码不一致',
  confirmation_required: '请再次输入密码',
  invitation_required: '请输入邀请码',
  invitation_invalid: '邀请码格式不正确',
  username_unavailable: '该用户名已被占用',
};

function fieldMessage(code: string): string {
  return fieldText[code] ?? '请检查该项';
}

const usernamePattern = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

export function LoginPage({ prefill, registered }: { prefill: string; registered: boolean }) {
  useDocumentTitle('登录');
  const [username, setUsername] = useState(prefill);
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();

  useEffect(() => { setUsername(prefill); }, [prefill]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const canonical = username.trim();
    if (!canonical) next.username = '请输入用户名';
    else if (canonical.length < 3 || canonical.length > 39 || !usernamePattern.test(canonical)) {
      next.username = fieldMessage('invalid_username');
    }
    if (!password) next.password = '请输入密码';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      await signIn(canonical, password);
    } catch (error) {
      // Keep the server's stable machine code visible: a device-limit or unavailable error is not a wrong password.
      toast.error('登录失败', error);
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title="登录 CloseChat"
      subtitle="面向开发者的自部署私聊服务"
      footer={<AuthSecondaryButton onClick={() => navigate('/register')}>使用邀请码注册</AuthSecondaryButton>}
    >
      {registered ? <Text size={300} style={{ color: 'var(--colorNeutralForeground2)' }}>注册成功，请登录</Text> : null}
      <form onSubmit={submit} noValidate>
        <Field label="用户名" required validationState={errors.username ? 'error' : 'none'} validationMessage={errors.username ?? null}>
          <Input size="large" value={username} autoComplete="username" placeholder="例如 octocat"
            onChange={(_, data) => setUsername(data.value)} />
        </Field>
        <Field label="密码" required validationState={errors.password ? 'error' : 'none'} validationMessage={errors.password ?? null}>
          <CredentialInput size="large" value={password} autoComplete="current-password" onChange={(_, data) => setPassword(data.value)} />
        </Field>
        <Button type="submit" appearance="primary" size="large" style={{ width: '100%' }} disabled={busy}
          icon={busy ? <Spinner size="tiny" /> : null}>
          {busy ? '登录中…' : '登录'}
        </Button>
      </form>
      <Text size={200} style={{ color: 'var(--colorNeutralForeground3)' }}>
        登录后自动完成设备密钥协商，消息以设备密钥封装后传输。
      </Text>
    </AuthLayout>
  );
}

export function RegisterPage() {
  useDocumentTitle('注册');
  const [form, setForm] = useState({ username: '', password: '', confirmation: '', invitationCode: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();

  const change = (key: keyof typeof form) => (_: unknown, data: { value: string }) => {
    setForm(previous => ({ ...previous, [key]: data.value }));
  };

  const passwordWarning = hasPasswordUsernameOverlap(form.password, form.username)
    ? '密码与用户名较相似，建议换一个密码。你也可以继续提交。' : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const canonical = form.username.trim().toLowerCase();
    if (!canonical) next.username = '请输入用户名';
    else if (canonical.length < 3 || canonical.length > 39 || !usernamePattern.test(canonical)) {
      next.username = fieldMessage('invalid_username');
    }
    if (form.password.length < 12) next.password = fieldMessage('password_too_short');
    if (!form.confirmation) next.confirmation = fieldMessage('confirmation_required');
    else if (form.confirmation !== form.password) next.confirmation = fieldMessage('password_mismatch');
    if (form.invitationCode.trim().length < 12) next.invitationCode = fieldMessage('invitation_required');
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      await api.register({ ...form, username: canonical, invitationCode: form.invitationCode.trim() });
      navigate('/login?registered=1&username=' + encodeURIComponent(canonical), { replace: true });
    } catch (error) {
      if (error instanceof ApiError) {
        const fields: Record<string, string> = {};
        for (const [key, code] of Object.entries(error.fields)) fields[key] = fieldMessage(code);
        if (error.code === 'username_unavailable') fields.username = fieldMessage('username_unavailable');
        if (error.code === 'invalid_invitation') fields.invitationCode = '邀请码无效、已过期或已用尽';
        setErrors(fields);
        if (!Object.keys(fields).length) toast.error('注册失败', error);
      } else toast.error('注册失败', error);
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title="使用邀请码注册"
      subtitle="用户名注册后不可更改，它会出现在好友搜索与联系人列表中"
      footer={<AuthSecondaryButton onClick={() => navigate('/login')}>返回登录</AuthSecondaryButton>}
    >
      <form onSubmit={submit} noValidate>
        <Field label="用户名" required validationState={errors.username ? 'error' : 'none'} validationMessage={errors.username ?? null}>
          <Input size="large" value={form.username} autoComplete="username" placeholder="小写字母、数字与单个连字符"
            onChange={change('username')} />
        </Field>
        <Field label="密码" required validationState={errors.password ? 'error' : passwordWarning ? 'warning' : 'none'}
          validationMessage={errors.password ?? passwordWarning ?? null}>
          <CredentialInput size="large" value={form.password} autoComplete="new-password"
            onChange={change('password')} placeholder="至少 12 位" />
        </Field>
        <Field label="确认密码" required validationState={errors.confirmation ? 'error' : 'none'} validationMessage={errors.confirmation ?? null}>
          <CredentialInput size="large" value={form.confirmation} autoComplete="new-password"
            onChange={change('confirmation')} />
        </Field>
        <Field label="邀请码" required validationState={errors.invitationCode ? 'error' : 'none'} validationMessage={errors.invitationCode ?? null}>
          <Input size="large" value={form.invitationCode} onChange={change('invitationCode')} />
        </Field>
        <Button type="submit" appearance="primary" size="large" style={{ width: '100%' }} disabled={busy}
          icon={busy ? <Spinner size="tiny" /> : null}>
          {busy ? '注册中…' : '注册'}
        </Button>
      </form>
    </AuthLayout>
  );
}