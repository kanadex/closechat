import type { Bundle } from './registry.ts';
import type { InteractionItem } from '../shared/src/plugins.ts';

type Row={seq:number;own:boolean;text:string;protected_by?:string|undefined;attachment?:unknown;inline_media?:unknown[];
  attachments?:unknown[];forward_group?:unknown;system?:unknown;is_recalled?:boolean|undefined;status:string};

/** Project only at user invocation. No reply, attachment handle or temporary content crosses the bridge. */
export function projectSelection(bundle:Bundle,item:InteractionItem,rows:Row[]) {
  if(!bundle.client?.interactions || !bundle.permissions.includes('ui.interaction.v1') ||
    rows.length>(item.limit??100) || (item.target==='none'||item.collection ? rows.length!==0 : !rows.length&&!(bundle.access?.collection&&item.slot==='chat.toolbar'&&item.target==='visible'))
    || new Set(rows.map(r=>r.seq)).size!==rows.length)throw Error('plugin_input');
  let remaining=bundle.client.text && bundle.permissions.includes('message.text.v1')?4096:0;
  return rows.map(row=>{
    if(row.status!=='sent'||row.system||row.is_recalled||!Number.isSafeInteger(row.seq)||row.seq<=0||
      (item.target==='normal'?Boolean(row.protected_by):!bundle.access||row.protected_by!==bundle.id))throw Error('plugin_input');
    const kind=row.protected_by?'protected':row.forward_group?'record':
      row.attachment||row.inline_media?.length||row.attachments?.length?'attachment':'text';
    const text=row.protected_by?'':row.text.slice(0,remaining);
    remaining-=text.length;
    return {seq:row.seq,own:row.own,kind,...(text?{text}:{})};
  });
}
