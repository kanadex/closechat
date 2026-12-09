/*
 * Runs the upload pool in the tab while the queue itself lives in the session owner.
 * A tab is the only place that can talk to the object store through the page's own
 * network stack, and it disappears together with the queue driver, so nothing is lost
 * by keeping the bytes here instead of in the worker.
 */
import { api, ApiError } from './api.ts';
import { prepareAndUploadImage } from './image-upload.ts';
import { sharedChat, subscribeOutbox } from './session-channel.ts';

const active = new Set<string>();

function codeOf(error: unknown): string {
  const cause = error instanceof Error ? error : new Error(String(error));
  return cause instanceof ApiError ? cause.code : 'image_upload_failed';
}

async function upload(item: { id: string; conversationId: string }): Promise<void> {
  let parts;
  try { parts = await sharedChat.entryBytes(item.id); }
  catch { return; }
  for (const part of parts) {
    const file = new Blob([part.data]);
    try {
      let attachment;
      try {
        attachment = await prepareAndUploadImage(item.conversationId, file, undefined,
          value => sharedChat.uploadProgress(item.id, part.index, value));
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw error;
        attachment = await api.uploadImage(item.conversationId, file, undefined,
          value => sharedChat.uploadProgress(item.id, part.index, value));
      }
      await sharedChat.markUploaded(item.id, part.index, attachment);
    } catch (error) {
      await sharedChat.uploadFailed(item.id, codeOf(error)).catch(() => undefined);
      return;
    }
  }
}

/** Starts one upload per pending entry; entries that already have a task are skipped. */
export function startOutboxUploader(): () => void {
  return subscribeOutbox(items => {
    for (const item of items) {
      if (item.status !== 'uploading' || active.has(item.id)) continue;
      active.add(item.id);
      void upload(item).finally(() => active.delete(item.id));
    }
  });
}
