/** One static player for both live snapshots and offline reviews. Serve only compiled assets. */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import { hash, validateAnimation } from '../../packages/shared/src/sticker-format.ts';

const types = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css',
  svg: 'image/svg+xml', md: 'text/plain; charset=utf-8', webp: 'image/webp', tgs: 'application/octet-stream'
};

function pageFiles() {
  const files = new Map();
  for (const name of ['index.html', 'app.js', 'style.css', 'mark.svg']) {
    files.set(name, readFileSync(join(import.meta.dirname, 'web', name)));
  }
  const resolve = createRequire(import.meta.url).resolve;
  files.set('lottie.js', readFileSync(resolve('lottie-web/build/player/lottie_light.min.js')));
  files.set('lottie.LICENSE.md', readFileSync(resolve('lottie-web/LICENSE.md')));
  return files;
}

export function snapshot({ manifest, revision, files, archive }, offline) {
  const downloads = new Map();
  function resource(name, file, bytes = files.get(file)) {
    if (offline) return 'data:' + types[file.split('.').at(-1)] + ';base64,' + bytes.toString('base64');
    downloads.set(name, bytes);
    return name;
  }
  const effect = (file, bytes) => ({
    tgs: resource(hash(bytes) + '.tgs', file, bytes), bytes: bytes.length
  });
  const fallback = files.get('defaults/around.tgs') ??
    gzipSync(readFileSync(join(import.meta.dirname, 'default.json')), { level: 9 });
  validateAnimation(fallback);
  const aroundDefault = effect('defaults/around.tgs', fallback);
  const items = manifest.items.map(({ id, name, symbol, group, original, preview, around, center, restFrame }) => ({
    id, name, symbol, group, restFrame,
    around: around ? effect('around/' + id + '.tgs', files.get('around/' + id + '.tgs')) : undefined,
    center: center ? effect('center/' + id + '.tgs', files.get('center/' + id + '.tgs')) : undefined,
    tgs: resource(original + '.tgs', id + '.tgs'),
    cover: resource(preview + '.webp', id + '.webp'),
    bytes: files.get(id + '.tgs').length
  }));
  downloads.set(revision + '.ccpack', archive);
  downloads.set('CREDITS.md', files.get('CREDITS.md'));
  return { catalog: { ...manifest, aroundDefault, items, revision }, downloads };
}

export function writePreview(pack, directory) {
  const { catalog, downloads } = snapshot(pack, true);
  const files = pageFiles();
  files.set('catalog.js', 'window.stickerPack = ' + JSON.stringify(catalog) + ';\n');
  mkdirSync(dirname(directory), { recursive: true });
  mkdirSync(directory);
  for (const [name, data] of [...files, ...downloads]) writeFileSync(join(directory, name), data);
  return join(directory, 'index.html');
}

export async function serve(root, port = 0) {
  const files = pageFiles();
  files.set('catalog.js', '');
  const clients = new Set();
  if (!statSync(root).isDirectory()) throw Error('请指定贴纸源目录');
  let current, error, progress;

  function send(res) {
    res.write('data: ' + JSON.stringify({ catalog: current?.catalog, error, progress }) + '\n\n');
  }

  const server = createServer((req, res) => {
    const origin = '127.0.0.1:' + server.address().port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.headers.host !== origin || (req.headers.origin && req.headers.origin !== 'http://' + origin))
      return res.writeHead(403).end();
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      clients.add(res);
      res.on('close', () => clients.delete(res));
      send(res);
      return;
    }
    const name = req.url === '/' ? 'index.html' : req.url.slice(1);
    const data = files.get(name) ?? current?.downloads.get(name);
    if (data === undefined) return res.writeHead(404).end();
    const type = name.split('.').at(-1);
    if (type === 'tgs' || type === 'webp') res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.writeHead(200, { 'Content-Type': types[type] ?? 'application/octet-stream' }).end(data);
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  // Keep serving the last valid snapshot while the worker compresses complex artwork.
  const worker = new Worker(new URL('./watch.mjs', import.meta.url), { workerData: root });
  worker.on('message', update => {
    if (update.pack) current = snapshot(update.pack, false);
    error = update.error;
    progress = update.progress;
    clients.forEach(send);
  });
  server.once('close', () => worker.terminate());
  return server;
}
