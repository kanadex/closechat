/*
 * Checks the repository layout and the configuration contract without connecting
 * to services. Only the explicitly requested local check reads private values.
 */
import { statSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { EnvironmentError, runtimeValues } from '../packages/api-server/src/env-command.ts';
import { validateIngressPaths } from '../packages/shared/src/endpoints.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const packages = ['frontend', 'api-server', 'ws-server', 'shared'];
const portGroups = [
  ['DEV_HTTP_PORT', 'DEV_ADMIN_PORT'],
  ['HTTP_PORT', 'ADMIN_PORT'],
];
const prefix = 'CLOSECHAT_';

/**
 * Configuration contract: the shipped example must describe a working development setup and
 * contain no populated credential, no machine-specific path and no unsupported database
 * dialect. A real .env is only checked for the values a process cannot invent.
 */
export function validateEnvironment(env: Record<string, string>, local = false): string[] {
  const errors: string[] = [];
  const read = (key: string) => env[prefix + key] ?? '';
  const validPort = (value: string) => /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= 65535;
  if (env.NODE_ENV !== 'development') errors.push('Expected NODE_ENV=development for the baseline check');
  const bindable = (value: string) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) || value === '::' || value === '::1' || /^[0-9a-f:]+$/i.test(value);
  if (!bindable(read('HOST'))) errors.push('CLOSECHAT_HOST must be an IP address to bind');
  if (!bindable(read('ADMIN_HOST'))) errors.push('CLOSECHAT_ADMIN_HOST must be an IP address to bind');
  for (const group of portGroups) {
    const ports = group.map(read);
    if (ports.some((port) => !validPort(port))) errors.push('Invalid listener port in ' + group.join(', '));
    if (new Set(ports).size !== ports.length) errors.push('Listener ports collide in ' + group.join(', '));
  }
  try { validateIngressPaths(read('WS_PATH'), read('ADMIN_PATH')); }
  catch { errors.push('Ingress paths are invalid or overlap'); }

  // Public origins are production-only: a self-hosted deployment may use any port, so only
  // the protocol and the absence of embedded credentials are enforced.
  const origin = (key: string): string | undefined => {
    const value = read(key).trim();
    if (!value) return undefined;
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin;
    } catch { /* Reported below without echoing the value. */ }
    errors.push('Expected an HTTPS origin in ' + key);
    return undefined;
  };
  const publicOrigin = origin('PUBLIC_URL');
  const adminOrigin = origin('ADMIN_URL');
  if (publicOrigin && adminOrigin && publicOrigin === adminOrigin) errors.push('Public and administration origins must differ');
  // Optional allowlists: every entry is a canonical origin, and the canonical one is present.
  for (const [base, key] of [[publicOrigin, 'PUBLIC_ORIGINS'], [adminOrigin, 'ADMIN_ORIGINS']] as const) {
    const raw = read(key).trim();
    const entries = raw && raw.toLowerCase() !== 'self'
      ? raw.split(',').map(value => value.trim()).filter(Boolean)
      : [];
    for (const entry of entries) {
      let url: URL | undefined;
      try { url = new URL(entry); } catch { url = undefined; }
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        errors.push('Expected a canonical HTTPS origin in CLOSECHAT_' + key + ': ' + entry);
      }
    }
    if (entries.length && base && !entries.includes(base)) errors.push('CLOSECHAT_' + key + ' must include the canonical origin');
  }

  if (!read('DB_MYSQL_HOST') || !validPort(read('DB_MYSQL_PORT')) || !read('DB_MYSQL_USER')) errors.push('Invalid MySQL endpoint or identity');
  if (read('DB_LAYOUT') !== 'single' && read('DB_LAYOUT') !== 'separate') errors.push('CLOSECHAT_DB_LAYOUT must be single or separate');
  const database = read('DB_MYSQL_DATABASE');
  if (local ? !/^[a-z][a-z0-9_]{0,62}$/.test(database) || database === 'cloud_notes' : database !== '') {
    errors.push(local ? 'Invalid CLOSECHAT_DB_MYSQL_DATABASE' : 'The example must leave CLOSECHAT_DB_MYSQL_DATABASE blank');
  }
  if (local ? !read('DB_MYSQL_PASSWORD').trim() : read('DB_MYSQL_PASSWORD') !== '') errors.push(local ? 'MySQL password is missing' : 'The example must not contain a MySQL password');
  try {
    const redis = new URL(read('REDIS_URL'));
    if (!['redis:', 'rediss:'].includes(redis.protocol) || !redis.hostname) throw new Error();
    if (!local && (redis.username || redis.password)) errors.push('The example must not contain Redis credentials');
  } catch { errors.push('Invalid Redis URL'); }
  if (!/^closechat:[a-zA-Z0-9:_-]*$/.test(read('REDIS_PREFIX'))) errors.push('Invalid Redis namespace');

  const useBucket = ['S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'].some(key => read(key).trim());
  if (useBucket && !read('S3_REGION').trim()) errors.push('Missing CLOSECHAT_S3_REGION');
  if (useBucket || read('S3_ENDPOINT')) {
    try {
      const endpoint = new URL(read('S3_ENDPOINT'));
      const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
      if (!(endpoint.protocol === 'https:' || (loopback && endpoint.protocol === 'http:')) || endpoint.username
        || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error();
    } catch { errors.push('Expected an HTTPS S3 source endpoint, or HTTP on loopback, in CLOSECHAT_S3_ENDPOINT'); }
  }
  for (const key of ['S3_BASE_URL', 'S3_ACCESS_URL']) {
    const value = read(key).trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    } catch { errors.push('Expected an HTTP(S) public media origin or path in ' + key); }
  }
  // Behaviour toggles are values, not booleans: an omitted or empty entry must fail here
  // instead of silently falling back to a default nobody documented.
  try { runtimeValues({ ...env, CLOSECHAT_MEDIA_DOWNLOAD_MODE: read('MEDIA_DOWNLOAD_MODE') }); }
  catch (error) {
    if (!(error instanceof EnvironmentError)) throw error;
    for (const [key, issue] of Object.entries(error.fields)) errors.push(key + ' ' + issue);
  }
  const s3PathStyle = read('S3_FORCE_PATH_STYLE');
  if (s3PathStyle && s3PathStyle !== '0' && s3PathStyle !== '1') errors.push('CLOSECHAT_S3_FORCE_PATH_STYLE must be 0 or 1');

  // Keep deployment-specific locations and credentials out of the shipped example.
  if (!local) {
    for (const key of ['DB_CLIENT', 'DB_PG_HOST', 'DB_SQLITE_FILE', 'KEY_DB_CLIENT', 'AUDIT_DB_CLIENT', 'AUDIT_DSN', 'KEY_DIR', 'WEB_ROOT', 'ADMIN_WEB_ROOT']) {
      if (prefix + key in env) errors.push('Unsupported or machine-specific key in the example: ' + key);
    }
    for (const key of ['S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_READ_BACKENDS']) {
      if ((prefix + key in env) && read(key) !== '') errors.push('The example must leave S3 credentials blank: ' + key);
    }
    for (const key of ['DATA_ROOT', 'S3_ENDPOINT', 'S3_REGION', 'S3_BASE_URL', 'S3_ACCESS_URL', 'S3_BUCKET', 'DB_MYSQL_SCHEMA_USER', 'DB_MYSQL_SCHEMA_PASSWORD', 'DB_MYSQL_SSL_CA_FILE']) {
      if ((prefix + key in env) && read(key) !== '') errors.push('Expected a blank template entry: ' + prefix + key);
    }
  }
  return errors;
}

const browserEntries = {
  chat: 'packages/frontend/src/main.tsx',
  admin: 'packages/frontend/src/admin/main.tsx',
};

export function browserBoundaryErrors(entry: keyof typeof browserEntries, paths: string[]): string[] {
  const forbidden = entry === 'chat'
    ? /^packages\/frontend\/src\/admin\//
    : /^packages\/frontend\/src\/(?:main\.tsx|app\.tsx|socket\.ts|session-owner\.ts)$/;
  const server = /^(?:packages\/|@closechat\/)(?:api-server|ws-server)(?:\/|$)/;
  return [...new Set(paths)].filter(path => forbidden.test(path) || server.test(path))
    .map(path => `${entry} browser entry imports ${path}`);
}

// Inspect runtime dependencies, including lazy imports, without writing to Vite's output directories.
function checkBrowserEntries(): string[] {
  const { metafile } = buildSync({
    absWorkingDir: root,
    entryPoints: browserEntries,
    outdir: '_bin/check-only',
    bundle: true,
    write: false,
    metafile: true,
    platform: 'browser',
    format: 'esm',
    packages: 'external',
    external: ['*.css', '*.svg', '*.png', '*.webp', '*.ico', '*.jpg'],
  });
  return (Object.keys(browserEntries) as (keyof typeof browserEntries)[]).flatMap(entry => {
    const output = Object.values(metafile.outputs).find(file => file.entryPoint === browserEntries[entry]);
    if (!output) throw new Error('Missing browser entry: ' + entry);
    return browserBoundaryErrors(entry, [...Object.keys(output.inputs), ...output.imports.map(item => item.path)]);
  });
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--local')) throw new Error('Unknown workspace check arguments');
  const local = args[0] === '--local';
  const fromRoot = (file: string) => resolve(root, file);
  // _audit 只在本机维护，不入库，因此不参与仓库布局校验。
  for (const dir of ['docs', 'dev', 'scripts', 'tests', ...packages.map((name) => 'packages/' + name + '/src')]) {
    if (!statSync(fromRoot(dir)).isDirectory()) throw new Error('Missing directory: ' + dir);
  }
  for (const name of packages) {
    const data = JSON.parse(readFileSync(fromRoot('packages/' + name + '/package.json'), 'utf8'));
    if (data.name !== '@closechat/' + name || data.private !== true || data.type !== 'module') throw new Error('Invalid package identity: ' + name);
  }
  const ignore = new Set(readFileSync(fromRoot('.gitignore'), 'utf8').split(/\r?\n/));
  for (const line of ['.env', '.env.*', '!.env.example']) if (!ignore.has(line)) throw new Error('Missing ignore rule: ' + line);
  const env = parseEnv(readFileSync(fromRoot(local ? '.env' : '.env.example'), 'utf8'));
  const errors = validateEnvironment(env, local);
  if (!local) errors.push(...checkBrowserEntries());
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(local ? 'CloseChat local development configuration is valid (no network checks).' : 'CloseChat workspace baseline is valid.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); } catch (error) {
    console.error(error instanceof Error ? error.message : 'Workspace check failed');
    process.exitCode = 1;
  }
}
