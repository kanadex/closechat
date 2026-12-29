/** Account-scoped directory, invalidated by the authenticated sticker channel. Immutable details load on demand. */
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { StickerChange, StickerDirectory, StickerPack } from '@closechat/shared/protocol';
import { api } from '../api.ts';
import { openMediaResult } from '../secure-projection.ts';
import { createStore, sessionStore, useStore } from '../stores.ts';

const directory = createStore<{ value?: StickerDirectory; failed?: boolean; busy?: boolean }>({});
interface PackEntry { pending: Promise<StickerPack>; value?:StickerPack }
const details = new Map<string, PackEntry>();
let auth: Uint8Array | undefined;
let controller: AbortController | undefined;
let write: Promise<void> | undefined;
let readers = 0;
let dirty = true;
let scope = new AbortController();

sessionStore.subscribe(() => {
  const session = sessionStore.get();
  const key = session.phase === 'authenticated' ? session.device?.authKey : undefined;
  if (auth === key) return;
  controller?.abort();
  scope.abort();
  scope = new AbortController();
  details.clear();
  auth = key;
  write = controller = undefined;
  dirty = true;
  directory.set({});
});

function refresh() {
  if (!auth || !readers || controller || write || !dirty) return;
  const task = controller = new AbortController();
  dirty = false;
  void openMediaResult<StickerDirectory>(api.stickerPacks(task.signal)).then(value => {
    if (!task.signal.aborted) directory.set({value});
  },() => {
    if (!task.signal.aborted) directory.set(prev => ({...prev,failed:true}));
  }).finally(() => {
    if (controller === task) { controller = undefined; refresh(); }
  });
}

export function invalidatePacks() {
  dirty = true;
  refresh();
}

function useDirectory(enabled:boolean) {
  const key = useSyncExternalStore(sessionStore.subscribe,()=>enabled ? sessionStore.get().device?.authKey : undefined);
  useEffect(() => {
    if (!enabled || !key) return;
    readers++;
    if (directory.get().failed) dirty = true;
    refresh();
    return () => { readers--; };
  },[enabled,key]);
}

export function usePacks() {
  useDirectory(true);
  return useStore(directory);
}

// A directory refresh or a pack reorder must not invalidate the entire chat history.
const skip = () => () => {};
const readLarge = () => directory.get().value?.large ?? true;
export function useLargeEmoji(enabled:boolean) {
  useDirectory(enabled);
  return useSyncExternalStore(enabled ? directory.subscribe : skip,enabled ? readLarge : ()=>true);
}

export function usePack(revision: string | undefined) {
  const [page,setPage] = useState<{revision:string; value?: StickerPack}>();
  const [attempt,retry] = useState(0);
  const key = useStore(sessionStore).device?.authKey;
  useEffect(() => {
    setPage(undefined);
    if (!revision || !key) return;
    let active = true;
    const entry:PackEntry = details.get(revision) ?? {
      pending:openMediaResult<StickerPack>(api.packDetails(revision,scope.signal)),
    };
    if (!details.has(revision) && details.size >= 12) details.delete(details.keys().next().value!);
    details.set(revision,entry);
    if (entry.value) return;
    void entry.pending.then(value => {
      if (key === auth) entry.value = value;
      if (active && key === auth) setPage({revision,value});
    },() => {
      if (details.get(revision) === entry) details.delete(revision);
      if (active && key === auth) setPage({revision});
    });
    return () => { active = false; };
  },[revision,key,attempt]);
  const current = page?.revision === revision ? page : undefined;
  const detail = key && key === auth && revision ? details.get(revision)?.value ?? current?.value : undefined;
  return { detail, failed:!!current && !detail, retry:()=>retry(n=>n+1) };
}

export async function changePack(input: StickerChange) {
  if (!auth || write) throw Error('sticker_pack_busy');
  controller?.abort();
  controller = undefined;
  const key = auth;
  directory.set(prev => ({...prev,busy:true}));
  write = openMediaResult<StickerDirectory>(api.changePack(input)).then(value => {
    if (key === auth) directory.set({value});
  });
  try { await write; }
  catch (error) { dirty = true; throw error; }
  finally {
    if (key === auth) {
      write = undefined;
      directory.set(prev => ({...prev,busy:false}));
      refresh();
    }
  }
}
