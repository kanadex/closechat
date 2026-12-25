/*
 * Console collections share one set of columns across a fluid desktop table and
 * narrow cards or a local scroll area. Measure the available panel, which also changes when the rail folds.
 * Account selection deliberately requests only the small identity projection.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Button, Tab, TabList, DialogBody, DialogContent, DialogSurface, DialogTitle, Input, Text, makeStyles, tokens,
} from '@fluentui/react-components';
import { ArrowClockwiseRegular, ChevronDoubleLeftRegular, ChevronDoubleRightRegular, ChevronDownRegular, ChevronLeftRegular, ChevronRightRegular, DismissRegular, SearchRegular } from '@fluentui/react-icons';
import { adminRolesForDisplay, type AdminRole, userStatusLabels } from '@closechat/shared/admin';
import { AppDialog, ChoiceMenu } from '../surface-motion.tsx';
import { AvatarView, EmptyState, ErrorState, PageSpinner } from '../ui.tsx';
import { adminApi, type AccountChoice } from './admin-api.ts';

export interface AdminColumn<T> {
  key: string;
  label: string;
  minWidth: number;
  render: (item: T) => ReactNode;
}

const useStyles = makeStyles({
  bar: { display:'flex', gap:'8px', alignItems:'center', flexWrap:'wrap', minWidth:0, flexShrink:0 },
  strip: { minWidth:0, maxWidth:'100%', overflowX:'auto', scrollbarWidth:'thin', overscrollBehaviorX:'contain',
    '& [role=tab]': { flexShrink:0, whiteSpace:'nowrap' } },
  count: { marginLeft:'auto', display:'flex', alignItems:'center', gap:'6px', fontVariantNumeric:'tabular-nums',
    color:tokens.colorNeutralForeground2, whiteSpace:'nowrap' },
  sheet: { overflowX:'auto', maxWidth:'100%', overscrollBehaviorX:'contain', borderRadius:tokens.borderRadiusMedium,
    ':focus-visible': { outline:'2px solid '+tokens.colorBrandStroke1, outlineOffset:'2px' } },
  table: { width:'100%', tableLayout:'fixed', borderCollapse:'collapse', textAlign:'start',
    '& th': { fontSize:tokens.fontSizeBase200, color:tokens.colorNeutralForeground3, fontWeight:tokens.fontWeightMedium,
      textAlign:'start', padding:'10px', backgroundColor:tokens.colorNeutralBackground3 },
    '& td': { padding:'9px 10px', fontVariantNumeric:'tabular-nums', borderTop:'1px solid '+tokens.colorNeutralStroke2, overflowWrap:'anywhere' },
    '@media (hover: hover)': { '& tbody tr:hover': { backgroundColor:tokens.colorNeutralBackground2Hover } } },
  card: { display:'flex', flexDirection:'column', gap:'8px', padding:'12px 0',
    '& + &': { borderTop:'1px solid '+tokens.colorNeutralStroke2 } },
  field: { display:'grid', gridTemplateColumns:'minmax(62px, .32fr) minmax(0,1fr)', gap:'8px', alignItems:'center' },
  label: { color:tokens.colorNeutralForeground3, fontSize:tokens.fontSizeBase200 },
  value: { minWidth:0, overflowWrap:'anywhere' },
  pager: { display:'flex', flexWrap:'wrap', alignItems:'center', gap:'8px', justifyContent:'end', fontVariantNumeric:'tabular-nums' },
  trigger: { width:'100%', maxWidth:'100%', minWidth:0, justifyContent:'space-between', fontWeight:tokens.fontWeightRegular },
  truncate: { whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis', minWidth:0 },
  picker: { display:'flex', flexDirection:'column', gap:'12px', minHeight:0 },
  list: { display:'flex', flexDirection:'column', minHeight:'80px', overflowY:'auto', maxHeight:'50dvh' },
  result: { display:'flex', gap:'10px', justifyContent:'start', textAlign:'start', flexShrink:0, padding:'8px' },
  identity: { minWidth:0, display:'flex', flexDirection:'column', flexGrow:1 },
});

export function AdminDataTable<T>({ items, columns, getRowId, ariaLabel, mobile = 'cards', minWidth = 680 }: {
  items: T[]; columns: AdminColumn<T>[]; getRowId: (item: T) => string; ariaLabel: string; minWidth?: number; mobile?: 'cards' | 'scroll';
}) {
  const styles = useStyles();
  const panel = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const node = panel.current!;
    const measure = () => setWide(node.clientWidth >= minWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [minWidth]);
  const sum = columns.reduce((total, column) => total + column.minWidth, 0);
  return <div ref={panel} style={{ minWidth:0 }}>
    {!wide && mobile === 'scroll' && <Text size={200} className={styles.label}>左右滑动查看更多列</Text>}
    {wide || mobile === 'scroll' ? <div className={styles.sheet}
      {...(!wide ? { role:'region', 'aria-label':ariaLabel+'横向滚动', tabIndex:0 } : {})}>
    <table className={styles.table} style={{ minWidth }} aria-label={ariaLabel}>
      <colgroup>{columns.map(column => <col key={column.key} style={{width:column.minWidth * 100 / sum + '%'}}/>)}</colgroup>
      <thead><tr>{columns.map(column => <th key={column.key} scope="col">{column.label}</th>)}</tr></thead>
      <tbody>{items.map(item => <tr key={getRowId(item)} data-admin-row={getRowId(item)}>
        {columns.map(column => <td key={column.key} data-admin-column={column.key}>{column.render(item)}</td>)}
      </tr>)}</tbody>
    </table></div> : <div role="list" aria-label={ariaLabel}>
      {items.map(item => <article className={styles.card} role="listitem" key={getRowId(item)} data-admin-row={getRowId(item)}>
        {columns.map(column => <div className={styles.field} key={column.key} data-admin-column={column.key}>
          <span className={styles.label}>{column.label}</span>
          <div className={styles.value}>{column.render(item)}</div>
        </div>)}
      </article>)}
    </div>}
  </div>;
}

export function ListTabs<T extends string>({ label, value, options, select, count, refresh, children }: {
  label: string; value: T; options: readonly { value: T; label: string }[]; select: (next: T) => void;
  count?: number | undefined; refresh?: () => void; children?: ReactNode;
}) {
  const styles = useStyles();
  return <div className={styles.bar}>
    <div className={styles.strip}>
      <TabList aria-label={label} selectedValue={value} onTabSelect={(_,data) => {
        const next = options.find(item => item.value === data.value);
        if (next && next.value !== value) select(next.value);
      }}>
        {options.map(item => <Tab key={item.value} value={item.value}>{item.label}</Tab>)}
      </TabList>
    </div>
    {refresh && <div className={styles.count}>
      <Text size={200} role="status">{count === undefined ? '' : '共 '+count.toLocaleString()+' 条'}</Text>
      <Button appearance="subtle" icon={<ArrowClockwiseRegular/>} aria-label="刷新列表" title="刷新列表" onClick={refresh}/>
    </div>}
    {children}
  </div>;
}

export function Pager({ offset, total, size, go, resize }: {
  offset:number; total:number; size:number; go:(offset:number)=>void; resize?:(size:number)=>void;
}) {
  const styles = useStyles();
  if (!total && !offset) return null;
  const last = Math.max(0, Math.floor((total - 1) / size) * size);
  return <div className={styles.pager}>
    {resize && <ChoiceMenu label="每页条数" value={String(size)} onChange={value=>resize(Number(value))}
      options={[10,20,30,50].map(limit=>({ value:String(limit), label:'每页 '+limit+' 条' }))}/>}
    <Text size={200}>{offset < total ? (offset+1)+'–'+Math.min(total,offset+size)+' / '+total : '共 '+total+' 条'}</Text>
    {(offset || total > size) ? <div style={{display:'flex'}}>
      {resize && <Button appearance="subtle" aria-label="首页" icon={<ChevronDoubleLeftRegular/>} disabled={!offset} onClick={()=>go(0)}/>}
      <Button appearance="subtle" aria-label="上一页" icon={<ChevronLeftRegular/>}
        disabled={!offset} onClick={() => go(Math.max(offset-size,0))}/>
      <Button appearance="subtle" aria-label="下一页" icon={<ChevronRightRegular/>}
        disabled={offset>=last} onClick={() => go(offset+size)}/>
      {resize && <Button appearance="subtle" aria-label="末页" icon={<ChevronDoubleRightRegular/>} disabled={offset>=last} onClick={()=>go(last)}/>}
    </div> : null}
  </div>;
}

export function AccountPicker({ label, value, onChange, exclude, disabled, role }: {
  label:string; value:AccountChoice|null; onChange:(user:AccountChoice|null)=>void; exclude?:string; disabled?:boolean; role?:AdminRole;
}) {
  const styles = useStyles();
  const [open,setOpen] = useState(false);
  const [query,setQuery] = useState('');
  const [offset,setOffset] = useState(0);
  const [retry,setRetry] = useState(0);
  const [page,setPage] = useState<{users:AccountChoice[];total:number}|null>(null);
  const [error,setError] = useState('');
  useEffect(() => {
    if (!open) return;
    let current = true;
    const term = query.trim().toLowerCase();
    setPage(null);
    setError('');
    const timer = window.setTimeout(() => {
      void adminApi.accounts(term,offset).then(data => { if (current) setPage(data); })
        .catch(reason => { if (current) setError(reason instanceof Error ? reason.message : '无法读取账号'); });
    }, term ? 220 : 0);
    return () => { current=false; window.clearTimeout(timer); };
  }, [open,query,offset,retry]);
  const choose = (row:AccountChoice|null) => { onChange(row); setOpen(false); };
  return <>
    <Button type="button" className={styles.trigger} iconPosition="after" icon={<ChevronDownRegular/>}
      aria-label={label} aria-haspopup="dialog" disabled={!!disabled}
      onClick={() => { setQuery(''); setOffset(0); setOpen(true); }}>
      {value && <AvatarView name={value.nickname || value.username} size={20} src={value.avatar}/>}
      <span className={styles.truncate} title={value?.username}>{value ? value.username : exclude ? '选择用户' : '全部操作者'}</span>
    </Button>
    <AppDialog open={open} onOpenChange={(_, data) => setOpen(data.open)}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle action={<Button appearance="subtle" aria-label="关闭选择器" icon={<DismissRegular/>} onClick={() => setOpen(false)}/>}>
            {label}
          </DialogTitle>
          <DialogContent className={styles.picker}>
            <Input aria-label="搜索用户" contentBefore={<SearchRegular/>} placeholder="搜索用户名或昵称开头" maxLength={48}
              value={query} onChange={(_,data) => { setQuery(data.value); setOffset(0); }}/>
            <div className={styles.list} key={offset+query}>
              {error ? <ErrorState message={error} onRetry={() => setRetry(retry+1)}/> : !page ? <PageSpinner/> :
                !page.users.length ? <EmptyState title="没有匹配的账号"/> : page.users.map(row => {
                  const reason = !exclude ? '' : row.is_root ? '根管理员' : row.account_id === exclude ? '当前账号'
                    : row.status !== 'active' ? userStatusLabels[row.status] : role && row.roles.includes(role) ? '已有此角色' : '';
                  const roles = row.is_root ? '根管理员' : row.roles.map(item => adminRolesForDisplay[item as AdminRole]).join('、');
                  return <Button key={row.account_id} appearance="subtle" className={styles.result} disabled={!!reason}
                    aria-pressed={value?.account_id === row.account_id} onClick={() => choose(row)}>
                    <AvatarView name={row.nickname || row.username} size={40} src={row.avatar}/>
                    <span className={styles.identity}>
                      <Text weight="semibold" style={{overflowWrap:'anywhere'}}>{row.username}</Text>
                      {row.nickname && row.nickname !== row.username &&
                        <Text size={200} className={styles.truncate} title={row.nickname}>{row.nickname}</Text>}
                      {roles && !row.is_root && <Text size={200} className={styles.label}>{roles}</Text>}
                    </span>
                    <Text size={200} style={{flexShrink:0}}>{reason || (row.is_root ? roles :
                      row.status !== 'active' ? userStatusLabels[row.status] : value?.account_id === row.account_id ? '已选择' : '')}</Text>
                  </Button>;
                })}
            </div>
            {page && <Pager size={8} total={page.total} offset={offset} go={setOffset}/>}
            {value && <Button onClick={() => choose(null)}>清除选择</Button>}
          </DialogContent>
        </DialogBody>
      </DialogSurface>
    </AppDialog>
  </>;
}
