/*
 * Single-use action tokens for sensitive administration writes. The dialog asks for the
 * password again plus a fresh TOTP code; the server binds the token to one action and
 * one target so it cannot be replayed elsewhere.
 */
import { AppDialog, useDialogContent, pendingAccentStyle } from '../surface-motion.tsx';
import { useState, type ReactNode } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Spinner, Text, tokens,
} from '@fluentui/react-components';
import { reauthNeedsPassword, sensitiveActionLabel, type SensitiveAction } from '@closechat/shared/admin';
import { AdminError, adminApi } from './admin-api.ts';
import { CredentialInput } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';

export interface ActionTokenControl {
  ask: (action: SensitiveAction, targetId: string | null, detail?: string) => Promise<string>;
  dialog: ReactNode;
}

/** Opens the reauthentication dialog and resolves with the single-use action token. */
export function useActionToken(): ActionTokenControl {
  const [request, setRequest] = useState<{ action: SensitiveAction; targetId: string | null; detail: string; resolve: (token: string) => void } | null>(null);
  const { content, onExited } = useDialogContent(request);
  const action = content?.action;
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();

  const ask = (action: SensitiveAction, targetId: string | null, detail = '') => new Promise<string>((resolve) => {
    setPassword(''); setTotp('');
    request?.resolve('');
    setRequest({ action, targetId, detail, resolve });
  });

  const close = (token: string) => {
    request?.resolve(token);
    setPassword(''); setTotp(''); setRequest(null);
    setBusy(false);
  };

  const dialog = (
    <AppDialog onExited={onExited} open={request !== null} onOpenChange={(_, data) => { if (!data.open && request && !busy) close(''); }}>
      <DialogSurface ref={(node: HTMLDivElement | null)=>{if(node)node.inert=!request;}}>
        <DialogBody>
          <DialogTitle>再认证：{action ? sensitiveActionLabel(action) : ''}</DialogTitle>
          <DialogContent>
            <form onSubmit={(event) => {
              event.preventDefault();
              if (!request || busy) return;
              setBusy(true);
              void adminApi.reauth({ password: reauthNeedsPassword(request.action) ? password : '', totp, action: request.action, target_id: request.targetId })
                .then(result => close(result.token))
                .catch((error: unknown) => {
                  if(error instanceof AdminError && error.status===401)toast.notify('error','再认证失败','请检查口令，使用尚未用过的新动态码。');
                  else toast.error('再认证失败',error);
                  setBusy(false);
                });
            }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {content?.detail && <Text style={{overflowWrap:'anywhere'}}>{content.detail}</Text>}
                {action && reauthNeedsPassword(action) ? (
                  <Field label="口令" required>
                    <CredentialInput value={password} autoComplete="current-password" onChange={(_, data) => setPassword(data.value)} />
                  </Field>
                ) : null}
                <Field label="验证器动态码" required>
                  <Input value={totp} maxLength={6} inputMode="numeric" onChange={(_, data) => setTotp(data.value)} />
                </Field>
                <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>
                  该票据只对本次操作有效，5 分钟内单次使用。
                </Text>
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

