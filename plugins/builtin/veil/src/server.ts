/*
 * Server entry for Veil: rule matching, guard inspection and the protected command
 * adapter used by the host's message protection service.
 */
import type { ActiveView, ProtectionCall } from '@closechat/plugin-sdk';
import { activate, executeCommand, type VeilSettings } from './server/state.ts';
import { matchesAnyRule, matchesText } from './server/rules.ts';
import { authorize, isAction, type ActionCommand } from './server/operations.ts';
import { createAdapter } from './server/adapter.ts';
import { validate, type VeilCommand } from './protocol.ts';

export { activate, executeCommand };

// Only automatic rules for this conversation participate. The host binds
// the result to this exact sealed revision, device and foreground visit.
export const activeView:ActiveView<VeilSettings>=({settings,conversation,deviceRef})=>{
  if(settings.restrictedDevices?.includes(deviceRef))return false;
  const key=conversation.toLowerCase();
  if(!settings.rules.some(r=>!r.conversation||r.conversation.toLowerCase()===key))return false;
  const mode=settings.timing?.[key]??settings.timing?.all;
  if(mode==='leave')return 0;
  return mode==='60'||mode==='300'||mode==='900'?Number(mode):false;
};

export function inspect(input: { settings: VeilSettings; sender: string; conversation: string; text: string; attachment?: boolean; forward_group?: boolean }) {
  return matchesAnyRule(input.settings.rules, input.settings.owner, input.sender, input.conversation, input.text, matchesText, input);
}

export async function protect(input: { account: string; deviceRef: string; rpId?: string; authorized?: boolean; command: VeilCommand | ActionCommand; guarded?:number[]; nonce: string }, call: ProtectionCall) {
  const { host, flush } = createAdapter(call, input.nonce);
  if(isAction(input.command))return authorize(host,input.account,input.deviceRef,input.command,input.guarded,input.rpId);
  validate(input.command);
  const result = await executeCommand(host, input.account, input.command, input.deviceRef, input.authorized, input.rpId);
  await flush();
  return result;
}
