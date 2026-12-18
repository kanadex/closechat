/*
 * Plugin wire formats are data only. Unknown fields and unbounded contributions
 * must fail before persistence, including when reloading the browser database.
 */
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
export const storageSchema = z.object({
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
  id: identifier, title: label, description: z.string().trim().min(1).max(300).optional(),
  icon: z.enum(['puzzle','palette','lock','note','shield','wrench']).optional(),
  slot: z.enum(surfaceSlots),
  entry: z.string().regex(/^ui\/[a-z0-9_-]+(?:\/[a-z0-9_-]+){0,3}\.html$/).optional(),
  html: z.string().min(1).max(1048576).optional(),
}).strict();
export type ClientSurface = z.infer<typeof clientSurfaceSchema>;
export const policySchema = z.enum(['optional', 'recommended', 'required', 'forbidden']);
export const dependencySchema = z.union([id, z.object({ id, version: label }).strict()]);
export type PluginDependency = z.infer<typeof dependencySchema>;
export const manifestSchema = z.object({
  id, name: label, author: label, description: z.string().trim().min(1).max(300), version,
  apiVersion: z.literal(1), readme: z.string().trim().min(1).max(16384),
  engines: z.object({ server: label.optional(), client: label.optional() }).strict(),
  platforms: z.array(z.enum(['web','desktop','android','ios'])).max(4),
  requires: z.array(dependencySchema).max(16), optional: z.array(dependencySchema).max(16),
  services: z.array(z.enum(['account.sealed.v1','credentials.argon2.v1','credentials.webauthn.v1',
    'messages.selection.v1','messages.history.v1','events.protection.v1'])).min(1).max(6).optional(),
  permissions: z.array(z.enum(['theme.palette.v1','settings.page.v1','ui.view.v1','ui.surface.v1','ui.message.badge.v1',
    'storage.sealed.v1','auth.password.v1','auth.passkey.v1','message.selection.v1','message.scan.v1','message.observe.v1','events.protection.v1','message.protect.v1','message.limit.v1','message.validate.v1','message.before_send.v1','message.after_send.v1','ui.shortcut.v1','ui.action.v1','ui.chat.toolbar.v1','ui.message.menu.v1','ui.selection.menu.v1','server.command.v1','storage.kv.v1','storage.schema.v1','storage.data.v1','http.route.v1','http.public.v1','server.task.v1','network.fetch.v1','client.conversations.v1','server.rpc.v1','server.rpc.provide.v1'])).min(1).max(32),
  homepage: z.string().max(300).regex(/^https:\/\/[^\s]+$/).optional(),
  license: label.optional(),
  icon: z.enum(['puzzle','palette','lock','note','shield','wrench']).optional(),
  category: z.enum(['appearance','privacy','productivity','integration','utility']).optional(),
  storage: storageSchema.optional(),
  client: z.object({
    program: z.string().min(1).max(24576).optional(),
    slots: z.array(z.enum(['appearance.accent','settings.page','primary.navigation','chat.toolbar','message.context','selection.toolbar','message.badge'])).min(1).max(7),
    view: z.literal(true).optional(),
    colors: z.array(z.tuple([z.string().regex(/^[a-z]{1,20}$/), label, z.string().regex(/^#[a-f0-9]{6}$/i)])).min(1).max(16).optional(),
    page: z.string().trim().min(1).max(4096).optional(),
    actions: z.array(z.object({ command: commandName, label, slot: z.enum(['chat.toolbar','message.context','selection.toolbar']) }).strict()).min(1).max(8).optional(),
    forms: z.array(pluginFormSchema).min(1).max(4).optional(),
    surfaces: z.array(clientSurfaceSchema).min(1).max(4).optional(),
    context: z.array(z.enum(['conversations'])).min(1).max(1).optional(),
  }).strict().optional(),
  server: z.object({ program: z.string().min(1).max(24576).optional(), guard: z.literal(true).optional(), maxLength: z.number().int().positive().max(4096).optional(),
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
export type Installation = { bundle: Bundle; enabled: boolean; policy: Policy; reason: string; previous?: Bundle; preinstalled?: boolean; packageHash?: string; previousHash?: string; storageReady?: boolean; missingTables?: string[]; pendingFields?: number };
export type Registry = { revision: number; items: Installation[] };
export type PublicPlugin = Omit<Installation,'previous'> & { digest: string; hasServer: boolean; commands: PluginCommand[]; storageReady: boolean; missingTables: string[]; pendingFields: number };
export type PluginLog = { at: number; level: 'info'|'warning'|'error'; source: string; message: string };
export type Catalog = { revision: number; ready: boolean; items: PublicPlugin[] };
export type PluginSchemaAction = { table: string; sql: string };
export type PluginSchemaStatus = { pluginId:string; version:string; packageHash:string; targetId:string; ready: boolean; revision: number; digest: string; actions: PluginSchemaAction[]; blockers: string[]; applied?: number };
export const pluginCommandEnvelope = z.object({
  plugin_id: id, command: commandName, input: z.unknown(),
}).strict();
export type PluginCommandEnvelope = z.infer<typeof pluginCommandEnvelope>;
export const changeSchema = z.object({
  revision: z.number().int().nonnegative(), id, action: z.enum(['install','configure','remove','rollback']),
  bundle: manifestSchema.optional(), policy: policySchema, enabled: z.boolean(), reason: z.string().trim().max(200),
}).strict();
export type Change = z.infer<typeof changeSchema>;

export const ruleSchema = z.object({
  keyword: z.string().trim().min(1).max(64), match: z.enum(['exact','fuzzy']),
  sender: z.union([z.enum(['self','peer','all']),z.string().uuid()]), conversation: z.string().uuid().nullable(),
}).strict();
export type Rule = z.infer<typeof ruleSchema>;
const secret = z.string().min(10).max(128);
const selection = { conversation: z.string().uuid(), seqs: z.array(z.number().int().positive().safe()).min(1).max(100) };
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
  authenticatorSelection: { authenticatorAttachment: 'platform'; residentKey: 'discouraged'; userVerification: 'required' };
  excludeCredentials: { type: 'public-key'; id: string }[];
}
export interface PasskeyAssertionOptions {
  challenge: string; rpId: string; timeout: number; userVerification: 'required';
  allowCredentials: { type: 'public-key'; id: string }[];
}
export interface VeilPasskeySummary { id: string; createdAt: number; signCount: number }
export const veilCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }).strict(),
  z.object({ action: z.literal('setup'), secret }).strict(),
  z.object({ action: z.literal('settings'), secret }).strict(),
  z.object({ action: z.literal('configure'), secret, rules: z.array(ruleSchema).max(32), revision: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal('rotate'), secret, next: secret }).strict(),
  z.object({ action: z.literal('newRecovery'), secret }).strict(),
  z.object({ action: z.literal('recover'), recovery: z.string().regex(/^[a-f0-9]{32}$/), secret }).strict(),
  z.object({ action: z.literal('passkeyRegisterStart'), secret }).strict(),
  z.object({ action: z.literal('passkeyRegisterFinish'), credential: passkeyRegistrationSchema }).strict(),
  z.object({ action: z.literal('passkeyRemove'), secret, id: base64url(512) }).strict(),
  z.object({ action: z.literal('passkeyUnlockStart') }).strict(),
  z.object({ action: z.literal('passkeyReveal'), ...selection, credential: passkeyAssertionSchema }).strict(),
  z.object({ action: z.literal('passkeyRelease'), ...selection, credential: passkeyAssertionSchema }).strict(),
  z.object({ action: z.literal('scan'), secret, scope: z.union([z.literal('all'), z.string().uuid()]) }).strict(),
  z.object({ action: z.literal('lock'), ...selection }).strict(),
  z.object({ action: z.literal('reveal'), ...selection, secret }).strict(),
  z.object({ action: z.literal('release'), ...selection, secret }).strict(),
]);
export type VeilCommand = z.infer<typeof veilCommand>;
export interface VeilResult {
  configured: boolean;
  recoveryAvailable?: boolean;
  revision?: number;
  rules?: Rule[];
  rows?: { seq: number; text: string }[];
  recoveryCode?: string;
  passkeys?: VeilPasskeySummary[];
  passkeyRegistration?: PasskeyRegistrationOptions;
  passkeyAssertion?: PasskeyAssertionOptions;
  scanned?: number;
  locked?: number;
  limited?: boolean;
  changes?: { conversation: string; seqs: number[] }[];
}

export const protectionResultSchema=z.object({
  configured:z.boolean(),recoveryAvailable:z.boolean().optional(),
  revision:z.number().int().nonnegative().safe().optional(),rules:z.array(ruleSchema).max(32).optional(),
  rows:z.array(z.object({seq:z.number().int().positive().safe(),text:z.string()}).strict()).max(100).optional(),
  recoveryCode:z.string().regex(/^[a-f0-9]{32}$/).optional(),
  passkeys:z.array(z.object({id:base64url(512),createdAt:z.number().int().nonnegative().safe(),
    signCount:z.number().int().min(0).max(0xffffffff)}).strict()).max(16).optional(),
  // The bridge substitutes its own verified options and write receipts.
  passkeyRegistration:z.unknown().optional(),passkeyAssertion:z.unknown().optional(),
  scanned:z.number().int().min(0).max(1000).optional(),locked:z.number().int().min(0).max(1000).optional(),
  limited:z.boolean().optional(),changes:z.unknown().optional(),
}).strict();

export const protectionBindingSchema=z.object({
      lifetimeMs:z.number().int().min(5000).max(60000),
      labels:z.object({lock:z.string().min(1).max(40),release:z.string().min(1).max(40),reveal:z.string().min(1).max(40)}).strict(),
      description:z.string().min(1).max(300),
      defaultRule:z.object({keyword:z.literal(''),match:z.enum(['exact','fuzzy']),sender:z.enum(['all','self','peer']),conversation:z.null()}).strict(),
    }).strict();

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
