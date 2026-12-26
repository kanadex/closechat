import { version as reactVersion } from 'react';
import { SDK_VERSION, type SentryReporter } from '@closechat/shared/sentry';
import type { AdminDiagnostics, ConsoleOverview } from '@closechat/shared/admin';
import type { SocketStatus } from './socket.ts';
import { browserRuntime, diagnostics, telemetryState } from './telemetry.ts';

export type AdminReports = { diagnostics():Promise<AdminDiagnostics|null>; overview():Promise<ConsoleOverview> };
export type SocketSnapshot = () => Pick<SocketStatus,'state'|'attempt'|'synced'>;
type Fields = Record<string,string|number|boolean|undefined>;

function print(fields:Fields, prefix='') {
  const lines:string[] = [];
  for (const [key,value] of Object.entries(fields)) {
    if (value === undefined || value === '') continue;
    const text = typeof value === 'boolean' ? (value ? 'True' : 'False') : String(value).replace(/[\r\n]+/g,' ');
    lines.push(prefix + key + ': ' + text);
  }
  return lines.join('\n');
}

const memory = (bytes:number) => (bytes / 1048576).toFixed(2) + ' MiB (' + bytes + ' Bytes)';
const ms = (time?:number) => time ? Math.round(time) : undefined;
function deliveryFields(value?:SentryReporter['delivery']):Fields {
  return value ? {
    SentryAccepted:value.accepted, SentryFailed:value.failed, SentryDropped:value.dropped,
    SentryLastResult:value.lastResult,
    SentryLastResultUtc:value.lastAttemptAt ? new Date(value.lastAttemptAt).toISOString() : undefined,
    SentryLastErrorEventId:value.lastEvent,
  } : {};
}

const durations:Record<string,string> = {
  'ws.connect':'WebSocketConnect', 'viewer.image.open':'ImageOpen', 'viewer.image.close':'ImageClose',
  'viewer.sticker.open':'StickerOpen', 'viewer.sticker.close':'StickerClose',
};

export function clientSnapshot(socket?:SocketSnapshot):string {
  const {surface,status,preferences,policy,persistent} = telemetryState();
  const {reporter,timings,vitals,readyAt,reactAt,started} = diagnostics();
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const heap = (performance as Performance & {memory?:{usedJSHeapSize:number}}).memory;
  const {platform,browser} = browserRuntime();
  const connection = socket?.();
  const fields:Fields = {
    WebVersion:__CLCT_BUILD__.display, PackageVersion:__CLCT_BUILD__.version, WebSurface:surface,
    ReactVersion:reactVersion, SystemPlatform:platform, Browser:browser,
    SentryUid:reporter?.uid,
    SentryTelemetryEnabled:preferences.errors || preferences.performance || preferences.sessions,
    SentrySdkEnabled:reporter?.active ?? false,
    SentryConfigStatus:status, SentryRelease:__CLCT_BUILD__.release,
    WebStartupDurationMs:ms(readyAt), JsHeapUsed:heap ? memory(heap.usedJSHeapSize) : undefined,
    ScriptStartMs:ms(started), ReactMountedMs:ms(reactAt),
    DocumentFirstByteMs:ms(nav?.responseStart), DomContentLoadedMs:ms(nav?.domContentLoadedEventEnd),
    FirstContentfulPaintMs:ms(performance.getEntriesByName('first-contentful-paint','paint')[0]?.startTime),
    LargestContentfulPaintMs:ms(vitals.LCP), InteractionToNextPaintMs:ms(vitals.INP),
    CumulativeLayoutShift:vitals.CLS?.toFixed(4),
    Viewport:innerWidth+' x '+innerHeight+' @'+devicePixelRatio, TimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
    ReducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches, BrowserOnline:navigator.onLine,
    WebSocketState:connection?.state, WebSocketAttempt:connection?.attempt, WebSocketSynced:connection?.synced,
  };
  for (const [operation,{duration,gap,stages}] of timings) {
    const name = durations[operation];
    if (!name) continue;
    fields[name+'DurationMs'] = duration;
    fields[name+'LongestFrameMs'] = gap;
    for (const stage of stages) fields[name+'.'+stage.stage+'Ms'] = Math.round(stage.end-stage.start);
  }
  Object.assign(fields,{
    SentrySdkVersion:SDK_VERSION, SentryInstanceEnabled:policy?.enabled,
    SentryEnvironment:policy?.environment, SentryReceiver:reporter ? new URL(reporter.policy.dsn).host : undefined,
    SentryErrorsEnabled:preferences.errors && policy?.errors, SentryPerformanceEnabled:preferences.performance && policy?.performance,
    SentrySessionsEnabled:preferences.sessions && policy?.sessions, SentryTracesSampleRate:policy?.tracesSampleRate,
    SentryPreferencesPersistent:persistent, ...deliveryFields(reporter?.delivery),
  });
  fields.CapturedUtc = new Date().toISOString();
  return print(fields);
}

function serviceReport(s:AdminDiagnostics) {
  const fields:Fields = {
    ServerVersion:s.version, SentryRelease:s.release, ProcessArch:s.arch,
    SystemOsVersion:s.platform+' '+s.osRelease, RuntimeFramework:'Node.js '+s.runtime,
    SentryUid:s.uid, SentryTelemetryEnabled:s.enabled, SentryDsnConfigured:s.configured,
    SentrySdkEnabled:s.active, SentrySdkVersion:s.sdkVersion, SentryEnvironment:s.environment,
    SentryErrorsEnabled:s.errors, SentryPerformanceEnabled:s.performance, SentrySessionsEnabled:s.sessions,
    SentryTracesSampleRate:s.tracesSampleRate, ...deliveryFields(s.delivery),
    ResidentMemory:memory(s.memory.rss), HeapUsed:memory(s.memory.heapUsed),
    HeapTotal:memory(s.memory.heapTotal), ExternalMemory:memory(s.memory.external),
    UptimeSeconds:s.uptime, StartupDurationMs:s.startupDurationMs,
  };
  for (const {stage,ms} of s.stages) fields['Startup.'+stage+'Ms'] = ms;
  return print(fields,'AdminServer.');
}

function overviewReport({observedAt,management,limiter,pending,chat}:ConsoleOverview) {
  const sections = [print({
    ObservedUtc:new Date(observedAt).toISOString(), AdminEventLoopPercent:management.loop ?? 'pending',
    AdminCpuPercent:management.cpu ?? 'pending', RateLimitStore:limiter, PendingAuditRecords:pending,
    ChatNodeSamples:chat?.nodes.length ?? 'unavailable', ChatSamplesIncomplete:chat && chat.nodes.length ? !!chat.partialNodes : undefined,
  },'Deployment.')];
  chat?.nodes.forEach((node,i)=>{
    sections.push(print({
      ObservedUtc:new Date(node.at).toISOString(), UptimeSeconds:node.uptime, Connections:node.connections,
      ResidentMemory:memory(node.rss), HeapUsed:memory(node.heap),
      CpuPercent:node.cpu ?? 'pending', EventLoopPercent:node.loop ?? 'pending', MediaConfigState:node.media?.state,
      SentrySdkEnabled:node.sentry?.active, SentryAccepted:node.sentry?.accepted,
      SentryFailed:node.sentry?.failed, SentryDropped:node.sentry?.dropped,
    },'ChatServer['+i+'].'));
  });
  return sections.join('\n\n');
}

export async function deploymentSnapshot(api:AdminReports):Promise<string> {
  const [service,overview] = await Promise.allSettled([api.diagnostics(),api.overview()]);
  return '\n\n' + (service.status === 'fulfilled' && service.value
    ? serviceReport(service.value) : 'AdminServer.Diagnostics: unavailable') + '\n\n' +
    (overview.status === 'fulfilled' ? overviewReport(overview.value) : 'Deployment.Overview: unavailable');
}
