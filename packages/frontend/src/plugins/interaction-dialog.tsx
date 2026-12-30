import type { ReactNode } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  Field, Input, Link, Text, makeStyles, tokens,
} from '@fluentui/react-components';
import { FingerprintRegular, SettingsRegular, ShieldCheckmarkRegular } from '@fluentui/react-icons';
import { AppDialog, dialogAnchor, type Anchor } from '../surface-motion.tsx';
import { navigate, useLivePath } from '../router.tsx';
import { CredentialInput } from '../ui.tsx';

const useStyles = makeStyles({
  surface: { maxWidth: '456px' },
  heading: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, overflowWrap: 'anywhere' },
  icon: { flexShrink: 0, color: tokens.colorBrandForeground1, fontSize: '24px' },
  stack: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: tokens.spacingVerticalM, overflowWrap: 'anywhere' },
  hint: { color: tokens.colorNeutralForeground2, lineHeight: '1.55', textWrap: 'balance' },
  methods: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS, marginInlineStart: '-8px' },
  method: { color: tokens.colorBrandForeground1, minWidth: 0, paddingInline: tokens.spacingHorizontalS },
  footer: { marginTop: tokens.spacingVerticalS },
});

type Props = {
  open: boolean;
  origin?: Anchor | null;
  title: string;
  hint: string | undefined;
  settingsLink?: string | undefined;
  field: string | undefined;
  credential: boolean;
  value: string;
  onChange: (value: string) => void;
  busy: boolean;
  blocked?: boolean;
  confirm: string;
  passkey: string | undefined;
  shortcut?: { label: string; page?: string | undefined } | undefined;
  pluginId: string;
  conversation: string;
  children?: ReactNode;
  onConfirm: (withKey: boolean) => void;
  onCancel: () => void;
  onExited: () => void;
};

export function openPluginSettings(pluginId: string, returnTo: string, conversation?: string, page?: string) {
  const base = conversation ? '/messages/' + conversation : '/settings';
  const query = page ? '?page=' + encodeURIComponent(page) : '';
  navigate(base + '/plugins/' + pluginId + query, { returnTo });
}

// Callers own the request and its credentials. Only presentation is shared.
export function InteractionDialog({
  open, origin, title, hint, settingsLink, field, credential, value, onChange, busy, blocked,
  confirm, passkey, shortcut, pluginId, conversation, children, onConfirm, onCancel, onExited,
}: Props) {
  const styles = useStyles();
  const path = useLivePath();
  function openSettings(scope?: string, page?: string) {
    if (!open || busy) return;
    onCancel();
    openPluginSettings(pluginId, path, scope, page);
  }
  const disabled = !open || busy || !!blocked;
  const cannotSubmit = disabled || Boolean(credential && field && value.length < 10);
  return <AppDialog open={open} onExited={onExited} onOpenChange={(_, data) => {
    if (open && !data.open) onCancel();
  }}>
    <DialogSurface className={credential ? styles.surface : undefined} ref={node => dialogAnchor(node, origin)}><DialogBody>
      <DialogTitle><span className={styles.heading}>
        {credential && field && <ShieldCheckmarkRegular aria-hidden className={styles.icon}/>}
        {title}
      </span></DialogTitle>
      <DialogContent><div className={styles.stack}>
        {hint && <Text className={styles.hint}>
          {hint}
          {settingsLink && <Link inline as="button" type="button" disabled={!open || busy}
            onClick={() => openSettings()}>{settingsLink}</Link>}
        </Text>}
        {children}
        {field && <Field label={field}>{credential ?
          <CredentialInput value={open ? value : ''} disabled={busy} autoComplete="off" maxLength={128}
            onChange={(_, data) => onChange(data.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && !cannotSubmit) onConfirm(false);
            }}/> :
          <Input value={value} maxLength={512} onChange={(_, data) => onChange(data.value)}/>}</Field>}
        {(passkey || shortcut) && <div className={styles.methods}>
          {passkey && <Button appearance="subtle" className={styles.method} icon={<FingerprintRegular/>}
            disabled={disabled} onClick={() => onConfirm(true)}>{passkey}</Button>}
          {shortcut && <Button appearance="subtle" className={styles.method} icon={<SettingsRegular/>}
            disabled={!open || busy} onClick={() => openSettings(conversation, shortcut.page)}>{shortcut.label}</Button>}
        </div>}
      </div></DialogContent>
      <DialogActions className={styles.footer}>
        <Button onClick={onCancel}>取消</Button>
        <Button appearance="primary" disabled={cannotSubmit} onClick={() => onConfirm(false)}>{confirm}</Button>
      </DialogActions>
    </DialogBody></DialogSurface>
  </AppDialog>;
}
