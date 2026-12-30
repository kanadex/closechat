/*
 * Maintains one contiguous history window, with an independent live delivery buffer.
 * A jump replaces the window with a bounded page. Realtime updates can redact any
 * loaded or later fetched row without inserting a distant page into the visible list.
 * Scrolling, measurement and centring belong to the list component; this hook only
 * answers which rows are loaded and which direction still has pages.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { randomUuid } from '../platform-crypto.ts';
import type { DeviceSession } from '@closechat/shared/client-crypto';
import { maskedReply, projectReply, replySnapshot, type MessageContent, type MessageReplyHeader, type SendMessageBody, type ServerFrame, type VisibilitySnapshot } from '@closechat/shared/protocol';
import { upsertConversation } from '../stores.ts';
import { currentDeviceKey, openConversation, openDeviceMessage, openDeviceValue } from '../secure-projection.ts';
import { mediaCache } from '../media-cache.ts';
import { api, describeError, type HistoryMessage } from '../api.ts';
import type { sharedChat } from '../session-channel.ts';
import type { OutboxView } from '../outbox.ts';
import { currentPath, tabResume } from '../route-path.ts';

export type ReadingAnchor = { conversationId: string; seq: number; offset: number };

export interface TimelineMessage extends MessageContent {
  /** Local-only references. The committed row always uses its own authorized media IDs. */
  stickerSources?: (string | undefined)[];
  key: string;
  seq: number;
  own: boolean;
  /** Account that wrote the row; the recall line names this account, not the reader. */
  from: string;
  /** System rows only: the sequence whose timeline slot this row occupies. */
  anchor?: number;
  at: number;
  status: 'uploading' | 'sending' | 'sent' | 'failed';
  clientMsgId?: string;
  command?: SendMessageBody;
  awaitingReplyProjection?: true;
}

type Direction = 'latest' | 'older' | 'newer' | 'around';

/** Drafts keep a link, never a second copy of the targeted message. */
export function replyPreview(link: MessageReplyHeader, target?: TimelineMessage): MessageReplyHeader {
  if (!target || target.seq !== link.reply_to_msg_id) return link;
  return replySnapshot(target, target.seq, link.sender_account_id, target.at);
}

export function acknowledgePending(row: TimelineMessage, seq: number): TimelineMessage {
  const { stickerSources: _sources, ...committed } = row;
  return { ...committed, seq, status: 'sent', ...(row.reply_to ? { awaitingReplyProjection: true } : {}) };
}

// ACK 只补序号。待发和已确认的本地链接都从当前窗口投影，绝不把预览写回发件箱。
export function projectLocalReplies(windowRows: TimelineMessage[], pending: TimelineMessage[], recalled?: ReadonlySet<number>): TimelineMessage[] {
  let targets: Map<number, TimelineMessage> | undefined;
  function project(row: TimelineMessage) {
    const link = row.reply_to;
    if (link && recalled?.has(link.reply_to_msg_id)) return projectReply(row, true);
    if (!link || link.protected_by || row.protected_by || row.reply_recalled || row.is_recalled) return row;
    targets ??= new Map(windowRows.map(item => [item.seq, item]));
    const target = targets.get(link.reply_to_msg_id);
    if (target?.is_recalled) return projectReply(row, true);
    const preview = replyPreview(link, target);
    return preview === link ? row : { ...row, reply_to: preview };
  }
  let result: TimelineMessage[] | undefined;
  windowRows.forEach((row, index) => {
    if (!row.awaitingReplyProjection) return;
    const next = project(row);
    if (next === row) return;
    result ??= windowRows.slice();
    result[index] = next;
  });
  if (pending.length) {
    result ??= windowRows.slice();
    for (const row of pending) result.push(project(row));
  }
  return result ?? windowRows;
}

export function maskTimeline(rows: TimelineMessage[], changed: ReadonlySet<number>, provider?: string): TimelineMessage[] {
  return maskRows(rows, (seq, current) => changed.has(seq) ? provider ?? current ?? 'plugin' : undefined);
}

function maskRows(rows: TimelineMessage[], ownerOf: (seq: number, current?: string) => string | undefined): TimelineMessage[] {
  // A local receipt and its WS echo can report the same change. Keep the row
  // identity on repeats, and never discard the sequence used by quote jumps.
  let next: TimelineMessage[] | undefined;
  rows.forEach((row, index) => {
    const provider = ownerOf(row.seq, row.protected_by);
    if (provider) {
      if (row.is_recalled || row.system || (row.protected_by && row.protected_by === provider)) return;
      const { key, seq, own, from, at, status } = row;
      next ??= rows.slice();
      next[index] = { key, seq, own, from, at, status, protected_by: provider, text: '' };
    } else if (row.reply_to) {
      const owner = ownerOf(row.reply_to.reply_to_msg_id, row.reply_to.protected_by);
      if (!owner || row.reply_recalled) return;
      if (row.reply_to.protected_by === owner && !row.reply_to.quote_text && !row.reply_to.reply_media) return;
      next ??= rows.slice();
      next[index] = { ...row, reply_to: maskedReply(row.reply_to, owner) };
    }
  });
  return next ?? rows;
}

/** A sync can withhold a row immediately. Only history may supply released content. */
export function windowVisibility(conversation: string, snapshot?: VisibilitySnapshot) {
  const owners = new Map<number, string>();
  const id = conversation.toLowerCase();
  for (const [target, seq, provider] of snapshot?.marks ?? []) {
    if (target.toLowerCase() !== id) continue;
    const previous = owners.get(seq);
    if (!previous || provider < previous) owners.set(seq, provider);
  }
  return {
    owners,
    mask: (rows: TimelineMessage[]) => maskRows(rows, seq => owners.get(seq)),
    needsHistory: (row: TimelineMessage) => !snapshot || (!owners.has(row.seq) &&
      (!!row.protected_by || (!!row.reply_to?.protected_by && !owners.has(row.reply_to.reply_to_msg_id)))),
  };
}

export function resolveImagePreview(width: number, height: number): { width: number; ratio: number } {
  const sourceRatio = width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : 1;
  const ratio = Math.max(2 / 7, Math.min(7 / 2, sourceRatio));
  return { width: Math.min(320, 390 * ratio, Math.sqrt(58_000 * ratio)), ratio };
}
const pendingTimeoutMs = 8000;
const maxLiveBuffer = 200;

// A recall may arrive outside the reading window or in a redacted reply before the event.
function rememberRecall(known: Set<number>, row: TimelineMessage) {
  if (row.system?.kind === 'recall') known.add(row.system.target_seq);
  if (row.is_recalled) known.add(row.seq);
  if (row.reply_recalled && row.reply_to) known.add(row.reply_to.reply_to_msg_id);
}

function combineRows(previous: TimelineMessage[], rows: TimelineMessage[]): TimelineMessage[] {
  // Disjoint cursor pages arrive sorted. Only overlapping/replayed rows and
  // optimistic identities need a lookup and a sort of the merged history.
  const ordered = (page: TimelineMessage[]) => page.every((row, i) =>
    row.seq < Number.MAX_SAFE_INTEGER && (i === 0 || page[i - 1]!.seq < row.seq));
  if (rows.length && previous.length &&
      (rows.at(-1)!.seq < previous[0]!.seq || rows[0]!.seq > previous.at(-1)!.seq) &&
      ordered(rows) && ordered(previous)) {
    const page = rows.map(row => projectReply(row));
    return page[0]!.seq < previous[0]!.seq ? page.concat(previous) : previous.concat(page);
  }
  // 身份只认服务端序号：历史行没有幂等键，若按 clientMsgId 认行，同一消息会以两种身份各占一行。
  // 发送中的行还没有序号，才退回本地键。
  const identity = (row: TimelineMessage) => row.seq === Number.MAX_SAFE_INTEGER
    ? (row.clientMsgId ? 'client:' + row.clientMsgId : row.key)
    : 'seq:' + row.seq;
  const merged = new Map(previous.map(row => [identity(row), row]));
  for (const row of rows) {
    const key = identity(row);
    const current = merged.get(key);
    if (current?.is_recalled && !row.is_recalled) continue;
    if (current && !current.awaitingReplyProjection && row.awaitingReplyProjection) continue;
    // A committed server row keeps the optimistic row's React key so ACK/new/history
    // arrival order changes props in place instead of unmounting and reinserting the bubble.
    const next = projectReply(row, current?.reply_recalled);
    merged.set(key, current ? { ...next, key: current.key } : next);
  }
  return [...merged.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeTimeline(previous: TimelineMessage[], rows: TimelineMessage[], recalled: ReadonlySet<number>): TimelineMessage[] {
  const combined = combineRows(previous, rows);
  if (!recalled.size) return combined;
  return combined.map(row => {
    if (recalled.has(row.seq) && !row.is_recalled) {
      return { key: row.key, seq: row.seq, own: row.own, from: row.from, at: row.at, status: row.status, text: '', is_recalled: true };
    }
    return !row.reply_recalled && row.reply_to && recalled.has(row.reply_to.reply_to_msg_id) ? projectReply(row, true) : row;
  });
}

export async function decodeHistoryMessage(keys: DeviceSession, message: HistoryMessage, accountId: string): Promise<TimelineMessage> {
  const content = await openDeviceMessage(keys.authKey, message);
  return { ...content, key: 'message:' + message.seq, seq: message.seq,
    own: message.sender === accountId, from: message.sender, at: message.at, status: 'sent',
    ...(message.anchor_seq === undefined ? {} : { anchor: message.anchor_seq }) };
}

type Navigation = import('@closechat/shared/protocol').UnreadNavigation;
export type ReadingWindow = { first: number; last: number; incoming: number[] };

export function unreadDirections(total: number, nav: Navigation | undefined, view: ReadingWindow | undefined) {
  if (!nav || !view || !total) return { above: 0, below: 0, reply: 0, target: 0 };
  const split = nav.pivot === view.first;
  const above = nav.last < view.first ? total : nav.first >= view.first ? 0 : split ? nav.above : 0;
  const below = nav.last <= view.last ? 0 : nav.first > view.last ? total : split ? total - above : 0;
  const reply = nav.reply < view.first ? nav.reply : split ? nav.above_reply : 0;
  return { above, below, reply, target: reply || (above ? nav.first : 0) };
}

type ReadingPage = import('@closechat/shared/protocol').ReadingPage;
type Conversation = import('../api.ts').Conversation;

function localReadingPage(summary: Conversation, rows: TimelineMessage[], accountId: string): ReadingPage | undefined {
  if (!summary.unread || !rows.length) return;
  const nav = summary.last_message?.navigation;
  const available = rows.filter(row => !row.own && !row.system && !row.is_recalled &&
    (!nav || (row.seq >= nav.first && row.seq <= nav.last))).slice(-summary.unread);
  const first = nav?.first || available[0]?.seq;
  const last = nav?.last || available.at(-1)?.seq;
  if (!first || !last) return;
  const before = rows[0]!.seq;
  return { first, last, before, count: first < before ? Math.max(0, summary.unread - available.length) : 0,
    reply: nav && nav.reply < before ? nav.reply : 0,
    incoming: available.map(row => row.seq),
    replies: available.filter(row => !row.protected_by && row.reply_to?.sender_account_id === accountId).map(row => row.seq) };
}

function extendReadingPage(current: ReadingPage | undefined, page: ReadingPage, direction: Direction): ReadingPage {
  if (!current || direction === 'latest' || direction === 'around') return page;
  const join = (a: number[], b: number[]) => [...new Set([...a, ...b])].sort((x, y) => x - y);
  return { ...(direction === 'older' ? page : current),
    incoming: join(current.incoming, page.incoming), replies: join(current.replies, page.replies) };
}

/** A visit survives the account receipt. Only the page's positions and the earlier aggregate are needed. */
export function visitDirections(page: ReadingPage, view: ReadingWindow, seen: ReadonlySet<number>, known: ReadonlyMap<number, boolean>) {
  let prefix = page.count;
  for (const seq of seen) if (seq >= page.first && seq < page.before) prefix--;
  prefix = Math.max(0, prefix);
  const local = page.incoming.filter(seq => seq < view.first && !seen.has(seq));
  const above = prefix + local.length;
  const reply = page.replies.filter(seq => seq < view.first && !seen.has(seq)).at(-1)
    || (prefix && !seen.has(page.reply) ? page.reply : 0);
  let earlier = prefix && !seen.has(page.first) ? page.first : 0;
  let previousReply = 0;
  if (prefix && (!earlier || !reply)) {
    for (const [seq, special] of known) {
      if (seq >= page.before || seen.has(seq)) continue;
      if (!earlier || seq < earlier) earlier = seq;
      if (special && seq > previousReply) previousReply = seq;
    }
  }
  const special = reply || previousReply;
  return { above, reply: special, target: special || earlier || local[0] || 0 };
}

function useReadingWindow(conversation: Conversation, socket: typeof sharedChat, synced: boolean, following: boolean) {
  const { conversation_id: id, last_message: preview, unread } = conversation;
  const navigation = preview?.navigation;
  const [view, setView] = useState<ReadingWindow>();
  const [visit, setVisit] = useState<ReadingPage>();
  const range = useRef<{ first: number; last: number }>();
  const seen = useRef(new Set<number>());
  const known = useRef(new Map<number, boolean>());
  const acceptPage = useCallback((page: ReadingPage | undefined, direction: Direction) => {
    if (!page || (!range.current && direction !== 'latest')) return;
    range.current ??= { first: page.first, last: page.last };
    const replies = new Set(page.replies);
    for (const seq of page.incoming) known.current.set(seq, replies.has(seq));
    setVisit(previous => extendReadingPage(previous, page, direction));
  }, []);
  const [revision, update] = useState(0);
  const discard = useCallback((seqs: readonly number[]) => {
    if (!range.current) return;
    let changed = false;
    for (const seq of seqs) {
      if (seq < range.current.first || seq > range.current.last || seen.current.has(seq) || !known.current.has(seq)) continue;
      seen.current.add(seq);
      changed = true;
    }
    if (changed) update(n => n + 1);
  }, []);
  useEffect(() => {
    if (!view || !visit) return;
    const observe = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) discard(view.incoming);
    };
    observe();
    window.addEventListener('focus', observe);
    document.addEventListener('visibilitychange', observe);
    return () => {
      window.removeEventListener('focus', observe);
      document.removeEventListener('visibilitychange', observe);
    };
  }, [view, visit, discard]);
  const previous = useMemo(() => visit && view ? visitDirections(visit, view, seen.current, known.current) : undefined,
    [visit, view, revision]);
  const pending = useRef(new Set<number>());
  const submitted = useRef(new Set<number>());
  const lastSplit = useRef('');
  const recent = useRef(new Map<string, number[]>());
  const lastSend = useRef(0);
  const [batch, nextBatch] = useState(0);
  const reportWindow = useCallback((next: ReadingWindow) => {
    setView(previous => previous?.first === next.first && previous.last === next.last &&
      previous.incoming.join() === next.incoming.join() ? previous : next);
  }, []);

  useEffect(() => {
    if (!synced || !unread || following) {
      pending.current.clear();
      submitted.current.clear();
      recent.current.clear();
      lastSplit.current = '';
    }
  }, [synced, unread, following]);

  useEffect(() => socket.subscribe(frame => {
    if (frame.type !== 'error' || !frame.request_id) return;
    const failed = recent.current.get(frame.request_id);
    if (!failed) return;
    recent.current.delete(frame.request_id);
    for (const seq of failed) submitted.current.delete(seq);
    lastSplit.current = '';
    if (frame.code === 'rate_limited') {
      lastSend.current = performance.now() + 1000;
      nextBatch(n => n + 1);
    }
  }), [socket]);

  useEffect(() => {
    if (following || !synced || !unread || !navigation || !view) return;
    const { first, last, pivot } = navigation;
    if (pivot === view.first) lastSplit.current = '';
    const split = first < view.first && last > view.last && pivot !== view.first;
    const signature = [view.first, first, last, unread, navigation.reply].join('/');
    const send = () => {
      if (!socket.hasSynced || document.visibilityState !== 'visible' || !document.hasFocus()) return;
      const ids = [...pending.current].slice(0, 100).sort((a, b) => a - b);
      if (!ids.length && (!split || lastSplit.current === signature)) return;
      for (const seq of ids) {
        pending.current.delete(seq);
        submitted.current.add(seq);
      }
      lastSplit.current = signature;
      lastSend.current = performance.now();
      const requestId = socket.markVisible(id, view.first, ids);
      recent.current.set(requestId, ids);
      if (recent.current.size > 32) recent.current.delete(recent.current.keys().next().value!);
      while (submitted.current.size > 2000) submitted.current.delete(submitted.current.values().next().value!);
      if (pending.current.size) nextBatch(n => n + 1);
    };
    let timer: number | undefined;
    const observe = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      for (const seq of view.incoming) {
        if (seq >= first && seq <= last && !submitted.current.has(seq)) pending.current.add(seq);
      }
      if (pending.current.size || split) {
        window.clearTimeout(timer);
        timer = window.setTimeout(send, Math.max(0, lastSend.current + 160 - performance.now()));
      }
    };
    observe();
    window.addEventListener('focus', observe);
    document.addEventListener('visibilitychange', observe);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', observe);
      document.removeEventListener('visibilitychange', observe);
    };
  }, [id, socket, synced, navigation, unread, view, batch, following]);
  const live = unreadDirections(unread, navigation, view);
  const saved = previous && previous.above > 0 ? previous : undefined;
  const separate = navigation && visit && navigation.first > visit.last;
  const above = (saved?.above ?? 0) + (!saved || separate ? live.above : 0);
  const reply = live.reply || saved?.reply || 0;
  return { reportWindow, range, acceptPage, discard, tracking: Boolean(visit || unread),
    above, reply, target: reply || saved?.target || live.target, below: live.below };

}

export function useChatTimeline(conversationId: string, accountId: string, keys: DeviceSession, socket: typeof sharedChat, conversation: import('../api.ts').Conversation, resumeKey: string, synced: boolean) {
  const lastSeq = conversation.last_seq;
  const [resume] = useState(() => {
    const anchor = tabResume.read<ReadingAnchor>(resumeKey);
    const query = new URLSearchParams(currentPath().split('?')[1]);
    return anchor?.conversationId === conversationId && !query.has('seq') ? anchor : undefined;
  });
  const [windowRows, setRows] = useState<TimelineMessage[]>([]);
  const currentRows = useRef(windowRows);
  currentRows.current = windowRows;
  const [pendingRows, setPendingRows] = useState<TimelineMessage[]>([]);
  const pendingById = useRef(new Map<string, TimelineMessage>());
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [problem, setProblem] = useState('');
  const [problemKind, setProblemKind] = useState<'toast' | 'dialog'>('toast');
  const [notice, setNotice] = useState('');
  const reportProblem = useCallback((message: string, kind: 'toast' | 'dialog' = 'toast') => {
    setProblem(message);
    setProblemKind(kind);
  }, []);
  const [pageError, setPageError] = useState<{ direction: Direction; seq?: number; message: string }>();
  const [busy, setBusy] = useState<Direction>();
  const [hasOlder, setHasOlder] = useState(false);
  const [hasNewer, setHasNewer] = useState(false);
  const [recallPending, setRecallPending] = useState<number>();
  const [recallBatchPending, setRecallBatchPending] = useState(false);
  const [deletePending, setDeletePending] = useState<number>();
  const [deleteBatchPending, setDeleteBatchPending] = useState(false);
  const following = useRef(true);
  const [isFollowing, setIsFollowing] = useState(true);
  // Sending is an explicit "take me to the newest row" intent, distinct from being near the bottom.
  const [pinTick, setPinTick] = useState(0);
  const follow = useCallback((value: boolean) => {
    if (following.current === value) return;
    following.current = value;
    setIsFollowing(value);
  }, []);
  const reading = useReadingWindow(conversation, socket, synced, isFollowing && !hasNewer);
  const { range, acceptPage, discard } = reading;
  const reported = useRef(0);
  const receipt = useRef(false);
  const [retry, retryReceipt] = useState(0);
  const currentSummary = useRef(conversation);
  currentSummary.current = conversation;
  const currentLast = useRef(lastSeq);
  currentLast.current = lastSeq;
  const recallAction = useRef<{ id: string; timer: number }>();
  const recallBatch = useRef<{ ids: Set<string>; remaining: number; timer?: number; queueTimer?: number }>();
  const deleteAction = useRef<{ id: string; timer: number; batch: boolean }>();
  const deletedSeqs = useRef(new Set<number>());
  const active = useRef<AbortController>();
  const commitOlder=useRef<(signal:AbortSignal,commit:()=>void)=>Promise<void>>();
  const intent = useRef<{direction:Direction; seq:number|undefined}>();
  const bounds = useRef({ first: 0, last: 0, older: false, newer: false, loaded: false });
  const live = useRef(new Map<number, TimelineMessage>());
  const recalled = useRef(new Set<number>());

  const decode = useCallback((message: HistoryMessage) => decodeHistoryMessage(keys, message, accountId), [accountId, keys]);

  const apply = useCallback((rows: TimelineMessage[], replace = false) => {
    const visible = rows.filter(row => !deletedSeqs.current.has(row.seq));
    for (const row of visible) rememberRecall(recalled.current, row);
    const affected = new Set(recalled.current);
    setRows(previous => mergeTimeline(replace ? [] : previous, visible, affected));
  }, []);

  const flushLive = useCallback(() => {
    const window = bounds.current;
    if (!window.loaded) return;
    const contiguous: TimelineMessage[] = [];
    for (const row of live.current.values()) {
      if (deletedSeqs.current.has(row.seq)) continue;
      if (row.seq >= window.first && row.seq <= window.last) contiguous.push(row);
    }
    if (!window.newer) {
      while (live.current.has(window.last + 1)) {
        const next = live.current.get(++window.last)!;
        if (!deletedSeqs.current.has(next.seq)) contiguous.push(next);
      }
      if (!window.first && contiguous.length) window.first = contiguous[0]!.seq;
    }
    // A recall may arrive beyond the loaded window yet refer to a visible row.
    if (contiguous.length || recalled.current.size) apply(contiguous);
  }, [apply]);

  const removeRows = useCallback((seqs: readonly number[]) => {
    if (!seqs.length) return;
    discard(seqs);
    const removed = new Set(seqs);
    live.current = new Map([...live.current].filter(([seq]) => !removed.has(seq)));
    setRows(previous => previous.some(row => removed.has(row.seq)) ? previous.filter(row => !removed.has(row.seq)) : previous);
  }, [discard]);

  const load = useCallback(async (direction: Direction, seq?: number) => {
    const window = bounds.current;
    if ((direction === 'older' && (!window.older || active.current)) ||
        (direction === 'newer' && (!window.newer || active.current))) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    intent.current = {direction,seq};
    setBusy(direction);
    setPageError(undefined);
    if (direction === 'latest' && !window.loaded) setPhase('loading');
    const opts = direction === 'older' ? { before_seq: window.first }
      : direction === 'newer' ? { after_seq: window.last }
        : direction === 'around' && seq !== undefined ? { around_seq: seq } : {};
    try {
      const saved = range.current;
      const page = await api.history(conversationId, { ...opts, reading: true,
        ...(saved ? { reading_from: saved.first, reading_to: saved.last } : {}) }, controller.signal, keys.authKeyId);
      const [rows, summary, markers] = await Promise.all([
        Promise.all(page.messages.map(decode)),
        page.conversation ? openConversation(keys.authKey, page.conversation) : undefined,
        page.reading ? openDeviceValue<ReadingPage>(keys.authKey, page.reading) : undefined,
      ]);
      if (controller.signal.aborted) return;
      const commit=()=>{
        if (currentDeviceKey() !== keys.authKey) return;
        if (summary && summary.conversation_id === conversationId) upsertConversation(summary, deletedSeqs.current);
        acceptPage(markers ?? (!saved ? localReadingPage(summary ?? currentSummary.current, rows, accountId) : undefined), direction);
        const replace = direction === 'latest' || direction === 'around';
        if (direction === 'around') follow(false);
        else if (direction === 'latest') {
          follow(true);
          if (window.loaded) setPinTick(tick => tick + 1);
        }
        const older = direction === 'newer' ? window.older : page.has_more;
        const newer = direction === 'older' ? window.newer : page.has_newer;
        bounds.current = {
          first: direction === 'newer' ? window.first : page.next_before ?? (replace ? 0 : window.first),
          last: direction === 'older' ? window.last : page.next_after ?? (replace ? 0 : window.last),
          older, newer, loaded: true,
        };
        apply(rows, replace);
        flushLive();
        setHasOlder(older);
        setHasNewer(newer);
        setPhase('ready');
        if (direction === 'latest') reportProblem('');
      };
      if(direction==='older'&&commitOlder.current)await commitOlder.current(controller.signal,commit);
      else commit();
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = describeError(error);
      if (!bounds.current.loaded) { setPhase('error'); reportProblem(message); }
      else setPageError({ direction, message, ...(seq !== undefined ? { seq } : {}) });
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        setBusy(undefined);
      }
    }
  }, [apply, conversationId, decode, flushLive, follow, keys, accountId, acceptPage, range]);

  useEffect(() => {
    tabResume.drop(resumeKey);
    if (resume) void load('around', resume.seq);
    else void load('latest');
    return () => { active.current?.abort(); active.current = undefined; };
  }, [load, resume, resumeKey]);

  const reportRead = useCallback(() => {
    const page = bounds.current;
    if (!currentSummary.current.unread || receipt.current || !page.loaded || page.newer || !following.current ||
        document.visibilityState !== 'visible' || !document.hasFocus()) return;
    const seq = page.last;
    if (!Number.isSafeInteger(seq) || seq >= Number.MAX_SAFE_INTEGER || seq <= reported.current) return;
    receipt.current = true;
    // HTTP returns an authoritative, sealed receipt even when the worker is offline.
    void api.markRead(conversationId, seq).then(async result => {
      const summary = await openConversation(keys.authKey, result.conversation);
      if (currentDeviceKey() !== keys.authKey || summary.conversation_id !== conversationId) return;
      reported.current = seq;
      upsertConversation(summary, deletedSeqs.current);
    }).catch(() => {
      if (socket.hasSynced && currentDeviceKey() === keys.authKey) socket.markRead(conversationId, seq);
    }).finally(() => {
      receipt.current = false;
      if (bounds.current.last > seq) retryReceipt(n => n + 1);
    });
  }, [conversationId, socket, keys]);

  useEffect(() => {
    document.addEventListener('visibilitychange', reportRead);
    window.addEventListener('focus', reportRead);
    window.addEventListener('online', reportRead);
    return () => {
      document.removeEventListener('visibilitychange', reportRead);
      window.removeEventListener('focus', reportRead);
      window.removeEventListener('online', reportRead);
    };
  }, [reportRead]);

  // A list refresh can discover a newer head without any message frame. Give
  // in-flight live delivery a chance to close the gap before replacing the tail.
  const requestedHead = useRef(0);
  useEffect(() => {
    if (busy || phase !== 'ready' || lastSeq <= bounds.current.last || requestedHead.current === lastSeq) return;
    const timer = window.setTimeout(() => {
      if (active.current || lastSeq <= bounds.current.last) return;
      if (following.current) {
        requestedHead.current = lastSeq;
        void load('latest');
      } else {
        bounds.current.newer = true;
        setHasNewer(true);
      }
    }, 120);
    return () => window.clearTimeout(timer);
  }, [lastSeq, busy, phase, load, isFollowing]);

  useEffect(() => {
    let disposed = false;
    let receiving = Promise.resolve();
    let epoch = 0;
    let syncId: string | undefined;
    // Refresh visibility *inside* the reading window. A policy notification
    // isn't a jump: never replace the window, reset its cursors or change follow.
    const refresh = new Set<number>();
    const restoring = new Set<number>();
    let updating:AbortController|undefined;
    async function refreshRows(controller:AbortController){
      const {signal}=controller;
      while(refresh.size&&!signal.aborted){
        const seq=refresh.values().next().value!;
        try{
          const page=await api.history(conversationId,{around_seq:seq},signal,keys.authKeyId);
          if(signal.aborted)return;
          const affected=page.messages.filter(row=>refresh.has(row.seq));
          const decoded=await Promise.all(affected.map(decode));
          if(signal.aborted)return;
          refresh.delete(seq);
          const recovered = new Set<number>();
          for (const row of decoded) {
            refresh.delete(row.seq);
            rememberRecall(recalled.current, row);
            if (restoring.delete(row.seq)) recovered.add(row.seq);
          }
          restoring.delete(seq);
          setRows(previous=>{
            const present=new Set(previous.map(row=>row.seq));
            const { first, last } = bounds.current;
            const changes=decoded.filter(row=>!deletedSeqs.current.has(row.seq) &&
              (present.has(row.seq) || (recovered.has(row.seq) && row.seq >= first && row.seq <= last)));
            return changes.length?mergeTimeline(previous,changes,recalled.current):previous;
          });
        }catch(error){
          if(!signal.aborted)reportProblem(describeError(error));
          return;
        }
      }
    }
    function startRefresh() {
      if (!refresh.size || (updating && !updating.signal.aborted)) return;
      const controller = updating = new AbortController();
      void refreshRows(controller).finally(() => {
        if (updating === controller) updating = undefined;
      });
    }
    function restore(seqs: readonly number[]) {
      const range = bounds.current;
      if (!range.loaded) { restartPage(); return; }
      for (const seq of seqs) {
        if ((range.older && seq < range.first) || (range.newer && seq > range.last)) continue;
        if (!range.first || seq < range.first) range.first = seq;
        if (seq > range.last) range.last = seq;
        restoring.add(seq);
        refresh.add(seq);
      }
      startRefresh();
    }
    function restartPage() {
      if (!active.current || !intent.current) return;
      active.current.abort();
      active.current = undefined;
      void load(intent.current.direction, intent.current.seq);
    }
    const receive = (frame: ServerFrame) => {
      if (frame.type === 'plugins.changed' && frame.conversation_id === conversationId) {
        epoch++;
        const changed = new Set(frame.seqs);
        updating?.abort();
        for(const seq of changed){
          if(frame.locked===true)refresh.delete(seq);
          else if(seq>=bounds.current.first&&seq<=bounds.current.last)refresh.add(seq);
        }
        // The target may be many pages away. Re-fetch the loaded replies by
        // their own sequences; only the server can release a withheld snapshot.
        if (frame.locked !== true) {
          for (const row of currentRows.current) {
            if (row.reply_to && changed.has(row.reply_to.reply_to_msg_id)) refresh.add(row.seq);
          }
        }
        // A page already being decrypted could still contain a superseded
        // projection. Restart that exact request, including pagination intent.
        restartPage();
        live.current.clear();
        if(frame.locked!==false)setRows(rows => maskTimeline(rows, changed, frame.plugin_id));
        startRefresh();
        return;
      }
      if (frame.type === 'message.deleted' && frame.conversation_id === conversationId) {
        for (const seq of frame.seqs) deletedSeqs.current.add(seq);
        removeRows(frame.seqs);
        return;
      }
      if (frame.type === 'message.restored' && frame.conversation_id === conversationId) {
        for (const seq of frame.seqs) deletedSeqs.current.delete(seq);
        restore(frame.seqs);
        return;
      }
      if (frame.type === 'sync.response') {
        const previous = deletedSeqs.current;
        deletedSeqs.current = new Set((frame.deleted_messages ?? [])
          .filter(mark => mark.conversation_id === conversationId).map(mark => mark.seq));
        removeRows([...deletedSeqs.current].filter(seq => !previous.has(seq)));
        const restored = [...previous].filter(seq => !deletedSeqs.current.has(seq));
        // ACK continuations share a request ID. Keep the reading window, cursors
        // and follow mode throughout the entire batch, including silent renewal.
        const first = syncId !== frame.request_id;
        syncId = frame.request_id;
        if (first && bounds.current.loaded) {
          updating?.abort();
          const before = epoch;
          if (!frame.checkpoint || !following.current) restartPage();
          receiving = receiving.then(async () => {
            if (disposed || syncId !== frame.request_id) return;
            live.current.clear();
            let snapshot: VisibilitySnapshot | undefined;
            if (frame.visibility) {
              try { snapshot = await openDeviceValue<VisibilitySnapshot>(keys.authKey, frame.visibility); }
              catch { if (!disposed) reportProblem('消息可见性校验失败，正在重新读取记录'); }
            }
            if (disposed || syncId !== frame.request_id) return;
            // Older servers, overflow or a newer live policy event require a
            // fresh device projection, never a guessed release or a latest jump.
            const policy = windowVisibility(conversationId, before === epoch ? snapshot : undefined);
            if (policy.owners.size) {
              void mediaCache.revoke(conversationId, [...policy.owners.keys()]);
              setRows(policy.mask);
            }
            for (const row of currentRows.current) {
              if (policy.needsHistory(row) || (frame.checkpoint && !following.current)) refresh.add(row.seq);
            }
            startRefresh();
          });
        }
        if (restored.length) restore(restored);
      }
      if (frame.type === 'message.new' || frame.type === 'message.batch' || frame.type === 'sync.response') {
        const incoming = (frame.type === 'message.new' ? [frame.message] : frame.messages)
          .filter(message => message.conversation_id === conversationId);
        const before = epoch;
        receiving = receiving.then(async () => {
          if (disposed) return;
          const decoded = await Promise.allSettled(incoming.map(message => decode({
            seq: message.seq, sender: message.sender_account_id, at: message.created_at, ciphertext: message.ciphertext,
            ...(message.anchor_seq === undefined ? {} : { anchor_seq: message.anchor_seq }),
          })));
          if (disposed || epoch !== before) return;
          for (const [index, message] of incoming.entries()) {
            const result = decoded[index]!;
            if (result.status === 'rejected') { reportProblem('收到了一条无法解密的消息'); continue; }
            const row = result.value;
            rememberRecall(recalled.current, row);
            let committed = row;
            if (message.client_msg_id) {
              const pending = pendingById.current.get(message.client_msg_id);
              if (pending) materialized.current.add(message.client_msg_id);
              pendingById.current.delete(message.client_msg_id);
              setPendingRows(previous => previous.filter(item => item.clientMsgId !== message.client_msg_id));
              // 键必须与 materialize 一致，否则同一条消息会以两个键各显示一次。
              committed = { ...row, key: pending?.key ?? rowKeys.current.get(message.client_msg_id) ?? row.key,
                at: pending?.at ?? row.at, status: 'sent', clientMsgId: message.client_msg_id };
            }
            live.current.set(committed.seq, committed);
            if (live.current.size > maxLiveBuffer) live.current.delete(live.current.keys().next().value!);
          }
          flushLive();
          const current = bounds.current;
          // The head describes the whole queue. ACK the remaining batches
          // before deciding whether HTTP needs to fill a delivery gap.
          if (frame.type === 'sync.response' && frame.more_pending) return;
          const head = frame.type === 'sync.response'
            ? frame.conversations.find(item => item.conversation_id === conversationId)?.last_seq ?? currentLast.current : 0;
          if (frame.type === 'sync.response' && frame.checkpoint) {
            if (following.current && !(active.current && (intent.current?.direction === 'around' || intent.current?.direction === 'older'))) {
              void load('latest');
              return;
            }
            if (head > current.last) {
              current.newer = true;
              setHasNewer(true);
            }
            return;
          }
          const hasGap = head > current.last || incoming.some(message => message.seq > current.last);
          if (current.loaded && !current.newer && !active.current && hasGap) {
            current.newer = true;
            setHasNewer(true);
            if (following.current) void load('newer');
          }
        });
        return;
      }
      if ((frame.type === 'message.recall.ack' || frame.type === 'error') && typeof frame.request_id === 'string'
        && recallBatch.current?.ids.delete(frame.request_id)) {
        window.clearTimeout(recallBatch.current.timer);
        const batch = recallBatch.current;
        if (frame.type === 'error') {
          window.clearTimeout(batch.queueTimer);
          recallBatch.current = undefined;
          setRecallBatchPending(false);
          reportProblem(frame.code === 'recall_forbidden' ? '只能撤回自己发送的消息' : '撤回失败，请重试');
          return;
        }
        batch.remaining -= 1;
        if (batch.remaining === 0) {
          window.clearTimeout(batch.queueTimer);
          recallBatch.current = undefined;
          setRecallBatchPending(false);
          setNotice('已撤回所选消息');
        }
        return;
      }
      if ((frame.type === 'message.recall.ack' || frame.type === 'error') && recallAction.current?.id === frame.request_id) {
        window.clearTimeout(recallAction.current.timer);
        recallAction.current = undefined;
        setRecallPending(undefined);
        if (frame.type === 'error') reportProblem(frame.code === 'recall_forbidden' ? '只能撤回自己发送的消息' : '撤回失败，请重试');
        else setNotice('已撤回消息');
        return;
      }
      if ((frame.type === 'message.delete.ack' || frame.type === 'error') && deleteAction.current?.id === frame.request_id) {
        window.clearTimeout(deleteAction.current.timer);
        deleteAction.current = undefined;
        setDeletePending(undefined);
        setDeleteBatchPending(false);
        if (frame.type === 'error') reportProblem(frame.code === 'delete_forbidden' ? '这条消息无法删除' : '删除失败，请重试');
        else setNotice('已移入消息回收站');
        return;
      }
    };
    const unsubscribe = socket.subscribe(receive);
    const local = (event: Event) => {
      const {conversation,seqs,pluginId,locked} = (event as CustomEvent).detail;
      receive({ type:'plugins.changed',conversation_id:conversation,seqs,plugin_id:pluginId,locked });
    };
    window.addEventListener('closechat:protection',local);
    return () => {
      disposed = true;
      updating?.abort();
      window.removeEventListener('closechat:protection',local);
      unsubscribe();
      window.clearTimeout(recallAction.current?.timer);
      window.clearTimeout(recallBatch.current?.timer);
      window.clearTimeout(recallBatch.current?.queueTimer);
      window.clearTimeout(deleteAction.current?.timer);
    };
  }, [conversationId, decode, flushLive, keys, load, removeRows, reportProblem, socket]);

  function needsLatest() {
    const page = bounds.current;
    return page.newer || currentLast.current > page.last;
  }

  function scroll(element: HTMLElement, movement: number): void {
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    follow(!bounds.current.newer && remaining < 48);
    if (!pageError && busy !== 'latest') {
      if (movement < 0 && element.scrollTop < 96) void load('older');
      if (movement > 0 && remaining < 96) void load('newer');
    }
    reportRead();
  }

  function locate(seq: number): void {
    follow(false);
    if (!windowRows.some(row => row.seq === seq)) void load('around', seq);
  }

  const materialized = useRef(new Set<string>());
  const knownPending = useRef(new Set<string>());
  // 幂等键到 React 行键的映射：materialize 之后 pendingById 会被删除，
  // 但随后到达的 message.new 仍必须复用同一个键，否则整行会被卸载重建。
  const rowKeys = useRef(new Map<string, string>());

  function applyOutbox(items: OutboxView[]): void {
    // 已经落到窗口里的消息不再以“待发”身份回来，否则同一行会短暂出现两次。
    const rows = items.filter(item => item.conversationId === conversationId && !materialized.current.has(item.id)).map(item => ({
      ...item.content, ...(item.stickerSources ? { stickerSources:item.stickerSources } : {}),
      key: 'local:' + item.id, seq: Number.MAX_SAFE_INTEGER, own: true, from: accountId,
      at: item.at, status: item.status === 'failed' ? 'failed' : item.status, clientMsgId: item.id,
    } satisfies TimelineMessage));
    rows.sort((a, b) => a.at - b.at);
    const added = rows.filter(row => row.clientMsgId && !knownPending.current.has(row.clientMsgId));
    for (const row of rows) if (row.clientMsgId) { knownPending.current.add(row.clientMsgId); rowKeys.current.set(row.clientMsgId, row.key); }
    pendingById.current = new Map(rows.filter(row => row.clientMsgId).map(row => [row.clientMsgId!, row]));
    setPendingRows(rows);
    // 发送后跟随到底部：窗口不贴尾时先补一页最新，再置为跟随。
    if (added.length) {
      if (bounds.current.newer) void load('latest');
      else follow(true);
      setPinTick(tick => tick + 1);
    }
  }

  /** Moves a pending row into the window in the same commit, so sending never blinks. */
  function materialize(clientMsgId: string, seq: number): void {
    const row = pendingById.current.get(clientMsgId);
    if (!row || !Number.isSafeInteger(seq) || seq <= 0) return;
    pendingById.current.delete(clientMsgId);
    materialized.current.add(clientMsgId);
    rowKeys.current.set(clientMsgId, row.key);
    if (!live.current.has(seq)) live.current.set(seq, acknowledgePending(row, seq));
    flushLive();
    setPendingRows(previous => previous.filter(item => item.clientMsgId !== clientMsgId));
  }

  function requestRecall(seq: number, tickets?: string[]): void {
    if (recallAction.current) return;
    try {
      const id = socket.recall(conversationId, seq, tickets);
      reportProblem('');
      setRecallPending(seq);
      recallAction.current = { id, timer: window.setTimeout(() => {
        recallAction.current = undefined;
        setRecallPending(undefined);
        reportProblem('撤回确认超时，请重试');
      }, pendingTimeoutMs) };
    } catch { reportProblem('连接尚未就绪，请重试'); }
  }

  function requestRecallMany(seqs: number[], tickets?: string[]): void {
    if (recallBatch.current || recallAction.current) return;
    const unique = [...new Set(seqs)].sort((left, right) => left - right);
    if (!unique.length) return;
    const batch: { ids: Set<string>; remaining: number; timer?: number; queueTimer?: number } = {
      ids: new Set(), remaining: unique.length,
    };
    recallBatch.current = batch;
    setRecallBatchPending(true);
    let index = 0;
    const sendNext = () => {
      const seq = unique[index++];
      if (seq === undefined || recallBatch.current !== batch) return;
      try {
        batch.ids.add(socket.recall(conversationId, seq, tickets));
      } catch {
        window.clearTimeout(batch.timer);
        window.clearTimeout(batch.queueTimer);
        recallBatch.current = undefined;
        setRecallBatchPending(false);
        reportProblem('连接尚未就绪，请重试');
        return;
      }
      if (index < unique.length) batch.queueTimer = window.setTimeout(sendNext, 60);
    };
    sendNext();
    batch.timer = window.setTimeout(() => {
      if (recallBatch.current !== batch) return;
      window.clearTimeout(batch.queueTimer);
      recallBatch.current = undefined;
      setRecallBatchPending(false);
      reportProblem('撤回确认超时，请重试');
    }, pendingTimeoutMs + unique.length * 60);
  }

  function requestDelete(input: number | number[], tickets?: string[]): void {
    if (deleteAction.current) return;
    const seqs = (Array.isArray(input) ? input : [input]).slice().sort((left, right) => left - right);
    if (!seqs.length) return;
    try {
      const id = socket.deleteMessages(conversationId, seqs, tickets);
      reportProblem('');
      setDeletePending(seqs.length === 1 ? seqs[0] : undefined);
      setDeleteBatchPending(seqs.length > 1);
      deleteAction.current = { id, batch: seqs.length > 1, timer: window.setTimeout(() => {
        deleteAction.current = undefined;
        setDeletePending(undefined);
        setDeleteBatchPending(false);
        reportProblem('删除确认超时，请重试');
      }, pendingTimeoutMs) };
    } catch { reportProblem('连接尚未就绪，请重试'); }
  }

  // 稳定的数组身份：列表的投影与行布局以它做记忆化，不能每帧都换新数组。
  const recalledTargets = useMemo<ReadonlySet<number>>(() => new Set(recalled.current), [recalled.current.size]);
  const messages = useMemo(() => projectLocalReplies(windowRows, hasNewer ? [] : pendingRows, recalledTargets),
    [hasNewer, pendingRows, windowRows, recalledTargets]);
  useEffect(() => { reportRead(); }, [isFollowing, messages, reportRead, conversation.unread, lastSeq, synced, retry, hasNewer]);

  return { resume, resumeKey, messages, recalledTargets, reading, phase, problem, problemKind, notice, clearNotice: () => setNotice(''),
    commitOlder, pageError, busy, hasOlder, hasNewer, needsLatest, following: isFollowing, follow, scroll, load, locate, applyOutbox, materialize,
    pinTick, requestRecall, recallPending, requestRecallMany, recallBatchPending,
    requestDelete, deletePending, deleteBatchPending };
}

export type ChatTimeline = ReturnType<typeof useChatTimeline>;
