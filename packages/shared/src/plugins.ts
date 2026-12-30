/*
 * Plugin wire formats are data only. Unknown fields and unbounded contributions
 * must fail before persistence, including when reloading the browser database.
 */
import type { ClientFrame, MessageContent } from './protocol.ts';
import { z } from 'zod';

const id = z.string().max(64).regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/);
const label = z.string().trim().min(1).max(80);
const version = z.string().regex(/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/);
const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,32}$/);
const commandName = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
export const storageColumnTypes = ['string', 'text', 'integer', 'boolean', 'json', 'timestamp', 'blob'] as const;
export const storageColumnSchema = z.object({
  name: identifier, type: z.enum(storageColumnTypes), nullable: z.boolean(),
}).strict();
export const storageIndexSchema = z.object({
  name: identifier, columns: z.array(identifier).min(1).max(4), unique: z.boolean(),
}).strict();
export const storageTableSchema = z.object({
  name: identifier, columns: z.array(storageColumnSchema).min(1).max(24),
  primary: z.array(identifier).min(1).max(4), indexes: z.array(storageIndexSchema).max(8).optional(),
  scope: z.enum(['account','global']).optional(),
}).strict();
export const objectRequestSchema=(()=>{
  const bucket = identifier;
  const key=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/);
  const offset=z.number().int().min(0).max(16*1024*1024);
  const version=z.string().uuid();
  return z.discriminatedUnion('op',[
    z.object({op:z.literal('list'),bucket}).strict(),
    z.object({op:z.literal('pending'),bucket}).strict(),
    z.object({op:z.literal('read'),bucket,key,offset,version:version.optional()}).strict(),
    z.object({op:z.literal('write'),bucket,key,offset,data:z.string().min(1).max(7168),
      final:z.boolean(),upload:version.optional()}).strict(),
    z.object({op:z.literal('abort'),bucket,upload:version}).strict(),
    z.object({op:z.literal('delete'),bucket,key,version}).strict(),
  ]);
})();
export const storageSchema = z.object({
  buckets: z.array(z.object({name:identifier, quotaBytes:z.number().int().min(1).max(64*1024*1024),maxObjectBytes:z.number().int().positive().max(16*1024*1024).optional()}).strict()).min(1).max(4).optional(),
  kv: z.boolean().optional(), data: z.boolean().optional(), tables: z.array(storageTableSchema).max(8).optional(),
}).strict();
export type StorageSchema = z.infer<typeof storageSchema>;
export type StorageTable = z.infer<typeof storageTableSchema>;
export const commandSchema = z.object({
  name: commandName, label, description: z.string().trim().min(1).max(200).optional(), mutates: z.boolean().optional(),
}).strict();
export type PluginCommand = z.infer<typeof commandSchema>;
export const pluginRouteSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}(?:\/[a-z0-9][a-z0-9_-]{0,39}){0,3}$/),
  auth: z.enum(['account', 'public']),
  command: commandName,
  description: z.string().trim().min(1).max(200).optional(),
}).strict();
export type PluginRoute = z.infer<typeof pluginRouteSchema>;
export const pluginTaskSchema = z.object({
  name: commandName, every: z.number().int().min(30).max(86400), command: commandName,
  description: z.string().trim().min(1).max(200).optional(),
}).strict();
export type PluginTask = z.infer<typeof pluginTaskSchema>;
const serviceName = z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3}$/);
export const pluginProvidedServiceSchema = z.object({ service: serviceName, version, command: commandName }).strict();
export const pluginUsedServiceSchema = z.object({ plugin: id, service: serviceName, version: label }).strict();
export type PluginProvidedService = z.infer<typeof pluginProvidedServiceSchema>;
export type PluginUsedService = z.infer<typeof pluginUsedServiceSchema>;
export const pluginHttpResponseSchema = z.object({
  status: z.number().int().min(200).max(599),
  body: z.unknown().optional(),
  contentType: z.enum(['application/json', 'text/plain']).optional(),
}).strict();
export type PluginHttpResponse = z.infer<typeof pluginHttpResponseSchema>;
export const pluginFormFieldSchema = z.object({
  name: identifier, label, type: z.enum(['text','textarea','number','boolean','select','secret']),
  required: z.boolean().optional(), placeholder: z.string().trim().min(1).max(120).optional(),
  maxLength: z.number().int().positive().max(4096).optional(),
  options: z.array(z.object({ value: z.string().min(1).max(200), label }).strict()).min(1).max(32).optional(),
}).strict();
export const pluginFormSchema = z.object({
  id: identifier, title: label, description: z.string().trim().min(1).max(300).optional(),
  fields: z.array(pluginFormFieldSchema).min(1).max(12),
  action: commandName, load: commandName.optional(), submitLabel: label.optional(),
}).strict();
export type PluginFormField = z.infer<typeof pluginFormFieldSchema>;
export type PluginForm = z.infer<typeof pluginFormSchema>;
export const surfaceSlots = ['appearance.accent', 'settings.page', 'primary.navigation'] as const;
export const clientSurfaceSchema = z.object({
  legacySettings:identifier.optional(),
  id: identifier, title: label, description: z.string().trim().min(1).max(300).optional(),
  icon: z.enum(['puzzle','palette','lock','note','shield','wrench']).optional(),
  slot: z.enum(surfaceSlots),
  pages: z.array(z.object({ id: identifier, title: label,parent:identifier.optional() }).strict()).min(1).max(16)
    .refine(items => {
      const byId=new Map(items.map(item=>[item.id,item]));
      if(byId.size!==items.length)return false;
      for(const item of items){
        const visited=new Set([item.id]);
        let parent=item.parent;
        while(parent){
          if(!byId.has(parent)||visited.has(parent))return false;
          visited.add(parent);
          parent=byId.get(parent)?.parent;
        }
      }
      return true;
    },'plugin_invalid').optional(),
  entry: z.string().regex(/^ui\/[a-z0-9_-]+(?:\/[a-z0-9_-]+){0,3}\.html$/).optional(),
  html: z.string().min(1).max(1048576).optional(),
}).strict();
export type ClientSurface = z.infer<typeof clientSurfaceSchema>;
export const policySchema = z.enum(['optional', 'recommended', 'required', 'forbidden']);
export const dependencySchema = z.union([id, z.object({ id, version: label }).strict()]);
export type PluginDependency = z.infer<typeof dependencySchema>;
const operationName = z.string().regex(/^[a-z][a-zA-Z0-9_-]{0,40}$/).refine(s=>!['constructor','prototype','closeDisplay','closeSettings','activeView','guardCount','guardRead','guardPage'].includes(s));
// Selecting existing messages in a sealed WS command requires a declared effect.
// Restore only removes the caller's deletion marker. Its original guards survive.
type SelectionFrame = Extract<ClientFrame, { ciphertext:string } & ({seq:number}|{seqs:number[]})>;
export const selectionEffects = {
  'message.forward':'copy',
  'message.delete':'hide',
  'message.recall':'withdraw',
  'message.restore':'restore',
} as const satisfies Record<SelectionFrame['type'],'copy'|'hide'|'withdraw'|'restore'>;
export const operationKinds = ['review','authorize','authorizeChallenge','authorizeKey'] as const;
export const accessSchema = z.object({
  effects:z.array(z.enum(['message.forward','message.delete','message.recall'])).min(1).max(3)
    .refine(list=>new Set(list).size===list.length).optional(),
  nativeCollection:z.literal(true).optional(), collection:z.literal(true).optional(), activeView:z.literal(true).optional(), table: identifier, passwordField: operationName, alternateField: operationName.optional(),
  credentialsField: operationName.optional(), alternateInput: operationName.optional(),
  operations:z.array(z.object({
    name:operationName, outputs:z.array(operationName).max(16).optional(),
    kind:z.enum(['status','create','open','manage','end','alternate','enroll','attest','openChallenge','openKey','challenge','scan','mark','view','viewKey','release','releaseKey',...operationKinds]),
    fields:z.record(operationName,z.enum(['string','boolean','integer','password','json','optional-json'])).optional(),
  }).strict()).min(1).max(48),
}).strict();
export type AccessContract = z.infer<typeof accessSchema>;
export type AccessMode = 'guardCount'|'guardRead'|'guardPage'|AccessContract['operations'][number]['kind'];
// Only package-authored literals are eligible for automatic journal entries.
// Operation payloads, error strings and host identifiers never become text.
const journalText=label.regex(/^[^\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+$/);
const journal=z.object({
  loaded:journalText.optional(),
  success:z.record(operationName,journalText).refine(entries=>Object.keys(entries).length<=48).optional(),
}).strict();
const clientSlot=z.enum(['appearance.accent','settings.page','primary.navigation','chat.toolbar','message.context','selection.toolbar','message.badge','message.bubble']);
const uniqueNames=z.array(z.string().max(64).regex(/^[a-z][a-z0-9.-]*$/)).max(64).refine(list=>new Set(list).size===list.length);
export const pluginProfileSchema=z.object({
  platform:z.enum(['web','desktop','android','ios']),loader:version,protocol:z.number().int().min(1).max(255),
  slots:z.array(clientSlot).max(8).refine(list=>new Set(list).size===list.length),features:uniqueNames,
}).strict();
export type PluginProfile=z.infer<typeof pluginProfileSchema>;
export type Negotiation={
  state:'full'|'partial'|'unavailable'|'unknown';
  slots:PluginProfile['slots']; missing:string[]; omitted:string[];
  recovery:'upgrade'|'platform'|'dependency'|'policy'|'storage'|'none';
};
export const distributionSchema=z.object({automatic:z.boolean(),defaultEnabled:z.boolean(),
  prompt:z.number().int().nonnegative().max(1000000)}).strict();
export type Distribution=z.infer<typeof distributionSchema>;
export const pluginResourceSchema=z.object({id,revision:z.number().int().safe().nonnegative(),digest:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
export type PluginResource=z.infer<typeof pluginResourceSchema>;
// Map v3, without names, embedded code, URLs or filesystem roots.
const debugMap=z.object({
  sources:z.array(z.string().max(112).regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.[cm]?[jt]sx?$/)).min(1).max(128),
  mappings:z.string().min(1).max(196608).regex(/^[A-Za-z0-9+/;,]+$/),
}).strict();
export type DebugMap=z.infer<typeof debugMap>;
export const manifestSchema = z.object({
  id, name: label, author: label, description: z.string().trim().min(1).max(300), version,
  apiVersion: z.literal(1), readme: z.string().trim().min(1).max(16384),
  engines: z.object({ server: label.optional(), client: label.optional() }).strict(),
  platforms: z.array(z.enum(['web','desktop','android','ios'])).max(4),
  requires: z.array(dependencySchema).max(16), optional: z.array(dependencySchema).max(16),
  access: accessSchema.optional(),
  services: z.array(z.enum(['account.sealed.v1','credentials.argon2.v1','credentials.webauthn.v1',
    'messages.selection.v1','messages.history.v1','events.protection.v1','messages.authorize.v1'])).min(1).max(7).optional(),
  permissions: z.array(z.enum(['theme.palette.v1','theme.tokens.v1','settings.page.v1','ui.view.v1','ui.surface.v1','ui.message.badge.v1','ui.message.bubble.v1','ui.feedback.v1','ui.interaction.v1','message.text.v1',
    'storage.sealed.v1','auth.password.v1','auth.passkey.v1','message.selection.v1','message.scan.v1','message.observe.v1','message.authorize.v1','message.active.v1','message.collection.v1','events.protection.v1','message.protect.v1','message.limit.v1','message.validate.v1','message.before_send.v1','message.after_send.v1','ui.shortcut.v1','ui.action.v1','ui.chat.toolbar.v1','ui.message.menu.v1','ui.selection.menu.v1','server.command.v1','storage.kv.v1','storage.objects.v1','storage.schema.v1','storage.data.v1','http.route.v1','http.public.v1','server.task.v1','network.fetch.v1','client.conversations.v1','server.rpc.v1','server.rpc.provide.v1'])).min(1).max(48),
  release:z.object({source:z.string().max(160).regex(/^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/),
    key:z.string().regex(/^[a-f0-9]{64}$/),signature:z.string().regex(/^[A-Za-z0-9_-]{86}$/)}).strict().optional(),
  administration:z.object({title:label,manual:z.string().trim().min(1).max(8192)}).strict().optional(),
  homepage: z.string().max(300).regex(/^https:\/\/[^\s]+$/).optional(),
  license: label.optional(),
  icon: z.enum(['puzzle','palette','lock','note','shield','wrench']).optional(),
  category: z.enum(['appearance','privacy','productivity','integration','utility']).optional(),
  storage: storageSchema.optional(),
  client: z.object({
    journal:journal.extend({
      events:z.record(operationName,z.object({level:z.enum(['info','warning','error']),message:journalText}).strict())
        .refine(entries=>Object.keys(entries).length<=32).optional(),
    }).optional(),
    program: z.string().min(1).max(24576).optional(), debugMap:debugMap.optional(),
    slots: z.array(clientSlot).min(1).max(8),
    tokens:z.record(z.string().regex(/^plugin[A-Z][A-Za-z0-9]{0,30}$/),z.string().regex(/^(color|spacing|font|border|shadow|duration)[A-Za-z0-9]{1,60}$/))
      .refine(m=>Object.keys(m).length>0&&Object.keys(m).length<=32).optional(),
    optionalSlots:z.array(z.enum(['chat.toolbar','message.context','selection.toolbar'])).min(1).max(3).optional(),
    interactions:z.literal(true).optional(), text:z.literal(true).optional(),
    blurPreference:operationName.optional(),
    feedback: z.literal(true).optional(), motion:z.literal(true).optional(),
    view: z.literal(true).optional(),
    colors: z.array(z.tuple([z.string().regex(/^[a-z]{1,20}$/), label, z.string().regex(/^#[a-f0-9]{6}$/i)])).min(1).max(16).optional(),
    page: z.string().trim().min(1).max(4096).optional(),
    actions: z.array(z.object({ command: commandName, label, slot: z.enum(['chat.toolbar','message.context','selection.toolbar']) }).strict()).min(1).max(8).optional(),
    forms: z.array(pluginFormSchema).min(1).max(4).optional(),
    surfaces: z.array(clientSurfaceSchema).min(1).max(4).optional(),
    context: z.array(z.enum(['conversations'])).min(1).max(1).optional(),
  }).strict().optional(),
  server: z.object({ journal:journal.optional(), program: z.string().min(1).max(24576).optional(), debugMap:debugMap.optional(), guard: z.literal(true).optional(), validateSend:z.literal(true).optional(), maxLength: z.number().int().positive().max(4096).optional(),
    commands: z.array(commandSchema).min(1).max(8).optional(),
    hooks: z.array(z.enum(['message.beforeSend','message.afterSend'])).min(1).max(2).optional(),
    routes: z.array(pluginRouteSchema).min(1).max(8).optional(),
    tasks: z.array(pluginTaskSchema).min(1).max(4).optional(),
    provides: z.array(pluginProvidedServiceSchema).min(1).max(8).optional(),
    uses: z.array(pluginUsedServiceSchema).min(1).max(8).optional(),
    network: z.array(z.string().trim().min(8).max(200)).min(1).max(4).optional() }).strict().optional(),
}).strict();

export type Bundle = z.infer<typeof manifestSchema>;
export type Policy = z.infer<typeof policySchema>;
export type Installation = { distribution?:Distribution; bundle: Bundle; enabled: boolean; policy: Policy; reason: string; previous?: Bundle; preinstalled?: boolean; packageHash?: string; previousHash?: string; storageReady?: boolean; missingTables?: string[]; pendingFields?: number };
export type Registry = { revision: number; items: Installation[] };
export type PublicPlugin = Omit<Installation,'previous'> & { negotiation?:Negotiation; asset?:string; digest: string; hasServer: boolean; commands: PluginCommand[]; storageReady: boolean; missingTables: string[]; pendingFields: number };
export type PluginLog = { at: number; level: 'info'|'warning'|'error'; source: string; message: string; frames?:string[] };
export type Catalog = { profile?:string; revision: number; ready: boolean; items: PublicPlugin[] };
export type PluginSchemaAction = { table: string; sql: string };
export type PluginSchemaStatus = { pluginId:string; version:string; packageHash:string; targetId:string; ready: boolean; revision: number; digest: string; actions: PluginSchemaAction[]; blockers: string[]; applied?: number };
export const pluginCommandEnvelope = z.object({
  plugin_id: id, command: commandName, input: z.unknown(),
}).strict();
export type PluginCommandEnvelope = z.infer<typeof pluginCommandEnvelope>;
export const changeSchema = z.object({
  revision: z.number().int().nonnegative(), id, action: z.enum(['install','configure','remove','rollback']),
  bundle: manifestSchema.optional(), distribution:distributionSchema.optional(), policy: policySchema, enabled: z.boolean(), reason: z.string().trim().max(200),
}).strict();
export type Change = z.infer<typeof changeSchema>;

const secret = z.string().min(10).max(128);
const selection = { conversation: z.string().uuid(), seqs: z.array(z.number().int().positive().safe()).min(1).max(100).refine(seqs=>new Set(seqs).size===seqs.length) };
const base64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
export const passkeyRegistrationSchema = z.object({
  id: base64url(512), clientDataJSON: base64url(8192), attestationObject: base64url(16384),
}).strict();
export const passkeyAssertionSchema = z.object({
  id: base64url(512), authenticatorData: base64url(8192), clientDataJSON: base64url(8192),
  signature: base64url(2048), userHandle: base64url(512).nullable().optional(),
}).strict();
export type PasskeyRegistrationCredential = z.infer<typeof passkeyRegistrationSchema>;
export type PasskeyAssertionCredential = z.infer<typeof passkeyAssertionSchema>;
export interface PasskeyRegistrationOptions {
  challenge: string; rp: { id: string; name: string }; user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: 'public-key'; alg: number }[]; timeout: number; attestation: 'none';
  authenticatorSelection: { authenticatorAttachment?: 'platform'; residentKey: 'preferred'|'discouraged'; userVerification: 'required' };
  excludeCredentials: { type: 'public-key'; id: string }[];
}
export interface PasskeyAssertionOptions {
  challenge: string; rpId: string; timeout: number; userVerification: 'required';
  allowCredentials: { type: 'public-key'; id: string }[];
}
const scanCursor = z.object({
  conversation: z.string().uuid(), seq: z.number().int().positive().safe(),
  created: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/),
  revision: z.number().int().positive().safe(), scope: z.union([z.literal('all'), z.string().uuid()]),
}).strict();
const settingsTicket = z.object({ ticket: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const messageOperationSchema = z.discriminatedUnion('type', [
  z.object({ type:z.literal('message.forward'), ...selection, target:z.string().uuid(),
    mode:z.enum(['single','group']), includeSource:z.boolean() }).strict(),
  z.object({ type:z.literal('message.delete'), ...selection }).strict(),
  z.object({ type:z.literal('message.recall'), ...selection }).strict(),
]).refine(op => op.seqs.every((seq,i) => !i || seq > op.seqs[i-1]!)
  && (op.type !== 'message.forward' || op.mode !== 'group' || op.includeSource));
export type MessageOperation = z.infer<typeof messageOperationSchema>;

const promptText = z.string().trim().min(1).max(240).regex(/^[^\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/);
const operationPrompt = z.object({
  title:promptText.max(64), hint:promptText, passkey:z.boolean(), blocked:z.literal(true).optional(),
  choice:z.object({ label:promptText, initial:z.boolean() }).strict().optional(),
  confirmUnchecked:promptText.optional(),
  settingsLink:promptText.max(48).optional(),
  passkeySetup:z.object({label:promptText.max(48), page:operationName}).strict().optional(),
}).strict();
export type OperationPrompt = z.infer<typeof operationPrompt>;

const settingsProof = z.union([secret, settingsTicket]);
const preferences = z.record(z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/), z.boolean())
  .refine(value => Object.keys(value).length <= 16);
// Fields outside the transport belong to the declaring plugin. No guest can
// choose its own proof type, use a settings grant for viewing or forge a receipt.
export function accessCommand(contract: AccessContract) {
  return z.record(z.string(),z.unknown()).transform((input,ctx)=>{
    const invalid=()=>{ctx.addIssue({code:'custom',message:'Invalid operation'});return z.NEVER;};
    const op=contract.operations.find(item=>item.name===input.action);
    const kind:AccessMode|'closeDisplay'|'closeSettings'|'activeView'|null=op?.kind ?? (contract.collection && (input.action==='guardCount'||input.action==='guardRead'||input.action==='guardPage')?input.action:
      contract.activeView && input.action==='activeView'?'activeView':
      input.action==='closeDisplay'||input.action==='closeSettings'?input.action:null);
    if(!kind)return invalid();
    const extra:Record<string,z.ZodType>=Object.create(null);
    for(const [field,type] of Object.entries(op?.fields??{})){
      extra[field]=type==='string'?z.string().max(4096):type==='integer'?z.number().int().safe():
        type==='password'?secret:type==='boolean'?z.boolean():type==='optional-json'?z.unknown():
        z.unknown().refine(v=>v!==undefined);
      if(type!=='optional-json' && !Object.hasOwn(input,field))return invalid();
    }
    const shape:Record<string,z.ZodType>={...extra,action:z.string()};
    switch(kind){
      case 'guardCount':shape.conversation=selection.conversation;break;
      case 'guardRead':Object.assign(shape,selection,{ticket:settingsTicket.shape.ticket});break;
      case 'guardPage':Object.assign(shape,{...(contract.nativeCollection?{native:z.literal(true).optional()}:{}),secret:settingsTicket,scope:scanCursor.shape.scope,cursor:scanCursor.optional()});break;
      case 'review':shape.operation=messageOperationSchema;break;
      case 'authorize':case 'authorizeKey':case 'authorizeChallenge':
        Object.assign(shape,{operation:messageOperationSchema,revision:z.number().int().positive().safe(),
          choice:z.boolean().optional(),confirmed:z.literal(true).optional()});
        if(kind==='authorize')shape.secret=secret;
        if(kind==='authorizeKey')shape.credential=passkeyAssertionSchema;
        break;
      case 'challenge':
        if(contract.collection && input.whole===true)Object.assign(shape,{whole:z.literal(true),conversation:selection.conversation});
        break;
      case 'activeView':
        shape.conversation=selection.conversation;
        shape.phase=z.enum(['open','pulse','close']);
        if(input.phase!=='open')shape.ticket=settingsTicket.shape.ticket;
        if(input.phase==='pulse')shape.activity=z.boolean();
        break;
      case 'closeDisplay':Object.assign(shape,{ticket:settingsTicket.shape.ticket,seq:z.number().int().positive().safe().optional()});break;
      case 'closeSettings':shape.secret=settingsTicket;break;
      case 'create':shape.secret=secret;break;
      case 'alternate':shape.secret=secret;shape[contract.alternateInput!]=secret;break;
      case 'openKey':shape.begin=z.literal(true);shape.credential=passkeyAssertionSchema;break;
      case 'open':shape.secret=settingsProof;shape.begin=z.literal(true).optional();break;
      case 'scan':shape.scope=scanCursor.shape.scope;shape.cursor=scanCursor.optional();shape.secret=settingsProof;break;
      case 'enroll':case 'manage':case 'end':shape.secret=settingsProof;break;
      case 'attest':shape.secret=settingsTicket.optional();shape.credential=passkeyRegistrationSchema;break;
      case 'mark':Object.assign(shape,selection);break;
      case 'view':case 'release':case 'viewKey':case 'releaseKey':
        Object.assign(shape,selection);
        if(kind==='viewKey'||kind==='releaseKey')shape.credential=passkeyAssertionSchema;else shape.secret=secret;
        if(kind==='view'||kind==='viewKey'){
          shape.display=z.literal(true).optional();
          if(contract.collection && input.whole===true)Object.assign(shape,{display:z.literal(true),whole:z.literal(true),seqs:z.tuple([])});
        }
    }
    const parsed=z.object(shape).strict().safeParse(input);
    if(!parsed.success)return invalid();
    return {kind,command:parsed.data as AccessInput};
  });
}

export type AccessInput = Record<string,unknown> & {
  operation?:MessageOperation; choice?:boolean; confirmed?:true; revision?:number;
  action:string; secret?: string | {ticket:string}; display?:true; whole?:true; begin?:true; native?:true;
  conversation:string; seqs:number[]; ticket:string; seq?:number;
  scope:string; cursor?:z.infer<typeof scanCursor>;
  credential:PasskeyRegistrationCredential|PasskeyAssertionCredential;
};
export interface GuardPage {
  items:{conversation:string;seq:number;sentAt:number;own:boolean;preview:string;kind:'text'|'attachment'|'record'}[];
  cursor?:z.infer<typeof scanCursor>;
}
/** Host-only rendering data. Never forward content or media credentials to a surface. */
export interface CollectionView {
  items:{conversation:string;seq:number;sentAt:number;sender:string;content:MessageContent;ticket?:string}[];
  cursor?:z.infer<typeof scanCursor>;
}
export interface AccessResult {
  review?: {prompt:OperationPrompt; revision:number; providers:string[]};
  permit?: string;
  collectionView?:CollectionView;
  total?:number;
  collection?:GuardPage;
  [key:string]: unknown;
  display?: {ticket?:string;ttlMs:number;rows:{seq:number;content:MessageContent}[]};
  preferences?: Record<string,boolean>;
  activeView?: {ticket:string;ttlMs:number;idleMs:number};
  grant?: {ticket:string;ttlMs:number};
  rows?: {seq:number;text:string}[];
  passkeyRegistration?: PasskeyRegistrationOptions;
  passkeyAssertion?: PasskeyAssertionOptions;
  cursor?: z.infer<typeof scanCursor>;
  changes?: {conversation:string;seqs:number[]}[];
  marked?: boolean;
}

// Receipts and credentials are always constructed by the host.
export const protectionResultSchema=z.object({
  permit:z.never().optional(),review:z.never().optional(),
  prompt:operationPrompt.optional(), decision:z.enum(['allow','inherit']).optional(),
  preferences:preferences.optional(),
  rows:z.array(z.object({seq:z.number().int().positive().safe(),text:z.string()}).strict()).max(100).optional(),
  collectionView:z.never().optional(),total:z.never().optional(),collection:z.never().optional(),activeView:z.never().optional(),grant:z.never().optional(),display:z.never().optional(),marked:z.never().optional(),cursor:z.never().optional(),
  passkeyRegistration:z.unknown().optional(),passkeyAssertion:z.unknown().optional(),changes:z.unknown().optional(),
}).passthrough();

const glyph=z.enum(['lock','unlock','eye','star','bookmark','info','shield','check']);
const caption=z.string().trim().min(1).max(48).regex(/^[^\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/);
const bubbleStyle=z.object({
  tone:z.enum(['subtle','accent','outline']).optional(),
  shape:z.enum(['round','compact']).optional(),
  badge:z.object({icon:glyph,label:caption,hover:z.literal(true).optional(),align:z.enum(['center','bottom']).optional(),
    action:operationName.optional()}).strict().optional(),
}).strict();
// Small monochrome vector layers only. No external references, event attributes or user CSS.
const vectorLayer=z.object({
  path:z.string().max(256).regex(/^M(?:[MLCQZ ]|[0-9]{1,2}(?= |[MLCQZ]|$))+$/),
  fill:z.boolean().optional(),
  frames:z.array(z.tuple([z.number().min(-32).max(32),z.number().min(-32).max(32),
    z.number().min(-90).max(90),z.number().min(0).max(1)])).min(2).max(8).optional(),
}).strict();
const classicEffect=z.object({duration:z.number().int().min(240).max(900),layers:z.array(vectorLayer).min(1).max(6)}).strict();
const effect=z.union([classicEffect,z.object({clip:operationName,acknowledge:z.object({message:label,button:caption}).strict().optional()}).strict()]);
const coordinate=z.number().min(-4096).max(4096);
const motionGroup=z.object({
  pose:z.tuple([coordinate,coordinate,z.number().min(-360).max(360),z.number().min(0).max(4)]),
  paths:z.array(z.object({
    d:z.string().max(512).regex(/^M[MLCQHAZV0-9., -]+$/).refine(d=>(d.match(/[A-Z]/g)?.length??0)<=48),
    stroke:z.number().min(0).max(128).optional(),outline:z.number().min(0).max(128).optional(),cut:z.boolean().optional(),
  }).strict()).min(1).max(8),
}).strict();
const extent=z.number().min(64).max(2048);
export const motionScene=z.object({
  duration:z.number().min(200).max(3000),viewBox:z.tuple([coordinate,coordinate,extent,extent]),
  gradient:z.tuple([coordinate,coordinate,coordinate,coordinate]),
  frames:z.array(z.object({groups:z.array(motionGroup).max(4),shift:coordinate,
    shadow:z.tuple([z.number().min(0).max(1),z.number().min(0).max(2)])}).strict()).min(2).max(361),
}).strict();
export type MotionScene=z.infer<typeof motionScene>;
export const bubbleBindingSchema=z.object({
  incoming:bubbleStyle.optional(), outgoing:bubbleStyle.optional(),
  masked:bubbleStyle.extend({placeholder:caption}).strict().optional(), revealed:bubbleStyle.optional(),
  feedback:z.object({preference:caption,marked:effect,displayed:effect,cleared:effect,released:effect.optional()}).strict().optional(),
}).strict();
export type BubbleBinding=z.infer<typeof bubbleBindingSchema>;
const interactionItem=z.object({
  id:operationName, label:caption, icon:glyph,
  slot:z.enum(['chat.toolbar','selection.toolbar','message.context','message.bubble']),
  target:z.enum(['normal','owned','visible','none']), limit:z.number().int().min(1).max(100).optional(),
  recent:z.literal(true).optional(), collection:z.literal(true).optional(),
}).strict();
export const interactionSchema=z.object({
  idle:glyph,active:glyph.optional(),status:operationName.optional(),
  lifetimeMs:z.number().int().min(5000).max(60000).optional(),
  items:z.array(interactionItem).min(1).max(32),
  errors:z.record(operationName,label).optional(),
}).strict();
export type Interactions=z.infer<typeof interactionSchema>;
export type InteractionItem=z.infer<typeof interactionItem>;
export const interactionReply=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('notice'),text:z.string().trim().min(1).max(300)}).strict(),
  z.object({kind:z.literal('settings'),scoped:z.boolean(),page:operationName.optional()}).strict(),
  z.object({kind:z.literal('conceal')}).strict(),
  z.object({kind:z.literal('command'),name:commandName,input:z.unknown().optional()}).strict(),
  z.object({kind:z.literal('dialog'),title:label,hint:z.string().min(1).max(300),confirm:caption,
    blur:z.boolean().optional(),field:caption.optional(),operation:operationName.optional(),success:label.optional(),shortcut:caption.optional(),shortcutPage:operationName.optional(),
    key:z.object({start:operationName,finish:operationName,label:caption}).strict().optional(),
  }).strict(),
]);
export type InteractionReply=z.infer<typeof interactionReply>;
const viewBind=z.string().regex(/^[a-z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9]+){0,4}$/);
const viewOption=z.object({value:z.string().max(200),label}).strict();
const viewTone=z.enum(['default','muted','warning','danger']);
const viewLeaf=z.discriminatedUnion('type',[
  z.object({type:z.literal('text'),text:z.string().min(1).max(1024),tone:viewTone.optional()}).strict(),
  z.object({type:z.literal('input'),bind:viewBind,label,secret:z.boolean().optional(),multiline:z.boolean().optional(),
    placeholder:z.string().min(1).max(120).optional(),maxLength:z.number().int().min(1).max(4096).optional(),disabled:z.boolean().optional()}).strict(),
  z.object({type:z.literal('select'),bind:viewBind,label,options:z.array(viewOption).min(1).max(100),disabled:z.boolean().optional()}).strict(),
  z.object({type:z.literal('switch'),bind:viewBind,label,disabled:z.boolean().optional()}).strict(),
  z.object({type:z.literal('button'),action:z.string().regex(/^[a-z][A-Za-z0-9-]{0,40}$/),label,
    primary:z.boolean().optional(),appearance:z.enum(['primary','secondary','subtle','danger']).optional(),disabled:z.boolean().optional(),
    index:z.number().int().min(0).max(100).optional(),confirm:z.object({title:label,message:z.string().min(1).max(500),confirmLabel:label}).strict().optional()}).strict(),
  z.object({type:z.literal('code'),text:z.string().min(1).max(2048),copy:z.boolean().optional(),secret:z.boolean().optional()}).strict(),
  z.object({type:z.literal('localSwitch'),key:z.string().regex(/^[a-z][a-zA-Z0-9_-]{0,30}$/),label,disabled:z.boolean().optional()}).strict(),
]);
export const viewControlSchema=z.union([viewLeaf,z.object({type:z.literal('row'),controls:z.array(viewLeaf).min(1).max(10)}).strict()]);
export const viewSectionSchema=z.object({title:label,description:z.string().trim().min(1).max(300).optional(),
  controls:z.array(viewControlSchema).min(1).max(48)}).strict();
export const viewSchema=z.object({sections:z.array(viewSectionSchema).min(1).max(16)}).strict();
export type PluginView=z.infer<typeof viewSchema>;
export type PluginViewControl=z.infer<typeof viewControlSchema>;
export type PluginViewLeaf=z.infer<typeof viewLeaf>;
