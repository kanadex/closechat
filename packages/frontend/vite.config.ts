import { readBuild } from '../../scripts/build/revision.ts';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Build-only configuration: in development the API process hosts Vite in middleware mode,
// so this file never starts a listener and needs no proxy or port.
// Chunks are bucketed by package so no single output crosses the 1 MiB esbuild temp-file
// threshold, which Windows security software can otherwise lock mid-build.
function byPackage(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  const match = /node_modules[\\/](?:.pnpm[\\/])?([^\\/]+)/.exec(id);
  if (!match) return 'vendor';
  const name = match[1]!.replace(/^@/, '').replace(/[\\/]/g, '-');
  if (name === 'lottie-web' || name.startsWith('lottie-web@')) return 'lottie';
  if (name.startsWith('sentry')) return 'sentry';
  return name.startsWith('fluentui') ? 'fluentui' : 'vendor';
}

const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(import.meta.url);

export default defineConfig({
  envDir: root,
  define: { __CLCT_BUILD__: JSON.stringify(readBuild(root)) },
  plugins: [react()],
  worker: { format:'es' },
  resolve: {
    alias: [
      { find: 'react/jsx-runtime', replacement: require.resolve('react/jsx-runtime') },
      { find: 'react/jsx-dev-runtime', replacement: require.resolve('react/jsx-dev-runtime') },
    ],
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: 'es2022',
    rollupOptions: { input: { chat: 'index.html' }, output: { manualChunks: byPackage } },
  },
});
