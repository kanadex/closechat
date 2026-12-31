import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export function temporaryDirectory(t:TestContext, purpose:string) {
  const path = mkdtempSync(join(tmpdir(), 'closechat-'+purpose+'-'));
  t.after(() => rmSync(path,{recursive:true,force:true,maxRetries:3}));
  return path;
}
