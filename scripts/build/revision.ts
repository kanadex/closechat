import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const number = '(?:0|[1-9][0-9]*)';
const pattern = new RegExp('^'+number+'[.]'+number+'[.]'+number+'(?:-(?:alpha|beta|rc)[.]'+number+')?$');
export const isReleaseVersion = (version:string) => pattern.test(version);

export function releaseArchive(platform:string, version:string) {
  return 'closechat-'+version+'-'+platform+(platform==='windows'?'.zip':'.tar.gz');
}

export interface BuildInfo {
  version: string;
  codename: string;
  display: string;
  commit: string;
  ref: string;
  release: string;
}

// Resolve git only in a source tree. An installation may live inside an unrelated checkout.
export function readBuild(root: string): BuildInfo {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (manifest.clctBuild) return manifest.clctBuild;
  function git(...args: string[]) {
    if (!existsSync(join(root, '.git'))) return '';
    try {
      return execFileSync('git', args, { cwd: root, encoding:'utf8', stdio:['ignore','pipe','ignore'] }).trim();
    } catch { return ''; }
  }
  const version: string = manifest.version;
  const commit = git('rev-parse', '--verify', 'HEAD');
  const ref = process.env.GITHUB_REF_NAME || git('branch','--show-current') || git('describe','--tags','--exact-match');
  const codename: string = manifest.codename;
  const display = [version,codename,commit.slice(0,7)].filter(Boolean).join('-') + (ref ? '(' + ref + ')' : '');
  return { version, codename, display, commit, ref, release: 'closechat@' + version + (commit ? '+' + commit.slice(0,12) : '') };
}

// The release workflow accepts only X.Y.Z and X.Y.Z-{alpha,beta,rc}.N.
export function compareReleases(left:string,right:string) {
  const parts=(value:string)=>{
    if (!isReleaseVersion(value)) throw Error('Invalid CloseChat version');
    const [core,label]=value.split('-');
    const [stage,iteration]=label?.split('.') ?? ['stable','0'];
    return [...core!.split('.').map(BigInt),BigInt(['alpha','beta','rc','stable'].indexOf(stage!)),BigInt(iteration!)];
  };
  const a=parts(left);
  const b=parts(right);
  for (const [i,item] of a.entries()) {
    if (item!==b[i]) return item>b[i]! ? 1 : -1;
  }
  return 0;
}
