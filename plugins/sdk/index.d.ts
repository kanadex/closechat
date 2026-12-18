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
export interface ClientManifest {
  id: string;
  name: string;
  version: string;
  permissions: string[];
  client?: { view?:boolean; colors?: Color[] | undefined; page?: string | undefined; slots:string[]; forms?:FormContribution[] | undefined;
    surfaces?:ClientSurface[] | undefined; context?:('conversations')[] | undefined } | undefined;
}
export type SurfaceSlot = 'appearance.accent'|'settings.page'|'primary.navigation';
/** The build inlines entry into html; the package always carries both fields. */
export interface ClientSurface {
  id:string; title:string; description?:string | undefined; icon?:'puzzle'|'palette'|'lock'|'note'|'shield'|'wrench' | undefined;
  slot:SurfaceSlot; entry:string; html?:string | undefined;
}
export interface SurfaceThemeOption { id:string; label:string; color:string }
export interface SurfaceTheme { mode:'light'|'dark'; preference:'light'|'dark'|'system'; accent:string; options:SurfaceThemeOption[]; tokens:Record<string,string|number> }
export interface SurfaceContext { scope:string|null; conversations:{id:string;label:string;peerId:string}[]; local:Record<string,boolean>; passkeysSupported:boolean }
export interface SurfaceInit { plugin:{id:string;name:string;version:string}; surface:{id:string;title:string}; theme:SurfaceTheme; context:SurfaceContext }
export interface SurfaceHostApi {
  /** Resolves after the host has delivered the initial context. */
  ready:Promise<unknown>;
  command(name:string,input?:unknown):Promise<unknown>;
  navigate(to:string):Promise<boolean>;
  toast(tone:'success'|'info'|'warning'|'error',message:string):Promise<boolean>;
  resize(height:number):void;
  theme:{ get():Promise<SurfaceTheme>; setAccent(id:string):Promise<boolean>; onChange(listener:(theme:SurfaceTheme)=>void):()=>boolean };
  storage:{ get(key:string):Promise<unknown>; set(key:string,value:unknown):Promise<boolean> };
  passkey:{ create(options:PasskeyRegistrationOptions):Promise<PasskeyRegistrationCredential>; get(options:PasskeyAssertionOptions):Promise<PasskeyAssertionCredential> };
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
export interface ClientContribution {
  protection?:Protection;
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
export interface RpcApi { call(plugin:string, service:string, input:unknown): unknown }
export interface CommandHost extends ServerHost { network: NetworkApi; rpc: RpcApi }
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
export type ProtectionCall = <T=void>(method:'hash'|'verify'|'load'|'insert'|'update'|'selection'|'history'|'guards'
  |'registerOptions'|'register'|'assertionOptions'|'assert',args?:unknown)=>Promise<T>;
export type Rule = {keyword:string;match:'exact'|'fuzzy';sender:string;conversation:string|null};
export type VeilCommand =
  | {action:'status'}
  | {action:'setup';secret:string}
  | {action:'settings';secret:string}
  | {action:'configure';secret:string;rules:Rule[];revision:number}
  | {action:'rotate';secret:string;next:string}
  | {action:'newRecovery';secret:string}
  | {action:'recover';recovery:string;secret:string}
  | {action:'passkeyRegisterStart';secret:string}
  | {action:'passkeyRegisterFinish';credential:PasskeyRegistrationCredential}
  | {action:'passkeyRemove';secret:string;id:string}
  | {action:'passkeyUnlockStart'}
  | {action:'passkeyReveal';conversation:string;seqs:number[];credential:PasskeyAssertionCredential}
  | {action:'passkeyRelease';conversation:string;seqs:number[];credential:PasskeyAssertionCredential}
  | {action:'scan';secret:string;scope:'all'|string}
  | {action:'lock';conversation:string;seqs:number[]}
  | {action:'reveal';conversation:string;seqs:number[];secret:string}
  | {action:'release';conversation:string;seqs:number[];secret:string};
export interface VeilResult {
  configured:boolean; recoveryAvailable?:boolean; revision?:number; rules?:Rule[]; rows?:{seq:number;text:string}[]; recoveryCode?:string;
  passkeys?:VeilPasskeySummary[]; passkeyRegistration?:PasskeyRegistrationOptions; passkeyAssertion?:PasskeyAssertionOptions;
  scanned?:number; locked?:number; limited?:boolean; changes?:{conversation:string;seqs:number[]}[];
}
export interface PasskeyRegistrationCredential { id:string; clientDataJSON:string; attestationObject:string }
export interface PasskeyAssertionCredential { id:string; authenticatorData:string; clientDataJSON:string; signature:string; userHandle?:string|null|undefined }
export interface PasskeyRegistrationOptions {
  challenge:string; rp:{id:string;name:string}; user:{id:string;name:string;displayName:string};
  pubKeyCredParams:{type:'public-key';alg:number}[]; timeout:number; attestation:'none';
  authenticatorSelection:{authenticatorAttachment:'platform';residentKey:'discouraged';userVerification:'required'};
  excludeCredentials:{type:'public-key';id:string}[];
}
export interface PasskeyAssertionOptions { challenge:string; rpId:string; timeout:number; userVerification:'required'; allowCredentials:{type:'public-key';id:string}[] }
export interface VeilPasskeySummary { id:string; createdAt:number; signCount:number }
export type MessageContent = {text:string;system?:unknown;is_recalled?:boolean;reply_to?:{reply_to_msg_id:number};forward_group?:unknown};
export type StoredMessage<T extends MessageContent> = {conversation_id:string;seq:number;body:string;content?:T};
export interface Protection {
  defaultRule:Rule;
  lifetimeMs:number;
  labels:Record<'lock'|'release'|'reveal',string>;
  description:string;
}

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
