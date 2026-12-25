/*
 * Runs the upload pool in the tab while the queue itself lives in the session owner.
 * One tab claims each entry, so several open tabs never upload the same bytes twice.
 * A periodic sweep retries entries whose claim or request failed without a new snapshot.
 */
import { api, ApiError, renewAccess } from './api.ts';
import { openMediaResult } from './secure-projection.ts';
import type { ImageAttachment } from '@closechat/shared/protocol';
import { socketStore } from './socket.ts';
import { prepareAndUploadImage, prepareInOrder } from './image-upload.ts';
import { sharedChat, subscribeOutbox } from './session-channel.ts';
import type { OutboxView } from './outbox.ts';

const maxConcurrentGroups = 2;
const sweepMs = 4000;
const active = new Map<string, AbortController>();
const deadlines=new WeakMap<AbortController,number>();
let latest: OutboxView[] = [];

function codeOf(error: unknown): string {
  const cause = error instanceof Error ? error : new Error(String(error));
  if (cause instanceof ApiError) return cause.code;
  return ['invalid_image', 'image_canvas_unavailable', 'image_webp_unavailable'].includes(cause.message)
    ? cause.message : 'image_upload_failed';
}

// Only an explicit admission refusal is safe to repeat. A lost response may already have staged an object.
async function prepareSticker(id: string, conversation: string, signal: AbortSignal) {
  const stage = () => openMediaResult<ImageAttachment>(api.materializeSticker(id,conversation,signal));
  try { return await stage(); }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429 || error.code !== 'rate_limited'
      || error.retryAfterMs <= 0 || error.retryAfterMs > 60_000) throw error;
    signal.throwIfAborted();
    await new Promise<void>((resolve,reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort',cancel);
        resolve();
      },error.retryAfterMs + 150);
      signal.addEventListener('abort',cancel,{once:true});
    });
    signal.throwIfAborted();
    return stage();
  }
}

async function upload(item: OutboxView, signal: AbortSignal): Promise<void> {
  let parts;
  try { parts = await sharedChat.entryBytes(item.id); }
  catch { sharedChat.releaseClaim(item.id); return; }
  for (const part of parts) {
    if (signal.aborted) return;
    try {
      const stickerId = part.sticker ? new TextDecoder().decode(part.data) : undefined;
      const attachment = stickerId !== undefined
        ? await prepareInOrder('sticker/' + stickerId, signal, () =>
          prepareSticker(stickerId, item.conversationId, signal))
        : await prepareAndUploadImage(openMediaResult, item.conversationId, new Blob([part.data]), signal,
          value => sharedChat.uploadProgress(item.id, part.index, value));
      if (signal.aborted) return;
      await sharedChat.markUploaded(item.id, part.index, attachment);
    } catch (error) {
      if (signal.aborted) return;
      if(error instanceof ApiError&&error.status===401){
        await renewAccess().catch(()=>false);
        return;
      }
      if(!sharedChat.hasSynced||navigator.onLine===false)return;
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
      if(present.has(id)&&sharedChat.hasSynced&&Date.now()<(deadlines.get(controller)??0)){
        void sharedChat.renewClaim(id).catch(()=>{if(active.get(id)===controller)controller.abort();});
        if(!controller.signal.aborted)continue;
      }
      controller.abort();
      active.delete(id);
      sharedChat.releaseClaim(id);
    }
    if(!sharedChat.hasSynced||navigator.onLine===false)return;
    for (const item of items) {
      if (item.status !== 'uploading' || active.has(item.id)) continue;
      if (active.size >= maxConcurrentGroups) break;
      const controller = new AbortController();
      active.set(item.id,controller);
      deadlines.set(controller,Date.now()+180_000);
      void sharedChat.claimUpload(item.id).then(granted=>{
        if(!granted||controller.signal.aborted)return;
        return upload(item,controller.signal);
      }).catch(()=>undefined).finally(()=>{
        if(active.get(item.id)!==controller)return;
        active.delete(item.id);
        sharedChat.releaseClaim(item.id);
      });
    }
  };

  const unsubscribe = subscribeOutbox(items => { latest = items; scan(); });
  let synced=sharedChat.hasSynced;
  const stopStatus=socketStore.subscribe(()=>{
    if(synced!==sharedChat.hasSynced){synced=sharedChat.hasSynced;scan();}
  });
  const wake=()=>{if(!document.hidden)scan();};
  document.addEventListener('visibilitychange',wake);
  window.addEventListener('online',wake);
  const timer = window.setInterval(scan, sweepMs);
  return () => {
    stopStatus();
    unsubscribe();
    document.removeEventListener('visibilitychange',wake);
    window.removeEventListener('online',wake);
    window.clearInterval(timer);
    for(const [id,controller] of active){controller.abort();sharedChat.releaseClaim(id);}
    active.clear();
  };
}
