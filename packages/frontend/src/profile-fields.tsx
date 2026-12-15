/*
 * Reusable profile inputs shared by the first-run wizard and the settings editor so the
 * two never drift: nickname, bio, avatar upload and the per-field visibility controls.
 */
import { ChoiceMenu } from './surface-motion.tsx';
import { useRef, useState } from 'react';
import {
  Button, Field, Input, Switch, Text, Textarea, makeStyles, tokens,
} from '@fluentui/react-components';
import type { PrivacySettings, UserProfile } from './api.ts';
import { AvatarView, SettingRow, SettingsGroup } from './ui.tsx';

export interface ProfileDraft {
  nickname: string;
  bio: string;
  avatar: string | null;
  privacy: PrivacySettings;
}

export function draftFrom(profile: UserProfile): ProfileDraft {
  return { nickname: profile.nickname, bio: profile.bio, avatar: profile.avatar, privacy: { ...profile.privacy } };
}

const visibilityLabels: Record<PrivacySettings['profile'], string> = { public: '公开', friends: '仅好友', self: '仅自己' };

const useStyles = makeStyles({
  avatarRow: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
  hint: { color: tokens.colorNeutralForeground3 },
  privacyGrid: { display: 'grid', gap: '10px', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' },
  switches: { display: 'flex', flexDirection: 'column', gap: '6px' },
});

export function AvatarField({ value, onChange, error }: { value: string | null; onChange: (value: string | null) => void; error?: string }) {
  const styles = useStyles();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState('');
  return (
    <Field label="头像" validationState={error || problem ? 'error' : 'none'} validationMessage={error || problem}>
      <div className={styles.avatarRow}>
        <AvatarView name="avatar" src={value} size={56} />
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          if (file.size > 512 * 1024) { setProblem('头像文件不能超过 512 KiB'); return; }
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) { setProblem('只接受 PNG、JPEG 或 WebP'); return; }
          setProblem('');
          const reader = new FileReader();
          reader.onload = () => { if (typeof reader.result === 'string') onChange(reader.result); };
          reader.onerror = () => setProblem('头像读取失败');
          reader.readAsDataURL(file);
        }} />
        <Button appearance="secondary" onClick={() => input.current?.click()}>选择图片</Button>
        {value ? <Button appearance="secondary" size="small" onClick={() => onChange(null)}>移除</Button> : null}
      </div>
      <Text size={200} className={styles.hint}>PNG、JPEG 或 WebP，服务端会重新编码后以 base64 存储。</Text>
    </Field>
  );
}

export function NicknameField({ username, value, onChange, error, disabled }: {
  username: string; value: string; onChange: (value: string) => void; error?: string; disabled?: boolean;
}) {
  return (
    <Field label="昵称" validationState={error ? 'error' : 'none'} validationMessage={error ?? null}
      hint={disabled ? null : '留空则与用户名一致；列表始终显示用户名，昵称作为辅助展示'}>
      <Input value={value} maxLength={48} disabled={disabled} onChange={(_, data) => onChange(data.value)} />
    </Field>
  );
}

export function BioField({ value, onChange, error }: { value: string; onChange: (value: string) => void; error?: string }) {
  return (
    <Field label="简介" validationState={error ? 'error' : 'none'} validationMessage={error ?? null} hint="最多 280 个字符，可以留空">
      <Textarea value={value} maxLength={280} resize="vertical" rows={3} onChange={(_, data) => onChange(data.value)} />
    </Field>
  );
}

const visibilityChoices = (['public', 'friends', 'self'] as const).map(value => ({ value, label: visibilityLabels[value] }));

export function VisibilityDropdown({ label, value, onChange }: {
  label: string; value: PrivacySettings['profile']; onChange: (value: PrivacySettings['profile']) => void;
}) {
  return (
    <Field label={label + '可见范围'}>
      <ChoiceMenu options={visibilityChoices} value={value} onChange={onChange} />
    </Field>
  );
}

export function PrivacyFields({ privacy, onChange, grouped }: { grouped?: boolean; privacy: PrivacySettings; onChange: (privacy: PrivacySettings) => void }) {
  const styles = useStyles();
  const set = (patch: Partial<PrivacySettings>) => onChange({ ...privacy, ...patch });
  const fields = [['profile', '主页'], ['nickname', '昵称'], ['bio', '简介'], ['joinedAt', '加入时间']] as const;
  const switches = [['isSearchable', '允许通过精确用户名搜索到我'], ['sharesPresence', '向好友显示在线状态']] as const;
  if (grouped) return <>
    <SettingsGroup title="可见范围" rows>
      {fields.map(([key, label]) => <SettingRow key={key} title={label}>
        <ChoiceMenu label={label + '可见范围'} options={visibilityChoices} value={privacy[key]} onChange={value => set({ [key]: value })} />
      </SettingRow>)}
    </SettingsGroup>
    <SettingsGroup title="发现与在线状态" rows>
      {switches.map(([key, label]) => <SettingRow key={key} title={label}>
        <Switch aria-label={label} checked={privacy[key]} onChange={(_, data) => set({ [key]: data.checked })} />
      </SettingRow>)}
    </SettingsGroup>
  </>;
  return (
    <>
      <div className={styles.privacyGrid}>
        {fields.map(([key, label]) => <VisibilityDropdown key={key} label={label} value={privacy[key]}
          onChange={value => set({ [key]: value })} />)}
      </div>
      <div className={styles.switches}>
        {switches.map(([key, label]) => <Switch key={key} label={label} checked={privacy[key]}
          onChange={(_, data) => set({ [key]: data.checked })} />)}
      </div>
      <Text size={200} className={styles.hint}>
        主页只展示身份与社交元信息；消息、会话、设备与密钥材料永远不会出现在这里。
      </Text>
    </>
  );
}
