import type { ProtectionCall, ProtectionRequest, Inspection } from '@closechat/plugin-sdk';

interface Inbox { owner:string; proof:string; device:string; tag:string }
export function inspect({sender,settings,text}:Inspection<Inbox>) {
  return sender!==settings.owner && text.startsWith('['+settings.tag+']');
}

function checked(value:unknown) {
  if(typeof value!=='string'||!/^[-\p{L}\p{N}_]{1,24}$/u.test(value))throw Error('plugin_input');
  return value;
}

export async function protect({account,authorized,deviceRef,command:c}:ProtectionRequest,call:ProtectionCall) {
  const row=await call<{settings:string}|null>('load');
  if(c.action==='exists')return {ready:!!row};
  if(c.action==='enlist'&&!row){
    const tag=checked(c.tag);
    const proof=await call<string>('hash',c.secret);
    await call('insert',JSON.stringify({owner:account,proof,device:deviceRef,tag}));
    return {};
  }
  if(!row)throw Error('access_unconfigured');
  const inbox=JSON.parse(row.settings) as Inbox;
  if(inbox.owner!==account)throw Error('plugin_owner');
  if(!authorized&&!await call<boolean>('verify',{verifier:inbox.proof,secret:c.secret}))throw Error('access_denied');
  if(c.action==='review')return {tag:inbox.tag,assigned:deviceRef===inbox.device};
  if(c.action==='assign'){
    await call('update',JSON.stringify({...inbox,device:deviceRef,tag:checked(c.tag)}));
    return {};
  }
  if(authorized||deviceRef!==inbox.device||!['readMail','acceptMail'].includes(c.action))throw Error('access_denied');
  const mail=await call<{seq:number;content:{text:string}}[]>('selection');
  if(c.action==='readMail')return {rows:mail.map(({seq,content})=>({seq,text:content.text}))};
  await call('guards',mail.map(({seq})=>({seq,conversation:c.conversation,locked:false})));
  return {};
}
