import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog, render } from './catalog.mjs';
import { checkLinks } from './links.mjs';
import { snapshot, changed } from './snapshot.mjs';

export function buildIndex({ pages, files, version, readTarget }) {
  const index = catalog(pages, version);
  const outputs = render(index);
  const links = checkLinks(new Map([...pages, ...outputs]), files, readTarget);
  const outdated = [...outputs.keys()].filter(file => pages.get(file) !== outputs.get(file));
  return { outputs, outdated, documents: index.documents.length, links };
}

export function updateIndex(root, input, { check = false, stage } = {}) {
  const { outputs, outdated, documents, links } = buildIndex(input);
  if (outdated.length && check) {
    throw Error(outdated.join('、') + ' 与文档不一致。请运行 pnpm run docs:index 并核对差异。');
  }
  if (stage) {
    for (const file of outdated) {
      const destination = join(root, file);
      const current = existsSync(destination) ? readFileSync(destination, 'utf8') : undefined;
      if (current !== input.pages.get(file) && current !== outputs.get(file)) {
        throw Error(file + ' 有未暂存的修改，请先核对。');
      }
    }
  }
  for (const file of outdated) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, outputs.get(file));
  }
  if (stage && outdated.length) stage(outdated);
  return { documents, links, updated: outdated.length };
}

function run(mode) {
  if (!['--check', '--staged', '--write'].includes(mode)) throw Error('用法 pnpm run docs:index 或 pnpm run docs:check');
  const staged = mode === '--staged';
  if (staged && !changed(['--cached'], ['docs', 'scripts/docs', 'package.json'])) return;
  const { documents, links, updated } = updateIndex(process.cwd(), snapshot(staged), {
    check: mode === '--check',
    stage: staged ? files => execFileSync('git', ['add', '--', ...files]) : undefined,
  });
  console.log('[docs] ' + documents + ' 篇文档，' + links + ' 处站内链接，更新 ' + updated + ' 份索引');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.chdir(fileURLToPath(new URL('../../', import.meta.url)));
    run(process.argv.length <= 3 ? process.argv[2] ?? '--write' : '');
  } catch (error) {
    console.error('[docs] ' + error.message);
    process.exitCode = 1;
  }
}
