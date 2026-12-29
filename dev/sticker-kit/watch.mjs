/** Coalesce editor saves in the compiler thread. Only complete snapshots cross into the web server. */
import { watch } from 'node:fs';
import { parentPort, workerData as root } from 'node:worker_threads';
import { compilePack } from './compiler.mjs';

let cache, revision, timer;
let pending = false, busy = false, failed = false;

function schedule() {
  pending = true;
  clearTimeout(timer);
  timer = setTimeout(refresh, 120);
}

async function refresh() {
  if (busy) return;
  busy = true;
  pending = false;
  let lastReport = 0;
  try {
    const { cache: next, ...pack } = await compilePack(root, cache, (index, total) => {
      const now = performance.now();
      if (!revision && !pending && (index === 1 || now - lastReport > 100)) {
        parentPort.postMessage({ progress: { index, total } });
        lastReport = now;
      }
    });
    cache = next;
    // An edit during compilation may have changed a file we already read.
    if (!pending && (failed || revision !== pack.revision)) {
      revision = pack.revision;
      failed = false;
      parentPort.postMessage({ pack });
    }
  } catch (failure) {
    if (!pending) {
      failed = true;
      parentPort.postMessage({ error: failure.message });
      console.error(failure.message);
    }
  } finally {
    busy = false;
    if (pending) schedule();
  }
}

watch(root, { recursive: true }, (_, path) => {
  if (!path || /^(manifest\.json|CREDITS\.md|json|thumbs|around|center)([\\/]|$)/.test(path)) schedule();
});
await refresh();
