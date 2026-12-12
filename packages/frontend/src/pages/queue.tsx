/*
 * The queue page. One message is one collapsible group; attachments stay as rows with
 * their own names and progress. Cancelling removes the whole message, never a single
 * attachment, because the server accepts media only as part of a message.
 */
import { useEffect, useMemo, useState } from 'react';
import { Button, ProgressBar, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ChevronRightRegular, ImageRegular } from '@fluentui/react-icons';
import { conversationsStore, outboxStore, useStore } from '../stores.ts';
import { pendingAttachmentCount, toQueueGroups, type QueueGroup } from '../queue-model.ts';
import { sharedChat } from '../session-channel.ts';
import { EmptyState, PageHeader } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';

const useStyles = makeStyles({
  page: { display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1 },
  body: { flexGrow: 1, overflowY: 'auto', minHeight: 0 },
  // 宽屏不把每一行拉满：与原型一致，内容居中并限制在可读宽度。
  inner: { width: '100%', maxWidth: '720px', marginInline: 'auto' },
  group: { borderBottom: '1px solid ' + tokens.colorNeutralStroke3 },
  head: { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 8px 6px 4px' },
  toggle: {
    display: 'flex', alignItems: 'center', gap: '8px', flexGrow: 1, minWidth: 0, padding: '6px 8px',
    background: 'none', border: 'none', font: 'inherit', color: 'inherit', textAlign: 'start', cursor: 'pointer',
    borderRadius: tokens.borderRadiusSmall,
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' },
  },
  chevron: { flexShrink: 0, color: tokens.colorNeutralForeground3, transitionProperty: 'transform',
    transitionDuration: tokens.durationNormal, transitionTimingFunction: tokens.curveEasyEase },
  chevronOpen: { transform: 'rotate(90deg)' },
  who: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flexGrow: 1 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: tokens.fontWeightSemibold },
  meta: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  pct: { flexShrink: 0, fontVariantNumeric: 'tabular-nums', color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  panel: { display: 'grid', gridTemplateRows: '0fr', transitionProperty: 'grid-template-rows',
    transitionDuration: tokens.durationNormal, transitionTimingFunction: tokens.curveEasyEase,
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0ms' } },
  panelOpen: { gridTemplateRows: '1fr' },
  panelInner: { overflow: 'hidden' },
  files: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '2px 12px 12px 38px' },
  file: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 },
  thumb: {
    flexShrink: 0, width: '28px', height: '28px', display: 'grid', placeItems: 'center',
    borderRadius: tokens.borderRadiusSmall, border: '1px solid ' + tokens.colorNeutralStroke3,
    backgroundColor: tokens.colorNeutralBackground2, color: tokens.colorNeutralForeground3,
  },
  fileMain: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, flexGrow: 1 },
  fileName: { fontSize: tokens.fontSizeBase300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  fileMeta: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase100, fontVariantNumeric: 'tabular-nums' },
});

function sizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}

export function QueuePage() {
  const styles = useStyles();
  const views = useStore(outboxStore);
  const conversations = useStore(conversationsStore).conversations;
  const toast = useAppToast();
  const groups = useMemo(() => toQueueGroups(views, (id) =>
    conversations.find(entry => entry.conversation_id === id)?.peer_username ?? '会话'), [views, conversations]);
  const [open, setOpen] = useState<string[]>([]);
  const pending = pendingAttachmentCount(views);
  // 队列是异步到达的：首条进入时展开一次，之后由用户决定。
  useEffect(() => {
    setOpen(previous => previous.length || !groups.length ? previous : [groups[0]!.id]);
  }, [groups]);

  function toggle(group: QueueGroup) {
    setOpen(previous => previous.includes(group.id)
      ? previous.filter(id => id !== group.id)
      : [...previous, group.id]);
  }

  return <div className={styles.page}>
    <PageHeader title="队列" subtitle={pending ? pending + ' 个附件待发送' : '没有正在上传的附件'} />
    <div className={styles.body}>
      <div className={styles.inner}>
      {groups.length === 0
        ? <EmptyState title="没有正在上传的附件" description="发送图片后，进度会显示在这里" />
        : groups.map(group => {
          const expanded = open.includes(group.id);
          return <section key={group.id} className={styles.group} data-queue-group={group.id}>
            <div className={styles.head}>
              <button type="button" className={styles.toggle} aria-expanded={expanded}
                aria-controls={'queue-panel-' + group.id} id={'queue-toggle-' + group.id}
                onClick={() => toggle(group)} data-queue-toggle>
                <ChevronRightRegular className={mergeClasses(styles.chevron, expanded && styles.chevronOpen)} />
                <span className={styles.who}>
                  <span className={styles.name}>{group.label}</span>
                  <span className={styles.meta}>
                    {group.status === 'failed' ? '发送失败' : group.status === 'sending' ? '正在发送' : '正在上传'}
                    {' · '}{group.files.length} 个附件
                  </span>
                </span>
                <span className={styles.pct}>{Math.round(group.progress * 100)}%</span>
              </button>
              {group.status === 'failed'
                ? <Button size="small" appearance="secondary" data-queue-retry
                  onClick={() => { void sharedChat.retryOutbox(group.id).catch(() => toast.error('重试失败', '消息尚未重新进入队列')); }}>重试</Button>
                : null}
              {/* 正在发送时服务端可能已经提交，取消会造成“点了取消消息仍到达”，所以此时禁用。 */}
              <Button size="small" appearance="subtle" data-queue-cancel
                onClick={() => { void sharedChat.discardOutbox(group.id).catch(() => toast.error('取消失败', '队列宿主未响应，请刷新页面')); }}>取消</Button>
            </div>
            <div id={'queue-panel-' + group.id} role="region" aria-labelledby={'queue-toggle-' + group.id}
              className={mergeClasses(styles.panel, expanded && styles.panelOpen)} data-queue-panel>
              <div className={styles.panelInner}>
                <div className={styles.files}>
                  {group.files.map((file, index) => <div key={group.id + ':' + index} className={styles.file} data-queue-file>
                    <span className={styles.thumb} aria-hidden="true"><ImageRegular /></span>
                    <span className={styles.fileMain}>
                      <span className={styles.fileName} title={file.name}>{file.name}</span>
                      <ProgressBar value={file.progress} thickness="medium" color={group.status === 'failed' ? 'error' : 'brand'} />
                      <span className={styles.fileMeta}>{sizeLabel(file.size)} · {Math.round(file.progress * 100)}%</span>
                    </span>
                  </div>)}
                </div>
              </div>
            </div>
          </section>;
        })}
      </div>
    </div>
  </div>;
}
