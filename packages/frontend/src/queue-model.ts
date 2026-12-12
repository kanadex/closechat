/*
 * Projects outbox snapshots into the groups the queue page renders. One message is one
 * group, even inside the same conversation; attachments stay ordered inside it. Pure so
 * the grouping rules are testable without a browser.
 */
import type { OutboxView } from './outbox.ts';

export interface QueueFile {
  name: string;
  size: number;
  progress: number;
  uploaded: boolean;
}

export interface QueueGroup {
  id: string;
  conversationId: string;
  label: string;
  at: number;
  status: 'uploading' | 'sending' | 'failed';
  stage: 'upload' | 'send';
  progress: number;
  files: QueueFile[];
}

export interface LegacyOutboxView extends Omit<OutboxView, 'files'> {
  files?: OutboxView['files'];
  /** Older workers sent one progress number per attachment instead of per-file rows. */
  uploads?: number[];
}

/** Bridges snapshots written by an older worker to the current shape. */
export function normalizeOutboxItem(item: LegacyOutboxView): OutboxView {
  const files = item.files ?? (item.uploads ?? []).map((progress, index) => ({
    name: '附件 ' + (index + 1),
    size: 0,
    progress,
    uploaded: progress >= 1,
  }));
  return { ...item, files } as OutboxView;
}

export function toQueueGroups(views: readonly OutboxView[], labelOf: (conversationId: string) => string): QueueGroup[] {
  return [...views]
    // 最新任务在最上面：与聊天列表一致，用户刚发的东西应当立刻可见。
    .sort((a, b) => b.at - a.at || (a.id > b.id ? -1 : a.id < b.id ? 1 : 0))
    .map(view => {
      const files: QueueFile[] = (view.files ?? []).map(file => ({
        name: file.name,
        size: file.size,
        progress: file.uploaded ? 1 : Math.min(Math.max(file.progress, 0), 0.99),
        uploaded: file.uploaded,
      }));
      const progress = files.length ? files.reduce((sum, file) => sum + file.progress, 0) / files.length : 0;
      return {
        id: view.id,
        conversationId: view.conversationId,
        label: labelOf(view.conversationId),
        at: view.at,
        status: view.status,
        stage: view.stage,
        progress,
        files,
      };
    });
}

/** Badge value: attachments that still need work, not messages. */
export function pendingAttachmentCount(views: readonly OutboxView[]): number {
  // A failed message still needs the user, even when every byte already uploaded.
  return views.reduce((sum, view) => {
    const files = view.files ?? [];
    return sum + (view.status === 'failed' ? files.length : files.filter(file => !file.uploaded).length);
  }, 0);
}
