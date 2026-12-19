import type { ClientManifest, Interactions, InteractionItem, InteractionEvent, InteractionReply, Bubble } from '@closechat/plugin-sdk';
import { bubble } from './client/bubble.ts';
import { errorLabels, type VeilResult } from './protocol.ts';
export { motion } from './client/bubble.ts';
export { selection } from './client/selection.ts';

const labels={lock:'上锁',reveal:'临时查看',release:'移除保护',conceal:'立即重锁',scope:'本会话设置',global:'插件设置'};
type Action=keyof typeof labels;
const items:InteractionItem[]=[];
function add(slot:InteractionItem['slot'],id:Action,target:InteractionItem['target'],icon:InteractionItem['icon'],label:string=labels[id]){
  items.push({slot,id,target,icon,label,...(slot==='chat.toolbar' && target==='owned'?{recent:true as const}:{})});
}
for(const slot of ['message.context','selection.toolbar','message.bubble'] as const){
  if(slot!=='message.bubble')add(slot,'lock','normal','lock');
  add(slot,'reveal','owned','eye',slot==='selection.toolbar'?'查看所选':labels.reveal);
  if(slot!=='message.bubble')add(slot,'release','owned','unlock');
}
add('message.bubble','conceal','visible','lock');
for(const slot of ['chat.toolbar','selection.toolbar'] as const){
  add(slot,'conceal','visible','lock');
  if(slot==='chat.toolbar')add(slot,'reveal','owned','eye','查看本页');
  add(slot,'scope','none','shield');
  add(slot,'global','none','info');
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
        (item.target!=='none'||slots.includes('settings.page')&&(item.id!=='scope'||manifest.client?.context?.includes('conversations'))))},
  };
}

export function interact({id,context,phase}:InteractionEvent<VeilResult>):InteractionReply {
  if(phase==='cancel')return {kind:'notice',text:'已取消'};
  if(id==='scope'||id==='global')return {kind:'settings',scoped:id==='scope'};
  if(id==='conceal')return {kind:'conceal'};
  if(id!=='lock'&&id!=='reveal'&&id!=='release')throw Error('plugin_invalid');
  const confirm=labels[id];
  const base={kind:'dialog' as const,operation:id,confirm,title:confirm+'，'+context.rows.length+' 条消息',...(context.scopedSettings?{shortcut:labels.scope}:{})};
  if(id==='lock')return {...base,hint:'仅对自己的账号生效，所有设备都将隐藏这些消息。首次使用请先设置独立口令。',success:'消息已上锁'};
  const shared=context.local.publicComputer||context.status?.restricted;
  const passkey=!shared && context.passkeysSupported && context.status?.passkeys?.length;
  const hint=id==='release'?'这些消息将恢复常规显示，可在所有设备上搜索和查看。':
    '临时查看所选消息和图片，60 秒后或离开页面时重新上锁。展开合并聊天记录需先移除保护。';
  return {...base,blur:Boolean(shared),field:'消息锁口令',hint:hint+(shared?'公用电脑模式下，切换窗口会重新上锁。':''),
    ...(id==='release'?{success:'已移除保护'}:{}),
    ...(passkey?{key:{start:'passkeyUnlockStart',finish:id==='reveal'?'passkeyReveal':'passkeyRelease',
      label:id==='reveal'?'用通行密钥查看':'用通行密钥移除保护'}}:{})};
}
