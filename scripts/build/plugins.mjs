/*
 * Compile standalone packages and publish a hash-pinned index last. The host
 * imports neither author sources nor executable code from this directory.
 */
import { mkdirSync, copyFileSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { compile } from '../../plugins/sdk/cli.mjs';
import { parseBundle, resolveGraph } from '../../packages/plugin-loader/registry.ts';

const root=fileURLToPath(new URL('../../',import.meta.url));
const home=join(root,'plugins');
const [mode,name,folder]=process.argv.slice(2).filter(a=>a!=='--');
if(mode==='--ensure' && existsSync(join(home,'dist','index.json'))) process.exit(0);
const dirs=readdirSync(join(home,'builtin'),{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name).sort();
const read=file=>readFileSync(file,'utf8').replaceAll('\r\n','\n');
function project(name) {
  if (name==='workbench') return join(home,'examples',name);
  if (!dirs.includes(name) || !/^[a-z][a-z0-9-]*$/.test(name)) throw Error('Unknown plugin');
  return join(home,'builtin',name);
}
async function build(name,emit) {
  const {bundle}=await compile(project(name),emit);
  const checked=parseBundle(bundle,dirs.includes(name));
  console.log('[plugins]',checked.id,checked.version,checked.permissions.join(', '));
  return checked;
}
if (mode==='--export') {
  const source=project(name);
  if (folder && !/^[a-z][a-z0-9-]{0,50}$/.test(folder)) throw Error('Invalid export name');
  const destination=join(root,'.local','plugin-projects',folder || name);
  if (existsSync(destination)) throw Error('Refusing to overwrite '+destination);
  mkdirSync(join(destination,'sdk'),{recursive:true});
  for (const item of ['package.json','README.md','index.d.ts','ui.d.ts','ui.mjs','cli.mjs','plugin-ui.js'])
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
    '      - run: pnpm run check',
    '      - name: 校验安装包',
    '        run: test -s dist/closechat.plugin.ccplug',
    '',
  ].join('\n'));
  console.log(destination);
} else if (mode==='--package') await build(name,true);
else {
  if (mode && mode!=='--check' && mode!=='--ensure') throw Error('Unknown option');
  const bundles=[];
  for (const dir of dirs) bundles.push(await build(dir,false));
  await build('workbench',false);
  const { PluginPackageStore }=await import('../../packages/api-server/src/plugins/store.ts');
  const { digest }=await import('../../packages/plugin-loader/registry.ts');
  const store=new PluginPackageStore(join(home,'dist'));
  const index=[];
  for (const bundle of resolveGraph(bundles)) {
    const sha256=await digest(bundle);
    store.write(bundle);
    const loaded=store.read(bundle.id,bundle.version,true);
    if (await digest(loaded)!==sha256) throw Error('Plugin output mismatch: '+bundle.id);
    index.push({id:bundle.id,version:bundle.version,sha256});
  }
  const {renameSync}=await import('node:fs');
  mkdirSync(store.root,{recursive:true});
  const file=join(store.root,'index.json');
  const data=JSON.stringify(index,null,2)+'\n';
  if (!existsSync(file) || read(file)!==data) {
    const temporary=file+'.'+process.pid+'.tmp';
    writeFileSync(temporary,data);
    renameSync(temporary,file);
  }
}
