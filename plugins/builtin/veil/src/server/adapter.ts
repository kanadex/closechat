/*
 * Translate the state machine's operations into scoped JSON calls. The account,
 * selected sequence numbers and history scope come from the validated request.
 */
import type { ProtectionCall } from '@closechat/plugin-sdk';
import type { VeilCommandHost, VeilScanRow, VeilSettings } from './state.ts';
import { matchesText } from './rules.ts';

export function createAdapter(call: ProtectionCall, nonce: string) {
  const changes: { conversation: string; seq: number; locked: boolean }[] = [];
  const host: VeilCommandHost = {
    matches: matchesText,
    hash: secret => call('hash', secret),
    verify: (verifier, secret) => call('verify', { verifier, secret }),
    random: () => nonce,
    passkeyRegisterOptions: exclude => call('registerOptions', exclude),
    passkeyRegisterVerify: () => call('register'),
    passkeyAssertionOptions: keys => call('assertionOptions', keys.map(key => key.id)),
    passkeyAssertionVerify: async (credential, keys) => {
      const key = keys.find(k => k.id === credential.id);
      if (!key) throw Error('access_passkey');
      key.signCount = await call('assert', key);
    },
    load: () => call('load'),
    decode: (owner, data) => {
      const value = JSON.parse(String(data)) as VeilSettings;
      if (value.owner !== owner) throw Error('plugin_invalid');
      return value;
    },
    encode: (_, settings) => JSON.stringify(settings),
    insert: (_, data) => call('insert', data),
    update: (_, data) => call('update', data),
    async *scan() {
      for (;;) {
        const page = await call<{ rows: VeilScanRow[]; more: boolean }>('history');
        yield* page.rows;
        if (!page.more) return;
      }
    },
    select: () => call('selection'),
    addGuard: async (_, conversation, seq) => { changes.push({ conversation, seq, locked: true }); },
    removeGuard: async (_, conversation, seq) => { changes.push({ conversation, seq, locked: false }); },
  };
  return { host, async flush() { if (changes.length) await call('guards', changes); } };
}
