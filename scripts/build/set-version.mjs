import { readFileSync, writeFileSync } from 'node:fs';
import { isReleaseVersion, manifests as packages } from './revision.ts';

const version = process.argv[2];
if (!version || !isReleaseVersion(version)) {
  throw Error('用法  pnpm run version:set 0.1.0 或 0.1.0-rc.1');
}
const manifests = packages.map(dir => {
  const url = new URL('../../' + dir + 'package.json', import.meta.url);
  const source = readFileSync(url, 'utf8');
  const next = source.replace(/("version"\s*:\s*)"[^"]+"/, '$1"' + version + '"');
  if (JSON.parse(next).version !== version) throw Error('无法更新 ' + url);
  return {url, next};
});
for (const {url, next} of manifests) writeFileSync(url, next);
console.log('CloseChat', version);
