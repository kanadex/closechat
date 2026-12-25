import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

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
  return name.startsWith('fluentui') ? 'fluentui' : 'vendor';
}

const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(import.meta.url);
const packageVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version as string;

export default defineConfig({
  envDir: root,
  define: { __APP_VERSION__: JSON.stringify(packageVersion) },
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
