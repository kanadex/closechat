/*
 * Only mounted strips subscribe. The picker shares the same entry. Neither the
 * timeline nor the message cache receives optimistic edits or receipt updates.
 */
import { useCallback, useSyncExternalStore } from 'react';
import type { PackSticker, ReactionCommand, ReactionSnapshot, ReactionUpdate } from '@closechat/shared/protocol';
import { sharedChat } from './session-channel.ts';
import { sessionStore } from './stores.ts';
import { socketStore } from './socket.ts';

export interface Target { conversation: string; seq: number }
export interface Flight { sticker: PackSticker; from: DOMRect; poster?: Blob; source?: HTMLElement }
interface View {
  groups: ReactionSnapshot['groups'];
  busy: boolean;
  seen: number;
  flight?: Flight;
  error?: string;
}
interface Entry {
  target: Target;
  listeners: Set<() => void>;
  confirmed?: ReactionSnapshot;
  pending?: { request: string; choice: PackSticker | null };
  view: View;
}

const empty: View = { groups: [], busy: false, seen: 0 };
const keyOf = ({conversation, seq}: Target) => conversation + '/' + seq;
const active = new Map<string, Entry>();
const requests = new Map<string, { command: ReactionCommand; timer: number; attempt: number }>();
const retries = new Set<number>();
const receipts = new Map<string, Target & { revision: number }>();
const dirty = new Set<Entry>();
const unsent = new Set<string>();
let scheduled = false;

function publish(entry: Entry, error?: string, flight = entry.view.flight) {
  const { confirmed, pending } = entry;
  let groups = confirmed?.groups ?? [];
  if (pending) {
    const choice = pending.choice;
    const me = sessionStore.get().identity?.account_id;
    groups = groups.map(group => {
      const chosen = group.sticker.id === choice?.id;
      const actors = group.actors?.filter(id => id !== me);
      if (actors && chosen && me) actors.push(me);
      return { ...group, ...(actors && {actors}), chosen, count: group.count + Number(chosen) - Number(group.chosen) };
    }).filter(group => group.count > 0);
    if (choice && !groups.some(group => group.chosen)) {
      groups.unshift({ sticker: choice, chosen: true, count: 1, latest: 0, ...(me && {actors:[me]}) });
    }
    groups.sort((a,b) => Number(b.chosen) - Number(a.chosen));
  }
  const seen = Math.max(confirmed?.seen ?? 0, receipts.get(keyOf(entry.target))?.revision ?? 0);
  entry.view = { groups, busy: !!pending, seen, ...(error && {error}),
    ...(flight && !error && groups.some(g => g.chosen && g.sticker.id === flight.sticker.id) && {flight}) };
  entry.listeners.forEach(listener => listener());
}

function finish(request: string) {
  const task = requests.get(request);
  if (task) {
    clearTimeout(task.timer);
    requests.delete(request);
    return task.command;
  }
}

export function reactionFailed(request: string, code: string) {
  const attempt = requests.get(request)?.attempt ?? 0;
  const command = finish(request);
  if (!command) return;
  if (command.action !== 'reaction.set' && attempt < 3 && ['rate_limited','timeout','internal'].includes(code)) {
    const timer = window.setTimeout(() => {
      retries.delete(timer);
      if (!sharedChat.hasSynced) return;
      const key = (seq:number) => keyOf({conversation:command.conversation_id,seq});
      if (command.action === 'reaction.list') {
        const seqs = command.seqs.filter(seq => active.has(key(seq)));
        if (seqs.length) send({...command,seqs},attempt+1);
      } else {
        const seen = command.seen.filter(([seq,rev]) => receipts.get(key(seq))?.revision === rev);
        if (seen.length) send({...command,seen},attempt+1);
      }
    },1100 * 2 ** attempt);
    retries.add(timer);
    return;
  }
  if (command.action === 'reaction.seen') return;
  const seqs = command.action === 'reaction.list' ? command.seqs : [command.seq];
  for (const seq of seqs) {
    const entry = active.get(keyOf({conversation:command.conversation_id, seq}));
    if (!entry) continue;
    if (command.action === 'reaction.set') {
      if (entry.pending?.request !== request) continue;
      delete entry.pending;
      dirty.add(entry);
      schedule();
    }
    if (!entry.pending) publish(entry, code === 'message_upgrade_pending' ? 'reaction_upgrade_pending' : code);
  }
}

function send(command: ReactionCommand, attempt = 0) {
  const id = sharedChat.reaction(command);
  requests.set(id, { command, attempt, timer: window.setTimeout(() => reactionFailed(id,'timeout'), 15000) });
  return id;
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    if (!sharedChat.hasSynced) return;
    const batches = new Map<string, number[]>();
    for (const entry of dirty) {
      const {conversation,seq} = entry.target;
      const batch = batches.get(conversation) ?? [];
      batch.push(seq);
      batches.set(conversation,batch);
    }
    dirty.clear();
    for (const [conversation_id, seqs] of batches) {
      while (seqs.length) send({action:'reaction.list',conversation_id,seqs:seqs.splice(0,50)});
    }
    const seen = new Map<string, [number,number][]>();
    for (const key of unsent) {
      const receipt = receipts.get(key);
      if (!receipt) continue;
      const {conversation, seq, revision} = receipt;
      const batch = seen.get(conversation) ?? [];
      batch.push([seq,revision]);
      seen.set(conversation,batch);
    }
    unsent.clear();
    for (const [conversation_id, batch] of seen) {
      while (batch.length) send({action:'reaction.seen',conversation_id,seen:batch.splice(0,50)});
    }
  });
}

export function reactionUpdate(body: ReactionUpdate | { account: string; refresh: true }, request?: string) {
  if (body.account !== sessionStore.get().identity?.account_id) return;
  if ('refresh' in body) return refresh();
  const command = request ? finish(request) : undefined;
  if (command?.action === 'reaction.seen') {
    for (const [seq, revision] of command.seen) {
      const key = keyOf({conversation:command.conversation_id,seq});
      if (receipts.get(key)?.revision === revision) receipts.delete(key);
    }
  }
  if (command && command.conversation_id !== body.conversation_id) return;
  for (const row of body.reactions) {
    const key = keyOf({conversation:body.conversation_id,seq:row.seq});
    if ((receipts.get(key)?.revision ?? Infinity) <= row.seen) receipts.delete(key);
    const entry = active.get(key);
    if (!entry) continue;
    const current = entry.confirmed;
    if (!current || current.revision <= row.revision) {
      entry.confirmed = {...row, seen:Math.max(current?.seen ?? 0, row.seen)};
    } else if (current.seen < row.seen) current.seen = row.seen;
    if (request && entry.pending?.request === request) delete entry.pending;
    publish(entry);
  }
}

function refresh() {
  active.forEach(entry => dirty.add(entry));
  schedule();
}

let synced = false;
socketStore.subscribe(() => {
  if (synced === sharedChat.hasSynced) return;
  synced = sharedChat.hasSynced;
  if (synced) {
    receipts.forEach((_, key) => unsent.add(key));
    refresh();
  }
  else for (const id of requests.keys()) reactionFailed(id,'offline');
});

let auth: Uint8Array | undefined;
sessionStore.subscribe(() => {
  const key = sessionStore.get().device?.authKey;
  if (auth === key) return;
  auth = key;
  for (const id of requests.keys()) finish(id);
  for (const timer of retries) clearTimeout(timer);
  retries.clear();
  receipts.clear();
  unsent.clear();
  dirty.clear();
  active.forEach(entry => {
    delete entry.pending;
    delete entry.confirmed;
    publish(entry);
  });
  if (key) refresh();
});

export function useReactions({conversation,seq}: Target) {
  const key = keyOf({conversation,seq});
  const subscribe = useCallback((listener: () => void) => {
    let entry = active.get(key);
    if (!entry) {
      entry = { target:{conversation,seq}, listeners:new Set(), view:empty };
      active.set(key,entry);
      dirty.add(entry);
      schedule();
    }
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      if (!entry.listeners.size) {
        dirty.delete(entry);
        active.delete(key);
      }
    };
  },[conversation,seq,key]);
  return useSyncExternalStore(subscribe, () => active.get(key)?.view ?? empty);
}

export function chooseReaction(target: Target, sticker: PackSticker, from: DOMRect, poster?: Blob, source?: HTMLElement) {
  const entry = active.get(keyOf(target));
  if (!entry || entry.pending) return false;
  const choice = entry.view.groups.some(g => g.chosen && g.sticker.id === sticker.id) ? null : sticker;
  try {
    const request = send({action:'reaction.set',conversation_id:target.conversation,seq:target.seq,
      previous:entry.confirmed?.mine ?? 0,sticker:choice?.id ?? null});
    entry.pending = {request,choice};
    publish(entry, undefined, choice ? {sticker,from,...(poster && {poster}),...(source && {source})} : undefined);
    return true;
  } catch {
    publish(entry,'offline');
    return false;
  }
}

export function playedReaction(target: Target, revision: number) {
  const key = keyOf(target);
  const entry = active.get(key);
  if (!entry || revision <= entry.view.seen) return;
  unsent.add(key);
  receipts.set(key,{...target,revision});
  publish(entry);
  schedule();
}

export function finishFlight(target: Target, flight: Flight) {
  const entry = active.get(keyOf(target));
  if (entry?.view.flight === flight) {
    entry.view = {...entry.view};
    delete entry.view.flight;
    publish(entry);
  }
}
