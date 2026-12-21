/*
 * Run compiled surfaces with synthetic host replies. The suite owns the scenario
 * and assertions. No session, live catalog, external requests or account data.
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

export async function verifySurfaces({ chromium, bundle, suite, seal, themes, channel }) {
  const browser = await chromium.launch({channel});
  try {
    for (const surface of bundle.client.surfaces) {
      for (const width of [320,600,960]) {
        const mode = width === 600 ? 'light' : 'dark';
        const page = await browser.newPage({viewport:{width,height:760},colorScheme:mode,
          reducedMotion:width===960?'no-preference':'reduce',hasTouch:width===320,isMobile:width===320});
        const events = [];
        let hasError = false;
        page.setDefaultTimeout(6000);
        page.on('pageerror',()=>{hasError=true;});
        const origin='https://fixture.invalid/';
        await page.route('**/*',route=>route.request().url()===origin
          ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0">'})
          :route.abort());
        await page.goto(origin);
        const options=(bundle.client.colors??[]).map(([key,label,color])=>({id:bundle.id+'/'+key,label,color}));
        const init={plugin:{id:bundle.id,name:bundle.name,version:bundle.version},surface:{id:surface.id,title:surface.title},
          theme:{mode,preference:mode,accent:options[0]?.id??'',options,tokens:themes?.[mode]??{}},
          context:{page:null,scope:null,local:{},passkeysSupported:false,conversations:suite.conversations??[]}};
        await page.exposeFunction('answer',async ({method,args})=>{
          events.push({method,args});
          if(method==='log'){
            assert.deepEqual(Object.keys(args),['event']);
            assert.ok(Object.hasOwn(bundle.client.journal?.events??{},args.event),'undeclared client log');
            return true;
          }
          if(method==='permissions.request'||method==='permissions.has')return bundle.permissions.includes(args.permission);
          if(method==='theme.get')return init.theme;
          if(method==='pickConversation')return init.context.conversations[0]?.id??null;
          if(method==='settings.unlock'||method==='settings.unlockPasskey'){
            const kind=method==='settings.unlock'?'open':'openKey';
            const op=bundle.access?.operations.find(item=>item.kind===kind);
            assert.ok(op,'missing settings operation');
            return suite.command(op.name,{});
          }
          if(method==='settings.showCollection'){
            assert.ok(bundle.access?.nativeCollection&&bundle.permissions.includes('message.collection.v1'));
            assert.ok(args.scope==='all'||init.context.conversations.some(c=>c.id===args.scope));
            return true;
          }
          if(method==='settings.collection'){
            assert.ok(bundle.access?.collection&&bundle.permissions.includes('message.collection.v1'));
            assert.ok(args.input.scope==='all'||init.context.conversations.some(c=>c.id===args.input.scope));
            return suite.collection(args.input);
          }
          if(method==='locateMessage'){
            assert.ok(init.context.conversations.some(c=>c.id===args.conversation));
            assert.ok(Number.isSafeInteger(args.seq)&&args.seq>0);
            return true;
          }
          if(method==='settings.run')return suite.command(args.name,args.input);
          if(method==='command')return suite.command(args.name,args.input);
          if(method==='openPage')assert.ok(args.page===null||surface.pages?.some(item=>item.id===args.page));
          return true;
        });
        await page.evaluate(({html,init})=>{
          const history=[];
          const iframe=document.createElement('iframe');
          iframe.setAttribute('sandbox','allow-scripts');
          iframe.style.cssText='visibility:hidden;width:100%;height:720px;border:0;display:block';
          const send=payload=>iframe.contentWindow.postMessage({source:'closechat.host',...payload},'*');
          const conversations=init.context.conversations;
          window.revokeConversations=()=>{
            Object.assign(init.context,{conversationAccess:false,conversations:[]});
            send({type:'event',event:'context',data:init.context});
          };
          window.addEventListener('message',async event=>{
            const message=event.data;
            if(event.source!==iframe.contentWindow||message?.source!=='closechat.plugin')return;
            if(message.type==='ready')return send({type:'event',event:'init',data:init});
            if(message.type==='themed'){
              requestAnimationFrame(()=>requestAnimationFrame(()=>{
                iframe.style.visibility='visible';iframe.dataset.themed='true';
              }));
              return;
            }
            if(message.type!=='request')return;
            const {method,id,args}=message;
            const value=await window.answer({method,args});
            send({type:'response',id,ok:true,value});
            if(method==='permissions.request'&&value&&args.permission==='client.conversations.v1'){
              Object.assign(init.context,{conversationAccess:true,conversations});
              send({type:'event',event:'context',data:init.context});
            }
            if(method==='openPage'){
              history.push({...init.context});
              Object.assign(init.context,args);
              send({type:'event',event:'context',data:init.context});
            }
            if(method==='back'){
              Object.assign(init.context,history.pop()??{page:null,scope:null});
              send({type:'event',event:'context',data:init.context});
            }
            if(method==='resize')iframe.style.height=Math.max(60,Math.min(4000,args.height))+'px';
          });
          iframe.srcdoc=html;
          document.body.append(iframe);
        },{html:seal(surface.html),init});
        try {
          await page.locator('iframe[data-themed=true]').waitFor({timeout:6000});
          const menuAction=async id=>{
            const menu=events.findLast(event=>event.method==='menu.set');
            assert.ok(menu?.args.items.some(item=>item.id===id&&!item.disabled));
            await page.evaluate(id=>document.querySelector('iframe').contentWindow.postMessage({
              source:'closechat.host',type:'event',event:'menu.action',data:id,
            },'*'),id);
          };
          const revokeConversations=()=>page.evaluate(()=>window.revokeConversations());
          await suite.surface({revokeConversations,frame:page.frameLocator('iframe'),events,width,id:surface.id,menuAction});
          assert.ok(!hasError,'script error');
          console.log('[surface]',bundle.id,surface.id,width,mode);
        } catch(error) {
          const line=String(error.message).split('\n').filter((s,i)=>i===0||s.includes('waiting for')||s.includes('intercepts pointer')).slice(0,3).map(s=>s.slice(0,140)).join(' ');
          console.warn('Recent calls',events.filter(e=>e.method!=='resize').slice(-6).map(e=>e.method));
          throw Error([bundle.id,surface.id,width,hasError?'script error':line].join(' '));
        } finally { await page.close(); }
      }
    }
  } finally { await browser.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const {compile}=await import('./cli.mjs');
  const {bundle}=await compile(process.cwd(),false);
  const suite=await import(pathToFileURL(process.cwd()+'/test/browser.mjs').href);
  const {chromium}=await import('playwright');
  const seal=html=>html.replace(/<head[^>]*>/i,head=>head+'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:">');
  await verifySurfaces({chromium,bundle,suite,seal,channel:process.env.CLOSECHAT_BROWSER_CHANNEL??(process.platform==='win32'?'msedge':undefined)});
}
