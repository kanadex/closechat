/*
 * Reusable profile inputs shared by the first-run wizard and the settings editor so the
 * two never drift: nickname, bio, avatar upload and the per-field visibility controls.
 */
import { ChoiceMenu, AppPopover } from './surface-motion.tsx';
import { CalendarRegular, ChevronLeftRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { ageOn, effectiveDiscovery, discoveryFields, audienceLabels, detailFields, type NoticeState, type DiscoverySettings, type DetailScopes, type PersonalDetails } from '@closechat/shared/profile';
import { useRef, useState } from 'react';
import {
  Button, Field, Input, Switch, Text, Textarea, PopoverTrigger, PopoverSurface, makeStyles, tokens,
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
  ranges: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: '14px', rowGap: '2px',
    '& > span': { display:'inline-flex', alignItems:'baseline', gap:'5px', flexWrap:'wrap' } },
  control: { width: '188px', minWidth: 0, boxSizing: 'border-box',
    '@container setting-group (max-width: 400px)': { width: '134px' } },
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
      <Text size={200} className={styles.hint}>支持 PNG、JPEG 或 WebP，最大 512 KiB。</Text>
    </Field>
  );
}

export function NicknameField({ username, value, onChange, error, disabled }: {
  username: string; value: string; onChange: (value: string) => void; error?: string; disabled?: boolean;
}) {
  return (
    <Field label="昵称" validationState={error ? 'error' : 'none'} validationMessage={error ?? null}
      hint={disabled ? null : '留空时使用用户名。'}>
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

export function DetailVisibility({ scopes, change, disabled = false }: {
  scopes: DetailScopes; change: (next: DetailScopes) => void; disabled?: boolean;
}) {
  const rows = detailFields.map(([key, label]) => <SettingRow key={key} title={label}
    hint={key === 'birthday' ? '只显示月日。结合年龄可推算出生年份，星座也会透露出生日期范围。' : undefined}>
    <ChoiceMenu label={label + '可见范围'} options={visibilityChoices} value={scopes[key]} disabled={disabled}
      onChange={value => change({ ...scopes, [key]: value })}/>
  </SettingRow>);
  return <SettingsGroup title="资料展示" rows>{rows}</SettingsGroup>;
}

export function VisibilityDropdown({ label, value, onChange }: {
  label: string; value: PrivacySettings['profile']; onChange: (value: PrivacySettings['profile']) => void;
}) {
  return (
    <Field label={label + '可见范围'}>
      <ChoiceMenu options={visibilityChoices} value={value} onChange={onChange} />
    </Field>
  );
}

export function DiscoveryFields({ value, change, disabled = false, available = true }: {
  value: DiscoverySettings; change: (next: DiscoverySettings) => void; disabled?: boolean; available?: boolean;
}) {
  const { isSearchable, fuzzy, nicknameSearch } = effectiveDiscovery(value);
  const set = (patch: Partial<DiscoverySettings>) => change(effectiveDiscovery({isSearchable, fuzzy, nicknameSearch, ...patch}));
  return <SettingsGroup title="陌生人搜索" rows>
    <SettingRow title="通过用户名找到我" hint="关闭后，陌生人搜不到你。好友仍可用用户名或昵称查找。">
      <Switch aria-label="通过用户名找到我" checked={isSearchable} disabled={disabled}
        onChange={(_,data) => set({isSearchable:data.checked})}/>
    </SettingRow>
    <SettingRow title={discoveryFields.fuzzy.label} hint="允许陌生人输入部分用户名查找。关闭后须输入完整用户名，昵称搜索也随之关闭。">
      <Switch aria-label={discoveryFields.fuzzy.label} checked={available && fuzzy} disabled={disabled || !available || !isSearchable}
        onChange={(_,data) => set({fuzzy:data.checked})}/>
    </SettingRow>
    <SettingRow title={discoveryFields.nicknameSearch.label} hint={fuzzy ? '陌生人可用完整或部分昵称查找。即使昵称未公开，也可能从搜索结果推知。' : '需要先开启模糊匹配。'}>
      <Switch aria-label={discoveryFields.nicknameSearch.label} checked={available && nicknameSearch} disabled={disabled || !available || !fuzzy}
        onChange={(_,data) => set({nicknameSearch:data.checked})}/>
    </SettingRow>
  </SettingsGroup>;
}

// Keep the order, help text and controls identical in settings and the update dialog.
export function PrivacyGroups({ discovery, scopes, heatmap, searchReady = true, change, disabled }: {
  discovery?: DiscoverySettings | undefined;
  scopes?: DetailScopes | undefined;
  heatmap?: boolean | undefined;
  searchReady?: boolean;
  change: (patch: Partial<NoticeState>) => void;
  disabled: boolean;
}) {
  return <>
    {discovery && <DiscoveryFields value={discovery} disabled={disabled} available={searchReady} change={change}/>}
    {scopes && <DetailVisibility scopes={scopes} disabled={disabled} change={value => change({scopes:value})}/>}
    {heatmap !== undefined && <SettingsGroup title="主页活动" rows>
      <SettingRow title="显示活动热力图" hint="能查看你主页的登录用户可看到活跃日期和活动量，含可恢复的历史活动。共同会话按阅读权限展示，其余活动只显示合计。关闭后仅自己可见。">
        <Switch aria-label="显示活动热力图" checked={heatmap} disabled={disabled}
          onChange={(_,data) => change({heatmap:data.checked})}/>
      </SettingRow>
    </SettingsGroup>}
  </>;
}

export function PrivacyFields({ privacy, onChange, grouped }: { grouped?: boolean; privacy: PrivacySettings; onChange: (privacy: PrivacySettings) => void }) {
  const styles = useStyles();
  const set = (patch: Partial<PrivacySettings>) => onChange({ ...privacy, ...patch });
  const fields = [['profile', '主页'], ['nickname', '昵称'], ['bio', '简介'], ['joinedAt', '加入时间']] as const;
  const switches = [['isSearchable', '允许陌生人通过用户名搜索到我'], ['sharesPresence', '向好友显示在线状态']] as const;
  if (grouped) return <>
    <SettingsGroup title="可见范围" rows>
      {fields.map(([key, label]) => <SettingRow key={key} title={label}>
        <ChoiceMenu label={label + '可见范围'} options={visibilityChoices} value={privacy[key]} onChange={value => set({ [key]: value })} />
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
    </>
  );
}

const useDateStyles = makeStyles({
  surface: { width: 'min(324px, 94vw)', boxSizing: 'border-box', padding: '10px' },
  controls: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' },
  days: { display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: '2px', textAlign: 'center' },
  day: { minWidth: 0, aspectRatio: '1', borderRadius: tokens.borderRadiusCircular, padding: 0 },
});

function Birthday({ value, change }: { value: string; change: (date: string) => void }) {
  const field = useStyles();
  const styles = useDateStyles();
  const [open,setOpen] = useState(false);
  const today = new Date().toISOString().slice(0,10);
  const [cursor,move] = useState(value || today);
  const date = new Date(cursor+'T12:00:00Z');
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const offset = (new Date(Date.UTC(year,month,1)).getUTCDay()+6)%7;
  const length = new Date(Date.UTC(year,month+1,0)).getUTCDate();
  const iso = (y: number,m: number,d: number) => new Date(Date.UTC(y,m,d)).toISOString().slice(0,10);
  const years = Array.from({length: Number(today.slice(0,4))-1899}, (_,i) => {
    const value = String(Number(today.slice(0,4))-i);
    return {value,label:value+' 年'};
  });
  const months = Array.from({length:12}, (_,i) => ({value:String(i),label:i+1+' 月'}));
  function choose(day: string) {
    change(day);
    setOpen(false);
  }
  function go(y: number,m: number) {
    const day = iso(y,m,1);
    move(day>today ? today : day);
  }
  return <AppPopover open={open} onOpenChange={(_,data) => {
    if (data.open) move(value || today);
    setOpen(data.open);
  }}>
    <PopoverTrigger disableButtonEnhancement>
      <Button className={field.control} icon={<CalendarRegular/>} aria-label="生日">{value || '选择生日'}</Button>
    </PopoverTrigger>
    <PopoverSurface className={styles.surface} aria-label="选择生日">
      <div className={styles.controls}>
        <Button appearance="subtle" icon={<ChevronLeftRegular/>} aria-label="上个月" disabled={year===1900 && month===0} onClick={() => go(year,month-1)}/>
        <ChoiceMenu label="年份" options={years} value={String(year)} onChange={y => go(Number(y),month)}/>
        <ChoiceMenu label="月份" options={months} value={String(month)} onChange={m => go(year,Number(m))}/>
        <Button appearance="subtle" icon={<ChevronRightRegular/>} aria-label="下个月" disabled={iso(year,month+1,1)>today} onClick={() => go(year,month+1)}/>
      </div>
      <div className={styles.days}>
        {[...'一二三四五六日'].map(label => <Text key={label} size={200}>{label}</Text>)}
        {Array.from({length},(_,i) => {
          const day = iso(year,month,i+1);
          return <Button key={day} aria-label={day} aria-pressed={day===value} disabled={day>today}
            className={styles.day} appearance={day===value?'primary':'subtle'} size="small"
            style={{gridColumn: (i+offset)%7+1}} onClick={() => choose(day)}
            onKeyDown={event => {
              const step = ({ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7} as Record<string,number>)[event.key];
              if (!step) return;
              event.preventDefault();
              const next = iso(year,month,i+1+step);
              if (next<'1900-01-01' || next>today) return;
              const host = event.currentTarget.parentElement;
              move(next);
              requestAnimationFrame(() => host?.querySelector<HTMLElement>('[aria-label="'+next+'"]')?.focus());
            }}>{i+1}</Button>;
        })}
      </div>
      <Button appearance="subtle" onClick={() => choose('')}>清除生日</Button>
    </PopoverSurface>
  </AppPopover>;
}

export function PersonalFields({ value, change, scopes }: {
  value: PersonalDetails; change: (details: PersonalDetails) => void; scopes: DetailScopes;
}) {
  const styles = useStyles();
  const range = (key: keyof DetailScopes) => audienceLabels[scopes[key]];
  const genders = [{value:'',label:'未设置'},{value:'female',label:'女'},{value:'male',label:'男'},{value:'other',label:'其他'}] as const;
  return <SettingsGroup title="更多资料" rows>
    <SettingRow title="性别" hint={range('gender')}>
      <ChoiceMenu label="性别" options={genders} value={value.gender} onChange={gender => change({...value,gender})}/>
    </SettingRow>
    <SettingRow title="生日" hint={<span className={styles.ranges}>
      <span>月日<span>{range('birthday')}</span></span>
      <span>{value.birthday ? ageOn(value.birthday,new Date().toISOString().slice(0,10))+' 岁' : '年龄'}<span>{range('age')}</span></span>
      <span>星座<span>{range('zodiac')}</span></span>
    </span>}>
      <Birthday value={value.birthday} change={birthday => change({...value,birthday})}/>
    </SettingRow>
    <SettingRow title="地区" hint={range('region')}>
      <Input className={styles.control} aria-label="地区" value={value.region} maxLength={64} onChange={(_,data) => change({...value,region:data.value})}/>
    </SettingRow>
  </SettingsGroup>;
}
