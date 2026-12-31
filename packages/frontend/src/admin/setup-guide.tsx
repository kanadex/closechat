import { Button, Text, Tooltip, makeStyles, tokens } from '@fluentui/react-components';
import { CopyRegular } from '@fluentui/react-icons';
import { useCopyText } from '../feedback.tsx';
import { SettingsGroup } from '../ui.tsx';

const useStyles = makeStyles({
  block: {
    display:'grid', gridTemplateColumns:'minmax(0,1fr) auto', alignItems:'center',
    gap:tokens.spacingHorizontalS, padding:'8px 10px 8px 16px',
    borderRadius:tokens.borderRadiusLarge, backgroundColor:'var(--setup-block, '+tokens.colorNeutralBackground2+')',
    border:'1px solid '+tokens.colorNeutralStroke3,
    '& code': {
      fontFamily:tokens.fontFamilyMonospace, fontSize:tokens.fontSizeBase300,
      lineHeight:tokens.lineHeightBase500, overflowWrap:'anywhere', userSelect:'all',
    },
    '@media (hover: hover) and (pointer: fine)': {
      '& button': { opacity:0, transitionProperty:'opacity', transitionDuration:tokens.durationNormal },
      '&:hover button': { opacity:1 },
      '&:focus-within button': { opacity:1 },
    },
    '@media (prefers-reduced-motion: reduce)': { '& button': { transitionDuration:'0ms' } },
  },
  note: { color:tokens.colorNeutralForeground2, overflowWrap:'anywhere' },
  line: { lineHeight:tokens.lineHeightBase500, overflowWrap:'anywhere' },
  help: { display:'grid', gridTemplateColumns:'minmax(0,1fr)', gap:tokens.spacingVerticalS },
});

export function CopyBlock({label, value}:{label:string;value:string}) {
  const styles=useStyles();
  const copy=useCopyText();
  return <div className={styles.block}>
    <code>{value}</code>
    <Tooltip relationship="label" content={'复制'+label}>
      <Button type="button" icon={<CopyRegular/>} aria-label={'复制'+label} onClick={()=>void copy(value,label)}/>
    </Tooltip>
  </div>;
}

export function EnrollmentCommands() {
  const styles=useStyles();
  return <>
    <div className={styles.help} role="status">
      <Text>在服务器上查看管理入口</Text>
      <CopyBlock label="状态查询命令" value="clct status"/>
    </div>
    <div className={styles.help}>
      <Text>建立安全连接后，用安装账号获取初始化令牌</Text>
      <CopyBlock label="获取令牌命令" value="clct admin token"/>
    </div>
  </>;
}

// The browser knows the SSH host candidate, but not the server account or an external port mapping.
function forwardingCommand(entry:URL,host:string) {
  if (entry.protocol!=='http:' || entry.origin===location.origin) return;
  const server=location.hostname.replace(/^\[|\]$/g,'');
  if (/^(localhost$|127\.|::1$)/i.test(server) || !/^[a-z0-9:][a-z0-9._:-]*$/i.test(server)) return;
  const target=host==='::' || host==='0.0.0.0' ? entry.hostname : host.includes(':') ? '['+host+']' : host;
  const port=entry.port || '80';
  return 'ssh -N -L '+entry.hostname+':'+port+':'+target+':'+port+' '+server;
}

export function RootInstructions({url,host,manual,managed}:{
  url:string;host:string;manual:boolean;managed:boolean;
}) {
  const styles=useStyles();
  const tunnel=forwardingCommand(new URL(url),host);
  return <>
    {manual && <SettingsGroup title="启动服务">
      <Text className={styles.line}>数据库已就绪。请在服务器上打开两个终端，分别运行以下命令。</Text>
      <CopyBlock label="聊天服务启动命令" value="clct run serve"/>
      <CopyBlock label="管理服务启动命令" value="clct run admin"/>
    </SettingsGroup>}
    <SettingsGroup title="获取一次性初始化令牌">
      <Text className={styles.line}>{!manual && '数据库已就绪，聊天和管理服务会自动启动。'}请用安装 CloseChat 的账号在服务器上运行以下命令。</Text>
      <CopyBlock label="获取令牌命令" value="clct admin token"/>
      <Text className={styles.note}>配置密钥已失效。初始化令牌自签发起 60 分钟内有效，创建账号后立即失效。</Text>
    </SettingsGroup>
    <SettingsGroup title="打开管理面板">
      {tunnel ? <>
        <Text className={styles.line}>如果浏览器就在服务器上，直接打开下方管理地址即可。远程部署时，请先在自己的电脑上运行以下命令，保持 SSH 连接。</Text>
        <CopyBlock label="SSH 转发命令" value={tunnel}/>
        <Text className={styles.note}>默认用本机用户名连接当前服务器。若 SSH 账号不同，请在命令末尾的地址前加上 <code>用户名@</code>。若 SSH 和面板使用不同地址，请换成实际的 SSH 地址。</Text>
      </> : <Text className={styles.line}>管理服务就绪后，点击右下角的箭头或打开以下地址。</Text>}
      <CopyBlock label="管理面板地址" value={url}/>
      <Text className={styles.line}>{tunnel && '连接后，点击右下角的箭头。'}填入令牌，设置根管理员用户名和口令。将页面上的密钥添加到验证器，再输入 6 位动态码。</Text>
    </SettingsGroup>
    <SettingsGroup title="服务还没就绪？">
      <Text className={styles.line}>在服务器上查看服务状态和监听地址。配置已保存，无需重新同步数据库。</Text>
      <CopyBlock label="状态查询命令" value="clct status"/>
      {managed && <>
        <Text className={styles.note}>如果服务注册失败，排除故障后再运行以下命令。</Text>
        <CopyBlock label="重新注册服务命令" value="clct service install --confirm"/>
      </>}
    </SettingsGroup>
  </>;
}
