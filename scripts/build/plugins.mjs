/*
 * Compile standalone packages and publish a hash-pinned index last. The host
 * imports neither author sources nor executable code from this directory.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createPlugin, writeProject } from './plugin-project.mjs';
import { compile } from '../../plugins/sdk/cli.mjs';
import { parseBundle, resolveGraph } from '../../packages/plugin-loader/registry.ts';

const root=fileURLToPath(new URL('../../',import.meta.url));
const home=join(root,'plugins');
const [mode,name,folder]=process.argv.slice(2).filter(a=>a!=='--');
if(mode==='--ensure' && existsSync(join(home,'dist','index.json'))) {
  const {loadDistribution}=await import('../../packages/api-server/src/plugins/store.ts');
  if(!loadDistribution().length)throw Error('Missing preinstalled packages');
  process.exit(0);
}
const dirs=readdirSync(join(home,'builtin'),{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name).sort();
const read=file=>readFileSync(file,'utf8').replaceAll('\r\n','\n');
function project(name) {
  if (['workbench','dispatch'].includes(name)) return join(home,'examples',name);
  if (!dirs.includes(name) || !/^[a-z][a-z0-9-]*$/.test(name)) throw Error('Unknown plugin');
  return join(home,'builtin',name);
}
async function build(name,emit) {
  const {bundle}=await compile(project(name),emit,[join(root,'packages/frontend/node_modules')]);
  const checked=parseBundle(bundle,dirs.includes(name));
  console.log('[plugins]',checked.id,checked.version,checked.permissions.length+' permissions');
  return checked;
}
if(mode==='--create'){
  console.log(createPlugin(name,folder));
} else if(mode==='--catalog-baseline'){
  const {compareCatalog}=await import('./plugin-baseline.mjs');
  const bundles=[];
  for(const dir of [...dirs,'workbench','dispatch'])bundles.push(await build(dir,false));
  console.log(JSON.stringify(await compareCatalog(bundles),null,2));
} else if(mode==='--compat'){
  const {packageCompatibility}=await import('../../packages/plugin-loader/package-file.ts');
  const bytes=readFileSync(name);
  const report=packageCompatibility(bytes);
  if(folder==='--baseline'){
    const {compareLoaders}=await import('./plugin-baseline.mjs');
    report.loaders=await compareLoaders(bytes);
  }
  console.log(JSON.stringify(report,null,2));
} else if (mode==='--export') {
  const source=project(name);
  if (folder && !/^[a-z][a-z0-9-]{0,50}$/.test(folder)) throw Error('Invalid export name');
  console.log(writeProject(source,join(root,'.local','plugin-projects',folder || name)));
} else if (mode==='--browser') {
  const {loadDistribution}=await import('../../packages/api-server/src/plugins/store.ts');
  const {sealSurfaceDocument}=await import('../../packages/plugin-loader/ui-surface.ts');
  const {verifySurfaces}=await import('../../plugins/sdk/browser.mjs');
  const {chromium}=await import('../../packages/api-server/node_modules/playwright/index.mjs');
  const {createRequire}=await import('node:module');
  const fluent=createRequire(join(root,'packages/frontend/package.json'))('@fluentui/react-components');
  const packages=loadDistribution();
  for(const dir of [...dirs,'dispatch']){
    const id=JSON.parse(read(join(project(dir),'manifest.json'))).id;
    const bundle=dirs.includes(dir)?packages.find(item=>item.id===id):await build(dir,false);
    if(!bundle)throw Error('Missing package '+id);
    if(!bundle.client?.surfaces?.length)continue;
    const suite=await import(pathToFileURL(join(project(dir),'test/browser.mjs')).href);
    await verifySurfaces({chromium,bundle,suite,seal:sealSurfaceDocument,
      themes:{light:fluent.webLightTheme,dark:fluent.webDarkTheme},
      channel:process.env.CLOSECHAT_BROWSER_CHANNEL??(process.platform==='win32'?'msedge':undefined)});
  }
} else if (mode==='--package') await build(name,true);
else {
  if (mode && mode!=='--check' && mode!=='--ensure') throw Error('Unknown option');
  const bundles=[];
  for (const dir of dirs) bundles.push(await build(dir,false));
  await build('workbench',false);
  await build('dispatch',false);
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
