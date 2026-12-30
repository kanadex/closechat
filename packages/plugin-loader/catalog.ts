/**
 * Negotiation controls publication only. A profile is arbitrary client input.
 * Never use it for identity, storage, command permissions or message projection.
 */
import { compatibility, dependencyId, dependencySatisfied, digest, hostVersion, parsePublicBundle } from './registry.ts';
import type { Bundle, Catalog, Installation, Negotiation, PluginProfile, PublicPlugin } from '../shared/src/plugins.ts';

export const webProfile:PluginProfile={
  platform:'web',loader:hostVersion,protocol:1,
  slots:['settings.page','primary.navigation','appearance.accent','chat.toolbar','selection.toolbar','message.context','message.bubble','message.badge'],
  features:['message.authorize.v1','ui.collection.v1','diagnostics.ts.v1','quickjs.v1','theme.tokens.v1','pages.tree.v1','ui.view.v1','ui.surface.v1','ui.feedback.v1','ui.interaction.v1','ui.action.v1',
    'ui.shortcut.v1','client.conversations.v1','message.text.v1','message.active.v1','message.collection.v1','server.command.v1','access.v1','motion.v1']
};
const legacy:PluginProfile={...webProfile,loader:'1.0.0',features:webProfile.features.filter(f=>!['message.authorize.v1','message.active.v1','message.collection.v1','theme.tokens.v1','pages.tree.v1'].includes(f))};

export function distribution(item:Pick<Installation,'policy'|'distribution'>) {
  return item.distribution??{automatic:item.policy!=='optional',defaultEnabled:item.policy==='recommended'||item.policy==='required',prompt:0};
}

export function negotiate(bundle:Bundle,p:PluginProfile):Negotiation{
  const client=bundle.client;
  const answer:Negotiation={state:'full',slots:[],missing:[],omitted:[],recovery:'none'};
  if(!client)return answer;
  if(p.protocol!==bundle.apiVersion)return {...answer,state:'unknown',missing:['protocol'],recovery:'upgrade'};
  if(!bundle.platforms.includes(p.platform))return {...answer,state:'unavailable',missing:[p.platform],recovery:'platform'};
  const engine=compatibility(bundle.engines.client,p.loader);
  if(engine==='incompatible'||engine==='invalid-range')answer.missing.push('loader '+bundle.engines.client);
  for(const slot of client.slots){
    if(p.slots.includes(slot))answer.slots.push(slot);
    else if(client.optionalSlots?.some(s=>s===slot))answer.omitted.push(slot);
    else answer.missing.push(slot);
  }
  const required=[
    client.tokens&&'theme.tokens.v1',client.surfaces?.some(s=>s.pages?.some(page=>page.parent))&&'pages.tree.v1',
    client.program&&'quickjs.v1',client.view&&'ui.view.v1',client.surfaces?.length&&'ui.surface.v1',
    client.interactions&&'ui.interaction.v1',client.feedback&&'ui.feedback.v1',client.motion&&'motion.v1',
    client.actions?.length&&'ui.action.v1',client.context?.length&&'client.conversations.v1',
    bundle.services?.includes('messages.authorize.v1')&&'message.authorize.v1',
    client.text&&'message.text.v1',bundle.access&&'access.v1',bundle.access?.activeView&&'message.active.v1',bundle.access?.collection&&'message.collection.v1',bundle.access?.nativeCollection&&'ui.collection.v1',
    bundle.permissions.includes('ui.shortcut.v1')&&'ui.shortcut.v1',
    bundle.permissions.includes('server.command.v1')&&'server.command.v1',
  ];
  for(const feature of required)if(feature&&!p.features.includes(feature))answer.missing.push(feature);
  if(answer.missing.length)return {...answer,state:'unavailable',slots:[],recovery:'upgrade'};
  if(answer.omitted.length)answer.state='partial';
  return answer;
}
export const usable=(n:Negotiation|undefined)=>!n||n.state==='full'||n.state==='partial';

export function negotiateGraph(items:PublicPlugin[],profile:PluginProfile) {
  const byId=new Map(items.map(i=>[i.bundle.id,i]));
  const result=new Map<string,Negotiation>();
  const visiting=new Set<string>();
  function visit(item:PublicPlugin):Negotiation{
    const b=item.bundle;
    const known=result.get(b.id);
    if(known)return known;
    let n=negotiate(b,profile);
    function blocked(recovery:Negotiation['recovery'],name:string):Negotiation{
      return {...n,state:'unavailable',slots:[],recovery,missing:[name]};
    }
    if(visiting.has(b.id))return blocked('dependency',b.id);
    visiting.add(b.id);
    if(item.policy==='forbidden'||(!item.enabled&&(!item.preinstalled||item.hasServer)))n=blocked('policy','disabled');
    else if(!item.storageReady)n=blocked('storage','storage');
    for(const dep of b.requires){
      if(!usable(n))break;
      const id=dependencyId(dep),target=byId.get(id);
      if(!target||!dependencySatisfied(dep,target.bundle.version)||!usable(visit(target)))n=blocked('dependency',id);
    }
    visiting.delete(b.id);
    result.set(b.id,n);
    return n;
  }
  for(const item of items)visit(item);
  return result;
}

// Keep the manifest for review. Code and HTML travel only on a revision-bound request.
export function indexBundle(bundle:Bundle):Bundle{
  if(!bundle.client)return bundle;
  const {program,debugMap,surfaces,...client}=bundle.client;
  return {...bundle,client:{...client,...(surfaces?{surfaces:surfaces.map(({html,...s})=>s)}:{})}};
}
// The pre-handshake reader strictly validates each inline manifest. Omit packages
// needing newer behavior, never strip permissions or an access contract. Journal
// labels are advisory and can be dropped if the public digest is recalculated.
function fitsLegacy({bundle:b,distribution}:PublicPlugin){
  const c=b.client;
  return !distribution&&!b.access&&!b.storage?.buckets&&!c?.optionalSlots&&!c?.tokens&&
    !c?.interactions&&!c?.blurPreference&&!c?.feedback&&!c?.motion&&!c?.text&&
    !c?.surfaces?.some(s=>s.pages)&&!c?.slots.includes('message.bubble')&&
    b.permissions.length<=32&&!b.permissions.some(p=>['theme.tokens.v1','ui.message.bubble.v1',
      'ui.feedback.v1','ui.interaction.v1','message.text.v1','message.authorize.v1','message.active.v1','message.collection.v1','storage.objects.v1'].includes(p));
}

export async function publishCatalog(source:Catalog,profile?:PluginProfile):Promise<Catalog>{
  const graph=negotiateGraph(source.items,profile??legacy);
  if(!profile){
    // Pre-handshake clients parse every manifest strictly. Keep their entire graph parseable.
    const keep=new Set(source.items.filter(i=>usable(graph.get(i.bundle.id))&&fitsLegacy(i)).map(i=>i.bundle.id));
    for(let k=0;k<source.items.length;k++){
      const size=keep.size;
      for(const i of source.items)if(i.bundle.requires.some(d=>!keep.has(dependencyId(d))))keep.delete(i.bundle.id);
      if(size===keep.size)break;
    }
    const items=await Promise.all(source.items.filter(i=>keep.has(i.bundle.id)).map(async item=>{
      if(!item.bundle.client?.journal&&!item.bundle.client?.debugMap)return item;
      const {journal,debugMap,...client}=item.bundle.client;
      const bundle={...item.bundle,client};
      return {...item,bundle,digest:await digest(bundle)};
    }));
    return {...source,items};
  }
  const items=await Promise.all(source.items.map(async item=>{
    const negotiation=graph.get(item.bundle.id)!;
    const bundle=indexBundle(item.bundle);
    return {...item,bundle,digest:await digest(bundle),negotiation,
      ...(item.bundle.client&&usable(negotiation)?{asset:item.digest}:{})};
  }));
  return {...source,profile:await digest(profile),items};
}

export async function verifyResource(item:PublicPlugin,bundle:Bundle,profile:PluginProfile){
  if(!item.asset||!usable(item.negotiation)||bundle.server||!bundle.client||
    await digest(bundle)!==item.asset||await digest(indexBundle(bundle))!==item.digest||
    !usable(negotiate(bundle,profile)))throw Error('plugin_digest');
  return parsePublicBundle(bundle,item.commands);
}

export type Decision={permissions:string[];prompt:number;enabled?:boolean;version:string};
export function decide(item:PublicPlugin,last?:Decision,legacySwitch?:boolean) {
  const config=distribution(item);
  const added=last?item.bundle.permissions.filter(p=>!last.permissions.includes(p)):[];
  const reprompt=!!last&&last.enabled!==undefined&&config.prompt!==last.prompt&&
    item.policy!=='required'&&item.policy!=='forbidden';
  const choice=reprompt?false:last?last.enabled:legacySwitch;
  const available=!!item.bundle.client&&usable(item.negotiation)&&item.policy!=='forbidden'&&item.storageReady&&
    (item.enabled||!!item.preinstalled&&!item.hasServer);
  const active=available&&!added.length&&(item.policy==='required'||(choice??config.defaultEnabled));
  const download=available&&!added.length&&(active||config.automatic&&choice!==false);
  return {active,added,download,choice,available,reprompt};
}
