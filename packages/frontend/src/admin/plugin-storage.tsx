/*
 * Database inspection for core features and plugins. Both pages render only reviewed
 * pending SQL actions and blockers from the reviewed server plan. Applying DDL uses
 * the same server-selected verification as other sensitive admin writes.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Button, Input, Spinner, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { PageHeader, SettingsBody, SettingsGroup, SettingsPanel, useSettingsStyles, ErrorState } from '../ui.tsx';
import { AppDisclosure, ChoiceMenu } from '../surface-motion.tsx';
import { formatDateTime } from '../format.ts';
import type { CommunityPlan } from '@closechat/shared/admin';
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
        <PendingSql actions={actions}/>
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

const purposes: Record<string,string> = {
  message_reactions: '消息回应与可见回执',
  profile_options: '资料展示与搜索偏好',
  friend_applications: '好友申请时间与验证信息',
  notice_receipts: '服务通知回执',
  activity_delta: '待汇总事件',
  activity_daily: '每日账号活动',
  activity_context: '会话活动汇总',
  activity_history: '旧版活跃记录与迁移进度',
  activity_latest: '最近活跃日期',
  activity_totals: '跨节点活跃统计',
  activity_writers: '流量采集进度',
  activity_flushes: '批量写入日志',
};

export function useDatabasePlan(owner: string | undefined, visible: boolean) {
  const [plan,setPlan] = useState<CommunityPlan>();
  const [problem,setProblem] = useState('');
  const [busy,setBusy] = useState(false);
  const [checking,setChecking] = useState(false);
  const [generation,update] = useState(0);
  const ticket = useRef(0);
  const toast = useAppToast();
  const refresh = useCallback(() => update(n => n+1),[]);
  useEffect(() => {
    setPlan(undefined);
    setProblem('');
    return () => { ticket.current++; };
  },[owner]);
  useEffect(() => {
    if (!owner) return;
    const id = ++ticket.current;
    setChecking(true);
    void adminApi.schema().then(value => {
      if (ticket.current!==id) return;
      setPlan(value);
      setProblem('');
    }).catch(error => {
      if (ticket.current===id) setProblem(error instanceof AdminError ? error.message : '暂时无法读取当前结构，请检查服务权限并刷新。');
    }).finally(() => { if (ticket.current===id) setChecking(false); });
    return () => { if (ticket.current===id) ticket.current++; };
  },[owner,generation,visible]);
  const count = (plan?.actions.length ?? 0)+(plan?.blockers.length ?? 0);
  const attention = problem ? { value: '!' as const, description: '数据库检查失败' }
    : count ? { value: count, description: '数据库有 ' + count + ' 项待处理' } : undefined;
  async function apply(ask: ActionTokenControl['ask']) {
    if (!plan || busy || checking || problem || !plan.actions.length || plan.blockers.length) return;
    const id = ++ticket.current;
    setBusy(true);
    try {
      const proof = await ask('community.sync',plan.target,'数据是重要的，请在开始之前请确认已经备份当前的数据库。将会执行 '+plan.actions.length+
        ' 项结构变更。计划 '+plan.digest.slice(0,12));
      if (!proof || id!==ticket.current) return;
      const result = await adminApi.syncSchema(plan.digest,proof);
      if (id!==ticket.current) return;
      setPlan(result);
      toast.success('数据库结构已同步','已执行 '+result.applied+' 项，复查无差异。');
    } catch (error) {
      if (id===ticket.current) {
        setProblem(error instanceof AdminError ? error.message : '无法确认执行结果，请重新检查剩余差异。');
        toast.error('同步未完成',error);
      }
    } finally { setBusy(false); }
  }
  return { plan, attention, problem, checking, busy, refresh, apply };
}

const useDatabaseStyles = makeStyles({
  metrics: { display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', paddingBlock: tokens.spacingVerticalL },
  metric: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: 0,
    '& + &': { borderInlineStartWidth: '1px', borderInlineStartStyle: 'solid', borderInlineStartColor: tokens.colorNeutralStroke2, paddingInlineStart: tokens.spacingHorizontalL } },
  heading: { display:'flex', flexWrap:'wrap', gap:'8px', alignItems:'center', justifyContent:'space-between' },
  summary: { display:'flex', gap:'6px', flexWrap:'wrap', alignItems:'center', minWidth:0 },
  guidance: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, alignItems: 'flex-start' },
  stack: { display:'grid', minWidth:0, gap:'12px', overflowWrap:'anywhere' },
  digest: { overflowWrap:'anywhere', color:tokens.colorNeutralForeground3, fontFamily:tokens.fontFamilyMonospace },
  fields: { minWidth:'510px', width:'100%', tableLayout:'fixed', borderCollapse:'collapse' },
  attention: { color:tokens.colorStatusWarningForeground1 },
});

export function PendingSql({actions,title}:{actions:readonly {sql:string}[];title?:string}) {
  const s=useStyles();
  return actions.length ? <AppDisclosure title={title??'待执行语句（'+actions.length+'）'}>
    {actions.map(({sql})=><pre key={sql} className={s.sql}>{sql}</pre>)}
  </AppDisclosure> : null;
}

export function SchemaStatus({blocked,pending,problem,checking}:{
  blocked:boolean; pending:boolean; problem?:boolean; checking?:boolean;
}) {
  return <Badge appearance="tint" color={problem || blocked?'danger':pending?'warning':'success'}>
    {problem?'需重新检查':checking?'检查中':blocked?'存在阻塞':pending?'待同步':'结构一致'}
  </Badge>;
}

export function SchemaReview({plan,database,problem,checking=false,actions}:{
  plan:Omit<CommunityPlan,'target'|'applied'> & {applied?:number};
  database?:string;
  problem?:string;
  checking?:boolean;
  actions?:React.ReactNode;
}) {
  const s = useStyles();
  const styles = useDatabaseStyles();
  const settings = useSettingsStyles();
  const [filter,select] = useState('all');
  const [query,search] = useState('');
  const rows = plan.tables.map(table => {
    const actions = plan.actions.filter(action => action.table===table.name);
    const blockers = plan.blockers.filter(text => text.startsWith(table.name+'.') || text.startsWith(table.name+':'));
    const rank = blockers.length ? 0 : actions.length ? 1 : 2;
    return { table, actions, blockers, rank, title:purposes[table.name] ?? table.name };
  }).sort((a,b) => a.rank-b.rank);
  const filtered = rows.filter(({table,title,rank}) => (filter==='all' || (filter==='pending'?rank<2:rank===2)) &&
    [title,table.name,...table.columns.map(column => column.name)].some(text => text.toLowerCase().includes(query.trim().toLowerCase())));
  const blocked = !!plan.blockers.length;
  const pending = !!plan.actions.length;
  const consistent = !blocked && !pending;
  return <>
    <SettingsGroup title={database??"业务库"}>
      <div className={styles.heading}>
        <div className={s.row}>
          <DatabaseRegular/>
          <Text weight="semibold">{database?'数据表':'业务扩展表'}（{plan.tables.length} 张）</Text>
          <SchemaStatus problem={!!problem} blocked={!!blocked} pending={!!pending} checking={checking}/>
        </div>
        <Text size={200} className={s.muted}>上次检查 {formatDateTime(plan.checkedAt)}</Text>
      </div>
      {!database && <Text size={200} className={s.muted}>仅检查下方列出的扩展表。完整结构请在服务器上运行 closechat db plan 核对。</Text>}
      {!database && !plan.tables.some(table => table.name === 'message_reactions') &&
        <Text className={styles.attention}>本次未检查消息回应表，请核对管理服务版本和业务库基础表。</Text>}
      <div className={styles.metrics}>
        {(['已就绪','待应用','阻塞项'] as const).map((label,i) => <div key={label} className={styles.metric}>
          <Text size={200} className={s.muted}>{label}</Text>
          <Text size={600} weight="semibold">{[rows.filter(row => row.rank===2).length,plan.actions.length,plan.blockers.length][i]}</Text>
        </div>)}
      </div>
      {blocked && <><Text weight="semibold">请先处理以下差异，再重新检查</Text>
        {plan.blockers.map(reason => <Text className={s.error} role="alert" key={reason}>{reason}</Text>)}</>}
      {pending ? <>
        <div className={styles.guidance} data-sync-guidance="">
          <Text>{database?'已有数据请先备份。':'请先备份业务库。'}同步只添加下方列出的表、字段和索引。中断后已完成的变更会保留，可重新检查并继续。</Text>
          <Text size={200} className={s.muted}>{database?'同步使用刚才核对的配置。':'同步使用当前数据库连接，不受未保存的环境配置影响。'}</Text>
        </div>
      </> : consistent && !problem ? <Text role="status">{database?'数据库结构已就绪。':
        (plan.applied ? '本次已应用 '+plan.applied+' 项，复查无差异。' : '本次检查的扩展表均已就绪。')+'聊天节点将在复查后自动启用相关功能。'}</Text> : null}
      {actions}
      <AppDisclosure title="核对计划摘要">
        <code className={styles.digest}>{plan.digest}</code>
      </AppDisclosure>
    </SettingsGroup>
    <div className={styles.heading}>
      <Text weight="semibold" size={400}>表结构与变更</Text>
      <div className={styles.summary}>
        <Input aria-label="搜索表和字段" placeholder="搜索表和字段" value={query} onChange={(_,data) => search(data.value)}/>
        <ChoiceMenu label="筛选结构状态" value={filter} onChange={select}
          options={[{value:'all',label:'全部'},{value:'pending',label:'待处理'},{value:'ready',label:'已就绪'}]}/>
      </div>
    </div>
    {filtered.length===0 && <Text className={s.muted}>没有符合当前筛选的表</Text>}
    <div className={styles.stack}>
      {filtered.map(({table,title,actions,blockers,rank}) =>
        <section className={settings.group} key={table.name} aria-label={title} data-business-table={table.name}>
          <SettingsPanel>
            <div className={styles.heading}>
              <Text weight="semibold">{title}</Text>
              <Badge appearance="tint" color={rank===0?'danger':rank===1?'warning':'success'}>
                {blockers.length ? '阻塞 '+blockers.length : actions.length ? (table.exists?'待更新':'待创建') : '已就绪'}
              </Badge>
            </div>
            <div className={s.row}><code className={s.code}>{table.name}</code><Text size={200} className={s.muted}>{table.columns.length} 个字段</Text></div>
            <AppDisclosure title="字段与约束" defaultOpen={!database && rank < 2}>
              <div className={styles.stack}>
                <div className={s.tableScroll} role="region" aria-label={title+'字段对照'} tabIndex={0}>
                  <table className={styles.fields}><thead><tr>
                    {['字段','当前结构','目标结构'].map(name => <th className={s.head} key={name}>{name}</th>)}
                  </tr></thead><tbody>
                    {table.columns.map(column => <tr key={column.name}>
                      <td className={s.cell}><code>{column.name}</code></td>
                      <td className={s.cell}>{column.actual ? column.actual+(column.required?' NOT NULL':' NULL') : <Text className={styles.attention}>缺失</Text>}</td>
                      <td className={s.cell}><code>{column.definition}</code></td>
                    </tr>)}
                  </tbody></table>
                </div>
                {table.constraints.map(value => <code className={s.code} key={value}>{value}</code>)}
              </div>
            </AppDisclosure>
            <PendingSql actions={actions}/>
          </SettingsPanel>
        </section>)}
    </div>
  </>;
}

export function DatabasePage({ state, ask }: { state: ReturnType<typeof useDatabasePlan>; ask: ActionTokenControl['ask'] }) {
  const { plan, busy, checking, problem, refresh, apply } = state;
  const s = useStyles();
  return <>
    <PageHeader title="数据库同步" actions={<Button disabled={checking || busy} appearance="subtle"
      icon={<ArrowClockwiseRegular/>} aria-label="重新检查" title="重新检查" onClick={refresh}/>}/>
    <SettingsBody loading={checking && !plan}>
      {problem && <ErrorState message={problem} onRetry={refresh}/>}
      {plan && <>
        <SchemaReview plan={plan} checking={checking} problem={problem}
          actions={plan.actions.length>0 && <div>
            <Button appearance="primary" disabled={busy || checking || !!problem || !!plan.blockers.length}
              icon={busy?<Spinner size="tiny"/>:<DatabaseRegular/>} onClick={() => void apply(ask)}>
              {busy?'等待验证与复查':'验证并同步 '+plan.actions.length+' 项'}
            </Button>
          </div>}/>
        <Text className={s.muted}>插件自有表请到对应插件的数据结构页管理。完整安装、密钥库与审计库升级请使用部署命令。</Text>
      </>}
    </SettingsBody>
  </>;
}
