/*
 * Veil rule engine and command state machine. The host adapter supplies decoded
 * content, encrypted settings, passkey verification and guard writes; no database
 * handle, device key or browser object enters this module.
 */
import type { MessageContent, PasskeyAssertionCredential, PasskeyAssertionOptions, PasskeyRegistrationCredential,
  PasskeyRegistrationOptions } from '@closechat/plugin-sdk';
import type { ForwardPolicy, Rule, VeilCommand, VeilPasskeySummary, VeilResult } from '../protocol.ts';
import { matchesAnyRule, matchesRule, revealLabel } from './rules.ts';

export interface VeilPasskey { rpId?:string; userHandle?:string; deviceRef?: string; id: string; publicKey: string; createdAt: number; signCount: number }
export interface VeilSettings { forwardPolicy?:ForwardPolicy; timing?:import('../protocol.ts').Timing; motion?: boolean; restrictedDevices?: string[]; owner: string; verifier: string; rules: Rule[]; recovery?: string; passkeys?: VeilPasskey[] }
export function passkeySummaries(passkeys: readonly VeilPasskey[] | undefined, deviceRef?:string, rpId?:string): VeilPasskeySummary[] {
  return (passkeys ?? []).map(({ id, createdAt, signCount, deviceRef: registered, rpId: site }) => ({
    id, createdAt, signCount,
    ...(site ? { currentSite: site === rpId } : {}),
    ...(registered && deviceRef ? { currentDevice: registered === deviceRef } : {}),
  }));
}

export interface VeilStoredSettings { settings: string; revision: number }
export interface VeilScanRow { conversation_id: string; seq: number; sender: string; content: MessageContent }
export interface VeilSelectedRow { seq: number; guarded: boolean; content: MessageContent }
export interface VeilCommandHost {
  matches(text: string, keyword: string, gap: number): boolean;
  hash(secret: string): Promise<string>;
  verify(verifier: string, secret: string): Promise<boolean>;
  random(): string;
  passkeyRegisterOptions(exclude: readonly string[]): Promise<PasskeyRegistrationOptions>;
  passkeyRegisterVerify(credential: PasskeyRegistrationCredential): Promise<VeilPasskey>;
  passkeyAssertionOptions(passkeys: readonly VeilPasskey[]): Promise<PasskeyAssertionOptions>;
  passkeyAssertionVerify(credential: PasskeyAssertionCredential, passkeys: readonly VeilPasskey[]): Promise<void>;
  load(lock: boolean): Promise<VeilStoredSettings | null>;
  decode(owner: string, data: string): VeilSettings;
  encode(owner: string, settings: VeilSettings): string;
  insert(owner: string, data: string): Promise<void>;
  update(owner: string, data: string): Promise<void>;
  scan(account: string, scope: 'all' | string, limit: number): Promise<VeilScanRow[]> | AsyncIterable<VeilScanRow>;
  select(account: string, conversation: string, seqs: number[]): Promise<VeilSelectedRow[]>;
  addGuard(account: string, conversation: string, seq: number): Promise<void>;
  removeGuard(account: string, conversation: string, seq: number): Promise<void>;
}

export function activate(host: { matches: (text: string, keyword: string, gap: number) => boolean }) {
  return {
    matchesRule: (rule: Rule, owner: string, sender: string, conversation: string, text: string) =>
      matchesRule(rule, owner, sender, conversation, text, host.matches),
    matchesAnyRule: (rules: readonly Rule[], owner: string, sender: string, conversation: string, text: string) =>
      matchesAnyRule(rules, owner, sender, conversation, text, host.matches),
    revealLabel,
  };
}

/** Applies one parsed command to the account's Veil state. */
export async function executeCommand(host: VeilCommandHost, account: string, command: VeilCommand, deviceRef?: string, authorized = false, rpId?: string): Promise<VeilResult> {
  const row = await host.load(command.action !== 'status');
  if (command.action === 'status') {
    if (!row) return { configured: false };
    const settings = host.decode(account, row.settings);
    return { configured: true, preferences:{motion:settings.motion!==false}, ...(deviceRef ? { restricted: settings.restrictedDevices?.includes(deviceRef) ?? false } : {}),
      recoveryAvailable: Boolean(settings.recovery), passkeys: passkeySummaries(settings.passkeys,deviceRef,rpId) };
  }
  const encode = (settings: VeilSettings) => host.encode(account, settings);
  if (command.action === 'setup') {
    if (row || !command.secret.trim()) throw Error('plugin_conflict');
    const recovery = host.random();
    await host.insert(account, encode({ owner: account, verifier: await host.hash(command.secret), rules: [], recovery: await host.hash(recovery) }));
    return { configured: true, recoveryAvailable: true, recoveryCode: recovery };
  }
  if (!row) throw Error('access_unconfigured');
  const settings = host.decode(account, row.settings);
  const preferences = { motion: settings.motion !== false };
  if (deviceRef && settings.restrictedDevices?.includes(deviceRef)
    && ['passkeyRegisterStart','passkeyRegisterFinish','settingsKeyStart','settingsKeyFinish','passkeyUnlockStart','passkeyReveal','passkeyRelease'].includes(command.action)) {
    throw Error('access_passkey');
  }
  if (command.action === 'recover') {
    if (!settings.recovery || !await host.verify(settings.recovery, command.recovery)) throw Error('access_denied');
    const recovery = host.random();
    settings.passkeys = [];
    settings.verifier = await host.hash(command.secret);
    settings.recovery = await host.hash(recovery);
    await host.update(account, encode(settings));
    return { configured: true, recoveryAvailable: true, revision: row.revision + 1, recoveryCode: recovery, passkeys: [] };
  }
  const settingsResult=(revision:number):VeilResult=>({
    configured:true,preferences,forwardPolicy:settings.forwardPolicy??'always',recoveryAvailable:Boolean(settings.recovery),rules:settings.rules,revision,...(settings.timing?{timing:settings.timing}:{}),
    passkeys:passkeySummaries(settings.passkeys,deviceRef,rpId),
  });
  if(command.action==='settingsKeyFinish'){
    if(!settings.passkeys?.length)throw Error('access_passkey');
    await host.passkeyAssertionVerify(command.credential,settings.passkeys);
    // Persist the authenticator counter before issuing the first settings grant.
    await host.update(account,encode(settings));
    return settingsResult(row.revision+1);
  }
  if (command.action === 'settingsKeyStart' || command.action === 'passkeyUnlockStart') {
    if (!settings.passkeys?.length) throw Error('access_passkey');
    return { configured: true, passkeyAssertion: await host.passkeyAssertionOptions(settings.passkeys) };
  }
  if (command.action === 'passkeyRegisterFinish') {
    const record = await host.passkeyRegisterVerify(command.credential);
    if (settings.passkeys?.some(passkey => passkey.id === record.id)) throw Error('plugin_conflict');
    if ((settings.passkeys?.length ?? 0) >= 16) throw Error('plugin_limit');
    settings.passkeys = [...(settings.passkeys ?? []), deviceRef ? { ...record, deviceRef } : record];
    await host.update(account, encode(settings));
    return { configured: true, revision: row.revision + 1, passkeys: passkeySummaries(settings.passkeys,deviceRef,rpId) };
  }
  if (command.action === 'passkeyReveal' || command.action === 'passkeyRelease') {
    if (!settings.passkeys?.length) throw Error('access_passkey');
    await host.passkeyAssertionVerify(command.credential, settings.passkeys);
    const selected = await host.select(account, command.conversation, command.seqs);
    if (selected.length !== command.seqs.length || selected.some(item => !item.guarded)) throw Error('access_unavailable');
    await host.update(account, encode(settings));
    if (command.action === 'passkeyReveal') {
      return { configured: true, preferences, rows: selected.map(item => ({ seq: Number(item.seq), text: revealLabel(item.content) })) };
    }
    for (const seq of command.seqs) await host.removeGuard(account, command.conversation, seq);
    return { configured: true, preferences };
  }
  if (['settings','configure','rotate','newRecovery','passkeyRegisterStart','devicePolicy','passkeyRemove','scan'].includes(command.action)) {
    if (!authorized && (!('secret' in command) || typeof command.secret !== 'string'
      || !await host.verify(settings.verifier, command.secret))) throw Error('access_denied');
  } else if ('secret' in command && !await host.verify(settings.verifier, command.secret)) throw Error('access_denied');
  if (command.action === 'devicePolicy') {
    if (!deviceRef) throw Error('plugin_invalid');
    const restricted = new Set(settings.restrictedDevices ?? []);
    if (command.restricted) {
      restricted.add(deviceRef);
      if (restricted.size > 128) throw Error('plugin_limit');
      settings.passkeys = (settings.passkeys ?? []).filter(item => item.deviceRef !== deviceRef);
    } else restricted.delete(deviceRef);
    settings.restrictedDevices = [...restricted];
    await host.update(account, encode(settings));
    return { configured: true, restricted: command.restricted, revision: row.revision + 1, passkeys: passkeySummaries(settings.passkeys,deviceRef,rpId) };
  }
  if (command.action === 'settings') return settingsResult(row.revision);
  if (command.action === 'configure') {
    if (row.revision !== command.revision) throw Error('plugin_stale');
    if (command.preferences && Object.keys(command.preferences).some(key => key !== 'motion')) throw Error('plugin_invalid');
    settings.motion = command.preferences?.motion ?? preferences.motion;
    if(command.timing)settings.timing=command.timing;
    if(command.forwardPolicy)settings.forwardPolicy=command.forwardPolicy;
    settings.rules = command.rules;
    await host.update(account, encode(settings));
    return { configured: true, forwardPolicy:settings.forwardPolicy??'always', preferences: { motion: settings.motion }, revision: row.revision + 1 };
  }
  if (command.action === 'rotate') {
    if (!command.next.trim()) throw Error('plugin_invalid');
    settings.verifier = await host.hash(command.next);
    const recovery = host.random();
    settings.recovery = await host.hash(recovery);
    await host.update(account, encode(settings));
    return { configured: true, recoveryAvailable: true, revision: row.revision + 1, recoveryCode: recovery };
  }
  if (command.action === 'newRecovery') {
    const recovery = host.random();
    settings.recovery = await host.hash(recovery);
    await host.update(account, encode(settings));
    return { configured: true, recoveryAvailable: true, revision: row.revision + 1, recoveryCode: recovery };
  }
  if (command.action === 'passkeyRegisterStart') {
    if ((settings.passkeys?.length ?? 0) >= 16) throw Error('plugin_limit');
    return { configured: true, passkeyRegistration: await host.passkeyRegisterOptions((settings.passkeys ?? []).map(passkey => passkey.id)) };
  }
  if (command.action === 'passkeyRemove') {
    const next = (settings.passkeys ?? []).filter(passkey => passkey.id !== command.id);
    if (next.length === (settings.passkeys?.length ?? 0)) throw Error('plugin_invalid');
    settings.passkeys = next;
    await host.update(account, encode(settings));
    return { configured: true, revision: row.revision + 1, passkeys: passkeySummaries(settings.passkeys,deviceRef,rpId) };
  }
  if (command.action === 'scan') {
    if (!settings.rules.length) return { configured: true, scanned: 0, locked: 0, changes: [] };
    const limit = 1000;
    const rows = await host.scan(account, command.scope, limit);
    const changes = new Map<string, number[]>();
    let locked = 0, scanned = 0;
    for await (const message of rows) {
      scanned++;
      if (!matchesAnyRule(settings.rules, account, message.sender, message.conversation_id, message.content.text, host.matches, message.content)) continue;
      await host.addGuard(account, message.conversation_id, Number(message.seq));
      locked++;
      const key = message.conversation_id.toLowerCase();
      changes.set(key, [...(changes.get(key) ?? []), Number(message.seq)]);
    }
    return { configured: true, scanned, locked, limited: scanned === limit,
      changes: [...changes].map(([conversation, seqs]) => ({ conversation, seqs })) };
  }
  const { conversation, seqs } = command;
  const selected = await host.select(account, conversation, seqs);
  if (selected.length !== seqs.length || (command.action !== 'lock' && selected.some(item => !item.guarded))) throw Error('access_unavailable');
  if (command.action === 'reveal') {
    return { configured: true, preferences, rows: selected.map(item => ({ seq: Number(item.seq), text: revealLabel(item.content) })) };
  }
  for (const seq of seqs) {
    if (command.action === 'lock') await host.addGuard(account, conversation, seq);
    else await host.removeGuard(account, conversation, seq);
  }
  return { configured: true, preferences };
}
