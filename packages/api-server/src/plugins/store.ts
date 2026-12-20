/*
 * Installed plugin packages live under the deployment's local plugin store.
 * The registry database keeps installation state; the directory owns full package
 * bytes, README and the previous version needed for rollback. Uninstall prunes
 * unreferenced package directories but never touches plugin data tables.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash,createPublicKey,verify } from 'node:crypto';
import { canonical, resolveGraph, type Bundle, type Installation } from '../../../plugin-loader/registry.ts';
import { PLUGIN_PACKAGE_FILE, bundleToPackage, packageToBundle } from '../../../plugin-loader/package-file.ts';
import { pluginStoreDirectory, preinstalledDirectory } from '../local-paths.ts';

const pluginId = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const version = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

export class PluginPackageStore {
  readonly root: string;

  constructor(root = pluginStoreDirectory) { this.root = resolve(root); }

  trustRevision(){
    const file=join(this.root,'trust.json');
    try{return createHash('sha256').update(readFileSync(file)).digest('hex');}
    catch{return existsSync(file)?'unreadable':'absent';}
  }

  /** Trust comes from deployment, never from a public key supplied by a package. */
  verifyRelease(bundle:Bundle) {
    const file=join(this.root,'trust.json');
    const {release,...unsigned}=bundle;
    if(!existsSync(file)){
      if(release)throw Error('plugin_untrusted');
      return;
    }
    try{
      const trust=JSON.parse(readFileSync(file,'utf8'));
      if(!trust.pins||!Array.isArray(trust.revoked))throw Error();
      const pin=trust.pins[bundle.id];
      if(!pin&&!release)return;
      if(!release||!pin||pin.source!==release.source||trust.revoked.includes(release.key))throw Error();
      // During rotation a deployment can trust both keys for the same
      // repository. An explicit revocation always wins over an overlap.
      const keys=pin.publicKeys??[pin.publicKey];
      if(!Array.isArray(keys)||keys.length<1||keys.length>4)throw Error();
      const bytes=Buffer.from(release.signature,'base64url');
      if(bytes.toString('base64url')!==release.signature)throw Error();
      const verified=keys.some(pem=>{
        if(typeof pem!=='string'||pem.length>4096)return false;
        const publicKey=createPublicKey(pem);
        if(publicKey.asymmetricKeyType!=='ed25519')return false;
        const key=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('hex');
        if(key!==release.key)return false;
        const payload=canonical(['closechat.release.v1',release.source,key,unsigned]);
        return verify(null,Buffer.from(payload),publicKey,bytes);
      });
      if(!verified)throw Error();
    }catch{throw Error('plugin_untrusted');}
  }

  private directory(id: string, release: string) {
    if (!pluginId.test(id) || !version.test(release)) throw Error('plugin_invalid');
    return resolve(this.root, 'store', id, release);
  }

  private atomic(file: string, data: string | Uint8Array) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary,data,{flag:'wx',flush:true});
      if (existsSync(file)) {
        const current = readFileSync(file);
        const next = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
        if (current.equals(next)) { rmSync(temporary, { force: true }); return; }
      }
      renameSync(temporary, file);
    } catch {
      rmSync(temporary, { force: true });
      throw Error('plugin_store');
    }
  }

  /** Writes the complete installable package and its README atomically below the store root. */
  write(bundle: Bundle) {
    const directory = this.directory(bundle.id, bundle.version);
    try { mkdirSync(directory, { recursive: true }); }
    catch { throw Error('plugin_store'); }
    this.atomic(join(directory, PLUGIN_PACKAGE_FILE), bundleToPackage(bundle));
    this.atomic(join(directory, 'README.md'), bundle.readme + '\n');
  }

  /** Reads and re-validates one package; callers reconstruct executable programs only from this path. */
  read(id: string, release: string, distribution = false): Bundle {
    const directory = this.directory(id, release);
    let bytes: Buffer;
    try { bytes = readFileSync(join(directory, PLUGIN_PACKAGE_FILE)); }
    catch { throw Error('plugin_store_missing'); }
    try {
      const bundle = packageToBundle(bytes, distribution);
      if (bundle.id !== id || bundle.version !== release) throw Error('plugin_store');
      return bundle;
    } catch { throw Error('plugin_store'); }
  }

  /** Drops versions no longer referenced by the registry for one plugin id. */
  prune(id: string, keep: readonly string[]) {
    if (!pluginId.test(id)) throw Error('plugin_invalid');
    const directory = resolve(this.root, 'store', id);
    if (!existsSync(directory)) return;
    const retained = new Set(keep.filter(release => version.test(release)));
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !version.test(entry.name) || retained.has(entry.name)) continue;
        rmSync(join(directory, entry.name), { recursive: true, force: true });
      }
      if (!readdirSync(directory).length) rmSync(directory, { recursive: true, force: true });
    } catch { throw Error('plugin_store'); }
  }
}

export function packageDigest(bundle: Bundle) {
  return createHash('sha256').update(canonical(bundle)).digest('hex');
}

// Approval covers the programs as well as the manifest. A database row is never executable.
export function loadDistribution(root = preinstalledDirectory) {
  const store = new PluginPackageStore(root);
  try {
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'));
    if (!Array.isArray(index) || index.length > 64) throw Error('plugin_store');
    return resolveGraph(index.map(({id, version, sha256}) => {
      const bundle = store.read(id, version, true);
      if (packageDigest(bundle) !== sha256) throw Error('plugin_digest');
      return bundle;
    }));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('plugin_')) throw error;
    throw Error('plugin_store_missing: pnpm run plugins:build');
  }
}

export function loadInstalled(item: Installation, store: PluginPackageStore, previous = false) {
  const manifest = previous ? item.previous! : item.bundle;
  const expected = previous ? item.previousHash : item.packageHash;
  const bundle = store.read(manifest.id, manifest.version);
  if (expected && packageDigest(bundle) !== expected) throw Error('plugin_store');
  if (previous && bundle.id !== item.bundle.id) throw Error('plugin_store');
  return bundle;
}
