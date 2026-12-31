/** Keep manual enrollment available without displaying the secret twice. */
import { useEffect, useRef, useState } from 'react';
import { Text, makeStyles, tokens } from '@fluentui/react-components';
import { otpauthUri } from './totp.ts';
import { AppDisclosure } from '../surface-motion.tsx';
import { SettingsPanel } from '../ui.tsx';
import { CopyBlock } from './setup-guide.tsx';

const useStyles = makeStyles({
  group: { display:'grid', gridTemplateColumns:'minmax(0,1fr)', gap:tokens.spacingVerticalM },
  details: {
    '& button[aria-expanded]': { minHeight:'44px', paddingInline:'16px', borderRadius:tokens.borderRadiusXLarge },
  },
  parameters: {
    display:'grid', gridTemplateColumns:'minmax(0,1fr)', gap:tokens.spacingVerticalS,
    padding:'0 12px 12px', color:tokens.colorNeutralForeground2,
  },
  time: { display:'grid', gap:tokens.spacingVerticalXS },
  hint: { color: tokens.colorNeutralForeground3 },
  clock: { display: 'flex', flexWrap: 'wrap', gap: '4px 16px', color: tokens.colorNeutralForeground2, fontVariantNumeric: 'tabular-nums' },
});

export function TotpSetup({ secret, account, serverTimeMs }: { secret: string; account: string; serverTimeMs?: number | undefined }) {
  const styles = useStyles();
  if (!secret) {
    return <Text size={200} className={styles.hint}>正在生成验证器密钥…</Text>;
  }
  return (
    <section className={styles.group} aria-label="绑定验证器">
      <Text>在验证器中添加账号，输入以下密钥。</Text>
      <CopyBlock label="验证器密钥" value={secret}/>
      <SettingsPanel rows>
        <AppDisclosure className={styles.details} title="手动设置与导入链接">
          <div className={styles.parameters}>
            <Text size={200}>选择基于时间的动态码，每 30 秒更新一次，使用 SHA-1 和 6 位数字。</Text>
            <CopyBlock label="验证器导入链接" value={otpauthUri(secret,account || 'admin')}/>
          </div>
        </AppDisclosure>
      </SettingsPanel>
      <div className={styles.time}>
        <ServerClock serverTimeMs={serverTimeMs}/>
        <Text size={200} className={styles.hint}>若动态码一直无效，请开启设备的自动校时。</Text>
      </div>
    </section>
  );
}
/** Ticking server clock; a TOTP code is only valid inside the window this clock defines. */
export function ServerClock({ serverTimeMs }: { serverTimeMs?: number | undefined }) {
  const styles = useStyles();
  const anchor = useRef({ browser: Date.now(), server: serverTimeMs ?? Date.now() });
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const now = anchor.current.server + (tick - anchor.current.browser);
  const remaining = 30 - (Math.floor(now / 1000) % 30);
  return (
    <Text size={200} className={styles.clock}>
      <span>服务器时间 {new Date(now).toLocaleTimeString('zh-CN', { hour12: false })}</span>
      <span>动态码将在 {remaining} 秒后更新</span>
    </Text>
  );
}
