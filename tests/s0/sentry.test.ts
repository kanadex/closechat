import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicEndpoint, SentryReporter, type Policy } from '../../packages/shared/src/sentry.ts';
import { parseSample } from '../../packages/api-server/src/activity/telemetry.ts';
import { readPolicies, ServiceDiagnostics } from '../../packages/api-server/src/sentry.ts';
import { readBuild, isReleaseVersion } from '../../scripts/build/revision.ts';
import { createAdminApp } from '../../packages/api-server/src/admin/admin-app.ts';
import { ADMIN_EP } from '../../packages/shared/src/admin.ts';

const base:Policy = {enabled:true,environment:'production',dsn:'',errors:true,sessions:true,performance:true,tracesSampleRate:1};
const release = 'closechat@0.1.0+deadbeef1234';

async function listen(t:TestContext,server:Server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{ server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return '127.0.0.1:'+address.port;
}

async function receiver(t:TestContext) {
  const envelopes:{type:string;data:any;raw:string;path:string}[] = [];
  const host = await listen(t,createServer(async(req,res)=>{
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const [header,item,body] = raw.split('\n');
    assert.equal(req.method,'POST');
    assert.equal(req.headers.cookie,undefined);
    assert.equal(req.headers.authorization,undefined);
    assert.ok(JSON.parse(header!).sdk.version);
    envelopes.push({type:JSON.parse(item!).type,data:JSON.parse(body!),raw,path:req.url!});
    res.end('{}');
  }));
  return {envelopes,dsn:'http://abc123@'+host+'/42'};
}

function workspace(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'clct-sentry-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'.local'));
  writeFileSync(join(dir,'package.json'),JSON.stringify({version:'0.1.0',codename:'Soule'}));
  return dir;
}

test('release identifiers survive extraction and reject ambiguous tags', t=>{
  const dir = workspace(t);
  for (const v of ['0.1.0','1.0.0-rc.1','1.2.3-beta.2']) assert.ok(isReleaseVersion(v));
  for (const v of ['v0.1.0','0.1','0.1.00','1.2.3.4','0.1.0-Soule','../test']) assert.ok(!isReleaseVersion(v));
  const source = readBuild(dir);
  assert.ok(source.display.startsWith('0.1.0-Soule'));
  assert.equal(source.release,'closechat@0.1.0');
  const frozen={...source,display:'0.1.0-Soule-deadbee(v0.1.0)',release,commit:'deadbeef1234'.padEnd(40,'0'),ref:'v0.1.0'};
  writeFileSync(join(dir,'package.json'),JSON.stringify({clctBuild:frozen}));
  assert.deepEqual(readBuild(dir),frozen);
});

test('SDK submits release health, sanitized errors and timing spans to the local envelope endpoint',async t=>{
  const {dsn,envelopes} = await receiver(t);
  const reporter = new SentryReporter('chat-server',release,{...base,dsn});
  reporter.trace('server.startup',5,35,[{stage:'database',start:5,end:20}]);
  const error = new TypeError('sensitive');
  error.stack='TypeError: sensitive\n at sensitive (/sensitive/server.runtime.js:10:8)\n at /sensitive-ABC00000.js:1:1';
  reporter.fault('http',error);
  reporter.fault('http',error);
  await reporter.close();
  assert.equal(reporter.delivery.dropped,1);
  assert.equal(reporter.delivery.accepted,envelopes.length);
  assert.equal(reporter.delivery.failed,0);
  for (const event of envelopes) {
    assert.match(event.path,/^\/api\/42\/envelope\/\?.*sentry_key=abc123/);
    assert.doesNotMatch(event.raw,/sensitive|127\.0\.0\.1|abc123|ip_address|cookie|authorization/i);
  }
  const events=envelopes.filter(e=>e.type==='event');
  assert.equal(events.length,1);
  const {data} = events[0]!;
  assert.equal(data.event_id,reporter.delivery.lastEvent);
  assert.equal(data.tags.surface,'chat-server');
  assert.equal(data.user.id,reporter.uid);
  assert.deepEqual(data.exception.values[0].stacktrace.frames,[{filename:'app:///server.runtime.js',lineno:10,colno:8,in_app:true}]);
  assert.equal(data.breadcrumbs[0].category,'server.startup');
  const tx=envelopes.find(e=>e.type==='transaction')!.data;
  assert.equal(tx.release,release);
  assert.equal(tx.measurements.duration_ms.value,30);
  assert.equal(tx.measurements.database_ms.value,15);
  assert.equal(reporter.delivery.lastResult,'HTTP 200');
  assert.ok(reporter.delivery.lastAttemptAt>0);
  assert.equal(tx.spans[0].description,'database');
  assert.equal(tx.spans[0].parent_span_id,tx.contexts.trace.span_id);
  const sessions=envelopes.filter(e=>e.type==='session').map(e=>e.data);
  assert.ok(sessions.some(s=>s.init && s.attrs.release===release));
  assert.ok(sessions.some(s=>s.status==='exited' && s.errors===1));
});

test('category opt-outs, zero sampling and cancellation suppress delivery',async t=>{
  const {dsn,envelopes}=await receiver(t);
  for (const extra of [{enabled:false},{sessions:false,errors:false,tracesSampleRate:0},{sessions:false,errors:false,performance:false}]) {
    const reporter=new SentryReporter('admin-web',release,{...base,dsn,...extra});
    reporter.trace('web.startup',0,100);
    reporter.fault('unhandled',Error('private'));
    await reporter.close();
  }
  const onlyErrors=new SentryReporter('chat-web',release,{...base,dsn,performance:false,sessions:false});
  onlyErrors.trace('viewer.image.open',0,50);
  onlyErrors.fault('rejection',Error('private'));
  await onlyErrors.close();
  assert.deepEqual(envelopes.map(e=>e.type),['event']);
  assert.deepEqual(envelopes[0]!.data.breadcrumbs,[]);
  const stopped=new SentryReporter('chat-web',release,{...base,dsn,sessions:false});
  stopped.cancel();
  stopped.fault('rejection',new Error());
  assert.equal(stopped.delivery.lastEvent,'');
});

test('release config and local override stay separate, only public DSNs are accepted',t=>{
  const dir=workspace(t);
  const dsn='https://abc123@ingest.example.org/123';
  writeFileSync(join(dir,'sentry.json'),JSON.stringify({...base,dsn,serverDsn:''}));
  writeFileSync(join(dir,'.local/sentry.json'),JSON.stringify({enabled:false}));
  assert.equal(readPolicies(dir,false).browser.dsn,'');
  assert.equal(readPolicies(dir,false,false).server.dsn,dsn);
  writeFileSync(join(dir,'.local/sentry.json'),JSON.stringify({tracesSampleRate:1.1}));
  assert.throws(()=>readPolicies(dir,false),/采样率/);
  for(const invalid of ['bad','https://a:pass@test.example/4','http://a@test.example/5','https://a@test.example/1?key=secret']) {
    assert.equal(publicEndpoint(invalid),undefined);
  }
});

test('browser Web Vitals accept only named numeric observations', async t=>{
  const {dsn,envelopes}=await receiver(t);
  const reporter = new SentryReporter('chat-web',release,{...base,dsn,sessions:false});
  const values = {FCP:123,LCP:350,INP:40,CLS:0.15,TTFB:12,entries:['private']};
  reporter.trace('web.vitals',0,1200,[],'ok',undefined,{vitals:values});
  await reporter.close();
  const tx=envelopes[0]!.data;
  assert.equal(tx.tags.surface,'chat-web');
  assert.equal(tx.measurements.inp.value,40);
  assert.equal(tx.measurements.lcp.unit,'millisecond');
  assert.equal(tx.measurements.cls.value,0.15);
  assert.doesNotMatch(envelopes[0]!.raw,/private|entries/);
});

test('rate limits and HTTP failures are distinguishable from accepted envelopes',async t=>{
  let attempts=0;
  const host=await listen(t,createServer((req,res)=>{
    attempts++;
    req.resume();
    res.writeHead(429,{'Retry-After':'60'}).end();
  }));
  const reporter=new SentryReporter('chat-server',release,{...base,dsn:'http://abc123@'+host+'/44',sessions:false});
  reporter.fault('http',new TypeError());
  await new Promise<void>((resolve,reject)=>{
    const until=Date.now()+3000;
    function check() {
      if (reporter.delivery.failed) resolve();
      else if (Date.now()>until) reject(Error('expected HTTP 429'));
      else setTimeout(check,10);
    }
    check();
  });
  reporter.fault('websocket',new RangeError());
  await reporter.close();
  assert.equal(attempts,1);
  assert.equal(reporter.delivery.lastResult,'HTTP 429');
  assert.deepEqual(reporter.counters(),{active:false,accepted:0,failed:1,dropped:1});
});

test('chat samples project delivery counts without service identity or endpoint',()=>{
  const now=Date.now();
  const sample={at:now,uptime:5,rss:1,heap:1,hostMemory:1,capacity:1,interval:10,cpu:null,loop:null,connections:1};
  const safe={active:true,accepted:2,failed:1,dropped:0};
  const parse=(sentry:unknown)=>parseSample(JSON.stringify({...sample,sentry}),now);
  assert.deepEqual(parse({...safe,dsn:'private',uid:'hidden'})?.sentry,safe);
  assert.equal(parse({...safe,failed:-1})?.sentry,undefined);
  assert.deepEqual(parse(undefined),sample);
});

test('management returns real runtime measurements only to an authorized session', async t=>{
  const dir=workspace(t);
  const {dsn,envelopes}=await receiver(t);
  writeFileSync(join(dir,'sentry.json'),JSON.stringify({...base,serverDsn:dsn}));
  const diagnostics=new ServiceDiagnostics(dir,'admin',true,ADMIN_EP.telemetry);
  diagnostics.stage('database');
  diagnostics.ready();
  const service={readSession:async()=>({accountId:1}),sessionTtlMs:60000,actorFor:async()=>({account_id:1})};
  const app=createAdminApp({service,adminPath:'/admin',adminOrigins:[],isProduction:false,diagnostics} as any);
  const origin='http://'+await listen(t,createServer(app.callback()));
  const result=await fetch(origin+ADMIN_EP.diagnostics+'?text=private');
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'no-store');
  const {data}=await result.json() as {data:ReturnType<typeof diagnostics.snapshot>};
  assert.equal(data.runtime,process.version);
  assert.equal(data.arch,process.arch);
  assert.equal(data.uid,diagnostics.reporter.uid);
  assert.ok(data.active && data.configured && data.enabled);
  assert.ok(data.memory.rss>0 && data.memory.heapUsed>0);
  assert.deepEqual(data.stages.map(stage=>stage.stage),['settings','database','listener']);
  assert.doesNotMatch(JSON.stringify(data),/abc123|127\.0\.0\.1|private/);
  await diagnostics.reporter.close();
  const http=envelopes.find(e=>e.data.transaction==='http.server')!;
  assert.equal(http.data.tags['http.status_code'],200);
  assert.equal(http.data.tags['http.area'],'other');
  assert.equal(http.data.tags.system,process.platform);
  assert.equal(http.data.tags.runtime,'Node.js/'+process.versions.node.split('.')[0]);
  assert.doesNotMatch(http.raw,/private|diagnostics/);
});

test('public policy excludes service DSN, runtime snapshot requires admin session, failed startup drains crash',async t=>{
  const dir=workspace(t);
  const {dsn,envelopes}=await receiver(t);
  const web='https://browser@ingest.example.org/123';
  writeFileSync(join(dir,'sentry.json'),JSON.stringify({...base,dsn:web,serverDsn:dsn}));
  const diagnostics=new ServiceDiagnostics(dir,'admin',true,ADMIN_EP.telemetry);
  const app=createAdminApp({service:{readSession:async()=>null},adminPath:'/admin',adminOrigins:[],isProduction:false,diagnostics} as any);
  const origin='http://'+await listen(t,createServer(app.callback()));
  const policy=await fetch(origin+ADMIN_EP.telemetry);
  assert.equal(policy.headers.get('cache-control'),'no-store');
  assert.deepEqual(await policy.json(),{...base,environment:'development',dsn:web});
  const denied=await fetch(origin+ADMIN_EP.diagnostics);
  assert.equal(denied.status,401);
  assert.ok(!(await denied.text()).includes(diagnostics.reporter.uid));
  await diagnostics.failed(Error('private'));
  assert.ok(envelopes.some(e=>e.type==='session' && e.data.status==='crashed'));
  assert.ok(envelopes.some(e=>e.type==='event' && e.data.tags.surface==='admin-server' && e.data.level==='fatal'));
  assert.ok(!envelopes.some(e=>e.raw.includes('private')));
});
