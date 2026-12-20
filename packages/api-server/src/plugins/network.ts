/*
 * Outbound plugin requests leave the host, so the host owns the origin allowlist,
 * header filtering, body limits, redirects and timeouts. Guests only see a
 * bounded UTF-8 response and never supply cookies, host headers or proxy fields.
 */
import type { Bundle } from '../../../plugin-loader/registry.ts';

const methods = new Set(['GET', 'POST']);
const headerName = /^[a-z0-9-]{1,40}$/;
const forbiddenHeaders = new Set(['accept-encoding', 'connection', 'content-length', 'cookie', 'host',
  'keep-alive', 'origin', 'proxy-authenticate', 'proxy-authorization', 'referer', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'user-agent', 'via']);
const maxRequestBytes = 4096;
const maxResponseBytes = 32768;
const timeoutMs = 5000;

export type PluginFetchResponse = { status: number; contentType: string; body: string };
type FetchLike = typeof fetch;

/** Runs one declared-origin text request and returns only status, media type and bounded text. */
export async function fetchPluginResource(bundle: Bundle, raw: unknown, fetchImpl: FetchLike = fetch): Promise<PluginFetchResponse> {
  const allow = bundle.server?.network;
  if (!allow?.length || !bundle.permissions.includes('network.fetch.v1')) throw Error('plugin_invalid');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('plugin_input');
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !['url', 'method', 'headers', 'body'].includes(key))) throw Error('plugin_input');
  if (typeof input.url !== 'string' || input.url.length > 500) throw Error('plugin_input');
  let url: URL;
  try { url = new URL(input.url); } catch { throw Error('plugin_input'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw Error('plugin_input');
  const allowed = allow.some(origin => { try { return new URL(origin).origin === url.origin; } catch { return false; } });
  if (!allowed) throw Error('plugin_input');
  const method = input.method === undefined ? 'GET' : input.method;
  if (typeof method !== 'string' || !methods.has(method)) throw Error('plugin_input');
  let body: string | undefined;
  if (input.body !== undefined) {
    if (method !== 'POST' || typeof input.body !== 'string' || Buffer.byteLength(input.body, 'utf8') > maxRequestBytes) throw Error('plugin_input');
    body = input.body;
  }
  const headers = new Headers();
  headers.set('accept', 'application/json, text/plain;q=0.9');
  if (input.headers !== undefined) {
    if (!input.headers || typeof input.headers !== 'object' || Array.isArray(input.headers)) throw Error('plugin_input');
    const entries = Object.entries(input.headers as Record<string, unknown>);
    if (entries.length > 8) throw Error('plugin_input');
    const seen = new Set<string>();
    for (const [rawName, rawValue] of entries) {
      const name = rawName.toLowerCase();
      if (!headerName.test(name) || seen.has(name) || forbiddenHeaders.has(name) || name.startsWith('proxy-') || name.startsWith('x-forwarded-')
        || typeof rawValue !== 'string' || rawValue.length > 1024 || /[\r\n\u0000]/.test(rawValue)) throw Error('plugin_input');
      seen.add(name);
      headers.set(name, rawValue);
    }
  }
  headers.set('user-agent', 'CloseChat-Plugin/' + bundle.id + '@' + bundle.version);
  const init: RequestInit = { method, headers, redirect: 'manual', credentials: 'omit', cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) init.body = body;
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), init);
  } catch { throw Error('plugin_network'); }
  const contentType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase().slice(0, 80);
  if (!response.body) return { status: response.status, contentType, body: '' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) { await reader.cancel().catch(() => undefined); throw Error('plugin_limit'); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    if (error instanceof Error && error.message === 'plugin_limit') throw error;
    throw Error('plugin_network');
  }
  return { status: response.status, contentType, body: text };
}
