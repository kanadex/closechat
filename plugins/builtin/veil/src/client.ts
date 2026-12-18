/*
 * Client entry for Veil: activation binding for the protection UI, guarded selection
 * ownership. The settings page is an isolated HTML surface under ui/settings.
 */
import type { ClientManifest, Protection } from '@closechat/plugin-sdk';
export { selection } from './client/selection.ts';

export function activate(manifest: ClientManifest): { protection: Protection } {
  if (!manifest.permissions.includes('message.protect.v1')) throw Error('veil_permission');
  return {
    protection: {
      lifetimeMs: 60_000,
      labels: { lock: '上锁', reveal: '临时查看', release: '移除保护' },
      description: '仅查看本页文字，60 秒后或离开页面时重新上锁。图片和聊天记录需移除保护后查看。',
      defaultRule: { keyword: '', match: 'exact', sender: 'all', conversation: null },
    },
  };
}
