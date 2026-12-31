import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { InstallationPlan } from '@closechat/shared/admin';
import { planDigest } from '../schema-reconcile.ts';
import { resolveDatabaseTargets } from '../database.ts';

// Use the distribution's schema command and its reviewed plan. The browser never supplies SQL.
export function installationDatabase(program:string, root:string, packaged:boolean, node=process.execPath) {
  const entry = join(program, packaged ? 'packages/api-server/dist/schema-cli.js' : 'packages/api-server/src/schema-cli.ts');
  const local = join(root,'.local');
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(CLOSECHAT_|CLCT_|NODE_OPTIONS$|NODE_PATH$)/i.test(name)));
  async function run(values:NodeJS.ProcessEnv, args:string[]) {
    const targets = resolveDatabaseTargets(values,true);
    if (targets.some(target=>target.client!=='mysql')) throw Error('Expected MySQL');
    await promisify(execFile)(node,[realpathSync(entry),...args],{
      cwd:program, env:{...inherited,...values,CLOSECHAT_ROOT:root}, windowsHide:true,
      timeout:120000, maxBuffer:16*1024*1024,
    });
  }
  return {
    async plan(values:NodeJS.ProcessEnv):Promise<InstallationPlan> {
      await run(values,['plan','--inspect']);
      const {digest,plans,tables,createdAt}=JSON.parse(readFileSync(join(local,'db-plan.json'),'utf8'));
      if (planDigest(plans)!==digest) throw Error('Invalid plan');
      return {digest,plans,tables,checkedAt:Date.parse(createdAt)};
    },
    async apply(values:NodeJS.ProcessEnv,digest:string) {
      const request=randomUUID();
      const record=(result:string)=>appendFileSync(join(local,'operations.jsonl'),JSON.stringify({
        at:new Date().toISOString(), actor:'setup', tool:'closechat', command:'db sync', request, digest, result,
      })+'\n',{mode:0o600,flush:true});
      record('started');
      try {
        await run(values,['sync','--digest='+digest]);
      } catch (error) {
        record('failed');
        throw error;
      }
      record('completed');
    },
  };
}
