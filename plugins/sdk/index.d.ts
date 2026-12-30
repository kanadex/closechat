/** CloseChat extension API 1. No host objects are shared with a portable program. */
export type Color = [id:string,label:string,hex:string];
export type FormFieldType = 'text'|'textarea'|'number'|'boolean'|'select'|'secret';
export interface FormField {
  name:string; label:string; type:FormFieldType; required?:boolean | undefined; placeholder?:string | undefined; maxLength?:number | undefined;
  options?:{ value:string; label:string }[] | undefined;
}
export interface FormContribution {
  id:string; title:string; description?:string | undefined; fields:FormField[]; action:string; load?:string | undefined; submitLabel?:string | undefined;
}
export interface PluginJournal {loaded?:string;success?:Record<string,string>;events?:Record<string,{message:string;level:'info'|'warning'|'error'}>}
export interface ClientManifest {
  id: string;
  name: string;
  version: string;
  permissions: string[];
  client?: { journal?:PluginJournal; interactions?:true; text?:true; blurPreference?:string; view?:boolean; feedback?:true; motion?:true; colors?: Color[] | undefined; page?: string | undefined; slots:string[]; forms?:FormContribution[] | undefined;
    optionalSlots?:string[]; tokens?:Record<string,string>; surfaces?:ClientSurface[] | undefined; context?:('conversations')[] | undefined } | undefined;
}
export type SurfaceSlot = 'appearance.accent'|'settings.page'|'primary.navigation';
/** The build inlines entry into html; the package always carries both fields. */
export interface ClientSurface {
  legacySettings?:string;
  id:string; title:string; description?:string | undefined; icon?:'puzzle'|'palette'|'lock'|'note'|'shield'|'wrench' | undefined;
  pages?:{id:string;title:string;parent?:string}[]; slot:SurfaceSlot; entry:string; html?:string | undefined;
}
export interface SurfaceThemeOption { id:string; label:string; color:string }
export interface SurfaceTheme { mode:'light'|'dark'; preference:'light'|'dark'|'system'; accent:string; options:SurfaceThemeOption[]; tokens:Record<string,string|number> }
export interface SurfaceContext { conversationAccess?:boolean; page:string|null; scope:string|null; conversations:{id:string;label:string;peerId:string}[]; local:Record<string,boolean>; passkeysSupported:boolean; passkeyAddress?:{issue:'loopback';localOrigin:string}|{issue:'ip'|'insecure'}|null }
export interface SurfaceInit { plugin:{id:string;name:string;version:string}; surface:{id:string;title:string}; theme:SurfaceTheme; context:SurfaceContext }
export interface SurfaceHostApi {
  /** Resolves after the host has delivered the initial context. */
  ready:Promise<unknown>;
  log(event:string):Promise<boolean>;
  command(name:string,input?:unknown):Promise<unknown>;
  navigate(to:string):Promise<boolean>;
  menu:{
    set(items:readonly {id:string;label:string;disabled?:boolean}[]):Promise<boolean>;
    onAction(listener:(id:string)=>void):()=>boolean;
  };
  settings:{
    showCollection(scope?:string|null):Promise<boolean>;
    collection(scope?:string|null,cursor?:unknown):Promise<{items:{conversation:string;seq:number;sentAt:number;day:string;clock:string;own:boolean;preview:string;kind:'text'|'attachment'|'record'}[];cursor?:unknown}>;
    unlock<T=unknown>(secret:string):Promise<T>;
    unlockPasskey<T=unknown>():Promise<T>;
    run<T=unknown>(name:string,input?:object):Promise<T>;
    lock():Promise<boolean>;
    onWindowBlur(listener:()=>void):()=>boolean;
    onLock(listener:()=>void):()=>boolean;
  };
  back():Promise<boolean>;
  locateMessage(conversation:string,seq:number):Promise<boolean>;
  readonly permissions:{has(permission:string):Promise<boolean>; request(permission:string):Promise<boolean>};
  pickConversation():Promise<string|null>;
  openPage(page:string|null, scope?:string|null):Promise<boolean>;
  onContext(listener:(context:SurfaceContext)=>void):()=>boolean;
  toast(tone:'success'|'info'|'warning'|'error',message:string):Promise<boolean>;
  /** Temporary screens use the space without replacing the route's scroll position. */
  resize(height:number, options?:{transient?:boolean}):void;
  theme:{ get():Promise<SurfaceTheme>; setAccent(id:string):Promise<boolean>; onChange(listener:(theme:SurfaceTheme)=>void):()=>boolean };
  storage:{ get(key:string):Promise<unknown>; set(key:string,value:unknown):Promise<boolean> };
  passkey:{ openLocal():Promise<boolean>; create(options:PasskeyRegistrationOptions):Promise<PasskeyRegistrationCredential>; get(options:PasskeyAssertionOptions):Promise<PasskeyAssertionCredential> };
  local:{ get(key:string):Promise<boolean>; set(key:string,value:boolean):Promise<boolean> };
  copy(text:string):Promise<boolean>;
}
declare global { interface Window { readonly closechat:SurfaceHostApi } }
export interface Appearance {
  title:string;
  hint:string;
  initial:string;
  choices:{id:string;label:string;color:string;ramp?:Record<10|20|30|40|50|60|70|80|90|100|110|120|130|140|150|160,string>}[];
}
export type Glyph='lock'|'unlock'|'eye'|'bookmark'|'star'|'shield'|'check'|'info';
export interface BubbleStyle {
  tone?:'subtle'|'accent'|'outline'; shape?:'round'|'compact';
  badge?:{icon:Glyph;label:string;action?:string;hover?:true;align?:"center"|"bottom"};
}
export interface MotionGroup {
  pose:[number,number,number,number];
  paths:{d:string;stroke?:number;outline?:number;cut?:boolean}[];
}
export interface MotionFrame {groups:MotionGroup[];shift:number;shadow:[number,number]}
export interface MotionScene {
  duration:number;viewBox:[number,number,number,number];gradient:[number,number,number,number];frames:MotionFrame[];
}
export type FeedbackEffect = {clip:string;acknowledge?:{message:string;button:string}} | {
  duration:number;
  /** In a 64 x 64 view box. Frames are [x, y, rotation in degrees, opacity]. */
  layers:{path:string;fill?:boolean;frames?:[number,number,number,number][]}[];
}
export interface Bubble {
  incoming?:BubbleStyle; outgoing?:BubbleStyle;
  masked?:BubbleStyle & {placeholder:string}; revealed?:BubbleStyle;
  feedback?:{preference:string;marked:FeedbackEffect;displayed:FeedbackEffect;cleared:FeedbackEffect;released?:FeedbackEffect};
}
export interface ClientContribution {
  bubble?:Bubble;
  interactions?:Interactions;
  appearance?:Appearance;
  page?:string;
}
export type ActivateClient = (manifest:ClientManifest)=>ClientContribution;
export type RunTool = (input:string)=>string;
export type ValidateMessage = (input:{length:number;images:number;forwarded:boolean})=>boolean;

export type StorageColumnType = 'string'|'text'|'integer'|'boolean'|'json'|'timestamp'|'blob';
export interface StorageColumn { name:string; type:StorageColumnType; nullable:boolean }
export interface StorageIndex { name:string; columns:string[]; unique:boolean }
export interface StorageTable { name:string; columns:StorageColumn[]; primary:string[]; indexes?:StorageIndex[]; scope?:'account'|'global' }
export interface StorageDeclaration { kv?:boolean; data?:boolean; tables?:StorageTable[] }
export interface ServerCommand { name:string; label:string; description?:string; mutates?:boolean }
export interface CommandResult { output:unknown; state?:unknown }
export type TableCondition = { column:string; op:'eq'|'in'; value:unknown };
export interface TableQuery { table:string; where?:TableCondition[]; order?:{column:string;direction:'asc'|'desc'}[]; limit?:number; offset?:number }
export interface StorageTableApi {
  query(input:TableQuery): Record<string,unknown>[];
  insert(input:{ table:string; rows:Record<string,unknown>[] }): { inserted:number };
  update(input:{ table:string; values:Record<string,unknown>; where:TableCondition[] }): { updated:number };
  delete(input:{ table:string; where:TableCondition[] }): { deleted:number };
}
export interface ServerHost {
  readonly now:number;
  log(level:'info'|'warning'|'error', message:string): void;
  tables: StorageTableApi;
}
export interface NetworkRequest { url:string; method?:'GET'|'POST'; headers?:Record<string,string>; body?:string }
export interface NetworkResponse { status:number; contentType:string; body:string }
export interface NetworkApi { fetch(request:NetworkRequest): NetworkResponse }
/** Commands may call declared external origins; message hooks never receive this bridge. */
export interface ProvidedService { service:string; version:string; command:string }
export interface UsedService { plugin:string; service:string; version:string }
export interface RpcApi { discover():Array<{plugin:string;service:string;version:string}>; call(plugin:string, service:string, input:unknown): unknown }
export type ObjectRequest =
  | {op:'list';bucket:string}
  | {op:'pending';bucket:string}
  | {op:'read';bucket:string;key:string;offset:number;version?:string}
  | {op:'write';bucket:string;key:string;offset:number;data:string;final:boolean;upload?:string}
  | {op:'delete';bucket:string;key:string;version:string}
  | {op:'abort';bucket:string;upload:string};
export interface ObjectInfo {key:string;size:number;version:string}
export interface ObjectApi {
  request(input:Extract<ObjectRequest,{op:'pending'}>):{key:string;upload:string;offset:number} | null;
  request(input:Extract<ObjectRequest,{op:'list'}>):ObjectInfo[];
  request(input:Extract<ObjectRequest,{op:'read'}>):ObjectInfo & {data:string;offset:number;done:boolean};
  request(input:Extract<ObjectRequest,{op:'write'}>):ObjectInfo | {upload:string;offset:number};
  request(input:Extract<ObjectRequest,{op:'delete'|'abort'}>):boolean;
}
export interface CommandHost extends ServerHost { objects:ObjectApi; network: NetworkApi; rpc: RpcApi }
export interface MessageHookFacts { text:string; images:number; forwarded:boolean; conversation:string; sender:string }
export interface AfterSendFacts extends MessageHookFacts { seq:number }
export interface BeforeSendResult { allow?:boolean; text?:string }
export type BeforeSend = (facts:MessageHookFacts, host:ServerHost) => BeforeSendResult | void;
export type AfterSend = (facts:AfterSendFacts, host:ServerHost) => void;
/** Input and state are JSON. Host calls are replayed by the host inside its transaction. */
export type HandleCommand = (name:string, input:unknown, state:unknown, host:CommandHost) => CommandResult;
export type PluginDependency = string | { id:string; version:string };
export interface ServerRoute { method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE'; path:string; auth:'account'|'public'; command:string; description?:string }
export interface ServerTask { name:string; every:number; command:string; description?:string }

// Only the declared provider's account and current command can be addressed.
export interface Inspection<T> {
  settings:T; sender:string; conversation:string; text:string; attachment:boolean; forward_group:boolean;
}
export interface ProtectionRequest<C extends {action:string}=Record<string,unknown>&{action:string}> {
  account:string; deviceRef:string; nonce:string; authorized:boolean; command:C;
}
export type ProtectionCall = <T=void>(method:'hash'|'verify'|'load'|'insert'|'update'|'selection'|'history'|'guards'
  |'registerOptions'|'register'|'assertionOptions'|'assert',args?:unknown)=>Promise<T>;
export interface PasskeyRegistrationCredential { id:string; clientDataJSON:string; attestationObject:string }
export interface PasskeyAssertionCredential { id:string; authenticatorData:string; clientDataJSON:string; signature:string; userHandle?:string|null|undefined }
export interface PasskeyRegistrationOptions {
  challenge:string; rp:{id:string;name:string}; user:{id:string;name:string;displayName:string};
  pubKeyCredParams:{type:'public-key';alg:number}[]; timeout:number; attestation:'none';
  authenticatorSelection:{authenticatorAttachment?:'platform';residentKey:'preferred'|'discouraged';userVerification:'required'};
  excludeCredentials:{type:'public-key';id:string}[];
}
export interface PasskeyAssertionOptions { challenge:string; rpId:string; timeout:number; userVerification:'required'; allowCredentials:{type:'public-key';id:string}[] }
export type MessageContent = {text:string;attachment?:boolean;system?:unknown;is_recalled?:boolean;reply_to?:{reply_to_msg_id:number};forward_group?:unknown};
export type StoredMessage<T extends MessageContent> = {conversation_id:string;seq:number;body:string;content?:T};
/** Called at page entry. false denies, zero allows while present, otherwise 30..3600 seconds of inactivity. */
export type ActiveView<T>=(input:{settings:T;conversation:string;deviceRef:string})=>false|number;
export type MessageOperation = { conversation:string; seqs:number[] } & (
  | { type:'message.forward'; target:string; mode:'single'|'group'; includeSource:boolean }
  | { type:'message.delete'|'message.recall' }
);
export interface OperationImpact {
  effect:'copy'|'hide'|'withdraw'; owned:number; batch:boolean; crossConversation:boolean;
}
export interface OperationPrompt {
  title:string; hint:string; passkey:boolean; blocked?:true;
  choice?:{label:string;initial:boolean}; confirmUnchecked?:string;
  settingsLink?:string;
  passkeySetup?:{label:string;page:string};
}
export interface OperationRequest {
  operation:MessageOperation; revision:number; choice?:boolean; confirmed?:true;
}
export interface AccessContract {
  effects?:MessageOperation['type'][];
  nativeCollection?:true;collection?:true;activeView?:true;
  table:string;passwordField:string;alternateField?:string;credentialsField?:string;alternateInput?:string;
  operations:{name:string;kind:'status'|'create'|'open'|'manage'|'end'|'alternate'|'enroll'|'attest'|'openChallenge'|'openKey'|'challenge'|'scan'|'mark'|'view'|'viewKey'|'release'|'releaseKey'|'review'|'authorize'|'authorizeChallenge'|'authorizeKey';
    fields?:Record<string,'string'|'boolean'|'integer'|'password'|'json'|'optional-json'>;outputs?:string[]}[];
}
export interface InteractionItem {
  id:string;label:string;icon:Glyph;slot:'chat.toolbar'|'selection.toolbar'|'message.context'|'message.bubble';
  target:'normal'|'owned'|'visible'|'none';limit?:number;recent?:true;collection?:true;
}
export interface Interactions {
  idle:Glyph;active?:Glyph;status?:string;lifetimeMs?:number;items:InteractionItem[];errors?:Record<string,string>;
}
export interface InteractionEvent<S=unknown> {
  id:string;slot:InteractionItem['slot'];phase:'open'|'confirm'|'result'|'cancel';
  context:{conversation:string;rows:{seq:number;own:boolean;kind:'text'|'attachment'|'record'|'protected';text?:string}[];
    status?:S;local:Record<string,boolean>;scopedSettings:boolean;value?:string;output?:unknown;passkeysSupported:boolean};
}
export type InteractionReply =
  | {kind:'notice';text:string} | {kind:'settings';scoped:boolean;page?:string} | {kind:'conceal'}
  | {kind:'command';name:string;input?:unknown}
  | {kind:'dialog';title:string;hint:string;confirm:string;blur?:boolean;field?:string;operation?:string;success?:string;
      shortcut?:string;shortcutPage?:string;key?:{start:string;finish:string;label:string}};

// Page programs describe controls, never markup or callbacks. Host owns rendering and input state.
export type ViewTone = 'default'|'muted'|'warning'|'danger';
export interface ViewOption { value:string; label:string }
export interface TextControl { type:'text'; text:string; tone?:ViewTone }
export interface InputControl { type:'input'; bind:string; label:string; secret?:boolean; multiline?:boolean; placeholder?:string; maxLength?:number; disabled?:boolean }
export interface SelectControl { type:'select'; bind:string; label:string; options:ViewOption[]; disabled?:boolean }
export interface SwitchControl { type:'switch'; bind:string; label:string; disabled?:boolean }
export interface ButtonControl { type:'button'; action:string; label:string; primary?:boolean; appearance?:'primary'|'secondary'|'subtle'|'danger';
  disabled?:boolean; index?:number; confirm?:{ title:string; message:string; confirmLabel:string } }
export interface CodeControl { type:'code'; text:string; copy?:boolean; secret?:boolean }
export interface LocalSwitchControl { type:'localSwitch'; key:string; label:string; disabled?:boolean }
export type ViewLeafControl = TextControl | InputControl | SelectControl | SwitchControl | ButtonControl | CodeControl | LocalSwitchControl;
export interface RowControl { type:'row'; controls:ViewLeafControl[] }
export type ViewControl = ViewLeafControl | RowControl;
export interface PageSection { title:string; description?:string; controls:ViewControl[] }
export interface PageView { sections:PageSection[] }
export interface PageContext { scope:string|null; conversations:{ id:string; label:string; peerId:string }[]; local:Record<string,boolean>; passkeysSupported:boolean }
export interface PageEventInput { type:'init'|'action'|'reset'; action?:string; index?:number; state:unknown; form:Record<string,unknown>; context:PageContext }
export interface PageNotice { tone:'success'|'info'|'warning'|'error'; text:string }
export interface PageEventResult { state?:unknown; form?:Record<string,unknown>; notice?:PageNotice }
export interface PageHost { command(name:string,input:unknown):Promise<unknown>;
  passkey:{ create(options:PasskeyRegistrationOptions):Promise<PasskeyRegistrationCredential>;
    get(options:PasskeyAssertionOptions):Promise<PasskeyAssertionCredential> } }
export type PageEvent = (input:PageEventInput, host:PageHost) => PageEventResult | Promise<PageEventResult>;
export type PageRender = (input:{ state:unknown; form:Record<string,unknown>; context:PageContext }) => PageView;
