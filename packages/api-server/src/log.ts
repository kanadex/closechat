/*
 * One line per event: local timestamp, bracketed tag, message, then key=value fields.
 * Local time because these lines are read in the terminal next to the machine clock.
 */
import { styleText } from 'node:util';
import { describeAddresses, hostForUrl, isWildcard, localAdapters, type Adapter } from './listener.ts';

export function heading(label:string,stream:NodeJS.WriteStream=process.stdout) {
  return styleText('yellow',label+'：',{stream});
}

export function localDeadline(timestamp:number) {
  return new Date(timestamp).toLocaleString('zh-CN',{
    year:'numeric',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',
    hourCycle:'h23',timeZoneName:'longOffset',
  });
}

type ServiceEntry = {
  name:'admin'|'chat';
  host:string;
  port:number;
  path:string;
  state?:string;
  publicOrigin?:string;
  setupUrl?:string;
};

export function entryLines(entry:ServiceEntry,stream:NodeJS.WriteStream=process.stdout,adapters:Adapter[]=localAdapters()) {
  const {name,host,port,path,state,publicOrigin} = entry;
  const title = name==='admin' ? '管理面板' : '聊天入口';
  const lines = ['',heading(title,stream)];
  const row=(label:string,value:string)=>{
    const cells=label.replace(/[^\x00-\x7f]/g,'  ').length;
    lines.push('  '+label+' '.repeat(12-cells)+value);
  };
  if (entry.setupUrl) row('配置',entry.setupUrl);
  if (publicOrigin) row('访问',publicOrigin+path);
  else {
    const {external,loopback,localOnly} = describeAddresses(host,port,path,adapters);
    if (loopback.length) {
      const local=loopback.find(item=>item.url.includes('127.0.0.1'))??loopback[0]!;
      if (local.url!==entry.setupUrl) row('本机',local.url);
      if (name==='chat' && (host==='127.0.0.1' || host==='0.0.0.0' || host==='::'))
        row('','http://localhost:'+port+path);
    }
    for (const family of ['IPv4','IPv6'] as const) {
      const addresses=external.filter(item=>item.family===family);
      const local=addresses.find(item=>!item.global);
      const global=addresses.find(item=>item.global);
      if (local) row('网卡 '+family,local.url+'    '+local.adapter);
      if (global) row('公网 '+family,global.url+'    '+global.adapter+'（外网未验证）');
      else if (family==='IPv4' && (isWildcard(host) || local))
        row('公网 IPv4',isWildcard(host)?'未检测到网卡公网地址，NAT 映射未知':'所选地址为非公网地址，NAT 映射未知');
      else if (family==='IPv6' && host==='::' && !local)
        row('IPv6','未检测到可用的 IPv6 网卡地址');
    }
    if (host==='::') row('双栈','IPv4 连接取决于系统双栈支持');
    if (!external.length && !loopback.length && localOnly.length)
      row('本机','http://'+hostForUrl(host)+':'+port+path);
  }
  row('监听',hostForUrl(host)+':'+port);
  if (state) row('状态',state);
  return lines;
}

export function log(tag: string, message: string, fields: Record<string, string | number> = {}): void {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
    + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
  const tail = Object.entries(fields).map(([key, value]) => key + '=' + value).join('  ');
  console.log(stamp + ' [' + tag + '] ' + message + (tail ? '  ' + tail : ''));
}
