/*
 * Veil rule engine and command state machine. The host adapter supplies decoded
 * content, encrypted settings, passkey verification and guard writes; no database
 * handle, device key or browser object enters this module.
 */
import type { MessageContent, PasskeyAssertionCredential, PasskeyAssertionOptions, PasskeyRegistrationCredential,
  PasskeyRegistrationOptions, Rule, VeilCommand, VeilPasskeySummary, VeilResult } from '@closechat/plugin-sdk';
import { matchesAnyRule, matchesRule, revealLabel } from './rules.ts';

export interface VeilPasskey { id: string; publicKey: string; createdAt: number; signCount: number }
export interface VeilSettings { owner: string; verifier: string; rules: Rule[]; recovery?: string; passkeys?: VeilPasskey[] }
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
export async function executeCommand(host: VeilCommandHost, account: string, command: VeilCommand): Promise<VeilResult> {
  const { matchesAnyRule } = activate(host);
  const summaries = (passkeys: readonly VeilPasskey[] | undefined): VeilPasskeySummary[] =>
    (passkeys ?? []).map(({ id, createdAt, signCount }) => ({ id, createdAt, signCount }));
  const row = await host.load(command.action !== 'status');
  if (command.action === 'status') {
    if (!row) return { configured: false };
    const settings = host.decode(account, row.settings);
    return { configured: true, recoveryAvailable: Boolean(settings.recovery), passkeys: summaries(settings.passkeys) };
  }
  const encode = (settings: VeilSettings) => host.encode(account, settings);
  if (command.action === 'setup') {
    if (row || !command.secret.trim()) throw Error('plugin_conflict');
    const recovery = host.random();
    await host.insert(account, encode({ owner: account, verifier: await host.hash(command.secret), rules: [], recovery: await host.hash(recovery) }));
    return { configured: true, recoveryAvailable: true, recoveryCode: recovery };
  }
  if (!row) throw Error('veil_setup');
  const settings = host.decode(account, row.settings);
  if (command.action === 'recover') {
    if (!settings.recovery || !await host.verify(settings.recovery, command.recovery)) throw Error('veil_denied');
    const recovery = host.random();
    settings.verifier = await host.hash(command.secret);
    settings.recovery = await host.hash(recovery);
    await host.update(account, encode(settings));
    return { configured: true, recoveryAvailable: true, revision: row.revision + 1, recoveryCode: recovery };
  }
  if (command.action === 'passkeyUnlockStart') {
    if (!settings.passkeys?.length) throw Error('veil_passkey');
    return { configured: true, passkeyAssertion: await host.passkeyAssertionOptions(settings.passkeys) };
  }
  if (command.action === 'passkeyRegisterFinish') {
    const record = await host.passkeyRegisterVerify(command.credential);
    if (settings.passkeys?.some(passkey => passkey.id === record.id)) throw Error('plugin_conflict');
    settings.passkeys = [...(settings.passkeys ?? []), record];
    await host.update(account, encode(settings));
    return { configured: true, revision: row.revision + 1, passkeys: summaries(settings.passkeys) };
  }
  if (command.action === 'passkeyReveal' || command.action === 'passkeyRelease') {
    if (!settings.passkeys?.length) throw Error('veil_passkey');
    await host.passkeyAssertionVerify(command.credential, settings.passkeys);
    const selected = await host.select(account, command.conversation, command.seqs);
    if (selected.length !== command.seqs.length || selected.some(item => !item.guarded)) throw Error('veil_unavailable');
    await host.update(account, encode(settings));
    if (command.action === 'passkeyReveal') {
      return { configured: true, rows: selected.map(item => ({ seq: Number(item.seq), text: revealLabel(item.content) })) };
    }
    for (const seq of command.seqs) await host.removeGuard(account, command.conversation, seq);
    return { configured: true };
  }
  if ('secret' in command && !await host.verify(settings.verifier, command.secret)) throw Error('veil_denied');
  if (command.action === 'settings') return { configured: true, recoveryAvailable: Boolean(settings.recovery), rules: settings.rules, revision: row.revision, passkeys: summaries(settings.passkeys) };
  if (command.action === 'configure') {
    if (row.revision !== command.revision) throw Error('plugin_stale');
    settings.rules = command.rules;
    await host.update(account, encode(settings));
    return { configured: true, revision: row.revision + 1 };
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
    return { configured: true, revision: row.revision + 1, passkeys: summaries(settings.passkeys) };
  }
  if (command.action === 'scan') {
    if (!settings.rules.length) return { configured: true, scanned: 0, locked: 0, changes: [] };
    const limit = 1000;
    const rows = await host.scan(account, command.scope, limit);
    const changes = new Map<string, number[]>();
    let locked = 0, scanned = 0;
    for await (const message of rows) {
      scanned++;
      if (!matchesAnyRule(settings.rules, account, message.sender, message.conversation_id, message.content.text)) continue;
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
  if (selected.length !== seqs.length || (command.action !== 'lock' && selected.some(item => !item.guarded))) throw Error('veil_unavailable');
  if (command.action === 'reveal') {
    return { configured: true, rows: selected.map(item => ({ seq: Number(item.seq), text: revealLabel(item.content) })) };
  }
  for (const seq of seqs) {
    if (command.action === 'lock') await host.addGuard(account, conversation, seq);
    else await host.removeGuard(account, conversation, seq);
  }
  return { configured: true };
}
