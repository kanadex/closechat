/*
 * Turns CLOSECHAT_HOST and a port into a listening socket, the origin the client is served
 * from, and a list of addresses another device can really open. An adapter that exists only
 * inside this machine answers here and times out everywhere else, so it is reported as
 * local-only and never offered as a LAN address.
 */
import ipaddr from 'ipaddr.js';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

export interface Adapter {
  name: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  internal: boolean;
}

export type Reachability = 'lan' | 'loopback' | 'link-local' | 'virtual';

/** Adapter names Windows and Linux give to host-only or NAT interfaces. */
const virtualAdapterName = /vEthernet|VMware|VirtualBox|Hyper-V|Loopback|Tailscale|ZeroTier|Docker|WSL|Bluetooth|Npcap|Hamachi|Radmin|^meta$|^tap-|^tun/i;

export function readRequiredEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name]?.trim();
  if (value) return value;
  const hint = name.includes('SECRET') || /KEY(_FILE)?$/.test(name)
    ? ' —— 密钥材料缺失：运行 pnpm run secrets:init 生成 .local/secrets.env'
    : '';
  throw new Error('Missing required environment variable ' + name + hint);
}

export function readPort(name: string, env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(readRequiredEnv(name, env));
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) throw new Error('Invalid port in ' + name);
  return value;
}

/**
 * A name may resolve to several families at once, which makes the bound socket depend on
 * resolver order, so only a literal address is accepted.
 */
export function readBindAddress(value: string, name: string): string {
  if (isIP(value)) return value;
  throw new Error(name + ' must be an IP address to bind: 127.0.0.1, 0.0.0.0 or ::');
}

export function readListenerConfig(service: 'chat' | 'admin', development: boolean, env: NodeJS.ProcessEnv = process.env) {
  const hostKey = service === 'chat' ? 'CLOSECHAT_HOST' : 'CLOSECHAT_ADMIN_HOST';
  const portKey = 'CLOSECHAT_' + (development ? 'DEV_' : '') + (service === 'chat' ? 'HTTP_PORT' : 'ADMIN_PORT');
  return { host: readBindAddress(readRequiredEnv(hostKey, env), hostKey), port: readPort(portKey, env) };
}

export function isWildcard(host: string): boolean {
  return host === '0.0.0.0' || host === '::';
}

export function hostForUrl(host: string): string {
  return host.includes(':') ? '[' + host + ']' : host;
}
/** Served origin. Production takes its own from CLOSECHAT_PUBLIC_URL. */
export function originFor(host: string, port: number): string {
  return new URL('http://' + hostForUrl(host) + ':' + port).origin;
}
/**
 * Canonical origin plus an optional comma-separated allowlist. Every entry must be a
 * canonical origin; the canonical one is always included, so a mirror entry can be added
 * or removed without ever changing the address the service advertises.
 */
export function readOriginList(env: NodeJS.ProcessEnv, canonicalKey: string, listKey: string): string[] {
  const canonical = (env[canonicalKey] ?? '').trim();
  if (!canonical) throw new Error('缺少环境变量 ' + canonicalKey);
  const raw = (env[listKey] ?? '').trim();
  // 'self' is the shipped default: it means exactly the canonical origin, with no extra entry.
  const extra = raw && raw.toLowerCase() !== 'self'
    ? raw.split(',').map(value => value.trim()).filter(Boolean)
    : [];
  const origins = [...new Set([canonical, ...extra])];
  for (const value of origins) {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error(listKey + ' 含非法来源: ' + value); }
    if (!['http:', 'https:'].includes(url.protocol) || value !== url.origin) {
      throw new Error(listKey + ' 只接受规范 origin，不能带路径、查询或凭据: ' + value);
    }
    if (url.protocol !== 'https:' && env.NODE_ENV === 'production') {
      throw new Error('生产环境的 ' + listKey + ' 必须是 HTTPS: ' + value);
    }
  }
  return origins;
}

export function classifyAdapter(adapter: Adapter): Reachability {
  const address = adapter.address.toLowerCase();
  if (adapter.internal || address === '::1' || address.startsWith('127.')) return 'loopback';
  if (adapter.family === 'IPv6' ? /^fe80/.test(address) : address.startsWith('169.254.')) return 'link-local';
  return virtualAdapterName.test(adapter.name) ? 'virtual' : 'lan';
}

export function localAdapters(): Adapter[] {
  const adapters: Adapter[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      adapters.push({
        name,
        address: entry.address,
        family: entry.family === 'IPv6' ? 'IPv6' : 'IPv4',
        internal: entry.internal,
      });
    }
  }
  return adapters;
}

export interface AddressEntry {
  url: string;
  adapter: string;
}

export interface AddressReport {
  /** Openable from another device on the network. */
  external: AddressEntry[];
  /** Answers only on this machine. */
  loopback: AddressEntry[];
  /** Bound to this machine alone: another device times out on these. */
  localOnly: Array<{ address: string; adapter: string }>;
}

export function describeAddresses(host: string, port: number, path: string, adapters: Adapter[]): AddressReport {
  const url = (address: string) => 'http://' + hostForUrl(address) + ':' + port + path;
  const report: AddressReport = { external: [], loopback: [], localOnly: [] };
  if (!isWildcard(host)) {
    // A single bound address is the only one the socket answers on, loopback included.
    const entry = adapters.find(adapter => adapter.address === host);
    const reach = entry ? classifyAdapter(entry) : 'lan';
    if (reach === 'virtual') report.localOnly.push({ address: host, adapter: entry?.name ?? 'socket' });
    else if (reach === 'loopback') report.loopback.push({ url: url(host), adapter: entry?.name ?? 'loopback' });
    else report.external.push({ url: url(host), adapter: entry?.name ?? 'socket' });
    return report;
  }
  // 0.0.0.0 has no IPv6 socket, so IPv6 addresses would be printed as reachable lies.
  const servesIpv6 = host === '::';
  const seen = new Set<string>();
  for (const adapter of adapters) {
    const reach = classifyAdapter(adapter);
    if (reach === 'link-local' || reach === 'loopback') continue;
    if (adapter.family === 'IPv6' && !servesIpv6) continue;
    if (seen.has(adapter.address)) continue;
    seen.add(adapter.address);
    if (reach === 'virtual') report.localOnly.push({ address: adapter.address, adapter: adapter.name });
    else report.external.push({ url: url(adapter.address), adapter: adapter.name });
  }
  report.external.sort((a, b) => Number(a.url.includes('[')) - Number(b.url.includes('[')));
  report.loopback.push({ url: url(servesIpv6 ? '::1' : '127.0.0.1'), adapter: 'loopback' });
  if (servesIpv6) report.loopback.push({ url: url('127.0.0.1'), adapter: 'loopback' });
  return report;
}

/**
 * The one address worth printing: the first reachable LAN address, or loopback when the
 * listener is local. Other adapters stay unprinted; the report is where they live.
 */
export function primaryUrl(host: string, port: number, path: string, adapters: Adapter[]): string {
  const report = describeAddresses(host, port, path, adapters);
  return report.external[0]?.url ?? report.loopback[0]?.url ?? '';
}

export function canonicalIp(value:string){
  if(!value||value.length>64||!ipaddr.isValid(value))return '';
  return ipaddr.process(value).toString().split('%')[0]!;
}
// Exactly one header policy per TCP peer, independent of client-supplied Host
// or Origin. Never let a header select which proxy is trusted.
export function singleAddress(raw:unknown){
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
