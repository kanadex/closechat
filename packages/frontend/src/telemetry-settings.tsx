import { useSyncExternalStore } from 'react';
import { Switch, Text } from '@fluentui/react-components';
import { SettingsGroup, SettingRow } from './ui.tsx';
import { subscribeTelemetry, telemetryState, setTelemetry } from './telemetry.ts';
import { project } from './project.ts';

const categories = [
  ['errors','错误报告','发送异常类型与程序中的出错位置。'],
  ['performance','性能追踪','抽样记录启动、连接与界面响应耗时。'],
  ['sessions','会话健康度','统计应用打开次数及发生异常的会话比例。'],
] as const;

export function TelemetrySettings() {
  const {status,surface,policy,preferences,persistent} = useSyncExternalStore(subscribeTelemetry, telemetryState);
  const destination = policy?.dsn ? new URL(policy.dsn).host : '';
  return <SettingsGroup title="Sentry 遥测" rows>
    {categories.map(([key,title,hint]) =>
      <SettingRow key={key} title={title} hint={policy?.[key] === false ? '此实例已停用该项。' : hint}>
        <Switch aria-label={title} checked={preferences[key] && policy?.[key] !== false && status !== 'disabled'}
          disabled={status === 'disabled' || policy?.[key] === false}
          onChange={(_,data)=>setTelemetry(key,data.checked)}/>
      </SettingRow>)}
    <SettingRow title="隐私政策" href={project.privacy} hint={<>
      {status === 'ready' ? '接收服务为 ' + destination + '。' : statusText[status]+'。'}
      仅适用于此浏览器的{surface === 'admin-web' ? '管理端' : '聊天端'}，不发送消息内容。
      {!persistent && <Text>浏览器无法保存偏好，本次设置仅在当前页面有效。</Text>}
    </>}/>
  </SettingsGroup>;
}

export const statusText = {
  ready:'接收地址已配置', unconfigured:'此实例尚未配置接收地址', disabled:'此实例已关闭遥测',
  loading:'正在获取遥测设置', offline:'无法读取实例设置，本次未发送遥测',
};
