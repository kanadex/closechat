/*
 * Bind each request to the authenticated viewer and one reviewed package.
 * SQL, native credential verification and projection remain outside the guest.
 * A guest may only change guards for rows selected in this transaction.
 */
import { randomBytes,randomUUID } from 'node:crypto';
import type { Pool,PoolConnection } from 'mysql2/promise';
import type { MessageContent } from '@closechat/shared/protocol';
import { veilCommand, protectionResultSchema, type VeilResult } from '@closechat/shared/plugins';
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

type Challenge=WebAuthnExpectation & {expires:number;registration:boolean;revision:number};
type HistoryRow={conversation_id:string;seq:number;sender:string;body_ciphertext:Buffer;content_format:number};
const visible = ` FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
  LEFT JOIN message_visibility mv ON mv.account_id=cm.account_id AND mv.conversation_id=m.conversation_id AND mv.seq=m.seq
  WHERE cm.account_id=UUID_TO_BIN(?) AND m.chat_type='cloud' AND m.recalled_at IS NULL AND m.system_kind IS NULL
    AND mv.deleted_at IS NULL AND (m.audience_account_id IS NULL OR m.audience_account_id=cm.account_id)`;
const guardMatch='g.account_id=cm.account_id AND g.conversation_id=m.conversation_id AND g.seq=m.seq';

async function addGuards(db:PoolConnection, owner:string, plugin:string, rows:{conversation:string;seq:number}[]) {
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

export async function inspectMessage(db:PoolConnection,codec:MessageCodec,bundle:Bundle,conversation:string,seq:number,sender:string,text:string) {
  if(!text || !bundle.server?.guard || !bundle.server.program || !bundle.permissions.includes('message.observe.v1'))return;
  const settingsTable='`'+pluginTableName(bundle.id,'settings')+'`';
  const [rows]=await db.execute(`SELECT BIN_TO_UUID(a.plugin_account_id) owner,a.settings FROM ${settingsTable} a
    JOIN conversation_members cm ON cm.account_id=a.plugin_account_id WHERE cm.conversation_id=UUID_TO_BIN(?) FOR SHARE`,
    [conversation]);
  for(const {owner,settings} of rows as {owner:string;settings:Buffer}[]){
    const result=await invoke(bundle.server.program,'inspect',{settings:decode(codec,owner,settings),conversation,sender,text});
    if(typeof result!=='boolean')throw Error('plugin_response');
    if(result)await addGuards(db,owner,bundle.id,[{conversation,seq}]);
  }
}

// Challenges never migrate across operations, revisions, devices or providers.
export class ProtectionService {
  private readonly challenges=new Map<string,Challenge>();

  async run(pool:Pool,codec:MessageCodec,resolve:(db:PoolConnection)=>Promise<Bundle>,
    account:string,device:string,input:unknown,origin:string):Promise<VeilResult> {
    const parsed=veilCommand.safeParse(input);
    if(!parsed.success)throw Error('plugin_invalid');
    const command=parsed.data;
    const db=await pool.getConnection();
    let plugin='';
    const audit=async(outcome:'success'|'denied')=>{
      const fields={plugin,operation:command.action,device,...('seqs' in command?{count:String(command.seqs.length)}:{})};
      await db.execute(`INSERT INTO audit_outbox (event_id,request_id,actor_id,action,target_type,target_id,outcome,metadata,occurred_at)
        VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'plugin.access','plugin',NULL,?,?,NOW(3))`,
        [randomUUID(),randomUUID(),account,outcome,JSON.stringify(fields)]);
    };
    try {
      await db.beginTransaction();
      const bundle=await resolve(db);
      plugin=bundle.id;
      if(!bundle.server?.guard || !bundle.server.program || !bundle.permissions.includes('message.protect.v1'))throw Error('plugin_invalid');
      const settingsTable='`'+pluginTableName(bundle.id,'settings')+'`';
      const requireService=(service:NonNullable<Bundle['services']>[number])=>{
        if(!bundle.services?.includes(service))throw Error('plugin_invalid');
      };
      requireService('account.sealed.v1');
      const [rows]=await db.execute('SELECT settings,revision FROM '+settingsTable+' WHERE plugin_account_id=UUID_TO_BIN(?)'
        +(command.action==='status'?'':' FOR UPDATE'),[account]);
      const row=(rows as {settings:Buffer;revision:number}[])[0];
      const settings=row?decode(codec,account,row.settings):null;
      const revision=Number(row?.revision??0);
      const key=JSON.stringify([plugin,bundle.version,account,device]);
      const issue=(registration:boolean)=>{
        const now=Date.now();
        for(const [id,c] of this.challenges)if(c.expires<=now)this.challenges.delete(id);
        if(this.challenges.size>=512)this.challenges.delete(this.challenges.keys().next().value!);
        const data={challenge:randomPasskeyChallenge(),origin,rpId:rpIdForOrigin(origin),expires:now+300000,revision,registration};
        this.challenges.set(key,data);
        return data;
      };
      const consume=(registration:boolean)=>{
        const item=this.challenges.get(key);
        this.challenges.delete(key);
        if(!item || item.revision!==revision || item.registration!==registration || item.expires<=Date.now() || item.origin!==origin)
          throw Error('veil_passkey');
        return item;
      };
      const eligible=new Set<string>();
      const changes=new Map<string,number[]>();
      let history:HistoryRow[]|undefined, scanned=0, credentials=0, verified=false, wrote=false;
      const options:Pick<VeilResult,'passkeyRegistration'|'passkeyAssertion'>={};
      const used=new Set<string>();
      const call=async(method:string,args:any)=>{
        if(method!=='history' && method!=='hash'){
          if(used.has(method))throw Error('plugin_host_limit');
          used.add(method);
        }
        switch(method){
          case 'load':return row?{settings:JSON.stringify(settings),revision}:null;
          case 'hash':
          case 'verify':{
            requireService('credentials.argon2.v1');
            if(++credentials>3)throw Error('plugin_host_limit');
            const secret=method==='hash'?args:args?.secret;
            if(typeof secret!=='string'||secret.length<10||secret.length>128)throw Error('plugin_input');
            if(method==='hash')return hashPassword(secret);
            const supplied=command.action==='recover'?command.recovery:'secret' in command?command.secret:null;
            if(secret!==supplied)throw Error('veil_denied');
            const verifier=command.action==='recover'?settings?.recovery:settings?.verifier;
            if(!verifier||args.verifier!==verifier||!/^\$argon2id\$v=19\$m=65536,t=3,p=1\$[a-zA-Z0-9+/]{22}\$[a-zA-Z0-9+/]{43}$/.test(verifier))throw Error('veil_denied');
            verified=await verifyPassword(verifier,secret);
            return verified;
          }
          case 'registerOptions':case 'assertionOptions':{
            requireService('credentials.webauthn.v1');
            const registration=method==='registerOptions';
            if(command.action!==(registration?'passkeyRegisterStart':'passkeyUnlockStart') || (registration&&!verified))throw Error('veil_passkey');
            const keys:StoredPasskey[]=settings?.passkeys??[];
            const ids=keys.map(({id})=>({type:'public-key' as const,id}));
            const {challenge,rpId}=issue(registration);
            if(!registration)return options.passkeyAssertion={challenge,rpId,timeout:300000,userVerification:'required',allowCredentials:ids};
            const [users]=await db.execute('SELECT username,nickname FROM users WHERE account_id=UUID_TO_BIN(?)',[account]);
            const user=(users as {username:string;nickname:string|null}[])[0];
            if(!user)throw Error('plugin_owner');
            return options.passkeyRegistration={challenge,rp:{id:rpId,name:'CloseChat'},user:{id:Buffer.from(account).toString('base64url'),name:user.username,displayName:user.nickname||user.username},
              pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],timeout:300000,attestation:'none',
              authenticatorSelection:{authenticatorAttachment:'platform',residentKey:'discouraged',userVerification:'required'},excludeCredentials:ids};
          }
          case 'register':{
            requireService('credentials.webauthn.v1');
            if(command.action!=='passkeyRegisterFinish')throw Error('veil_passkey');
            const record=verifyPasskeyRegistration(command.credential,consume(true));
            verified=true;
            return record;
          }
          case 'assert':{
            requireService('credentials.webauthn.v1');
            if(command.action!=='passkeyReveal'&&command.action!=='passkeyRelease')throw Error('veil_passkey');
            const stored=(settings?.passkeys as StoredPasskey[]|undefined)?.find(k=>k.id===command.credential.id);
            if(!stored)throw Error('veil_passkey');
            const count=verifyPasskeyAssertion(command.credential as AssertionCredential,consume(false),stored);
            verified=true;
            return count;
          }
          case 'insert':case 'update':{
            const creating=method==='insert';
            if(wrote || creating!==!row || (creating?command.action!=='setup':!verified)
              || typeof args!=='string'||Buffer.byteLength(args)>65536)throw Error('plugin_invalid');
            const value=JSON.parse(args);
            if(value.owner!==account)throw Error('plugin_owner');
            const sealed=codec.seal(Buffer.from(args));
            if(creating)await db.execute('INSERT INTO '+settingsTable+' (plugin_account_id,slot,settings,revision) VALUES (UUID_TO_BIN(?),?,?,1)',[account,'main',sealed]);
            else await db.execute('UPDATE '+settingsTable+' SET settings=?,revision=revision+1 WHERE plugin_account_id=UUID_TO_BIN(?) AND slot=?',[sealed,account,'main']);
            wrote=true;
            return;
          }
          case 'history':{
            requireService('messages.history.v1');
            if(command.action!=='scan'||!verified)throw Error('veil_denied');
            if(!history){
              const all=command.scope==='all';
              const [result]=await db.execute(`SELECT BIN_TO_UUID(m.conversation_id) conversation_id,m.seq,
                BIN_TO_UUID(m.sender_account_id) sender,m.body_ciphertext,m.content_format ${visible}
                AND NOT EXISTS (SELECT 1 FROM plugin_guards g WHERE ${guardMatch}) `
                +(all?'':' AND m.conversation_id=UUID_TO_BIN(?) ')+' ORDER BY m.created_at DESC,m.seq DESC LIMIT 1000',
                all?[account]:[account,command.scope]);
              history=result as HistoryRow[];
            }
            const page=[];
            let size=0;
            while(scanned<history.length && size<100000 && page.length<64) {
              const m=history[scanned++]!;
              const text=codec.content(m).text;
              eligible.add(m.conversation_id+':'+m.seq);
              size+=JSON.stringify(text).length;
              page.push({conversation_id:m.conversation_id,seq:Number(m.seq),sender:m.sender,content:{text}});
            }
            return {rows:page,more:scanned<history.length};
          }
          case 'selection':{
            requireService('messages.selection.v1');
            if(!('seqs' in command))throw Error('plugin_invalid');
            const releasing=command.action==='release'||command.action==='passkeyRelease';
            const revealing=command.action==='reveal'||command.action==='passkeyReveal';
            if((releasing||revealing)&&!verified)throw Error('veil_denied');
            const [result]=await db.execute(`SELECT m.seq,m.body_ciphertext,m.content_format,
              EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id=?) guarded ${visible}
              AND (? OR NOT EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guardMatch} AND g.plugin_id<>?))
              AND m.conversation_id=UUID_TO_BIN(?) AND m.seq IN (${command.seqs.map(()=>'?').join(',')}) ORDER BY m.seq FOR UPDATE`,
              [plugin,account,releasing,plugin,command.conversation,...command.seqs]);
            return (result as (HistoryRow&{guarded:number})[]).map(m=>{
              eligible.add(command.conversation+':'+m.seq);
              if(!m.guarded && command.action!=='lock')throw Error('veil_unavailable');
              if(!revealing)return {seq:Number(m.seq),guarded:Boolean(m.guarded),content:{text:''}};
              const content=codec.content(m);
              return {seq:Number(m.seq),guarded:Boolean(m.guarded),content:{text:content.text,forward_group:Boolean(content.forward_group)}};
            });
          }
          case 'guards':{
            requireService('events.protection.v1');
            const locked=command.action==='lock'||command.action==='scan';
            if(!locked && (!verified||!['release','passkeyRelease'].includes(command.action)))throw Error('veil_denied');
            if(!Array.isArray(args)||!args.length||args.length>1000)throw Error('plugin_input');
            for(const item of args){
              if(typeof item.conversation!=='string'||!Number.isSafeInteger(item.seq)||item.locked!==locked||
                !eligible.delete(item.conversation+':'+item.seq))throw Error('plugin_invalid');
              const id=item.conversation.toLowerCase();
              if(!changes.has(id))changes.set(id,[]);
              changes.get(id)!.push(item.seq);
            }
            if(locked)await addGuards(db,account,plugin,args);
            else if('seqs' in command)await db.execute('DELETE FROM plugin_guards WHERE account_id=UUID_TO_BIN(?) AND plugin_id=? AND conversation_id=UUID_TO_BIN(?) AND seq IN ('
              +args.map(()=>'?').join(',')+')',[account,plugin,command.conversation,...args.map(m=>m.seq)]);
            return;
          }
          default:throw Error('plugin_invalid');
        }
      };
      const parsedResult=protectionResultSchema.safeParse(await invokeProtection(bundle.server.program,
        {account,command,nonce:randomBytes(16).toString('hex')},call));
      if(!parsedResult.success)throw Error('plugin_response');
      const {passkeyRegistration,passkeyAssertion,changes:ignored,...data}=parsedResult.data;
      const result={...data,...options} as VeilResult;
      if(!['status','setup','lock','passkeyUnlockStart'].includes(command.action)&&!verified)throw Error('veil_denied');
      if(command.action==='passkeyRegisterStart'&&!options.passkeyRegistration ||
        command.action==='passkeyUnlockStart'&&!options.passkeyAssertion ||
        command.action==='setup'&&!wrote || command.action==='lock'&&!row ||
        result.rules&&command.action!=='settings' ||
        result.recoveryCode&&!['setup','recover','rotate','newRecovery'].includes(command.action))throw Error('plugin_response');
      if(result.rows && (!verified || !('seqs' in command) || !['reveal','passkeyReveal'].includes(command.action)
        || result.rows.some(r=>!eligible.has(command.conversation+':'+r.seq))))throw Error('plugin_response');
      if('seqs' in command && !['reveal','passkeyReveal'].includes(command.action)
        && changes.get(command.conversation.toLowerCase())?.length!==command.seqs.length)throw Error('plugin_response');
      if(command.action==='scan'){
        result.changes=Array.from(changes,([conversation,seqs])=>({conversation,seqs}));
        result.scanned=scanned;
        result.locked=result.changes.reduce((sum,c)=>sum+c.seqs.length,0);
      }
      if(command.action!=='status')await audit('success');
      await db.commit();
      return result;
    }catch(error){
      await db.rollback();
      if(plugin)await audit('denied');
      throw error;
    }finally{db.release();}
  }
}
