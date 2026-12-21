/* An authorization lives inside a single mounted settings document. The iframe
 * receives results and expiry notifications, never the rotating server ticket. */
import type { AccessContract, CollectionView } from '@closechat/shared/plugins';
import { getPasskeyAssertion, passkeysSupported } from './passkeys.ts';
import { formatClock, formatDayDivider } from '../format.ts';
import { protectMessages } from '../secure-projection.ts';


export function settingsAccess(plugin: string, contract: AccessContract | undefined, onLock: () => void, allowKey:()=>boolean=()=>false) {
  let ticket = '';
  let deadline = 0;
  let timer: number | undefined;
  let generation = 0;
  let pending = false;
  let assertion:AbortController|undefined;
  const revoke = (value: string) => {
    if (value) void protectMessages(plugin, { action: 'closeSettings', secret: { ticket: value } }).catch(() => {});
  };
  function lock() {
    generation++;
    assertion?.abort();
    window.clearTimeout(timer);
    const old = ticket;
    ticket = '';
    deadline = 0;
    if (old || pending) onLock();
    revoke(old);
  }
  async function perform(method: string, args: Record<string, unknown>,native=false) {
    if (method === 'settings.lock') { lock(); return true; }
    if (pending || document.hidden) throw Error('plugin_conflict');
    const withKey=method==='settings.unlockPasskey';
    const unlock=withKey||method==='settings.unlock';
    const collection=method==='settings.collection'&&contract?.collection;
    if(!unlock&&!collection&&method!=='settings.run')throw Error('plugin_invalid');
    const op=collection?{name:'guardPage',kind:'guardPage'}:contract?.operations.find(op=>unlock ? op.kind===(withKey?'openKey':'open') : op.name===args.name);
    if(!op || (unlock ? ticket || (!withKey && typeof args.secret!=='string')
      : !collection&&!['open','manage','end','scan','enroll','attest'].includes(op.kind)))throw Error('plugin_invalid');
    if (!unlock && (!ticket || performance.now() >= deadline)) { lock(); throw Error('plugin_expired'); }
    const owner = generation;
    const input = args.input && typeof args.input === 'object' ? args.input : {};
    if (JSON.stringify(input).length > 8192) throw Error('plugin_input');
    if(collection&&!native&&'native' in input)throw Error('plugin_invalid');
    pending = true;
    try {
      let command:{action:string;[key:string]:unknown};
      if(withKey){
        const start=contract?.operations.find(op=>op.kind==='openChallenge');
        if(!start||!allowKey()||!passkeysSupported())throw Error('access_passkey');
        assertion=new AbortController();
        const options=await protectMessages(plugin,{action:start.name});
        if(!options.passkeyAssertion||owner!==generation||!allowKey())throw Error('access_passkey');
        const credential=await getPasskeyAssertion(options.passkeyAssertion,assertion.signal);
        if(owner!==generation||!allowKey())throw Error('plugin_expired');
        command={action:op.name,begin:true,credential};
      }else command=unlock ? {action:op.name,begin:true,secret:args.secret} : {...input,action:op.name,secret:{ticket}};
      const started=performance.now();
      const { grant, collectionView, ...result } = await protectMessages(plugin, command);
      if (owner !== generation || document.hidden || (withKey&&!allowKey())) {
        if (grant) revoke(grant.ticket);
        throw Error('plugin_expired');
      }
      window.clearTimeout(timer);
      ticket = '';
      if (grant) {
        ticket = grant.ticket;
        deadline = started + grant.ttlMs;
        if (deadline <= performance.now()) { lock(); throw Error('plugin_expired'); }
        timer = window.setTimeout(lock, deadline - performance.now());
      } else if (op.kind !== 'end') throw Error('plugin_expired');
      if(native){
        if(!collectionView)throw Error('plugin_response');
        return collectionView;
      }
      if(!collection)return result;
      if(!result.collection)throw Error('plugin_response');
      const now=Date.now();
      return {...result.collection,items:result.collection.items.map(item=>({
        ...item,day:formatDayDivider(item.sentAt,now),clock:formatClock(item.sentAt),
      }))};
    } catch (error) {
      if (owner === generation && !unlock) lock();
      throw error;
    } finally { assertion=undefined; pending = false; }
  }
  // A navigation can replace a list while its one-use ticket is rotating.
  // Finish the outstanding read and consume its successor only on a live page.
  let tail=Promise.resolve();
  let queued=0;
  function request(method:string,args:Record<string,unknown>,valid?:()=>boolean){
    if(method==='settings.lock')return perform(method,args);
    if(queued>=4)return Promise.reject(Error('plugin_conflict'));
    const owner=generation;
    queued++;
    const next=tail.then(()=>{
      if(owner!==generation||valid&&!valid())throw Error('plugin_stale');
      return perform(method,args,!!valid);
    }).finally(()=>{queued--;});
    tail=next.then(()=>{},()=>{});
    return next;
  }
  function page(scope:string,cursor:CollectionView['cursor'],valid:()=>boolean){
    return request('settings.collection',{input:{native:true,scope,cursor}},valid) as Promise<CollectionView>;
  }
  return { request, page, lock, authorized:()=>!!ticket&&performance.now()<deadline };
}
