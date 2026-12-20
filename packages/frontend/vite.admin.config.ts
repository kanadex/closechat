import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

function byPackage(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  const match = /node_modules[\\/](?:.pnpm[\\/])?([^\\/]+)/.exec(id);
  if (!match) return 'vendor';
  const name = match[1]!.replace(/^@/, '').replace(/[\\/]/g, '-');
  return name.startsWith('fluentui') ? 'fluentui' : 'vendor';
}

const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(import.meta.url);

/** Separate build for the administration console: its own output directory and entry. */
export default defineConfig({
  envDir: root,
  plugins: [react()],
  resolve: {
    alias: [
      { find: 'react/jsx-runtime', replacement: require.resolve('react/jsx-runtime') },
      { find: 'react/jsx-dev-runtime', replacement: require.resolve('react/jsx-dev-runtime') },
    ],
  },
  build: {
    outDir: 'dist-admin',
    sourcemap: false,
    target: 'es2022',
    rollupOptions: { input: { admin: 'admin.html' }, output: { manualChunks: byPackage } },
  },
});
