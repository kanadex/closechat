import { mkdirSync, lstatSync, copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const home=fileURLToPath(new URL('../../plugins/',import.meta.url));
const read=file=>readFileSync(file,'utf8').replaceAll('\r\n','\n');

// Export and new-project creation share exactly the same SDK and CI envelope.
export function writeProject(source,folder,id) {
  const destination=resolve(folder);
  const stat=lstatSync(destination,{throwIfNoEntry:false});
  if(stat && (!id || !stat.isDirectory() || stat.isSymbolicLink() || readdirSync(destination).length))
    throw Error('Refusing to overwrite '+destination);
  mkdirSync(destination,{recursive:true});
  mkdirSync(join(destination,'sdk'));
  const sdk=JSON.parse(read(join(home,'sdk','package.json')));
  for (const item of ['package.json',...sdk.files])
    copyFileSync(join(home,'sdk',item),join(destination,'sdk',item));
  function copySources(from,to) {
    for (const item of readdirSync(from,{withFileTypes:true})) {
      if (item.name.startsWith('.') || ['dist','node_modules','sdk'].includes(item.name)) continue;
      const src=join(from,item.name), dest=join(to,item.name);
      if (item.isDirectory()) {
        mkdirSync(dest);
        copySources(src,dest);
      } else if (item.isFile() && /\.(?:md|ts|tsx|js|jsx|mjs|json|html|css|svg|png|jpg|jpeg|gif|webp)$/.test(item.name)) copyFileSync(src,dest);
    }
  }
  copySources(source,destination);
  const pkg=JSON.parse(read(join(destination,'package.json')));
  if(id){
    const path=join(destination,'manifest.json');
    const manifest=JSON.parse(read(path));
    manifest.id=id;
    pkg.name=id;
    writeFileSync(path,JSON.stringify(manifest,null,2)+'\n');
    writeFileSync(join(destination,'README.md'),read(join(destination,'README.md')).replaceAll('example.dispatch',id));
  }
  pkg.devDependencies['@closechat/plugin-sdk']='file:./sdk';
  writeFileSync(join(destination,'package.json'),JSON.stringify(pkg,null,2)+'\n');
  writeFileSync(join(destination,'pnpm-workspace.yaml'),'packages: []\nonlyBuiltDependencies:\n  - esbuild\n');
  writeFileSync(join(destination,'.npmrc'),'update-notifier=false\nmanage-package-manager-versions=false\n');
  writeFileSync(join(destination,'.gitignore'),'node_modules/\ndist/\n');
  mkdirSync(join(destination,'.github','workflows'),{recursive:true});
  writeFileSync(join(destination,'.github','workflows','ci.yml'),[
    'name: ci',
    'on:',
    '  push:',
    '    branches: ["**"]',
    '  pull_request:',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: pnpm/action-setup@v4',
    '        with:',
    '          version: 10.24.0',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 24',
    '      - run: pnpm install --ignore-scripts',
    ...(pkg.scripts['test:browser'] ? [
      '      - run: pnpm exec playwright install --with-deps chromium',
      '      - run: pnpm run test:browser',
    ] : []),
    '      - run: pnpm run check',
    '      - name: 校验安装包',
    '        run: test -s dist/closechat.plugin.ccplug',
    '',
  ].join('\n'));
  return destination;
}

export function createPlugin(folder,id) {
  if(!folder || typeof id!=='string' || id.length>50 || !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(id) || id.startsWith('closechat.'))
    throw Error('Usage: pnpm run create-plugin <empty-directory> <publisher.plugin>');
  return writeProject(join(home,'examples','dispatch'),folder,id);
}
