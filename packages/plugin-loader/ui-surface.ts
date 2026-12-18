/*
 * Client surface documents run in an opaque-origin iframe with a closed CSP.
 * The host inserts the policy before any author markup so external resources
 * and direct network access cannot bypass the message bridge.
 */
export const SURFACE_HTML_LIMIT = 1048576;
export const SURFACE_BASE_CSS = ".cc-group{display:flex;flex-direction:column;gap:8px;min-width:0}\n.cc-group-title{margin:0 2px;font-size:16px;line-height:22px;font-weight:600;color:var(--cc-colorNeutralForeground1,#242424)}\n.cc-panel{display:flex;flex-direction:column;gap:14px;padding:16px;min-width:0;border:1px solid var(--cc-colorNeutralStroke3,#e0e0e0);border-radius:var(--cc-borderRadiusLarge,8px);background:var(--cc-colorNeutralBackground2,#f5f5f5)}\n.cc-hint{margin:0;color:var(--cc-colorNeutralForeground3,#616161);font-size:13px;line-height:20px}\n.cc-field{display:flex;flex-direction:column;gap:4px;min-width:0}\n.cc-field-label{font-size:13px;line-height:18px;color:var(--cc-colorNeutralForeground2,#424242)}\n.cc-input{width:100%;min-height:32px;padding:4px 10px;border:1px solid var(--cc-colorNeutralStroke1,#b8b8b8);border-radius:var(--cc-borderRadiusMedium,4px);background:var(--cc-colorNeutralBackground1,#ffffff);color:var(--cc-colorNeutralForeground1,#242424);font:inherit}\n.cc-input:focus-visible,.cc-button:focus-visible,.cc-select-trigger:focus-visible,.cc-switch:focus-visible{outline:2px solid var(--cc-colorBrandStroke1,#0f6cbd);outline-offset:1px}\n.cc-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}\n.cc-button{width:fit-content;min-height:32px;padding:4px 12px;border:1px solid var(--cc-colorNeutralStroke1,#b8b8b8);border-radius:var(--cc-borderRadiusMedium,4px);background:var(--cc-colorNeutralBackground1,#ffffff);color:var(--cc-colorNeutralForeground1,#242424);font:inherit;cursor:pointer}\n.cc-button:hover:not(:disabled){background:var(--cc-colorNeutralBackground1Hover,#f5f5f5)}\n.cc-button:active:not(:disabled){background:var(--cc-colorNeutralBackground1Pressed,#e0e0e0)}\n.cc-button:disabled{opacity:.5;cursor:not-allowed}\n.cc-button-primary{border-color:var(--cc-colorBrandStroke1,#0f6cbd);background:var(--cc-colorBrandBackground,#0f6cbd);color:var(--cc-colorNeutralForegroundOnBrand,#ffffff)}\n.cc-button-primary:hover:not(:disabled){background:var(--cc-colorBrandBackground,#0f6cbd);filter:brightness(1.06)}\n.cc-button-subtle{border-color:transparent;background:transparent}\n.cc-switch-row{display:flex;align-items:center;justify-content:space-between;gap:14px}\n.cc-switch{appearance:none;position:relative;flex:none;width:40px;height:20px;margin:0;padding:0;border:0;border-radius:10px;background:var(--cc-colorNeutralStroke1,#b8b8b8);cursor:pointer}\n.cc-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#ffffff}\n.cc-switch:checked{background:var(--cc-colorBrandBackground,#0f6cbd)}\n.cc-switch:checked::after{transform:translateX(20px)}\n.cc-select{position:relative;min-width:0}\n.cc-select-trigger{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:32px;padding:4px 10px;border:1px solid var(--cc-colorNeutralStroke1,#b8b8b8);border-radius:var(--cc-borderRadiusMedium,4px);background:var(--cc-colorNeutralBackground1,#ffffff);color:var(--cc-colorNeutralForeground1,#242424);font:inherit;text-align:start;cursor:pointer}\n.cc-select-trigger::after{content:'';flex:none;width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg) translateY(-2px);opacity:.7}\n.cc-select-trigger:disabled{opacity:.5;cursor:not-allowed}\n.cc-select-menu{position:absolute;z-index:30;left:0;right:0;top:calc(100% + 4px);display:flex;flex-direction:column;gap:2px;max-height:240px;overflow:auto;padding:4px;border:1px solid var(--cc-colorNeutralStroke2,#d1d1d1);border-radius:var(--cc-borderRadiusMedium,4px);background:var(--cc-colorNeutralBackground1,#ffffff);box-shadow:0 8px 24px rgba(0,0,0,.18)}\n.cc-select-option{display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:4px 8px;border:0;border-radius:4px;background:transparent;color:inherit;font:inherit;text-align:start;cursor:pointer}\n.cc-select-option:hover,.cc-select-option[aria-selected='true']{background:var(--cc-colorNeutralBackground1Hover,#f5f5f5)}\n.cc-select-option[aria-selected='true']::after{content:'✓';margin-left:auto;color:var(--cc-colorBrandForeground1,#0f6cbd)}\n.cc-code-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}\n.cc-code{padding:5px 9px;border-radius:var(--cc-borderRadiusMedium,4px);background:var(--cc-colorNeutralBackground3,#ebebeb);font-family:var(--cc-fontFamilyMonospace,Consolas,monospace);font-size:14px;line-height:20px;overflow-wrap:anywhere;user-select:all}\n@media (prefers-reduced-motion: no-preference){.cc-button,.cc-switch,.cc-switch::after{transition:background-color 120ms ease,transform 120ms ease,filter 120ms ease}}\n";
export const SURFACE_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
const policyTag = '<meta http-equiv="Content-Security-Policy" content="' + SURFACE_CSP + '"><style data-closechat-ui>' + SURFACE_BASE_CSS + '</style>';

/** Returns the complete sandbox document with the host policy ahead of author content. */
export function sealSurfaceDocument(html: string): string {
  if (typeof html !== 'string' || !html.trim() || html.length > SURFACE_HTML_LIMIT) throw Error('plugin_invalid');
  if (/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy/i.test(html)) throw Error('plugin_invalid');
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head?.index !== undefined) return html.slice(0, head.index + head[0].length) + policyTag + html.slice(head.index + head[0].length);
  const root = /<html(?:\s[^>]*)?>/i.exec(html);
  if (root?.index !== undefined) {
    const end = root.index + root[0].length;
    return html.slice(0, end) + '<head>' + policyTag + '</head>' + html.slice(end);
  }
  return '<!doctype html><head>' + policyTag + '</head>' + html;
}

/** Host-to-frame messages carry one request id; malformed methods never reach handlers. */
export type SurfaceRequestMethod = 'ready' | 'command' | 'theme.get' | 'theme.setAccent' | 'navigate' | 'toast' | 'resize' | 'storage.get' | 'storage.set' | 'passkey.create' | 'passkey.get' | 'local.get' | 'local.set' | 'copy';
export type SurfaceHostMessage =
  | { source: 'closechat.host'; type: 'response'; id: number; ok: true; value: unknown }
  | { source: 'closechat.host'; type: 'response'; id: number; ok: false; error: string }
  | { source: 'closechat.host'; type: 'event'; event: 'init' | 'theme'; data: unknown };
export const surfaceMethods: readonly SurfaceRequestMethod[] = ['ready','command','theme.get','theme.setAccent','navigate','toast','resize','storage.get','storage.set','passkey.create','passkey.get','local.get','local.set','copy'];
