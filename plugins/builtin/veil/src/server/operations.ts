import type { MessageOperation, OperationPrompt, OperationRequest, PasskeyAssertionCredential } from '@closechat/plugin-sdk';
import type { VeilCommand } from '../protocol.ts';
import type { VeilCommandHost, VeilSettings } from './state.ts';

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
  const summary = '其中 ' + count + ' 条已上锁。';
  switch(op.type) {
    case 'message.delete':
      return {title:title('删除'), hint:summary+'只删除自己的消息记录，原有保护仍然有效。',passkey};
    case 'message.recall':
      return {title:title('撤回'), hint:summary+'撤回后，双方都无法再查看这些消息。',passkey};
    case 'message.forward': {
      const hint=summary+'对方能收到完整内容。原消息继续上锁。';
      const confirmUnchecked='我确认本人的副本不继承原锁，仍按目标会话的自动规则处理';
      if(op.mode==='group')return {title:title('合并转发'),hint,passkey,confirmUnchecked,
        choice:{label:'为自己锁住整份聊天记录',initial:true}};
      switch(settings.forwardPolicy??'always') {
        case 'crossScopeOnly':
          if(op.conversation.toLowerCase()!==op.target.toLowerCase())
            return {title:'无法逐条转发',hint:'当前设置只允许在原会话逐条转发上锁消息。',passkey:false,blocked:true};
          break;
        case 'always':break;
        case 'never':return {title:title('逐条转发'),hint,passkey,confirmUnchecked};
        default:throw Error('plugin_invalid');
      }
      return {title:title('逐条转发'),hint:hint+'已上锁消息在本人的副本中继续上锁。',passkey};
    }
    default:throw Error('access_denied');
  }
}

export async function authorize(host:VeilCommandHost, account:string, deviceRef:string, command:ActionCommand,
  guarded?:number[], rpId?:string) {
  const row=await host.load(true);
  if(!row || !guarded?.length)throw Error('access_unavailable');
  const settings=host.decode(account,row.settings);
  const enabled=!settings.restrictedDevices?.includes(deviceRef) &&
    !!settings.passkeys?.some(key=>!key.rpId || key.rpId===rpId);
  const prompt=policy(settings,command.operation,guarded.length,enabled);
  if(command.action==='reviewAction')return {prompt};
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
