/// <reference lib="dom" />
/*
 * Integration driver for browser extensions. Only repository test modules are
 * imported here. Installed packages never provide executable fixture hooks.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import type { Browser, Page } from 'playwright';
import { loadDistribution } from '../src/plugins/store.ts';
import { bundleToPackage } from '../../plugin-loader/package-file.ts';

type Context = { disconnectPeer:()=>Promise<void>; upgradeHosted:(reprompt?:boolean)=>Promise<void>;base:string; browser:Browser; sender:{name:string}; password:string; mark:(label:string)=>void };
export async function preparePlugins(survivor:Page, context:Context) {
  const started = Date.now();
  const root = new URL('../../../plugins/builtin/', import.meta.url);
  const projects = new Map(readdirSync(root,{withFileTypes:true}).filter(item=>item.isDirectory()).map(item=>{
    const manifest = JSON.parse(readFileSync(new URL(item.name+'/manifest.json',root),'utf8'));
    return [manifest.id as string, item.name] as const;
  }));
  const suites = await Promise.all(loadDistribution().map(async bundle => {
    const name = projects.get(bundle.id);
    if(!name)throw Error('Missing built-in test project');
    const hooks = await import(new URL(name+'/test/browser.mjs',root).href);
    return {bundle,hooks};
  }));
  for (const {hooks} of suites) await hooks.prepare?.({...context,survivor});
  return async (desktop:Page,conversationId:string,imageSeq:number,tallSeq:number) => {
    const {base,mark}=context;
    for (const {hooks,bundle} of suites) await hooks.catalog?.({desktop,mark,bundle,bundleToPackage});
    mark('hosted client requires consent before downloading an update with extra permissions');
    await desktop.goto(base+'/plugins');
    const card=desktop.locator('[data-plugin="fixture.hosted"]');
    await card.waitFor();
    assert.equal(await card.getByRole('switch').isChecked(),false);
    await desktop.getByRole('button',{name:'使用说明',exact:true}).click();
    await desktop.getByRole('button',{name:'我已了解，进入插件管理'}).click();
    const downloads:string[]=[];
    const observe=(request:import('playwright').Request)=>{
      const raw=request.headers()['x-closechat-resource'];
      if(raw&&JSON.parse(raw).id==='fixture.hosted')downloads.push(JSON.parse(raw).digest);
    };
    desktop.on('request',observe);
    await card.getByRole('switch').press('Space');
    await card.locator('input:checked').waitFor({state:'attached'});
    assert.equal(downloads.length,1);
    await desktop.bringToFront();
    await desktop.getByRole('link',{name:'好友',exact:true}).click();
    await desktop.locator('[data-friends-list]').waitFor();
    await context.upgradeHosted();
    const dialog=desktop.getByRole('dialog');
    await dialog.getByText('确认新增权限').waitFor();
    await dialog.getByLabel(/^插件版本 /).waitFor();
    const identity=dialog.locator('dl');
    assert.deepEqual(await identity.locator('dt').allTextContents(),['作者','插件标识']);
    assert.equal(await identity.locator('dd').last().textContent(),'fixture.hosted');
    assert.ok(await identity.evaluate(dl=>{
      const [author,id]=Array.from(dl.querySelectorAll('dd'),cell=>cell.getBoundingClientRect());
      return author && id && author.left===id.left && author.bottom<=id.top && dl.scrollWidth<=dl.clientWidth;
    }));
    assert.equal(downloads.length,1);
    await dialog.getByRole('button',{name:'稍后再说'}).click();
    await desktop.getByRole('link',{name:'插件',exact:true}).click();
    await card.getByRole('button',{name:'查看权限'}).waitFor();
    await desktop.reload();
    await card.getByRole('button',{name:'查看权限'}).click();
    assert.equal(downloads.length,1);
    await dialog.getByRole('button',{name:'允许并启用'}).click();
    await card.locator('input:checked').waitFor({state:'attached'});
    assert.equal(new Set(downloads).size,2);
    await desktop.reload();
    await card.locator('input:checked').waitFor({state:'attached'});
    assert.equal(downloads.length,2);
    await context.upgradeHosted(true);
    await dialog.getByText(/管理员已更新分发策略/).waitFor();
    await desktop.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await desktop.reload();
    await card.getByRole('button',{name:'查看权限'}).click();
    await dialog.getByRole('button',{name:'允许并启用'}).click();
    await card.locator('input:checked').waitFor({state:'attached'});
    assert.equal(downloads.length,2);
    desktop.off('request',observe);
    await desktop.goto(base+'/messages/'+conversationId);
    await desktop.getByRole('textbox',{name:'输入消息'}).waitFor();
    await checkContributions(desktop,base,conversationId,started,mark);
    for (const {hooks} of suites) await hooks.verify?.({...context,conversationId,imageSeq,tallSeq});
  };
}

async function checkContributions(desktop:Page,base:string,conversationId:string,started:number,mark:Context['mark']) {
  mark('client plugin shortcut opens the tool page with message text');
  await desktop.getByRole('link',{name:'插件',exact:true}).click();
  await desktop.getByRole('button',{name:'安装',exact:true}).click();
  const shortcut={
    id:'fixture.tool',name:'夹具工具',author:'Fixture',description:'从消息菜单打开工具页。',version:'1.0.0',apiVersion:1,
    readme:'# 夹具工具\n\n把文字交给本机工具页处理。',engines:{client:'^1.0.0'},platforms:['web'],requires:[],optional:[],
    permissions:['settings.page.v1','ui.shortcut.v1'],
    client:{page:'把需要统计的文字放在这里。',slots:['settings.page','message.context','chat.toolbar','selection.toolbar'],
      program:"var CloseChatExtension={activate:function(){return {page:'把需要统计的文字放在这里。'}},run:function(input){function crashClient(data){throw Error(data)}if(input==='private-input')crashClient(input);return '已处理 '+input.length+' 个字符'}};"},
  };
  await desktop.locator('input[type=file][accept=".ccplug"]').setInputFiles({
    name:'closechat.plugin.ccplug',mimeType:'application/zip',buffer:Buffer.from(bundleToPackage(shortcut as never)),
  });
  await desktop.getByRole('button',{name:'审核安装'}).click();
  await desktop.getByRole('dialog').getByRole('button',{name:'确认安装'}).click();
  const shortcutCard=desktop.locator('[data-plugin="fixture.tool"]');
  await shortcutCard.getByRole('switch').press('Space');
  await shortcutCard.locator('input:checked').waitFor({state:'attached'});
  mark('independent interaction provider receives metadata, handles cancellation and confirmation');
  const inspector={
    ...shortcut,id:'fixture.inspect',name:'消息摘要夹具',
    permissions:['ui.interaction.v1','ui.message.menu.v1'],
    client:{interactions:true,slots:['message.context'],program:`var CloseChatExtension={
      activate:function(){return {interactions:{idle:"info",items:[
        {id:"describe",label:"消息类型",icon:"info",target:"normal",slot:"message.context"}]}}},
      interact:function(event){
        var row=event.context.rows[0];
        if(!row.seq||row.text!==undefined||row.attachment!==undefined)throw Error("projection");
        if(event.phase==="open")return {kind:"dialog",title:"读取消息类型",hint:row.kind,confirm:"提交标注",field:"标注内容"};
        return {kind:"notice",text:event.phase==="confirm"?"已标注 "+event.context.value:"已取消"};
      }};`},
  };
  await desktop.getByRole('button',{name:'安装',exact:true}).click();
  await desktop.locator('input[type=file][accept=".ccplug"]').setInputFiles({
    name:'closechat.plugin.ccplug',mimeType:'application/zip',buffer:Buffer.from(bundleToPackage(inspector as never)),
  });
  await desktop.getByRole('button',{name:'审核安装'}).click();
  await desktop.getByRole('dialog').getByRole('button',{name:'确认安装'}).click();
  const inspectorCard=desktop.locator('[data-plugin="fixture.inspect"]');
  await inspectorCard.getByRole('switch').press('Space');
  await inspectorCard.locator('input:checked').waitFor({state:'attached'});
  await desktop.getByRole('link',{name:'消息',exact:true}).click();
  await desktop.getByRole('textbox',{name:'输入消息'}).waitFor();
  await desktop.locator('[data-seq]').first().waitFor();
  await desktop.locator('[aria-label="更多消息操作"]').first().waitFor();
  const shortcutInfo = await desktop.evaluate(() => {
    for (const stale of Array.from(document.querySelectorAll('[data-shortcut-fixture]'))) stale.removeAttribute('data-shortcut-fixture');
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-seq]')).reverse();
    const info = { rows: rows.length, bubbles: document.querySelectorAll('[data-message-bubble]').length,
      triggers: document.querySelectorAll('[aria-label="更多消息操作"]').length, marked: false };
    for (const row of rows) {
      const bubble = row.querySelector<HTMLElement>('[data-message-bubble]');
      const trigger = row.querySelector('[aria-label="更多消息操作"]');
      if (!bubble || !trigger) continue;
      const copy = bubble.cloneNode(true) as HTMLElement;
      for (const meta of Array.from(copy.querySelectorAll('time,button,[data-forward-source],.closechat-message-stamp'))) meta.remove();
      if (!(copy.textContent ?? '').trim()) continue;
      row.setAttribute('data-shortcut-fixture','1');
      info.marked = true;
      break;
    }
    return info;
  });
  assert.ok(shortcutInfo.marked, 'shortcut row: ' + JSON.stringify(shortcutInfo));
  const shortcutRow=desktop.locator('[data-shortcut-fixture="1"]');
  for(const cancel of [true,false]){
    await shortcutRow.getByRole('button',{name:'更多消息操作'}).click();
    await desktop.getByRole('menuitem',{name:'消息类型',exact:true}).click();
    const dialog=desktop.getByRole('dialog',{name:'读取消息类型'});
    await dialog.getByLabel('标注内容').fill('fixture');
    await dialog.getByRole('button',{name:cancel?'取消':'提交标注',exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    if(!cancel)await desktop.getByText('已标注 fixture',{exact:true}).waitFor();
  }
  await shortcutRow.getByRole('button',{name:'更多消息操作'}).click();
  await desktop.getByRole('menuitem',{name:'夹具工具'}).click();
  const shortcutInput=desktop.getByLabel('本次输入');
  await shortcutInput.waitFor();
  assert.ok((await shortcutInput.inputValue()).length>0,'shortcut opens with the message text');
  await desktop.getByRole('button',{name:'运行',exact:true}).click();
  await desktop.getByText(/已处理 \d+ 个字符/).waitFor();
  await shortcutInput.fill('private-input');
  await desktop.getByRole('button',{name:'运行',exact:true}).click();
  await desktop.getByText(/运行失败。请检查插件入口/).waitFor();
  await desktop.getByRole('link',{name:'日志',exact:true}).click();
  await desktop.getByLabel('筛选日志').fill('crashClient');
  await desktop.getByRole('button',{name:/调用堆栈/}).first().click();
  await desktop.getByText(/at crashClient \(client\.js:1:/).first().waitFor();
  assert.doesNotMatch(await desktop.locator('body').innerText(),/private-input|crashServer/);
  await desktop.getByRole('link',{name:'消息',exact:true}).click();
  await desktop.getByRole('textbox',{name:'输入消息'}).waitFor();

  mark('plugin surfaces open settings and primary navigation without losing the bridge');
  const surfaceRuntime = readFileSync(new URL('../../../plugins/sdk/plugin-ui.js', import.meta.url), 'utf8').replace(/<\/script/gi, '<\\/script');
  const surfaceDocument = (title: string, body: string, script: string) => '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + title + '</title></head><body><h2>' + title + '</h2>' + body + '<script>' + surfaceRuntime + '</script><script>' + script + '</script></body></html>';
  const surfaceFixture = {
    id:'fixture.surface',name:'界面夹具',author:'Fixture',description:'验证设置页、主导航与宿主桥。',version:'1.0.0',apiVersion:1,
    readme:'# 界面夹具\n\n验证隔离界面。',engines:{client:'^1.0.0'},platforms:['web'],requires:[],optional:[],
    permissions:['ui.surface.v1','settings.page.v1','client.conversations.v1'],
    client:{context:['conversations'],slots:['settings.page','primary.navigation'],surfaces:[
      {id:'settings',title:'设置',slot:'settings.page',pages:[{id:'detail',title:'二级设置'}],entry:'ui/settings/index.html',html:surfaceDocument('设置','<div id="surface-state">等待</div><button id="request">申请</button><button id="trace">测试错误</button><button id="child">详情</button>',
        `void (async()=>{
          const api=window.closechat, init=await api.ready;
          document.getElementById('surface-state').textContent='settings:'+init.surface.title;
          window.addEventListener('error',e=>e.preventDefault());
          const button=document.querySelector('#request');
          const right='client.conversations.v1';
          button.textContent=String(await api.permissions.has(right))+':'+init.context.conversations.length+':'+String(await api.permissions.request('network.fetch.v1'));
          button.onclick=async()=>{button.textContent=String(await api.permissions.request(right))};
          document.querySelector('#trace').onclick=function crashSurface(){throw Error('private-surface')};
          document.querySelector('#child').onclick=()=>api.openPage('detail');
          const size=ctx=>api.resize(ctx.page?200:1800);
          api.onContext(size);
          size(init.context);
        })();`)},
      {id:'workspace',title:'界面画布',slot:'primary.navigation',entry:'ui/workspace/index.html',html:surfaceDocument('界面画布','<button id="surface-open" type="button">打开设置</button><div id="surface-state">等待</div>',
        "void (async()=>{await window.closechat.ready;document.getElementById('surface-state').textContent='workspace:ready';document.getElementById('surface-open').addEventListener('click',()=>{void window.closechat.navigate('/settings/plugins/fixture.surface/settings');});})();")},
    ]},
  };
  await desktop.goto(base + '/plugins');
  await desktop.getByRole('button',{name:'安装',exact:true}).waitFor({timeout:15000});
  await desktop.getByRole('button',{name:'安装',exact:true}).click();
  await desktop.locator('input[type=file][accept=".ccplug"]').setInputFiles({
    name:'closechat.plugin.ccplug',mimeType:'application/zip',buffer:Buffer.from(bundleToPackage(surfaceFixture as never)),
  });
  await desktop.getByRole('button',{name:'审核安装'}).click();
  await desktop.getByRole('dialog').getByRole('button',{name:'确认安装'}).click();
  const surfaceCard=desktop.locator('[data-plugin="fixture.surface"]');
  await surfaceCard.getByRole('switch').press('Space');
  await surfaceCard.locator('input:checked').waitFor({state:'attached'});
  await surfaceCard.getByRole('button',{name:'详情'}).click();
  await desktop.getByRole('switch',{name:'允许读取会话列表'}).press('Space');
  await desktop.goBack();
  await surfaceCard.waitFor();
  const pluginList = desktop.locator('[data-plugin-scroll]');
  const listPosition = await pluginList.evaluate(el => { el.scrollTop=el.scrollHeight; return el.scrollTop; });
  assert.ok(listPosition > 0);
  const nav = desktop.getByRole('navigation',{name:'主导航'});
  await nav.getByRole('link',{name:'好友',exact:true}).click();
  await desktop.locator('[data-friends-list]').waitFor();
  await nav.getByRole('link',{name:'插件',exact:true}).click();
  await surfaceCard.waitFor();
  assert.ok(Math.abs(await pluginList.evaluate(el=>el.scrollTop) - listPosition) <= 2, 'plugin tab keeps list position');
  await desktop.goto(base + '/settings/plugins/fixture.surface/settings');
  const settingsSurface=desktop.frameLocator('iframe[data-plugin-surface="fixture.surface:settings"]');
  await settingsSurface.locator('#surface-state').waitFor();
  assert.equal(await settingsSurface.locator('#surface-state').textContent(),'settings:设置','settings surface did not receive init context');
  const request=settingsSurface.locator('#request');
  await settingsSurface.getByText('false:0:false',{exact:true}).waitFor();
  await request.click();
  await desktop.getByRole('dialog').getByRole('button',{name:'稍后再说'}).click();
  await settingsSurface.getByText('false',{exact:true}).waitFor();
  await request.click();
  await desktop.getByRole('dialog').getByRole('button',{name:'允许',exact:true}).click();
  await settingsSurface.getByText('true',{exact:true}).waitFor();
  const surfaceBody = desktop.locator('[data-settings-body]');
  await desktop.waitForFunction(()=>document.querySelector('[data-settings-body]')!.scrollHeight>1500);
  await desktop.emulateMedia({reducedMotion:'no-preference'});
  await surfaceBody.evaluate(el=>{el.scrollTop=440;});
  await settingsSurface.locator('#child').evaluate(el=>(el as HTMLElement).click());
  await desktop.waitForURL(/\?page=detail$/);
  assert.equal(await surfaceBody.evaluate(el=>el.scrollTop),440,'leaving frame must not jump to top');
  await desktop.getByText('二级设置',{exact:true}).waitFor();
  assert.equal(await surfaceBody.evaluate(el=>el.scrollTop),0);
  await desktop.goBack();
  await desktop.waitForFunction(()=>document.querySelector('[data-settings-body]')?.scrollTop===440);
  await desktop.emulateMedia({reducedMotion:'reduce'});
  await desktop.getByRole('link',{name:'界面画布',exact:true}).click();
  const workspaceSurface=desktop.frameLocator('iframe[data-plugin-surface="fixture.surface:workspace"]');
  await workspaceSurface.locator('#surface-state').waitFor();
  assert.equal(await workspaceSurface.locator('#surface-state').textContent(),'workspace:ready','primary plugin page did not load');
  await workspaceSurface.getByRole('button',{name:'打开设置'}).click();
  await desktop.waitForURL(/\/settings\/plugins\/fixture\.surface\/settings$/);
  const settingsAgain=desktop.frameLocator('iframe[data-plugin-surface="fixture.surface:settings"]');
  await settingsAgain.locator('#surface-state').waitFor();
  assert.equal(await settingsAgain.locator('#surface-state').textContent(),'settings:设置','bridge navigation did not return to plugin settings');
  await settingsAgain.getByRole('button',{name:'测试错误'}).click();
  await desktop.getByRole('link',{name:'日志',exact:true}).click();
  await desktop.getByLabel('筛选日志').fill('crashSurface');
  await desktop.getByRole('button',{name:/调用堆栈/}).first().click({timeout:5000});
  await desktop.getByText(/at crashSurface \(ui\/settings\/index\.html:/).first().waitFor();
  assert.doesNotMatch(await desktop.locator('body').innerText(),/private-surface/);
  await desktop.goto(base + '/messages/' + conversationId);
  await desktop.getByRole('textbox',{name:'输入消息'}).waitFor();

  const remainingWindow=61_000-(Date.now()-started);
  if(remainingWindow>0)await new Promise(resolve=>setTimeout(resolve,remainingWindow));
  mark('declarative plugin form loads and saves through the host');
  await desktop.goto(base + '/plugins');
  await desktop.waitForFunction(() => document.querySelectorAll('[data-plugin]').length > 0
    || /无法同步服务器目录/.test(document.body.innerText), { timeout: 15_000 }).catch(() => undefined);
  const formCards = await desktop.locator('[data-plugin]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-plugin')));
  assert.ok(formCards.includes('fixture.formui'), 'plugin cards: ' + JSON.stringify(formCards));
  const formCard=desktop.locator('[data-plugin="fixture.formui"]');
  await formCard.getByRole('button',{name:'设置'}).click();
  const form=desktop.locator('[data-plugin-form="settings"]');
  await form.waitFor();
  const formText=form.getByLabel('文字');
  await formText.click();
  assert.equal(await formText.inputValue(),'预填文字');
  assert.equal(await form.getByLabel('数量').inputValue(),'2');
  assert.equal(await form.getByRole('switch',{name:'启用'}).isChecked(),true);
  await formText.fill('表单保存内容');
  await form.getByLabel('数量').fill('7');
  await form.getByRole('button',{name:'模式'}).click();
  await desktop.getByRole('menuitemradio',{name:'甲'}).click();
  await form.getByRole('button',{name:'保存表单'}).click();
  await form.getByText('已保存 表单保存内容 模式 a 启用 true 数量 7').waitFor();
  mark('dual plugin client fault is attributed to the client file only');
  await desktop.getByLabel('本次输入').fill('private-dual');
  await desktop.getByRole('button',{name:'运行',exact:true}).click();
  await desktop.getByText(/运行失败。请检查插件入口/).waitFor();
  await desktop.getByRole('link',{name:'日志',exact:true}).click();
  await desktop.getByLabel('筛选日志').fill('crashDual');
  const trace=desktop.locator('[data-source="fixture.formui"]').filter({has:desktop.getByRole('button',{name:/调用堆栈/})}).first();
  await trace.getByRole('button',{name:/调用堆栈/}).click({timeout:5000});
  await trace.getByText(/at crashDual \(client\.js:1:/).first().waitFor();
  assert.doesNotMatch(await desktop.locator('body').innerText(),/private-dual|crashServer|server\.js:/);

}
