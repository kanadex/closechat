/*
 * Server entry for Veil: rule matching, guard inspection and the protected command
 * adapter used by the host's message protection service.
 */
import type { ProtectionCall } from '@closechat/plugin-sdk';
import { activate, executeCommand, type VeilSettings } from './server/state.ts';
import { matchesText } from './server/rules.ts';
import { createAdapter } from './server/adapter.ts';
import type { VeilCommand } from '@closechat/plugin-sdk';

export { activate, executeCommand };

export function inspect(input: { settings: VeilSettings; sender: string; conversation: string; text: string }) {
  return activate({ matches: matchesText }).matchesAnyRule(input.settings.rules, input.settings.owner, input.sender, input.conversation, input.text);
}

export async function protect(input: { account: string; command: VeilCommand; nonce: string }, call: ProtectionCall) {
  const { host, flush } = createAdapter(call, input.nonce);
  const result = await executeCommand(host, input.account, input.command);
  await flush();
  return result;
}
