#!/usr/bin/env node
/*
 * No parent workspace is required. All paths are relative to the author's project.
 * A successful build replaces the installable file only after both entries compile.
 */
import { build } from 'esbuild';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { realpathSync, mkdirSync, readFileSync, existsSync, watch, renameSync, writeFileSync } from 'node:fs';
import { resolve, join, relative, dirname, extname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hash = data => createHash('sha256').update(data).digest('hex');
const uiRuntime=readFileSync(new URL('./plugin-ui.js',import.meta.url),'utf8');
const htmlLimit=1048576;
const packageLimit=1572864;
const archiveLimit=2*1024*1024;
const packageFile='closechat.plugin.ccplug';
const mime={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.svg':'image/svg+xml'};
const encoder=new TextEncoder();
const crcTable=new Uint32Array(256);
for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);crcTable[n]=c>>>0;}
function crc32(bytes){let crc=0xffffffff;for(const byte of bytes)crc=crcTable[(crc^byte)&0xff]^(crc>>>8);return (crc^0xffffffff)>>>0;}
function packPluginFiles(files){
  if(files.size>64)throw Error('Plugin package has too many files');
  const entries=[...files.keys()].sort().map(name=>{const value=files.get(name);const data=typeof value==='string'?encoder.encode(value):value;return {name:encoder.encode(name),data,crc:crc32(data)};});
  const parts=[],central=[];let offset=0;
  for(const entry of entries){
    const local=new Uint8Array(30),lv=new DataView(local.buffer);
    lv.setUint32(0,0x04034b50,true);lv.setUint16(4,20,true);lv.setUint16(6,0x0800,true);lv.setUint16(12,0x0021,true);
    lv.setUint32(14,entry.crc,true);lv.setUint32(18,entry.data.byteLength,true);lv.setUint32(22,entry.data.byteLength,true);lv.setUint16(26,entry.name.byteLength,true);
    parts.push(local,entry.name,entry.data);
    const dir=new Uint8Array(46),dv=new DataView(dir.buffer);
    dv.setUint32(0,0x02014b50,true);dv.setUint16(4,20,true);dv.setUint16(6,20,true);dv.setUint16(8,0x0800,true);dv.setUint16(14,0x0021,true);
    dv.setUint32(16,entry.crc,true);dv.setUint32(20,entry.data.byteLength,true);dv.setUint32(24,entry.data.byteLength,true);dv.setUint16(28,entry.name.byteLength,true);dv.setUint32(42,offset,true);
    central.push(dir,entry.name);offset+=local.byteLength+entry.name.byteLength+entry.data.byteLength;
  }
  const centralSize=central.reduce((sum,part)=>sum+part.byteLength,0);
  const end=new Uint8Array(22),ev=new DataView(end.buffer);
  ev.setUint32(0,0x06054b50,true);ev.setUint16(8,entries.length,true);ev.setUint16(10,entries.length,true);ev.setUint32(12,centralSize,true);ev.setUint32(16,offset,true);
  const size=parts.reduce((sum,part)=>sum+part.byteLength,0)+centralSize+22;
  if(size>archiveLimit)throw Error('Plugin package exceeds '+archiveLimit+' bytes');
  const output=new Uint8Array(size);let cursor=0;
  for(const part of [...parts,...central,end]){output.set(part,cursor);cursor+=part.byteLength;}
  return output;
}
function packPluginPackage(bundle){
  const manifest=JSON.parse(JSON.stringify(bundle));
  delete manifest.readme;
  if(manifest.client)delete manifest.client.program;
  if(manifest.server)delete manifest.server.program;
  for(const surface of manifest.client?.surfaces??[])delete surface.html;
  const files=new Map();
  files.set('closechat.package.json',JSON.stringify({format:'closechat-plugin',formatVersion:1,id:bundle.id,version:bundle.version},null,2)+'\n');
  files.set('manifest.json',JSON.stringify(manifest)+'\n');
  files.set('README.md',bundle.readme+'\n');
  if(bundle.client?.program)files.set('client.js',bundle.client.program);
  if(bundle.server?.program)files.set('server.js',bundle.server.program);
  for(const surface of bundle.client?.surfaces??[]){
    if(!surface.entry||!surface.html)throw Error('Surface entry and html are required');
    files.set(surface.entry,surface.html);
  }
  return packPluginFiles(files);
}
function attribute(tag,name){
  const found=new RegExp('\\b'+name+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))','i').exec(tag);
  return found?.[1]??found?.[2]??found?.[3];
}
function localFile(root,base,reference){
  if(!reference || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)) throw Error('Surface resources must be local files: '+reference);
  const clean=reference.split(/[?#]/)[0];
  const file=resolve(base,clean);
  const rel=relative(root,file);
  if(!rel || rel.startsWith('..') || rel.split(sep).includes('node_modules') && !/^ui[\\/]/.test(reference)) throw Error('Surface resource escapes project: '+reference);
  if(!existsSync(file)) throw Error('Missing surface resource: '+reference);
  return file;
}
async function compileScript(root,file,nodePaths){
  const result=await build({absWorkingDir:root,entryPoints:[file],format:'iife',platform:'browser',target:'es2020',bundle:true,write:false,minify:true,charset:'utf8',jsx:'automatic',logLevel:'silent',alias:{'@closechat/plugin-sdk/ui':fileURLToPath(new URL('./ui.mjs',import.meta.url))},nodePaths:[join(root,'node_modules'),...nodePaths]});
  return result.outputFiles[0].text.replace(/<\/script/gi,'<\\/script');
}
async function compileSurface(project,surface,nodePaths){
  if(!surface?.id || typeof surface.entry!=='string') throw Error('Surface requires id and entry');
  const root=resolve(project);
  const file=localFile(root,root,surface.entry);
  const base=dirname(file);
  if(extname(file).toLowerCase()!=='.html') throw Error('Surface entry must be HTML');
  let html=readFileSync(file,'utf8').replaceAll('\r\n','\n');
  if(/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy/i.test(html)) throw Error('Surface must not declare its own CSP');
  if(!/<head(?:\s[^>]*)?>/i.test(html)) throw Error('Surface HTML requires a head element');
  const links=[...html.matchAll(/<link\b[^>]*>/gi)];
  for(const match of links){
    if((attribute(match[0],'rel')??'').toLowerCase()!=='stylesheet') continue;
    const css=readFileSync(localFile(root,base,attribute(match[0],'href')??''),'utf8').replaceAll('\r\n','\n');
    if(/<\/style/i.test(css)) throw Error('Stylesheet contains a closing style tag');
    html=html.replace(match[0],()=>'<style>\n'+css+'\n</style>');
  }
  for(const match of [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]){
    const src=attribute(match[1]??'','src');
    if(!src) continue;
    const script=await compileScript(root,localFile(root,base,src),nodePaths);
    html=html.replace(match[0],()=>'<script>\n'+script+'\n</script>');
  }
  for(const match of [...html.matchAll(/<img\b[^>]*>/gi)]){
    const src=attribute(match[0],'src');
    if(!src || /^data:/i.test(src)) continue;
    const image=localFile(root,base,src);
    const type=mime[extname(image).toLowerCase()];
    if(!type) throw Error('Unsupported image type: '+src);
    const data='data:'+type+';base64,'+readFileSync(image).toString('base64');
    html=html.replace(match[0],()=>match[0].replace(src,data));
  }
  if(/\b(?:src|href)\s*=\s*["'](?:https?:)?\/\//i.test(html)) throw Error('Surface must not reference network resources');
  const runtime='<script data-closechat-runtime>\n'+uiRuntime.replace(/<\/script/gi,'<\\/script')+'\n</script>';
  html=html.replace(/<head(\s[^>]*)?>/i,head=>head+runtime);
  if(html.length>htmlLimit) throw Error('Surface exceeds '+htmlLimit+' characters');
  const built={id:surface.id,title:surface.title,slot:surface.slot,entry:surface.entry,html};
  if(surface.description) built.description=surface.description;
  if(surface.icon) built.icon=surface.icon;
  if(surface.legacySettings) built.legacySettings=surface.legacySettings;
  if(surface.pages){
    if(surface.slot==='appearance.accent'||!Array.isArray(surface.pages)||!surface.pages.length||surface.pages.length>16
      ||surface.pages.some(page=>!page||!(/^[a-z][a-z0-9_]{0,32}$/).test(page.id)||typeof page.title!=='string'||!page.title.trim())
      ||new Set(surface.pages.map(page=>page.id)).size!==surface.pages.length)throw Error('Invalid surface pages');
    built.pages=surface.pages;
  }
  return built;
}
// Sign the parsed manifest and every compiled entry, independent of ZIP timestamps.
export function signRelease(bundle,source,pem){
  if(bundle.release||!/^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(source)||/\/\.{1,2}$/.test(source))throw Error('Invalid release source');
  const privateKey=createPrivateKey(pem);
  if(privateKey.asymmetricKeyType!=='ed25519')throw Error('Expected Ed25519 key');
  const key=hash(createPublicKey(privateKey).export({type:'spki',format:'der'}));
  const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':
    value&&typeof value==='object'?'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}':JSON.stringify(value);
  const payload=canonical(['closechat.release.v1',source,key,bundle]);
  return {...bundle,release:{source,key,signature:sign(null,Buffer.from(payload),privateKey).toString('base64url')}};
}

export async function compile(project, emit = true, nodePaths = [], signing) {
  const root=resolve(project);
  const read = file=>readFileSync(join(root,file),'utf8').replaceAll('\r\n','\n');
  const manifest=JSON.parse(read('manifest.json'));
  const descriptor=JSON.parse(read('package.json'));
  if (descriptor.version!==manifest.version || manifest.apiVersion!==1 || !manifest.id?.includes('.')) throw Error('Check package version, id and apiVersion');
  if (!manifest.server && !manifest.client) throw Error('Missing entry');
  if(manifest.release)throw Error('Sign the compiled package instead of editing release metadata');
  let bundle={...manifest,readme:read('README.md').trim()};
  if(manifest.client?.surfaces){
    const surfaces=[];
    for(const surface of manifest.client.surfaces) surfaces.push(await compileSurface(root,surface,nodePaths));
    bundle.client={...manifest.client,surfaces};
  }
  if (!bundle.readme || bundle.readme.length>16384) throw Error('README must contain 1-16384 characters');
  const dir=join(root,'dist');
  for (const side of ['client','server']) {
    const located=existsSync(join(root,'src',side+'.ts')) ? 'src/'+side+'.ts' : side+'.ts';
    if (!bundle[side]) {
      if (existsSync(join(root,'src',side+'.ts')) || existsSync(join(root,side+'.ts'))) throw Error('Undeclared '+side+' entry');
      continue;
    }
    const needsClientProgram=side==='client' && Boolean(bundle.client.interactions || bundle.client.colors?.length || bundle.client.view || bundle.client.page || bundle.client.forms?.length || bundle.client.slots.includes('message.badge') || bundle.client.slots.includes('message.bubble'));
    if (side==='client' && !needsClientProgram && !existsSync(join(root,located))) continue;
    if (!existsSync(join(root,located))) throw Error('Missing '+side+' entry: src/'+side+'.ts');
    const methods=[
      ...(side==='server' && bundle.server.guard ? ['protect','inspect',...(bundle.access?.activeView?['activeView']:[]),...(bundle.server.validateSend?['activate']:[])] : ['activate']),
      ...(side==='client' && bundle.client.motion ? ['motion'] : []),
      ...(side==='client' && bundle.client.view ? ['render','event'] : []),
      ...(side==='client' && bundle.client.interactions ? ['interact',...(bundle.access?['selection']:[])] : []),
      ...(side==='client' && bundle.client.page ? ['run'] : []),
      ...(side==='server' && bundle.server?.commands?.length ? ['command'] : []),
      ...(side==='server' && bundle.server?.hooks?.includes('message.beforeSend') ? ['beforeSend'] : []),
      ...(side==='server' && bundle.server?.hooks?.includes('message.afterSend') ? ['afterSend'] : []),
    ].join(',');
    const result=await build({
      absWorkingDir:root,stdin:{contents:'export {'+methods+'} from "./'+located+'"',resolveDir:root,loader:'ts'},format:'iife',globalName:'CloseChatExtension',
      platform:'neutral',target:'es2022',bundle:true,metafile:true,write:false,
      sourcemap:'external',sourcesContent:false,outfile:side+'.js',minify:true,legalComments:'none',charset:'utf8',logLevel:'silent',
    });
    const program=result.outputFiles.find(file=>file.path.endsWith('.js')).text;
    const raw=JSON.parse(result.outputFiles.find(file=>file.path.endsWith('.js.map')).text);
    const sources=raw.sources.map(path=>path==='<stdin>'?'sdk-entry.js':path);
    if(sources.length>128||sources.some(path=>path.length>112||!/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.[cm]?[jt]sx?$/.test(path))||
       raw.mappings.length>196608)throw Error('Invalid source map: check module paths and size');
    const inputs=Object.keys(result.metafile.inputs);
    if (inputs.some(path=>path.startsWith('../') || path.includes(':') || path.includes('node_modules/'))) throw Error('Use relative project modules and type-only SDK imports');
    if (program.length>24576) throw Error('Program exceeds 24576 characters');
    bundle[side]={...bundle[side],program,debugMap:{sources,mappings:raw.mappings}};
  }
  if(signing)bundle=signRelease(bundle,signing.source,readFileSync(signing.key));
  const data=JSON.stringify(bundle)+'\n';
  if (Buffer.byteLength(data)>packageLimit) throw Error('Package exceeds '+packageLimit+' bytes');
  const archive=packPluginPackage(bundle);
  const sums={[packageFile]:hash(archive)};
  if (emit) {
    mkdirSync(dir,{recursive:true});
    for (const [path,value] of [[packageFile,archive],['sha256.json',JSON.stringify(sums,null,2)+'\n']]) {
      const dest=join(dir,path);
      writeFileSync(dest+'.tmp',value);
      renameSync(dest+'.tmp',dest);
    }
    console.log('[build]',bundle.id,bundle.version,packageFile,sums[packageFile]);
  }
  return {bundle,sums};
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href===import.meta.url) {
  const project=process.cwd();
  const key=process.argv.indexOf('--sign-key'),source=process.argv.indexOf('--source');
  if((key>=0)!==(source>=0)||(key>=0&&process.argv.includes('--watch')))throw Error('Signing requires --sign-key and --source without --watch');
  await compile(project,true,[],key<0?undefined:{key:process.argv[key+1],source:process.argv[source+1]});
  if (process.argv.includes('--watch')) {
    let timer, queue=Promise.resolve();
    watch(project,{recursive:true},(_,file)=>{
      if (!file || /^(?:dist|node_modules|\.git)[\\/]/.test(file) || !/\.(?:ts|tsx|js|jsx|mjs|json|md|html|css)$/.test(file)) return;
      clearTimeout(timer);
      timer=setTimeout(()=>{queue=queue.then(()=>compile(project)).catch(e=>console.error(e.message));},150);
    });
    console.log('Watching plugin sources. Ctrl+C to stop.');
  }
}
