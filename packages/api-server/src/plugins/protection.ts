/*
 * Bind each request to the authenticated viewer and one reviewed package.
 * SQL, native credential verification and projection remain outside the guest.
 * A guest may only change guards for rows selected in this transaction.
 */
import { ActiveViews, DisplayGrants } from './display.ts';
import { OperationPermits, operationGuards } from './operations.ts';
import { SettingsSessions } from './settings-session.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash,randomBytes,randomUUID } from 'node:crypto';
import type { Pool,PoolConnection } from 'mysql2/promise';
import { projectReply, type MessageContent } from '@closechat/shared/protocol';
import { replyGuard } from './loader.ts';
import { accessCommand, selectionEffects, protectionResultSchema, type AccessResult, type AccessMode } from '@closechat/shared/plugins';
import { invoke, invokeProtection } from '../../../plugin-loader/isolate.ts';
import { pluginTableName, type Bundle } from '../../../plugin-loader/registry.ts';
import { hashPassword,verifyPassword } from '../password.ts';
import { randomPasskeyChallenge,rpIdForOrigin,verifyPasskeyAssertion,verifyPasskeyRegistration,
  type StoredPasskey,type WebAuthnExpectation,type AssertionCredential } from './webauthn.ts';

export interface MessageCodec {
  open(data:Buffer):Buffer;
  seal(data:Buffer):Buffer;
  content(row:Record<string,unknown>):MessageContent;
}

type Challenge=WebAuthnExpectation & {expires:number;family:string|null;registration:boolean;revision:number};
type HistoryRow={created:string;conversation_id:string;seq:number;sender:string;body_ciphertext:Buffer;content_format:number};
const visible = ` FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
  LEFT JOIN message_visibility mv ON mv.account_id=cm.account_id AND mv.conversation_id=m.conversation_id AND mv.seq=m.seq
  WHERE cm.account_id=UUID_TO_BIN(?) AND m.chat_type='cloud' AND m.recalled_at IS NULL AND m.system_kind IS NULL
    AND mv.deleted_at IS NULL AND (m.audience_account_id IS NULL OR m.audience_account_id=cm.account_id)`;
const guardMatch='g.account_id=cm.account_id AND g.conversation_id=m.conversation_id AND g.seq=m.seq';

export async function addGuards(db:PoolConnection, owner:string, plugin:string, rows:{conversation:string;seq:number}[]) {
  if(!rows.length)return;
  await db.execute('INSERT INTO plugin_guards (account_id,conversation_id,seq,plugin_id) VALUES '
    + rows.map(()=>'(UUID_TO_BIN(?),UUID_TO_BIN(?),?,?)').join(',')+' ON DUPLICATE KEY UPDATE plugin_id=plugin_id',
    rows.flatMap(row=>[owner,row.conversation,row.seq,plugin]));
}

function decode(codec:MessageCodec,owner:string,data:Buffer) {
  const settings=JSON.parse(codec.open(data).toString());
  if(settings.owner!==owner)throw Error('plugin_owner');
  return settings;
}

/** Selection and inspection receive no object names, locations, download tickets or attachment bytes. */
export function messageFacts(content:MessageContent) {
  const attachment=Boolean(content.attachment || content.inline_media?.length
    || ('attachments' in content && Array.isArray(content.attachments) && content.attachments.length));
  return {text:content.text,attachment,forward_group:Boolean(content.forward_group)};
}

export async function inspectMessage(db:PoolConnection,codec:MessageCodec,bundle:Bundle,conversation:string,seq:number,sender:string,content:MessageContent,
  windows:ActiveViews,catalog:number,messageId:string, inherited=false) {
  if(content.system || content.is_recalled || !bundle.server?.guard || !bundle.server.program || !bundle.permissions.includes('message.observe.v1'))return;
  const settingsTable='`'+pluginTableName(bundle.id,bundle.access!.table)+'`';
  const [rows]=await db.execute(`SELECT BIN_TO_UUID(a.plugin_account_id) owner,a.settings,a.revision FROM ${settingsTable} a
    JOIN conversation_members cm ON cm.account_id=a.plugin_account_id WHERE a.slot='main' AND cm.conversation_id=UUID_TO_BIN(?) FOR SHARE`,
    [conversation]);
  let matched=0;
  for(const {owner,settings,revision} of rows as {owner:string;settings:Buffer;revision:number}[]){
    const result=await invoke(bundle.server.program,'inspect',{settings:decode(codec,owner,settings),conversation,sender,...messageFacts(content)});
    if(typeof result!=='boolean')throw Error('plugin_response');
    if(result){
      await addGuards(db,owner,bundle.id,[{conversation,seq}]);
      if(bundle.access?.activeView && !(inherited && owner.toLowerCase()===sender.toLowerCase()))windows.observe(bundle.id,owner.toLowerCase(),conversation.toLowerCase(),catalog,Number(revision),seq,messageId);
      matched++;
    }
  }
  return matched;
}

// Challenges never migrate across operations, revisions, devices or providers.
export class ProtectionService {
  readonly permits=new OperationPermits();
  readonly windows=new ActiveViews();
  readonly displays=new DisplayGrants();
  private readonly sessions=new SettingsSessions();
  private readonly challenges=new Map<string,Challenge>();

  async run(pool:Pool,codec:MessageCodec,resolve:(db:PoolConnection)=>Promise<{bundle:Bundle;catalog:number}>,
    account:string,device:string,input:unknown,origin:string,login?:string,
    admit?:(kind:AccessMode|'activeView'|'closeDisplay'|'closeSettings',continuation:boolean)=>Promise<void>,requestId:string=randomUUID()):Promise<AccessResult> {
    const actor={sub:account,deviceId:device,sessionId:login??''};
    const selected=new Map<number,MessageContent>();
    const db=await pool.getConnection();
    let plugin='';
    let operation='', count=0, effect='';
    const audit=async(outcome:'success'|'denied')=>{
      const fields={plugin,operation,device,...(effect?{effect}:{}),...(count?{count:String(count)}:{})};
      await db.execute(`INSERT INTO audit_outbox (event_id,request_id,actor_id,action,target_type,target_id,outcome,metadata,occurred_at)
        VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'plugin.access','plugin',NULL,?,?,NOW(3))`,
        [randomUUID(),requestId,account,outcome,JSON.stringify(fields)]);
    };
    try {
      await db.beginTransaction();
      const {bundle,catalog}=await resolve(db);
      plugin=bundle.id;
      if(!bundle.server?.guard || !bundle.server.program || !bundle.permissions.includes('message.protect.v1'))throw Error('plugin_invalid');
      const contract=bundle.access;
      if(!contract)throw Error('plugin_invalid');
      const parsed=accessCommand(contract).safeParse(input);
      if(!parsed.success)throw Error('plugin_invalid');
      const {command,kind}=parsed.data;
      operation=command.action;
      const intent=command.operation;
      effect=intent?.type??'';
      count=intent?.seqs.length??command.seqs?.length??0;
      const display=command.display===true;
      if((display || kind==='activeView'||kind==='closeDisplay'||kind==='openChallenge'||kind==='openKey') && !login)throw Error('plugin_invalid');
      await admit?.(kind,typeof command.secret==='object');
      if(kind==='closeDisplay'){
        this.displays.close(actor,plugin,command.ticket,command.seq);
        await audit('success');
        await db.commit();
        return {};
      }
      const settingsTable='`'+pluginTableName(bundle.id,contract.table)+'`';
      const requireService=(service:NonNullable<Bundle['services']>[number])=>{
        if(!bundle.services?.includes(service))throw Error('plugin_invalid');
      };
      requireService('account.sealed.v1');
      const [rows]=await db.execute('SELECT settings,revision FROM '+settingsTable+' WHERE plugin_account_id=UUID_TO_BIN(?) AND slot=?'
        +(kind==='status'||kind==='guardCount'?'':' FOR UPDATE'),[account,'main']);
      const row=(rows as {settings:Buffer;revision:number}[])[0];
      const settings=row?decode(codec,account,row.settings):null;
      const revision=Number(row?.revision??0);
      const key=JSON.stringify([plugin,bundle.version,catalog,account,device,origin,login]);
      // A discoverable credential is indexed by RP and user handle. Separate
      // providers at the same origin must not overwrite each other's credential.
      const handle=createHash('sha256').update(JSON.stringify([plugin,account])).digest('base64url');
      const deviceRef=createHash('sha256').update(JSON.stringify([plugin,account,device])).digest('hex');
      let guards:Map<string,number[]>|undefined;
      let owned=0;
      if(intent){
        requireService('messages.authorize.v1');
        if(!contract.effects?.includes(intent.type) || !login || !row)throw Error('access_unavailable');
        if(kind!=='review' && command.revision!==revision)throw Error('plugin_stale');
        const [source]=await db.execute(`SELECT m.seq,BIN_TO_UUID(m.sender_account_id) sender ${visible}
          AND m.conversation_id=UUID_TO_BIN(?) AND m.seq IN (${intent.seqs.map(()=>'?').join(',')}) FOR SHARE`,
          [account,intent.conversation,...intent.seqs]);
        const selectedRows=source as {seq:number;sender:string}[];
        owned=selectedRows.filter(m=>m.sender.toLowerCase()===account.toLowerCase()).length;
        if(selectedRows.length!==intent.seqs.length || (selectionEffects[intent.type]==='withdraw' && owned!==selectedRows.length))
          throw Error('access_unavailable');
        if(intent.type==='message.forward'){
          const [target]=await db.execute('SELECT 1 FROM conversation_members WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?)',
            [account,intent.target]);
          if(!(target as unknown[]).length)throw Error('access_unavailable');
        }
        guards=await operationGuards(db,account,intent);
        if(!guards.has(plugin))throw Error('access_unavailable');
      }
      const collection=kind==='guardCount'||kind==='guardRead'||kind==='guardPage';
      if(collection||command.whole){
        if(!login||!contract.collection||!bundle.permissions.includes('message.collection.v1'))throw Error('plugin_invalid');
        requireService('messages.selection.v1');
      }
      // Read the account's guard index, never a client cache or an unrestricted
      // history scan. Count, previews and full display share the same visibility.
      const guarded=visible+` AND EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id=?)
        AND NOT EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id<>?)`;
      if(kind==='guardCount' || command.whole && kind!=='challenge'){
        const counting=kind==='guardCount';
        const [totals]=await db.execute((counting?'SELECT COUNT(*) total':'SELECT 1 total')+guarded+
          ' AND m.conversation_id=UUID_TO_BIN(?)'+(counting?'':' LIMIT 1'),
          [account,plugin,plugin,command.conversation]);
        const total=Number((totals as {total:number}[])[0]?.total??0);
        if(kind==='guardCount'){await db.commit();return {total};}
        if(!total)throw Error('access_unavailable');
      }
      if(kind==='guardRead'){
        const conversation=command.conversation.toLowerCase();
        const finish=this.displays.window(actor,command.ticket,key,revision,conversation);
        const [found]=await db.execute(`SELECT m.seq,m.body_ciphertext,m.content_format,
          ${replyGuard('cm.account_id')} reply_guard,
          (SELECT r.recalled_at FROM messages r WHERE r.conversation_id=m.conversation_id AND r.seq=m.reply_seq) reply_recalled
          ${guarded} AND m.conversation_id=UUID_TO_BIN(?) AND m.seq IN (${command.seqs.map(()=>'?').join(',')})
          ORDER BY m.seq FOR SHARE`,[account,plugin,plugin,conversation,...command.seqs]);
        const rows=(found as (HistoryRow&{reply_guard:string|null;reply_recalled:unknown})[]).map(m=>{
          const content=projectReply(codec.content(m),Boolean(m.reply_recalled),m.reply_guard);
          return {seq:Number(m.seq),content};
        });
        count=rows.length;
        await audit('success');
        await db.commit();
        return {display:finish(rows)};
      }
      if(kind==='activeView'){
        if(!contract.activeView||!bundle.permissions.includes('message.active.v1'))throw Error('plugin_invalid');
        const conversation=command.conversation.toLowerCase();
        const owner={...actor,plugin,conversation,catalog,revision,origin};
        if(command.phase==='open'){
          const [members]=await db.execute('SELECT 1 FROM conversation_members WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?)',[account,conversation]);
          if(!(members as unknown[]).length)throw Error('access_denied');
          const policy=row?await invoke(bundle.server.program,'activeView',{settings,conversation,deviceRef}):false;
          if(policy===false){await db.commit();return {};}
          operation='activeView.open';
          await audit('success');
          const activeView=this.windows.open(owner,policy);
          try{await db.commit();}catch(error){this.windows.resume(owner,activeView.ticket,true);throw error;}
          return {activeView};
        }
        const closing=command.phase==='close';
        const visit=this.windows.resume(owner,command.ticket,closing);
        if(closing){
          operation='activeView.close';
          await audit('success');
          await db.commit();
          return {};
        }
        const batch=visit.batch;
        if(batch.size){
          // No caller-specified sequence. Require the committed UUID, the original
          // provider, current visibility and no competing protection or hidden quote.
          const [found]=await db.execute(`SELECT m.seq,m.body_ciphertext,m.content_format,
            ${replyGuard('cm.account_id')} reply_guard,
            (SELECT r.recalled_at FROM messages r WHERE r.conversation_id=m.conversation_id AND r.seq=m.reply_seq) reply_recalled ${visible}
            AND m.conversation_id=UUID_TO_BIN(?) AND (m.seq,m.message_id) IN (${[...batch].map(()=>'(?,UUID_TO_BIN(?))').join(',')})
            AND EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id=?)
            AND NOT EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id<>?) ORDER BY m.seq FOR SHARE`,
            [account,conversation,...[...batch].flat(),plugin,plugin]);
          for(const m of found as (HistoryRow&{reply_guard:string|null;reply_recalled:unknown})[]){
            const content=projectReply(codec.content(m),Boolean(m.reply_recalled),m.reply_guard);
            selected.set(Number(m.seq),content);
          }
          count=selected.size;
          operation='activeView.display';
          if(count)await audit('success');
        }
        await db.commit();
        const activeView=visit.finish(command.activity===true);
        if(!selected.size)return {activeView};
        const rows=Array.from(selected,([seq,content])=>({seq,content}));
        const projection=this.displays.open(actor,plugin,conversation,rows,catalog,visit.alive);
        return {activeView,display:{...projection,ttlMs:activeView.ttlMs}};
      }
      const opening=(kind==='open'||kind==='openKey') && command.begin===true;
      const proof='secret' in command && typeof command.secret==='object' ? command.secret : undefined;
      if ((opening || proof) && (!login || !row || (opening && proof))) throw Error('plugin_invalid');
      const access=proof ? this.sessions.consume(proof.ticket,key,revision) : undefined;
      if(kind==='guardPage'){
        if(!access)throw Error('access_denied');
        const {cursor,scope}=command;
        let where='';
        const params:(string|number)[]=[account,plugin,plugin];
        if(scope!=='all'){where+=' AND m.conversation_id=UUID_TO_BIN(?)';params.push(scope);}
        if(cursor){
          if(cursor.scope!==scope||cursor.revision!==revision)throw Error('plugin_stale');
          where+=' AND (m.created_at,m.conversation_id,m.seq)<(CAST(? AS DATETIME(3)),UUID_TO_BIN(?),?)';
          params.push(cursor.created,cursor.conversation,cursor.seq);
        }
        const [found]=await db.execute(`SELECT BIN_TO_UUID(m.conversation_id) conversation_id,m.seq,
          DATE_FORMAT(m.created_at,'%Y-%m-%d %H:%i:%s.%f') created,UNIX_TIMESTAMP(m.created_at)*1000 sent_at,
          BIN_TO_UUID(m.sender_account_id) sender,m.body_ciphertext,m.content_format,
          ${replyGuard('cm.account_id')} reply_guard,
          (SELECT r.recalled_at FROM messages r WHERE r.conversation_id=m.conversation_id AND r.seq=m.reply_seq) reply_recalled
          ${guarded} ${where}
          ORDER BY m.created_at DESC,m.conversation_id DESC,m.seq DESC LIMIT 21`,params);
        const page=found as (HistoryRow&{sent_at:number;reply_guard:string|null;reply_recalled:unknown})[];
        const rows=page.slice(0,20).map(m=>{
          const content=projectReply(codec.content(m),Boolean(m.reply_recalled),m.reply_guard);
          return {conversation:m.conversation_id.toLowerCase(),seq:Number(m.seq),sentAt:Number(m.sent_at),
            sender:m.sender.toLowerCase(),content};
        });
        count=rows.length;
        await audit('success');
        await db.commit();
        const grant=this.sessions.issue(key,revision,access);
        if(!grant)throw Error('plugin_expired');
        const last=page[19];
        const more=page.length>20&&last?{cursor:{scope,revision,created:last.created,
          conversation:last.conversation_id,seq:Number(last.seq)}}:{};
        if(command.native&&contract.nativeCollection){
          const live=this.sessions.lifetime(grant.ticket);
          const items=rows.map(row=>{
            const {ticket}=this.displays.open(actor,plugin,row.conversation,[row],catalog,live);
            return ticket?{...row,ticket}:row;
          });
          return {grant,collectionView:{items,...more}};
        }
        const items=rows.map(m=>{
          const body=messageFacts(m.content);
          const kind=body.forward_group?'record' as const:body.attachment?'attachment' as const:'text' as const;
          return {conversation:m.conversation,seq:m.seq,sentAt:m.sentAt,
            own:m.sender===account.toLowerCase(),kind,preview:Array.from(body.text??'').slice(0,180).join('')};
        });
        return {grant,collection:{items,...more}};
      }
      if(kind==='closeSettings'){
        await audit('success');
        await db.commit();
        return {};
      }
      // No ticket or client-supplied authorization flag crosses into the guest.
      const guestCommand={...command,...(access?{secret:undefined}:{}),display:undefined,begin:undefined};
      // A challenge for a message must never authorize the settings document.
      const challengeKey=JSON.stringify([key,intent ? ['operation',intent,command.choice,command.confirmed,guards?.get(plugin)] : kind==='openChallenge'||kind==='openKey'?'settings':
        kind==='attest'||kind==='enroll'?'enrollment':command.whole?['conversation',command.conversation.toLowerCase()]:'selection']);
      const issue=(registration:boolean)=>{
        const now=Date.now();
        for(const [id,c] of this.challenges)if(c.expires<=now)this.challenges.delete(id);
        if(this.challenges.size>=512)this.challenges.delete(this.challenges.keys().next().value!);
        const data={challenge:randomPasskeyChallenge(),origin,rpId:rpIdForOrigin(origin),expires:now+300000,revision,registration,family:access?.family??null};
        this.challenges.set(challengeKey,data);
        return data;
      };
      const consume=(registration:boolean)=>{
        const item=this.challenges.get(challengeKey);
        this.challenges.delete(challengeKey);
        if(!item || item.revision!==revision || item.family!==(access?.family??null) || item.registration!==registration || item.expires<=Date.now() || item.origin!==origin)
          throw Error('access_passkey');
        return item;
      };
      const eligible=new Set<string>();
      const changes=new Map<string,number[]>();
      let history:HistoryRow[]|undefined, hasNext=false, scanned=0, credentials=0, verified=Boolean(access) && kind!=='attest', wrote=false;
      const options:Pick<AccessResult,'passkeyRegistration'|'passkeyAssertion'>={};
      const used=new Set<string>();
      const call=async(method:string,args:any)=>{
        if(method!=='history' && method!=='hash'){
          if(used.has(method))throw Error('plugin_host_limit');
          used.add(method);
        }
        if(intent && method!=='load' && !(kind==='authorize' && method==='verify') &&
          !(kind==='authorizeChallenge' && method==='assertionOptions') &&
          !(kind==='authorizeKey' && (method==='assert'||method==='update')))throw Error('plugin_invalid');
        switch(method){
          case 'load':return row?{settings:JSON.stringify(settings),revision}:null;
          case 'hash':
          case 'verify':{
            requireService('credentials.argon2.v1');
            if(!['open','create','manage','end','alternate','scan','enroll','view','release','authorize'].includes(kind))throw Error('plugin_invalid');
            if(++credentials>3)throw Error('plugin_host_limit');
            const secret=method==='hash'?args:args?.secret;
            if(typeof secret!=='string'||secret.length<10||secret.length>128)throw Error('plugin_input');
            if(method==='hash')return hashPassword(secret);
            if(access)throw Error('plugin_invalid');
            const supplied=kind==='alternate'?command[contract.alternateInput!]:command.secret;
            if(secret!==supplied)throw Error('access_denied');
            const verifier=settings?.[kind==='alternate'?contract.alternateField!:contract.passwordField];
            if(!verifier||args.verifier!==verifier||!/^\$argon2id\$v=19\$m=65536,t=3,p=1\$[a-zA-Z0-9+/]{22}\$[a-zA-Z0-9+/]{43}$/.test(verifier))throw Error('access_denied');
            verified=await verifyPassword(verifier,secret);
            return verified;
          }
          case 'registerOptions':case 'assertionOptions':{
            requireService('credentials.webauthn.v1');
            const registration=method==='registerOptions';
            if(registration ? kind!=='enroll'||!verified : kind!=='challenge'&&kind!=='openChallenge'&&kind!=='authorizeChallenge')throw Error('access_passkey');
            const keys:StoredPasskey[]=settings?.[contract.credentialsField!]??[];
            const {challenge,rpId}=issue(registration);
            const ids=keys.filter(k=>!k.rpId || k.rpId===rpId).map(({id})=>({type:'public-key' as const,id}));
            if(!registration && !ids.length)throw Error('access_passkey');
            if(!registration)return options.passkeyAssertion={challenge,rpId,timeout:300000,userVerification:'required',allowCredentials:ids};
            const [users]=await db.execute('SELECT username,nickname FROM users WHERE account_id=UUID_TO_BIN(?)',[account]);
            const user=(users as {username:string;nickname:string|null}[])[0];
            if(!user)throw Error('plugin_owner');
            return options.passkeyRegistration={challenge,rp:{id:rpId,name:'CloseChat'},user:{id:handle,name:user.username,displayName:user.nickname||user.username},
              pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],timeout:300000,attestation:'none',
              authenticatorSelection:{residentKey:'preferred',userVerification:'required'},excludeCredentials:ids};
          }
          case 'register':{
            requireService('credentials.webauthn.v1');
            if(kind!=='attest')throw Error('access_passkey');
            const record=verifyPasskeyRegistration(command.credential as import('@closechat/shared/plugins').PasskeyRegistrationCredential,consume(true));
            verified=true;
            return {...record,userHandle:handle};
          }
          case 'assert':{
            requireService('credentials.webauthn.v1');
            if(kind!=='viewKey'&&kind!=='releaseKey'&&kind!=='openKey'&&kind!=='authorizeKey')throw Error('access_passkey');
            const stored=(settings?.[contract.credentialsField!] as StoredPasskey[]|undefined)?.find(k=>k.id===command.credential.id);
            if(!stored)throw Error('access_passkey');
            const returned=(command.credential as AssertionCredential).userHandle;
            if(returned!=null&&returned!==(stored.userHandle??Buffer.from(account).toString('base64url')))throw Error('access_passkey');
            const count=verifyPasskeyAssertion(command.credential as AssertionCredential,consume(false),stored);
            if(kind==='authorizeKey')stored.signCount=count;
            verified=true;
            return count;
          }
          case 'insert':case 'update':{
            const creating=method==='insert';
            if(wrote || creating!==!row || (creating?kind!=='create':!verified)
              || typeof args!=='string'||Buffer.byteLength(args)>65536)throw Error('plugin_invalid');
            const value=JSON.parse(args);
            if(value.owner!==account)throw Error('plugin_owner');
            // Action approval may advance the verified counter, never edit policy or enroll a key.
            if(kind==='authorizeKey' && !isDeepStrictEqual(value,settings))throw Error('plugin_invalid');
            const sealed=codec.seal(Buffer.from(args));
            if(creating)await db.execute('INSERT INTO '+settingsTable+' (plugin_account_id,slot,settings,revision) VALUES (UUID_TO_BIN(?),?,?,1)',[account,'main',sealed]);
            else await db.execute('UPDATE '+settingsTable+' SET settings=?,revision=revision+1 WHERE plugin_account_id=UUID_TO_BIN(?) AND slot=?',[sealed,account,'main']);
            wrote=true;
            return;
          }
          case 'history':{
            requireService('messages.history.v1');
            if(kind!=='scan'||!verified)throw Error('access_denied');
            if(!history){
              const {scope,cursor}=command;
              if(cursor && (cursor.scope!==scope || cursor.revision!==revision))throw Error('plugin_stale');
              const params:(string|number)[]=[account];
              let where='';
              if(scope!=='all'){
                where+=' AND m.conversation_id=UUID_TO_BIN(?)';
                params.push(scope);
              }
              // A timestamp alone cannot distinguish simultaneous sends in different conversations.
              if(cursor){
                where+=' AND (m.created_at,m.conversation_id,m.seq)<(CAST(? AS DATETIME(3)),UUID_TO_BIN(?),?)';
                params.push(cursor.created,cursor.conversation,cursor.seq);
              }
              const [result]=await db.execute(`SELECT BIN_TO_UUID(m.conversation_id) conversation_id,m.seq,
                DATE_FORMAT(m.created_at,'%Y-%m-%d %H:%i:%s.%f') created,
                BIN_TO_UUID(m.sender_account_id) sender,m.body_ciphertext,m.content_format ${visible}
                AND NOT EXISTS (SELECT 1 FROM plugin_guards g WHERE ${guardMatch}) ${where}
                ORDER BY m.created_at DESC,m.conversation_id DESC,m.seq DESC LIMIT 1001`,params);
              history=result as HistoryRow[];
              hasNext=history.length>1000;
              if(hasNext)history.pop();
            }
            const page=[];
            let size=0;
            while(scanned<history.length && size<100000 && page.length<64) {
              const m=history[scanned++]!;
              const content=messageFacts(codec.content(m));
              eligible.add(m.conversation_id+':'+m.seq);
              size+=JSON.stringify(content).length;
              page.push({conversation_id:m.conversation_id,seq:Number(m.seq),sender:m.sender,content});
            }
            return {rows:page,more:scanned<history.length};
          }
          case 'selection':{
            requireService('messages.selection.v1');
            if(!command.seqs)throw Error('plugin_invalid');
            const releasing=kind==='release'||kind==='releaseKey';
            const revealing=kind==='view'||kind==='viewKey';
            if((releasing||revealing)&&!verified)throw Error('access_denied');
            if(command.whole)return [];
            const [result]=await db.execute(`SELECT m.seq,m.body_ciphertext,m.content_format,
              ${replyGuard('cm.account_id')} reply_guard,
              (SELECT r.recalled_at FROM messages r WHERE r.conversation_id=m.conversation_id AND r.seq=m.reply_seq) reply_recalled,
              EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id=?) guarded ${visible}
              AND (? OR NOT EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id<>?))
              AND m.conversation_id=UUID_TO_BIN(?) AND m.seq IN (${command.seqs.map(()=>'?').join(',')}) ORDER BY m.seq FOR UPDATE`,
              [plugin,account,releasing,plugin,command.conversation,...command.seqs]);
            return (result as (HistoryRow&{guarded:number; reply_guard:string|null; reply_recalled:unknown})[]).map(m=>{
              eligible.add(command.conversation+':'+m.seq);
              if(!m.guarded && kind!=='mark')throw Error('access_unavailable');
              if(!revealing)return {seq:Number(m.seq),guarded:Boolean(m.guarded),content:{text:''}};
              const content=projectReply(codec.content(m),Boolean(m.reply_recalled),m.reply_guard);
              if(display){
                selected.set(Number(m.seq),content);
                // Only the host composes the device projection. No media descriptor crosses the guest boundary.
                return {seq:Number(m.seq),guarded:true,content:{text:''}};
              }
              return {seq:Number(m.seq),guarded:Boolean(m.guarded),content:messageFacts(content)};
            });
          }
          case 'guards':{
            requireService('events.protection.v1');
            const locked=kind==='mark'||kind==='scan';
            if(!locked && (!verified||!['release','releaseKey'].includes(kind)))throw Error('access_denied');
            if(!Array.isArray(args)||!args.length||args.length>1000)throw Error('plugin_input');
            for(const item of args){
              if(typeof item.conversation!=='string'||!Number.isSafeInteger(item.seq)||item.locked!==locked||
                !eligible.delete(item.conversation+':'+item.seq))throw Error('plugin_invalid');
              const id=item.conversation.toLowerCase();
              if(!changes.has(id))changes.set(id,[]);
              changes.get(id)!.push(item.seq);
            }
            if(locked)await addGuards(db,account,plugin,args);
            else if(command.seqs)await db.execute('DELETE FROM plugin_guards WHERE account_id=UUID_TO_BIN(?) AND plugin_id=? AND conversation_id=UUID_TO_BIN(?) AND seq IN ('
              +args.map(()=>'?').join(',')+')',[account,plugin,command.conversation,...args.map(m=>m.seq)]);
            return;
          }
          default:throw Error('plugin_invalid');
        }
      };
      const parsedResult=protectionResultSchema.safeParse(await invokeProtection(bundle.server.program,
        {account,command:guestCommand,authorized:Boolean(access),deviceRef,...(guards && intent ? {
            guarded:guards.get(plugin), impact:{effect:selectionEffects[intent.type],owned,
              batch:intent.seqs.length>1,crossConversation:intent.type==='message.forward' &&
                intent.target.toLowerCase()!==intent.conversation.toLowerCase()},
          }:{}),
          ...(contract.credentialsField&&URL.canParse(origin)?{rpId:new URL(origin).hostname}:{}),
          nonce:randomBytes(16).toString('hex')},call));
      if(!parsedResult.success)throw Error('plugin_response');
      const {passkeyRegistration,passkeyAssertion,changes:ignored,prompt,decision,...data}=parsedResult.data;
      const outputs=contract.operations.find(op=>op.name===command.action)?.outputs??[];
      if(Object.keys(data).some(key=>!['preferences','rows'].includes(key) && !outputs.includes(key)))throw Error('plugin_response');
      const result:AccessResult={...options};
      Object.assign(result,data);
      const authorizing=kind==='authorize'||kind==='authorizeKey';
      if(Boolean(prompt)!==(kind==='review') || Boolean(decision)!==authorizing ||
        (decision==='inherit' && intent?.type!=='message.forward') ||
        (intent && Object.keys(data).length))throw Error('plugin_response');
      if(prompt && guards)result.review={prompt,revision,providers:[...guards.keys()]};
      if(!['review','authorizeChallenge','status','create','mark','challenge','openChallenge'].includes(kind)&&!verified)throw Error('access_denied');
      if(kind==='enroll'&&!options.passkeyRegistration || (kind==='authorizeChallenge'||kind==='openChallenge'||kind==='challenge')&&!options.passkeyAssertion || (kind==='openKey'||kind==='authorizeKey')&&!wrote ||
        kind==='create'&&!wrote || kind==='mark'&&!row)throw Error('plugin_response');
      const viewing=kind==='view'||kind==='viewKey';
      if(result.rows && (!verified || !viewing || !command.seqs ||
        result.rows.some(r=>!eligible.has(command.conversation+':'+r.seq))))throw Error('plugin_response');
      if(command.seqs && !viewing && changes.get(command.conversation.toLowerCase())?.length!==command.seqs.length)
        throw Error('plugin_response');
      if(changes.size) {
        result.changes=Array.from(changes,([conversation,seqs])=>({conversation,seqs}));
        result.marked=kind==='mark'||kind==='scan';
      }
      if(kind==='scan'){
        result.changes=Array.from(changes,([conversation,seqs])=>({conversation,seqs}));
        if(history && scanned!==history.length)throw Error('plugin_response');
        result.scanned=scanned;
        result.limited=hasNext;
        const last=history?.at(-1);
        if(hasNext && last)result.cursor={created:last.created,conversation:last.conversation_id,
          seq:Number(last.seq),revision,scope:command.scope};
        result.locked=result.changes.reduce((sum,c)=>sum+c.seqs.length,0);
      }
      if(command.whole && viewing && (!used.has('selection')||result.rows?.length!==0))throw Error('plugin_response');
      if(display && !command.whole && (!result.rows?.length || result.rows.some(r=>!selected.has(r.seq))))throw Error('plugin_response');
      if(kind!=='status')await audit(prompt?.blocked?'denied':'success');
      if(access && performance.now()>=access.expires)throw Error('plugin_expired');
      await db.commit();
      if(authorizing && intent && guards && login){
        result.permit=this.permits.issue({account,device,login,plugin,catalog,version:bundle.version,
          revision:revision+(wrote?1:0),operation:intent,guarded:guards.get(plugin)!,
          inherit:decision==='inherit',method:kind==='authorizeKey'?'passkey':'password'});
      }
      if(changes.size||wrote)this.windows.invalidate(account);
      if(changes.size || (wrote && kind!=='viewKey'))this.displays.invalidate(account);
      if(display && 'conversation' in command && result.rows){
        const rows=result.rows.map(({seq})=>({seq,content:selected.get(seq)!}));
        result.display=command.whole
          ?this.displays.openWindow(actor,plugin,command.conversation.toLowerCase(),catalog,key,revision+(wrote?1:0))
          :this.displays.open(actor,plugin,command.conversation,rows,catalog);
        delete result.rows;
      }
      if(opening || (access && kind!=='end')){
        const grant=this.sessions.issue(key,revision+(wrote?1:0),access);
        if(grant)result.grant=grant;
      }
      return result;
    }catch(error){
      await db.rollback();
      if(plugin && operation)await audit('denied');
      throw error;
    }finally{db.release();}
  }
}
