/*
 * The shared conversation rows: the message sidebar and the forward-target dialog both use
 * the same avatar, summary and unread markup. Selection in dialogs uses Fluent List's own
 * single-selection checkmark instead of a second custom set of choice buttons.
 */
import { memo } from 'react';
import { List, ListItem, Badge, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import type { Conversation } from '../api.ts';
import { formatListTime } from '../format.ts';
import { useCalendarClock } from '../calendar-clock.ts';
import { AvatarView } from '../ui.tsx';

export const useConversationListStyles = makeStyles({
  row: {
    position: 'relative',
    display: 'flex', alignItems: 'center', gap: '10px', width: '100%', textAlign: 'left',
    padding: '10px 14px', border: 'none', borderBottom: '1px solid ' + tokens.colorNeutralStroke3,
    background: 'transparent', color: 'inherit', cursor: 'pointer', minWidth: 0,
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
    '@container conversation-list (max-width: 160px)': { flexDirection: 'column', alignItems: 'center', padding: '10px 3px 6px', gap: '4px', boxSizing: 'border-box' },
  },
  rowActive: { backgroundColor: tokens.colorNeutralBackground1Selected },
  rowAvatar: { border: 'none', background: 'none', padding: 0, display: 'flex', flexShrink: 0, cursor: 'pointer', borderRadius: tokens.borderRadiusCircular },
  rowAvatarStatic: { border: 'none', background: 'none', padding: 0, display: 'flex', flexShrink: 0, borderRadius: tokens.borderRadiusCircular },
  rowMain: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: '2px' },
  rowTitle: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 },
  compactHidden: { '@container conversation-list (max-width: 160px)': { display: 'none' } },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  rowMeta: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px', flexShrink: 0 },
  rowMetaNarrow: { '@container conversation-list (max-width: 160px)': { position: 'absolute', top: '3px', insetInlineEnd: '3px', gap: 0 } },
  rowMainNarrow: { '@container conversation-list (max-width: 160px)': { alignItems: 'center', width: '100%' } },
  rowTitleNarrow: { '@container conversation-list (max-width: 160px)': { justifyContent: 'center', width: '100%' } },
  pickerList: { display: 'flex', flexDirection: 'column', width: '100%', maxHeight: '50vh', overflowY: 'auto' },
  pickerItem: { cursor: 'pointer' },
});

export function summaryOf(conversation: Conversation, accountId: string): string {
  const last = conversation.last_message;
  if (!last) return conversation.is_friend ? '还没有消息' : '非好友，历史保留';
  const prefix = last.sender_account_id === accountId ? '我：' : '';
  return prefix + last.text.replace(/\s+/g, ' ');
}

function ConversationIdentity({ conversation, accountId, now, avatarButton, onProfile }: {
  conversation: Conversation; accountId: string; now: number; avatarButton: boolean; onProfile?: (name: string) => void;
}) {
  const styles = useConversationListStyles();
  const avatar = <AvatarView name={conversation.peer_nickname || conversation.peer_username} src={conversation.peer_avatar} size={40} />;
  return <>
    {avatarButton
      ? <button type="button" className={styles.rowAvatar} aria-label={'查看 ' + conversation.peer_username + ' 的资料'}
        onClick={event => { event.stopPropagation(); onProfile?.(conversation.peer_username); }}>{avatar}</button>
      : <span className={styles.rowAvatarStatic} aria-hidden="true">{avatar}</span>}
    <span className={mergeClasses(styles.rowMain, styles.rowMainNarrow)}>
      <span className={mergeClasses(styles.rowTitle, styles.rowTitleNarrow)}>
        <Text weight="semibold" className={styles.ellipsis}>{conversation.peer_username}</Text>
        {conversation.is_friend ? null : <Badge size="small" className={styles.compactHidden} appearance="outline" color="warning">非好友</Badge>}
      </span>
      <Text size={200} className={mergeClasses(styles.ellipsis, styles.compactHidden)} style={{ color: tokens.colorNeutralForeground3 }}>
        {summaryOf(conversation, accountId)}
      </Text>
    </span>
    <span className={mergeClasses(styles.rowMeta, styles.rowMetaNarrow)}>
      <Text size={100} className={styles.compactHidden} style={{ color: tokens.colorNeutralForeground3 }}>{formatListTime(conversation.last_message_at, now)}</Text>
      {conversation.unread > 0 ? <Badge size="small" appearance="filled" data-unread={conversation.unread} aria-label={'未读 ' + conversation.unread}>
        {conversation.unread > 99 ? '99+' : conversation.unread}
      </Badge> : null}
    </span>
  </>;
}

export const ConversationRow = memo(function ConversationRow({ conversation, accountId, now, active, onOpen, onProfile }: {
  conversation: Conversation; accountId: string; now: number; active: boolean;
  onOpen: (conversationId: string) => void; onProfile: (name: string) => void;
}) {
  const rowRenderProbe = typeof window === 'undefined' ? undefined
    : (window as Window & { __closechatRowRenderProbe?: (seq: number) => void }).__closechatRowRenderProbe;
  rowRenderProbe?.(0);
  const styles = useConversationListStyles();
  return <div data-conversation={conversation.conversation_id} role="button" tabIndex={0}
    className={mergeClasses(styles.row, active ? styles.rowActive : '')}
    aria-label={conversation.peer_username} aria-current={active ? 'true' : undefined}
    onClick={() => onOpen(conversation.conversation_id)}
    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen(conversation.conversation_id); } }}>
    <ConversationIdentity conversation={conversation} accountId={accountId} now={now} avatarButton onProfile={onProfile} />
  </div>;
});

export function ConversationPicker({ conversations, value, accountId, onChange }: {
  conversations: readonly Conversation[]; value: string; accountId: string; onChange: (conversationId: string) => void;
}) {
  const styles = useConversationListStyles();
  const now = useCalendarClock();
  if (!conversations.length) return <Text size={200}>暂无可转发的会话</Text>;
  return <List className={styles.pickerList} aria-label="选择目标会话" selectionMode="single"
    selectedItems={value ? [value] : []} onSelectionChange={(_, data) => {
      const selected = data.selectedItems[0];
      if (typeof selected === 'string') onChange(selected);
    }}>
    {conversations.map(conversation => <ListItem key={conversation.conversation_id} value={conversation.conversation_id}
      data-conversation-choice={conversation.conversation_id} className={mergeClasses(styles.row, value === conversation.conversation_id ? styles.rowActive : '')}>
      <ConversationIdentity conversation={conversation} accountId={accountId} now={now} avatarButton={false} />
    </ListItem>)}
  </List>;
}
