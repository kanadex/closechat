// Optional replay against the audited, pinned original loader. No checkout,
// npm install, network fetch, or author code execution is needed.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {hostVersion} from '../../packages/plugin-loader/registry.ts';
import {packageToBundle} from '../../packages/plugin-loader/package-file.ts';

const baseline='ee8953c102deeecbc724fdbde250a9aab30444cc';
const root=fileURLToPath(new URL('../../',import.meta.url));

function admission(parse,bytes){
  try{parse(bytes);return 'accepted';}
  catch(error){
    if(error?.name==='ZodError')return 'schema';
    if(['plugin_invalid','plugin_incompatible','plugin_platform','plugin_store'].includes(error?.message))return error.message;
    throw error;
  }
}
async function withBaseline(check){
  // Use the workspace's locked zod version for both readers.
  const dir=mkdtempSync(join(root,'packages/shared/.loader-'));
  try{
    mkdirSync(join(dir,'shared/src'),{recursive:true});
    mkdirSync(join(dir,'plugin-loader'));
    for(const path of ['shared/src/plugins.ts','plugin-loader/registry.ts','plugin-loader/package-file.ts']){
      const code=execFileSync('git',['--no-replace-objects','show',baseline+':packages/'+path],{cwd:root});
      writeFileSync(join(dir,path),code);
    }
    const load=file=>import(pathToFileURL(join(dir,'plugin-loader',file)).href);
    const old=await load('package-file.ts');
    const registry=await load('registry.ts');
    return await check(registry,old);
  }finally{rmSync(dir,{recursive:true,force:true});}
}

export function compareLoaders(bytes){
  return withBaseline((registry,old)=>[
    {revision:baseline,host:registry.hostVersion,result:admission(old.packageToBundle,bytes)},
    {revision:'workspace',host:hostVersion,result:admission(packageToBundle,bytes)},
  ]);
}

// Replay the public wire format as well as package installation. Avoid running
// plugin code or passing the historical reader private server-side manifests.
export async function compareCatalog(bundles){
  const {publishCatalog,webProfile,verifyResource}=await import('../../packages/plugin-loader/catalog.ts');
  const {digest}=await import('../../packages/plugin-loader/registry.ts');
  const items=await Promise.all(bundles.map(async({server,administration,release,...bundle})=>({
    bundle,enabled:true,policy:'recommended',reason:'',digest:await digest(bundle),
    hasServer:!!server,commands:server?.commands??[],storageReady:true,missingTables:[],pendingFields:0
  })));
  const source={revision:1,ready:true,items};
  const legacy=JSON.parse(JSON.stringify(await publishCatalog(source)));
  const modern=JSON.parse(JSON.stringify(await publishCatalog(source,webProfile)));
  return withBaseline(async registry=>{
    const results=[];
    for(const item of items){
      const id=item.bundle.id;
      const old=legacy.items.find(i=>i.bundle.id===id);
      const entry=modern.items.find(i=>i.bundle.id===id);
      if(!entry||entry.negotiation.state!=='full')throw Error('Unexpected current negotiation for '+id);
      if(item.bundle.client){
        await verifyResource(entry,item.bundle,webProfile);
        if(old){
          if(old.digest!==await registry.digest(old.bundle))throw Error('Legacy digest mismatch for '+id);
          registry.parsePublicBundle(old.bundle,old.commands);
        }
      }
      results.push({id,legacy:old?'accepted':'omitted',current:entry.negotiation.state});
    }
    if(!results.some(r=>r.legacy==='accepted')||!results.some(r=>r.legacy==='omitted'))
      throw Error('The catalog needs both legacy and current-only fixtures');
    return {baseline,legacy:registry.hostVersion,current:hostVersion,results};
  });
}
