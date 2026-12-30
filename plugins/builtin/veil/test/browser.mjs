/*
 * Both the standalone surface gate and the real session fixture exercise the
 * package UI through its public frame. Only the integration fixture has a server.
 */
import assert from 'node:assert/strict';

const target='iframe[data-plugin-surface="closechat.veil:settings"]';
const click=(frame,name)=>frame.getByRole('button',{name,exact:true}).click();

async function unlock(frame,secret='browser veil recovered') {
  await frame.getByLabel('当前口令',{exact:true}).fill(secret);
  await click(frame,'解锁设置');
}

// Pause the actual route animation, not the network. The session must be
// revoked while the inert outgoing document is still showing its last page.
async function holdExit(page, action) {
  await page.evaluate(selector=>{
    const frame=document.querySelector(selector);
    const observer=new MutationObserver(()=>{
      const parent=frame.closest('[data-route-state="leaving"]');
      const animation=parent?.getAnimations().find(a=>a.effect?.getKeyframes().at(-1)?.opacity==='0');
      if(!animation)return;
      observer.disconnect();
      animation.pause();
      animation.currentTime=Number(animation.effect.getTiming().duration)*0.5;
      window.__heldPluginExit=animation;
    });
    observer.observe(document.body,{subtree:true,attributes:true,attributeFilter:['data-route-state']});
  },target);
  const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.endsWith('/plugins'),{timeout:5000});
  await action();
  assert.equal((await response).status(),200,'settings close must not wait for fade completion');
  await page.waitForFunction(()=>window.__heldPluginExit?.playState==='paused',null,{timeout:3000});
  assert.ok(await page.evaluate(()=>window.__heldPluginExit.effect.target.inert));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
}
async function finishExit(page) {
  await page.evaluate(()=>{window.__heldPluginExit.finish();delete window.__heldPluginExit;});
}

async function checkVerification(dialog, passkey) {
  const password = dialog.getByLabel('消息锁口令', {exact:true});
  await password.waitFor();
  assert.equal(await password.getAttribute('type'), 'password');
  const button = dialog.getByRole('button', {name:passkey,exact:true});
  await button.waitFor();
  assert.ok(await button.locator('svg').count());
  assert.ok(await password.evaluate(input => input.compareDocumentPosition(
    input.closest('[role=dialog]').querySelector('.fui-DialogActions')) & Node.DOCUMENT_POSITION_FOLLOWING));
  assert.doesNotMatch(await dialog.innerText(), /·/);
}

export async function prepare({survivor,base,mark}) {
  mark('password setup, recovery and public computer mode');
  await survivor.goto(base + '/settings/veil');
  const veilSurface=survivor.frameLocator(target);
  await veilSurface.getByText('设置独立口令',{exact:true}).waitFor({timeout:15000});
  await veilSurface.getByLabel('新口令',{exact:true}).fill('browser veil secret');
  await veilSurface.getByLabel('再次输入新口令',{exact:true}).fill('browser veil secret');
  await veilSurface.getByRole('button',{name:'设置口令',exact:true}).click();
  const veilRecovery=veilSurface.locator('[data-plugin-recovery]');
  await veilRecovery.waitFor();
  const firstRecovery=(await veilRecovery.innerText()).trim();
  assert.ok(/^[a-f0-9]{32}$/.test(firstRecovery));
  await click(veilSurface,'已保存');
  assert.equal(await veilSurface.getByRole('button',{name:'用恢复码重置口令'}).count(),0);
  await survivor.locator('header').getByRole('button',{name:'更多操作',exact:true}).click();
  await survivor.getByRole('menuitem',{name:'用恢复码重置口令',exact:true}).click();
  await veilSurface.getByLabel('恢复码',{exact:true}).fill(firstRecovery);
  await veilSurface.getByLabel('新口令',{exact:true}).fill('browser veil recovered');
  await veilSurface.getByLabel('再次输入新口令',{exact:true}).fill('browser veil recovered');
  await veilSurface.getByRole('button',{name:'重置口令',exact:true}).click();
  let secondRecovery='';
  for (let attempt=0; attempt<80; attempt++) {
    const text=(await veilRecovery.innerText().catch(()=>'' )).trim();
    if (text && text !== firstRecovery) { secondRecovery=text; break; }
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.ok(/^[a-f0-9]{32}$/.test(secondRecovery) && secondRecovery!==firstRecovery,'recovery code was not rotated');
  await click(veilSurface,'已保存');
  await veilRecovery.waitFor({state:'detached'});
  await veilSurface.getByLabel('当前口令',{exact:true}).waitFor();
  const mobile=await survivor.context().newCDPSession(survivor);
  try {
    for (const [width,density] of [[420,2],[320,2],[390,1.5]]) {
      await mobile.send('Emulation.setDeviceMetricsOverride',{width,height:820,deviceScaleFactor:density,mobile:true});
      await mobile.send('Emulation.setTouchEmulationEnabled',{enabled:true});
      if(width===320) await survivor.reload();
      await veilSurface.getByLabel('当前口令',{exact:true}).waitFor();
      await survivor.waitForFunction(w=>document.documentElement.clientWidth===w,width,{timeout:3000});
      const child=await (await survivor.locator(target).elementHandle()).contentFrame();
      await child.waitForFunction(w=>Math.abs(innerWidth-(w-24))<=1 && document.documentElement.scrollHeight<=innerHeight+1,width,{timeout:5000});
      const layout=await survivor.locator(target).evaluate(async frame=>{
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        const body=frame.closest('[data-settings-body]');
        const column=frame.closest('[data-settings-content]');
        const css=getComputedStyle(column);
        return {viewport:body.clientWidth,available:column.clientWidth-parseFloat(css.paddingLeft)-parseFloat(css.paddingRight),
          width:frame.parentElement.clientWidth,height:frame.parentElement.clientHeight};
      });
      const inside=await veilSurface.locator('body').evaluate(node=>({
        width:innerWidth,height:innerHeight,content:document.documentElement.scrollHeight,
        right:node.scrollWidth, bottom:node.querySelector('.credentialActions')?.getBoundingClientRect().bottom
      }));
      const sizes=JSON.stringify({width,layout,inside});
      mark('mobile credential page '+sizes);
      assert.ok(Math.abs(layout.viewport-width)<=1 && Math.abs(layout.available-(width-24))<=1,sizes);
      assert.ok(Math.abs(layout.width-layout.available)<=1 && Math.abs(inside.width-layout.width)<=1,sizes);
      assert.ok(inside.right<=inside.width+1 && inside.content<=inside.height+1 && inside.bottom<=inside.height+1,sizes);
      // In a clipped remote frame a button can pass hit testing without being
      // painted. Sample the far edge of the actual action row in the compositor.
      const marker=await veilSurface.locator('.credentialActions').evaluate(el=>{
        el.style.boxShadow='inset -6px 0 0 rgb(37, 211, 127)';
        const rect=el.getBoundingClientRect();
        return {x:rect.right-3,y:rect.top+rect.height/2};
      });
      const origin=await survivor.locator(target).boundingBox();
      const shot=await mobile.send('Page.captureScreenshot',{format:'png'});
      const visible=await survivor.evaluate(async ({png,x,y})=>{
        const img=new Image();
        img.src='data:image/png;base64,'+png;
        await img.decode();
        const ctx=document.createElement('canvas').getContext('2d');
        ctx.drawImage(img,-Math.round(x*devicePixelRatio),-Math.round(y*devicePixelRatio));
        const [r,g,b]=ctx.getImageData(0,0,1,1).data;
        return Math.abs(r-37)+Math.abs(g-211)+Math.abs(b-127)<15;
      },{png:shot.data,x:origin.x+marker.x,y:origin.y+marker.y});
      assert.ok(visible,'credential action row is painted at its right edge '+sizes);
      await veilSurface.locator('.credentialActions').evaluate(el=>el.style.removeProperty('box-shadow'));
      const y=Math.round(origin.y+100);
      await mobile.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:width-50,y}]});
      await mobile.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:50,y}]});
      await mobile.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await survivor.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await survivor.evaluate(()=>visualViewport.pageLeft),0,'horizontal gesture must not pan into the raster extent');
    }
  } finally {
    await mobile.send('Emulation.clearDeviceMetricsOverride');
    await mobile.send('Emulation.setTouchEmulationEnabled',{enabled:false});
    await mobile.detach();
  }
  await survivor.locator('[data-surface-raster]').waitFor({state:'detached',timeout:5000});
  await unlock(veilSurface);
  const sharedComputer=veilSurface.getByRole('switch',{name:'此浏览器使用公用电脑模式'});
  await sharedComputer.waitFor();
  const previous=survivor.viewportSize();
  await survivor.setViewportSize({width:960,height:360});
  await survivor.waitForFunction(selector=>{
    const body=document.querySelector(selector)?.closest('[data-settings-body]');
    return body && body.scrollHeight>body.clientHeight+200;
  },target);
  const originalVisit=await survivor.locator(target).evaluate(el=>{
    const body=el.closest('[data-settings-body]');
    body.scrollTop=200;
    return {id:history.state?.visit,top:body.scrollTop,height:body.scrollHeight};
  });
  assert.equal(originalVisit.top,200);
  await survivor.emulateMedia({reducedMotion:'no-preference'});
  const leaveSettings=()=>survivor.getByRole('link',{name:'好友',exact:true}).click();
  await holdExit(survivor,leaveSettings);
  assert.ok(await sharedComputer.isVisible(),'password form replaced the settings during exit');
  assert.equal(await veilSurface.getByLabel('当前口令',{exact:true}).count(),0);
  await survivor.goBack();
  await veilSurface.getByLabel('当前口令',{exact:true}).waitFor({timeout:5000});
  assert.equal(await sharedComputer.count(),0,'reversing the fade must not revive the previous grant');
  await survivor.evaluate(()=>{delete window.__heldPluginExit;});
  await unlock(veilSurface);
  await sharedComputer.waitFor();
  await survivor.locator(target).evaluate(el=>{el.closest('[data-settings-body]').scrollTop=200;});
  await holdExit(survivor,leaveSettings);
  assert.ok(await sharedComputer.isVisible());
  await finishExit(survivor);
  await survivor.locator('[data-friends-list]').waitFor();
  await survivor.emulateMedia({reducedMotion:'reduce'});
  mark('settings exit retains the inert page and interrupted navigation reopens locked');
  await survivor.getByRole('link',{name:'设置',exact:true}).click();
  await unlock(veilSurface);
  await sharedComputer.waitFor();
  await survivor.waitForFunction(selector=>Math.abs(document.querySelector(selector)?.closest('[data-settings-body]').scrollTop-200)<2,target,{timeout:5000}).catch(async error=>{
    const resumed=await survivor.locator(target).evaluate(el=>{
      const body=el.closest('[data-settings-body]');
      return {id:history.state?.visit,top:body.scrollTop,height:body.scrollHeight};
    });
    throw new Error('plugin settings return '+JSON.stringify({originalVisit,resumed}),{cause:error});
  });
  await survivor.setViewportSize(previous);
  await sharedComputer.press('Space');
  await veilSurface.getByText('不使用通行密钥，切换窗口时清空临时内容。').waitFor();
  await click(veilSurface,'通行密钥');
  await veilSurface.getByText('公用电脑模式下不登记也不使用通行密钥').waitFor();
  assert.equal(await veilSurface.getByRole('button',{name:'添加通行密钥'}).count(),0);
  await survivor.locator('nav[aria-label="页面层级"]').getByRole('link',{name:'消息锁',exact:true}).click();
  await click(veilSurface,'更换口令');
  await veilSurface.getByLabel('新口令',{exact:true}).fill('transient fixture');
  await survivor.evaluate(()=>{
    Object.defineProperty(document,'hasFocus',{value:()=>false,configurable:true});
    try { window.dispatchEvent(new Event('blur')); } finally { delete document.hasFocus; }
  });
  await veilSurface.getByRole('button',{name:'解锁设置',exact:true}).waitFor();
  assert.equal(await veilSurface.getByLabel('当前口令',{exact:true}).inputValue(),'');
  await survivor.goBack();
  await unlock(veilSurface);
  await sharedComputer.press('Space');
  await veilSurface.getByText('仅影响此浏览器的所有标签页。').waitFor();
  await click(veilSurface,'通行密钥');
  await click(veilSurface,'添加通行密钥');
  await veilSurface.getByRole('button',{name:'打开 localhost'}).waitFor();
  await click(veilSurface,'取消');
  await veilSurface.getByText('尚未登记通行密钥').waitFor();
  await click(veilSurface,'添加通行密钥');
  await click(veilSurface,'打开 localhost');
  const localLogin=new URL('/login',base.replace('127.0.0.1','localhost'));
  localLogin.searchParams.set('next','/settings/plugins/closechat.veil/settings?page=register');
  await survivor.waitForURL(localLogin.href);
  assert.equal(await survivor.evaluate(()=>document.referrer),'');
  mark('loopback switches to localhost without a referrer or session');
}

export async function verify({browser,base,sender,password,mark,conversationId,imageSeq,tallSeq,disconnectPeer}) {
  const passkeyContext=await browser.newContext({viewport:{width:960,height:780},reducedMotion:'reduce'});
  try {
    const passkeyPage=await passkeyContext.newPage();
    const localBase=base.replace('127.0.0.1','localhost');
    const registration=localBase+'/settings/plugins/closechat.veil?page=register';
    await passkeyPage.goto(registration);
    const localForm=passkeyPage.locator('form');
    await localForm.getByLabel(/^用户名\s*\*?$/u).fill(sender.name);
    await localForm.getByLabel(/^密码\s*\*?$/u).fill(password);
    await localForm.getByRole('button',{name:'登录',exact:true}).click();
    const localLater=passkeyPage.getByRole('button',{name:'稍后再说，先进入聊天'});
    await localLater.click();
    await passkeyPage.waitForURL(registration);
    await passkeyPage.bringToFront();
    const passkeySurface=passkeyPage.frameLocator(target);
    await passkeyPage.locator(target+'[data-themed=true]').waitFor();
    await unlock(passkeySurface);
    await passkeySurface.getByRole('button',{name:'登记',exact:true}).waitFor();
    await click(passkeySurface,'取消');
    const motion=passkeySurface.getByRole('switch',{name:'上锁与解锁动画'});
    await motion.waitFor();
    // Exercise the host's actual SettingsBody, not just a standalone SDK frame.
    for(const width of [960,360]){
      await passkeyPage.setViewportSize({width,height:360});
      await passkeyPage.waitForFunction(selector=>{
        const frame=document.querySelector(selector);
        const body=frame?.closest('[data-settings-body]');
        return body && body.scrollHeight>body.clientHeight && frame.clientHeight>=parseFloat(frame.style.height)-1;
      },target,{timeout:5000});
      const bounds=await passkeyPage.locator(target).evaluate(frame=>{
        const body=frame.closest('[data-settings-body]');
        body.scrollTop=0;
        const start=frame.getBoundingClientRect().top;
        body.scrollTop=body.scrollHeight;
        const end=frame.getBoundingClientRect();
        const gap=body.getBoundingClientRect().bottom-end.bottom;
        body.scrollTop=0;
        return {moved:start-end.top,gap,padding:parseFloat(getComputedStyle(frame.closest('[data-settings-content]')).paddingBottom)};
      });
      assert.ok(bounds.moved>0 && Math.abs(bounds.gap-bounds.padding)<=1,'settings body scrolls through both insets');
      assert.ok(await passkeySurface.locator('body').evaluate(node=>node.getBoundingClientRect().height<=innerHeight+1));
    }
    await passkeyPage.setViewportSize({width:960,height:780});
    assert.ok(await motion.isChecked());
    await motion.press('Space');
    await passkeySurface.locator('[aria-label="上锁与解锁动画"]:not(:checked):not(:disabled)').waitFor({state:'attached'});
    await passkeyPage.reload();
    await unlock(passkeySurface);
    await motion.waitFor();
    assert.equal(await motion.isChecked(),false);
    await motion.press('Space');
    await passkeySurface.locator('[aria-label="上锁与解锁动画"]:checked:not(:disabled)').waitFor({state:'attached'});
    await click(passkeySurface,'通行密钥');
    await passkeySurface.getByText('尚未登记通行密钥').waitFor();
    await click(passkeySurface,'添加通行密钥');
    await click(passkeySurface,'取消');
    await passkeySurface.getByText('尚未登记通行密钥').waitFor();
    const cdp=await passkeyContext.newCDPSession(passkeyPage);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{protocol:'ctap2',transport:'internal',
      hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true}});
    await click(passkeySurface,'添加通行密钥');
    assert.equal(await passkeySurface.locator('input[type=password]').count(),0);
    await click(passkeySurface,'登记');
    await passkeySurface.getByText('通行密钥 1',{exact:true}).waitFor();
    await passkeySurface.getByText(/^登记于 /).waitFor();
    mark('platform passkey registers through WebAuthn');
    await passkeyPage.goBack();
    await passkeyPage.reload();
    await click(passkeySurface,'使用通行密钥');
    await motion.waitFor();
    assert.equal(await passkeySurface.locator('input[type=password]').count(),0);
    // These scenarios share a real account. The settings and attachment flows
    // spend all eight assertion requests. Respect the real Redis window before
    // testing a separate long-message flow, without replacing the limiter.
    const nextAssertionWindow=Date.now()+61_000;
    mark('settings opened through an independent platform assertion');
    const checkOrigin=async (element,bounds)=>{
      await element.waitFor();
      assert.ok(bounds);
      const point=await element.evaluate(async node=>{
        await Promise.all(node.getAnimations().map(a=>a.finished.catch(()=>{})));
        const r=node.getBoundingClientRect();
        const [x,y]=node.style.getPropertyValue('--closechat-dialog-origin').split(' ').map(parseFloat);
        return [r.left+x,r.top+y];
      });
      assert.ok(Math.abs(point[0]-bounds.x-bounds.width/2)<6 && Math.abs(point[1]-bounds.y-bounds.height/2)<6,
        'dialog origin '+JSON.stringify({point,bounds}));
    };
    const pickerButton=passkeySurface.getByRole('button',{name:'指定会话',exact:true});
    await pickerButton.scrollIntoViewIfNeeded();
    const pickerBounds=await pickerButton.boundingBox();
    await click(passkeySurface,'指定会话');
    const picker=passkeyPage.getByRole('dialog',{name:'选择会话'});
    await checkOrigin(picker,pickerBounds);
    await picker.locator('[data-conversation-choice="'+conversationId+'"]').click();
    await picker.getByRole('button',{name:'确定'}).click();
    await click(passkeySurface,'本会话规则');
    await click(passkeySurface,'取消');
    await passkeySurface.getByText('扫描本会话').waitFor();
    const chat=localBase+'/messages/'+conversationId;
    await passkeyPage.goto(chat);
    const anchor=()=>passkeyPage.getByLabel('消息历史',{exact:true}).evaluate(node=>{
      const top=node.getBoundingClientRect().top;
      const row=Array.from(node.querySelectorAll('[data-seq]')).find(item=>item.getBoundingClientRect().bottom>top);
      return row ? {seq:row.dataset.seq,offset:row.getBoundingClientRect().top-top} : null;
    });
    const history=passkeyPage.getByLabel('消息历史',{exact:true});
    await history.locator('[data-seq]').first().waitFor();
    await history.evaluate(node=>{node.scrollTop=Math.max(0,node.scrollHeight-node.clientHeight-400);});
    const saved=await anchor();
    assert.ok(saved && await history.evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop>100));
    await click(passkeyPage,'消息锁');
    await passkeyPage.getByRole('menuitem',{name:'消息锁设置'}).click();
    await passkeyPage.waitForURL(chat+'/plugins/closechat.veil');
    await unlock(passkeySurface);
    await click(passkeySurface,'全局设置');
    await passkeySurface.getByText('全局规则',{exact:true}).waitFor();
    await passkeyPage.goBack();
    await click(passkeySurface,'扫描本会话');
    await click(passkeySurface,'取消');
    await passkeySurface.getByText('本会话规则').waitFor();
    await passkeyPage.locator('header').getByRole('button',{name:'更多操作',exact:true}).click();
    await passkeyPage.getByRole('menuitem',{name:'立即上锁',exact:true}).click();
    await passkeySurface.getByRole('button',{name:'解锁设置',exact:true}).waitFor();
    await passkeyPage.getByRole('link',{name:'返回会话'}).click();
    await passkeyPage.waitForURL(chat);
    await history.locator('[data-seq="'+saved.seq+'"]').waitFor();
    const restored=await anchor();
    assert.ok(restored?.seq===saved.seq && Math.abs(restored.offset-saved.offset)<=8,'conversation reading position changed');
    mark('single-message bubble, feedback and temporary reveal');
    await passkeyPage.emulateMedia({reducedMotion:'no-preference'});
    const seq=String(imageSeq);
    await passkeyPage.goto(chat+'?from=search&seq='+seq);
    const row=history.locator('[data-seq="'+seq+'"]');
    const body=row.locator('[data-message-bubble]');
    const preview=body.locator('[data-media-preview] img');
    const decode=async image=>image.evaluate(async node=>{await node.decode();return node.naturalWidth;});
    await body.scrollIntoViewIfNeeded();
    assert.ok(await decode(preview)>0);
    mark('normal attachment preview before protection');
    const appearance=()=>body.evaluate(node=>{
      const {backgroundColor,borderRadius,padding,outlineStyle}=getComputedStyle(node);
      return [backgroundColor,borderRadius,padding,outlineStyle];
    });
    const original=await appearance();
    await body.hover();
    const dialog=passkeyPage.locator('.fui-DialogSurface[role=dialog]');
    const feedback=passkeyPage.locator('[data-plugin-feedback]');
    async function openLock(){
      await body.hover();
      assert.equal(await row.locator('[data-bubble-action]').count(),0,'ordinary rows never expose a hover control');
      await row.getByRole('button',{name:'更多消息操作'}).click();
      const command=passkeyPage.getByRole('menuitem',{name:'上锁',exact:true});
      await command.waitFor();
      assert.ok(await passkeyPage.getByRole('menuitem',{name:/添加.*到表情/}).count()>0,'ordinary images retain sticker collection');
      await command.evaluate(async node=>{
        const menu=node.closest('[data-bubble-menu]');
        if (!menu) throw Error('message menu missing');
        await Promise.allSettled(menu.getAnimations().map(animation=>animation.finished));
      });
      const bounds=await command.boundingBox();
      await command.click();
      await checkOrigin(dialog,bounds);
    }
    // Hold the actual encrypted operation at the browser boundary. We never
    // inspect or rewrite its contents, and the failure branch never reaches SQL.
    const endpoint='**/api/v1/plugins';
    async function holdCommit(reject){
      let release,arrive,finish;
      const gate=new Promise(resolve=>{release=resolve;});
      const received=new Promise(resolve=>{arrive=resolve;});
      const handled=new Promise(resolve=>{finish=resolve;});
      let requests=0;
      const intercept=async route=>{
        if(route.request().method()!=='POST')return route.continue();
        requests++;
        arrive();
        await gate;
        try{
          if(reject)await route.fulfill({status:429,json:{code:'rate_limited',message:'Try later'}});
          else await route.continue();
          finish();
        }catch(error){finish(error);}
      };
      await passkeyPage.route(endpoint,intercept);
      try{
        await click(dialog,'上锁');
        const pending=passkeyPage.locator('[data-plugin-feedback=lockConfirm][data-request=pending]');
        await pending.waitFor({timeout:5000});
        // Device sealing is asynchronous. The first animation frame may beat
        // the browser's request event. Do not release or detach that route yet.
        let timer;
        try{await Promise.race([received,new Promise((_,fail)=>{
          timer=setTimeout(()=>fail(Error('no protected request during playback')),5000);
        })]);}finally{clearTimeout(timer);}
        if(!reject)await passkeyPage.locator('[data-playback=waiting]').waitFor({timeout:6000});
        assert.equal(requests,1);
        assert.equal(await pending.locator('button,[role=status]').count(),0);
        assert.equal(await row.locator('[data-bubble-action=reveal]').count(),0);
        if(!reject){
          assert.equal(await pending.locator('mask g[display=inline]').count(),1);
          await passkeyPage.keyboard.press('Escape');
          assert.equal(await pending.count(),1);
        }
      }finally{
        release();
        const failure=requests?await handled:undefined;
        await passkeyPage.unroute(endpoint,intercept);
        if(failure)throw failure;
      }
    }
    await openLock();
    await holdCommit(true);
    await feedback.waitFor({state:'detached'});
    await dialog.waitFor();
    assert.equal(await row.locator('[data-bubble-action]').count(),0);
    assert.equal(await feedback.getByText('消息已上锁',{exact:true}).count(),0);
    mark('rejected request removes pending artwork without a success receipt');
    async function scene(name,duration,success){
      await feedback.waitFor({state:'attached',timeout:6000});
      assert.equal(await feedback.getAttribute('data-plugin-feedback'),name);
      const art=feedback.locator('svg[data-duration]');
      await art.waitFor({state:'attached',timeout:3500});
      assert.ok(Math.abs(Number(await art.getAttribute('data-duration'))-duration/.77)<1);
      const bounds=await art.boundingBox();
      const viewport=passkeyPage.viewportSize();
      assert.ok(bounds&&bounds.width>180&&bounds.x>=0&&bounds.y>=0&&bounds.x+bounds.width<=viewport.width+1&&bounds.y+bounds.height<=viewport.height+1);
      if(success){
        assert.equal(await feedback.locator('button').count(),0);
        await feedback.getByText(success,{exact:true}).waitFor();
        assert.equal(await feedback.locator('mask g[display=inline]').count(),1);
        // The receipt cannot be the trigger for the change it reports.
        assert.equal(await row.locator('[data-bubble-action=reveal]').count(),name==='lockConfirm'?1:0);
        assert.equal(await feedback.locator('button:focus').count(),1);
        if(name==='confirm'){
          const openLock=art.locator('mask g[display=inline]');
          assert.equal(await openLock.getAttribute('transform'),'translate(353 303) rotate(0) scale(1)');
          assert.match(await openLock.locator('path').first().getAttribute('d'),/L288 -95$/);
          for(const size of [{width:360,height:720},{width:640,height:320},viewport]){
            await passkeyPage.setViewportSize(size);
            const [stage,icon,button]=await Promise.all([feedback.boundingBox(),art.boundingBox(),feedback.locator('button').boundingBox()]);
            assert.ok(stage&&stage.width>=size.width-1&&stage.height>=size.height-1);
            assert.ok(icon&&button&&icon.width>=150&&icon.x>=0&&icon.y>=0&&button.y+button.height<=size.height+1);
            assert.ok(button.y>icon.y+icon.height/2 && button.x>=0 && button.x+button.width<=size.width+1);
          }
        }
        await click(feedback,'确定');
      }
      await feedback.waitFor({state:'detached'});
    }
    await holdCommit(false);
    const header = passkeyPage.getByRole('button', {name: /^查看 .* 的资料$/}).locator('..');
    const peerPresence = text => header.getByText(text, {exact:true}).waitFor();
    await feedback.getByText('消息已上锁',{exact:true}).waitFor();
    await click(feedback,'确定');
    await feedback.waitFor({state:'detached'});
    mark('slow request holds the last frame until commit, then permits acknowledgement');
    await row.locator('[data-bubble-action=reveal]').waitFor();
    await peerPresence('在线');
    assert.equal(await body.textContent(),'消息已上锁');
    const [bubbleRect,iconRect]=await Promise.all([body.boundingBox(),row.locator('[data-bubble-action=reveal]').boundingBox()]);
    assert.ok(bubbleRect && iconRect && Math.abs(bubbleRect.y+bubbleRect.height-iconRect.y-iconRect.height)<2);
    const own=await body.evaluate(node=>getComputedStyle(node.parentElement).flexDirection==='row-reverse');
    assert.ok(own?iconRect.x+iconRect.width<=bubbleRect.x:iconRect.x>=bubbleRect.x+bubbleRect.width);
    await passkeyPage.mouse.move(1,1);
    assert.equal(await row.locator('[data-bubble-action=reveal]').evaluate(node=>getComputedStyle(node).opacity),'1');
    const anchorBounds=await row.locator('[data-bubble-action=reveal]').boundingBox();
    await row.locator('[data-bubble-action=reveal]').click();
    await checkOrigin(dialog,anchorBounds);
    await dialog.locator('input').fill('fixture-never-log');
    const shell=await dialog.evaluate(async node=>{
      const label=node.textContent;
      const cancel=[...node.querySelectorAll('button')].find(button=>button.textContent==='取消');
      cancel.click();
      await new Promise(requestAnimationFrame);
      return {mounted:node.isConnected,same:node.textContent===label,value:node.querySelector('input')?.value};
    });
    assert.deepEqual(shell,{mounted:true,same:true,value:''});
    await dialog.waitFor({state:'detached'});
    mark('dismissal preserves dialog contents but immediately erases the input');
    await row.locator('[data-bubble-action=reveal]').click();
    mark('requesting temporary access for one attachment');
    const receipts=[];
    const receipt=response=>{
      if(response.request().method()==='POST' && new URL(response.url()).pathname.endsWith('/plugins'))receipts.push(response.status());
    };
    passkeyPage.on('response',receipt);
    let asserted=false;
    cdp.once('WebAuthn.credentialAsserted',()=>{asserted=true;});
    await click(dialog,'用通行密钥查看');
    try {await feedback.waitFor({state:'attached',timeout:6000});}
    finally {
      passkeyPage.off('response',receipt);
      mark('temporary attachment responses '+receipts.join(',')+' assertion '+asserted);
    }
    await scene('unlock',940);
    await peerPresence('在线');
    await row.locator('[data-bubble-action=conceal]').waitFor();
    assert.match(await body.textContent(),/移动端文字在前/);
    assert.ok(await decode(preview)>0);
    assert.deepEqual(await appearance(),original);
    mark('temporary preview decoded through the normal image frame');
    await click(body,'查看大图');
    const viewer=passkeyPage.getByRole('dialog',{name:'聊天图片'});
    assert.ok(await decode(viewer.getByAltText('聊天图片大图'))>0);
    assert.equal(await viewer.getByRole('button',{name:'添加到表情'}).count(),0);
    await click(viewer,'关闭');
    await viewer.waitFor({state:'detached'});
    await row.locator('[data-bubble-action=conceal]').click();
    await feedback.waitFor({state:'attached',timeout:3000});
    assert.equal(await body.textContent(),'消息已上锁');
    await scene('lock',1020);
    await peerPresence('在线');
    await click(passkeyPage,'消息锁');
    const temporary=passkeyPage.getByRole('menuitem',{name:/临时解锁/});
    await temporary.waitFor();
    assert.ok(await temporary.isEnabled());
    await temporary.click();
    await click(dialog,'用通行密钥查看');
    await scene('unlock',940);
    await row.locator('[data-bubble-action=conceal]').waitFor();
    assert.ok(await decode(preview)>0);
    await body.hover();
    await row.getByRole('button',{name:'更多消息操作'}).click();
    await passkeyPage.getByRole('menuitem',{name:'移除保护',exact:true}).waitFor();
    assert.equal(await passkeyPage.getByRole('menuitem',{name:/添加.*到表情/}).count(),0);
    await passkeyPage.getByRole('menuitem',{name:'移除保护',exact:true}).click();
    await click(dialog,'取消');
    await dialog.waitFor({state:'detached'});
    assert.match(await body.textContent(),/移动端文字在前/);
    await click(passkeyPage,'消息锁');
    await passkeyPage.getByRole('menuitem',{name:'立即重锁',exact:true}).click();
    await scene('lock',1020);
    assert.equal(await body.textContent(),'消息已上锁');
    await click(passkeyPage,'消息锁');
    await passkeyPage.getByRole('menuitem',{name:'上锁消息列表',exact:true}).click();
    await unlock(passkeySurface);
    const nativeList=passkeyPage.locator('[data-plugin-collection]');
    const nativeBubble=nativeList.locator('[data-archive-message] [data-message-bubble]').filter({hasText:'移动端文字在前'});
    await nativeBubble.first().waitFor();
    await nativeBubble.first().scrollIntoViewIfNeeded();
    assert.ok(await decode(nativeBubble.first().locator('[data-media-preview] img').first())>0);
    await click(nativeBubble.first(),'查看大图');
    assert.ok(await decode(viewer.getByAltText('聊天图片大图'))>0);
    await click(viewer,'关闭');
    await viewer.waitFor({state:'detached'});
    mark('native collection renders mixed content and opens the authorized original');
    assert.equal(await passkeySurface.getByText(/移动端文字在前/).count(),0);
    await click(passkeySurface,'本会话设置');
    await click(passkeySurface,'全局设置');
    await click(passkeySurface,'上锁消息列表');
    await nativeBubble.first().waitFor();
    await click(passkeySurface,'选择会话');
    await picker.locator('[data-conversation-choice="'+conversationId+'"]').click();
    await picker.getByRole('button',{name:'确定'}).click();
    await passkeySurface.getByRole('button',{name:'全部会话',exact:true}).waitFor();
    await nativeBubble.first().waitFor();
    const nextList=passkeyPage.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith('/plugins'));
    await click(passkeySurface,'全部会话');
    assert.equal((await nextList).status(),200,'filtered preview must not consume the credential budget');
    await click(passkeySurface,'选择会话');
    await picker.locator('[data-conversation-choice="'+conversationId+'"]').click();
    await picker.getByRole('button',{name:'确定'}).click();
    await nativeBubble.first().waitFor();
    await holdExit(passkeyPage,()=>nativeBubble.first().locator('xpath=ancestor::article[@data-archive-message]').getByRole('button',{name:'定位',exact:true}).click());
    assert.ok(await nativeBubble.first().isVisible(),'native collection disappeared during the exit animation');
    assert.equal(await passkeySurface.getByLabel('当前口令',{exact:true}).count(),0);
    await finishExit(passkeyPage);
    await passkeyPage.waitForURL(chat+'?from=plugin&seq='+seq);
    await passkeyPage.waitForFunction(s=>document.activeElement?.getAttribute('data-seq')===s,seq);
    await row.locator('[data-bubble-action=reveal]').waitFor();
    mark('conversation grant, cancellation, scoped list, picker and sealed message jump');
    await disconnectPeer();
    await peerPresence('离线');
    await body.hover();
    await row.getByRole('button',{name:'更多消息操作'}).click();
    await passkeyPage.getByRole('menuitem',{name:'移除保护',exact:true}).click();
    await click(dialog,'用通行密钥移除保护');
    await scene('confirm',1662,'已移除保护');
    await peerPresence('离线');
    const composer=passkeyPage.locator('[data-chat-composer]');
    await row.hover();
    await click(row,'回复');
    await composer.getByText(/\[图片\].*移动端文字在前/).waitFor();
    await openLock();
    await click(dialog,'上锁');
    await passkeyPage.locator('[data-plugin-feedback=lockConfirm][data-request=complete][data-playback=playing]').waitFor();
    await scene('lockConfirm',1570,'消息已上锁');
    await peerPresence('离线');
    await composer.getByText('消息已上锁',{exact:true}).waitFor();
    assert.ok(!(await composer.innerText()).includes('移动端文字在前'));
    await click(composer,'取消回复');
    mark('locking a draft target keeps its reply link without its media or text preview');
    mark('chat header retained live and offline presence across message changes');
    mark('all four theme motion scenes and acknowledgement after commit');
    await passkeyPage.emulateMedia({reducedMotion:'reduce'});
    await passkeyPage.getByRole('link',{name:'日志',exact:true}).click();
    const journal=passkeyPage.getByRole('log',{name:'运行事件'});
    await journal.getByText(/消息锁 .*客户端加载成功/).first().waitFor();
    const historyText=await journal.innerText();
    for(const line of ['气泡标识、消息菜单和限时查看已就绪','临时查看已开启','临时内容已清除','已移除消息保护'])
      assert.ok(historyText.includes(line),line);
    assert.doesNotMatch(historyText, /\s·\s/);
    for (const event of [/反馈场景已生成/, /交互 reveal\s+已取消/, /交互 reveal\s+系统验证\s+完成/, /交互 lock\s+未完成/])
      assert.match(historyText, event);
    assert.ok(!historyText.includes('fixture-never-log'));
    assert.equal(historyText.split('已应用消息保护').length-1,2);
    assert.ok(!historyText.includes('移动端文字在前')&&!historyText.includes('手动保护已提交'));
    await passkeyPage.getByRole('button',{name:'日志来源',exact:true}).click();
    await passkeyPage.locator('[data-choice-value="closechat.veil"]').click();
    assert.ok(await journal.locator('[data-source="closechat.veil"]').count()>0);
    assert.equal(await journal.locator('[data-source]:not([data-source="closechat.veil"])').count(),0);
    mark('client journal lists active package and successful actions without server or content data');
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,nextAssertionWindow-Date.now())));
    await passkeyPage.goto(chat+'?from=search&seq='+seq);
    const forward=passkeyPage.getByRole('dialog').filter({hasText:'逐条转发 1 条消息'});
    const authorizeCopy=passkeyPage.getByRole('dialog',{name:'验证后逐条转发 1 条消息'});
    async function openCopyReview() {
      await row.locator('[data-bubble-action=reveal]').waitFor();
      await body.hover();
      await click(row,'更多消息操作');
      await passkeyPage.getByRole('menuitem',{name:'转发',exact:true}).click();
      await forward.getByText('受保护的消息',{exact:true}).waitFor();
      assert.ok(!(await forward.innerText()).includes('移动端文字在前'));
      await forward.locator('[data-conversation-choice="'+conversationId+'"]').click();
      await click(forward,'转发');
      await checkVerification(authorizeCopy,'使用通行密钥验证');
    }
    await openCopyReview();
    const changePolicy=authorizeCopy.getByRole('button',{name:'更改',exact:true});
    await changePolicy.waitFor();
    assert.match(await changePolicy.evaluate(node=>node.parentElement.textContent),/目标会话中的副本也会继续上锁。更改$/);
    assert.ok(await authorizeCopy.getByRole('button',{name:'验证并继续'}).isDisabled());
    await changePolicy.click();
    await passkeyPage.waitForURL(localBase+'/settings/plugins/closechat.veil');
    await passkeySurface.getByLabel('当前口令',{exact:true}).waitFor();
    await passkeyPage.goBack();
    await row.locator('[data-bubble-action=reveal]').waitFor();
    assert.equal(await forward.count(),0);
    assert.equal(await authorizeCopy.count(),0);
    assert.equal(await body.textContent(),'消息已上锁');
    mark('opening global settings from copy review dismisses the pending operation');
    await openCopyReview();
    await click(authorizeCopy,'取消');
    await authorizeCopy.waitFor({state:'detached'});
    assert.equal(await body.textContent(),'消息已上锁');
    await click(forward,'转发');
    await authorizeCopy.locator('input[type=password]').fill('browser veil recovered');
    await click(authorizeCopy,'验证并继续');
    await passkeyPage.getByText('已逐条转发',{exact:true}).first().waitFor();
    await forward.waitFor({state:'detached'});
    assert.equal(await body.textContent(),'消息已上锁');
    mark('protected forwarding can cancel and then commit without revealing the source');
    await row.locator('[data-bubble-action=reveal]').click();
    await checkVerification(dialog,'用通行密钥查看');
    await click(dialog,'用通行密钥查看');
    await row.locator('[data-bubble-action=conceal]').waitFor();
    await body.hover();
    await click(row,'更多消息操作');
    await passkeyPage.getByRole('menuitem',{name:'删除',exact:true}).click();
    await click(passkeyPage.getByRole('dialog',{name:'删除消息'}),'删除');
    const verifyDelete=passkeyPage.getByRole('dialog',{name:'验证后删除 1 条消息'});
    await checkVerification(verifyDelete,'使用通行密钥验证');
    await click(verifyDelete,'取消');
    await verifyDelete.waitFor({state:'detached'});
    assert.match(await body.textContent(),/移动端文字在前/);
    mark('temporary display cannot authorize deletion');
    mark('long message collapse, temporary expansion and re-lock keep the following row fixed');
    await passkeyPage.setViewportSize({width:390,height:780});
    await passkeyPage.goto(chat+'?from=search&seq='+tallSeq);
    const longRow=history.locator('[data-seq="'+tallSeq+'"]');
    const next=history.locator('[data-seq="'+(tallSeq+1)+'"]');
    const longBody=longRow.locator('[data-message-bubble]');
    await longBody.waitFor();
    await passkeyPage.waitForFunction(seq=>document.activeElement?.getAttribute('data-seq')===String(seq),tallSeq);
    await next.evaluate(node=>node.scrollIntoView({block:'center'}));
    const y=()=>next.evaluate(async node=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      return node.getBoundingClientRect().top;
    });
    const before=await y();
    const rect=await longBody.boundingBox();
    assert.ok(rect.height>780);
    await passkeyPage.mouse.click(rect.x+rect.width/2,rect.y+rect.height-12);
    await passkeyPage.getByRole('menuitem',{name:'上锁',exact:true}).click();
    await dialog.waitFor();
    const basis=await y();
    assert.ok(Math.abs(basis-before)<=1,'opening menu or dialog shifted reading position '+JSON.stringify({basis,before}));
    const stable=async step=>{
      const after=await y();
      assert.ok(Math.abs(after-basis)<=1,step+' '+JSON.stringify({basis,after}));
    };
    await click(dialog,'上锁');
    await click(feedback,'确定');
    await longRow.locator('[data-bubble-action=reveal]').waitFor();
    await stable('mark');
    await longRow.locator('[data-bubble-action=reveal]').click();
    await click(dialog,'用通行密钥查看');
    await longRow.locator('[data-bubble-action=conceal]').waitFor();
    await stable('display');
    await longRow.locator('[data-bubble-action=conceal]').click();
    await longRow.locator('[data-bubble-action=reveal]').waitFor();
    await stable('clear');
    await passkeyPage.setViewportSize({width:960,height:780});
    const direct=await passkeyPage.goto(chat+'/plugins/closechat.veil?page=rules');
    assert.equal(direct?.status(),200);
    await passkeySurface.getByRole('button',{name:'解锁设置',exact:true}).waitFor();
    await click(passkeySurface,'取消');
    await passkeyPage.waitForURL(chat+'/plugins/closechat.veil');
    mark('picker, nested cancellation, conversation entry and direct link');
    await unlock(passkeySurface);
    await click(passkeySurface,'本会话规则');
    await click(passkeySurface,'上锁时机');
    await passkeySurface.getByRole('menuitemradio',{name:'离开会话时'}).click();
    await click(passkeySurface,'新增规则');
    const phrase='本次在场验证';
    await passkeySurface.getByLabel('关键词').fill(phrase);
    await click(passkeySurface,'保存规则');
    await passkeySurface.getByText('本会话规则',{exact:true}).waitFor();
    mark('pending automatic projection on conversation entry');
    const opened=passkeyPage.waitForResponse(response=>response.request().method()==='POST'
      && new URL(response.url()).pathname.endsWith('/plugins')&&response.status()===200);
    await passkeyPage.goto(chat);
    await opened;
    await passkeyPage.getByRole('textbox',{name:'输入消息'}).fill(phrase);
    await click(passkeyPage,'发送');
    mark('submitted automatic matching message');
    const incoming=history.locator('[data-seq]').filter({hasText:phrase});
    await incoming.locator('[data-bubble-action=conceal]').waitFor();
    mark('original visit displays protected projection');
    const automatic=await incoming.getAttribute('data-seq');
    assert.ok(automatic);
    await passkeyPage.goto(localBase+'/settings');
    await passkeyPage.goto(chat);
    await history.locator('[data-seq="'+automatic+'"] [data-bubble-action=reveal]').waitFor();
    assert.equal(await incoming.count(),0);
    mark('automatic protection displays only during the original visit');
    const protectedRow=history.locator('[data-seq="'+automatic+'"]');
    const quoteCard=history.locator('[data-reply-to="'+automatic+'"]');
    await protectedRow.hover();
    await click(protectedRow,'回复');
    await composer.getByText('消息已上锁',{exact:true}).waitFor();
    await passkeyPage.getByRole('textbox',{name:'输入消息'}).fill('保留受保护的引用关系');
    await click(passkeyPage,'发送');
    await quoteCard.getByText('消息已上锁',{exact:true}).waitFor();
    assert.ok(!(await quoteCard.innerText()).includes(phrase));
    mark('reply to a protected target keeps the link and uses the provider preview');

    // Exercise registration from both prompts after removing the test authenticator.
    await passkeyPage.goto(localBase+'/settings/plugins/closechat.veil');
    await unlock(passkeySurface);
    await click(passkeySurface,'通行密钥');
    await click(passkeySurface,'移除');
    await click(passkeySurface,'移除通行密钥');
    await passkeySurface.getByText('尚未登记通行密钥').waitFor();
    await passkeyPage.goto(chat);
    const reveal=protectedRow.locator('[data-bubble-action=reveal]');
    await reveal.click();
    await checkVerification(dialog,'添加通行密钥');
    await click(dialog,'取消');
    await dialog.waitFor({state:'detached'});
    await protectedRow.hover();
    await click(protectedRow,'更多消息操作');
    await passkeyPage.getByRole('menuitem',{name:'删除',exact:true}).click();
    await click(passkeyPage.getByRole('dialog',{name:'删除消息'}),'删除');
    await checkVerification(verifyDelete,'添加通行密钥');
    assert.equal(await verifyDelete.getByRole('button',{name:'使用通行密钥验证'}).count(),0);
    await click(verifyDelete,'添加通行密钥');
    await passkeyPage.waitForURL(chat+'/plugins/closechat.veil?page=register');
    await passkeySurface.getByLabel('当前口令',{exact:true}).waitFor();
    await passkeyPage.goBack();
    await reveal.waitFor();
    assert.equal(await verifyDelete.count(),0);
    assert.equal(await incoming.count(),0);
    mark('registration from deletion cancels the action and leaves the source protected');
    await passkeyPage.goto(localBase+'/plugins');
    const intro=passkeyPage.getByRole('button',{name:'我已了解，进入插件管理'});
    const toggle=passkeyPage.getByRole('switch',{name:'启用消息锁'});
    await intro.or(toggle).first().waitFor();
    if(await intro.isVisible())await intro.click();
    await toggle.press('Space');
    await passkeyPage.locator('[data-plugin="closechat.veil"] input:not(:checked):not(:disabled)').waitFor({state:'attached'});
    await passkeyPage.goto(chat+'?from=search&seq='+seq);
    await body.waitFor();
    assert.equal(await row.locator('[data-bubble-action]').count(),0);
    assert.equal(await body.textContent(),'');
    assert.equal(await body.locator('img,video,a,button').count(),0);
    assert.ok(await body.evaluate(node=>node.getBoundingClientRect().height>=32),'blank bubble must retain a line of height');
    await passkeyPage.goto(chat);
    await quoteCard.getByText('预览不可用',{exact:true}).waitFor();
    await quoteCard.click();
    await passkeyPage.waitForFunction(id=>document.activeElement?.getAttribute('data-seq')===id,automatic);
    await protectedRow.hover();
    await click(protectedRow,'更多消息操作');
    await passkeyPage.getByRole('menuitem',{name:'回复',exact:true}).click();
    await composer.getByText('预览不可用',{exact:true}).waitFor();
    await passkeyPage.getByRole('textbox',{name:'输入消息'}).fill('客户端停用后仍能回复');
    await click(passkeyPage,'发送');
    await quoteCard.nth(1).getByText('预览不可用',{exact:true}).waitFor();
    assert.equal(await incoming.count(),0);
    mark('disabled provider preserves both quote cards, navigation and blank bubble height');
    mark('disabled client has neither protected content nor plugin UI');
  } finally { await passkeyContext.close(); }
}

export const conversations=[{label:'测试会话',id:'11111111-1111-4111-8111-111111111111',peerId:'22222222-2222-4222-8222-222222222222'}];
export function command(name) {
  if(name==='status')return {configured:true,recoveryAvailable:true};
  if(name==='settings')return {configured:true,revision:7,rules:[{keyword:'全局',match:'exact',sender:'all',conversation:null}]};
  if(name==='configure')return {configured:true,revision:8};
  throw Error('unexpected command');
}

export async function surface({frame, events, width, menuAction, revokeConversations}) {
  await frame.getByRole('button',{name:'解锁设置',exact:true}).waitFor();
  const centered=await frame.locator('.credential').evaluate(form=>{
    const icon=form.querySelector('.emblem svg');
    const heading=form.querySelector('h2');
    const input=form.querySelector('input[type=password]');
    return !form.querySelector('section') && [icon,heading,input].every(node=>{
      const rect=node?.getBoundingClientRect();
      return rect?.width>0 && Math.abs(rect.left+rect.width/2-innerWidth/2)<=1;
    });
  });
  assert.ok(centered,'standalone verification keeps the lock, heading and password centered at '+width);
  const credential=frame.getByLabel('当前口令',{exact:true});
  await credential.pressSequentially('sample');
  await click(frame,'显示口令');
  assert.equal(await credential.getAttribute('type'),'text');
  await click(frame,'隐藏口令');
  assert.equal(await credential.getAttribute('type'),'password');
  await click(frame,'显示口令');
  await frame.getByRole('button',{name:'取消',exact:true}).focus();
  assert.equal(await credential.getAttribute('type'),'password','leaving the password field conceals its value');
  await credential.fill('');
  assert.equal(await frame.getByRole('button',{name:'用恢复码重置口令'}).count(),0);
  assert.ok(events.some(e=>e.method==='log'&&e.args.event==='settingsReady'));
  await menuAction('recover');
  await frame.getByLabel('恢复码',{exact:true}).waitFor();
  const cancel=frame.getByRole('button',{name:'取消',exact:true});
  await cancel.evaluate(node=>new Promise((resolve,reject)=>{
    let n=0;
    const visible=()=>{
      if (node.getBoundingClientRect().bottom<=innerHeight) resolve(true);
      else if (++n>60) reject(Error('recovery actions outside the frame'));
      else requestAnimationFrame(visible);
    };
    visible();
  }));
  await cancel.click();
  await unlock(frame,'test surface secret');
  await frame.getByText('自动上锁',{exact:true}).waitFor();
  assert.equal(await frame.locator('input[type=password]').count(),0);
  const separator=await frame.getByRole('button',{name:'指定会话',exact:true}).evaluate(node=>{
    const rule=getComputedStyle(node,'::before');
    return [rule.height,rule.left,rule.right];
  });
  const inset=width===320?'12px':'16px';
  assert.deepEqual(separator,['1px',inset,inset]);
  await click(frame,'指定会话');
  await click(frame,'本会话规则');
  await click(frame,'取消');
  await click(frame,'本会话规则');
  assert.equal(await frame.locator('input[type=password]').count(),0);
  await click(frame,'上锁时机');
  await frame.getByRole('menuitemradio',{name:'闲置 5 分钟'}).click();
  await click(frame,'新增规则');
  await frame.getByLabel('关键词').fill('新规则');
  await click(frame,'匹配方式');
  await frame.getByRole('menuitemradio',{name:'模糊'}).click();
  assert.ok(await frame.locator('body').evaluate(node=>node.scrollWidth<=innerWidth),'rule overflow at '+width);
  await click(frame,'保存规则');
  assert.equal(events.filter(event=>event.method==='settings.unlock').length,1);
  await frame.getByText('本会话规则',{exact:true}).waitFor();
  const saved=events.find(item=>item.args?.name==='configure')?.args.input;
  assert.equal(saved?.revision,7);
  assert.deepEqual(saved.timing,{[saved.rules.at(-1).conversation]:'300'});
  assert.ok(!('secret' in saved));
  assert.equal(await frame.getByRole('button',{name:'立即上锁'}).count(),0);
  await click(frame,'全局设置');
  await frame.getByText('指定会话',{exact:true}).waitFor();
  const policy=frame.getByRole('button',{name:'逐条转发上锁消息',exact:true});
  const layout=await policy.evaluate(button=>{
    const row=button.closest('[data-row-control]').parentElement;
    const copy=row.firstElementChild.getBoundingClientRect();
    const trigger=button.getBoundingClientRect();
    return {stacked:trigger.top>=copy.bottom, aligned:Math.abs(trigger.left-copy.left)<1,
      hint:row.firstElementChild.innerText, clipped:button.firstElementChild.scrollWidth>button.firstElementChild.clientWidth};
  });
  assert.equal(layout.stacked,width===320);
  if(layout.stacked)assert.ok(layout.aligned);
  assert.ok(!layout.clipped);
  assert.match(layout.hint,/合并转发/);
  assert.doesNotMatch(layout.hint,/·/);
  const page=policy.page();
  await page.waitForFunction(()=>document.body.scrollHeight>innerHeight);
  const scroll=()=>page.evaluate(()=>window.scrollY);
  await page.evaluate(()=>window.scrollTo(0,document.body.scrollHeight));
  const position=await scroll();
  assert.ok(position>0);
  await policy.click();
  const current=frame.getByRole('menuitemradio',{name:'我的副本继续上锁'});
  await current.waitFor();
  assert.equal(await current.getAttribute('aria-checked'),'true');
  const popup=frame.locator('.fui-MenuPopover');
  await popup.evaluate(element=>Promise.all(element.getAnimations().map(animation=>animation.finished)));
  assert.ok(await popup.evaluate(element=>{
    const rect=element.getBoundingClientRect();
    return rect.left>=0 && rect.right<=innerWidth+1 &&
      element.style.getPropertyValue('--closechat-flyout-start-transform').includes('scale(');
  }), 'policy menu uses the trigger bounds at '+width);
  assert.equal(await scroll(),position,'opening a menu must not scroll the host');
  assert.ok(await current.evaluate(item=>document.activeElement===item));
  await page.keyboard.press('Escape');
  await popup.waitFor({state:'detached'});
  assert.ok(await policy.evaluate(button=>document.activeElement===button));
  assert.equal(await scroll(),position,'returning focus must keep the reading position');
  await policy.press('Enter');
  await current.waitFor();
  await page.keyboard.press('ArrowDown');
  assert.ok(await frame.getByRole('menuitemradio').nth(1).evaluate(item=>document.activeElement===item));
  await page.keyboard.press('Escape');
  await popup.waitFor({state:'detached'});
  assert.equal(await scroll(),position,'keyboard navigation must keep the host position');
  await revokeConversations();
  await click(frame,'上锁消息列表');
  await click(frame,'允许访问会话列表');
  await frame.getByRole('button',{name:'选择会话'}).waitFor();
  assert.ok(events.some(event=>event.method==='permissions.request'&&event.args.permission==='client.conversations.v1'));
  await click(frame,'选择会话');
  await frame.getByRole('button',{name:'全部会话',exact:true}).waitFor();
  await click(frame,'本会话设置');
  await frame.getByText('本会话规则',{exact:true}).waitFor();
  assert.deepEqual(events.filter(e=>e.method==='settings.showCollection').map(e=>e.args.scope),['all',conversations[0].id]);
  assert.equal(events.filter(event=>event.method==='settings.unlock').length,1);
  await menuAction('lock');
  await frame.getByRole('button',{name:'解锁设置',exact:true}).waitFor();
  assert.equal(await frame.locator('input[type=password]').inputValue(),'');
  assert.equal(saved.rules.length,2);
  assert.equal(saved.rules[0].conversation,null);
  assert.equal(saved.rules[1].match,'fuzzy');
  assert.equal(saved.rules[1].conversation,'11111111-1111-4111-8111-111111111111');
}
