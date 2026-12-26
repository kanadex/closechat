/**
 * Only explicitly projected fields reach the SDK. The chat, admin and service
 * runtimes never share a global scope, request instrumentation or a replay buffer.
 */
import {
  SDK_VERSION, createEventEnvelope, createSessionEnvelope, createTransport, dsnFromString,
  getEnvelopeEndpointWithUrlEncodedAuth, makeSession, closeSession, updateSession, uuid4,
  type Event, type Session, type Transport,
} from '@sentry/core';

export { SDK_VERSION };

export type Surface = 'chat-web' | 'admin-web' | 'chat-server' | 'admin-server';
export type Categories = { errors:boolean; performance:boolean; sessions:boolean };
export interface Policy extends Categories {
  dsn: string;
  enabled: boolean;
  tracesSampleRate: number;
  environment: 'development' | 'production';
}
export type Fault = 'unhandled' | 'rejection' | 'resource' | 'startup' | 'http' | 'websocket' | 'react';
export type Operation = 'web.startup' | 'server.startup' | 'http.server' | 'web.vitals' | 'viewer.image.open' | 'viewer.image.close'
  | 'viewer.sticker.open' | 'viewer.sticker.close' | 'ws.connect' | 'message.send';
export type Stage = 'settings' | 'database' | 'redis' | 'media' | 'plugins' | 'listener'
  | 'script' | 'react' | 'ready' | 'first_frame' | 'transition' | 'authentication' | 'handshake' | 'sync' | 'validation' | 'write' | 'ack';
export type WebVitals = Partial<Record<'LCP'|'FCP'|'INP'|'TTFB'|'CLS',number>>;
export type HttpArea = 'auth'|'media'|'stickers'|'conversations'|'plugins'|'users'|'environment'|'overview'|'other';
type TraceDetails = {vitals?:WebVitals; http?:{area:HttpArea;status:number}};
export type Timing = { stage: Stage; start: number; end: number };
type Outcome = 'ok' | 'internal_error' | 'cancelled' | 'unavailable' | 'invalid_argument' | 'permission_denied' | 'unauthenticated' | 'not_found' | 'resource_exhausted';
const metadata = {sdk:{name:'sentry.javascript.core', version:SDK_VERSION}};
const spanId = () => uuid4().slice(0,16);

export function publicEndpoint(raw: string) {
  if (!raw || raw.length > 512) return;
  if (!/^https?:\/\/[a-z\d_-]+@[a-z\d.-]+(?::\d+)?\/(?:[a-z\d._-]+\/)*\d+$/i.test(raw)) return;
  const dsn = dsnFromString(raw);
  if (!dsn || dsn.pass || !dsn.publicKey || !/^\d+$/.test(dsn.projectId)) return;
  if (dsn.protocol !== 'https' && !(dsn.protocol === 'http' && ['127.0.0.1','localhost'].includes(dsn.host))) return;
  return getEnvelopeEndpointWithUrlEncodedAuth(dsn);
}

// Stack messages, function names and file paths can contain user input. Keep only
// coordinates in our own bundles. Unbundled frames are reduced to source category.
function framesFor(error: unknown) {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return [];
  const frames = [];
  for (const line of error.stack.split('\n').slice(0,40)) {
    const match = /[\\/]([\w.-]+\.[cm]?[jt]sx?):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const filename = match[1]!;
    if (!/^(?:server|admin-server)(?:\.runtime)?\.js$|^(?:index|admin|chat|vendor|fluentui|lottie|lottie_light_canvas|session-worker|motion-worker|sticker-render-worker|webp-worker|sentry)-[\w-]{8}\.js$/.test(filename)) continue;
    frames.push({filename:'app:///'+filename, lineno:Number(match[2]), colno:Number(match[3]), in_app:true});
  }
  return frames.reverse();
}

export class SentryReporter {
  readonly surface: Surface;
  readonly release: string;
  readonly policy: Policy;
  readonly uid: string;
  private readonly runtime: {system?:string;runtime?:string};
  private readonly transport: Transport | undefined;
  private readonly pending = new Set<AbortController>();
  private readonly recent = new Map<string, number>();
  private readonly trail: {timestamp:number; category:string; message:string}[] = [];
  private session?: Session;
  private stopped = false;
  readonly delivery = {accepted:0, failed:0, dropped:0, lastEvent:'', lastResult:'', lastAttemptAt:0};

  constructor(surface: Surface, release: string, policy: Policy, uid = uuid4(), runtime: {system?:string;runtime?:string} = {}) {
    this.runtime = runtime;
    this.surface = surface;
    this.release = release;
    this.policy = policy;
    this.uid = uid;
    const url = policy.enabled && publicEndpoint(policy.dsn);
    if (!url || !(policy.errors || policy.sessions || policy.performance)) return;
    this.transport = createTransport({
      bufferSize: 16,
      recordDroppedEvent: reason => { if (reason !== 'network_error') this.delivery.dropped++; },
    }, async ({body}) => {
      const controller = new AbortController();
      this.pending.add(controller);
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch(url, {
          method:'POST', body:typeof body === 'string' ? body : new TextDecoder().decode(body),
          signal:controller.signal, credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', keepalive:true,
        });
        this.delivery.lastResult = 'HTTP ' + response.status;
        this.delivery.lastAttemptAt = Date.now();
        if (response.ok) this.delivery.accepted++;
        else this.delivery.failed++;
        void response.body?.cancel().catch(() => {});
        return {statusCode:response.status, headers:{
          'x-sentry-rate-limits':response.headers.get('x-sentry-rate-limits'),
          'retry-after':response.headers.get('retry-after'),
        }};
      } catch (error) {
        if (!controller.signal.aborted || !this.stopped) {
          this.delivery.lastAttemptAt = Date.now();
          this.delivery.lastResult = controller.signal.aborted ? 'timeout' : 'network-error';
          this.delivery.failed++;
        }
        throw error;
      } finally {
        clearTimeout(timeout);
        this.pending.delete(controller);
      }
    });
    if (policy.sessions) {
      this.session = makeSession({release, environment:policy.environment, did:uid});
      this.sendSession();
    }
  }

  get active() { return !!this.transport && !this.stopped; }
  counters() {
    const {accepted,failed,dropped} = this.delivery;
    return {active:this.active,accepted,failed,dropped};
  }

  private sendSession() {
    if (!this.session || !this.transport) return;
    void Promise.resolve(this.transport.send(createSessionEnvelope(this.session, undefined, metadata))).catch(() => {});
    updateSession(this.session,{init:false});
  }

  private send(event: Event) {
    if (!this.transport || this.stopped) return;
    const id = uuid4();
    const payload: Event = {event_id:id, platform:this.surface.endsWith('-web') ? 'javascript' : 'node',
      environment:this.policy.environment, release:this.release, timestamp:Date.now()/1000,
      user:{id:this.uid}, ...event, tags:{surface:this.surface,...this.runtime,...event.tags}};
    if (event.type !== 'transaction') this.delivery.lastEvent = id;
    void Promise.resolve(this.transport.send(createEventEnvelope(payload, undefined, metadata))).catch(() => {});
  }

  fault(kind:Fault, error:unknown, fatal = false) {
    if (!this.active) return;
    if (this.session && (!this.session.errors || fatal)) {
      updateSession(this.session,{errors:1});
      if (fatal) closeSession(this.session,'crashed');
      this.sendSession();
    }
    if (!this.policy.errors) return;
    const type = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError'
      : error instanceof SyntaxError ? 'SyntaxError' : error instanceof ReferenceError ? 'ReferenceError' : 'Error';
    const frames = framesFor(error);
    const top = frames.at(-1);
    const key = [this.surface, kind, type, top?.filename, top?.lineno, top?.colno].join('/');
    const now = Date.now();
    if (now - (this.recent.get(key) ?? 0) < 10000) { this.delivery.dropped++; return; }
    if (this.recent.size >= 64) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(key,now);
    this.send({level:fatal ? 'fatal' : 'error', fingerprint:[key], breadcrumbs:[...this.trail],
      exception:{values:[{type, value:this.surface + ' / ' + kind, mechanism:{type:kind, handled:!fatal && kind!=='unhandled' && kind!=='rejection'},
        ...(frames.length ? {stacktrace:{frames}} : {})}]}});
  }

  trace(operation:Operation, start:number, end:number, stages:Timing[] = [], outcome:Outcome = 'ok', worstFrameMs?:number, details:TraceDetails = {}) {
    if (!this.active || !this.policy.performance || !Number.isFinite(end-start) || end < start) return;
    const timestamp = (at:number) => (performance.timeOrigin + at) / 1000;
    this.trail.push({timestamp:timestamp(end), category:operation, message:outcome});
    if (this.trail.length > 8) this.trail.shift();
    if (Math.random() >= this.policy.tracesSampleRate) return;
    const trace_id = uuid4(), span_id = spanId();
    const measurements:NonNullable<Event['measurements']> = {duration_ms:{value:end-start,unit:'millisecond'}};
    for (const span of stages) {
      measurements[span.stage+'_ms'] = {value:span.end-span.start,unit:'millisecond'};
    }
    if (worstFrameMs !== undefined) measurements.longest_frame = {value:worstFrameMs,unit:'millisecond'};
    if (details.vitals) {
      for (const key of ['LCP','FCP','INP','TTFB','CLS'] as const) {
        const value = details.vitals[key];
        if (value !== undefined && Number.isFinite(value) && value >= 0) {
          measurements[key.toLowerCase()] = {value,unit:key === 'CLS' ? '' : 'millisecond'};
        }
      }
    }
    const http = details.http;
    this.send({type:'transaction', transaction:operation, transaction_info:{source:'custom'},
      start_timestamp:timestamp(start), timestamp:timestamp(end),
      contexts:{trace:{op:operation,trace_id,span_id,status:outcome}},
      measurements,
      ...(http ? {tags:{'http.area':http.area,'http.status_code':http.status}} : {}),
      spans:stages.map(s => ({op:operation+'.stage',description:s.stage,data:{},trace_id,span_id:spanId(),parent_span_id:span_id,
        start_timestamp:timestamp(s.start),timestamp:timestamp(s.end)}))});
  }

  // Changing consent cancels pending work. Normal shutdown drains the queue.
  cancel() {
    this.stopped = true;
    for (const request of this.pending) request.abort();
  }
  async close() {
    if (!this.active) return;
    if (this.session?.status === 'ok') {
      closeSession(this.session);
      this.sendSession();
    }
    this.stopped = true;
    await this.transport?.flush(1500);
    this.cancel();
  }
}
