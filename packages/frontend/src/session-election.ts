/* Fallback for browsers without SharedWorker. Web Locks fences transport ownership. */
import { randomUuid } from './platform-crypto.ts';
import { createSessionOwner, type OwnerEvent, type OwnerRequest } from './session-owner.ts';

type Packet =
  | { type: 'discover' }
  | { type: 'owner' | 'released'; term: string }
  | { type: 'request'; term: string; tab: string; request: OwnerRequest }
  | { type: 'event'; term: string; tab?: string; event: OwnerEvent }
  | { type: 'probe' }
  | { type: 'alive'; term: string };

export function openElectedPort(receive: (event: OwnerEvent) => void,
  prepareBoot: () => Omit<Extract<OwnerRequest, { type: 'boot' }>, 'id'> | undefined) {
  const channel = new BroadcastChannel('closechat-session-v1');
  const tab = randomUuid();
  const abort = new AbortController();
  let leader: ReturnType<typeof createSessionOwner> | undefined;
  let release: (() => void) | undefined;
  let term: string | undefined;
  const queued: OwnerRequest[] = [];
  const pending = new Map<string, string>();
  // iOS suspends background tabs, including the elected one. Without a heartbeat the
  // foreground tab waits on a leader that will never answer and every request ends in a
  // timeout, so a silent leader is replaced by stealing the lock.
  let lastLeaderPacket = Date.now();

  function post(packet: Packet) {
    deliver(packet);
    channel.postMessage(packet);
  }

  function deliver(packet: Packet) {
    switch (packet.type) {
      case 'discover': if (leader && term) post({ type: 'owner', term }); break;
      case 'probe': if (leader && term) post({ type: 'alive', term }); break;
      case 'alive': if (packet.term === term) lastLeaderPacket = Date.now(); break;
      case 'owner': {
        if (term === packet.term) break;
        const restore = queued.some(message => message.type === 'boot') ? undefined : prepareBoot();
        term = packet.term;
        if (restore) send({ ...restore, id: randomUuid() });
        for (const request of queued.splice(0)) send(request);
        break;
      }
      case 'released':
        if (term === packet.term) {
          term = undefined;
          prepareBoot();
          for (const [id, sentTerm] of pending) if (sentTerm === packet.term) {
            pending.delete(id);
            receive({ type: 'result', id, error: { message: '连接正在移交，请重试' } });
          }
        }
        break;
      case 'request':
        if (leader && packet.term === term) leader.receive(packet.request, event => {
          post({ type: 'event', term: packet.term, tab: packet.tab, event });
        });
        break;
      case 'event':
        if (packet.term === term && (!packet.tab || packet.tab === tab)) {
          if (packet.event.type === 'result') { pending.delete(packet.event.id); waiting.delete(packet.event.id); }
          receive(packet.event);
        }
        break;
    }
  }

  function send(request: OwnerRequest) {
    if (!term) {
      if (request.type !== 'boot' && request.type !== 'login') throw new Error('连接正在移交，请重试');
      if (queued.length >= 8) throw new Error('会话请求过多，请重试');
      queued.push(request);
      return;
    }
    pending.set(request.id, term);
    waiting.set(request.id, Date.now());
    post({ type: 'request', term, tab, request });
  }

  function becomeLeader(options: LockOptions = {}) {
    return navigator.locks.request('closechat-session-owner', { signal: abort.signal, ...options }, async () => {
      const generation = randomUuid();
      leader = createSessionOwner();
      leader.add(event => post({ type: 'event', term: generation, event }));
      lastLeaderPacket = Date.now();
      post({ type: 'owner', term: generation });
      await new Promise<void>(resolve => { release = resolve; });
      leader = undefined;
      term = undefined;
    }).catch(() => undefined);
  }

  channel.onmessage = ({ data }: MessageEvent<Packet>) => deliver(data);
  channel.postMessage({ type: 'discover' } satisfies Packet);
  void becomeLeader();

  // Only a visible tab that is actually waiting on an answer takes over from a silent
  // leader; a healthy owner must never be replaced just because it is idle.
  const waiting = new Map<string, number>();
  const watchdog = setInterval(() => {
    if (document.visibilityState !== 'visible' || leader || !term) return;
    if (!waiting.size) return;
    post({ type: 'probe' });
    const oldest = Math.min(...waiting.values());
    if (Date.now() - oldest < 8000 || Date.now() - lastLeaderPacket < 8000) return;
    lastLeaderPacket = Date.now();
    waiting.clear();
    term = undefined;
    void becomeLeader({ steal: true } as unknown as LockOptions);
  }, 3000);

  window.addEventListener('pagehide', () => {
    clearInterval(watchdog);
    if (leader && term) {
      leader.dispose();
      leader = undefined;
      post({ type: 'released', term });
    }
    if (release) release(); else abort.abort();
    channel.close();
  }, { once: true });
  window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
  return { send };
}
