/*
 * Locations of machine-local material. Paths are derived from this module, not from the
 * working directory, so a root script and a pnpm --filter run agree. Values that arrive from
 * configuration are resolved against the repository root, never against the process cwd.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const localDirectory = resolve(repositoryRoot, '.local');
export const secretsFile = resolve(localDirectory, 'secrets.env');
export const bootstrapFile = resolve(localDirectory, 'admin-bootstrap.txt');
export const preinstalledDirectory = resolve(repositoryRoot, 'plugins', 'dist');
export const pluginStoreDirectory = resolve(localDirectory, 'plugins');

export function mediaDataRoot(value?: string, root = repositoryRoot): string {
  return resolve(root, value?.trim() || '.local/data');
}

export function defaultSigningKey(root = repositoryRoot): string {
  return resolve(root, '.local', 'keys', 'server-rsa.pem');
}

/**
 * The RSA private key used for the chat handshake. A value produced on another machine (an
 * absolute Windows path, for example) must not brick a Linux deployment: a missing candidate
 * falls back to this installation's own key, and a total absence explains how to create it.
 */
export function signingKeyFile(value: string | undefined, root = repositoryRoot): string {
  const local = defaultSigningKey(root);
  const configured = value?.trim();
  if (!configured) return requireExisting(local);
  const candidate = isAbsolute(configured) ? configured : resolve(root, configured);
  if (existsSync(candidate)) return candidate;
  return requireExisting(local);
}

function requireExisting(path: string): string {
  if (existsSync(path)) return path;
  throw new Error('找不到 RSA 私钥：' + path + '（在本机部署目录运行 pnpm run secrets:init 生成 .local/keys/server-rsa.pem）');
}
