/*
 * Both runtimes use the same admission checks and dependency order. Package provenance only controls pinned identities and installation policy.
 */
import { changeSchema, manifestSchema, pluginHttpResponseSchema,
  type Bundle, type Change, type Registry, type Installation, type PluginCommand, type PluginHttpResponse } from '../shared/src/plugins.ts';
export type { Bundle, Change, Registry, Installation, Catalog, PublicPlugin, Policy, PluginLog } from '../shared/src/plugins.ts';

export interface AccentChoice {
  id: string;
  label: string;
  color: string;
  ramp?: Record<10|20|30|40|50|60|70|80|90|100|110|120|130|140|150|160,string>;
}

export interface ClientBindings {
  page?:string;
  appearance?: {
    title: string;
    hint: string;
    choices: AccentChoice[];
    initial: string;
    select?: (id: string) => string;
  };
  interactions?: import('../shared/src/plugins.ts').Interactions;
  bubble?: import('../shared/src/plugins.ts').BubbleBinding;
}
export const hostVersion = '1.1.0';
const interactionSlots=new Map<string,string>([['chat.toolbar','ui.chat.toolbar.v1'],['message.context','ui.message.menu.v1'],
  ['selection.toolbar','ui.selection.menu.v1'],['message.bubble','ui.message.bubble.v1']]);
export const servicePermissions = {
  'account.sealed.v1':'storage.sealed.v1',
  'credentials.argon2.v1':'auth.password.v1',
  'credentials.webauthn.v1':'auth.passkey.v1',
  'messages.selection.v1':'message.selection.v1',
  'messages.history.v1':'message.scan.v1',
  'messages.authorize.v1':'message.authorize.v1',
  'events.protection.v1':'events.protection.v1',
} as const;
export type Compatibility = 'compatible'|'undeclared'|'invalid-range'|'incompatible';

/** Declarative plugin tables share one namespace per plugin and never use a core table name. */
/** Physical tables for review and schema planning. Guest table operations see explicitly declared tables only. */
export function pluginStorageTables(bundle: Bundle): import('../shared/src/plugins.ts').StorageTable[] {
  const tables=bundle.storage?.tables ?? [];
  if (!bundle.storage?.buckets) return tables;
  return [...tables,{name:'cc_buckets',scope:'account',primary:['bucket'],columns:[
    {name:'bucket',type:'string',nullable:false},{name:'catalog',type:'blob',nullable:false},
    {name:'staging',type:'blob',nullable:true},
  ]}];
}

export function pluginTableName(pluginId: string, table: string) {
  const namespace = pluginId.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const full = 'plugin_' + namespace + '__' + table;
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(full)) throw Error('plugin_invalid');
  return full;
}

export function dependencyId(dependency: string | { id: string; version: string }) {
  return typeof dependency === 'string' ? dependency : dependency.id;
}

export function dependencySatisfied(dependency: string | { id: string; version: string }, version: string) {
  return typeof dependency === 'string' || compatibility(dependency.version, version) === 'compatible';
}

export function compareVersion(a: string, b: string) {
  const other = b.split('.');
  for (const [index, n] of a.split('.').entries()) {
    const delta = Number(n) - Number(other[index]);
    if (delta) return delta;
  }
  return 0;
}

export function compatibility(range?: string, host = hostVersion): Compatibility {
  if (range === undefined) return 'undeclared';
  const pattern = /^(\^|>=|<|=)?((?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5}))$/;
  const parts = range.split(' ').map(piece => pattern.exec(piece));
  if (!parts[0] || parts.length > 2 || parts.some(p => !p)
    || (parts.length === 2 && (parts[0][1] !== '>=' || parts[1]?.[1] !== '<' || compareVersion(parts[0][2]!, parts[1][2]!) >= 0))) return 'invalid-range';
  if (!/^\d+\.\d+\.\d+$/.test(host)) return 'incompatible';
  for (const match of parts) {
    const [,op,value] = match!;
    const delta = compareVersion(host, value!);
    const [major,minor,patch] = value!.split('.');
    const ceiling = Number(major) ? (Number(major)+1)+'.0.0' : Number(minor) ? '0.'+(Number(minor)+1)+'.0' : '0.0.'+(Number(patch)+1);
    if (!(op === '^' ? delta >= 0 && compareVersion(host, ceiling) < 0 : op === '>=' ? delta >= 0 : op === '<' ? delta < 0 : delta === 0)) return 'incompatible';
  }
  return 'compatible';
}

export function parseBundle(input: unknown, shipped = false): Bundle {
  return validateFor(input,shipped,{client:hostVersion,server:hostVersion});
}

type HostProfile={client:string;server:string};
export function compatibilityReport(bundle:Bundle, profiles:HostProfile[]=[
  {client:'1.0.0',server:'1.0.0'},{client:hostVersion,server:hostVersion},{client:'1.2.0',server:'1.2.0'},
  {client:'2.0.0',server:hostVersion},{client:hostVersion,server:'2.0.0'},
]){
  const results=profiles.map(profile=>{
    const sides={client:bundle.client?compatibility(bundle.engines.client,profile.client):null,
      server:bundle.server?compatibility(bundle.engines.server,profile.server):null};
    try {
      validateFor(bundle,false,profile);
      return {profile,sides,accepted:true};
    }catch(error){
      if(!(error instanceof Error)||error.message!=='plugin_incompatible')throw error;
      return {profile,sides,accepted:false};
    }
  });
  return {id:bundle.id,version:bundle.version,loader:hostVersion,api:bundle.apiVersion,scope:'manifest-contract',results};
}

function validateFor(input:unknown,shipped:boolean,profile:HostProfile):Bundle {
  const b = manifestSchema.parse(input);
  const { client, server } = b;
  if ((!shipped && b.id.startsWith('closechat.')) || (!client && !server)) throw Error('plugin_invalid');
  if(client?.optionalSlots && (new Set(client.optionalSlots).size!==client.optionalSlots.length ||
      client.optionalSlots.length>=client.slots.length || client.optionalSlots.some(slot=>!client.slots.includes(slot))))throw Error('plugin_invalid');
  const required = new Set<string>(), optional = new Set<string>();
  for (const [list, seen] of [[b.requires, required], [b.optional, optional]] as const) {
    for (const dependency of list) {
      const name = dependencyId(dependency);
      if (seen.has(name) || name === b.id) throw Error('plugin_invalid');
      seen.add(name);
      if (typeof dependency !== 'string') {
        const state = compatibility(dependency.version, '1.0.0');
        if (state === 'invalid-range' || state === 'undeclared') throw Error('plugin_invalid');
      }
    }
  }
  for (const name of required) if (optional.has(name)) throw Error('plugin_invalid');
  const expected = new Set<string>();
  const slots = new Set<string>();
  if (client?.slots.includes('message.bubble')) {
    if (!client.program) throw Error('plugin_invalid');
    slots.add('message.bubble'); expected.add('ui.message.bubble.v1');
  }
  if (client?.blurPreference && !server?.guard) throw Error('plugin_invalid');
  if (client?.text && !client.interactions) throw Error('plugin_invalid');
  if (client?.interactions) {
    if (!client.program || !client.slots.some(slot=>interactionSlots.has(slot))) throw Error('plugin_invalid');
    expected.add('ui.interaction.v1');
    if (client.text) expected.add('message.text.v1');
    for (const slot of client.slots) {
      const perm=interactionSlots.get(slot);
      if (perm) {slots.add(slot);expected.add(perm);}
    }
  }
  if(client?.motion && !client.feedback)throw Error('plugin_invalid');
  if (client?.feedback) {
    if (!server?.guard || !slots.has('message.bubble')) throw Error('plugin_invalid');
    expected.add('ui.feedback.v1');
  }
  if (client?.colors) {
    if (!client.program) throw Error('plugin_invalid');
    if (new Set(client.colors.map(c => c[0])).size !== client.colors.length) throw Error('plugin_invalid');
    expected.add('theme.palette.v1'); slots.add('appearance.accent');
  }
  if (client?.view) {
    if (!client.program) throw Error('plugin_invalid');
    expected.add('ui.view.v1'); expected.add('settings.page.v1'); slots.add('settings.page');
  }
  if (client?.context?.length) {
    if (!client.view && !client.surfaces?.length) throw Error('plugin_invalid');
    if (client.context.includes('conversations')) expected.add('client.conversations.v1');
  }
  if (client?.page) { expected.add('settings.page.v1'); slots.add('settings.page'); }
  if (client?.forms?.length) { expected.add('settings.page.v1'); slots.add('settings.page'); }
  if(client?.tokens){
    if(!client.surfaces?.length)throw Error('plugin_invalid');
    expected.add('theme.tokens.v1');
  }
  if (client?.surfaces?.length) {
    expected.add('ui.surface.v1');
    const ids = new Set<string>();
    for (const surface of client.surfaces) {
      if (ids.has(surface.id) || !surface.entry || !surface.html || !client.slots.includes(surface.slot)) throw Error('plugin_invalid');
      if (surface.pages && surface.slot === 'appearance.accent') throw Error('plugin_invalid');
      ids.add(surface.id);
      if (surface.slot === 'appearance.accent') {
        if (!client.colors && !client.program) throw Error('plugin_invalid');
        expected.add('theme.palette.v1');
      }
      if (surface.slot === 'settings.page') expected.add('settings.page.v1');
      slots.add(surface.slot);
    }
  }
  if (client) {
    const actions = client.actions ?? [];
    const actionSlots = new Set<string>();
    if (actions.length) {
      if (!server?.program || !server.commands?.length) throw Error('plugin_invalid');
      const commands = new Set(server.commands.map(command => command.name));
      const seen = new Set<string>();
      for (const action of actions) {
        const key = action.slot + ':' + action.command;
        if (!commands.has(action.command) || !client.slots.includes(action.slot) || seen.has(key)) throw Error('plugin_invalid');
        seen.add(key);
        actionSlots.add(action.slot);
        slots.add(action.slot);
      }
      expected.add('ui.action.v1');
    }
    const entrySlots = client.slots.filter(slot => ['chat.toolbar','message.context','selection.toolbar'].includes(slot)
      && !actionSlots.has(slot));
    if (entrySlots.length && !client.interactions) {
      if (!client.page) throw Error('plugin_invalid');
      expected.add('ui.shortcut.v1');
      for (const slot of entrySlots) slots.add(slot);
    }
  }
  if (server?.validateSend && !server.guard) throw Error('plugin_invalid');
  if (server?.program && (!server.guard || server.validateSend)) expected.add('message.validate.v1');
  if (server?.maxLength) expected.add('message.limit.v1');
  if (server?.commands) {
    if (!server.program) throw Error('plugin_invalid');
    const names = new Set<string>();
    for (const command of server.commands) {
      if (names.has(command.name)) throw Error('plugin_invalid');
      names.add(command.name);
    }
    expected.add('server.command.v1');
  }
  if (server?.hooks) {
    if (!server.program || new Set(server.hooks).size !== server.hooks.length) throw Error('plugin_invalid');
    if (server.hooks.includes('message.beforeSend')) expected.add('message.before_send.v1');
    if (server.hooks.includes('message.afterSend')) expected.add('message.after_send.v1');
  }
  if (server?.provides?.length) {
    if (!server.program || !server.commands?.length) throw Error('plugin_invalid');
    const commands = new Set(server.commands.map(command => command.name));
    const seen = new Set<string>();
    for (const item of server.provides) {
      if (seen.has(item.service) || !commands.has(item.command)) throw Error('plugin_invalid');
      seen.add(item.service);
    }
    expected.add('server.rpc.provide.v1');
  }
  if (server?.uses?.length) {
    if (!server.program || !server.commands?.length) throw Error('plugin_invalid');
    const dependencies = new Set([...b.requires, ...b.optional].map(dependency => dependencyId(dependency)));
    const seen = new Set<string>();
    for (const item of server.uses) {
      const key = item.plugin + ':' + item.service;
      const range = compatibility(item.version, '1.0.0');
      if (item.plugin === b.id || !dependencies.has(item.plugin) || seen.has(key) || range === 'invalid-range' || range === 'undeclared') throw Error('plugin_invalid');
      seen.add(key);
    }
    expected.add('server.rpc.v1');
  }
  if (server?.routes?.length) {
    if (!server.program) throw Error('plugin_invalid');
    const commands = new Set(server.commands?.map(command => command.name) ?? []);
    const seen = new Set<string>();
    let hasPublic = false;
    for (const route of server.routes) {
      const key = route.method + ' ' + route.path;
      if (!commands.has(route.command) || seen.has(key)) throw Error('plugin_invalid');
      seen.add(key);
      if (route.auth === 'public') hasPublic = true;
    }
    expected.add('http.route.v1');
    if (hasPublic) expected.add('http.public.v1');
  }
  if (server?.tasks?.length) {
    if (!server.program) throw Error('plugin_invalid');
    const commands = new Set(server.commands?.map(command => command.name) ?? []);
    const names = new Set<string>();
    for (const task of server.tasks) {
      if (names.has(task.name) || !commands.has(task.command)) throw Error('plugin_invalid');
      names.add(task.name);
    }
    expected.add('server.task.v1');
  }
  if (server?.network?.length) {
    if (!server.program || !server.commands?.length) throw Error('plugin_invalid');
    const origins = new Set<string>();
    for (const value of server.network) {
      let url: URL;
      try { url = new URL(value); } catch { throw Error('plugin_invalid'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
        || origins.has(url.origin)) throw Error('plugin_invalid');
      origins.add(url.origin);
    }
    expected.add('network.fetch.v1');
  }
  if (client?.forms?.length) {
    if (!server?.program || !server.commands?.length) throw Error('plugin_invalid');
    const commands = new Set(server.commands.map(command => command.name));
    validateForms(client.forms, commands);
  }
  if (b.storage) {
    const { kv, data, tables, buckets } = b.storage;
    if (buckets) {
      if(buckets.some(bucket=>bucket.maxObjectBytes&&bucket.maxObjectBytes>bucket.quotaBytes))throw Error('plugin_invalid');
      if (!server?.commands?.length || new Set(buckets.map(bucket=>bucket.name)).size!==buckets.length)
        throw Error('plugin_invalid');
      pluginTableName(b.id,'cc_buckets');
      expected.add('storage.objects.v1'); expected.add('storage.schema.v1');
    }
    if (!buckets && !kv && !data && !tables?.length) throw Error('plugin_invalid');
    if (data && !tables?.length) throw Error('plugin_invalid');
    if (kv) expected.add('storage.kv.v1');
    if (data) expected.add('storage.data.v1');
    if (tables?.length) {
      expected.add('storage.schema.v1');
      const tableNames = new Set<string>();
      for (const table of tables) {
        if (table.name==='cc_buckets' || tableNames.has(table.name)) throw Error('plugin_invalid');
        tableNames.add(table.name);
        pluginTableName(b.id, table.name);
        const columns = new Set<string>();
        for (const column of table.columns) {
          if (columns.has(column.name) || column.name === 'plugin_account_id') throw Error('plugin_invalid');
          columns.add(column.name);
        }
        if (table.columns.length > 24 || table.primary.some(name => !columns.has(name))) throw Error('plugin_invalid');
        if (table.primary.some(name => table.columns.find(column => column.name === name)?.nullable !== false)) throw Error('plugin_invalid');
        const indexes = new Set<string>();
        for (const index of table.indexes ?? []) {
          if (indexes.has(index.name) || index.name === 'PRIMARY' || index.columns.some(name => !columns.has(name))) throw Error('plugin_invalid');
          indexes.add(index.name);
        }
      }
    }
  }
  if (server?.guard) {
    const contract = b.access;
    if (!server.program || !contract || !b.services || new Set(b.services).size !== b.services.length) throw Error('plugin_invalid');
    const names = new Set(server.commands?.map(item=>item.name));
    const reserved = new Set(['secret','action','begin','ticket','display','credential','verified','authorized','conversation','seqs','seq','whole','cursor','scope','operation','choice','confirmed']);
    const keys = [contract.passwordField,contract.alternateField,contract.credentialsField].filter(Boolean);
    const count=(kind:string)=>contract.operations.filter(op=>op.kind===kind).length;
    const authorizes=b.services.includes('messages.authorize.v1');
    if (!!contract.effects!==authorizes || count('review')!==Number(authorizes) || count('authorize')!==Number(authorizes)
      || count('authorizeKey')!==count('authorizeChallenge') || count('authorizeKey')>Number(authorizes))
      throw Error('plugin_invalid');
    const starts=contract.operations.filter(op=>op.kind==='openChallenge');
    const finishes=contract.operations.filter(op=>op.kind==='openKey');
    if (starts.length!==finishes.length || starts.length>1 || [...starts,...finishes].some(op=>op.fields)
      || contract.operations.filter(op=>op.kind==='open').length>1 || keys.includes('owner') ||
        new Set(keys).size !== keys.length || (contract.alternateInput && reserved.has(contract.alternateInput))) throw Error('plugin_invalid');
    for (const op of contract.operations) {
      const outputs=op.outputs??[];
      if ((op.kind==='review'||op.kind.startsWith('authorize')) && (op.fields||outputs.length)) throw Error('plugin_invalid');
      if (new Set(outputs).size!==outputs.length || outputs.some(key=>['permit','review','decision','prompt','activeView','grant','display','marked','cursor','changes','passkeyRegistration','passkeyAssertion'].includes(key)))
        throw Error('plugin_invalid');
      if (names.has(op.name) || Object.keys(op.fields??{}).length>16 ||
          Object.keys(op.fields??{}).some(field=>reserved.has(field)||field===contract.alternateInput)) throw Error('plugin_invalid');
      names.add(op.name);
      if (op.kind==='alternate' && !(contract.alternateField && contract.alternateInput)) throw Error('plugin_invalid');
      if (op.kind==='scan' && !b.services.includes('messages.history.v1')) throw Error('plugin_invalid');
      if (['authorizeChallenge','authorizeKey','openChallenge','openKey','challenge','enroll','attest','viewKey','releaseKey'].includes(op.kind)
        && !(contract.credentialsField && b.services.includes('credentials.webauthn.v1'))) throw Error('plugin_invalid');
      if (!['review','authorizeKey','authorizeChallenge','status','openChallenge','openKey','challenge','attest','viewKey','releaseKey','mark'].includes(op.kind)
        && !b.services.includes('credentials.argon2.v1')) throw Error('plugin_invalid');
    }
    if(contract.nativeCollection&&(!contract.collection||!b.client?.context?.includes('conversations')))throw Error('plugin_invalid');
    if(contract.collection){
      if(!b.services.includes('messages.selection.v1')||!contract.operations.some(op=>op.kind==='view'))throw Error('plugin_invalid');
      expected.add('message.collection.v1');
    }
    if(contract.activeView)expected.add('message.active.v1');
    const settings = b.storage?.tables?.find(table => table.name === contract.table);
    const column = (name: string, type: string) => settings?.columns.some(item => item.name === name && item.type === type && item.nullable === false);
    if (!settings || settings.columns.length!==3 || settings.scope === 'global' || !column('slot', 'string') || !column('settings', 'blob') || !column('revision', 'integer')
      || settings.primary.length !== 1 || settings.primary[0] !== 'slot') throw Error('plugin_invalid');
    for (const service of b.services) expected.add(servicePermissions[service]);
    for (const required of ['account.sealed.v1','messages.selection.v1','events.protection.v1'] as const) {
      if (!b.services.includes(required)) throw Error('plugin_invalid');
    }
    expected.add('message.protect.v1'); expected.add('message.observe.v1');
    if(client?.slots.includes('message.badge')){
      if(!client.program)throw Error('plugin_invalid');
      slots.add('message.badge');expected.add('ui.message.badge.v1');
    }
  } else if (b.services || b.access) throw Error('plugin_invalid');
  if (server && !server.guard && !server.maxLength && !server.program) throw Error('plugin_invalid');
  for (const [actual, wanted] of [[b.permissions,expected],[client?.slots ?? [],slots]] as const) {
    if (actual.length !== wanted.size || new Set(actual).size !== wanted.size || actual.some(x => !wanted.has(x))) throw Error('plugin_invalid');
  }
  for (const side of ['server','client'] as const) {
    if (!b[side]) continue;
    const state = compatibility(b.engines[side],profile[side]);
    if (state === 'incompatible' || state === 'invalid-range') throw Error('plugin_incompatible');
  }
  if (client && !b.platforms.includes('web')) throw Error('plugin_platform');
  return b;
}

function validateForms(forms: NonNullable<Bundle['client']>['forms'], commands: ReadonlySet<string>) {
  if (!forms) return;
  const formNames = new Set<string>();
  for (const form of forms) {
    if (formNames.has(form.id) || !commands.has(form.action) || (form.load && !commands.has(form.load))) throw Error('plugin_invalid');
    formNames.add(form.id);
    const fieldNames = new Set<string>();
    for (const field of form.fields) {
      if (fieldNames.has(field.name)) throw Error('plugin_invalid');
      fieldNames.add(field.name);
      if (field.type === 'select') {
        if (!field.options?.length || new Set(field.options.map(option => option.value)).size !== field.options.length) throw Error('plugin_invalid');
      } else if (field.options) throw Error('plugin_invalid');
      if (field.maxLength !== undefined && field.type !== 'text' && field.type !== 'textarea') throw Error('plugin_invalid');
    }
  }
}

/**
 * The public catalog carries client programs and declarative contributions but no
 * server program. The browser validates what it will render against the command
 * names published beside the bundle; the admin process remains the authority for
 * the full server manifest.
 */
export function parsePublicBundle(input: unknown, commands: readonly PluginCommand[]): Bundle {
  const b = manifestSchema.parse(input);
  const client = b.client;
  if (b.server || !client || Boolean(b.storage?.buckets)!==b.permissions.includes('storage.objects.v1') || (b.storage?.buckets && (!commands.length || !b.permissions.includes('storage.schema.v1')))) throw Error('plugin_invalid');
  if(Boolean(client.tokens)!==b.permissions.includes('theme.tokens.v1')||(client.tokens&&!client.surfaces?.length))throw Error('plugin_invalid');
  if (b.permissions.includes('message.protect.v1')) {
    // Public catalog omits private hooks, routes and network destinations.
    const privatePermissions = new Set(['message.before_send.v1','message.after_send.v1','http.route.v1','http.public.v1',
      'server.task.v1','server.rpc.v1','server.rpc.provide.v1','network.fetch.v1','message.limit.v1']);
    parseBundle({...b,permissions:b.permissions.filter(p=>!privatePermissions.has(p)),
      server:{guard:true,program:'public',...(b.permissions.includes('message.validate.v1')?{validateSend:true}:{}),...(commands.length?{commands:[...commands]}:{})}},true);
    return b;
  }
  if(client.blurPreference || Boolean(client.interactions)!==b.permissions.includes('ui.interaction.v1')
    || Boolean(client.text)!==b.permissions.includes('message.text.v1') || (client.text&&!client.interactions)
    || (client.interactions && (!client.program || !client.slots.some(slot=>interactionSlots.has(slot)))))throw Error('plugin_invalid');
  for(const [slot,permission] of interactionSlots) {
    if(slot==='message.bubble')continue;
    if(Boolean(client.interactions&&client.slots.some(s=>s===slot))!==b.permissions.some(p=>p===permission))throw Error('plugin_invalid');
  }
  if (client.motion || client.feedback || b.permissions.includes('ui.feedback.v1') || client.slots.includes('message.badge')
    || client.slots.includes('message.bubble') !== b.permissions.includes('ui.message.bubble.v1')
    || (client.slots.includes('message.bubble') && !client.program)) throw Error('plugin_invalid');
  if (b.services || b.access || Boolean(client.view)!==b.permissions.includes('ui.view.v1')
    || (client.view && (!client.program || !client.slots.includes('settings.page') || !b.permissions.includes('settings.page.v1')))) throw Error('plugin_invalid');
  if (Boolean(client.context?.includes('conversations')) !== b.permissions.includes('client.conversations.v1')
    || (client.context?.length && !client.view && !client.surfaces?.length)) throw Error('plugin_invalid');
  const names = new Set(commands.map(command => command.name));
  if (client.colors && !client.program) throw Error('plugin_invalid');
  if (Boolean(b.permissions.includes('ui.surface.v1')) !== Boolean(client.surfaces?.length)) throw Error('plugin_invalid');
  if (client.surfaces?.length) {
    const ids = new Set<string>();
    for (const surface of client.surfaces) {
      if (ids.has(surface.id) || !surface.entry || !surface.html || !client.slots.includes(surface.slot)) throw Error('plugin_invalid');
      if (surface.pages && surface.slot === 'appearance.accent') throw Error('plugin_invalid');
      ids.add(surface.id);
      if (surface.slot === 'appearance.accent') {
        if (!b.permissions.includes('theme.palette.v1') || (!client.colors && !client.program)) throw Error('plugin_invalid');
      }
      if (surface.slot === 'settings.page' && !b.permissions.includes('settings.page.v1')) throw Error('plugin_invalid');
    }
  }
  if (client.slots.includes('primary.navigation') && !client.surfaces?.some(surface => surface.slot === 'primary.navigation')) throw Error('plugin_invalid');
  if (client.page || client.forms?.length) {
    if (!b.permissions.includes('settings.page.v1') || !client.slots.includes('settings.page')) throw Error('plugin_invalid');
  }
  if (client.actions?.length) {
    if (!b.permissions.includes('ui.action.v1')) throw Error('plugin_invalid');
    const seen = new Set<string>();
    for (const action of client.actions) {
      const key = action.slot + ':' + action.command;
      if (!names.has(action.command) || !client.slots.includes(action.slot) || seen.has(key)) throw Error('plugin_invalid');
      seen.add(key);
    }
  }
  if (client.forms?.length) {
    if (!b.permissions.includes('server.command.v1')) throw Error('plugin_invalid');
    validateForms(client.forms, names);
  }
  const actionSlots = new Set<string>((client.actions ?? []).map(action => action.slot));
  const entries = client.slots.filter(slot => ['chat.toolbar','message.context','selection.toolbar'].includes(slot) && !actionSlots.has(slot));
  if (entries.length && !client.interactions && (!client.page || !b.permissions.includes('ui.shortcut.v1'))) throw Error('plugin_invalid');
  const state = compatibility(b.engines.client);
  if (state === 'incompatible' || state === 'invalid-range') throw Error('plugin_incompatible');
  if (!b.platforms.includes('web')) throw Error('plugin_platform');
  return b;
}

/** Resolves one declared server route; method and path must match exactly. */
export function findPluginRoute(bundle: Bundle, method: string, path: string) {
  return bundle.server?.routes?.find(route => route.method === method && route.path === path);
}

/** Validates the bounded HTTP response a route command returns to the host. */
export function validatePluginHttpResponse(output: unknown): PluginHttpResponse {
  const parsed = pluginHttpResponseSchema.safeParse(output);
  if (!parsed.success) throw Error('plugin_response');
  const response = parsed.data;
  const contentType = response.contentType ?? 'application/json';
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
  if (response.status === 204) {
    if (response.body !== undefined) throw Error('plugin_response');
    return { status: 204, body: null, contentType };
  }
  if (contentType === 'text/plain') {
    const text = response.body === undefined ? '' : response.body;
    if (typeof text !== 'string' || bytes(text) > 16384) throw Error('plugin_response');
    return { status: response.status, body: text, contentType };
  }
  const body = response.body ?? null;
  const serialized = JSON.stringify(body);
  if (serialized === undefined || bytes(serialized) > 16384) throw Error('plugin_response');
  return { status: response.status, body, contentType };
}

export function resolveGraph(bundles: Bundle[]) {
  const all = new Map(bundles.map(b => [b.id,b]));
  if (all.size !== bundles.length || bundles.length > 64) throw Error('plugin_conflict');
  const sorted: Bundle[] = [], visiting = new Set<string>(), done = new Set<string>();
  function visit(b: Bundle) {
    if (done.has(b.id)) return;
    if (visiting.has(b.id)) throw Error('plugin_cycle');
    visiting.add(b.id);
    for (const dep of b.requires) {
      const dependency = all.get(dependencyId(dep));
      if (!dependency) throw Error('plugin_dependency');
      if (!dependencySatisfied(dep, dependency.version)) throw Error('plugin_incompatible');
      visit(dependency);
    }
    for (const dep of b.optional) {
      const dependency = all.get(dependencyId(dep));
      if (dependency && !dependencySatisfied(dep, dependency.version)) throw Error('plugin_incompatible');
    }
    visiting.delete(b.id); done.add(b.id); sorted.push(b);
  }
  for (const b of bundles) visit(b);
  return sorted;
}

export function initialRegistry(bundles: Bundle[]): Registry {
  return { revision: 0, items: bundles.map(bundle => ({
    bundle, preinstalled:true, enabled: Boolean(bundle.server?.guard), policy: 'recommended', reason: '',
  })) };
}

/** An in-place upgrade cannot reinterpret an existing column or orphan an account namespace.
 * A rollback can leave additive columns in place only if old inserts remain valid. */
export function storageChanges(before:Bundle,after:Bundle){
  const blockers:string[]=[];
  const tables=pluginStorageTables(after);
  for(const old of pluginStorageTables(before)){
    const current=tables.find(t=>t.name===old.name);
    if(!current){blockers.push(old.name);continue;}
    if((current.scope??'account')!==(old.scope??'account')||canonical(current.primary)!==canonical(old.primary))
      blockers.push(old.name);
    for(const col of old.columns){
      const next=current.columns.find(c=>c.name===col.name);
      if(!next||next.nullable!==col.nullable||next.type!==col.type)blockers.push(old.name+'.'+col.name);
    }
    for(const col of current.columns)if(!col.nullable&&!old.columns.some(c=>c.name===col.name))blockers.push(old.name+'.'+col.name);
    for(const index of old.indexes??[]){
      const next=current.indexes?.find(i=>i.name===index.name);
      if(!next||canonical(next)!==canonical(index))blockers.push(old.name+'.'+index.name);
    }
  }
  for(const bucket of before.storage?.buckets??[]){
    const next=after.storage?.buckets?.find(b=>b.name===bucket.name);
    if(!next||next.quotaBytes<bucket.quotaBytes||(next.maxObjectBytes??1048576)<(bucket.maxObjectBytes??1048576))
      blockers.push(bucket.name);
  }
  return blockers;
}

export function applyChange(registry: Registry, request: Change, shipped: Bundle[]): Registry {
  const c = changeSchema.parse(request);
  if (c.revision !== registry.revision) throw Error('plugin_stale');
  const old = registry.items.find(i => i.bundle.id === c.id);
  const fixed = shipped.some(b => b.id === c.id);
  if ((!old && c.action !== 'install') || (fixed && c.action !== 'configure')) throw Error('plugin_conflict');
  const items = registry.items.filter(i => i !== old);
  if (c.action !== 'remove') {
    const next = c.action === 'install' ? parseBundle(c.bundle) : c.action === 'rollback' ? old?.previous : old?.bundle;
    if (!next || next.id !== c.id || (c.action === 'install' && old && compareVersion(next.version,old.bundle.version) <= 0)) throw Error('plugin_conflict');
    if (next.client && ['required','forbidden'].includes(c.policy) && !c.reason) throw Error('plugin_reason');
    if(c.action==='install'&&old&&storageChanges(old.bundle,next).length)throw Error('plugin_schema_review');
    if(c.action==='install'&&old?.previous?.version===next.version&&canonical(old.previous)!==canonical(next))throw Error('plugin_conflict');
    const previous = c.action === 'configure' ? old?.previous : old?.bundle;
    const distribution=c.distribution??old?.distribution;
    if(c.distribution&&(!next.client || c.distribution.prompt<(old?.distribution?.prompt??0)))throw Error('plugin_invalid');
    const item: Installation = { bundle: next,...(next.client&&distribution?{distribution}:{}), ...(fixed ? {preinstalled:true} : {}), enabled: c.enabled, policy: c.policy, reason: c.reason, ...(previous ? { previous } : {}) };
    items.push(item);
  }
  if (items.filter(i=>i.enabled && i.bundle.server?.program).length>4) throw Error('plugin_capacity');
  resolveGraph(items.map(i => i.bundle));
  resolveGraph(items.filter(i => i.enabled).map(i => i.bundle));
  return { items, revision: registry.revision + 1 };
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, v]) => JSON.stringify(key) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value);
}

export async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
}

// Existing action tickets bind a binary 16-byte target. Bind every field, including the reviewed revision
export async function ticketTarget(change: Change) {
  return (await digest(change)).slice(0,32).replace(/^(........)(....)(....)(....)(.*)$/, '$1-$2-$3-$4-$5');
}
