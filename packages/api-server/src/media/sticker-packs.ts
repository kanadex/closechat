/** The library contains only account preferences and pack IDs. A committed send promotes a pack under the same row lock. */
import { watch, type FSWatcher } from 'node:fs';
import { log } from '../log.ts';
import { hkdfSync } from 'node:crypto';
import { join } from 'node:path';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { MAX_STICKER_PACKS, type StickerLibrary, type StickerDirectory, type ImageAttachment } from '@closechat/shared/protocol';
import { repositoryRoot } from '../local-paths.ts';
import { loadPacks, readPackIndex, hash, packId } from './sticker-archive.ts';
import { UploadError, fingerprint, sealVariant, openVariant, keyFor, type Descriptor, type Variant } from './images.ts';
import type { MediaStorage } from './storage.ts';

const empty = (): StickerLibrary => ({ installed: [], archived: [], large: true, dynamic: true });

async function readPackLibrary(db: Pool | PoolConnection, owner: string, lock = false): Promise<StickerLibrary> {
  const [rows] = await db.execute('SELECT library FROM sticker_pack_libraries WHERE owner_id = UUID_TO_BIN(?)'
    + (lock ? ' FOR UPDATE' : ''), [owner]);
  const value = (rows as {library: string | StickerLibrary}[])[0]?.library;
  return typeof value === 'string' ? JSON.parse(value) : value ?? empty();
}

async function save(db: PoolConnection, owner: string, value: StickerLibrary) {
  await db.execute('UPDATE sticker_pack_libraries SET library = ? WHERE owner_id = UUID_TO_BIN(?)', [JSON.stringify(value), owner]);
}

export function updateLibrary(previous: StickerLibrary, change: Record<string,unknown>, available: (id:string) => boolean): StickerLibrary {
  const {action, pack, enabled} = change;
  if ((action === 'large' || action === 'dynamic') && typeof enabled === 'boolean') return {...previous,[action]:enabled};
  if (typeof pack !== 'string' || !packId.test(pack) || !['install','archive','remove'].includes(String(action)))
    throw new UploadError(400, 'invalid_request');
  const installed = previous.installed.filter(id => id !== pack);
  const archived = previous.archived.filter(id => id !== pack);
  if (action === 'install') {
    if (!available(pack)) throw new UploadError(404, 'not_found');
    if (previous.installed.includes(pack)) return previous;
    installed.unshift(pack);
  } else if (action === 'archive') {
    if (previous.archived.includes(pack)) return previous;
    if (!previous.installed.includes(pack)) throw new UploadError(409, 'sticker_pack_changed');
    archived.unshift(pack);
  } else if (action !== 'remove') throw new UploadError(400, 'invalid_request');
  if (installed.length + archived.length > MAX_STICKER_PACKS) throw new UploadError(409, 'sticker_pack_limit');
  return {...previous,installed,archived};
}

export async function promotePacks(db: PoolConnection, owner: string, used: string[]) {
  if (!used.length) return false;
  const current = await readPackLibrary(db, owner, true);
  if (!current.dynamic) return false;
  const next = [...new Set([...used.reverse().filter(id => current.installed.includes(id)), ...current.installed])];
  if (next.every((id,i) => current.installed[i] === id)) return false;
  await save(db,owner,{...current,installed:next});
  return true;
}

export class StickerPacks {
  private index?: ReturnType<typeof loadPacks>;
  private readonly directory: string;
  private readonly pool: Pool;
  private readonly storage: MediaStorage;
  private readonly key: Buffer;
  ready = true;

  constructor(pool: Pool, storage: MediaStorage, key: Buffer, directory = join(repositoryRoot, 'stickers/dist')) {
    this.directory = directory;
    this.pool = pool;
    this.storage = storage;
    this.key = key;
  }

  private invalid = false;
  private watcher?: FSWatcher;
  private settle?: NodeJS.Timeout;
  private notifying: Promise<void> = Promise.resolve();

  // Publish only a complete validated snapshot. The old one remains usable on a
  // partial deployment. Watching the directory survives atomic index replacement.
  reload() {
    const source = readPackIndex(this.directory);
    if (this.index?.indexDigest === hash(source)) return false;
    const next = loadPacks(this.directory,source);
    this.index = next;
    this.invalid = false;
    return true;
  }

  follow(changed:()=>Promise<void>) {
    if (this.watcher) return;
    const unavailable = () => log('sticker','无法跟踪贴纸索引，请检查目录和文件监听权限');
    const schedule = () => {
      clearTimeout(this.settle);
      this.settle = setTimeout(()=>{
        try {
          if (!this.ready || !this.reload()) return;
          this.notifying = this.notifying.then(changed).catch(()=>{
            log('sticker','贴纸目录已更新，在线通知失败');
          });
        } catch {
          log('sticker','新贴纸索引或归档不可用，保留上次校验结果');
        }
      },180).unref();
    };
    try {
      this.watcher = watch(this.directory,{persistent:false},(_,file)=>{
        if (!file || file === 'index.json' || file.endsWith('.ccpack')) schedule();
      });
      this.watcher.on('error',unavailable);
      schedule();
    } catch { unavailable(); }
  }

  async close() {
    this.watcher?.close();
    delete this.watcher;
    clearTimeout(this.settle);
    await this.notifying;
  }

  warm() {
    if (!this.ready) return;
    try { void this.packs; }
    catch (error) { this.invalid = true; throw error; }
  }

  private get packs() {
    if (this.invalid) throw new UploadError(503, 'sticker_archive_unavailable');
    if (!this.ready) throw new UploadError(503, 'message_upgrade_pending');
    return this.index ??= loadPacks(this.directory);
  }

  async list(owner: string): Promise<StickerDirectory> {
    const packs = [...this.packs.catalog.values()];
    return { packs, ...await readPackLibrary(this.pool,owner) };
  }

  detail(revision: string) {
    const detail = this.packs.details.get(revision);
    if (!detail) throw new UploadError(404, 'not_found');
    return detail;
  }

  async change(owner: string, input: Record<string, unknown>) {
    const catalog = this.packs.catalog;
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      await db.execute('INSERT INTO sticker_pack_libraries (owner_id, library) VALUES (UUID_TO_BIN(?), ?) '
        + 'ON DUPLICATE KEY UPDATE owner_id=owner_id', [owner,JSON.stringify(empty())]);
      const current = await readPackLibrary(db,owner,true);
      const next = updateLibrary(current,input,id => catalog.has(id));
      await save(db,owner,next);
      await db.commit();
      return {...next,packs:[...catalog.values()]};
    } catch (error) {
      await db.rollback().catch(() => undefined);
      throw error;
    } finally { db.release(); }
  }

  sticker(id: string) {
    return this.packs.assets.get(id)?.attachment;
  }

  async installed(db: PoolConnection, owner: string, id: string) {
    const item = this.sticker(id);
    if (item && (await readPackLibrary(db, owner, true)).installed.includes(item.lottie.pack)) return item;
    throw Error('reaction_unavailable');
  }

  // Only complete stickers may enter a message. Effect tracks are download-only.
  async location(id: string, sendingOwner?: string) {
    const item = this.packs.assets.get(id);
    if (!item || (sendingOwner && !(await readPackLibrary(this.pool, sendingOwner)).installed.includes(item.attachment.lottie.pack)))
      throw new UploadError(404, 'not_found');
    const [original, preview] = await Promise.all([this.download(id, 'original', 'read'), this.download(id, 'preview', 'read')]);
    const descriptor: Descriptor = { ...original.descriptor, ready: true,
      variants: { original: original.info, preview: preview.info } };
    return { backend_id: original.backend_id, key_prefix: original.key_prefix, descriptor,
      objects: {original:original.bytes, preview:preview.bytes} };
  }

  async download(id: string, variant: Variant, purpose: 'ticket' | 'read' = 'ticket') {
    const item = this.packs.assets.get(id);
    const plain = item?.[variant] ?? (variant === 'original' ? this.packs.tracks.get(id) : undefined);
    if (!plain) throw new UploadError(404, 'not_found');
    const attachment: ImageAttachment = item?.attachment ?? {
      kind: 'image', id, width: 512, height: 512, mime: 'application/x-tgsticker', bytes: plain.length,
    };
    const key = Buffer.from(hkdfSync('sha256', this.key, '', 'closechat/sticker-pack/v1/' + id, 32));
    try {
      const prefix = 'packs/' + hash(key);
      const path = keyFor(prefix, variant);
      const { backend, bytes, sha256 } = await this.storage.origin({
        key: path, size: plain.length + 29,
        seal: () => sealVariant(key, path, plain),
        verify: candidate => openVariant(key, path, candidate).equals(plain),
      }, purpose);
      if (!this.packs.assets.has(id) && !this.packs.tracks.has(id))
        throw new UploadError(404, 'not_found');
      const descriptor = { attachment, ...fingerprint(item?.original ?? plain),
        ...(item ? { previewDigest: hash(item.preview) } : {}),
        key: sealVariant(this.key, 'sticker-key/' + id, key).toString('base64') };
      return { backend_id: backend, key_prefix: prefix, descriptor, bytes, info: { backend, size: bytes.length, sha256 } };
    } catch (error) {
      if (error instanceof Error && error.message === 'media_origin_busy')
        throw new UploadError(503, 'media_read_busy');
      throw error;
    } finally { key.fill(0); }
  }
}
