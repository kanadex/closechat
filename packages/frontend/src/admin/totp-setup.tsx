/** Keep manual enrollment available without displaying the secret twice. */
import { useEffect, useRef, useState } from 'react';
import { Text, makeStyles, tokens } from '@fluentui/react-components';
import { otpauthUri } from './totp.ts';
import { AppDisclosure } from '../surface-motion.tsx';

const useStyles = makeStyles({
  block: {
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', wordBreak: 'break-all',
    backgroundColor: tokens.colorNeutralBackground3, padding: '8px 10px', borderRadius: tokens.borderRadiusMedium,
    userSelect: 'all',
  },
  group: { display: 'flex', flexDirection: 'column', gap: '6px' },
  hint: { color: tokens.colorNeutralForeground3 },
  clock: { display: 'flex', flexWrap: 'wrap', gap: '4px 16px', color: tokens.colorNeutralForeground2, fontVariantNumeric: 'tabular-nums' },
});

export function TotpSetup({ secret, account, serverTimeMs }: { secret: string; account: string; serverTimeMs?: number | undefined }) {
  const styles = useStyles();
  if (!secret) {
    return <Text size={200} className={styles.hint}>正在生成验证器密钥…</Text>;
  }
  return (
    <div className={styles.group}>
      <Text size={200}>在验证器中添加账号，输入以下密钥。</Text>
      <div className={styles.block}>{secret}</div>
      <AppDisclosure title="手动设置与导入链接">
        <Text size={200}>按时间生成，6 位数字，每 30 秒更新，使用 SHA-1。</Text>
        <div className={styles.block}>{otpauthUri(secret, account || 'admin')}</div>
      </AppDisclosure>
      <ServerClock serverTimeMs={serverTimeMs} />
      <Text size={200} className={styles.hint}>如果动态码一直无效，请检查设备是否已开启自动设置时间。</Text>
    </div>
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
