/*
 * CloseChat plugin packages are ZIP archives with stored entries, checked CRCs and
 * explicit file roles. The same pure module runs in Node and the browser, so both
 * installers unpack the archive into the exact bundle shape the registry approves.
 */
import type { Bundle } from './registry.ts';
import { compatibilityReport, parseBundle } from './registry.ts';

export const PLUGIN_PACKAGE_FILE = 'closechat.plugin.ccplug';
export const PLUGIN_PACKAGE_EXTENSION = '.ccplug';
export const PLUGIN_PACKAGE_LIMIT = 4 * 1024 * 1024;
export const PLUGIN_BUNDLE_LIMIT = 1572864;
import { packZip as writeZip, unpackZip as readZip } from '../shared/src/stored-zip.ts';
export { crc32 } from '../shared/src/stored-zip.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const limits = { bytes: 2 * 1024 * 1024, entries: 64 };

export function packZip(input: ReadonlyMap<string, string | Uint8Array>) {
  try { return writeZip(input, limits); } catch { throw Error('plugin_package'); }
}

export function unpackZip(bytes: Uint8Array) {
  try { return readZip(bytes, limits); } catch { throw Error('plugin_package'); }
}

function text(files: Map<string, Uint8Array>, name: string) {
  const value = files.get(name);
  if (!value) throw Error('plugin_package');
  try { return decoder.decode(value); } catch { throw Error('plugin_package'); }
}

/** Builds one package from the already validated bundle; executable text and surfaces move to separate files. */
export function bundleToPackage(bundle: Bundle): Uint8Array {
  const manifest = JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
  delete manifest.readme;
  if (manifest.client) delete manifest.client.program;
  if (manifest.server) delete manifest.server.program;
  for (const surface of manifest.client?.surfaces ?? []) delete surface.html;
  const files = new Map<string, string | Uint8Array>();
  files.set('closechat.package.json', JSON.stringify({ format: 'closechat-plugin', formatVersion: 1, id: bundle.id, version: bundle.version }, null, 2) + '\n');
  files.set('manifest.json', JSON.stringify(manifest) + '\n');
  files.set('README.md', bundle.readme + '\n');
  if (bundle.client?.program) files.set('client.js', bundle.client.program);
  if (bundle.server?.program) files.set('server.js', bundle.server.program);
  for (const surface of bundle.client?.surfaces ?? []) {
    if (!surface.entry || !surface.html) throw Error('plugin_invalid');
    files.set(surface.entry, surface.html);
  }
  return packZip(files);
}

export function packageToBundle(bytes: Uint8Array, shipped = false): Bundle {
  return readPackage(bytes,manifest=>parseBundle(manifest,shipped));
}

// A future-only package can still receive a rejection report. The install
// entry point never accepts a caller-provided host version.
export function packageCompatibility(bytes:Uint8Array){
  return readPackage(bytes,manifest=>compatibilityReport(manifest));
}

function readPackage<T>(bytes:Uint8Array,check:(manifest:Bundle)=>T):T {
  try {
    const files = unpackZip(bytes);
    const descriptor = JSON.parse(text(files, 'closechat.package.json')) as { format?: unknown; formatVersion?: unknown; id?: unknown; version?: unknown };
    if (descriptor.format !== 'closechat-plugin' || descriptor.formatVersion !== 1 || typeof descriptor.id !== 'string' || typeof descriptor.version !== 'string') throw Error('plugin_package');
    const manifest = JSON.parse(text(files, 'manifest.json')) as Bundle & { readme?: string };
    if (manifest.id !== descriptor.id || manifest.version !== descriptor.version) throw Error('plugin_package');
    manifest.readme = text(files, 'README.md').trim();
    const used = new Set(['closechat.package.json', 'manifest.json', 'README.md']);
    if (manifest.client) {
      if (files.has('client.js')) { manifest.client.program = text(files, 'client.js'); used.add('client.js'); }
      for (const surface of manifest.client.surfaces ?? []) {
        if (!surface.entry || !files.has(surface.entry)) throw Error('plugin_invalid');
        surface.html = text(files, surface.entry);
        used.add(surface.entry);
      }
    }
    if (manifest.server && files.has('server.js')) { manifest.server.program = text(files, 'server.js'); used.add('server.js'); }
    if ([...files.keys()].some(name => !used.has(name))) throw Error('plugin_store');
    if (encoder.encode(JSON.stringify(manifest)).byteLength > PLUGIN_BUNDLE_LIMIT) throw Error('plugin_size');
    return check(manifest);
  } catch (error) {
    if (error instanceof Error && (error.message === 'plugin_incompatible' || error.message === 'plugin_platform' || error.message === 'plugin_invalid')) throw error;
    throw Error('plugin_store');
  }
}
