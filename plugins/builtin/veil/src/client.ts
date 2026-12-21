import type { ClientManifest, Interactions, InteractionItem, InteractionEvent, InteractionReply, Bubble } from '@closechat/plugin-sdk';
import { bubble } from './client/bubble.ts';
import { errorLabels, type VeilResult } from './protocol.ts';
export { motion } from './client/bubble.ts';
export { selection } from './client/selection.ts';

const labels={lock:'上锁',reveal:'临时查看',release:'移除保护',conceal:'立即重锁',scope:'消息锁设置',locked:'上锁消息列表'};
type Action=keyof typeof labels;
const items:InteractionItem[]=[];
function add(slot:InteractionItem['slot'],id:Action,target:InteractionItem['target'],icon:InteractionItem['icon'],label:string=labels[id]){
  items.push({slot,id,target,icon,label,...(slot==='chat.toolbar' && target==='owned'?{collection:true as const}:{})});
}
for(const slot of ['message.context','selection.toolbar','message.bubble'] as const){
  if(slot!=='message.bubble')add(slot,'lock','normal','lock');
  add(slot,'reveal','owned','eye',slot==='selection.toolbar'?'查看所选':labels.reveal);
  if(slot!=='message.bubble')add(slot,'release','owned','unlock');
}
add('message.bubble','conceal','visible','lock');
for(const slot of ['chat.toolbar','selection.toolbar'] as const){
  add(slot,'conceal','visible','lock');
  if(slot==='chat.toolbar')add(slot,'reveal','owned','eye','临时解锁');
  if(slot==='chat.toolbar')add(slot,'locked','none','lock');
  add(slot,'scope','none','shield');
}

export function activate(manifest: ClientManifest): { interactions:Interactions; bubble?:Bubble } {
  const slots=manifest.client?.slots??[];
  const {masked,revealed,feedback,...ordinary}=bubble;
  const badge=slots.includes('message.badge');
  const appearance:Bubble={...ordinary,...(masked?{masked:badge?masked:{placeholder:masked.placeholder}}:{}),
    ...(badge&&revealed?{revealed}:{}),...(manifest.client?.feedback&&feedback?{feedback}:{})};
  return {
    ...(slots.includes('message.bubble')?{bubble:appearance}:{}),
    interactions:{idle:'lock',active:'unlock',status:'status',lifetimeMs:60_000,errors:errorLabels,
      items:items.filter(item=>slots.includes(item.slot) &&
        (item.slot!=='message.bubble'||badge) &&
        (item.target!=='none'||slots.includes('settings.page')&&manifest.client?.context?.includes('conversations')))},
  };
}

export function interact({id,context,phase}:InteractionEvent<VeilResult>):InteractionReply {
  if(phase==='cancel')return {kind:'notice',text:'已取消'};
  if(id==='scope'||id==='locked')return {kind:'settings',scoped:true,...(id==='locked'?{page:'locked'}:{})};
  if(id==='conceal')return {kind:'conceal'};
  if(id!=='lock'&&id!=='reveal'&&id!=='release')throw Error('plugin_invalid');
  const whole=id==='reveal'&&!context.rows.length;
  const confirm=whole?'临时解锁':labels[id];
  const base={kind:'dialog' as const,operation:id,confirm,title:whole?'临时解锁本会话':confirm+'，'+context.rows.length+' 条消息',...(context.scopedSettings?{shortcut:labels.scope}:{})};
  if(id==='lock')return {...base,hint:'仅对自己的账号生效，所有设备都将隐藏这些消息。首次使用请先设置独立口令。',success:'消息已上锁'};
  const shared=context.local.publicComputer||context.status?.restricted;
  const passkey=!shared && context.passkeysSupported && context.status?.passkeys?.some(key=>key.currentSite!==false);
  const hint=id==='release'?'这些消息将恢复常规显示，可在所有设备上搜索和查看。':
    whole?'60 秒内可查看本会话的上锁消息，包括翻页加载的内容。离开后重新上锁。':
    '临时查看所选消息和图片，60 秒后或离开页面时重新上锁。展开合并聊天记录需先移除保护。';
  return {...base,blur:Boolean(shared),field:'消息锁口令',hint:hint+(shared?'公用电脑模式下，切换窗口会重新上锁。':''),
    ...(!shared&&context.scopedSettings&&context.passkeysSupported&&context.status?.configured&&
      !context.status.passkeys?.some(key=>key.currentDevice&&key.currentSite!==false)&& (context.status.passkeys?.length??0)<16
      ?{shortcut:'添加通行密钥',shortcutPage:'register'}:{}),
    ...(id==='release'?{success:'已移除保护'}:{}),
    ...(passkey?{key:{start:'passkeyUnlockStart',finish:id==='reveal'?'passkeyReveal':'passkeyRelease',
      label:id==='reveal'?'用通行密钥查看':'用通行密钥移除保护'}}:{})};
}
