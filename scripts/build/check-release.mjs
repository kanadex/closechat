import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPolicies } from '../../packages/api-server/src/sentry.ts';
import { readBuild, isReleaseVersion, manifests } from './revision.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const build = readBuild(root);
if (!isReleaseVersion(build.version)) throw Error('版本号格式无效');
if (!/^[a-z][a-z0-9]{0,31}$/i.test(build.codename ?? '')) throw Error('请在根 package.json 中填写发行代号');
for (const dir of manifests) {
  const file = join(root,dir,'package.json');
  if (JSON.parse(readFileSync(file,'utf8')).version !== build.version) {
    throw Error(dir + 'package.json 与根版本不一致，请运行 pnpm run version:set ' + build.version);
  }
}
const tag = 'v' + build.version;
if (process.argv.includes('--tagged')) {
  if (process.env.GITHUB_REF !== 'refs/tags/' + tag || !build.commit || build.commit !== process.env.GITHUB_SHA) {
    throw Error('发布任务须检出标签 ' + tag + ' 对应的提交');
  }
}
const notes = readFileSync(join(root,'docs/changelogs',tag+'.md'),'utf8');
if (!notes.startsWith('# CloseChat ' + tag + ' (' + build.codename + ')') || !notes.includes('\n## ')) {
  throw Error('请核对发行说明的版本、代号与正文');
}
const {browser,server} = readPolicies(root,false,false);
console.log('CloseChat', build.display, build.release);
console.log('Sentry 发行配置', '浏览器', !!browser.dsn, '服务端', !!server.dsn);
