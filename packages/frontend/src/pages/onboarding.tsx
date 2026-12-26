/*
 * First-run profile wizard. Three short steps, every step skippable; the whole draft is
 * written in one request so a half-finished wizard never leaves a partial profile.
 */
import { useState } from 'react';
import { usernameRules } from '@closechat/shared/profile';
import { Button, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { ApiError, api } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { saveProfile } from '../session.ts';
import { navigate, useDocumentTitle } from '../router.tsx';
import { AuthLayout } from '../ui.tsx';
import { AvatarField, BioField, NicknameField, PrivacyFields, draftFrom, type ProfileDraft } from '../profile-fields.tsx';
import { sessionStore } from '../stores.ts';
import { currentDeviceKey, openProfile } from '../secure-projection.ts';

const useStyles = makeStyles({
  steps: { display: 'flex', alignItems: 'center', gap: '6px' },
  dot: {
    width: '8px', height: '8px', borderRadius: '50%',
    backgroundColor: tokens.colorNeutralStroke1,
  },
  dotActive: { backgroundColor: tokens.colorBrandBackground },
  row: { display: 'flex', gap: '8px', '& > *': { flexGrow: 1, flexBasis: 0 } },
  note: { color: tokens.colorNeutralForeground3 },
});

const totalSteps = 3;

export function onboardingKey(accountId: string): string {
  return 'closechat.onboarded.' + accountId;
}

export function hasFinishedOnboarding(accountId: string): boolean {
  try { return localStorage.getItem(onboardingKey(accountId)) === '1'; } catch { return false; }
}

export function markOnboardingDone(accountId: string): void {
  try { localStorage.setItem(onboardingKey(accountId), '1'); } catch { /* The wizard reappears after reload if storage is blocked. */ }
}

export function OnboardingPage({ destination }: { destination: string }) {
  useDocumentTitle('完善资料');
  const styles = useStyles();
  const profile = sessionStore.get().profile!;
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<ProfileDraft>(() => draftFrom(profile));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();

  const finish = async (save: boolean) => {
    setBusy(true);
    try {
      if (save) {
        const wire = await api.updateProfile({
          nickname: draft.nickname, bio: draft.bio, avatar: draft.avatar, privacy: draft.privacy,
        });
        const key = currentDeviceKey();
        saveProfile(key ? await openProfile(key, wire) : { ...wire, avatar: null });
      }
      markOnboardingDone(profile.account_id);
      navigate(destination, { replace: true });
    } catch (error) {
      if (error instanceof ApiError && Object.keys(error.fields).length) {
        const mapped: Record<string, string> = {};
        for (const [key] of Object.entries(error.fields)) {
          mapped[key] = key === 'nickname' ? '昵称不合法' : key === 'bio' ? '简介不合法' : '可见范围不合法';
        }
        setErrors(mapped);
        setStep(keyStep(mapped));
      } else toast.error('资料保存失败', error);
      setBusy(false);
    }
  };

  const skip = () => {
    markOnboardingDone(profile.account_id);
    navigate(destination, { replace: true });
  };

  return (
    <AuthLayout
      title="完善你的资料"
      subtitle="稍后也可以在设置中修改这些资料。"
      footer={<Button appearance="secondary" onClick={skip} disabled={busy}>稍后再说，先进入聊天</Button>}
    >
      <div className={styles.steps} aria-label={'步骤 ' + (step + 1) + ' / ' + totalSteps}>
        {Array.from({ length: totalSteps }, (_, index) => (
          <span key={index} className={step >= index ? styles.dot + ' ' + styles.dotActive : styles.dot} />
        ))}
        <Text size={200} className={styles.note}>第 {step + 1} 步，共 {totalSteps} 步</Text>
      </div>

      {step === 0 ? (
        <>
          <NicknameField username={profile.username} value={draft.nickname} error={errors.nickname ?? ''}
            onChange={nickname => setDraft(previous => ({ ...previous, nickname }))} />
          <BioField value={draft.bio} error={errors.bio ?? ''} onChange={bio => setDraft(previous => ({ ...previous, bio }))} />
          <Text size={200} className={styles.note}>你的用户名是 {profile.username}，每 24 小时最多可修改 {usernameRules.changesPerDay} 次。</Text>
        </>
      ) : null}

      {step === 1 ? (
        <AvatarField value={draft.avatar} error={errors.avatar ?? ''}
          onChange={avatar => setDraft(previous => ({ ...previous, avatar }))} />
      ) : null}

      {step === 2 ? (
        <PrivacyFields privacy={draft.privacy} onChange={privacy => setDraft(previous => ({ ...previous, privacy }))} />
      ) : null}

      <div className={styles.row}>
        <Button appearance="secondary" disabled={step === 0 || busy} onClick={() => setStep(step - 1)}>上一步</Button>
        {step < totalSteps - 1
          ? <Button appearance="primary" onClick={() => setStep(step + 1)}>下一步</Button>
          : (
            <Button appearance="primary" disabled={busy} onClick={() => void finish(true)}
              icon={busy ? <Spinner size="tiny" /> : null}>
              {busy ? '保存中…' : '完成并进入聊天'}
            </Button>
          )}
      </div>
    </AuthLayout>
  );
}

function keyStep(errors: Record<string, string>): number {
  if (errors.nickname || errors.bio) return 0;
  if (errors.avatar) return 1;
  return 2;
}
