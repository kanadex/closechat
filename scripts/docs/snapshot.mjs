import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isSource, markdown, json } from './catalog.mjs';

function git(args, options) {
  return execFileSync('git', args, { maxBuffer: 32 * 1024 * 1024, ...options });
}

export function changed(args, paths) {
  const { status } = spawnSync('git', ['diff', ...args, '--quiet', '--', ...paths]);
  if (status !== 0 && status !== 1) throw Error('无法核对 Git 差异');
  return status === 1;
}

// Read all requested blobs in one invocation, including partially staged files.
function stagedBlobs(files, ids) {
  const input = files.map(file => ids.get(file) + '\n').join('');
  const bytes = git(['cat-file', '--batch'], { input });
  let offset = 0;
  return files.map(file => {
    const end = bytes.indexOf(10, offset);
    const [hash, type, size] = bytes.toString('ascii', offset, end).split(' ');
    if (type !== 'blob' || hash !== ids.get(file)) throw Error('无法读取暂存文件 ' + file);
    offset = end + 1 + Number(size) + 1;
    return [file, bytes.toString('utf8', end + 1, offset - 1)];
  });
}

export function snapshot(staged) {
  // Git keeps the published spelling even on a case-insensitive checkout.
  const args = staged ? ['--stage'] : ['--cached', '--others', '--exclude-standard'];
  const entries = git(['ls-files', '-z', ...args]).toString().split('\0').filter(Boolean);
  const files = new Map();
  for (const entry of entries) {
    if (staged) {
      const split = entry.indexOf('\t');
      const [, hash, stage] = entry.slice(0, split).split(' ');
      if (stage !== '0') throw Error('请先解决暂存区冲突');
      files.set(entry.slice(split + 1), hash);
    } else if (existsSync(entry)) {
      files.set(entry, null);
    }
  }
  const read = file => readFileSync(file, 'utf8');
  const selected = [...files.keys()].filter(file =>
    file === 'package.json' || file === markdown || file === json || isSource(file));
  const pages = new Map(staged ? stagedBlobs(selected, files) :
    selected.map(file => [file, read(file)]));
  const readTarget = file => staged ? stagedBlobs([file], files)[0][1] : read(file);
  return { files: files.keys(), pages, readTarget, version: JSON.parse(pages.get('package.json')).version };
}
