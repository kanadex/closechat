import type { InteractionEvent, InteractionReply, Interactions } from '@closechat/plugin-sdk';

export function activate(){
  const interactions:Interactions={idle:'shield',items:[
    {slot:'message.context',target:'owned',id:'readMail',label:'查阅来信',icon:'eye'},
    {slot:'message.context',target:'owned',id:'acceptMail',label:'签收来信',icon:'check'},
    {slot:'message.context',target:'visible',id:'hideMail',label:'收起',icon:'lock'}
  ]};
  return {interactions,bubble:{masked:{placeholder:'等待签收'}}};
}
export function selection({id,rows}:{id:string;rows:{seq:number;protected_by?:string}[]}){
  return {locked:rows.filter(row=>row.protected_by===id).map(row=>row.seq),other:[]};
}
export function interact({id,phase}:InteractionEvent):InteractionReply {
  if(phase==='cancel')return {kind:'notice',text:'已取消'};
  if(id==='hideMail')return {kind:'conceal'};
  const accept=id==='acceptMail';
  if(!accept&&id!=='readMail')throw Error('plugin_invalid');
  const label=accept?'签收':'查阅';
  return {kind:'dialog',title:label+'来信',operation:id,field:'签收口令',confirm:label,
    hint:accept?'签收后，此消息将恢复正常显示。':'请在指定设备上验证。'};
}
