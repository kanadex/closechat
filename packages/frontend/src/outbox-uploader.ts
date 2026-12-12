/*
 * Runs the upload pool in the tab while the queue itself lives in the session owner.
 * One tab claims each entry, so several open tabs never upload the same bytes twice.
 * A periodic sweep retries entries whose claim or request failed without a new snapshot.
 */
import { api, ApiError } from './api.ts';
import { prepareAndUploadImage } from './image-upload.ts';
import { sharedChat, subscribeOutbox } from './session-channel.ts';
import type { OutboxView } from './outbox.ts';

const maxConcurrentGroups = 2;
const sweepMs = 4000;
const active = new Map<string, AbortController>();
let latest: OutboxView[] = [];

function codeOf(error: unknown): string {
  const cause = error instanceof Error ? error : new Error(String(error));
  return cause instanceof ApiError ? cause.code : 'image_upload_failed';
}

async function upload(item: OutboxView, signal: AbortSignal): Promise<void> {
  let parts;
  try { parts = await sharedChat.entryBytes(item.id); }
  catch { sharedChat.releaseClaim(item.id); return; }
  for (const part of parts) {
    if (signal.aborted) return;
    const file = new Blob([part.data]);
    try {
      let attachment;
      try {
        attachment = await prepareAndUploadImage(item.conversationId, file, signal,
          value => sharedChat.uploadProgress(item.id, part.index, value));
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw error;
        attachment = await api.uploadImage(item.conversationId, file, signal,
          value => sharedChat.uploadProgress(item.id, part.index, value));
      }
      if (signal.aborted) return;
      await sharedChat.markUploaded(item.id, part.index, attachment);
    } catch (error) {
      if (signal.aborted) return;
      await sharedChat.uploadFailed(item.id, codeOf(error)).catch(() => undefined);
      return;
    }
  }
}

/** Starts uploads for claimed entries, at most two messages at a time. */
export function startOutboxUploader(): () => void {
  const scan = () => {
    const items = latest;
    const present = new Set(items.map(item => item.id));
    for (const [id, controller] of active) {
      if (present.has(id)) continue;
      controller.abort();
      active.delete(id);
      sharedChat.releaseClaim(id);
    }
    for (const item of items) {
      if (item.status !== 'uploading' || active.has(item.id)) continue;
      if (active.size >= maxConcurrentGroups) break;
      const controller = new AbortController();
      active.set(item.id, controller);
      void sharedChat.claimUpload(item.id).then(granted => {
        if (!granted || controller.signal.aborted) {
          active.delete(item.id);
          return;
        }
        return upload(item, controller.signal).finally(() => active.delete(item.id));
      }).catch(() => active.delete(item.id));
    }
  };

  const unsubscribe = subscribeOutbox(items => { latest = items; scan(); });
  const timer = window.setInterval(scan, sweepMs);
  return () => {
    unsubscribe();
    window.clearInterval(timer);
    for (const controller of active.values()) controller.abort();
    active.clear();
  };
}
