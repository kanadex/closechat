import type { MessageOperation, OperationPrompt, OperationRequest, PasskeyAssertionCredential } from '@closechat/plugin-sdk';
import { passkeyActions, type VeilCommand } from '../protocol.ts';
import { passkeySummaries, type VeilCommandHost, type VeilSettings } from './state.ts';

export type ActionCommand =
  | { action:'reviewAction'; operation:MessageOperation }
  | (OperationRequest & (
      | { action:'approveAction'; secret:string }
      | { action:'actionKeyStart' }
      | { action:'actionKeyFinish'; credential:PasskeyAssertionCredential }
    ));

export function isAction(command:VeilCommand | ActionCommand):command is ActionCommand {
  return 'operation' in command;
}

function policy(settings:VeilSettings, op:MessageOperation, count:number, passkey:boolean):OperationPrompt {
  const title = (label:string) => '验证后' + label + ' ' + op.seqs.length + ' 条消息';
  const summary = '有 ' + count + ' 条消息已上锁。';
  switch(op.type) {
    case 'message.delete':
      return {title:title('删除'), hint:summary+'消息将移入你的回收站，仍受保护。对方的记录不受影响。',passkey};
    case 'message.recall':
      return {title:title('撤回'), hint:summary+'撤回后，双方都无法再查看这些消息。',passkey};
    case 'message.forward': {
      const hint=summary+'对方将收到完整内容，原消息仍受保护。';
      const confirmUnchecked='我确认自己的副本不沿用原锁，目标会话的自动上锁规则仍然生效';
      if(op.mode==='group')return {title:title('合并转发'),hint,passkey,confirmUnchecked,
        choice:{label:'给我这边的整份聊天记录上锁',initial:true}};
      switch(settings.forwardPolicy??'always') {
        case 'crossScopeOnly':
          if(op.conversation.toLowerCase()!==op.target.toLowerCase())
            return {title:'无法逐条转发',hint:'当前设置只允许在原会话逐条转发上锁消息。',passkey:false,blocked:true};
          break;
        case 'always':break;
        case 'never':return {title:title('逐条转发'),hint,passkey,confirmUnchecked};
        default:throw Error('plugin_invalid');
      }
      return {title:title('逐条转发'),hint:hint+'目标会话中的副本也会继续上锁。',settingsLink:'更改',passkey};
    }
    default:throw Error('access_denied');
  }
}

export async function authorize(host:VeilCommandHost, account:string, deviceRef:string, command:ActionCommand,
  guarded?:number[], rpId?:string) {
  const row=await host.load(true);
  if(!row || !guarded?.length)throw Error('access_unavailable');
  const settings=host.decode(account,row.settings);
  const {passkey:enabled, passkeySetup} = passkeyActions(
    passkeySummaries(settings.passkeys,deviceRef,rpId), settings.restrictedDevices?.includes(deviceRef));
  const prompt=policy(settings,command.operation,guarded.length,enabled);
  if(command.action==='reviewAction'){
    if(passkeySetup && !prompt.blocked)prompt.passkeySetup=passkeySetup;
    return {prompt};
  }
  if(prompt.blocked)throw Error('access_denied');
  if(row.revision!==command.revision)throw Error('plugin_stale');
  if(Boolean(prompt.choice)!==(typeof command.choice==='boolean'))throw Error('plugin_invalid');
  const waive=Boolean(prompt.confirmUnchecked && !command.choice);
  if(waive!==(command.confirmed===true))throw Error('access_denied');
  if(command.action==='approveAction'){
    if(!await host.verify(settings.verifier,command.secret))throw Error('access_denied');
  }else{
    if(!enabled || !settings.passkeys)throw Error('access_passkey');
    if(command.action==='actionKeyStart'){
      await host.passkeyAssertionOptions(settings.passkeys);
      return {};
    }
    await host.passkeyAssertionVerify(command.credential,settings.passkeys);
    await host.update(account,host.encode(account,settings));
  }
  return {decision:command.operation.type==='message.forward' && !waive ? 'inherit' : 'allow'};
}
