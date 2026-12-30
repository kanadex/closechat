/*
 * Friend graph, conversation bootstrap, history paging and read state.
 * Routes answer only for the authenticated account; friendship state is the authority
 * for whether a conversation may accept new messages. Friend changes are pushed to the
 * peer's live devices and recovered from the sync snapshot after a reconnect.
 */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { directoryCommand, friendCommand, optionPatch, type FriendAction } from '@closechat/shared/profile';
import { DirectoryError, profilePrivacy } from './clct.notices.ts';
import { liveRequest } from './directory.ts';
import { readCalendar, recordDelta } from './activity/persistence.ts';
import type { MySqlChatStore } from './mysql-store.ts';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { normalizeUsername, parseAvatarDataUrl, projectExactDiscovery, projectProfile, updateProfile, type ProfileRecord } from '@closechat/shared/profile';
import { forwardItemBody } from '@closechat/shared/forward';
import type { ConversationState, DeviceCiphertext, FriendState, MessageContent, Presence, ServerFrame } from '@closechat/shared/protocol';
import { readHistoryWindow, resolveHistoryQuery, type MessageStore, type StoredConversationState, type StoredMessage } from '@closechat/shared/chat-store';
import { parseSearchCommand } from './search/matching.ts';
import { SearchRequestError } from './search/cloud-search.ts';
import {listDevices,terminateDevice,type DeviceStatus} from './devices.ts';
import { projectConversation, projectMessageContent, sealValue } from '@closechat/shared/projection';
import { EP } from '@closechat/shared/endpoints';
import { pluginCommandEnvelope,pluginProfileSchema,pluginResourceSchema } from '@closechat/shared/plugins';

export interface SocialEvents {
  toAccount(accountId: string, frame: ServerFrame): void;
  toAccountDevices(accountId: string, project: (deviceId: string) => Promise<ServerFrame>): Promise<void>;
  publishMessage(message: StoredMessage): Promise<void>;
}

export interface SocialDeps {
  stickerSettingAvailable?: boolean;
  pool: Pool;
  store: MessageStore & Pick<MySqlChatStore, 'hasMessageExtension' | 'appendSystem'> & Partial<Pick<MySqlChatStore, 'search' | 'openFromDevice' | 'plugins' | 'directory' | 'options'>>;
  passkeyOrigins?:readonly string[] | undefined;
  pluginOperationLimit?: (address: string, account: string, passkey?: boolean) => Promise<boolean>;
  pluginTraffic?: (address:string,account:string,traffic:boolean|'collection')=>Promise<boolean>;
  deviceStatus?:DeviceStatus;
  directoryChange?: (account: string) => Promise<void>;
  deviceChange?:(account:string)=>Promise<void>;
  presenceChanged?: (account: string) => Promise<void>;
  pluginLimit?: (address: string, account: string, packet: string) => Promise<boolean>;
  searchLimit?: (address: string, account: string) => Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
  lookupLimit?: (remoteAddress: string, username: string) => Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
  /** Daily rename budget; undefined disables renaming rather than allowing it unpoliced. */
  renameLimit?: (accountId: string, consume: boolean) => Promise<{ allowed: boolean; remaining: number }>;
  sealForDevice: (deviceId: string, plaintext: Buffer) => Promise<string>;
  projectAvatar: (avatar: string | null, deviceId: string) => Promise<DeviceCiphertext | null>;
  history: (messages: StoredMessage[], deviceId: string, known: ReadonlySet<string> | undefined, inlineStickers: boolean) =>
    Promise<Array<{ seq: number; ciphertext: string; sender: string; at: number; anchor_seq?: number; cache_tag?: string }>>;
  presence: (accountIds: readonly string[]) => Promise<Record<string, Presence>>;
  events: SocialEvents;
}

type Friendship = 'none' | 'pending_out' | 'pending_in' | 'accepted';

const HISTORY_PAGE = 50;

function profileFromRow(row: Record<string, any>): ProfileRecord {
  const parsed = row.avatar_base64 ? parseAvatarDataUrl(row.avatar_base64) : { ok: true as const, avatar: null };
  return { accountId: row.account_id, username: row.username, nickname: row.nickname, bio: row.bio ?? '',
    joinedAt: new Date(Number(row.joined_at_ms)).toISOString(), avatar: parsed.ok ? parsed.avatar : null, privacy: profilePrivacy(row) };
}

async function normalizeAvatar(input: unknown): Promise<{ ok: true; avatar: string | null } | { ok: false; error: string }> {
  if (input === null || input === '') return { ok: true, avatar: null };
  const parsed = parseAvatarDataUrl(input);
  if (!parsed.ok || !parsed.avatar || typeof input !== 'string') return { ok: false, error: 'invalid_avatar' };
  const bytes = Buffer.from(input.slice(input.indexOf(',') + 1), 'base64');
  if (bytes.length > 512 * 1024) return { ok: false, error: 'avatar_too_large' };
  try {
    const image = sharp(bytes, { limitInputPixels: 2_000_000, failOn: 'error' });
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height || metadata.width * metadata.height > 2_000_000 || !['png', 'jpeg', 'webp'].includes(metadata.format ?? '')) return { ok: false, error: 'invalid_avatar' };
    const output = await image.rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
    return { ok: true, avatar: 'data:image/webp;base64,' + output.toString('base64') };
  } catch { return { ok: false, error: 'invalid_avatar' }; }
}

async function friendship(pool: Pool, accountId: string, peerId: string): Promise<Friendship> {
  const [rows] = await pool.execute(
    `SELECT f.status, BIN_TO_UUID(f.requested_by) AS requested_by FROM friends f
      WHERE f.account_id=UUID_TO_BIN(?) AND f.friend_id=UUID_TO_BIN(?) AND (f.status='accepted' OR ${liveRequest})`,
    [accountId, peerId],
  );
  const row = (rows as Array<{ status: string; requested_by: string }>)[0];
  if (!row) return 'none';
  if (row.status === 'accepted') return 'accepted';
  if (row.status === 'removed') return 'none';
  return row.requested_by === accountId ? 'pending_out' : 'pending_in';
}

async function findByUsername(pool: Pool, username: string) {
  const [rows] = await pool.execute(
    'SELECT BIN_TO_UUID(account_id) AS account_id, username, nickname, bio, joined_at, UNIX_TIMESTAMP(joined_at) * 1000 AS joined_at_ms, avatar_base64, profile_visibility, nickname_visibility, bio_visibility, joined_at_visibility, searchable, shares_presence FROM users WHERE username = ? COLLATE ascii_general_ci AND status = \'active\' LIMIT 1',
    [username],
  );
  return (rows as Array<Record<string, any>>)[0];
}

const pageLimit = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, HISTORY_PAGE) : HISTORY_PAGE;
};
const sequenceArg = (value: unknown): number | undefined => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
};

async function admitProfileRead(ctx: any, deps: SocialDeps, username: string): Promise<boolean> {
  try {
    if (!deps.lookupLimit) throw new Error('missing limiter');
    const budget = await deps.lookupLimit(ctx.request.ip, username.toLowerCase());
    if (budget.allowed) return true;
    ctx.set('retry-after', String(budget.retryAfterSeconds ?? 60));
    ctx.status = 429;
    ctx.body = { code: 'rate_limited', message: '访问过于频繁，请稍后再试', data: null, request_id: ctx.state.requestId };
  } catch {
    ctx.set('cache-control', 'no-store');
    ctx.status = 503;
    ctx.body = { code: 'admission_unavailable', message: '资料服务暂不可用', data: null, request_id: ctx.state.requestId };
  }
  return false;
}

export async function handleProfileRead(ctx: any, deps: SocialDeps, reader: { sub: string; deviceId: string } | null, username: string): Promise<void> {
  const viewerId = reader?.sub ?? null;
  const name = normalizeUsername(username);
  if (name && !await admitProfileRead(ctx, deps, name)) return;
  const row = name ? await findByUsername(deps.pool, name) : null;
  const relation = row && viewerId && viewerId !== row.account_id ? await friendship(deps.pool, viewerId, row.account_id) : 'none';
  const relationship = !viewerId ? 'guest' : row?.account_id === viewerId ? 'self'
    : relation === 'accepted' ? 'friend' : relation === 'none' ? 'available' : relation;
  const viewer = viewerId ? { accountId: viewerId, friendship: relation === 'accepted' ? 'friend' as const : 'available' as const } : null;
  const profile = row ? profileFromRow(row) : null;
  const card = ctx.query.view === 'card';
  const homepage = projectProfile(profile, viewer);
  // A card can show the directory identity without granting access to a private homepage.
  const identity = card && viewer && profile && (relation !== 'none' || profile.privacy.isSearchable)
    ? { username: profile.username, avatar: profile.avatar } : null;
  const view: ReturnType<typeof projectProfile> = homepage ?? (card && relationship === 'friend' && profile
    ? projectProfile({ ...profile, privacy: { ...profile.privacy, profile: 'friends' } }, viewer)
    : identity);
  if (!view) {
    ctx.status = 404;
    ctx.body = { code: 'not_found', message: '资料不可访问', data: null, request_id: ctx.state.requestId };
    return;
  }
  if (view.presence !== undefined && row) {
    const statuses = await deps.presence([row.account_id]).catch((): Record<string, Presence> => ({}));
    view.presence = statuses[row.account_id] ?? 'unknown';
  }
  ctx.set('cache-control', 'private, no-store');
  const fields = reader && homepage && profile && deps.store.options?.available.scopes
    ? await deps.store.options.display(profile.accountId, reader.sub) : null;
  const display = reader && fields && Object.keys(fields).length
    ? await sealValue((id, bytes) => deps.sealForDevice(id, Buffer.from(bytes)), reader.deviceId, fields) : null;
  ctx.body = { code: 0, message: 'ok', data: {
    ...view, avatar: reader ? await deps.projectAvatar(view.avatar?.base64 ?? null, reader.deviceId) : null,
    relationship, homepageAvailable: Boolean(homepage), ...(display ? { display } : {}),
  } };
}

async function verifiedCommand(deps: SocialDeps, claims: { deviceId: string; sessionId?: string },
  type: string, ciphertext: unknown) {
  if (!deps.store.openFromDevice || !claims.sessionId) throw new DirectoryError('device_unknown', 401);
  try {
    if (typeof ciphertext !== 'string' || ciphertext.length > 8192) throw Error();
    const packet = await deps.store.openFromDevice(claims.deviceId, Buffer.from(ciphertext, 'base64'));
    const envelope = JSON.parse(packet.payload.toString('utf8'));
    if (envelope.login !== claims.sessionId || envelope.type !== type ||
        Math.abs(Date.now() / 1000 - packet.header.timestamp) > 300) throw Error();
    return envelope.command;
  } catch (error) {
    if (error instanceof Error && ('errno' in error || error.message === 'device_unknown')) throw error;
    throw new DirectoryError('invalid_request');
  }
}

export async function handleSocial(ctx: any, deps: SocialDeps, claims: { sub: string; deviceId: string; sessionId?: string }): Promise<boolean> {
  const path = ctx.path as string;
  const inlineStickers = ctx.get?.('x-closechat-inline-stickers') === '1';
  const method = ctx.method as string;
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  const write = (status: number, code: string | number, message: string, data: unknown = null) => {
    ctx.status = status;
    ctx.body = { code, message, data, request_id: ctx.state.requestId };
  };

  if(path===EP.auth.devices&&(method==='GET'||method==='POST')){
    ctx.set('cache-control','no-store');
    if(!claims.sessionId||!deps.deviceStatus||!deps.deviceChange||!deps.store.openFromDevice){
      write(503,'devices_unavailable','Unavailable');return true;
    }
    if(method==='POST'){
      if(typeof body.ciphertext!=='string'||body.ciphertext.length>4096||Object.keys(body).length!==1){
        write(400,'invalid_device','Invalid packet');return true;
      }
      let id:string;
      try{
        const packet=await deps.store.openFromDevice(claims.deviceId,Buffer.from(body.ciphertext,'base64'));
        const command=JSON.parse(packet.payload.toString('utf8'));
        if(Math.abs(Date.now()/1000-packet.header.timestamp)>60||command.type!=='devices.terminate'||
          command.login!==claims.sessionId||typeof command.id!=='string'||command.id.toLowerCase()===claims.sessionId.toLowerCase())throw Error();
        id=command.id;
      }catch{write(403,'invalid_device','Invalid request');return true;}
      if(!await terminateDevice(deps.pool,claims.sub,id,claims.sessionId)){
        write(409,'device_gone','Session no longer active');return true;
      }
      await deps.deviceChange(claims.sub);
    }
    const devices=await listDevices(deps.pool,claims.sub,deps.deviceStatus);
    const data=await sealValue((id,bytes)=>deps.sealForDevice(id,Buffer.from(bytes)),claims.deviceId,{devices});
    write(200,0,'ok',data);return true;
  }

  if (path === EP.plugins && (method === 'GET' || method === 'POST')) {
    ctx.set('cache-control','no-store');
    const host = deps.store.plugins;
    if (!host) { write(503,'plugin_pending','Unavailable'); return true; }
    if (method === 'GET') {
      const parse=(key:string,max:number)=>{
        const value=ctx.get(key);
        if(!value)return undefined;
        if(value.length>max)return null;
        try{return JSON.parse(value);}catch{return null;}
      };
      const profile=pluginProfileSchema.optional().safeParse(parse('x-closechat-plugins',4096));
      const resource=pluginResourceSchema.optional().safeParse(parse('x-closechat-resource',512));
      if(!profile.success||!resource.success||(!profile.data&&resource.data)){
        write(400,'plugin_invalid','Invalid plugin profile');return true;
      }
      try { write(200,0,'ok',await host.clientCatalog(profile.data,resource.data)); }
      catch (error) {
        if(error instanceof Error&&error.message==='plugin_stale')write(409,'plugin_stale','Catalog changed');
        else if (error instanceof Error && error.message.startsWith('plugin_store')) write(503,error.message,'Unavailable');
        else throw error;
      }
      return true;
    }
    if (!host.ready || !deps.store.openFromDevice || !deps.pluginLimit || !deps.pluginTraffic || !deps.pluginOperationLimit) { write(503,'plugin_pending','Unavailable'); return true; }
    let command;
    let pluginId='';
    let portable: { pluginId: string; command: string; input: unknown } | undefined;
    const packet = body.ciphertext;
    if (typeof packet !== 'string' || packet.length > 32768 || Object.keys(body).length !== 1
      || Buffer.from(packet,'base64').toString('base64') !== packet) {
      write(400,'plugin_invalid','Invalid request'); return true;
    }
    try {
      if (!await deps.pluginLimit(ctx.request.ip,claims.sub,packet)) { write(429,'rate_limited','Try later'); return true; }
    } catch {
      write(503,'plugin_admission_unavailable','Plugin admission unavailable');
      return true;
    }
    try {
      const decoded = await deps.store.openFromDevice(claims.deviceId,Buffer.from(packet,'base64'));
      const envelope = JSON.parse(decoded.payload.toString('utf8'));
      if (Math.abs(Date.now()/1000-decoded.header.timestamp)>300) throw Error('plugin_invalid');
      if (envelope.type === 'plugin.command.v1') {
        const parsed = pluginCommandEnvelope.safeParse({ plugin_id: envelope.plugin_id, command: envelope.command, input: envelope.input });
        if (!parsed.success) throw Error('plugin_invalid');
        portable = { pluginId: parsed.data.plugin_id, command: parsed.data.command, input: parsed.data.input };
      } else if (envelope.type === 'message.protect.v1') {
        if (typeof envelope.plugin_id!=='string') throw Error('plugin_invalid');
        pluginId=envelope.plugin_id;
        command = envelope.command;
      } else throw Error('plugin_invalid');
    } catch (error) {
      if (error instanceof Error && ('errno' in error || error.message === 'device_unknown')) throw error;
      write(400,'plugin_invalid','Invalid request'); return true;
    }
    // Classify only after opening the authenticated envelope. Ordinary
    // commands cannot choose the heartbeat budget, even with the same name.
    const traffic=!portable&&['guardCount','guardPage','guardRead'].includes(command?.action)
      ?'collection':!portable && command?.action==='activeView';
    try{
      if(!await deps.pluginTraffic(ctx.request.ip,claims.sub,traffic)){write(429,'rate_limited','Try later');return true;}
    }catch{write(503,'plugin_admission_unavailable','Plugin admission unavailable');return true;}
    if (portable) {
      try {
        if (!await deps.pluginOperationLimit(ctx.request.ip,claims.sub)) { write(429,'rate_limited','Try later'); return true; }
      } catch { write(503,'plugin_admission_unavailable','Plugin admission unavailable'); return true; }
    }
    try {
      let payload: unknown;
      if (portable) {
        payload = { output: await host.runCommand(claims.sub, claims.deviceId, portable.pluginId, portable.command, portable.input) };
      } else {
        const origin=ctx.get('origin');
        const result = await host.command(claims.sub,claims.deviceId,command,origin || ctx.origin,pluginId,claims.sessionId,
          async (mode,continuation)=>{
            if(['authorizeChallenge','authorizeKey','enroll','attest','openChallenge','openKey','challenge','viewKey','releaseKey'].includes(mode)
              && (!origin || !(deps.passkeyOrigins ?? [ctx.origin]).includes(origin)))throw Error('access_passkey');
            // Only host-resolved action kinds can enter the WebAuthn budget.
            // A single platform assertion uses both a challenge and a proof.
            const passkey=['authorizeChallenge','authorizeKey','openChallenge','openKey','challenge','viewKey','releaseKey'].includes(mode);
            if(!continuation && !['status','review','guardCount','guardRead','closeDisplay','activeView','mark'].includes(mode)){
              let ok;
              try { ok=await deps.pluginOperationLimit!(ctx.request.ip,claims.sub,passkey); }
              catch {throw Error('plugin_admission_unavailable');}
              if(!ok)throw Error('rate_limited');
            }
          });
        if (result.changes) {
          const updated: StoredConversationState[] = [];
          for (const change of result.changes) {
            deps.events.toAccount(claims.sub,{ type:'plugins.changed', conversation_id:change.conversation, seqs:change.seqs,
              ...(pluginId ? { plugin_id: pluginId } : {}), locked: result.marked===true });
            const state = await deps.store.conversationFor(claims.sub,change.conversation);
            if (state) updated.push(state);
          }
          for (const state of await decorate(deps, claims.sub, updated)) {
            await pushSummary(deps, claims.sub, state);
          }
        }
        payload = !inlineStickers && result.display
          ? { ...result, display: { ...result.display, rows: result.display.rows.map(row =>
              ({ ...row, content: projectMessageContent(row.content, false) })) } }
          : result;
      }
      const data = await sealValue((id,bytes) => deps.sealForDevice(id,Buffer.from(bytes)),claims.deviceId,payload);
      write(200,0,'ok',data);
    } catch (error) {
      const statuses: Record<string, number> = {
    rate_limited:429, plugin_admission_unavailable:503, plugin_expired: 403, access_denied: 403, access_passkey: 403, access_unconfigured: 409, access_unavailable: 409, plugin_disabled: 403, plugin_invalid: 400,
        plugin_capacity: 503, plugin_conflict: 409, plugin_stale: 409, plugin_input: 400, plugin_size: 400, plugin_pending: 503,
    plugin_execution: 500, plugin_response: 500, plugin_suspended: 503, plugin_host_limit: 429, plugin_limit: 409,
    plugin_storage_missing: 409, plugin_storage: 500, plugin_duplicate: 409, plugin_network: 502,
    plugin_rpc_denied: 403, plugin_rpc_unavailable: 409, plugin_rpc_depth: 429,
      };
      const status = error instanceof Error ? statuses[error.message] : undefined;
      if (!status) throw error;
      write(status, error instanceof Error ? error.message : 'plugin_invalid', 'Request denied');
    }
    return true;
  }

  if (path === EP.search && method === 'POST') {
    ctx.set('cache-control', 'no-store');
    if (!deps.store.search?.ready || !deps.store.openFromDevice || !deps.searchLimit) {
      write(503, 'search_upgrade_pending', 'Search unavailable');
      return true;
    }
    const budget = await deps.searchLimit(ctx.request.ip, claims.sub);
    if (!budget.allowed) {
      ctx.set('retry-after', String(budget.retryAfterSeconds ?? 60));
      write(429, 'rate_limited', 'Search rate limited');
      return true;
    }
    let command;
    try {
      if (typeof body.ciphertext !== 'string' || Object.keys(body).length !== 1 || body.ciphertext.length > 4096) throw new SearchRequestError();
      const packet = await deps.store.openFromDevice(claims.deviceId, Buffer.from(body.ciphertext, 'base64'));
      const envelope = JSON.parse(packet.payload.toString('utf8'));
      if (envelope.type !== 'search' || Math.abs(Date.now() / 1000 - packet.header.timestamp) > 300) throw new SearchRequestError();
      command = parseSearchCommand(envelope.command);
      if (!command) throw new SearchRequestError();
    } catch (error) {
      if (error instanceof Error && (error.message === 'device_unknown' || 'errno' in error)) throw error;
      write(400, 'invalid_search', 'Invalid search request');
      return true;
    }
    try {
      const result = await deps.store.search.run(claims.sub, command, () => Boolean(ctx.res?.destroyed));
      const data = await sealValue((id, bytes) => deps.sealForDevice(id, Buffer.from(bytes)), claims.deviceId, result);
      ctx.body = { code: 0, message: 'ok', data };
    } catch (error) {
      if (!(error instanceof SearchRequestError)) throw error;
      write(400, 'invalid_search', 'Invalid search request');
    }
    return true;
  }

  if (path === EP.profile.self && method === 'GET') {
    const [rows] = await deps.pool.execute(
      'SELECT BIN_TO_UUID(account_id) AS account_id, username, nickname, bio, joined_at, UNIX_TIMESTAMP(joined_at) * 1000 AS joined_at_ms, avatar_base64, profile_visibility, nickname_visibility, bio_visibility, joined_at_visibility, searchable, shares_presence FROM users WHERE account_id = UUID_TO_BIN(?) AND status = \'active\' LIMIT 1',
      [claims.sub],
    );
    const row = (rows as Array<Record<string, any>>)[0];
    if (!row) { write(404, 'not_found', 'Profile is unavailable'); return true; }
    const renameBudget = deps.renameLimit
      ? await deps.renameLimit(claims.sub, false).catch(() => ({ allowed: true, remaining: 0 }))
      : { allowed: true, remaining: 0 };
    ctx.body = { code: 0, message: 'ok', data: { account_id: row.account_id, username: row.username,
      nickname: row.nickname, bio: row.bio, joined_at: new Date(Number(row.joined_at_ms)).toISOString(), avatar: await deps.projectAvatar(row.avatar_base64, claims.deviceId),
      privacy: profilePrivacy(row), username_changes_remaining: renameBudget.remaining } };
    return true;
  }

  if (path === EP.profile.self && method === 'PATCH') {
    const [rows] = await deps.pool.execute(
      'SELECT BIN_TO_UUID(account_id) AS account_id, username, nickname, bio, joined_at, UNIX_TIMESTAMP(joined_at) * 1000 AS joined_at_ms, avatar_base64, profile_visibility, nickname_visibility, bio_visibility, joined_at_visibility, searchable, shares_presence FROM users WHERE account_id = UUID_TO_BIN(?) AND status = \'active\' LIMIT 1',
      [claims.sub],
    );
    const row = (rows as Array<Record<string, any>>)[0];
    if (!row) { write(404, 'not_found', 'Profile is unavailable'); return true; }
    const avatarInput = Object.hasOwn(body, 'avatar') ? await normalizeAvatar(body.avatar) : { ok: true as const, avatar: row.avatar_base64 as string | null };
    if (!avatarInput.ok) { write(400, avatarInput.error, 'Avatar is invalid'); return true; }
    const record = profileFromRow(row);
    const patch = { ...body };
    delete patch.avatar;
    let extension;
    if (Object.hasOwn(patch, 'extension')) {
      if (!deps.store.options) { write(503, 'community_pending', 'Upgrade required'); return true; }
      try {
        const parsed = optionPatch.safeParse(await verifiedCommand(deps, claims, 'profile.options', patch.extension));
        if (!parsed.success) throw new DirectoryError('invalid_request');
        extension = parsed.data;
      } catch (error) {
        if (!(error instanceof DirectoryError)) throw error;
        write(400, 'invalid_request', 'Invalid profile options');
        return true;
      }
      delete patch.extension;
    }
    // A rename is identity, not a profile field: it needs a budget and a uniqueness check
    // the pure profile patch cannot do, and it keeps the case the owner typed.
    let renamed: string | null = null;
    let remaining = 0;
    if (Object.hasOwn(patch, 'username')) {
      const candidate = normalizeUsername(patch.username);
      delete patch.username;
      if (!candidate) {
        write(400, 'invalid_username', 'Username is invalid', { fields: { username: 'invalid_username' } });
        return true;
      }
      if (candidate !== row.username) {
        if (!deps.renameLimit) { write(503, 'rename_unavailable', 'Renaming is unavailable'); return true; }
        let budget;
        try { budget = await deps.renameLimit(claims.sub, true); }
        catch { write(503, 'admission_unavailable', 'Renaming is temporarily unavailable'); return true; }
        remaining = budget.remaining;
        if (!budget.allowed) {
          ctx.set('retry-after', '86400');
          write(429, 'username_change_limited', 'Username changes are limited to three per day');
          return true;
        }
        const [taken] = await deps.pool.execute(
          'SELECT 1 FROM users WHERE username = ? COLLATE ascii_general_ci AND account_id <> UUID_TO_BIN(?) LIMIT 1',
          [candidate, claims.sub],
        );
        if ((taken as unknown[]).length) {
          write(409, 'username_unavailable', 'Username is unavailable', { fields: { username: 'username_unavailable' } });
          return true;
        }
        renamed = candidate;
      } else if (deps.renameLimit) {
        remaining = (await deps.renameLimit(claims.sub, false).catch(() => ({ allowed: true, remaining: 0 }))).remaining;
      }
    }

    const result = updateProfile(record, claims.sub, patch);
    if (!result.ok) { write(400, result.error, 'Profile fields are invalid', { fields: { [fieldOf(result.error)]: result.error } }); return true; }
    const normalized = avatarInput.avatar;
    const db = await deps.pool.getConnection();
    try {
      await db.beginTransaction();
      await db.execute(
        'UPDATE users SET username = COALESCE(?,username), nickname = ?, bio = ?, avatar_base64 = ?, profile_visibility = ?, nickname_visibility = ?, bio_visibility = ?, joined_at_visibility = ?, searchable = ?, shares_presence = ?, updated_at = NOW(3) WHERE account_id = UUID_TO_BIN(?)',
        [renamed, result.profile.nickname, result.profile.bio, normalized, result.profile.privacy.profile, result.profile.privacy.nickname,
          result.profile.privacy.bio, result.profile.privacy.joinedAt, result.profile.privacy.isSearchable, result.profile.privacy.sharesPresence, claims.sub],
      );
      if (extension) {
        if (extension.fuzzy && !result.profile.privacy.isSearchable) throw new DirectoryError('invalid_request');
        await deps.store.options!.save(db, claims.sub, extension);
      }
      await db.commit();
    } catch (error) {
      await db.rollback();
      if (error instanceof DirectoryError) { write(error.status, error.message, 'Preferences changed'); return true; }
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') { write(409, 'username_unavailable', 'Username taken'); return true; }
      throw error;
    } finally { db.release(); }
    if (extension || patch.privacy) await deps.directoryChange?.(claims.sub);
    if (record.privacy.sharesPresence !== result.profile.privacy.sharesPresence) await deps.presenceChanged?.(claims.sub);
    ctx.body = { code: 0, message: 'Profile updated', data: { account_id: result.profile.accountId,
      username: renamed ?? result.profile.username, nickname: result.profile.nickname, bio: result.profile.bio,
      joined_at: result.profile.joinedAt, avatar: await deps.projectAvatar(normalized, claims.deviceId), privacy: result.profile.privacy,
      username_changes_remaining: remaining } };
    return true;
  }

  if (path === EP.profile.lookup && method === 'GET') {
    const canonical = normalizeUsername(ctx.query.username);
    if (canonical && !await admitProfileRead(ctx, deps, canonical)) return true;
    const row = canonical ? await findByUsername(deps.pool, canonical) : null;
    const relation = row ? await friendship(deps.pool, claims.sub, row.account_id) : 'none';
    const result = projectExactDiscovery(canonical, row ? profileFromRow(row) : null, {
      accountId: claims.sub, friendship: relation === 'accepted' ? 'friend' : relation.startsWith('pending') ? 'pending' : 'available',
    });
    ctx.body = { code: 0, message: 'ok', data: { result: result ? { ...result, avatar: await deps.projectAvatar(result.avatar?.base64 ?? null, claims.deviceId) } : null } };
    return true;
  }

  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';

  if (path === EP.friends.list && method === 'GET') {
    const friends = await deps.store.friendsOf(claims.sub, true);
    const statuses = await deps.presence(friends.map(friend => friend.account_id)).catch((): Record<string, Presence> => ({}));
    const data: FriendState[] = await Promise.all(friends.map(async friend => ({
      account_id: friend.account_id, username: friend.username, nickname: friend.nickname, avatar: await deps.projectAvatar(friend.avatar, claims.deviceId),
      presence: friend.shares_presence ? statuses[friend.account_id] ?? 'unknown' : 'unknown',
    })));
    ctx.body = { code: 0, message: 'ok', data: { friends: data } };
    return true;
  }

  const action = (['request','accept','reject','cancel','remove'] as const).find(key => EP.friends[key] === path);
  const firstPage = path === EP.friends.requests && method === 'GET';
  if (firstPage || (path === EP.friends.directory || action) && method === 'POST') {
    ctx.set('Cache-Control', 'private, no-store');
    try {
      const { directory, options } = deps.store;
      if (!directory || !options) throw new DirectoryError('community_pending', 503);
      const { discovery: discoveryReady, activity, heatmap } = options.available;
      if (!firstPage && Object.keys(body).length !== 1) throw new DirectoryError('invalid_request');
      const raw = firstPage ? { action: 'requests', text: '' } :
        await verifiedCommand(deps, claims, action ? 'friend.' + action : 'directory', body.ciphertext);
      let result: unknown;
      if ((action || raw?.action === 'people' || raw?.action === 'activity' || raw?.text && raw.action !== 'avatar') && deps.searchLimit) {
        const limit = await deps.searchLimit(ctx.request.ip, claims.sub);
        if (!limit.allowed) {
          ctx.set('retry-after', String(limit.retryAfterSeconds ?? 60));
          throw new DirectoryError('rate_limited', 429);
        }
      }
      if (action) {
        const parsed = friendCommand.safeParse(raw);
        if (!parsed.success || (action !== 'request' && parsed.data.verification !== undefined)) {
          throw new DirectoryError('invalid_request');
        }
        const target = normalizeUsername(parsed.data.username);
        if (!target) throw new DirectoryError('invalid_request');
        result = await changePair(deps, claims, action, target, parsed.data.verification);
      } else {
        const parsed = directoryCommand.safeParse(raw);
        if (!parsed.success) throw new DirectoryError('invalid_request');
        const command = parsed.data;
        switch (command.action) {
          case 'summary':
            result = { ...await directory.requestSummary(claims.sub),
              options: await options.read(claims.sub) };
            break;
          case 'avatar':
            result = await directory.avatar(claims.sub, command, discoveryReady);
            break;
          case 'acknowledgePrivacy':
          case 'acknowledge':
            await options.acknowledge(claims.sub, command);
            await deps.directoryChange?.(claims.sub);
            result = { confirmed: true };
            break;
          case 'activity': {
            if (!activity || !heatmap || !deps.store.hasMessageExtension) throw new DirectoryError('community_pending', 503);
            const target = normalizeUsername(command.username);
            const row = target && await findByUsername(deps.pool, target);
            if (!row || !projectProfile(profileFromRow(row), { accountId: claims.sub,
              friendship: await friendship(deps.pool, claims.sub, row.account_id) === 'accepted' ? 'friend' : 'available' })) {
              throw new DirectoryError('not_found', 404);
            }
            result = await readCalendar(deps.pool, claims.sub, row.account_id, command.year, command.day, command.window);
            break;
          }
          default:
            result = await directory.page(claims.sub, { ...command, scope: command.action }, discoveryReady, deps.presence);
        }
      }
      const data = await sealValue((id, bytes) => deps.sealForDevice(id, Buffer.from(bytes)), claims.deviceId, result);
      ctx.body = { code: 0, message: 'ok', data };
    } catch (error) {
      if (!(error instanceof DirectoryError)) throw error;
      write(error.status, error.message, 'Directory request failed');
    }
    return true;
  }

  if (path === EP.conversations.list && method === 'GET') {
    ctx.set('Cache-Control', 'private, no-store');
    const conversations = await deps.store.listConversations(claims.sub);
    ctx.body = { code: 0, message: 'ok', data: { conversations: await Promise.all((await decorate(deps, claims.sub, conversations)).map(state => projectSummary(deps, state, claims.deviceId))) } };
    return true;
  }

  if (path === EP.messageSettings && (method === 'GET' || method === 'PUT')) {
    const available = deps.stickerSettingAvailable !== false;
    if (method === 'PUT') {
      const [field] = Object.keys(body);
      if (Object.keys(body).length !== 1 || (field !== 'forward_privacy' && field !== 'desktop_sticker_direct')
        || typeof body[field] !== 'boolean') {
        write(400, 'invalid_request', 'Expected one boolean message setting');
        return true;
      }
      if (field === 'desktop_sticker_direct' && !available) {
        write(409, 'message_settings_pending', 'Message settings require a database upgrade');
        return true;
      }
      await deps.pool.execute("UPDATE users SET " + field +
        " = ?, updated_at = UTC_TIMESTAMP(3) WHERE account_id = UUID_TO_BIN(?) AND status = 'active'", [body[field], claims.sub]);
    }
    const [rows] = await deps.pool.execute(
      "SELECT forward_privacy" + (available ? ", desktop_sticker_direct" : "") +
      " FROM users WHERE account_id = UUID_TO_BIN(?) AND status = 'active' LIMIT 1", [claims.sub]);
    const row = (rows as Array<{ forward_privacy: number; desktop_sticker_direct?: number }>)[0];
    if (!row) { write(404, 'not_found', 'Settings are unavailable'); return true; }
    ctx.set?.('Cache-Control', 'no-store');
    ctx.body = { code: 0, message: 'ok', data: { forward_privacy: Boolean(row.forward_privacy),
      desktop_sticker_direct: available && Boolean(row.desktop_sticker_direct), sticker_setting_available: available } };
    if (method === 'PUT') deps.events.toAccount(claims.sub, { type: 'message-settings.changed' });
    return true;
  }

  if (path === EP.messageTrash && method === 'GET') {
    const rawLimit = Number(ctx.query.limit);
    const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 50;
    let before: { deletedAt: number; conversationId: string; seq: number } | undefined;
    const filter: { conversationId?: string; since?: number; until?: number } = {};
    if (ctx.query.conversation_id !== undefined) {
      const raw = ctx.query.conversation_id;
      if (typeof raw !== 'string' || !/^[0-9a-f-]{36}$/i.test(raw)) { write(400, 'invalid_request', 'Invalid trash conversation'); return true; }
      filter.conversationId = raw;
    }
    for (const key of ['since', 'until'] as const) {
      if (ctx.query[key] === undefined) continue;
      const raw = ctx.query[key];
      const value = typeof raw === 'string' && raw.length > 0 ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(value) || value < 0) { write(400, 'invalid_request', 'Invalid trash time range'); return true; }
      filter[key] = value;
    }
    if (filter.since !== undefined && filter.until !== undefined && filter.since >= filter.until) {
      write(400, 'invalid_request', 'Invalid trash time range'); return true;
    }
    if (ctx.query.before !== undefined) {
      const raw = ctx.query.before;
      if (typeof raw !== 'string') { write(400, 'invalid_request', 'Invalid trash cursor'); return true; }
      const parts = raw.split(':');
      const deletedAt = Number(parts[0]);
      const conversationId = parts[1] ?? '';
      const seq = Number(parts[2]);
      if (parts.length !== 3 || !Number.isSafeInteger(deletedAt) || deletedAt < 0
        || !/^[0-9a-f-]{36}$/i.test(conversationId) || !Number.isSafeInteger(seq) || seq < 1) {
        write(400, 'invalid_request', 'Invalid trash cursor');
        return true;
      }
      before = { deletedAt, conversationId, seq };
    }
    const page = await deps.store.trash(claims.sub, limit + 1, before, filter);
    const hasMore = page.length > limit;
    const entries = hasMore ? page.slice(0, limit) : page;
    const sealed = await deps.history(entries.map(entry => entry.message), claims.deviceId, undefined, inlineStickers);
    const items = entries.map((entry, index) => ({
      conversation_id: entry.message.conversation_id, seq: entry.message.seq,
      sender: entry.message.sender_account_id, at: entry.message.created_at, deleted_at: entry.deletedAt,
      ...(entry.message.anchorSeq === undefined ? {} : { anchor_seq: entry.message.anchorSeq }),
      ciphertext: sealed[index]!.ciphertext,
    }));
    const last = entries.at(-1);
    ctx.body = { code: 0, message: 'ok', data: {
      items,
      next_before: hasMore && last
        ? last.deletedAt + ':' + last.message.conversation_id + ':' + last.message.seq : null,
    } };
    return true;
  }

  if (path === EP.conversations.open && method === 'POST') {
    if (!username) { write(400, 'invalid_request', 'Username is required', { fields: { username: 'username_required' } }); return true; }
    const peer = await findByUsername(deps.pool, username);
    if (!peer) { write(404, 'not_found', 'Account is unavailable'); return true; }
    if ((await friendship(deps.pool, claims.sub, peer.account_id)) !== 'accepted') {
      write(403, 'not_friends', 'Friendship is required');
      return true;
    }
    const conversationId = await openConversation(deps.pool, claims.sub, peer.account_id);
    const state = await deps.store.conversationFor(claims.sub, conversationId);
    ctx.body = { code: 0, message: 'ok', data: { conversation_id: conversationId, conversation: state ? await projectSummary(deps, (await decorate(deps, claims.sub, [state]))[0]!, claims.deviceId) : null } };
    return true;
  }

  if (path.startsWith(EP.conversations.list + '/') && path.endsWith('/messages') && method === 'GET') {
    const conversationId = path.slice((EP.conversations.list + '/').length, path.length - '/messages'.length);
    const state = await deps.store.conversationFor(claims.sub, conversationId);
    if (!state) { write(403, 'not_a_member', 'Conversation is unavailable'); return true; }
    const forwardGroup = ctx.query.forward_group;
    if (forwardGroup !== undefined) {
      if (typeof forwardGroup !== 'string' || !/^[0-9a-f-]{36}(?::[0-9]+)*$/i.test(forwardGroup)) {
        write(400, 'invalid_request', 'Invalid chat record');
        return true;
      }
      const group = await deps.store.forwardGroup(claims.sub, conversationId, forwardGroup);
      if (!group) { write(404, 'not_found', 'Chat record is unavailable'); return true; }
      const before = ctx.query.before_seq === undefined ? undefined : sequenceArg(ctx.query.before_seq);
      const after = ctx.query.after_seq === undefined ? undefined : sequenceArg(ctx.query.after_seq);
      const limit = ctx.query.limit === undefined ? pageLimit(50) : pageLimit(ctx.query.limit);
      if ((ctx.query.before_seq !== undefined && (!before || before < 1))
        || (ctx.query.after_seq !== undefined && after === undefined)
        || (before !== undefined && after !== undefined)) {
        write(400, 'invalid_request', 'Invalid chat record cursor');
        return true;
      }
      const total = group.items.length;
      let start = 0;
      let end = total;
      if (before !== undefined) {
        end = Math.min(total, before - 1);
        start = Math.max(0, end - limit);
      } else if (after !== undefined) {
        start = Math.min(total, after);
        end = Math.min(total, start + limit);
      } else {
        end = total;
        start = Math.max(0, total - limit);
      }
      const messages = await Promise.all(group.items.slice(start, end).map(async (item, offset) => {
        const seq = start + offset + 1;
        const content: MessageContent = {
          text: forwardItemBody(item),
          forward_sender_name: item.name,
          ...(item.account_id ? { forward_sender_account_id: item.account_id } : {}),
          ...(item.account_username ? { forward_sender_account_username: item.account_username } : {}),
          ...(item.source_mode ? { forward_sender_source_mode: item.source_mode } : {}),
        };
        if (item.images.length) content.inline_media = item.images.map((attachment,index) => ({ offset: item.offsets?.[index] ?? 0, attachment }));
        if (item.nested) content.forward_group = { ...item.nested };
        return {
          seq, sender: '', at: item.at,
          ciphertext: await deps.sealForDevice(claims.deviceId, Buffer.from(JSON.stringify(projectMessageContent(content, inlineStickers)), 'utf8')),
        };
      }));
      const forwardMeta = before === undefined && after === undefined
        ? await deps.sealForDevice(claims.deviceId, Buffer.from(JSON.stringify({
          title: group.title, avatars: group.avatars ?? {},
        }), 'utf8'))
        : undefined;
      ctx.body = { code: 0, message: 'ok', data: {
        messages, conversation: await projectSummary(deps, (await decorate(deps, claims.sub, [state]))[0]!, claims.deviceId),
        ...(forwardMeta ? { forward_meta: forwardMeta } : {}),
        has_more: start > 0, next_before: messages[0]?.seq ?? null,
        has_newer: end < total, next_after: messages.at(-1)?.seq ?? null,
      } };
      return true;
    }
    const around = ctx.query.around_seq;
    const anchor = around === undefined ? undefined : sequenceArg(around);
    if (around !== undefined && (!anchor || anchor >= Number.MAX_SAFE_INTEGER || ctx.query.before_seq !== undefined || ctx.query.after_seq !== undefined)) {
      write(400, 'invalid_request', 'Expected a single message position');
      return true;
    }
    const window = await readHistoryWindow(deps.store, conversationId, { ...resolveHistoryQuery(ctx.query), viewerId: claims.sub }, state.last_seq, anchor);
    if (!window) { write(404, 'not_found', 'Message is unavailable'); return true; }
    let reading: { ciphertext: string } | undefined;
    if (ctx.query.reading === '1' && window.messages.length) {
      const nav = state.last_message?.navigation;
      const saved = ctx.query.reading_from !== undefined || ctx.query.reading_to !== undefined;
      const first = saved ? sequenceArg(ctx.query.reading_from) : nav?.first;
      const last = saved ? sequenceArg(ctx.query.reading_to) : nav?.last;
      if (saved && (!first || !last || first > last)) {
        write(400, 'invalid_request', 'Invalid reading range');
        return true;
      }
      if (first && last) {
        const index = await deps.store.readingPage(claims.sub, conversationId, first, last, window.messages.map(m => m.seq));
        reading = await sealValue((id, bytes) => deps.sealForDevice(id, Buffer.from(bytes)), claims.deviceId, index);
      }
    }
    const hints: string = ctx.get('x-closechat-history');
    const known = /^v1(?:,[\w-]{43}){0,100}$/.test(hints) ? new Set(hints.split(',').slice(1)) : undefined;
    const messages = await deps.history(window.messages, claims.deviceId, known, inlineStickers);
    ctx.set('Cache-Control', 'private, no-store');
    const reused = messages.filter(row => !row.ciphertext && row.cache_tag && known?.has(row.cache_tag));
    if (messages.filter(row => !row.ciphertext).length !== reused.length) throw new Error('invalid_history_projection');
    ctx.body = { code: 0, message: 'ok', data: {
      ...(reading ? { reading } : {}),
      messages: reused.length ? messages.filter(row => row.ciphertext) : messages,
      ...(reused.length ? { reuse: reused.map(row => ({seq:row.seq, tag:row.cache_tag})) } : {}),
      conversation: await projectSummary(deps, (await decorate(deps, claims.sub, [state]))[0]!, claims.deviceId),
      has_more: window.hasOlder, next_before: messages[0]?.seq ?? null,
      has_newer: window.hasNewer, next_after: messages.at(-1)?.seq ?? null,
    } };
    return true;
  }

  if (path.startsWith(EP.conversations.list + '/') && path.endsWith('/read') && method === 'POST') {
    const conversationId = path.slice((EP.conversations.list + '/').length, path.length - '/read'.length);
    const seq = sequenceArg(body.seq);
    if (seq === undefined) { write(400, 'invalid_request', 'Sequence is required'); return true; }
    const state = await deps.store.markRead(claims.sub, conversationId, seq).catch(() => null);
    if (!state) { write(403, 'not_a_member', 'Conversation is unavailable'); return true; }
    const decorated = (await decorate(deps, claims.sub, [state]))[0]!;
    const projected = await projectSummary(deps, decorated, claims.deviceId);
    await pushSummary(deps, claims.sub, decorated);
    ctx.body = { code: 0, message: 'ok', data: { conversation: projected } };
    return true;
  }

  return false;
}

function fieldOf(error: string): string {
  return error.startsWith('invalid_nickname') ? 'nickname' : error.startsWith('invalid_bio') ? 'bio'
    : error.startsWith('invalid_privacy') ? 'privacy' : 'form';
}

// Resolve visibility once per viewer, then seal the same summary separately for each device.
function projectSummary(deps: SocialDeps, state: StoredConversationState, device: string): Promise<ConversationState> {
  return projectConversation(state, state.presence, device, (id, bytes) => deps.sealForDevice(id, Buffer.from(bytes)));
}

async function pushSummary(deps: SocialDeps, owner: string, state: StoredConversationState): Promise<void> {
  await deps.events.toAccountDevices(owner, async device => ({
    type: 'conversation.update', conversation: await projectSummary(deps, state, device),
  }));
}

/** Presence is shown only for friends that opted in; everything else stays unknown. */
export async function decorate(deps: SocialDeps, viewerId: string, conversations: StoredConversationState[]): Promise<StoredConversationState[]> {
  if (!conversations.length) return [];
  const friends = await deps.store.friendsOf(viewerId);
  const shared = new Set(friends.filter(friend => friend.shares_presence).map(friend => friend.account_id));
  const peers = new Set(conversations.filter(c => c.is_friend && shared.has(c.peer_account_id)).map(c => c.peer_account_id));
  // Presence is a soft signal. Redis failure must not turn a readable history into 503.
  const statuses: Record<string, Presence> = peers.size ? await deps.presence([...peers]).catch(() => ({})) : {};
  return conversations.map(conversation => {
    const status = conversation.is_friend && peers.has(conversation.peer_account_id) ? statuses[conversation.peer_account_id] : undefined;
    return { ...conversation, presence: status === 'online' ? 'online' : status === 'offline' ? 'offline' : 'unknown' };
  });
}

/** Both sides see the retained conversation flip to the non-friend state. */
async function pushConversations(deps: SocialDeps, accountId: string, peerId: string): Promise<void> {
  for (const owner of [accountId, peerId]) {
    for (const conversation of await deps.store.listConversations(owner)) {
      if (conversation.peer_account_id !== (owner === accountId ? peerId : accountId)) continue;
      const state = (await decorate(deps, owner, [conversation]))[0]!;
      await pushSummary(deps, owner, state);
    }
  }
}

export function nextFriendship(current: Friendship, action: FriendAction): Friendship {
  if (action === 'request') {
    if (current === 'accepted') throw new DirectoryError('already_friends', 409);
    return current === 'pending_in' ? 'accepted' : 'pending_out';
  }
  const expected = { accept: 'pending_in', reject: 'pending_in', cancel: 'pending_out', remove: 'accepted' };
  if (current !== expected[action]) throw new DirectoryError(action === 'remove' ? 'not_friends' : 'no_request', 409);
  return action === 'accept' ? 'accepted' : 'none';
}

async function changePair(deps: SocialDeps, claims: { sub: string; deviceId: string },
  action: FriendAction, name: string, verification = '') {
  const actor = claims.sub;
  const peer = await findByUsername(deps.pool, name);
  if (!peer || peer.account_id === actor) throw new DirectoryError('not_found', 404);
  const other: string = peer.account_id;
  const connection = await deps.pool.getConnection();
  let message: StoredMessage | null = null;
  let next: Friendship;
  try {
    await connection.beginTransaction();
    const [users] = await connection.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(account_id) id, username FROM users
      WHERE account_id IN (UUID_TO_BIN(?),UUID_TO_BIN(?)) AND status='active' ORDER BY account_id FOR UPDATE`, [actor, other]);
    if (users.length !== 2 || !users.some(u => u.id === other && u.username === peer.username)) throw new DirectoryError('not_found', 404);
    const [rows] = await connection.execute<RowDataPacket[]>(`SELECT f.status, BIN_TO_UUID(f.requested_by) requester FROM friends f
      WHERE f.requested_by=f.account_id AND (f.status='accepted' OR ${liveRequest})
      AND ((f.account_id=UUID_TO_BIN(?) AND f.friend_id=UUID_TO_BIN(?))
      OR (f.account_id=UUID_TO_BIN(?) AND f.friend_id=UUID_TO_BIN(?)))`, [actor,other,other,actor]);
    const row = rows.find(r => r.status === 'accepted') ?? rows.find(r => r.status === 'pending');
    const current = !row ? 'none' : row.status === 'accepted' ? 'accepted' : row.requester === actor ? 'pending_out' : 'pending_in';
    next = nextFriendship(current, action);
    const status = next === 'none' ? 'removed' : next === 'accepted' ? 'accepted' : 'pending';
    const requester = next === 'pending_out' ? actor : row!.requester;
    await connection.execute(`INSERT INTO friends (account_id,friend_id,status,requested_by) VALUES
      (UUID_TO_BIN(?),UUID_TO_BIN(?),?,UUID_TO_BIN(?)),(UUID_TO_BIN(?),UUID_TO_BIN(?),?,UUID_TO_BIN(?))
      ON DUPLICATE KEY UPDATE status=VALUES(status),requested_by=VALUES(requested_by),
      updated_at=GREATEST(NOW(3),updated_at+INTERVAL 1000 MICROSECOND)`,
    [actor,other,status,requester,other,actor,status,requester]);
    if (next !== 'accepted') {
      await deps.store.directory!.replaceApplication(connection, actor, other, next === 'pending_out' ? verification : undefined);
    }
    let conversationId: string | undefined;
    if (next === 'accepted' && deps.store.hasMessageExtension) {
      conversationId = await findOrCreateConversation(connection, actor, other);
      message = await deps.store.appendSystem({ conversationId, senderAccountId: actor, senderDeviceId: claims.deviceId,
        system: { kind: 'friend_added' }, now: Date.now() }, connection);
    }
    if (deps.store.options?.available.activity && (next === 'accepted' || action === 'remove')) {
      const now = Date.now();
      conversationId ??= await findConversation(connection, actor, other);
      for (const id of [actor, other]) {
        await recordDelta(connection, id, now, next === 'accepted' ? { added: 1 } : { removed: 1 }, conversationId);
      }
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally { connection.release(); }
  await Promise.all([deps.directoryChange?.(actor), deps.directoryChange?.(other)]);
  if (message) await deps.events.publishMessage(message);
  if (next === 'accepted' || action === 'remove') await pushConversations(deps, actor, other);
  return { status: next };
}

export async function openConversation(pool: Pool, a: string, b: string): Promise<string> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const conversationId = await findOrCreateConversation(connection, a, b);
    await connection.commit();
    return conversationId;
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

async function findConversation(connection: PoolConnection, a: string, b: string) {
  const [rows] = await connection.execute(
    "SELECT BIN_TO_UUID(c.conversation_id) AS conversation_id FROM conversations c " +
    "JOIN conversation_members m1 ON m1.conversation_id = c.conversation_id AND m1.account_id = UUID_TO_BIN(?) " +
    "JOIN conversation_members m2 ON m2.conversation_id = c.conversation_id AND m2.account_id = UUID_TO_BIN(?) " +
    "WHERE c.chat_type = 'cloud' LIMIT 1",
    [a, b],
  );
  return (rows as Array<{ conversation_id: string }>)[0]?.conversation_id;
}

async function findOrCreateConversation(connection: PoolConnection, a: string, b: string): Promise<string> {
  await connection.execute('SELECT account_id FROM users WHERE account_id IN (UUID_TO_BIN(?), UUID_TO_BIN(?)) ORDER BY account_id FOR UPDATE', [a, b]);
  const existing = await findConversation(connection, a, b);
  if (existing) return existing;
  const conversationId = randomUUID();
  await connection.execute("INSERT INTO conversations (conversation_id, chat_type) VALUES (UUID_TO_BIN(?), 'cloud')", [conversationId]);
  await connection.execute(
    'INSERT INTO conversation_members (conversation_id, account_id) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?)), (UUID_TO_BIN(?), UUID_TO_BIN(?))',
    [conversationId, a, conversationId, b],
  );
  return conversationId;
}
