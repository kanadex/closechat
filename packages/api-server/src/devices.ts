/** Login identity belongs to SQL. A presence lease never grants access. */
import type { IncomingMessage } from 'node:http';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { IP2Region } from 'ip2region/node';
import ipaddr from 'ipaddr.js';
import { isIP } from 'node:net';
import { log } from './log.ts';
import type { LoginDevice } from '@closechat/shared/protocol';
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { refreshMaxAgeSeconds } from './session.ts';

let regions:Promise<IP2Region>|undefined;
export function canonicalIp(value:string){
  if(!value||value.length>64||!ipaddr.isValid(value))return '';
  return ipaddr.process(value).toString().split('%')[0]!;
}
// Exactly one header policy per TCP peer, independent of client-supplied Host
// or Origin. Never let a header select which proxy is trusted.
function singleAddress(raw:unknown){
  if(typeof raw!=='string'||raw.length>45||raw.includes('%')||!isIP(raw.trim()))return '';
  return canonicalIp(raw.trim());
}

function trustedPeers(input:string,key:string){
  const peers=new Set<string>();
  for(const name of input.trim()?input.split(','):[]){
    const ip=singleAddress(name.trim());
    if(!ip)throw Error(key+' 需要逐项填写代理 IP');
    peers.add(ip);
  }
  return peers;
}

export function loginProxies(input='',cloudflare='',forwarded=''){
  const peers=trustedPeers(input,'CLOSECHAT_LOGIN_PROXY_IPS');
  const lastHop=trustedPeers(forwarded,'CLOSECHAT_LOGIN_XFF_PROXIES');
  const ranges=(cloudflare.trim()?cloudflare.split(','):[]).map(raw=>{
    const [host,prefix,...rest]=raw.trim().split('/');
    const ip=singleAddress(host);
    const bits=isIP(ip)===4?32:128;
    const length=prefix===undefined?bits:Number(prefix);
    if(!ip||rest.length||(prefix!==undefined&&!/^[1-9][0-9]{0,2}$/.test(prefix))||
      length>bits||length<(bits===32?8:16)||isIP(host!)!==isIP(ip))
      throw Error('CLOSECHAT_LOGIN_CLOUDFLARE_PROXIES 需要明确的代理 IP 或受限网段');
    const network=ipaddr.parse(ip);
    return (peer:ReturnType<typeof ipaddr.parse>)=>peer.kind()===network.kind()&&peer.match(network,length);
  });
  const fromCloudflare=(source:string)=>{
    const address=ipaddr.parse(source);
    return ranges.some(matches=>matches(address));
  };
  for(const peer of [...peers,...lastHop]){
    if(fromCloudflare(peer)||(peers.has(peer)&&lastHop.has(peer)))throw Error('登录代理不能同时信任两种来源头');
  }
  return {peers,lastHop,fromCloudflare};
}
export type LoginProxies=ReturnType<typeof loginProxies>;
const warned=new Set<string>();
function warnOnce(reason:string){
  if(warned.has(reason))return;
  warned.add(reason);
  log('warn','登录来源头未采信',{reason});
}
export function loginAddress(peer:string,headers:IncomingMessage['headers'],proxies?:LoginProxies){
  const source=canonicalIp(peer);
  if(!source)return '';
  if(proxies?.peers.has(source)){
    const ip=singleAddress(headers['x-real-ip']);
    if(!ip)warnOnce('X-Real-IP 缺失或无效');
    return ip;
  }
  if(proxies?.lastHop.has(source)){
    // Only proxies that append the transport peer or overwrite the entire
    // field qualify. Node joins duplicate XFF fields in arrival order.
    const chain=headers['x-forwarded-for'];
    const ip=typeof chain==='string'?singleAddress(chain.slice(chain.lastIndexOf(',')+1).trim()):'';
    if(!ip)warnOnce('X-Forwarded-For 末跳缺失或无效');
    return ip;
  }
  if(proxies?.fromCloudflare(source)){
    let ip=singleAddress(headers['cf-connecting-ip']);
    // In Overwrite Headers mode the IPv4 placeholder is in Class E.
    // An arbitrary IPv6 header must not override an ordinary visitor address.
    if(isIP(ip)===4&&Number(ip.split('.')[0])>=240){
      const original=singleAddress(headers['cf-connecting-ipv6']);
      ip=isIP(original)===6?original:'';
    }
    if(!ip||ipaddr.process(ip).range()!=='unicast'){
      warnOnce('CF-Connecting-IP 缺失或无效');
      return '';
    }
    return ip;
  }
  if(ipaddr.process(source).range()==='loopback'&&
    (headers['x-real-ip']||headers['cf-connecting-ip']||headers['x-forwarded-for']))
    warnOnce('回环代理未配置，已忽略转发头');
  return source;
}
export async function locateIp(value:string):Promise<string|null>{
  const ip=canonicalIp(value);
  if(!ip)return null;
  const scope=ipaddr.process(ip).range();
  if(scope==='loopback')return '本机';
  if(scope==='private'||scope==='uniqueLocal'||scope==='linkLocal')return '局域网';
  if(scope!=='unicast')return null;
  try{
    const db=await (regions??=IP2Region.open());
    const place=db.lookup(ip);
    if(!place)return null;
    const names=[place.country?.name,...(place.subdivisions??[]).map(s=>s.name),place.city?.name];
    return [...new Set(names.filter(n=>n&&n!=='0'))].join(' ')||null;
  }catch{regions=undefined;return null;}
}
export function deviceLabel(agent:string,hint:unknown){
  const h=hint as {platform?:unknown;model?:unknown;touch?:unknown}|undefined;
  const ua=agent.slice(0,600);
  const platform=/Android/i.test(ua)||h?.platform==='Android'?'Android':
    /iPhone|iPad|iPod/i.test(ua)||h?.platform==='iOS'||(/Macintosh/.test(ua)&&h?.touch===true)?'iOS':
    /Windows/.test(ua)?'Windows':/Macintosh/.test(ua)?'macOS':/Linux/.test(ua)?'Linux':'Web';
  const androidModel=/Android [^;)]*;\s*(?:[a-z]{2}-[A-Z]{2};\s*)?([^;)]+?)(?: Build\/|[;)])/.exec(ua)?.[1];
  const model=platform==='iOS'?(/iPad|Macintosh/.test(ua)?'iPad':/iPhone/.test(ua)?'iPhone':'iOS'):
    (typeof h?.model==='string'&&h.model.trim()?h.model:platform==='Android'&&androidModel!=='K'?androidModel:'');
  const clean=(model??'').replace(/[^\p{L}\p{N} ._()+-]/gu,'').trim().slice(0,64);
  return platform+'|'+clean;
}
// All login readers alias chat_refresh_sessions as s. A newer login permanently
// supersedes the old one, even after the new login expires or is revoked.
export const currentDeviceLogin = `NOT EXISTS (
  SELECT 1 FROM chat_refresh_sessions newer
  WHERE newer.account_id=s.account_id AND newer.device_id=s.device_id
    AND (newer.created_at>s.created_at OR (newer.created_at=s.created_at AND newer.session_id>s.session_id))
)`;

export type DeviceStatus=(account:string,device:string)=>Promise<LoginDevice['online']>;
export async function listDevices(db:Pool,account:string,status:DeviceStatus){
  // created_at is a monotonic ordering key. Older writers used NOW, later
  // writers UTC, and repeated logins can promote it past the real issue time.
  // expires_at always round-trips the issuer's exact epoch via FROM_UNIXTIME
  // and never slides on refresh. last_seen_at, in contrast, is a UTC DATETIME.
  const [rows]=await db.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(s.session_id) id,BIN_TO_UUID(d.device_id) device,d.label,
    s.login_ip ip,UNIX_TIMESTAMP(s.expires_at)*1000 - ? AS loginAt,
    TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', s.last_seen_at) DIV 1000 AS lastSeen
    FROM chat_refresh_sessions s JOIN devices d ON d.device_id=s.device_id AND d.account_id=s.account_id
    WHERE s.account_id=UUID_TO_BIN(?) AND s.revoked_at IS NULL AND s.expires_at>NOW(3)
    AND d.revoked_at IS NULL AND ${currentDeviceLogin} ORDER BY lastSeen DESC,loginAt DESC,s.session_id DESC`,
    [refreshMaxAgeSeconds*1000,account]);
  return Promise.all(rows.map(async(row):Promise<LoginDevice>=>{
    const [platform,model]=String(row.label).split('|');
    return {id:row.id,platform:platform==='web'?'Web':platform||'Web',model:model||'',ip:row.ip,
      location:row.ip?await locateIp(row.ip):null,loginAt:Number(row.loginAt),lastSeen:row.lastSeen==null?null:Number(row.lastSeen),
      online:await status(account,row.device).catch(()=>'unknown' as const)};
  }));
}
export async function terminateDevice(db:Pool,account:string,target:string,caller?:string){
  if(!validId.test(target)||!validId.test(account)||target.toLowerCase()===caller?.toLowerCase())return false;
  const conn=await db.getConnection();
  try{
    await conn.beginTransaction();
    await conn.execute('SELECT account_id FROM users WHERE account_id=UUID_TO_BIN(?) FOR UPDATE',[account]);
    if(!caller){
      const [protectedRows]=await conn.execute<RowDataPacket[]>('SELECT account_id FROM admin_root_state WHERE root_slot=1 AND account_id=UUID_TO_BIN(?) FOR UPDATE',[account]);
      if(protectedRows.length){await conn.rollback();return false;}
    }
    if(caller){
      const [active]=await conn.execute<RowDataPacket[]>(`SELECT 1 FROM chat_refresh_sessions s JOIN devices d ON d.account_id=s.account_id AND d.device_id=s.device_id WHERE s.account_id=UUID_TO_BIN(?) AND s.session_id=UUID_TO_BIN(?) AND s.revoked_at IS NULL AND d.revoked_at IS NULL AND s.expires_at>NOW(3) AND ${currentDeviceLogin} FOR UPDATE`,[account,caller]);
      if(!active.length){await conn.rollback();return false;}
    }
    const [result]=await conn.execute<import('mysql2/promise').ResultSetHeader>(
      'UPDATE chat_refresh_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE account_id=UUID_TO_BIN(?) AND session_id=UUID_TO_BIN(?) AND revoked_at IS NULL AND expires_at>NOW(3)',[account,target]);
    await conn.commit();
    return result.affectedRows===1;
  }catch(error){await conn.rollback();throw error;}
  finally{conn.release();}
}
const validId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Redis only transports invalidation hints. Authorization is always re-read
// from SQL and the application frame is independently sealed for each recipient.
export function deviceBus(redis:Redis,prefix:string,receive?:(account:string)=>Promise<void>,
  topic: 'devices.changed' | 'stickers.changed' = 'devices.changed'){
  const channel=prefix+topic,node=randomUUID();
  let subscriber:Redis|undefined;
  return {
    async start(recover:()=>void){
      if(!receive)return;
      subscriber=redis.duplicate({lazyConnect:true,autoResubscribe:false});
      subscriber.on('error',()=>{/* SQL checks remain authoritative */});
      subscriber.on('message',(_,payload)=>{
        const [from,account]=payload.split('/');
        if(from!==node&&account&&validId.test(account))void receive(account).catch(()=>undefined);
      });
      subscriber.on('ready',()=>{void subscriber?.subscribe(channel).then(recover).catch(()=>subscriber?.disconnect(true));});
      await subscriber.connect();
    },
    async notify(account:string){
      if(!validId.test(account))return;
      if(redis.status==='ready')await redis.publish(channel,node+'/'+account).catch(()=>undefined);
    },
    close(){subscriber?.disconnect();}
  };
}

// Persist only observations from a verified connection. No addresses from frames.
export function loginEvents(db:Pool,store:{isSessionActive:(id:string,a:string,d:string)=>Promise<boolean>},
  changed:(account:string)=>Promise<void>, proxies?:LoginProxies){
  return {
    valid:(id:string,a:string,d:string)=>store.isSessionActive(id,a,d),
    snapshot:(account:string,status:DeviceStatus)=>listDevices(db,account,status),
    async opened(id:string,account:string,device:string,req:{socket:Pick<IncomingMessage['socket'],'remoteAddress'>;headers:IncomingMessage['headers']}){
      const address=loginAddress(req.socket.remoteAddress??'',req.headers,proxies);
      if(!address)throw Error('device_address_unavailable');
      const conn=await db.getConnection();
      try{
        await conn.beginTransaction();
        // Serialize with login and logout. Never allow a stale socket to change
        // the label of the device or revoke a later sign-in.
        await conn.execute('SELECT account_id FROM users WHERE account_id=UUID_TO_BIN(?) FOR UPDATE',[account]);
        const [rows]=await conn.execute<RowDataPacket[]>(`SELECT d.label FROM chat_refresh_sessions s
          JOIN devices d ON d.device_id=s.device_id AND d.account_id=s.account_id
          WHERE s.session_id=UUID_TO_BIN(?) AND s.account_id=UUID_TO_BIN(?) AND s.device_id=UUID_TO_BIN(?)
          AND d.revoked_at IS NULL AND s.revoked_at IS NULL AND s.expires_at>NOW(3)
          AND ${currentDeviceLogin} FOR UPDATE`,[id,account,device]);
        if(!rows.length){await conn.rollback();return false;}
        // Retire duplicate credentials left by pre-upgrade clients on this device only.
        await conn.execute(`UPDATE chat_refresh_sessions SET revoked_at=UTC_TIMESTAMP(3)
          WHERE account_id=UUID_TO_BIN(?) AND device_id=UUID_TO_BIN(?) AND session_id<>UUID_TO_BIN(?)
            AND revoked_at IS NULL AND expires_at>NOW(3)`,[account,device,id]);
        const old=String(rows[0]!.label);
        const agent=req.headers['user-agent']??'';
        const label=deviceLabel(agent,{touch:old==='iOS|iPad'});
        // Reduced user agents can omit a model supplied by Client Hints at login.
        if(label!=='Web|' && label!==old && !(label.endsWith('|')&&old.startsWith(label))){
          await conn.execute('UPDATE devices SET label=? WHERE account_id=UUID_TO_BIN(?) AND device_id=UUID_TO_BIN(?)',[label,account,device]);
        }
        await conn.execute('UPDATE chat_refresh_sessions SET login_ip=?,last_seen_at=UTC_TIMESTAMP(3) WHERE session_id=UUID_TO_BIN(?)',[address,id]);
        await conn.commit();
        return true;
      }catch(error){await conn.rollback();throw error;}
      finally{conn.release();}
    },
    async touch(id:string){
      const [result]=await db.execute<import('mysql2/promise').ResultSetHeader>(
        'UPDATE chat_refresh_sessions SET last_seen_at=UTC_TIMESTAMP(3) WHERE session_id=UUID_TO_BIN(?) AND revoked_at IS NULL AND expires_at>NOW(3)',[id]);
      return result.affectedRows===1;
    },
    changed,
  };
}
