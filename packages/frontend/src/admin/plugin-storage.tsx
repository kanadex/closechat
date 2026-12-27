/*
 * Database inspection for plugins. This page renders only reviewed
 * pending SQL actions and blockers from the reviewed server plan. Applying DDL uses
 * the same server-selected verification as other sensitive admin writes.
 */
import { useEffect, useState } from 'react';
import { Badge, Button, Spinner, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { useSettingsStyles } from '../ui.tsx';
import { AppDisclosure } from '../surface-motion.tsx';
import { ArrowClockwiseRegular, DatabaseRegular } from '@fluentui/react-icons';
import { can, type AdminActor } from '@closechat/shared/admin';
import type { Bundle, PluginSchemaStatus } from '@closechat/shared/plugins';
import { pluginStorageTables, pluginTableName } from '../../../plugin-loader/registry.ts';
import { adminApi, AdminError } from './admin-api.ts';
import type { ActionTokenControl } from './reauth.tsx';
import { useAppToast } from '../feedback.tsx';

const useStyles = makeStyles({
  page: { display: 'grid', gap: '16px', minWidth: 0 },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
  error: { color: tokens.colorStatusDangerForeground1 },
  sql: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, padding: '12px', backgroundColor: tokens.colorNeutralBackground3,
    borderRadius: tokens.borderRadiusMedium, fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, lineHeight: 1.6 },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: tokens.fontSizeBase200, minWidth: 0 },
  cell: { textAlign: 'start', padding: '8px 10px', borderBottom: '1px solid ' + tokens.colorNeutralStroke2, verticalAlign: 'top' },
  head: { textAlign: 'start', padding: '8px 10px', borderBottom: '1px solid ' + tokens.colorNeutralStroke1,
    color: tokens.colorNeutralForeground2, fontWeight: tokens.fontWeightSemibold, whiteSpace: 'nowrap' },
  code: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  tableScroll: { overflowX: 'auto', maxWidth: '100%' },
});

type Props = { actor: AdminActor; ask: ActionTokenControl['ask']; ready: boolean; bundle: Bundle };

export function PluginDatabasePage({ actor, ask, ready, bundle }: Props) {
  const s = useStyles();
  const settings = useSettingsStyles();
  const panel = mergeClasses(settings.panel, settings.padded);
  const toast = useAppToast();
  const allowed = actor.is_root || can(actor.role, 'plugins.write');
  const declared = pluginStorageTables(bundle);
  const [plan, setPlan] = useState<PluginSchemaStatus>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, reload] = useState(0);
  useEffect(() => {
    setPlan(undefined);
    if (!allowed || !ready || !declared.length) return;
    let live = true;
    setError('');
    void adminApi.pluginSchema(bundle.id).then(result => {
      if (!live) return;
      if (result.version !== bundle.version) { setError('插件版本已变化，请返回插件列表刷新。'); return; }
      setPlan(result);
    }).catch(value => { if (live) setError(value instanceof AdminError ? value.message : '无法读取插件数据库结构计划，请稍后重试。'); });
    return () => { live = false; };
  }, [allowed, ready, bundle.id, bundle.version, declared.length, refresh]);
  async function apply() {
    if (!plan || busy || plan.blockers.length || !plan.actions.length) return;
    setBusy(true); setError('');
    try {
      const token = await ask('plugin.schema.apply', plan.targetId);
      if (!token) return;
      const result = await adminApi.applyPluginSchema(plan.pluginId, plan.digest, token);
      setPlan(result);
      toast.success(bundle.name + ' 数据库结构已同步', '已应用 ' + result.applied + ' 项变更。');
    } catch (value) {
      setError(value instanceof AdminError ? value.message : '数据库结构同步未完成，请重新读取计划。');
      reload(n => n + 1);
    } finally { setBusy(false); }
  }
  const pending = plan?.actions ?? [];
  return <div className={s.page} data-plugin-database={bundle.id}>
    <section className={panel}>
      <div className={s.row}>
        <DatabaseRegular /><Text weight="semibold">{bundle.name} 数据库</Text>
        <Button appearance="secondary" icon={<ArrowClockwiseRegular />} disabled={busy} onClick={() => { setError(''); reload(n => n + 1); }}>重新读取</Button>
      </div>
      <Text className={s.muted}>这里只展示插件清单声明的数据表与结构计划。表名由插件标识生成；按账号的表由宿主增加 plugin_account_id 作为主键前缀。同步只允许新增本插件的表、列和索引，不会修改核心表。</Text>
      {!ready ? <Text role="status">宿主插件基础表尚未就绪。请由部署者完成数据库结构升级后再同步插件数据库。</Text> : null}
      {!allowed ? <Text>当前角色只能查看插件数据库结构，同步需要插件管理权限。</Text> : null}
      {error ? <Text role="alert" className={s.error}>{error}</Text> : null}
    </section>
    {bundle.storage?.buckets?.map(bucket=><section className={panel} key={bucket.name}>
      <Text weight="semibold">对象桶 {bucket.name}</Text>
      <Text>每账号 {bucket.quotaBytes.toLocaleString()} 字节</Text>
    </section>)}
    {!declared.length ? <section className={panel}>
      <Text weight="semibold">未声明独立数据表</Text>
      <Text className={s.muted}>{bundle.storage?.kv ? '此插件没有声明自有数据表；命令状态由宿主通用存储保存。' : '此插件没有声明独立数据表，无需同步。'}</Text>
    </section> : null}
    {declared.map(table => {
      const fullName = pluginTableName(bundle.id, table.name);
      const columns = table.scope === 'global' ? table.columns : [{ name: 'plugin_account_id', type: 'binary(16)' as const, nullable: false }, ...table.columns];
      const actions = pending.filter(action => action.table === fullName || action.table === table.name);
      return <section className={panel} key={table.name} data-plugin-table={fullName}>
        <div className={s.row}>
          <Text weight="semibold">{table.name}</Text>
          <code className={s.code}>{fullName}</code>
          <Badge appearance="outline">{table.scope === 'global' ? '全局' : '按账号'}</Badge>
        </div>
        <AppDisclosure title="字段与约束" defaultOpen>
          <div className={s.tableScroll}><table className={s.table}>
            <thead><tr><th className={s.head}>字段</th><th className={s.head}>类型</th><th className={s.head}>可空</th><th className={s.head}>主键</th></tr></thead>
            <tbody>{columns.map(column => <tr key={column.name}>
              <td className={s.cell}><code className={s.code}>{column.name}</code></td>
              <td className={s.cell}><code className={s.code}>{column.type}</code></td>
              <td className={s.cell}>{column.nullable ? '是' : '否'}</td>
              <td className={s.cell}>{table.primary.includes(column.name) || (column.name === 'plugin_account_id' && table.scope !== 'global') ? '是' : '否'}</td>
            </tr>)}</tbody>
          </table></div>
          {table.indexes?.length ? <Text className={s.muted}>索引：{table.indexes.map(index => index.name + '（' + index.columns.join(', ') + (index.unique ? '，唯一' : '') + '）').join('；')}</Text> : null}
        </AppDisclosure>
        {actions.length ? <AppDisclosure title={'待执行语句（' + actions.length + '）'}>
          {actions.map(action => <pre className={s.sql} key={action.sql}>{action.sql}</pre>)}
        </AppDisclosure> : null}
      </section>;
    })}
    {declared.length ? <section className={panel}>
      <div className={s.row}><Text weight="semibold">同步计划</Text>
        {plan ? <Badge appearance="tint">{plan.actions.length} 项待应用</Badge> : null}</div>
      {!ready || !allowed ? null : !plan && !error ? <Spinner label="正在读取数据库结构计划" /> : null}
      {plan ? <>
        {plan.blockers.map(item => <Text key={item} role="alert" className={s.error}>{item}</Text>)}
        {!plan.actions.length && !plan.blockers.length ? <Text role="status">数据库结构已一致{plan.applied ? '，本次应用 ' + plan.applied + ' 项变更' : ''}。</Text> : null}
        {plan.actions.length ? <Text>只添加本插件的表、列和索引。中途失败会保留已完成的步骤，请重新读取剩余差异。</Text> : null}
        {!!plan.actions.length && <AppDisclosure title={'完整执行计划（' + plan.actions.length + '）'}>
          {plan.actions.map(action => <div key={action.sql}>
            <Text size={200} className={s.muted}>{action.table}</Text>
            <pre className={s.sql}>{action.sql}</pre>
          </div>)}
        </AppDisclosure>}
        {plan.blockers.length ? <Text>存在需要人工处理的差异，已阻止同步。</Text> : null}
        {plan.actions.length && !plan.blockers.length ? <div className={s.row}>
          <Button appearance="primary" disabled={!allowed || busy} onClick={() => void apply()}>同步数据库结构</Button>
        </div> : null}
        <AppDisclosure title="核对计划摘要与安装包摘要">
          <p>计划 SHA-256　<code className={s.code}>{plan.digest}</code></p>
          <p>安装包 SHA-256　<code className={s.code}>{plan.packageHash}</code></p>
        </AppDisclosure>
      </> : null}
    </section> : null}
  </div>;
}
