/** The authenticated session describes the form. Only the server issues an action token. */
import { AppDialog, useDialogContent, pendingAccentStyle } from '../surface-motion.tsx';
import { useState, type ReactNode } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Spinner, Text,
} from '@fluentui/react-components';
import { type AdminActor, sensitiveActionLabel, type SensitiveAction } from '@closechat/shared/admin';
import { AdminError, adminApi } from './admin-api.ts';
import { CredentialInput } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';

export interface ActionTokenControl {
  ask: (action: SensitiveAction, targetId: string | null, detail?: string) => Promise<string>;
  dialog: ReactNode;
}

/** Opens the reauthentication dialog and resolves with the single-use action token. */
export function useActionToken(actor: AdminActor | null): ActionTokenControl {
  const [request, setRequest] = useState<{ method: AdminActor['reauth_method']; action: SensitiveAction; targetId: string | null; detail: string; resolve: (token: string) => void } | null>(null);
  const { content, onExited } = useDialogContent(request);
  const action = content?.action;
  const needsPassword = content?.method === 'password_totp';
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();

  const ask = (action: SensitiveAction, targetId: string | null, detail = '') => new Promise<string>((resolve) => {
    setPassword(''); setTotp('');
    setBusy(false);
    request?.resolve('');
    if (!actor || !['totp', 'password_totp'].includes(actor.reauth_method)) {
      toast.notify('error', '无法获取验证方式', '请刷新管理端后重试');
      resolve('');
      return;
    }
    setRequest({ method: actor.reauth_method, action, targetId, detail, resolve });
  });

  const close = (token: string) => {
    request?.resolve(token);
    setRequest(null);
  };

  const dialog = (
    <AppDialog onExited={() => { onExited(); if (!request) { setPassword(''); setTotp(''); setBusy(false); } }} open={request !== null} onOpenChange={(_, data) => { if (!data.open && request && !busy) close(''); }}>
      <DialogSurface ref={(node: HTMLDivElement | null)=>{if(node)node.inert=!request;}}>
        <DialogBody>
          <DialogTitle>确认{action ? sensitiveActionLabel(action) : ''}</DialogTitle>
          <DialogContent>
            <form onSubmit={(event) => {
              event.preventDefault();
              if (!request || busy) return;
              setBusy(true);
              void adminApi.reauth({ ...(needsPassword ? { password } : {}), totp, action: request.action, target_id: request.targetId })
                .then(result => close(result.token))
                .catch((error: unknown) => {
                  if(error instanceof AdminError && error.status===401)toast.notify('error','验证失败',needsPassword ? '请检查口令并输入新的动态码。' : '请输入验证器中的新动态码。');
                  else toast.error('验证失败',error);
                  setBusy(false);
                });
            }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {content?.detail && <Text style={{overflowWrap:'anywhere'}}>{content.detail}</Text>}
                {needsPassword ? (
                  <Field label="口令" required>
                    <CredentialInput value={password} autoComplete="current-password" onChange={(_, data) => setPassword(data.value)} />
                  </Field>
                ) : null}
                <Field label="验证器动态码" required>
                  <Input value={totp} maxLength={6} inputMode="numeric" onChange={(_, data) => setTotp(data.value)} />
                </Field>
                <DialogActions>
                  <Button appearance="secondary" type="button" onClick={() => close('')} disabled={busy}>取消</Button>
                  <Button appearance="primary" type="submit" style={busy?pendingAccentStyle:undefined} disabled={busy} icon={busy ? <Spinner size="tiny" /> : null}>确认</Button>
                </DialogActions>
              </div>
            </form>
          </DialogContent>
        </DialogBody>
      </DialogSurface>
    </AppDialog>
  );

  return { ask, dialog };
}

