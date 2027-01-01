import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPolicies } from '../../packages/api-server/src/sentry.ts';
import { readBuild, isReleaseVersion } from './revision.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const build = readBuild(root);
if (!isReleaseVersion(build.version)) throw Error('版本号格式无效');
if (!/^[a-z][a-z0-9]{0,31}$/i.test(build.codename ?? '')) throw Error('请在根 package.json 中填写发行代号');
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

// GitHub verifies the annotated tag and its target independently.
if (process.argv.includes('--signatures')) {
  const repo = process.env.GITHUB_REPOSITORY || '{owner}/{repo}';
  const get = path => JSON.parse(execFileSync('gh', ['api', 'repos/'+repo+'/git/'+path], {
    cwd:root, encoding:'utf8', timeout:15000, stdio:['ignore','pipe','ignore'],
  }));
  const lines = ['### GitHub 签名 · '+tag, ''];
  const report = (label, verification) => {
    const state = verification?.verified ? 'Verified' : verification?.reason || '未取得验证结果';
    lines.push('- '+label+'　'+state);
    if (!verification?.verified && process.env.GITHUB_ACTIONS)
      console.log('::warning::'+label+' 未通过 GitHub 签名验证（'+state+'）');
  };
  try {
    const ref = get('ref/tags/'+tag).object;
    const annotated = ref.type==='tag' ? get('tags/'+ref.sha) : null;
    report('标签 '+tag, annotated ? annotated.verification : {reason:'轻量标签，无独立签名'});
    const target = annotated?.object ?? ref;
    if (target.type!=='commit') throw Error('标签未直接指向提交');
    const commit = get('commits/'+target.sha);
    report('提交 '+commit.sha.slice(0,7), commit.verification);
    if (commit.sha!==build.commit) lines.push('- 远端标签与当前检出的提交不同，请核对发行来源。');
  } catch {
    const message = '未能读取 '+tag+' 的签名，请在 GitHub 的 Tags 和 Commits 页面分别核对。';
    lines.push('- '+message);
    if (process.env.GITHUB_ACTIONS) console.log('::warning::'+message);
    else process.exitCode = 1;
  }
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,lines.join('\n')+'\n');
}
