import { onCLS, onFCP, onINP, onLCP, onTTFB, type Metric } from 'web-vitals';
import { SentryReporter, publicEndpoint, type Categories, type Fault, type Operation, type Policy,
  type Timing, type WebVitals } from '@closechat/shared/sentry';

type Browser = 'chat-web' | 'admin-web';
type Status = 'loading' | 'offline' | 'unconfigured' | 'disabled' | 'ready';
type Snapshot = {status:Status; surface:Browser; preferences:Categories; policy?:Policy; persistent:boolean};
const defaults:Categories = {errors:true,performance:true,sessions:true};
const started = performance.now();
const listeners = new Set<() => void>();
let state:Snapshot = {surface:'chat-web',status:'loading',preferences:defaults,persistent:true};
let reporter:SentryReporter | undefined;
let storageKey:string;
let reactAt = 0;
let readyAt = 0;
let startupPending = true;
const earlyErrors: {kind:Fault;error:unknown}[] = [];
const last = new Map<Operation,{duration:number;gap?:number;stages:Timing[]}>();
let vitals:WebVitals = {};
let vitalsStart = 0;
let reportedVitals = false;

// Web Vitals entries may reference DOM elements and URLs. Retain only the latest numeric measurements.
function recordVital({name,value}:Metric) {
  if (state.preferences.performance && state.policy?.performance !== false) vitals[name] = value;
}

function sendVitals() {
  if (reportedVitals || !Object.keys(vitals).length || !reporter?.active) return;
  reportedVitals = true;
  reporter.trace('web.vitals',vitalsStart,performance.now(),[],'ok',undefined,{vitals});
}

export function subscribeTelemetry(listener:()=>void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const telemetryState = () => state;
function notify() { for (const listener of listeners) listener(); }

function preferences():Categories {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    return {errors:value.errors !== false,performance:value.performance !== false,sessions:value.sessions !== false};
  } catch {
    state = {...state,persistent:false};
    return state.preferences;
  }
}

export function browserRuntime() {
  const ua = navigator.userAgent;
  const platform = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android|Windows|Macintosh|Linux/.exec(ua)?.[0];
  const browser = /(?:EdgA?|EdgiOS|Firefox|FxiOS|CriOS)\/[\d.]+/.exec(ua) ?? /(?:Chrome|Version)\/[\d.]+/.exec(ua);
  return {platform, browser:browser?.[0].replace('Version/','Safari/')};
}

function applyPolicy() {
  if (!state.preferences.performance || state.policy?.performance === false) vitals = {};
  reporter?.cancel();
  reporter = undefined;
  const {policy,preferences:prefs,surface} = state;
  if (policy && state.status === 'ready') {
    const effective = {...policy, errors:prefs.errors && policy.errors, performance:prefs.performance && policy.performance,
      sessions:prefs.sessions && policy.sessions};
    if (effective.errors || effective.performance || effective.sessions) {
      let uid:string | undefined;
      try {
        const stored = localStorage.getItem(storageKey+'.uid');
        if (stored && /^[0-9a-f]{32}$/.test(stored)) uid = stored;
      } catch { state = {...state,persistent:false}; }
      const {platform,browser} = browserRuntime();
      reporter = new SentryReporter(surface,__CLCT_BUILD__.release,effective,uid,{
        ...(platform ? {system:platform} : {}), ...(browser ? {runtime:browser.split('.')[0]} : {}),
      });
      if (!uid) {
        try { localStorage.setItem(storageKey+'.uid',reporter.uid); }
        catch { state = {...state,persistent:false}; }
      }
    }
  }
  notify();
}

export function setTelemetry(key:keyof Categories,enabled:boolean) {
  const next = {...state.preferences,[key]:enabled};
  try {
    localStorage.setItem(storageKey,JSON.stringify(next));
    if (!next.errors && !next.performance && !next.sessions) localStorage.removeItem(storageKey+'.uid');
  } catch { state = {...state,persistent:false}; }
  state = {...state,preferences:next};
  applyPolicy();
}

function capture(kind:Fault,error:unknown) {
  if (!state.preferences.errors) return;
  if (state.status === 'loading' && earlyErrors.length < 4) earlyErrors.push({kind,error});
  else reporter?.fault(kind,error);
}

export function initializeTelemetry(surface:Browser,endpoint:string) {
  storageKey = 'closechat.telemetry.' + surface;
  state = {...state,surface,preferences:preferences()};
  window.addEventListener('error',(event:Event) => {
    if (event instanceof ErrorEvent) capture('unhandled',event.error);
    else if (event.target instanceof HTMLScriptElement) capture('resource',null);
  },true);
  window.addEventListener('unhandledrejection',event => capture('rejection',event.reason));
  window.addEventListener('storage',event => {
    if (!event.key || event.key === storageKey) {
      state = {...state,preferences:preferences()};
      applyPolicy();
    }
  });
  onTTFB(recordVital);
  onFCP(recordVital);
  // pagehide can precede visibilitychange. Cache updated values, but send only once per visit.
  onLCP(recordVital,{reportAllChanges:true});
  onCLS(recordVital,{reportAllChanges:true});
  onINP(recordVital,{reportAllChanges:true});
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) queueMicrotask(sendVitals);
  });
  window.addEventListener('pagehide',() => { sendVitals(); void reporter?.close(); });
  window.addEventListener('pageshow',event => {
    if (event.persisted) {
      vitals = {};
      vitalsStart = performance.now();
      reportedVitals = false;
      state = {...state,preferences:preferences()};
      applyPolicy();
    }
  });
  void fetch(endpoint,{cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(5000)}).then(async response => {
    if (!response.ok) throw Error('telemetry settings unavailable');
    const policy:Policy = await response.json();
    if (typeof policy.enabled !== 'boolean') throw Error('invalid telemetry settings');
    state = {...state,policy,status:!policy.enabled ? 'disabled' : publicEndpoint(policy.dsn) ? 'ready' : 'unconfigured'};
    applyPolicy();
    for (const item of earlyErrors) reporter?.fault(item.kind,item.error);
    finishStartup();
  }).catch(() => { state = {...state,status:'offline'}; notify(); }).finally(() => { earlyErrors.length=0; });
}

export function reactMounted() { reactAt ||= performance.now(); }
export function appReady() {
  if (readyAt) return;
  requestAnimationFrame(() => { readyAt ||= performance.now(); finishStartup(); });
}
function finishStartup() {
  if (!startupPending || !readyAt || state.status === 'loading') return;
  startupPending = false;
  measure('web.startup',0,readyAt,[
    {stage:'script',start:0,end:started}, {stage:'react',start:started,end:reactAt}, {stage:'ready',start:reactAt,end:readyAt},
  ]);
}

export function measure(operation:Operation,start:number,end:number,stages:Timing[]=[],gap?:number) {
  last.set(operation,{stages,duration:Math.round(end-start),...(gap !== undefined ? {gap:Math.round(gap)}:{})});
  reporter?.trace(operation,start,end,stages,'ok',gap);
}

// Observe only the lifetime of the transition. No layout reads, state updates or timers on the animation path.
export function observeTransition(operation:Operation) {
  const start = performance.now();
  let previous = start, first = 0, gap = 0, handle = 0;
  let done = false;
  const frame = () => {
    const now = performance.now();
    if (now - start > 3000) return;
    first ||= now;
    gap = Math.max(gap,now-previous);
    previous = now;
    handle = requestAnimationFrame(frame);
  };
  handle = requestAnimationFrame(frame);
  return (finished:boolean) => {
    if (done) return;
    done = true;
    cancelAnimationFrame(handle);
    if (!finished) return;
    const end = performance.now();
    measure(operation,start,end,first ? [{stage:'first_frame',start,end:first},{stage:'transition',start:first,end}] : [],
      Math.max(gap,end-previous));
  };
}

export function diagnostics() {
  return { reporter, vitals:{...vitals}, timings:new Map(last), readyAt, reactAt, started };
}
