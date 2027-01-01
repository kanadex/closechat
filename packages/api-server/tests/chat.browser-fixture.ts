/// <reference lib="dom" />

/* Runs the built chat page against the isolated MySQL, Redis and media fixture. */
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { Pool } from 'mysql2/promise';
import { chromium, type Page } from 'playwright';
import { preparePlugins } from './plugins.browser-fixture.ts';
import { projectAvatar } from '@closechat/shared/projection';
import type { PresenceStore } from '@closechat/ws-server/src/presence.ts';
import { readCalendar } from '../src/activity/persistence.ts';
import { MAX_PACK_OBJECTS } from '@closechat/shared/protocol';
import { EP } from '@closechat/shared/endpoints';
import { loginEvents } from '../src/devices.ts';
import { ChatGateway } from '@closechat/ws-server/src/gateway.ts';
import { DeviceHandshake, loadServerKeys } from '../src/handshake.ts';
import { createServer } from 'node:http';
import { createChatApi } from '../src/http.ts';
import type { ChatImages } from '../src/media/images.ts';
import type { MySqlChatStore } from '../src/mysql-store.ts';
import type { AdmissionLimiter } from '../src/rate-limit.ts';
import type { ChatSessions } from '../src/session.ts';
import { handleProfileRead, handleSocial, type SocialDeps } from '../src/social.ts';

type BrowserUser = { name: string; id: string; deviceId: string };

export async function verifyChatBrowser(t: TestContext, fixture: {
  presence: PresenceStore;
  catalog:ReturnType<typeof import('../src/plugins/loader.ts').catalogBus>;
  upgradeHosted:(reprompt?:boolean)=>Promise<void>;
  pool: Pool; store: MySqlChatStore; sessions: ChatSessions; limiter: AdmissionLimiter; media: ChatImages;
  conversationId: string; users: [BrowserUser, BrowserUser, BrowserUser];
  stickers: import('../src/media/stickers.ts').ChatStickers;
  image: Buffer;
}): Promise<void> {
  const { pool, store, sessions, limiter, media, conversationId, users } = fixture;
  const [sender, receiver, outsider] = users;
  const password = 'fixture chat login only';
  // 每步一行，带序号与累计耗时：卡住时最后一行就是停点，且能看出停了多久。
  const startedAt = Date.now();
  let step = 0;
  const mark = (label: string) => console.log('[fixture] ' + String(++step).padStart(2, '0') + ' ' + label
    + ' (+' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's)');
  const baseline = await store.conversationFor(sender.id, conversationId);
  assert.ok(baseline);
  assert.ok(baseline.last_seq < 128);
  let last = baseline.last_seq;
  let templateSeq = 0;
  const seedThrough = async (end: number) => {
    while (last < end) {
      const length = Math.min(end - last, 400);
      const seqs = Array.from({ length }, (_, index) => last + index + 1);
      await pool.execute(
        'INSERT INTO messages (conversation_id, seq, message_id, sender_account_id, sender_device_id, client_msg_id, chat_type, body_ciphertext, key_version, created_at) ' +
        "SELECT template.conversation_id, positions.seq, UUID_TO_BIN(UUID()), UUID_TO_BIN(?), UUID_TO_BIN(?), CONCAT('fixture-', positions.seq), 'cloud', template.body_ciphertext, 1, UTC_TIMESTAMP(3) " +
        "FROM messages template JOIN JSON_TABLE(?, '$[*]' COLUMNS(seq BIGINT PATH '$')) positions ON TRUE WHERE template.conversation_id = UUID_TO_BIN(?) AND template.seq = ?",
        [sender.id, sender.deviceId, JSON.stringify(seqs), conversationId, templateSeq],
      );
      last += length;
    }
    await pool.execute('UPDATE conversations SET seq = ? WHERE conversation_id = UUID_TO_BIN(?)', [last, conversationId]);
  };
  // The raw history fixture reuses one authenticated body and never enters the device queue.
  const textTemplate = await store.append({ conversationId, senderAccountId: sender.id, senderDeviceId: sender.deviceId,
    clientMsgId: 'browser-template', chatType: 'cloud', body: '历史夹具消息', now: Date.now() });
  templateSeq = textTemplate.stored.seq;
  last = templateSeq;
  const append = (id: string, body: string, replySeq?: number) => store.append({ conversationId,
    senderAccountId: sender.id, senderDeviceId: sender.deviceId, clientMsgId: id, chatType: 'cloud', body, now: Date.now(),
    ...(replySeq ? { replySeq } : {}),
  });
  await seedThrough(127);
  const target = await append('browser-anchor', '远端引用锚点');
  assert.equal(target.stored.seq, 128);
  const tall = await append('browser-tall-row', '混合高度的历史行。'.repeat(320));
  last = tall.stored.seq;
  // 引用和原消息相距七十余页。
  await seedThrough(3650);
  const reply = await append('browser-reply', '第三页回复', target.stored.seq);
  last = reply.stored.seq;

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const handshake = new DeviceHandshake(loadServerKeys(privateKey), store);
  const authenticate = async (token: string) => {
    const claims = sessions.verifyAccess(token);
    return claims && await store.isSessionActive(claims.sessionId, claims.sub, claims.deviceId) ? claims : null;
  };
  let rejectHandshake=false;
  let lastTransport:import('node:stream').Duplex|undefined;
  const socketStarts = new Map<string, number>();
  const packBatches: number[] = [];
  const packReads = { tickets:new Map<string,string>(), relay:new Set<string>(), direct:new Map<string,string>() };
  const gateway = new ChatGateway({
    packTickets: async (address,owner,device,items) => {
      packBatches.push(items.length);
      const result = await fixture.stickers.packTickets(address,owner,device,items);
      if (owner === sender.id && 'tickets' in result) {
        for (const ticket of result.tickets) if (ticket) {
          packReads.tickets.set(ticket.sticker_id+'/'+ticket.variant,ticket.sha256);
          if (ticket.direct_url) packReads.direct.set(ticket.sha256,new URL(ticket.direct_url).pathname);
        }
      }
      return result;
    },
    reactions: (owner, command) => store.reactions.execute(owner, command, fixture.stickers.packs),
    presence: fixture.presence,
    heartbeatMs:5000,logins:loginEvents(pool,store,async()=>{}), store, keys: store, auth: { async resolve(token, deviceId) {
    const claims = await authenticate(token);
    if(rejectHandshake&&claims?.sub===sender.id){rejectHandshake=false;return null;}
    if (claims?.deviceId !== deviceId || !await store.hasActiveAuthKey(deviceId)) return null;
    socketStarts.set(claims.sub, (socketStarts.get(claims.sub) ?? 0) + 1);
    return { accountId: claims.sub,login:claims.sessionId };
  } } });
  const sealBytes=(device:string,bytes:Uint8Array)=>store.sealForDevice(device,Buffer.from(bytes));
  const deviceChange=async(account:string)=>{await gateway.refreshDevices(account);};
  store.onReplay=deviceChange;
  const social: SocialDeps = {
    directoryChange: account => gateway.refreshDirectory(account),
    deviceChange,deviceStatus:(account,device)=>gateway.deviceStatus(account,device),
    pool, store, presence: ids => fixture.presence.statusOfMany(ids),
    presenceChanged: account => gateway.broadcastPresence(account),
    pluginOperationLimit: (address,account,passkey) => limiter.pluginOperation(address,account,passkey),
    pluginTraffic: (address,account,presence) => limiter.pluginTraffic(address,account,presence),
    pluginLimit: (ip,account,packet) => limiter.pluginCommand(ip,account,packet),
    searchLimit: (ip, account) => limiter.search(ip, account),
    lookupLimit: async () => ({ allowed: true }),
    events: {
      toAccount: (id, frame) => gateway.emit(id, frame),
      toAccountDevices: (id, project) => gateway.emitForDevices(id, project),
      publishMessage: message => gateway.publishCommitted(message),
    },
    sealForDevice: (deviceId, plaintext) => store.sealForDevice(deviceId, plaintext),
    projectAvatar: (avatar,device)=>projectAvatar(sealBytes,avatar,device),
    history: (messages, deviceId, known, inlineStickers) => store.sealHistoryForDevice(messages, deviceId, known, inlineStickers),
  };
  const stickerGate: { message?: Promise<void>; preview?: Promise<void>; synthetic?: Promise<void>; materialize?: Promise<void> } = {};
  const chatHttp = createChatApi({ pool, deviceChange,loginLimit:(ip,name)=>limiter.chatLogin(ip,name),registrationLimiter: limiter, sessions, sessionPorts: store, handshake,
    ensureDevice: (id, deviceId, label) => store.ensureDevice(id, deviceId, label),
    verifyCredentials: async (name, value) => {
      const user = value === password ? users.find(entry => entry.name === name) : undefined;
      return user ? { accountId: user.id, username: user.name } : null;
    },
    authenticate: ctx => authenticate(ctx.get('authorization').slice(7)),
    social: (ctx, claims) => handleSocial(ctx, social, claims),
    profileRead: (ctx, viewer, name) => handleProfileRead(ctx, social, viewer, name),
    media: async (ctx, claims, path) => {
      if (path.endsWith('/ticket')) await stickerGate.message;
      return media.handle(ctx, claims, path);
    },
    stickers: async (ctx, claims, path) => {
      if (path === EP.stickers.list && stickerGate.synthetic) delete ctx.req.headers['x-closechat-stickers'];
      if (path.endsWith('/preview/ticket')) await stickerGate.preview;
      if (path.endsWith('/materialize')) await stickerGate.materialize;
      if (path.endsWith('/ticket') && stickerGate.synthetic) {
        await stickerGate.synthetic;
        ctx.status = 404;
        return true;
      }
      const handled = await fixture.stickers.handle(ctx, claims, path, account => gateway.refreshStickers(account));
      if (path === EP.stickers.packObjects && ctx.status === 200 && claims.sub === sender.id) {
        const parts = await new Response(ctx.body as Uint8Array<ArrayBuffer>, {
          headers:{'content-type':ctx.response.get('content-type')},
        }).formData();
        for (let index = 0; index < MAX_PACK_OBJECTS; index++) {
          const part = parts.get(String(index));
          if (part instanceof Blob) packReads.relay.add(createHash('sha256').update(Buffer.from(await part.arrayBuffer())).digest('hex'));
        }
      }
      return handled;
    },
    webRoot: fileURLToPath(new URL('../../frontend/dist', import.meta.url)),
    devPage: () => undefined,
  }).callback();
  let rejectLoginOnce = false;
  const server = createServer((req, res) => {
    if (rejectLoginOnce && req.method === 'POST' && req.url === EP.auth.login) {
      rejectLoginOnce = false;
      req.resume();
      res.writeHead(403, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      res.end('<html>fixture access rejection</html>');
      return;
    }
    void chatHttp(req, res);
  });
  server.on('upgrade',(_request,transport)=>{lastTransport=transport;});
  // SharedWorker traffic is not reliably observable from a Page. Keep only
  // fixed endpoint names and status codes, never bodies, cookies or query strings.
  const stages = new Set([EP.auth.login, EP.auth.refresh, EP.auth.handshake, ...['start','dh','complete'].map(s => EP.auth.handshake + '/' + s), EP.profile.self]);
  const responses: string[] = [];
  server.on('request', (req, res) => {
    const path = req.url?.split('?')[0];
    if (path && stages.has(path)) res.once('finish', () => {
      responses.push(path + ' ' + res.statusCode);
      if (responses.length > 16) responses.shift();
    });
  });
  server.on('upgrade', gateway.handleUpgrade);
  server.listen(0, '127.0.0.1');
  let closeBrowser: (() => Promise<void>) | undefined;
  t.after(async () => {
    fixture.catalog.close();
    mark('closing browser');
    try { await closeBrowser?.(); } finally {
      mark('closing gateway');
      await gateway.close();
      mark('closing HTTP');
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      mark('fixture closed');
    }
  });
  await once(server, 'listening');
  await fixture.catalog.start(()=>gateway.notifyCatalogChange());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  // CI uses the bundled Chromium; a workstation without it can point at an installed browser.
  const browser = await chromium.launch(process.env.CLOSECHAT_TEST_BROWSER_CHANNEL ? { channel: process.env.CLOSECHAT_TEST_BROWSER_CHANNEL } : {});
  closeBrowser = () => browser.close();

  const submitLogin = async (page: Page, username: string, credential: string): Promise<void> => {
    page.setDefaultTimeout(10_000);
    await page.goto(base + '/login');
    const form = page.locator('form');
    // Fluent renders the required marker inside the label used by getByLabel.
    await form.getByLabel(/^用户名\s*\*?$/u).fill(username);
    await form.getByLabel(/^密码\s*\*?$/u).fill(credential);
    await form.getByRole('button', { name: '登录', exact: true }).click();
  };
  const confirmedAccounts = new Set<string>();
  const login = async (user: typeof sender, width: number): Promise<Page> => {
    const context = await browser.newContext({ viewport: { width, height: 780 }, reducedMotion: 'reduce',
      colorScheme: user === outsider ? 'dark' : 'light' });
    await context.addInitScript(() => {
      const state = { renders: 0 };
      Object.assign(window, {
        __closechatRowRenderProbe: () => { state.renders += 1; },
        __closechatRowRenderState: state,
      });
    });
    const page = await context.newPage();
    await submitLogin(page, user.name, password);
    await page.getByRole('button', { name: '稍后再说，先进入聊天' }).click().catch(async error=>{
      mark('onboarding timeout, viewport ' + width + ', recent server responses across contexts: ' + responses.join(', '));
      throw error;
    });
    if (!confirmedAccounts.has(user.id)) {
      const notice = page.getByRole('alertdialog',{name:'隐私设置有更新'});
      await notice.waitFor();
      assert.deepEqual(await notice.locator('[data-settings-group]').evaluateAll(rows =>
        rows.map(row=>row.getAttribute('data-settings-group'))),['陌生人搜索','资料展示','主页活动']);
      const fuzzy = notice.getByRole('switch',{name:'模糊匹配'});
      const nickname = notice.getByRole('switch',{name:'昵称搜索'});
      assert.ok(await fuzzy.isChecked() && await nickname.isChecked());
      await notice.locator('[aria-live="polite"]').filter({hasText:'用户名或昵称'}).waitFor();
      const body = notice.locator('[data-notice-summary]');
      assert.match(await body.innerText(), /^陌生人搜索新增了模糊匹配和昵称搜索，默认开启。陌生人只需/);
      const flow = await body.evaluate(node => {
        const line = Number.parseFloat(getComputedStyle(node).lineHeight);
        const range = document.createRange();
        range.selectNodeContents(node);
        const tops = [...new Set(Array.from(range.getClientRects(), r=>Math.round(r.top)))];
        return node.clientWidth >= node.scrollWidth && tops.every((y,i) => !i || y - tops[i-1]! <= line + 2);
      });
      assert.ok(flow, 'notice summary and context must flow without paragraph gaps');
      await fuzzy.click();
      await notice.locator('[aria-live="polite"]').filter({hasText:'完整的用户名'}).waitFor();
      assert.ok(await nickname.isDisabled() && !await nickname.isChecked());
      await fuzzy.click();
      assert.ok(await nickname.isEnabled() && !await nickname.isChecked());
      await nickname.click();
      assert.equal(await notice.getByRole('switch',{name:'显示活动热力图'}).isChecked(),true);
      const choices = notice.locator('[data-choice-trigger="public"]');
      assert.equal(await choices.count(),5);
      await notice.getByRole('button',{name:'生日可见范围'}).click();
      await page.getByRole('menuitemradio',{name:'仅好友',exact:true}).click();
      await notice.getByRole('button',{name:'生日可见范围'}).getByText('仅好友').waitFor();
      await notice.locator('[data-notice-summary]').filter({hasText:'生日仅好友可见'}).waitFor();
      const response = page.waitForResponse(result => new URL(result.url()).pathname === EP.friends.directory);
      await notice.getByRole('button',{name:'确认设置'}).click();
      const receipt = await response;
      if (!receipt.ok()) throw Error('notice '+width+' failed '+receipt.status()+' '+(await receipt.json()).code);
      await notice.waitFor({state:'hidden'}).catch(async error => {
        const options = await store.options.read(user.id);
        mark('notice '+width+', server pending '+options.pending.length+', preference revision '+options.revision);
        throw error;
      });
      const {scopes,pending} = await store.options.read(user.id);
      assert.equal(pending.length,0);
      assert.equal(scopes.birthday,'friends');
      assert.equal(scopes.age,'public');
      confirmedAccounts.add(user.id);
    }
    if (user === outsider) return page;
    const name = users.find(entry => entry.id !== user.id)!.name;
    // 窄轨道里行中心落在头像上，点头像会打开资料卡；点昵称才是进入会话。
    await page.getByRole('region', { name: '会话列表' }).getByRole('button', { name, exact: true }).getByText(name, { exact: true }).click();
    await page.getByRole('textbox', { name: '输入消息' }).waitFor();
    return page;
  };
  const bad = await browser.newPage({ viewport: { width: 960, height: 780 }, reducedMotion: 'reduce' });
  await submitLogin(bad, sender.name, 'wrong password');
  assert.ok(responses.includes(EP.auth.refresh + ' 400'),'fresh browser has no refresh cookie');
  assert.equal(await bad.getByText('连接失败',{exact:true}).count(),0,'anonymous boot reported a connection failure');
  await bad.getByText('登录失败', { exact: true }).waitFor();
  await bad.getByText('用户名或密码不正确', { exact: true }).waitFor();
  rejectLoginOnce = true;
  await submitLogin(bad, sender.name, 'fixture rejected at entry');
  await bad.getByText('登录请求被拒绝，请核对访问地址或联系站点管理员', { exact: true }).waitFor();
  assert.ok(responses.includes(EP.auth.login + ' 403'));
  assert.equal(await bad.getByText(/fixture access rejection|你没有执行此操作的权限/).count(), 0);
  await bad.close();

  mark('login');
  const [firstDesktop, mobile] = await Promise.all([login(sender, 960), login(receiver, 320)]);
  await firstDesktop.getByText('在线', { exact: true }).first().waitFor();
  await mobile.getByText('未知', { exact: true }).first().waitFor();
  mark('login devices, live changes and remote logout');
  const owner=await login(sender,1024);
  await owner.goto(base+'/settings/profile/devices');
  const cards=owner.locator('[data-device-list] article');
  await cards.getByText('当前设备').waitFor();
  const sortTrigger=owner.getByRole('button',{name:'设备排序'});
  assert.equal(await sortTrigger.getAttribute('data-choice-trigger'),'lastSeen');
  const previous=await cards.count();
  let deviceReads=0;
  owner.on('request',request=>{
    if(request.method()==='GET'&&new URL(request.url()).pathname===EP.auth.devices)deviceReads++;
  });
  const visitor=await login(sender,390);
  await cards.nth(previous).waitFor();
  mark('broken WS, stale access rejection and silent renewal');
  const reading = visitor.getByLabel('消息历史');
  const liveQuote = reading.locator('[data-seq="' + reply.stored.seq + '"]');
  await liveQuote.filter({hasText:'远端引用锚点'}).waitFor({state:'attached'});
  const anchor = await reading.evaluate(async list => {
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await settle();
    list.scrollTop = (list.scrollHeight - list.clientHeight) / 2;
    await settle();
    const top = list.getBoundingClientRect().top;
    const row = Array.from(list.querySelectorAll('[data-seq]')).find(item => item.getBoundingClientRect().top >= top)!;
    return { seq: row.getAttribute('data-seq'), y: row.getBoundingClientRect().top - top };
  });
  const originalRow = await reading.locator('[data-seq="' + anchor.seq + '"]').elementHandle();
  assert.ok(originalRow);
  let historyReads = 0;
  visitor.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/messages')) historyReads++;
  });
  const beforeReconnect=socketStarts.get(sender.id)!;
  assert.ok(lastTransport);
  rejectHandshake=true;
  lastTransport.destroy();
  // Miss a guard on a target 70 pages away. No new message sequence signals this change.
  const guard = [sender.id, conversationId, target.stored.seq, 'fixture.visibility'];
  await pool.execute('INSERT INTO plugin_guards (account_id,conversation_id,seq,plugin_id) VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),?,?)', guard);
  await waitForNumber(async()=>socketStarts.get(sender.id)??0,n=>n>beforeReconnect,'renew after 4401');
  assert.equal(rejectHandshake,false);
  await visitor.getByRole('textbox',{name:'输入消息'}).waitFor();
  await liveQuote.filter({hasNotText:'远端引用锚点',hasText:'第三页回复'}).waitFor({state:'attached'});
  assert.equal(historyReads, 0, 'a missed guard must not reload the reading window');
  await pool.execute('DELETE FROM plugin_guards WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) AND seq=? AND plugin_id=?', guard);
  lastTransport.destroy();
  const missed = await append('during-reconnect', '重连应补发这条消息');
  await gateway.publishCommitted(missed.stored);
  await liveQuote.filter({hasText:'远端引用锚点'}).waitFor({state:'attached'});
  await reading.getByText('重连应补发这条消息', {exact:true}).waitFor({state:'attached'});
  assert.equal(historyReads, 1, 'only the page containing the released quote is revalidated');
  const drift = await originalRow.evaluate(async (row, y) => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!row.isConnected) throw Error('reading window unmounted during reconnect');
    return row.getBoundingClientRect().top - row.closest('[aria-label="消息历史"]')!.getBoundingClientRect().top - y;
  }, anchor.y);
  assert.ok(Math.abs(drift) <= 2, 'reconnect moved reading row by ' + drift);
  mark('leaving the conversation and opening it again starts at the newest row');
  const backButton = visitor.getByRole('button', { name: '返回', exact: true });
  await backButton.click();
  await visitor.getByRole('region', {name:'会话列表'}).getByText(receiver.name, {exact:true}).first().click();
  await reading.getByText('重连应补发这条消息', {exact:true}).waitFor();
  await waitForNumber(() => reading.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight),
    remaining => Math.abs(remaining) <= 2, 'fresh chat visit must follow latest');
  // Keep the real paired accounts, but force overflow even with a single friend.
  await backButton.click();
  await visitor.getByRole('link',{name:'好友',exact:true}).click();
  await visitor.addStyleTag({content:'[data-friend]{margin-top:900px;margin-bottom:900px}'});
  const friendList = visitor.locator('[data-friends-list]');
  const startChat = friendList.getByRole('button',{name:'发消息',exact:true}).first();
  await startChat.scrollIntoViewIfNeeded();
  const friendTop = await friendList.evaluate(node => node.scrollTop);
  assert.ok(friendTop > 0);
  await startChat.click();
  await backButton.click();
  await startChat.waitFor();
  await waitForNumber(() => friendList.evaluate(node => node.scrollTop),
    top => Math.abs(top - friendTop) <= 2, 'friend list after returning from chat');
  await cards.first().getByText('在线',{exact:true}).waitFor();
  await cards.first().getByText('最近 IP',{exact:true}).waitFor();
  const detail=await cards.first().innerText();
  assert.doesNotMatch(detail,/现在|·|●/);
  assert.equal(detail.match(/\d\d:\d\d:\d\d/g)?.length,2);
  assert.equal(await sortTrigger.getAttribute('data-choice-trigger'),'lastSeen','WS updates preserve the default order');
  await owner.getByRole('heading',{name:'今天',exact:true}).first().waitFor();
  await sortTrigger.click();
  const lastSeenOption=owner.getByRole('menuitemradio',{name:'按最后在线时间'});
  assert.equal(await lastSeenOption.getAttribute('aria-checked'),'true');
  await owner.getByRole('menuitemradio',{name:'按登录时间'}).click();
  await lastSeenOption.waitFor({state:'hidden'});
  assert.equal(await sortTrigger.getAttribute('data-choice-trigger'),'loginAt');
  assert.equal(deviceReads,0,'login and reconnect update other devices directly over WS');
  const currentTime=cards.filter({hasText:'当前设备'}).locator('dd').nth(1);
  const beforeHeartbeat=await currentTime.innerText();
  await currentTime.filter({hasNotText:beforeHeartbeat}).waitFor({timeout:12000});
  assert.match(await currentTime.innerText(),/\d\d:\d\d:\d\d/);
  assert.equal(deviceReads,0,'observed heartbeats update the card via WS');
  const accountLogout=owner.getByRole('button',{name:'退出登录',exact:true}).filter({has:owner.locator('svg')}).first();
  assert.ok(await accountLogout.evaluate(node=>node.classList.contains('fui-Button')&&getComputedStyle(node).backgroundColor==='rgba(0, 0, 0, 0)'),
    'the settings footer keeps its original subtle sign-out button');
  await owner.emulateMedia({colorScheme:'dark',reducedMotion:'no-preference'});
  const checkCurrentTag=async()=>{
    const tag=cards.getByText('当前设备',{exact:true});
    const colors=await tag.evaluate(node=>{
      const sample=document.createElement('span');
      node.append(sample);
      sample.style.backgroundColor='color-mix(in srgb, var(--colorBrandBackground) 34%, var(--colorNeutralBackground2))';
      const wanted=getComputedStyle(sample).backgroundColor;
      sample.remove();
      return {wanted,actual:getComputedStyle(node).backgroundColor,interactive:!!node.closest('button,[role="button"]')};
    });
    assert.equal(colors.interactive,false,'current device is a status label');
    assert.equal(colors.actual,colors.wanted,'current device label must retain the accent tint');
  };
  await checkCurrentTag();
  await owner.screenshot({path:'.local/devices-desktop.png'});
  await owner.setViewportSize({width:360,height:780});
  await owner.locator('[data-device-list]').waitFor();
  const deviceList = owner.locator('[data-device-list]');
  await owner.setViewportSize({width:360,height:516});
  const deviceTop = await deviceList.evaluate(node => { node.scrollTop = 170; return node.scrollTop; });
  assert.ok(deviceTop > 0, 'device cards must overflow the mobile viewport');
  await owner.getByRole('link',{name:'好友',exact:true}).click();
  await owner.locator('[data-friends-list]').waitFor();
  await owner.getByRole('navigation',{name:'主导航'}).getByRole('link',{name:'设置',exact:true}).click();
  await cards.nth(previous).waitFor();
  await waitForNumber(() => deviceList.evaluate(node => node.scrollTop),
    top => Math.abs(top - deviceTop) <= 2, 'device tab restores offset after the encrypted snapshot arrives');
  assert.equal(await sortTrigger.getAttribute('data-choice-trigger'),'loginAt');
  await deviceList.evaluate(node => { node.scrollTop = 0; });
  await owner.setViewportSize({width:360,height:780});
  await checkCurrentTag();
  await sortTrigger.click();
  await lastSeenOption.waitFor();
  const popup=await lastSeenOption.boundingBox();
  assert.ok(popup&&popup.x>=0&&popup.x+popup.width<=360);
  await lastSeenOption.press('Escape');
  await lastSeenOption.waitFor({state:'hidden'});
  assert.equal(await sortTrigger.getAttribute('data-choice-trigger'),'loginAt');
  await owner.screenshot({path:'.local/devices-mobile.png'});
  assert.equal(await owner.locator('[data-device-list]').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await owner.setViewportSize({width:1024,height:780});
  const logout=cards.first().getByRole('button',{name:'退出登录'});
  await logout.click();
  const dialog=owner.locator('.fui-DialogSurface').filter({hasText:'退出设备登录'});
  await dialog.waitFor();
  const preserved=await dialog.evaluate(async surface=>{
    await Promise.allSettled(surface.getAnimations().map(animation=>animation.finished));
    const message=surface.querySelector('.fui-DialogContent')!;
    const before=message.textContent;
    const cancel=Array.from(surface.querySelectorAll('button')).find(button=>button.textContent==='取消')!;
    cancel.click();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    return !!before&&surface.isConnected&&message.textContent===before&&surface.textContent?.includes(before);
  });
  assert.ok(preserved,'cancel must keep the selected device visible during exit');
  await dialog.waitFor({state:'detached'});
  await logout.click();
  let releaseLogout!:()=>void;
  const holdLogout=new Promise<void>(resolve=>{releaseLogout=resolve;});
  const deviceRoute=(url:URL)=>url.pathname===EP.auth.devices;
  await owner.route(deviceRoute,async route=>{
    if(route.request().method()==='POST')await holdLogout;
    await route.continue();
  });
  try{
    const confirm=owner.getByRole('dialog').getByRole('button',{name:'退出登录'});
    await confirm.click();
    await confirm.and(owner.locator(':disabled')).waitFor();
    const tinted=await confirm.evaluate(async button=>{
      // Compare settled colors, not the in-flight Fluent hover transition.
      await new Promise(resolve=>requestAnimationFrame(resolve));
      await Promise.allSettled(button.getAnimations().filter(animation=>animation instanceof CSSTransition).map(animation=>animation.finished));
      const sample=document.createElement('span');
      button.append(sample);
      sample.style.backgroundColor='color-mix(in srgb, var(--colorBrandBackground) 34%, var(--colorNeutralBackground2))';
      const wanted=getComputedStyle(sample).backgroundColor;
      sample.remove();
      return {wanted,actual:getComputedStyle(button).backgroundColor};
    });
    await owner.screenshot({path:'.local/devices-confirm.png'});
    assert.equal(tinted.actual,tinted.wanted,'disabled action must retain the accent tint');
    // Fluent hides the background subtree from assistive technology while modal.
    assert.equal(await cards.first().locator('button:disabled').evaluate(button=>getComputedStyle(button).backgroundColor),tinted.wanted);
    assert.equal(await owner.getByRole('dialog').getByRole('button',{name:'取消'}).evaluate(button=>getComputedStyle(button).backgroundColor),tinted.wanted);
  }finally{releaseLogout();}
  await visitor.waitForURL('**/login');
  await cards.nth(previous).waitFor({state:'detached'});
  await visitor.context().close();
  await owner.context().close();
  let desktop = firstDesktop;
  async function waitForWidth(measure: () => Promise<number | null>, expected: number, label: string): Promise<void> {
    let actual = Number.NaN;
    for (let attempt = 0; attempt < 100; attempt++) {
      actual = (await measure()) ?? Number.NaN;
      if (Math.abs(actual - expected) < 1) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error(label + ': expected ' + expected + 'px, measured ' + actual + 'px');
  }
  async function waitForNumber(measure: () => Promise<number>, done: (value: number) => boolean, label: string,
    budgetMs = 12_000): Promise<number> {
    const deadline = Date.now() + budgetMs;
    let value = Number.NaN;
    let attempts = 0;
    while (Date.now() < deadline) {
      value = await measure();
      attempts++;
      if (done(value)) return value;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    // The measured value and the budget go into the failure: no guessing, no waiting for
    // the whole suite timeout just to learn one number.
    throw new Error(label + ': settled at ' + value + ' after ' + attempts + ' samples in ' + budgetMs + 'ms');
  }
  mark('shared worker forwards sends and incoming messages to another tab');
  const sibling = await desktop.context().newPage();
  const originalConnections = socketStarts.get(sender.id);
  await sibling.goto(desktop.url());
  const siblingEditor = sibling.getByRole('textbox', { name: '输入消息' });
  await siblingEditor.fill('同一连接上的第二个标签');
  await sibling.getByRole('button', { name: '发送', exact: true }).click();
  for (const page of [desktop, mobile]) await page.getByLabel('消息历史')
    .getByText('同一连接上的第二个标签', { exact: true }).waitFor();
  assert.equal(socketStarts.get(sender.id), originalConnections);
  await firstDesktop.close();
  desktop = sibling;
  const survivor = await desktop.context().newPage();
  await survivor.goto(desktop.url());
  await survivor.getByLabel('消息历史').getByText('同一连接上的第二个标签', { exact: true }).waitFor();
  assert.equal(socketStarts.get(sender.id), originalConnections, 'closing or joining a tab keeps the physical connection');
  const verifyPlugins = await preparePlugins(survivor, {base,browser,sender,password,mark,upgradeHosted:fixture.upgradeHosted,
    disconnectPeer: () => mobile.context().close()});
  await survivor.close();
  mark('Web Locks fallback elects a new owner when the first tab closes');
  const fallback = await browser.newContext({ viewport: { width: 960, height: 780 }, reducedMotion: 'reduce' });
  try {
    await fallback.addInitScript(() => { Reflect.deleteProperty(globalThis, 'SharedWorker'); });
    const beforeFallback = socketStarts.get(sender.id) ?? 0;
    const leader = await fallback.newPage();
    await submitLogin(leader, sender.name, password);
    await leader.getByRole('button', { name: '稍后再说，先进入聊天' }).click();
    await leader.waitForURL('**/messages');
    await waitForNumber(async () => socketStarts.get(sender.id) ?? 0, value => value === beforeFallback + 1, 'fallback owner authenticates');
    const follower = await fallback.newPage();
    await follower.goto(desktop.url());
    await follower.getByRole('textbox', { name: '输入消息' }).waitFor();
    assert.equal(socketStarts.get(sender.id), beforeFallback + 1);
    await leader.close();
    await waitForNumber(async () => socketStarts.get(sender.id) ?? 0, value => value === beforeFallback + 2, 'fallback handoff opens exactly one socket');
    await follower.getByRole('textbox', { name: '输入消息' }).fill('移交后的实时消息');
    await follower.getByRole('button', { name: '发送', exact: true }).click();
    await mobile.getByLabel('消息历史').getByText('移交后的实时消息', { exact: true }).waitFor();
    await follower.getByRole('button', { name: '账户菜单' }).click();
    await follower.getByRole('menuitem', { name: '退出登录' }).click();
    await follower.getByRole('dialog', { name: '退出登录' }).getByRole('button', { name: '退出', exact: true }).click();
    await follower.waitForURL('**/login');
  } finally { await fallback.close(); }

  const paneWidth = async () => (await conversationsPane.boundingBox())?.width ?? null;
  const sidebarWidth = async () => (await sidebar.boundingBox())?.width ?? null;
  const fold = desktop.getByRole('button', { name: '展开侧栏' });
  const theme = desktop.getByRole('button', { name: '切换主题' });
  const conversationsPane = desktop.getByRole('region', { name: '会话列表' });
  const splitWidth = desktop.getByRole('separator', { name: '调整会话列表宽度' });
  const splitHeight = desktop.getByRole('separator', { name: '调整发送区域高度' });
  await fold.waitFor();
  const sidebar = desktop.getByRole('complementary', { name: '导航侧栏' });
  mark('layout');
  await waitForWidth(sidebarWidth, 62, 'collapsed navigation width');
  const navigationLinks = sidebar.getByRole('navigation', { name: '主导航' }).getByRole('link');
  const scale = await navigationLinks.evaluateAll(links => links.map(link => {
    const icon = link.querySelector('svg');
    if (!icon) return [];
    const { width, height } = icon.getBoundingClientRect();
    const font = parseFloat(getComputedStyle(link).fontSize);
    return [width / font, height / font];
  }));
  assert.equal(scale.length, 5);
  assert.ok(scale.every(size => size.length === 2 && size.every(value => Math.abs(value - 1.2) < 0.02)),
    `navigation icon ratios: ${JSON.stringify(scale)}`);
  assert.equal(await theme.isVisible(), false);
  await waitForWidth(paneWidth, 94, 'default conversation list width');
  for (let step = 0; step < 5; step++) await splitWidth.press('ArrowLeft');
  await waitForWidth(paneWidth, 60, 'minimum conversation list width');
  const widthHandle = (await splitWidth.boundingBox())!;
  const x = widthHandle.x + widthHandle.width / 2;
  const y = widthHandle.y + widthHandle.height / 2;
  await desktop.mouse.move(x, y);
  const initialRowRenders = await desktop.evaluate(() =>
    (window as unknown as { __closechatRowRenderState?: { renders: number } }).__closechatRowRenderState?.renders ?? -1);
  assert.ok(initialRowRenders > 0, 'row render probe must observe initially rendered rows');
  await desktop.evaluate(() => {
    const state = window as unknown as { __closechatRowRenderState?: { renders: number } };
    if (state.__closechatRowRenderState) state.__closechatRowRenderState.renders = 0;
  });
  await desktop.mouse.down();
  await desktop.mouse.move(x + 12, y + 80, { steps: 4 });
  assert.equal(await desktop.evaluate(() => document.body.style.cursor), 'ew-resize');
  await desktop.mouse.up();
  assert.equal(await desktop.evaluate(() => document.body.style.cursor), '');
  const rowRendersDuringDrag = await desktop.evaluate(() =>
    (window as unknown as { __closechatRowRenderState?: { renders: number } }).__closechatRowRenderState?.renders ?? -1);
  assert.equal(rowRendersDuringDrag, 0, 'dragging the conversation list must not re-render conversation or message rows');
  await splitHeight.press('ArrowUp');
  await fold.click();
  await theme.waitFor();
  await waitForWidth(sidebarWidth, 260, 'expanded navigation width');
  assert.equal(await conversationsPane.isVisible(), true);
  const layoutKey = 'closechat.ui-layout.v1';
  const storedLayout = await desktop.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), layoutKey);
  assert.deepEqual(storedLayout, { sidebarCollapsed: false, listWidth: 72, composerHeight: 148, settingsPaneWidth: 252 });
  await desktop.reload();
  await desktop.getByRole('button', { name: '折叠侧栏' }).waitFor();
  await splitHeight.waitFor();
  await waitForWidth(paneWidth, 72, 'restored conversation list width');
  assert.equal(await splitHeight.getAttribute('aria-valuenow'), '148');
  await desktop.getByRole('button', { name: '账户菜单' }).click();
  await desktop.getByRole('menuitem', { name: '退出登录' }).click();
  const signOut = desktop.getByRole('dialog', { name: '退出登录' });
  await signOut.getByRole('button', { name: '取消' }).click();
  await signOut.waitFor({ state: 'hidden' });
  await desktop.getByRole('button', { name: '折叠侧栏' }).click();
  assert.equal(await theme.isVisible(), false);
  assert.equal(await mobile.getByRole('button', { name: /展开侧栏|折叠侧栏/ }).isVisible(), false);
  const pageErrors: string[] = [];
  for (const page of [desktop, mobile]) page.on('pageerror', error => pageErrors.push(error.message));
  mark('transport secrecy');
  {
    // The list is the first place a plaintext preview or avatar could leak; check the raw JSON.
    const listResponse = desktop.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    mark('transport secrecy: list response listener armed');
    await desktop.reload();
    const listJson = await (await listResponse).text();
    assert.equal(listJson.includes('data:image'), false, 'conversation list must not carry avatar data URLs');
    const listed = (JSON.parse(listJson) as { data: { conversations: Array<{ last_message: Record<string, unknown> | null; peer_avatar: unknown }> } }).data.conversations;
    assert.ok(listed.length > 0);
    for (const row of listed) {
      if (row.last_message) {
        assert.equal('text' in row.last_message, false, 'preview text must be sealed on the wire');
        assert.equal(typeof row.last_message.ciphertext, 'string');
      }
      assert.equal(row.peer_avatar === null || typeof (row.peer_avatar as { ciphertext?: unknown }).ciphertext === 'string', true);
    }
    await desktop.getByRole('textbox', { name: '输入消息' }).waitFor();
  }
  mark('history');
  const [initialHistory] = await Promise.all([
    mobile.waitForResponse(response => new URL(response.url()).pathname.endsWith('/messages')),
    mobile.reload(),
  ]).catch(error => {
    mark('history reload failed: ' + JSON.stringify({ responses, pageErrors }));
    throw error;
  });
  assert.equal(initialHistory.status(), 200);
  const authorization = await initialHistory.request().headerValue('authorization');
  assert.ok(authorization);
  const history = initialHistory.url();
  const anchorRequest = new URL(history);
  anchorRequest.searchParams.set('around_seq', '128');
  const conversations = new URL(history);
  conversations.search = '';
  conversations.pathname = conversations.pathname.replace(/\/[^/]+\/messages$/, '');
  const overlapping = await Promise.all([history, anchorRequest.href, conversations.href]
    .map(url => fetch(url, { headers: { authorization } })));
  assert.deepEqual(overlapping.map(response => response.status), [200, 200, 200]);
  const [latestPage, anchoredPage] = await Promise.all(overlapping.slice(0, 2).map(async response =>
    await response.json() as { data: { messages: Array<{ seq: number }> } }));
  assert.equal(latestPage?.data.messages.length, 50);
  assert.ok(anchoredPage?.data.messages.some(message => message.seq === 128));
  assert.ok(await overlapping[2]!.json());
  const conditionalHistory = async (tags:string[]) => {
    const response = await fetch(history,{headers:{authorization,'x-closechat-history':['v1',...tags].join(',')}});
    assert.equal(response.status,200);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    return (await response.json() as {data:{messages:{seq:number;cache_tag:string;ciphertext:string}[];
      reuse?:{seq:number;tag:string}[];next_before:number}}).data;
  };
  const fresh = await conditionalHistory([]);
  assert.equal(fresh.messages.length,50);
  assert.ok(fresh.messages.every(row=>row.ciphertext && /^[\w-]{43}$/.test(row.cache_tag)));
  const validated = await conditionalHistory([...fresh.messages.slice(1).map(row=>row.cache_tag),'x'.repeat(43)]);
  assert.equal(validated.next_before,fresh.next_before);
  assert.deepEqual(validated.messages.map(row=>row.seq),[fresh.messages[0]!.seq]);
  assert.deepEqual(validated.reuse,fresh.messages.slice(1).map(row=>({seq:row.seq,tag:row.cache_tag})));

  const list = mobile.getByLabel('消息历史');
  // 跳转、翻页和测量都是异步提交的；断言等到稳定，稳定后仍然为空才算缺陷。
  async function assertViewport(label: string): Promise<void> {
    let last = { visible: false, rows: 0, scrollTop: 0, scrollHeight: 0 };
    for (let attempt = 0; attempt < 80; attempt++) {
      last = await list.evaluate(async list => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const view = list.getBoundingClientRect();
        const rows = Array.from(list.querySelectorAll('[data-seq]'));
        return {
          visible: rows.some(row => {
            const rect = row.getBoundingClientRect();
            return rect.bottom > view.top && rect.top < view.bottom;
          }),
          rows: rows.length,
          scrollTop: Math.round(list.scrollTop),
          scrollHeight: Math.round(list.scrollHeight),
        };
      });
      if (last.visible) { assert.deepEqual(pageErrors, []); return; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(label + ': viewport stayed empty — ' + JSON.stringify(last));
  }
  mark('latest history prepend preserves the viewport anchor');
  const oldest = latestPage!.data.messages[0]!.seq;
  const newest = latestPage!.data.messages.at(-1)!.seq;
  await list.locator('[data-seq="' + newest + '"]').waitFor();
  const olderRequests: string[] = [];
  let releaseOlder!: () => void;
  const readyToPrepend = new Promise<void>(resolve => { releaseOlder = resolve; });
  const olderHistory = (url: URL) => url.pathname === new URL(history).pathname && url.searchParams.has('before_seq');
  await mobile.route(olderHistory, async route => {
    olderRequests.push(new URL(route.request().url()).searchParams.get('before_seq')!);
    await readyToPrepend;
    await route.continue();
  });
  const offsetOf = (seq: number) => list.evaluate((element, sequence) => {
    const node = element.querySelector('[data-seq="' + sequence + '"]');
    return node ? node.getBoundingClientRect().top - element.getBoundingClientRect().top : Number.POSITIVE_INFINITY;
  }, seq);
  try {
    const nextPage = mobile.waitForResponse(response => new URL(response.url()).searchParams.get('before_seq') === String(oldest));
    await list.evaluate(element => { element.scrollTop = 0; });
    await waitForNumber(async () => olderRequests.length, count => count === 1, 'page two request starts at the top');
    const originalOffset = await offsetOf(oldest);
    assert.ok(Number.isFinite(originalOffset));
    await list.evaluate(element=>{
      element.dispatchEvent(new TouchEvent('touchstart'));
      element.dispatchEvent(new PointerEvent('pointercancel',{pointerType:'touch',bubbles:true}));
    });
    releaseOlder();
    assert.equal((await nextPage).status(), 200);
    await list.evaluate(async element=>{
      for(let i=0;i<12;i++){
        element.scrollTop=i%2?0:40;
        await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
      }
      if(element.getAttribute('aria-busy')!=='true')throw Error('page committed under finger');
      element.dispatchEvent(new TouchEvent('touchend'));
    });
    await list.and(mobile.locator('[aria-busy="false"]')).waitFor();
    // The virtual edge and date divider can be remeasured after the prepend.
    const settledOffset = await waitForNumber(() => offsetOf(oldest), offset => Math.abs(offset - originalOffset) <= 24,
      'page one anchor remains near its original viewport offset ' + originalOffset);
    await list.evaluate(element => { element.scrollTop -= 120; });
    await waitForNumber(() => offsetOf(oldest), offset => Math.abs(offset - settledOffset - 120) <= 24,
      'a small upward scroll enters page two beside the anchor');
    assert.deepEqual(olderRequests, [String(oldest)]);
  } finally {
    releaseOlder();
    await mobile.unroute(olderHistory);
  }
  await mobile.getByRole('button', { name: '回到最新消息' }).click();
  mark('quote jump');
  const quote = list.locator('[data-reply-to="128"]');
  await quote.getByText('远端引用锚点', { exact: true }).click();
  assert.equal(await mobile.getByRole('button', { name: '返回引用消息' }).count(), 0);
  await quote.getByRole('button', { name: '定位原消息' }).click();
  await list.getByText('远端引用锚点', { exact: true }).waitFor();
  await assertViewport('far quote leaves rows inside the viewport');
  mark('pagination');
  for (const [label, cursor] of [['加载更新的消息', 'after_seq'], ['加载更早的消息', 'before_seq']] as const) {
    const response = mobile.waitForResponse(result => new URL(result.url()).searchParams.has(cursor));
    if (cursor === 'after_seq') await mobile.getByRole('button', { name: label }).click();
    else await list.evaluate(list => { list.scrollTop = 0; });
    assert.equal((await response).status(), 200);
    await list.and(mobile.locator('[aria-busy="false"]')).waitFor();
    await assertViewport(label);
  }
  mark('rapid scroll');
  for (const fraction of [0.85, 0.2, 0.65, 0.1, 0.5]) {
    await list.evaluate((list, ratio) => { list.scrollTop = (list.scrollHeight - list.clientHeight) * ratio; }, fraction);
    await assertViewport('rapid scroll at ' + fraction);
    await list.evaluate(async root => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const pill = root.querySelector<HTMLElement>('[data-floating-time]')!;
      const top = root.getBoundingClientRect().top;
      const first = Array.from(root.querySelectorAll<HTMLElement>('[data-message-at]')).find(row => row.getBoundingClientRect().bottom > top);
      const next = Array.from(root.querySelectorAll<HTMLElement>('[data-separator]')).find(row => row.getBoundingClientRect().top > top + 12);
      const boundary = next?.getBoundingClientRect().top ?? Infinity;
      if (pill.hidden || getComputedStyle(pill).pointerEvents !== 'none') throw new Error('missing or interactive floating clock');
      if (Math.abs(pill.getBoundingClientRect().top - Math.min(top + 12, boundary - pill.offsetHeight - 4)) > 1)
        throw new Error('floating clock position');
      if (first && first.getBoundingClientRect().top < boundary && first.querySelector('time')?.textContent !== pill.textContent)
        throw new Error('floating clock does not match first visible message');
    });
  }
  // Native scrolling owns the position even when measured rows leave the DOM.
  // Parked 40 px above the newest row (inside the follow threshold) the viewport must stay put:
  // a finger or a fling still owns the scroller, so no content write may teleport it down.
  const parked = await list.evaluate(async node => {
    node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight - 40);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return Math.round(node.scrollHeight - node.scrollTop - node.clientHeight);
  });
  assert.ok(parked >= 36, 'a position 40 px above the newest row must not snap to the bottom: ' + parked);
  await assertViewport('parked near the newest row');
  // A virtual row can be replaced between Playwright resolving a collection and evaluating it.
  const { mounted, spaces, collapsed } = await list.evaluate(root => {
    const rows = root.querySelectorAll<HTMLElement>('[data-timeline-row], [data-history-space]');
    return {
      mounted: root.querySelectorAll('[data-seq]').length,
      spaces: root.querySelectorAll('[data-history-space]').length,
      collapsed: Array.from(rows).flatMap((row, index) => {
        const height = row.getBoundingClientRect().height;
        return height > 0 ? [] : [{ index, key: row.dataset.timelineRow ?? 'space', height }];
      }),
    };
  });
  assert.ok(mounted > 0 && mounted < 90, 'mounted rows should follow the viewport: ' + mounted);
  assert.ok(spaces > 0, 'distant history should retain its measured space');
  assert.deepEqual(collapsed, [], 'every mounted row and measured span has a positive height: ' + JSON.stringify(collapsed));
  mark('return to quote');
  await mobile.getByRole('button', { name: '返回引用消息' }).click();
  await list.getByText('第三页回复', { exact: true }).waitFor();
  await assertViewport('quote return leaves rows inside the viewport');
  const latest = mobile.getByRole('button', { name: '回到最新消息' });
  if (await latest.isVisible()) await latest.click();
  await latest.waitFor({ state: 'hidden' });
  await assertViewport('return to latest leaves rows inside the viewport');

  let resumePreview: () => void = () => undefined;
  const previewGate = new Promise<void>(resolve => { resumePreview = resolve; });
  let relayedPreviews = 0;
  await mobile.route('**/api/v1/media/*/preview', async route => { relayedPreviews++; await previewGate; await route.continue(); });
  await mobile.route(url => url.searchParams.has('X-Amz-Signature') && url.pathname.endsWith('/preview.enc'),
    async route => { await previewGate; await route.abort(); });
  const desktopList = desktop.getByLabel('消息历史');
  async function assertDesktopActions(text: string, own: boolean) {
    const row = desktopList.locator('[data-seq]').filter({ has: desktop.getByText(text, { exact: true }) });
    await row.getByText(text, { exact: true }).hover();
    const menu = row.getByRole('button', { name: '更多消息操作' });
    await waitForNumber(() => menu.evaluate(button => Number(getComputedStyle(button.parentElement!).opacity)),
      opacity => opacity === 1, 'desktop actions appear over ' + text);
    const time = await row.locator('time.closechat-message-stamp').boundingBox();
    const actions = await menu.boundingBox();
    assert.ok(time && actions && (own ? time.x >= actions.x + actions.width : time.x + time.width <= actions.x),
      'desktop timestamp order for ' + text + ': ' + JSON.stringify({ time, actions }));
    await desktop.mouse.move(0, 0);
    await waitForNumber(() => menu.evaluate(button => Number(getComputedStyle(button.parentElement!).opacity)),
      opacity => opacity === 0, 'desktop actions hide when leaving ' + text);
    const idleTime = await row.locator('time.closechat-message-stamp').boundingBox();
    assert.ok(idleTime && Math.abs(idleTime.x - time.x) <= 1, 'hiding the actions does not shift the time');
  }
  const editor = desktop.getByRole('textbox', { name: '输入消息' });
  const split = desktop.getByRole('separator', { name: '调整发送区域高度' });
  const originalPane = await desktop.locator('[data-chat-composer]').boundingBox();
  const handle = await split.boundingBox();
  assert.ok(originalPane && handle);
  await desktop.mouse.move(handle.x + handle.width / 2, handle.y + 4);
  await desktop.mouse.down();
  await desktop.mouse.move(handle.x + handle.width / 2, handle.y - 72, { steps: 6 });
  await desktop.mouse.up();
  await waitForNumber(async () => (await desktop.locator('[data-chat-composer]').boundingBox())?.height ?? 0,
    height => height > originalPane.height + 60, 'divider drag grows the whole composer');
  const sendBox = await desktop.getByRole('button', { name: '发送', exact: true }).boundingBox();
  const editorBox = await editor.boundingBox();
  assert.ok(sendBox && editorBox && sendBox.x >= editorBox.x + editorBox.width,
    'send button stays right of the editor column');
  assert.equal(await mobile.getByRole('separator', { name: '调整发送区域高度' }).isVisible(), false);
  // 移动端不显示精确时间，但必须保留它的盒子：气泡区高度不能因为隐藏文字而变矮。
  const mobileStamp = mobile.getByLabel('消息历史').locator('time.closechat-message-stamp').first();
  const mobileStampBox = await mobileStamp.boundingBox();
  const mobileStampStyle = await mobileStamp.evaluate(node => {
    const style = getComputedStyle(node);
    return { visibility: style.visibility, display: style.display };
  });
  assert.ok(mobileStampBox && mobileStampBox.height > 0 && mobileStampBox.width > 0,
    'mobile keeps the stamp box: ' + JSON.stringify(mobileStampBox));
  assert.notEqual(mobileStampStyle.display, 'none', 'mobile must not remove the stamp from layout');
  assert.equal(mobileStampStyle.visibility, 'hidden', 'mobile hides the stamp text only');

  await editor.fill('浏览器图文夹具');
  await editor.press('Home');
  const endpoint = process.env.CLOSECHAT_TEST_S3_ENDPOINT;
  mark('image failure: draft and transport');
  const initPath = EP.media.uploadInit(conversationId);
  const relayPath = EP.media.upload(conversationId);
  const abortUpload = (url: URL) => url.origin === base && (url.pathname === initPath || url.pathname === relayPath);
  const injected = new Set<string>();
  const sendButton = desktop.getByRole('button', { name: '发送', exact: true });
  const failedRow = desktop.locator('[data-row-key^="local:"]').filter({ has: desktop.getByText('浏览器图文夹具', { exact: true }) });
  const retryFailed = failedRow.getByRole('button', { name: '发送失败，点击重试' });
  await desktop.bringToFront();
  await desktop.context().route(abortUpload, route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const stage = new URL(route.request().url()).pathname === initPath ? 'init' : 'relay';
    injected.add(stage);
    mark('image failure: blocked ' + stage);
    return route.abort('failed');
  });
  try {
    await desktop.locator('input[type=file]').setInputFiles({ name: 'wide.png', mimeType: 'image/png', buffer: fixture.image });
    await editor.locator('[data-draft-image] img').evaluate(async image => (image as HTMLImageElement).decode());
    await waitForNumber(async () => Number(await sendButton.isEnabled()), value => value === 1, 'send button enables after attaching an image');
    // The toaster subtree is replaced about 50 ms after dispatch, so polling its DOM races the
    // notification. Read the title at dispatch time: it is the exact text the reader is shown,
    // and the probe still fails if the client stops reporting the failure.
    await desktop.evaluate(() => {
      const store = window as unknown as { __toastTitle?: string | undefined };
      document.addEventListener('fui-toast-show', () => {
        const until = performance.now() + 2000;
        const read = () => {
          const title = document.querySelector('.fui-ToastTitle');
          if (title && title.textContent) { store.__toastTitle = title.textContent; return; }
          if (performance.now() < until) requestAnimationFrame(read);
        };
        requestAnimationFrame(read);
      });
    });
    await sendButton.click();
    await waitForNumber(
      async () => Number(await desktop.evaluate(() => (window as unknown as { __toastTitle?: string }).__toastTitle === '图片发送失败')),
      value => value === 1, 'failure toast reports 图片发送失败');
    await retryFailed.waitFor();
    assert.deepEqual([...injected], ['init'], 'failed initialization must never relay plaintext');
    mark('image failure: toast title and retry visible');
  } finally {
    await desktop.context().unroute(abortUpload);
  }
  const puts: Array<{ variant: string; status: number }> = [];
  let fallbackRequests = 0;
  const onUploadResponse = (response: import('playwright').Response) => {
    const url = new URL(response.url());
    const method = response.request().method();
    if (endpoint && url.origin === endpoint && method === 'PUT') {
      puts.push({ variant: url.pathname.split('/').at(-1)!, status: response.status() });
    }
    if (url.origin === base && method === 'POST' && /^\/api\/v1\/media\/uploads\/[^/]+$/u.test(url.pathname)) fallbackRequests++;
  };
  desktop.on('response', onUploadResponse);
  const init = desktop.waitForResponse(response => new URL(response.url()).pathname.endsWith('/init')
    && response.request().method() === 'POST');
  // 失败后的重试入口就在气泡上，输入区已经让给下一条消息。
  await retryFailed.click();
  assert.equal((await init).status(), 201, 'media initialization must succeed');
  const photoRow = (page: Page) => page.locator('[data-seq]:has([data-media-preview])').filter({ has: page.getByText('浏览器图文夹具', { exact: true }) });
  const incomingPhoto = photoRow(mobile);
  mark('image upload');
  const caption = incomingPhoto.getByText('浏览器图文夹具', { exact: true });
  await incomingPhoto.locator('[data-media-preview]').waitFor();
  desktop.off('response', onUploadResponse);
  assert.equal(fallbackRequests, 0, 'the successful send must not use the fallback upload route');
  if (endpoint) assert.deepEqual(puts.sort((a, b) => a.variant.localeCompare(b.variant)), [
    { variant: 'original.enc', status: 200 }, { variant: 'preview.enc', status: 200 },
  ]);
  const frame = incomingPhoto.locator('[data-media-preview]');
  const before = await frame.boundingBox();
  assert.ok(before && before.width > 120 && before.height < 220);
  resumePreview();
  await frame.getByRole('button', { name: '查看大图', exact: true }).waitFor();
  await frame.locator('img').evaluate(image => (image as HTMLImageElement).decode());
  assert.ok(relayedPreviews > 0, 'preview falls back to ciphertext relay');
  const after = await frame.boundingBox();
  assert.deepEqual([after?.width, after?.height], [before.width, before.height]);
  const photo = frame.locator('img');
  const previewNode = await photo.elementHandle();
  const previewUrl = await photo.getAttribute('src');
  assert.ok(previewNode && previewUrl);
  async function longPress(target: typeof photo, point?: { x: number; y: number }) {
    const rect = await target.boundingBox();
    assert.ok(rect);
    const pointer = { pointerType: 'touch', isPrimary: true, button: 0, pointerId: 9,
      clientX: point?.x ?? rect.x + rect.width / 2, clientY: point?.y ?? rect.y + rect.height / 2 };
    await target.dispatchEvent('pointerdown', pointer);
    const page = target.page();
    await page.getByRole('menuitem', { name: '选择消息', exact: true }).waitFor();
    await target.dispatchEvent('pointerup', pointer);
    await target.dispatchEvent('click', { ...pointer, detail: 1 });
    await page.getByRole('menuitem', { name: '选择消息', exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(await page.locator('[data-selection-bar]').count(), 0, 'long press opens actions before selection');
    assert.equal(await page.getByRole('dialog', { name: '聊天图片' }).count(), 0, 'release does not open the image');
  }
  await longPress(photo);
  await mobile.getByRole('menuitem', { name: '选择消息', exact: true }).click();
  await mobile.locator('[data-selection-bar]').waitFor();
  assert.equal(await incomingPhoto.getAttribute('aria-checked'), 'true');
  assert.ok(await previewNode.evaluate((img, url) => img.isConnected && img.getAttribute('src') === url &&
    (img as HTMLImageElement).naturalWidth > 0 && img.getBoundingClientRect().width > 0, previewUrl),
    'selection keeps the decoded preview and object URL');
  const selectedPhoto = await photo.boundingBox();
  assert.ok(selectedPhoto);
  await mobile.mouse.click(selectedPhoto.x + selectedPhoto.width / 2, selectedPhoto.y + selectedPhoto.height / 2);
  await mobile.locator('[data-selection-bar]').waitFor({ state: 'detached' });
  assert.equal(await mobile.getByRole('dialog', { name: '聊天图片' }).count(), 0);
  assert.equal(await photo.getAttribute('src'), previewUrl);
  const mousePhoto = await photo.boundingBox();
  assert.ok(mousePhoto);
  await mobile.mouse.move(mousePhoto.x + mousePhoto.width / 2, mousePhoto.y + mousePhoto.height / 2);
  await mobile.mouse.down();
  await mobile.getByRole('menuitem', { name: '选择消息', exact: true }).waitFor();
  await mobile.mouse.up();
  await mobile.getByRole('menuitem', { name: '选择消息', exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await mobile.getByRole('dialog', { name: '聊天图片' }).count(), 0, 'mouse long-press release does not open the image');
  assert.equal(await mobile.locator('[data-selection-bar]').count(), 0, 'mouse long-press release does not start selection');
  await mobile.keyboard.press('Escape');
  await mobile.getByRole('menuitem', { name: '选择消息', exact: true }).waitFor({ state: 'detached' });
  await previewNode.dispose();
  let directOriginals = 0;
  let relayOriginals = 0;
  const countOriginals = (response: import('playwright').Response) => {
    const url = new URL(response.url());
    if (response.request().method() !== 'GET' || response.status() !== 200) return;
    if (url.origin === endpoint && url.pathname.endsWith('/original.enc')) directOriginals++;
    if (url.origin === base && url.pathname.endsWith('/original')) relayOriginals++;
  };
  mobile.on('response', countOriginals);
  await photo.click();
  await mobile.getByRole('dialog', { name: '聊天图片' }).waitFor();
  assert.equal(await mobile.getByRole('menuitem', { name: '查看大图' }).count(), 0);
  mark('桌面输入焦点专项');
  const focusEditor = desktop.getByRole('textbox', { name: '输入消息' });
  await focusEditor.click();
  await focusEditor.fill('发送专项消息');
  assert.equal(await focusEditor.evaluate(editor => document.activeElement === editor), true,
    'desktop editor keeps focus while typing');
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  assert.equal(await focusEditor.evaluate(editor => document.activeElement === editor), true,
    'sending must not take focus away from the desktop editor');
  mark('桌面输入焦点通过');

  mark('发送行原地升级专项');
  const pendingRow = desktop.locator('[data-row-key^="local:"]').filter({ hasText: '发送专项消息' });
  await pendingRow.waitFor();
  const pendingNode = await pendingRow.elementHandle();
  await desktop.locator('[data-send-state="sent"]').filter({ hasText: '发送专项消息' }).first().waitFor();
  const sameNode = await desktop.evaluate((node) => {
    const rows = Array.from(document.querySelectorAll('[data-row-key]')).filter(row => row.textContent?.includes('发送专项消息'));
    return rows.length === 1 && rows[0] === node;
  }, pendingNode!);
  assert.equal(sameNode, true, 'the optimistic row must be updated in place, not unmounted and reinserted');
  assert.equal(await desktop.locator('[data-row-key]').filter({ hasText: '发送专项消息' }).count(), 1,
    'one send produces exactly one row');
  mark('发送行原地升级通过');

  mark('发送后滚动到底部专项');
  await waitForNumber(async () => desktop.getByLabel('消息历史').evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight),
    remaining => remaining <= 2, 'timeline follows the sent message to the bottom');
  mark('发送后滚动到底部通过');

  mark('引用消息焦点专项');
  const replyRow = desktop.locator('[data-seq]').filter({ has: desktop.getByText('发送专项消息', { exact: true }) });
  // 两次都从失焦开始，确认同一条引用也能重新进入编辑。
  await focusEditor.evaluate(editor => (editor as HTMLElement).blur());
  assert.equal(await focusEditor.evaluate(editor => document.activeElement === editor), false,
    'editor must lose focus before the reply test');
  await replyRow.hover();
  await replyRow.getByRole('button', { name: '回复', exact: true }).click();
  await desktop.getByRole('button', { name: '取消回复' }).waitFor();
  const preview = desktop.locator('[data-input-pill] [data-composer-reply]');
  await preview.locator('time').waitFor();
  await waitForNumber(() => preview.evaluate(el => el.getBoundingClientRect().bottom -
    el.closest('[data-input-pill]')!.querySelector('[contenteditable]')!.getBoundingClientRect().top),
    delta => delta <= 1, '回复摘要和可编辑区不得相互覆盖');
  assert.equal(await focusEditor.evaluate(editor => document.activeElement === editor), true,
    'desktop reply must focus the editor');
  await focusEditor.evaluate(editor => (editor as HTMLElement).blur());
  await replyRow.getByRole('button', { name: '回复', exact: true }).click();
  assert.equal(await focusEditor.evaluate(editor => document.activeElement === editor), true,
    'repeating the same reply must focus the editor');
  // 同 QQ：引用着消息时，在最开头退格取消引用，不删正文、焦点不动。
  await focusEditor.press('Backspace');
  await waitForNumber(() => desktop.getByRole('button', { name: '取消回复' }).count(),
    count => count === 0, 'backspace at the start of the draft must cancel the quote');
  assert.equal(await focusEditor.evaluate(editor => document.activeElement === editor), true,
    'cancelling the quote must leave focus in the composer');
  // 非开头退格只删字；移到开头再退格才取消引用，正文保留。
  await replyRow.getByRole('button', { name: '回复', exact: true }).click();
  await focusEditor.fill('草稿');
  await focusEditor.press('Backspace');
  assert.equal((await focusEditor.textContent()) ?? '', '草');
  assert.equal(await desktop.getByRole('button', { name: '取消回复' }).count(), 1,
    'backspace before the text must not cancel the quote');
  await focusEditor.press('Home');
  await focusEditor.press('Backspace');
  await waitForNumber(() => desktop.getByRole('button', { name: '取消回复' }).count(),
    count => count === 0, 'backspace at the start of a non-empty draft must cancel the quote');
  assert.equal((await focusEditor.textContent()) ?? '', '草', 'cancelling the quote must keep the draft text');
  // 在开头连续引用同一条，直接输入应保留原插入点。
  await focusEditor.press('Home');
  await replyRow.getByRole('button', { name: '回复', exact: true }).click();
  await replyRow.getByRole('button', { name: '回复', exact: true }).click();
  await waitForNumber(() => focusEditor.evaluate(editor => {
    const selection = window.getSelection();
    if (document.activeElement !== editor || !selection?.rangeCount || !selection.isCollapsed) return -1;
    const range = selection.getRangeAt(0);
    const beforeCaret = range.cloneRange();
    beforeCaret.selectNodeContents(editor);
    beforeCaret.setEnd(range.endContainer, range.endOffset);
    return beforeCaret.toString().length;
  }), length => length === 0, 'desktop reply must preserve the insertion point');
  await desktop.keyboard.insertText('前');
  assert.equal((await focusEditor.textContent()) ?? '', '前草',
    'typing after reply must retain the original caret');
  await desktop.getByRole('button', { name: '取消回复' }).click();
  await focusEditor.fill('');
  mark('引用消息焦点通过');

  mark('发送方式下拉专项');
  const sendMode = desktop.getByRole('button', { name: '发送方式' });
  const ctrlEnter = desktop.getByRole('menuitemradio', { name: '按 Ctrl+Enter 发送', exact: true });
  await sendMode.click();
  await ctrlEnter.click();
  await ctrlEnter.waitFor({ state: 'detached' });
  await focusEditor.fill('组合键消息');
  await focusEditor.press('Enter');
  assert.equal(await desktop.locator('[data-row-key]').filter({ hasText: '组合键消息' }).count(), 0,
    'Enter must break the line instead of sending in Ctrl+Enter mode');
  assert.equal(((await focusEditor.textContent()) ?? '').includes('组合键消息'), true,
    'draft must remain after Enter in Ctrl+Enter mode');
  await desktop.keyboard.press('Control+Enter');
  await desktop.locator('[data-send-state="sent"]').filter({ hasText: '组合键消息' }).first().waitFor();
  // 恢复默认发送方式，避免影响后续步骤。
  await sendMode.click();
  const enter = desktop.getByRole('menuitemradio', { name: '按 Enter 发送', exact: true });
  await enter.click();
  // 下一步按坐标点击的空白就在菜单下方，等浮层退出再单独验证输入区。
  await enter.waitFor({ state: 'detached' });
  mark('发送方式下拉通过');

  mark('输入区空白点击专项');
  await focusEditor.evaluate(editor => (editor as HTMLElement).blur());
  const sendForBlankClick = await desktop.getByRole('button', { name: '发送', exact: true }).boundingBox();
  assert.ok(sendForBlankClick, 'send button must be visible before the blank-click test');
  await desktop.mouse.click(sendForBlankClick.x + sendForBlankClick.width / 2, sendForBlankClick.y - 12);
  await waitForNumber(() => focusEditor.evaluate(editor => document.activeElement === editor ? 1 : 0),
    value => value === 1, 'clicking the empty area above the send button must focus the composer');
  mark('输入区空白点击通过');

  mark('viewer');
  const viewer = mobile.getByRole('dialog', { name: '聊天图片' });
  const full = viewer.getByAltText('聊天图片大图');
  await full.evaluate(image => (image as HTMLImageElement).decode());
  const originalWidth = await full.evaluate(image => (image as HTMLImageElement).naturalWidth);
  if (endpoint) {
    assert.ok(directOriginals > 0, 'full-size image uses the storage GET');
    assert.equal(relayOriginals, 0, 'successful direct GET must not use relay');
  }
  mobile.off('response', countOriginals);
  const size = async () => {
    const box = await full.boundingBox();
    return box ? { width: box.width, height: box.height } : { width: 0, height: 0 };
  };
  // 加载完成与状态提交都是异步的；先等尺寸连续两次采样不变，再读取。
  const settled = async () => {
    let previous = await size();
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const current = await size();
      if (Math.abs(current.width - previous.width) < 0.5 && Math.abs(current.height - previous.height) < 0.5) return current;
      previous = current;
    }
    return previous;
  };
  const fitted = await settled();
  // 缩放不改比例，只能以宽度变化为判据。
  await viewer.getByRole('button', { name: '放大', exact: true }).click();
  await waitForNumber(async () => (await size()).width,
    width => width > fitted.width + 1, 'zoom grows the image');
  const zoomed = await settled();
  assert.ok(zoomed.height > 0 && Math.abs(zoomed.width / zoomed.height - 8) < 0.05,
    'zoomed size ' + zoomed.width + 'x' + zoomed.height);
  await viewer.getByRole('button', { name: '恢复适屏' }).click();
  await waitForNumber(async () => (await size()).width,
    width => Math.abs(width - fitted.width) < 2, 'reset restores the fitted width');
  await mobile.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  for (const width of [320, 600, 960, 390]) {
    await mobile.setViewportSize({ width, height: 780 });
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  }
  const own = photoRow(desktop);
  mark('desktop action order for sent messages');
  await assertDesktopActions('浏览器图文夹具', true);
  mark('encrypted quote, cached preview and live recall');
  const photoSeq = await own.getAttribute('data-seq');
  assert.ok(photoSeq);
  const quoteSelector = '[data-reply-to="' + photoSeq + '"]';
  const quoted = list.locator(quoteSelector);
  await own.hover();
  await own.getByRole('button', { name: '回复', exact: true }).click();
  await preview.filter({ hasText: '浏览器图文夹具' }).waitFor();
  await editor.fill('图文回复专项');
  await editor.press('Enter');
  const sentReply = desktopList.locator('[data-send-state="sent"]').filter({ hasText: '图文回复专项' });
  await sentReply.waitFor();
  await sentReply.locator(quoteSelector).waitFor();
  await list.getByText('图文回复专项', { exact: true }).waitFor();
  // 查看大图期间仍会收到消息。引用框可以在屏外，预览只在接近视口时加载。
  await quoted.locator('[data-reply-image]').scrollIntoViewIfNeeded();
  await quoted.getByAltText('引用图片').evaluate(image => (image as HTMLImageElement).decode());
  await quoted.getByText('浏览器图文夹具', { exact: true }).waitFor();
  await quoted.getByRole('button', { name: '查看引用图片' }).click();
  await full.evaluate(image => (image as HTMLImageElement).decode());
  assert.equal(await full.evaluate(image => (image as HTMLImageElement).naturalWidth), originalWidth);
  await own.getByText('浏览器图文夹具', { exact: true }).hover();
  await own.getByRole('button', { name: '更多消息操作' }).click();
  await desktop.getByRole('menuitem', { name: '撤回' }).click();
  await caption.waitFor({ state: 'detached' });
  await list.getByText(/撤回了一条消息$/u).last().waitFor();
  await viewer.waitFor({ state: 'detached' });
  for (const target of [quoted, desktopList.locator('[data-reply-to="' + photoSeq + '"]')]) {
    await target.getByText('原消息已撤回', { exact: true }).waitFor();
    assert.equal(await target.textContent(), '原消息已撤回');
    assert.equal(await target.locator('button, img, time').count(), 0);
  }
  await mobile.setViewportSize({ width: 320, height: 780 });
  const mobileInput = mobile.getByRole('textbox', { name: '输入消息' });
  const mobileSend = mobile.getByRole('button', { name: '发送', exact: true });
  const mobileUpload = mobile.getByRole('button', { name: '选择图片' });
  const alignment = async () => {
    const [line, left, right] = await Promise.all([mobileInput.boundingBox(), mobileUpload.boundingBox(), mobileSend.boundingBox()]);
    return line && left && right ? Math.max(Math.abs(line.y - left.y), Math.abs(line.y - right.y)) : Number.NaN;
  };
  await waitForNumber(alignment, gap => gap <= 1, 'single-line composer keeps all three controls level');
  mark('mobile WebP fallback and upload renewal after a single 401 without page reload');
  await mobile.evaluate(() => {
    const original = OffscreenCanvas.prototype.convertToBlob;
    Object.defineProperty(window, '__restoreExport', { configurable: true, value: () => {
      OffscreenCanvas.prototype.convertToBlob = original;
      Reflect.deleteProperty(window, '__restoreExport');
    }});
    OffscreenCanvas.prototype.convertToBlob = function (options) {
      return original.call(this, options?.type === 'image/webp' ? {type:'image/png'} : options);
    };
  });
  let fallbackLoaded = false;
  const trackEncoder = (response: {url(): string; ok(): boolean}) => {
    if (/\/webp_enc-[^/]+\.wasm$/.test(response.url()) && response.ok()) fallbackLoaded = true;
  };
  mobile.context().on('response', trackEncoder);
  let expiredUpload=0;
  await mobile.route(url=>url.pathname===initPath,async route=>{
    expiredUpload++;
    await route.fulfill({status:401,json:{code:'auth_required',message:'expired'}});
  },{times:1});
  await mobile.locator('input[type=file]').setInputFiles({ name: 'phone.png', mimeType: 'image/png', buffer: fixture.image });
  async function assertDraftCrop(preview: ReturnType<Page['getByAltText']>) {
    let last = { ratio: 0, fit: '', position: '' };
    for (let attempt = 0; attempt < 60; attempt++) {
      last = await preview.evaluate(async image => {
        await (image as HTMLImageElement).decode();
        const bounds = image.getBoundingClientRect();
        const style = getComputedStyle(image);
        return { ratio: bounds.width / bounds.height, fit: style.objectFit, position: style.objectPosition };
      });
      if (Math.abs(last.ratio - 7 / 2) < 0.025) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(last.fit, 'cover');
    assert.equal(last.position, '50% 50%');
    assert.ok(Math.abs(last.ratio - 7 / 2) < 0.025, 'draft preview ratio ' + last.ratio);
  }
  await assertDraftCrop(mobile.getByLabel('待发送图片').getByAltText('phone.png'));
  assert.equal(await mobileInput.locator('img').count(), 0);
  assert.ok(await mobileUpload.isEnabled() && await mobileUpload.isVisible());
  await mobile.locator('input[type=file]').setInputFiles({ name: 'append.png', mimeType: 'image/png', buffer: fixture.image });
  await mobileInput.focus();
  await mobile.getByRole('button', { name: '移除第 2 张图片' }).click();
  assert.ok(await mobileInput.evaluate(el => el === document.activeElement), 'removing a photo stole focus');
  await mobileInput.fill('移动端文字在前');
  await mobileSend.click();
  const mobileMixed = desktop.locator('[data-seq]').filter({ has: desktop.getByText('移动端文字在前', { exact: true }) });
  await mobileMixed.locator('[data-media-preview]').waitFor();
  mobile.context().off('response', trackEncoder);
  assert.ok(fallbackLoaded, 'the distributed WebP encoder must be loadable');
  await mobile.evaluate(() => Reflect.get(window, '__restoreExport')());
  assert.equal(expiredUpload,1);
  const imageSeq=Number(await mobileMixed.getAttribute('data-seq'));
  assert.ok(imageSeq>0);
  mark('desktop action order for received messages');
  await assertDesktopActions('移动端文字在前', false);
  assert.deepEqual(await mobileMixed.getByText('移动端文字在前').evaluate(text => text.nextElementSibling?.hasAttribute('data-media-preview')), true);
  // Playwright cannot set clipboardData on a synthetic paste event, so build the event in the page.
  mark('desktop paste');
  const pasteImage = async () => {
    await editor.evaluate((node, base64) => {
      const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], 'clipboard.png', { type: 'image/png' }));
      node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, fixture.image.toString('base64'));
  };
  await editor.fill('图前');
  await editor.press('End');
  await pasteImage();
  await assertDraftCrop(editor.getByAltText('clipboard.png'));
  await editor.press('Backspace');
  assert.equal(await editor.locator('[data-draft-image]').count(), 0);
  await pasteImage();
  await desktop.keyboard.insertText('图间');
  await pasteImage();
  await desktop.keyboard.insertText('图后');
  assert.equal(await editor.locator('[data-draft-image]').count(), 2);
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  const ordered = mobile.locator('[data-seq]').filter({ has: mobile.getByText('图后', { exact: true }) });
  await ordered.getByText('图后', { exact: true }).waitFor();
  assert.deepEqual(await ordered.locator('[data-media-preview]').count(), 2);
  const order = await ordered.getByText('图后', { exact: true }).evaluate(node => {
    const bubble = node.closest('[aria-haspopup="menu"]')!;
    return Array.from(bubble.childNodes).map(child => child instanceof HTMLElement && child.hasAttribute('data-media-preview') ? '图片' : child.textContent);
  });
  assert.deepEqual(order, ['图前', '图片', '图间', '图片', '图后']);
  await ordered.getByText('图后', { exact: true }).click();
  await mobile.getByRole('menuitem', { name: '回复' }).waitFor();
  assert.equal(await mobile.getByRole('menuitem', { name: '撤回' }).count(), 0);
  await mobile.keyboard.press('Escape');

  mark('lone image bubble');
  await editor.click();
  await pasteImage();
  await editor.locator('[data-draft-image]').waitFor();
  await waitForNumber(async () => Number(await sendButton.isEnabled()), value => value === 1, 'send enables for a lone pasted image');
  const imageRows = desktop.locator('[data-row-key]').filter({ has: desktop.locator('[data-media-preview]') });
  const imageRowsBefore = await imageRows.count();
  await sendButton.click();
  await waitForNumber(() => imageRows.count(), count => count === imageRowsBefore + 1, 'lone image message is appended');
  const bareRow = imageRows.last();
  assert.equal(await bareRow.locator('[data-media-preview]').count(), 1, 'the lone image message has exactly one image');
  const bareBubble = bareRow.locator('div[aria-haspopup="menu"]');
  await waitForNumber(() => bareBubble.evaluate(node => getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)' ? 1 : 0),
    value => value === 1, 'lone image message renders without a bubble background');
  assert.equal(await bareBubble.evaluate(node => getComputedStyle(node).paddingLeft), '0px',
    'lone image message has no bubble padding on desktop');
  assert.notEqual(await ordered.locator('div[aria-haspopup="menu"]').evaluate(node => getComputedStyle(node).backgroundColor),
    'rgba(0, 0, 0, 0)', 'multi-image message keeps its bubble');

  mark('middle recall');
  // 撤回中间那条：提示必须落在原气泡的位置，两侧都看得到。
  for (const text of ['中间消息前', '中间消息', '中间消息后']) {
    await desktop.getByRole('textbox', { name: '输入消息' }).fill(text);
    await desktop.getByRole('button', { name: '发送', exact: true }).click();
    await desktopList.getByText(text, { exact: true }).waitFor();
  }
  await list.getByText('中间消息后', { exact: true }).waitFor();
  const rowTop=async (row:typeof list)=>row.evaluate(async node=>{
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    return node.getBoundingClientRect().top;
  });
  const afterRecall=list.getByText('中间消息后',{exact:true});
  await afterRecall.evaluate(node=>node.scrollIntoView({block:'center'}));
  const recallBasis=await rowTop(afterRecall);
  const middleRow = desktop.locator('[data-seq]').filter({ has: desktop.getByText('中间消息', { exact: true }) });
  const middleSeq = await middleRow.getAttribute('data-seq');
  assert.ok(middleSeq);
  await desktop.setViewportSize({ width: 390, height: 780 });
  await middleRow.getByText('中间消息', { exact: true }).click();
  assert.equal(await middleRow.getByRole('button', { name: '更多消息操作' }).isVisible(), false);
  await desktop.getByRole('menuitem', { name: '撤回' }).click();
  await desktop.setViewportSize({ width: 960, height: 780 });
  for (const page of [desktop, mobile]) {
    await page.locator('[data-seq="' + middleSeq + '"]').getByText(/撤回了一条消息$/u).waitFor();
  }

  const rowTexts = async (page: Page): Promise<string[]> =>
    page.getByLabel('消息历史').locator('[data-seq]').allTextContents();
  const placed = async (label: string, page: Page): Promise<void> => {
    const texts = await rowTexts(page);
    const before = texts.findIndex(text => text.includes('中间消息前'));
    // 图片那条撤回提示更早，只在锚点之后找这一条。
    const line = texts.findIndex((text, index) => index > before && text.includes('撤回了一条消息'));
    const after = texts.findIndex(text => text.includes('中间消息后'));
    assert.ok(before >= 0, label + ' keeps the earlier message');
    assert.equal(line, before + 1, label + ' shows the recall line where the bubble was');
    assert.equal(after, line + 1, label + ' keeps the later message after the line');
  };
  await placed('desktop', desktop);
  await placed('mobile', mobile);
  assert.ok(Math.abs(await rowTop(afterRecall)-recallBasis)<=1,'recall moved the following row');

  // 刷新走的是 HTTP 历史而不是实时帧，锚点必须同样把提示放回原位。
  mark('reload');
  await mobile.reload();
  await mobile.getByRole('textbox', { name: '输入消息' }).waitFor();
  await list.getByText('中间消息后', { exact: true }).waitFor();
  await placed('mobile after reload', mobile);

  // 向上滚动后底部快捷入口出现，回到最新消息后消失。
  await list.evaluate(node => { node.scrollTop = Math.max(0, node.scrollTop - 320); });
  await mobile.getByRole('button', { name: '回到最新消息' }).waitFor();
  await mobile.getByRole('button', { name: '回到最新消息' }).click();
  await mobile.getByRole('button', { name: '回到最新消息' }).waitFor({ state: 'hidden' });

  mark('footer');
  mark('unread badges');
  await mobile.bringToFront();
  await waitForNumber(async () => (await store.conversationFor(receiver.id, conversationId))?.unread ?? -1,
    n => n === 0, 'following the latest page clears the accumulated account badge');
  await mobile.setViewportSize({ width: 320, height: 780 });
  await mobile.getByRole('button', { name: '返回' }).click();
  // The list is always mounted; wait for the chat panel itself to go away, otherwise a
  // message sent in this window is read by the still-mounted timeline and never counts.
  await mobile.getByRole('textbox', { name: '输入消息' }).waitFor({ state: 'detached' });
  await mobile.getByRole('region', { name: '会话列表' }).waitFor();
  await mobile.setViewportSize({ width: 960, height: 780 });
  // The persisted 72 px desktop rail intentionally hides the preview. Verify it in the full list.
  await mobile.setViewportSize({ width: 390, height: 780 });
  // Legacy sends enter storage with no live push. The list and the tail must recover through HTTP.
  for (let index = 1; index <= 39; index++) await append('offline-read-' + index, '离线来信 ' + index);
  const listRefresh = mobile.waitForResponse(response =>
    new URL(response.url()).pathname === EP.conversations.list && response.request().method() === 'GET');
  await mobile.evaluate(() => window.dispatchEvent(new Event('online')));
  const refreshed = await listRefresh;
  assert.equal(refreshed.status(), 200);
  const offlineRow = mobile.locator('[data-conversation="' + conversationId + '"]');
  await offlineRow.locator('[data-unread="39"]').waitFor();
  await offlineRow.getByText('离线来信 39', { exact: false }).waitFor();
  await mobile.locator('[data-unread-total="39"]').waitFor();
  await offlineRow.click();
  await list.getByText('离线来信 39', { exact: true }).waitFor();
  await waitForNumber(async () => (await store.conversationFor(receiver.id, conversationId))?.unread ?? -1,
    n => n === 0, 'legacy messages are acknowledged by the browser, not the fixture');
  await offlineRow.locator('[data-unread]').waitFor({state:'detached'});
  await mobile.locator('[data-unread-total]').waitFor({state:'detached'});
  const reminder = mobile.locator('[data-unread-above]');
  await reminder.waitFor();
  const above = Number(await reminder.getAttribute('data-unread-above'));
  assert.ok(above > 0 && above < 39, 'the visit excludes rows already on screen');
  await reminder.click();
  await waitForNumber(async () => Number(await reminder.count()), n => n === 0, 'locate the first unread message');
  await mobile.getByRole('button', {name:'回到最新消息'}).click();
  await mobile.getByRole('button', {name:'回到最新消息'}).waitFor({state:'hidden'});
  await mobile.setViewportSize({ width: 320, height: 780 });
  await mobile.getByRole('button', { name: '返回' }).click();
  await mobile.getByRole('textbox', { name: '输入消息' }).waitFor({state:'detached'});
  await mobile.setViewportSize({ width: 960, height: 780 });
  for (const text of ['未读一', '未读二', '未读三']) {
    await desktop.getByRole('textbox', { name: '输入消息' }).fill(text);
    await desktop.getByRole('button', { name: '发送', exact: true }).click();
    await desktopList.getByText(text, { exact: true }).waitFor();
  }
  const unreadRow = mobile.getByRole('region', { name: '会话列表' }).getByRole('button', { name: sender.name, exact: true });
  // 先取服务端真值：界面少一格时，失败信息要能区分“没入库/被读掉”和“客户端合并丢帧”。
  const serverRow = async () => {
    const response = await fetch(conversations.href, { headers: { authorization } });
    const body = await response.json() as { data: { conversations: Array<{ conversation_id: string; unread: number; last_seq: number }> } };
    return body.data.conversations.find(entry => entry.conversation_id === conversationId);
  };
  await waitForNumber(async () => (await serverRow())?.unread ?? -1, value => value === 3, 'server unread for the receiver');
  const truth = await serverRow();
  // 文字存在不代表看得见：窄轨道曾把角标挤出可视区而夹具只断言文本。
  const rowBadge = unreadRow.locator('[data-unread]');
  await waitForNumber(async () => Number((await rowBadge.getAttribute('data-unread')) ?? 0), value => value === 3,
    'conversation row reports the unread count (server ' + JSON.stringify(truth) + ')');
  const rowGeometry = await unreadRow.evaluate(row => {
    const badge = row.querySelector('[data-unread]');
    if (!badge) return null;
    const outer = row.getBoundingClientRect();
    const inner = badge.getBoundingClientRect();
    return { width: inner.width, height: inner.height, right: outer.right - inner.right, top: inner.top - outer.top };
  });
  assert.ok(rowGeometry && rowGeometry.width > 8 && rowGeometry.height > 8, 'row badge has a visible box: ' + JSON.stringify(rowGeometry));
  assert.ok(rowGeometry!.right <= 8 && rowGeometry!.top <= 8, 'row badge sits in the top-right corner: ' + JSON.stringify(rowGeometry));
  const totalBadge = mobile.locator('[data-unread-total]');
  await waitForNumber(async () => Number((await totalBadge.getAttribute('data-unread-total')) ?? 0), value => value === 3,
    'messages tab reports the total unread count (server ' + JSON.stringify(await serverRow()) + ')');
  assert.ok((await totalBadge.boundingBox())!.width > 8, 'messages tab badge is visible');
  if (process.env.CLOSECHAT_TEST_SCREENSHOTS && !['motion','requests'].includes(process.env.CLOSECHAT_TEST_SCREENSHOTS)) {
    for (const width of [960, 390]) {
      await mobile.setViewportSize({ width, height: 780 });
      await mobile.screenshot({ path: '.local/unread-' + width + '.png' });
    }
  }
  // 还原接收端状态：回到窄屏并重新进入会话，后续步骤不依赖这里留下的页面。
  await mobile.setViewportSize({ width: 320, height: 780 });
  await unreadRow.getByText(sender.name, { exact: true }).click();
  await mobile.getByRole('textbox', { name: '输入消息' }).waitFor();

  mark('cloud files: sealed listing, filters and removal');
  const fileTab = await desktop.context().newPage();
  await fileTab.goto(base + '/queue');
  await fileTab.getByRole('link', { name: '文件', exact: true }).waitFor();
  const burstRoute = (url: URL) => url.pathname.endsWith('/preview/ticket');
  const burst = new Set<string>();
  let unblock!: () => void;
  const pending = new Promise<void>(resolve => { unblock = resolve; });
  await fileTab.route(burstRoute, async route => {
    burst.add(route.request().url());
    await pending;
    await route.continue();
  });
  const filesResponse = fileTab.waitForResponse(response => new URL(response.url()).pathname === EP.cloudFiles);
  await fileTab.getByRole('link', { name: '文件', exact: true }).click();
  try {
    await waitForNumber(async () => burst.size, n => n >= 5, 'five previews in flight');
  } finally {
    unblock();
    await fileTab.unrouteAll({ behavior: 'wait' });
  }
  const wireFiles = await filesResponse;
  assert.equal(wireFiles.request().method(), 'POST');
  const filePayload = await wireFiles.json();
  assert.deepEqual(Object.keys(filePayload.data), ['packet']);
  assert.equal(typeof filePayload.data.packet, 'string');
  assert.ok(!JSON.stringify(filePayload).includes(conversationId));
  await mobile.getByRole('button', { name: '返回', exact: true }).click();
  await mobile.getByRole('button', { name: '文件', exact: true }).click();
  const filePanel = (page: Page) => page.getByRole('region', { name: '文件管理' });
  for (const page of [fileTab, mobile]) {
    const panel = filePanel(page);
    await panel.getByText(/已用 .*5 GiB/).waitFor();
    const dayHeading = panel.locator('[data-file-day] > h3').first();
    await dayHeading.waitFor();
    assert.equal(await dayHeading.evaluate(node => getComputedStyle(node).position), 'sticky');
    await panel.locator('[data-file-direction=sent]').first().waitFor();
    const received = panel.locator('[data-file-direction=received]');
    await received.first().waitFor();
    assert.equal(await received.getByRole('button', { name: '文件操作' }).count(), 0);
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  }
  for (const width of [320, 567]) {
    await mobile.setViewportSize({ width, height: 540 });
    const coverage = await filePanel(mobile).evaluate(async panel => {
      const scroll = panel.querySelector<HTMLElement>('[data-files-scroll]')!;
      const day = scroll.querySelector<HTMLElement>('[data-file-day] > h3')!;
      const header = panel.querySelector('header')!;
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await frame();
      const offset = day.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
      const samples = [];
      for (const extra of [17.5, 64, 112.25]) {
        scroll.scrollTop = offset + extra;
        await frame();
        const bounds = day.getBoundingClientRect();
        const top = header.getBoundingClientRect().bottom;
        samples.push({ gap: bounds.top - top, pinned: scroll.scrollTop > offset,
          covered: [2, 24, Math.floor(scroll.clientWidth / 2), scroll.clientWidth - 3]
            .every(x => day.contains(document.elementFromPoint(scroll.getBoundingClientRect().left + x, top + 1))) });
      }
      scroll.scrollTop = 0;
      return samples;
    });
    assert.ok(coverage.every(item => item.pinned && Math.abs(item.gap) < 1 && item.covered),
      'file day seam at ' + width + ' ' + JSON.stringify(coverage));
  }
  await mobile.setViewportSize({ width: 320, height: 780 });
  const filesDesktop = filePanel(fileTab);
  const cleanup = filesDesktop.getByRole('switch', { name: '空间不足时自动清理' });
  if (await cleanup.isChecked()) await filesDesktop.getByText('空间不足时自动清理', { exact: true }).click();
  await filesDesktop.locator('input[role=switch]:not(:checked)').waitFor({ state: 'attached' });
  await filesDesktop.getByText('空间不足时自动清理', { exact: true }).click();
  await fileTab.getByRole('dialog').getByRole('button', { name: '开启' }).click();
  await filesDesktop.locator('input[role=switch]:checked').waitFor({ state: 'attached' });
  await filesDesktop.getByText('空间不足时自动清理', { exact: true }).click();
  await filesDesktop.locator('input[role=switch]:not(:checked)').waitFor({ state: 'attached' });
  await filesDesktop.getByLabel('方向').selectOption('sent');
  await filesDesktop.getByLabel('会话', { exact: true }).selectOption(conversationId);
  await filesDesktop.getByRole('button', { name: '筛选', exact: true }).click();
  await filesDesktop.locator('[data-file-direction=received]').first().waitFor({ state: 'detached' });
  const firstFile = filesDesktop.locator('[data-file-direction=sent]').first();
  await firstFile.waitFor();
  assert.equal(await filesDesktop.locator('[data-file-direction=received]').count(), 0);
  await firstFile.getByRole('button', { name: '查看大图' }).click();
  await fileTab.getByAltText('聊天图片大图').waitFor();
  await fileTab.keyboard.press('Escape');
  await fileTab.getByRole('dialog').waitFor({ state: 'hidden' });
  const removedId = await firstFile.locator('[data-media-preview]').getAttribute('data-media-preview');
  assert.ok(removedId);
  const removedPreview = `[data-media-preview="${removedId}"]`;
  await filePanel(mobile).locator(removedPreview).waitFor();
  const fileScroll = filesDesktop.locator('[data-files-scroll]');
  const shown = firstFile.locator('[data-media-preview] img');
  await shown.waitFor();
  const initialUrl = await shown.evaluate(async el => { const img = el as HTMLImageElement; await img.decode(); return img.src; });
  let extraTickets = 0;
  const countTicket = (req: import('playwright').Request) => {
    if (new URL(req.url()).pathname === EP.media.download(removedId, 'preview')) extraTickets++;
  };
  fileTab.on('request', countTicket);
  const originalSize = fileTab.viewportSize()!;
  const oldScroll = await fileScroll.evaluate(node => node.scrollTop);
  await fileTab.setViewportSize({ width: originalSize.width, height: 210 });
  await fileScroll.evaluate(node => { node.scrollTop = 0; });
  await waitForNumber(() => firstFile.evaluate(el => {
    const scroll = el.closest('[data-files-scroll]')!;
    return el.getBoundingClientRect().top - scroll.getBoundingClientRect().bottom;
  }), gap => gap > 80, 'file leaves preview margin');
  await fileTab.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.equal(await shown.getAttribute('src', { timeout: 2000 }), initialUrl);
  await fileTab.setViewportSize(originalSize);
  await fileScroll.evaluate((node, y) => { node.scrollTop = y; }, oldScroll);
  await shown.scrollIntoViewIfNeeded();
  assert.equal(await shown.getAttribute('src'), initialUrl);
  fileTab.off('request', countTicket);
  assert.equal(extraTickets, 0);
  const savedY = await fileScroll.evaluate(node => node.scrollTop);
  await firstFile.getByRole('button', { name: '文件操作', exact: true }).click();
  await fileTab.getByRole('menuitem', { name: '查看关联', exact: true }).click();
  const crumbs = filesDesktop.getByRole('navigation', { name: '页面层级' });
  await crumbs.getByText('关联记录', { exact: true }).waitFor();
  await fileTab.getByRole('link', { name: '队列', exact: true }).click();
  await filesDesktop.waitFor({ state: 'hidden' });
  await fileTab.getByRole('link', { name: '文件', exact: true }).click();
  await crumbs.getByText('关联记录', { exact: true }).waitFor();
  await filesDesktop.locator('[data-file-direction=sent]').nth(1).waitFor();
  await firstFile.getByRole('button', { name: '文件操作', exact: true }).click();
  await fileTab.getByRole('menuitem', { name: '全部移除', exact: true }).click();
  await fileTab.getByRole('dialog').getByText(/其他人独立发送的副本不受影响/).waitFor();
  await fileTab.keyboard.press('Escape');
  await fileTab.getByRole('dialog').waitFor({ state: 'hidden' });
  await crumbs.getByRole('link', { name: '文件', exact: true }).click();
  await crumbs.waitFor({ state: 'hidden' });
  await filesDesktop.locator(removedPreview).waitFor();
  assert.equal(await filesDesktop.getByLabel('方向').inputValue(), 'sent');
  await waitForNumber(() => fileScroll.evaluate(node => node.scrollTop), y => Math.abs(y - savedY) <= 2, 'restore parent files scroll');
  await firstFile.getByRole('button', { name: '文件操作', exact: true }).click();
  await fileTab.getByRole('menuitem', { name: '移除', exact: true }).click();
  await fileTab.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).click();
  await filesDesktop.locator(removedPreview).waitFor({ state: 'detached' });
  await filePanel(mobile).getByRole('button', { name: '刷新' }).click();
  await filePanel(mobile).locator(removedPreview).waitFor({ state: 'detached' });
  await firstFile.waitFor();
  const cachedImage = filesDesktop.locator('[data-file-direction=sent] [data-media-preview] img').first();
  await cachedImage.waitFor();
  const cachedId = await cachedImage.evaluate(image => image.closest('[data-media-preview]')!.getAttribute('data-media-preview'));
  assert.ok(cachedId);
  let cachedTickets = 0;
  const countCached = (request: import('playwright').Request) => {
    if (new URL(request.url()).pathname === EP.media.download(cachedId, 'preview')) cachedTickets++;
  };
  fileTab.on('request', countCached);
  await fileTab.getByRole('link', { name: '队列', exact: true }).click();
  await filesDesktop.waitFor({ state: 'hidden' });
  await fileTab.getByRole('link', { name: '文件', exact: true }).click();
  await filesDesktop.locator(`[data-media-preview="${cachedId}"] img`).waitFor();
  fileTab.off('request', countCached);
  assert.equal(cachedTickets, 0, 'cached preview survives top-level tab round trip');
  mark('encrypted preview cache survives reload');
  let reloadTickets = 0;
  let reloadObjectRequests = 0;
  const countReload = (request: import('playwright').Request) => {
    const url = new URL(request.url());
    if (url.pathname === EP.media.download(cachedId, 'preview')) reloadTickets++;
    if (url.pathname === EP.media.object(cachedId, 'preview') || url.pathname.endsWith('/' + cachedId + '/preview.enc')) reloadObjectRequests++;
  };
  fileTab.on('request', countReload);
  const reloadTicketResponse = fileTab.waitForResponse(response => new URL(response.url()).pathname === EP.media.download(cachedId, 'preview') && response.status() === 200);
  await fileTab.reload();
  await reloadTicketResponse;
  const reloadedPreview = fileTab.getByRole('region', { name: '文件管理' }).locator('[data-media-preview="' + cachedId + '"] img');
  await reloadedPreview.waitFor();
  await reloadedPreview.evaluate(async image => { await (image as HTMLImageElement).decode(); });
  await waitForNumber(async () => reloadTickets, value => value >= 1, 'reload revalidates the cached preview ticket');
  assert.equal(reloadObjectRequests, 0, 'reload decrypts the local encrypted cache without fetching ciphertext again');
  fileTab.off('request', countReload);
  mark('settings: cache scroll resume, footer alignment and glass logo');
  const settingsPage = await desktop.context().newPage();
  settingsPage.on('pageerror', error => pageErrors.push(error.message));
  await settingsPage.setViewportSize({ width: 960, height: 320 });
  await settingsPage.goto(base + '/settings/data/cache-content');
  const settingsBody = settingsPage.locator('[data-settings-body]');
  await settingsPage.locator('[data-cache-entry]').first().waitFor();
  const settingsUsername = (await settingsPage.locator('[data-settings-username]').first().innerText()).trim();
  assert.ok(settingsUsername.length > 0 && !settingsUsername.startsWith('@'), 'settings lists the username without an @ prefix: ' + settingsUsername);
  const aligned = await settingsPage.evaluate(() => ({
    footer: document.querySelector('[data-settings-footer]')?.getBoundingClientRect().top,
    account: document.querySelector('[data-account-bar]')?.getBoundingClientRect().top,
  }));
  assert.ok(aligned.footer !== undefined && aligned.account !== undefined && Math.abs(aligned.footer - aligned.account) <= 1,
    'settings footer line aligns with the shell account line: ' + JSON.stringify(aligned));
  assert.equal(await settingsPage.locator('[data-settings-split]').evaluate(node => getComputedStyle(node).cursor), 'ew-resize');
  const cacheScrollTop = await settingsBody.evaluate(node => {
    node.scrollTop = Math.min(80, Math.max(0, node.scrollHeight - node.clientHeight));
    return node.scrollTop;
  });
  assert.ok(cacheScrollTop > 0, 'cache content overflows the narrow viewport for the scroll-resume assertion');
  const cacheOrder = () => settingsPage.locator('[data-cache-entry]').evaluateAll(entries =>
    entries.map(entry => entry.getAttribute('data-cache-entry')));
  const beforeTabSwitch = await cacheOrder();
  const tabs = settingsPage.getByRole('navigation', { name: '主导航' });
  await tabs.getByRole('link', { name:'好友', exact:true }).click();
  await settingsPage.locator('[data-friends-list]').waitFor();
  await tabs.getByRole('link', { name:'设置', exact:true }).click();
  await settingsPage.locator('[data-cache-entry]').first().waitFor();
  await waitForNumber(async () => settingsBody.evaluate(node => node.scrollTop), value => Math.abs(value - cacheScrollTop) <= 2, 'restore settings cache scroll on tab return');
  assert.deepEqual((await cacheOrder()).slice(0, beforeTabSwitch.length), beforeTabSwitch,
    'preview access must not reorder the page during tab resume');
  await settingsPage.getByRole('navigation', { name: '设置分类' }).getByRole('link', { name: '本地缓存', exact: true }).click();
  const historyCard = settingsPage.locator('[data-settings-group="聊天记录缓存"]');
  await historyCard.waitFor();
  assert.match(await historyCard.innerText(), /320 MiB/);
  assert.doesNotMatch(await historyCard.innerText(), /表情目录|·|清理/);
  await historyCard.getByRole('link').click();
  const historyUsage = settingsPage.locator('[data-history-usage]').first();
  await historyUsage.waitFor();
  assert.match(await historyUsage.innerText(), /\d (KiB|MiB|B)/);
  await historyUsage.getByRole('button', {name:/的缓存操作/}).click();
  await settingsPage.getByRole('menuitem', {name:'清理此会话'}).click();
  await settingsPage.getByRole('dialog').filter({hasText:'清理聊天记录缓存'}).getByRole('button',{name:'取消'}).click();
  await settingsPage.getByRole('navigation',{name:'页面层级'}).getByRole('link',{name:'本地缓存'}).click();
  await settingsPage.getByRole('link', { name: /查看缓存内容/ }).click();
  await settingsPage.locator('[data-cache-entry]').first().waitFor();
  assert.equal(await settingsBody.evaluate(node => node.scrollTop), 0, 'fresh cache visit starts at top');
  await settingsPage.goto(base + '/settings/profile');
  const devicesLink = settingsPage.getByRole('link', {name:/登录设备/});
  await devicesLink.scrollIntoViewIfNeeded();
  const profileTop = await settingsBody.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
  assert.ok(profileTop > 0);
  await devicesLink.evaluate(link => (link as HTMLElement).click());
  await settingsPage.locator('[data-device-list]').waitFor();
  await settingsPage.getByRole('navigation', { name: '页面层级' }).getByRole('link', {name:'资料与账户'}).click();
  await devicesLink.waitFor();
  await waitForNumber(() => settingsBody.evaluate(node => node.scrollTop),
    value => Math.abs(value - profileTop) <= 2, 'restore parent settings body via breadcrumb');
  await settingsPage.goto(base + '/settings/about');
  const glass = settingsPage.locator('[data-logo-glass]');
  await glass.waitFor();
  assert.ok(Number(await glass.getAttribute('data-logo-slices')) >= 24, 'the logo exposes its glass thickness slices');
  const resetButton = settingsPage.locator('button', { hasText: '重置视角' });
  const faceState = async () => resetButton.evaluate(node => {
    const slot = node.parentElement!;
    return { visibility: getComputedStyle(node).visibility, opacity: Number(getComputedStyle(slot).opacity),
      height: slot.getBoundingClientRect().height };
  });
  const initialReset = await faceState();
  assert.equal(initialReset.visibility, 'hidden', 'reset button starts hidden');
  assert.ok(initialReset.height > 0, 'hidden reset button keeps its layout space');
  const beforeRotation = await glass.getAttribute('data-rotation-y');
  const stage = await glass.boundingBox();
  assert.ok(stage);
  await settingsPage.mouse.move(stage!.x + 10, stage!.y + stage!.height / 2);
  await settingsPage.mouse.down();
  await settingsPage.mouse.move(stage!.x + 120, stage!.y + stage!.height / 2, { steps: 5 });
  await waitForNumber(async () => (await faceState()).opacity, value => value === 0, 'reset button stays hidden while dragging');
  await settingsPage.mouse.up();
  assert.notEqual(await glass.getAttribute('data-rotation-y'), beforeRotation, 'dragging from the edge rotates the glass logo');
  await waitForNumber(async () => (await faceState()).opacity, value => value === 1, 'reset button fades in after inertia stops');
  await resetButton.click();
  await waitForNumber(async () => (await faceState()).opacity, value => value === 0, 'reset button fades out after reset');
  await waitForNumber(async () => Number(await glass.getAttribute('data-rotation-y')), value => Math.round(value) === -22, 'reset restores the default angle');
  await settingsPage.mouse.move(stage!.x + 10, stage!.y + stage!.height / 2);
  await settingsPage.mouse.down();
  await settingsPage.mouse.move(stage!.x + 120, stage!.y + stage!.height / 2, { steps: 5 });
  await waitForNumber(async () => (await faceState()).opacity, value => value === 0, 'reset button hides again while dragging after it appeared');
  await settingsPage.mouse.up();
  await waitForNumber(async () => (await faceState()).opacity, value => value === 1, 'reset button reappears after the second inertia stops');
  const repositoryLink = settingsPage.getByRole('link', { name: '项目主页', exact: true });
  assert.equal(await repositoryLink.getAttribute('href'), 'https://github.com/kanadex/closechat', 'about page exposes the repository link');
  assert.equal(await repositoryLink.getAttribute('target'), '_blank', 'repository link opens separately');
  await settingsPage.getByRole('button', { name: '复制仓库地址', exact: true }).waitFor();
  await settingsPage.setViewportSize({ width: 390, height: 780 });
  await settingsPage.goto(base + '/settings');
  const mobileRoot = settingsPage.locator('[data-settings-mobile-root]');
  await mobileRoot.waitFor();
  assert.equal(await settingsPage.locator('[data-settings-desktop-root]').isVisible(), false, 'mobile root never shows the desktop overview');
  const mobileAccount = settingsPage.getByRole('button', { name: '账户菜单' });
  const accountBox = await mobileAccount.boundingBox();
  assert.ok(accountBox && accountBox.y < 80 && accountBox.x + accountBox.width >= 390 - 24,
    'mobile account menu sits in the top-right: ' + JSON.stringify(accountBox));
  await mobileAccount.click();
  await settingsPage.getByRole('menuitem', { name: '退出登录' }).waitFor();
  await settingsPage.keyboard.press('Escape');
  await settingsPage.getByRole('navigation', { name: '设置分类' }).getByRole('link', { name: '隐私与可见范围', exact: true }).click();
  await settingsPage.waitForTimeout(60);
  assert.equal(await settingsPage.locator('[data-settings-desktop-root]').isVisible(), false, 'mobile subpage transition never flashes the desktop root');
  await settingsPage.getByRole('button', { name: '保存可见范围' }).waitFor();
  await settingsPage.getByRole('button',{ name:'生日可见范围' }).getByText('仅好友').waitFor();
  const searchSwitch = (name: string) => settingsPage.getByRole('switch',{name,exact:true});
  const headings = await settingsPage.locator('[data-settings-group]').evaluateAll(rows =>
    rows.filter(row => row.getBoundingClientRect().width > 0).map(row=>row.getAttribute('data-settings-group')));
  assert.equal(headings[headings.indexOf('可见范围')+1],'陌生人搜索');
  await searchSwitch('通过用户名找到我').click();
  assert.ok(await searchSwitch('模糊匹配').isDisabled() && await searchSwitch('昵称搜索').isDisabled());
  await settingsPage.getByRole('button',{ name:'撤销修改',exact:true }).click();
  assert.ok(await searchSwitch('模糊匹配').isChecked() && await searchSwitch('昵称搜索').isChecked());
  await settingsPage.getByRole('button',{ name:'星座可见范围' }).getByText('公开').waitFor();
  await settingsPage.getByRole('navigation', { name: '页面层级' }).getByRole('link', { name: '设置', exact: true }).click();
  await mobileRoot.waitFor();
  mark('mobile touch: menu triggers do not keep a pressed state');
  const touchContext = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  const touchPage = await touchContext.newPage();
  try {
    await submitLogin(touchPage, sender.name, password);
    const later = touchPage.getByRole('button', { name: '稍后再说，先进入聊天' });
    await later.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
    if (await later.isVisible().catch(() => false)) await later.click();
    await touchPage.waitForTimeout(300);
    await touchPage.goto(base + '/settings/about');
    const themeButton = touchPage.getByRole('button', { name: '切换主题' });
    const accountButton = touchPage.getByRole('button', { name: '账户菜单' });
    const backgroundColor = (locator: import('playwright').Locator) => locator.evaluate(el => getComputedStyle(el).backgroundColor);
    const backgroundMatches = (locator: import('playwright').Locator, expected: string) =>
      locator.evaluate((el, value) => getComputedStyle(el).backgroundColor === value ? 1 : 0, expected);
    const waitPressed = (locator: import('playwright').Locator, initial: string, open: boolean, label: string) =>
      waitForNumber(async () => backgroundMatches(locator, initial), value => value === (open ? 0 : 1), label);
    const initialTheme = await backgroundColor(themeButton);
    const initialAccount = await backgroundColor(accountButton);
    await themeButton.tap();
    await touchPage.getByRole('menu', { name: '切换主题' }).waitFor();
    await waitPressed(themeButton, initialTheme, true, 'theme menu trigger shows its pressed background while open');
    await accountButton.tap();
    await touchPage.getByRole('menu', { name: '账户菜单' }).waitFor();
    await touchPage.getByRole('menu', { name: '切换主题' }).waitFor({ state: 'hidden' });
    await waitPressed(accountButton, initialAccount, true, 'account menu trigger shows its pressed background while open');
    await waitPressed(themeButton, initialTheme, false, 'closing the theme menu clears its pressed background');
    const messages = touchPage.getByRole('link', { name: '消息', exact: true });
    await messages.tap();
    await touchPage.getByRole('menu', { name: '账户菜单' }).waitFor({ state: 'hidden' });
    assert.equal(await touchPage.getByRole('menu').count(), 0, 'tapping another tab closes the open popover');
    await waitPressed(themeButton, initialTheme, false, 'theme trigger stays clean after the popover closes');
    await waitPressed(accountButton, initialAccount, false, 'account trigger stays clean after the popover closes');
  } finally { await touchContext.close(); }
  await settingsPage.close();
  mark('file preview recovers after a rate limited ticket');
  const previewRoute = (url: URL) => url.pathname.endsWith('/preview/ticket');
  let receivedAt = 0;
  let limitedPath = '';
  const starts: number[] = [];
  const retryTab = await desktop.context().newPage();
  const blockedPreview = retryTab.waitForResponse(response => previewRoute(new URL(response.url())) && response.status() === 429);
  await retryTab.route(previewRoute, async route => {
    if (receivedAt) { starts.push(Date.now()); return route.continue(); }
    await route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, json: { code: 'rate_limited', message: 'rate_limited', data: null } });
  });
  await retryTab.goto(fileTab.url());
  const limited = await blockedPreview;
  receivedAt = Date.now();
  limitedPath = new URL(limited.url()).pathname;
  assert.equal(limited.headers()['retry-after'], '1');
  await waitForNumber(async () => starts.length, value => value >= 1, 'automatic retry after a ticket limit');
  assert.ok(starts[0]! - receivedAt >= 1000, `preview cooldown: ${starts[0]! - receivedAt}ms`);
  const limitedId = limitedPath.split('/').at(-3)!;
  const retryPanel = retryTab.getByRole('region', { name: '文件管理' });
  const recovered = retryPanel.locator(`[data-media-preview="${limitedId}"] img`);
  await recovered.waitFor();
  await recovered.evaluate(async image => { await (image as HTMLImageElement).decode(); });
  await retryTab.unroute(previewRoute);
  await retryTab.close();
  await fileTab.close();
  await desktop.bringToFront();

  mark('multi-select forward and read-only chat record');
  const snapshotAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=';
  await fixture.pool.execute('UPDATE users SET avatar_base64 = ? WHERE account_id = UUID_TO_BIN(?)', [snapshotAvatar, sender.id]);
  const forwardComposer = desktop.getByRole('textbox', { name: '输入消息' });
  for (const text of ['多选转发测试一', '多选转发测试二']) {
    await forwardComposer.fill(text);
    await desktop.getByRole('button', { name: '发送', exact: true }).click();
    await desktop.getByText(text, { exact: true }).waitFor({ timeout: 10_000 });
    await waitForNumber(async () => await forwardComposer.evaluate(node => node.textContent?.trim().length ?? 0),
      length => length === 0, 'composer clears the sent draft before the next message is typed');
  }
  const forwardRow = desktop.locator('[data-send-state="sent"][data-seq]').filter({ hasText: '多选转发测试二' }).last();
  const sourceSeq = await forwardRow.getAttribute('data-seq');
  assert.ok(sourceSeq && Number.isSafeInteger(Number(sourceSeq)));
  await forwardComposer.fill('保留多选前的草稿');
  const composerBefore = await desktop.locator('[data-chat-composer]').boundingBox();
  await forwardRow.getByRole('button', { name: '更多消息操作' }).click();
  await desktop.locator('[data-bubble-menu="trigger"]').waitFor();
  const desktopTop = await forwardRow.locator('[data-message-bubble]').evaluate(node => node.getBoundingClientRect().top);
  await desktop.getByRole('menuitem', { name: '选择消息', exact: true }).click();
  await desktop.locator('[data-selection-bar]').getByText('已选择 1 条消息', { exact: true }).waitFor();
  await waitForNumber(() => forwardRow.locator('[data-message-bubble]').evaluate((node, top) =>
    Math.abs(node.getBoundingClientRect().top - top) * devicePixelRatio, desktopTop), pixels => pixels <= 1, 'desktop selection anchor');
  const selectionBar = desktop.locator('[data-selection-bar]');
  const composerAfter = await selectionBar.boundingBox();
  assert.ok(composerBefore && composerAfter && Math.abs(composerAfter.height - composerBefore.height) <= 1);
  const firstSelectable = desktop.getByRole('checkbox').filter({ hasText: '多选转发测试一' }).last();
  await firstSelectable.click({ position: { x: 42, y: 12 } });
  assert.equal(await firstSelectable.getAttribute('aria-checked'), 'true');
  await firstSelectable.press('Space');
  assert.equal(await firstSelectable.getAttribute('aria-checked'), 'false');
  await desktop.getByText('多选转发测试一', { exact: true }).click();
  assert.ok(await forwardRow.evaluate(el => el.querySelector('[data-selection-check]')!.getBoundingClientRect().left - el.getBoundingClientRect().left < 24));
  await desktop.locator('[data-selection-bar]').getByText('已选择 2 条消息', { exact: true }).waitFor();
  await desktop.locator('[data-selection-bar]').getByRole('button', { name: '转发', exact: true }).click();
  await desktop.getByRole('menuitem', { name: '合并转发', exact: true }).click();
  const forwardDialog = desktop.getByRole('dialog').filter({ hasText: '合并转发 2 条消息' });
  await forwardDialog.waitFor();
  const forwardButton=forwardDialog.getByRole('button',{name:'转发',exact:true});
  assert.ok(await forwardButton.isDisabled());
  const searchTarget=forwardDialog.getByLabel('搜索会话');
  await searchTarget.fill('no-matching-peer-123');
  await forwardDialog.getByText('没有匹配的会话').waitFor();
  await searchTarget.fill('Peer');
  const conversationChoice = forwardDialog.locator('[data-conversation-choice]').filter({ hasText: 'Peer' }).first();
  await conversationChoice.click();
  assert.equal(await conversationChoice.locator('input[type="checkbox"]').isChecked(), true, 'selected conversation uses the Fluent checkmark');
  await forwardDialog.getByLabel('留言').fill('转发附言测试');
  await forwardButton.click();
  await forwardDialog.waitFor({state:'detached'});
  await desktop.getByLabel('消息历史').getByText('转发附言测试',{exact:true}).waitFor();
  await desktop.locator('[data-selection-bar]').waitFor({ state: 'detached' });
  assert.equal(await forwardComposer.innerText(), '保留多选前的草稿');
  await forwardComposer.fill('');
  const forwardCard = desktop.locator('[data-forward-card]').last();
  await forwardCard.waitFor();
  assert.ok((await forwardCard.getAttribute('data-forward-card') ?? '').length > 10, 'forwarded card has no group id');
  const liveAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await fixture.pool.execute('UPDATE users SET avatar_base64 = ? WHERE account_id = UUID_TO_BIN(?)', [liveAvatar, sender.id]);
  const chatAnchor = () => desktop.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[aria-label="消息历史"]');
    if (!scroller) return null;
    const top = scroller.getBoundingClientRect().top;
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>('[data-seq]'));
    const row = rows.find(candidate => {
      const seq = Number(candidate.dataset.seq);
      return Number.isSafeInteger(seq) && seq > 0 && seq !== Number.MAX_SAFE_INTEGER && candidate.getBoundingClientRect().bottom > top;
    });
    return row ? { seq: Number(row.dataset.seq), offset: Math.round(row.getBoundingClientRect().top - top) } : null;
  });
  await desktop.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[aria-label="消息历史"]');
    const card = scroller ? Array.from(scroller.querySelectorAll<HTMLElement>('[data-forward-card]')).at(-1) : undefined;
    if (!scroller || !card) return;
    card.scrollIntoView({ block: 'center' });
    scroller.scrollTop = Math.max(0, scroller.scrollTop - 240);
    const viewport = scroller.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    if (rect.top < viewport.top + 8) scroller.scrollTop += viewport.top + 8 - rect.top;
    else if (rect.bottom > viewport.bottom - 8) scroller.scrollTop -= rect.bottom - (viewport.bottom - 8);
  });
  const anchorBeforeForward = await chatAnchor();
  assert.ok(anchorBeforeForward, 'chat reading anchor missing before opening the chat record');
  await forwardCard.evaluate(element => (element as HTMLElement).click());
  await desktop.waitForURL(url => url.pathname.includes('/forward/'));
  const recordPane = desktop.locator('[data-forward-route]');
  await recordPane.waitFor();
  await recordPane.getByText('多选转发测试一', { exact: true }).waitFor();
  await recordPane.getByText('多选转发测试二', { exact: true }).waitFor();
  assert.equal(await recordPane.locator('[data-message-at][data-row-key]').count(), 2, 'chat-record route reuses the normal message bubbles');
  assert.equal((await desktop.locator('[data-forward-title]').textContent())?.trim(), 'Peer 与 ' + sender.name,
    'chat record title names the record participants, not the target conversation peer');
  await waitForNumber(async () => await recordPane.locator('img[src="' + liveAvatar + '"]').count(), count => count >= 1,
    'chat-record live sender avatar follows the current profile');
  assert.ok(await recordPane.locator('[data-separator]').count() >= 1, 'chat record uses the shared timeline separators');
  await recordPane.locator('[data-floating-time]').waitFor({ state: 'visible' });
  assert.ok(((await recordPane.locator('[data-floating-time]').textContent()) ?? '').trim().length > 0, 'chat record keeps the sticky time clock');
  assert.equal(await desktop.getByRole('textbox', { name: '输入消息' }).count(), 0, 'chat-record route is read-only');
  await desktop.getByRole('button', { name: '返回', exact: true }).click();
  await desktop.waitForURL(url => !url.pathname.includes('/forward/'));
  await recordPane.waitFor({ state: 'detached' });
  await desktop.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
  await waitForNumber(async () => {
    const current = await chatAnchor();
    if (!current || current.seq !== anchorBeforeForward.seq) return 999;
    return Math.abs(current.offset - anchorBeforeForward.offset);
  }, difference => difference <= 8, 'restore chat reading anchor after returning from the chat record');
  await fixture.pool.execute('UPDATE users SET avatar_base64 = ? WHERE account_id = UUID_TO_BIN(?)', [snapshotAvatar, sender.id]);

  const messageRowsBeforeSingle = await desktop.locator('[data-seq]').count();
  // 返回合并记录后，最近一条同文预览是卡片，只有原始序号能唯一指定正文。
  const singleForwardRow = desktop.locator('[data-message-history] [data-seq="' + sourceSeq + '"]');
  await singleForwardRow.getByText('多选转发测试二', { exact: true }).waitFor();
  await singleForwardRow.getByRole('button', { name: '更多消息操作' }).click();
  await desktop.getByRole('menuitem', { name: '转发', exact: true }).click();
  const singleForwardDialog = desktop.getByRole('dialog').filter({ hasText: '逐条转发 1 条消息' });
  await singleForwardDialog.waitFor();
  const singleTarget = singleForwardDialog.locator('[data-conversation-choice="' + conversationId + '"]');
  await singleTarget.click();
  assert.ok(await singleTarget.locator('input[type="checkbox"]').isChecked());
  const result = desktop.getByText(/^(已逐条转发|转发失败|转发确认超时)$/).filter({ visible: true }).last();
  const [forwardResult] = await Promise.all([
    result.innerText({ timeout: 12_000 }),
    singleForwardDialog.getByRole('button', { name: '转发', exact: true }).click(),
  ]);
  assert.equal(forwardResult, '已逐条转发');
  await singleForwardDialog.waitFor({ state: 'detached' });
  await waitForNumber(async () => await desktop.locator('[data-seq]').count(),
    count => count > messageRowsBeforeSingle, 'single-message forward sends through the default single path');
  const [senderProfileRows] = await pool.query('SELECT nickname, username FROM users WHERE account_id = UUID_TO_BIN(?)', [sender.id]);
  const senderProfile = (senderProfileRows as Array<{ nickname: string; username: string }>)[0]!;
  const senderDisplayName = senderProfile.nickname || senderProfile.username;
  const liveSourceHeader = desktop.getByLabel('消息历史').locator('[data-forward-source="live"]').last();
  await liveSourceHeader.waitFor();
  assert.ok((await liveSourceHeader.innerText()).includes(senderDisplayName), 'live forwarded source shows the current profile name');
  assert.equal(await liveSourceHeader.evaluate(node => node.tagName), 'A', 'forwarded source is a normal profile link, not a dialog trigger');
  const liveSourceHref = await liveSourceHeader.getAttribute('href');
  assert.ok(liveSourceHref?.endsWith('/' + senderProfile.username), 'source link targets the original sender username homepage');
  await liveSourceHeader.click();
  await desktop.waitForURL(url => url.pathname === liveSourceHref);
  assert.equal(await desktop.getByRole('dialog').count(), 0, 'clicking the source opens the homepage without a profile dialog');
  await desktop.goBack();
  await desktop.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
  assert.equal(await desktop.getByLabel('消息历史').locator('[data-forward-source="snapshot"]').count(), 0,
    'default live mode does not freeze source attribution');

  mark('message settings switch forward source profile between live and snapshot');
  const messageSettingsPage = await desktop.context().newPage();
  messageSettingsPage.setDefaultTimeout(20_000);
  messageSettingsPage.on('pageerror', error => pageErrors.push(error.message));
  await messageSettingsPage.goto(base + '/settings/messages');
  const profileMode = messageSettingsPage.getByRole('button', { name: '他人转发我的消息时显示的来源资料' });
  const gapSetting = messageSettingsPage.getByRole('button', { name: '模糊搜索' });
  const orderSetting = messageSettingsPage.getByRole('button', { name: '搜索会话排序' });
  await gapSetting.waitFor();
  const groups = messageSettingsPage.locator('[data-message-settings] h2');
  assert.deepEqual(await groups.allTextContents(), ['聊天记录', '发送', '转发', '搜索']);
  assert.equal(await messageSettingsPage.locator('[data-message-settings] select').count(), 0);
  for (const width of [320, 600, 960]) {
    await messageSettingsPage.setViewportSize({ width, height: 740 });
    await waitForNumber(async () => messageSettingsPage.evaluate(() => {
      const body = document.querySelector<HTMLElement>('[data-message-settings]')!;
      const controls = Array.from(body.querySelectorAll('[data-choice-trigger]'), el => el.getBoundingClientRect());
      const edges = controls.map(box => box.right);
      return body.scrollWidth <= body.clientWidth && controls.length === 3 && Math.max(...edges) - Math.min(...edges) <= 1 ? 1 : 0;
    }), value => value === 1, 'settings choices align without clipping at ' + width);
  }
  await gapSetting.press('Enter');
  await messageSettingsPage.getByRole('menuitemradio', { name: '最多间隔 2 字', checked: true }).waitFor();
  await messageSettingsPage.keyboard.press('Escape');
  await messageSettingsPage.getByRole('menuitemradio').first().waitFor({ state: 'hidden' });
  assert.ok(await gapSetting.evaluate(node => node === document.activeElement), 'Escape restores selection trigger');
  async function selectChoice(trigger: typeof gapSetting, value: string) {
    await trigger.click();
    await trigger.page().locator('[role="menuitemradio"][data-choice-value="' + value + '"]').click();
  }
  async function changeSearchSetting(setting: typeof gapSetting, value: string) {
    const saved = messageSettingsPage.waitForResponse(response =>
      new URL(response.url()).pathname === EP.search && response.ok());
    await selectChoice(setting, value);
    assert.deepEqual(Object.keys((await (await saved).json()).data), ['ciphertext']);
    await waitForNumber(async () => await setting.isEnabled() && await setting.getAttribute('data-choice-trigger') === value ? 1 : 0,
      n => n === 1, 'saved search preference is reflected by the control');
  }
  assert.equal(await gapSetting.getAttribute('data-choice-trigger'), '2');
  await changeSearchSetting(gapSetting, '6');
  await changeSearchSetting(orderSetting, 'recent');
  await waitForNumber(async () => await profileMode.getAttribute('data-choice-trigger') === 'live' ? 1 : 0, value => value === 1,
    'forward source setting starts in live mode');
  const savedProfileMode = messageSettingsPage.waitForResponse(response =>
    response.request().method() === 'PUT' && response.url().includes('/settings/messages') && response.ok());
  await selectChoice(profileMode, 'snapshot');
  await savedProfileMode;
  await messageSettingsPage.reload();
  const persistedProfileMode = profileMode;
  await persistedProfileMode.waitFor();
  for (let attempt = 0; attempt < 50 && await persistedProfileMode.getAttribute('data-choice-trigger') !== 'snapshot'; attempt++) {
    await messageSettingsPage.waitForTimeout(100);
  }
  assert.equal(await persistedProfileMode.getAttribute('data-choice-trigger'), 'snapshot', 'snapshot source setting persists across reload');
  assert.equal(await gapSetting.getAttribute('data-choice-trigger'), '6');
  assert.equal(await orderSetting.getAttribute('data-choice-trigger'), 'recent');
  await changeSearchSetting(gapSetting, '2');
  await changeSearchSetting(orderSetting, 'relevance');
  await messageSettingsPage.close();

  const snapshotText = '快照来源测试';
  await forwardComposer.fill(snapshotText);
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  await desktop.getByText(snapshotText, { exact: true }).last().waitFor({ timeout: 10_000 });
  const snapshotRow = desktop.locator('[data-seq]').filter({ hasText: snapshotText }).last();
  await snapshotRow.getByRole('button', { name: '更多消息操作' }).click();
  await desktop.getByRole('menuitem', { name: '转发', exact: true }).click();
  const snapshotForwardDialog = desktop.getByRole('dialog').filter({ hasText: '逐条转发 1 条消息' });
  await snapshotForwardDialog.waitFor();
  await snapshotForwardDialog.locator('[data-conversation-choice]').filter({ hasText: 'Peer' }).first().click();
  await snapshotForwardDialog.getByRole('button', { name: '转发', exact: true }).click();
  await desktop.getByText('已逐条转发', { exact: true }).last().waitFor();
  const snapshotSourceHeader = desktop.getByLabel('消息历史').locator('[data-forward-source="snapshot"]').last();
  await snapshotSourceHeader.waitFor();
  assert.ok((await snapshotSourceHeader.innerText()).includes(senderDisplayName), 'snapshot source shows the forwarding-time name');
  const changedName = senderDisplayName + '-实时更新';
  await pool.execute('UPDATE users SET nickname = ? WHERE account_id = UUID_TO_BIN(?)', [changedName, sender.id]);
  await desktop.reload();
  await desktop.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
  await desktop.getByText(snapshotText, { exact: true }).last().waitFor({ timeout: 20_000 });
  const liveSourceAfter = desktop.getByLabel('消息历史').locator('[data-forward-source="live"]').last();
  const snapshotSourceAfter = desktop.getByLabel('消息历史').locator('[data-forward-source="snapshot"]').last();
  await liveSourceAfter.waitFor();
  await snapshotSourceAfter.waitFor();
  await waitForNumber(async () => (await liveSourceAfter.innerText()).includes(changedName) ? 1 : 0, value => value === 1,
    'live forwarded source follows profile rename');
  assert.ok((await snapshotSourceAfter.innerText()).includes(senderDisplayName), 'snapshot source keeps the forwarding-time name after rename');
  assert.equal((await snapshotSourceAfter.innerText()).includes(changedName), false);
  assert.equal(await snapshotSourceAfter.evaluate(node => node.tagName), 'A', 'snapshot source still navigates to the homepage');
  assert.ok((await snapshotSourceAfter.getAttribute('href'))?.endsWith('/' + senderProfile.username));
  await pool.execute('UPDATE users SET nickname = ? WHERE account_id = UUID_TO_BIN(?)', [senderProfile.nickname, sender.id]);

  mark('single forwarding can omit source attribution');
  const unsignedText = '无署名转发测试';
  const rowsBeforeUnsignedSend = await desktop.locator('[data-seq]').count();
  await forwardComposer.fill(unsignedText);
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  await desktop.getByText(unsignedText, { exact: true }).last().waitFor({ timeout: 10_000 });
  const unsignedRow = desktop.locator('[data-seq]').filter({ hasText: unsignedText }).last();
  await unsignedRow.getByRole('button', { name: '更多消息操作' }).click();
  await desktop.getByRole('menuitem', { name: '转发', exact: true }).click();
  const unsignedDialog = desktop.getByRole('dialog').filter({ hasText: '逐条转发 1 条消息' });
  await unsignedDialog.waitFor();
  const attributionCheckbox = unsignedDialog.getByRole('checkbox', { name: '附带原作者' });
  assert.equal(await attributionCheckbox.isChecked(), true, 'single forwarding includes source attribution by default');
  await attributionCheckbox.uncheck();
  await unsignedDialog.locator('[data-conversation-choice]').filter({ hasText: 'Peer' }).first().click();
  const rowsBeforeUnsignedForward = await desktop.locator('[data-seq]').count();
  await unsignedDialog.getByRole('button', { name: '转发', exact: true }).click();
  await desktop.getByText('已逐条转发', { exact: true }).last().waitFor();
  await waitForNumber(async () => await desktop.locator('[data-seq]').count(), count => count > rowsBeforeUnsignedForward,
    'unsigned forwarded message is added');
  assert.ok(rowsBeforeUnsignedForward >= rowsBeforeUnsignedSend, 'sending and forwarding increase the loaded row count');
  const unsignedForwarded = desktop.locator('[data-seq]').last();
  assert.equal(await unsignedForwarded.locator('[data-forward-source]').count(), 0,
    'single forwarding without attribution is a plain message with no source header');

  mark('other users forwarding my message follows my source privacy setting');
  const [receiverProfileRows] = await pool.query('SELECT nickname, username FROM users WHERE account_id = UUID_TO_BIN(?)', [receiver.id]);
  const receiverProfile = (receiverProfileRows as Array<{ nickname: string; username: string }>)[0]!;
  const receiverDisplayName = receiverProfile.nickname || receiverProfile.username;
  const receivedSourceText = '对方来源实时测试';
  const receivedSource = await store.append({ conversationId, senderAccountId: receiver.id, senderDeviceId: receiver.deviceId,
    clientMsgId: 'browser-peer-live-source', chatType: 'cloud', body: receivedSourceText, now: Date.now() });
  await pool.execute('UPDATE users SET forward_privacy = 0 WHERE account_id = UUID_TO_BIN(?)', [receiver.id]);
  await pool.execute('UPDATE users SET forward_privacy = 1 WHERE account_id = UUID_TO_BIN(?)', [sender.id]);
  await desktop.reload();
  await desktop.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
  await desktop.getByText(receivedSourceText, { exact: true }).last().waitFor({ timeout: 20_000 });
  const forwardReceived = async () => {
    const rowsBefore = await desktop.locator('[data-seq]').count();
    const row = desktop.locator('[data-seq="' + receivedSource.stored.seq + '"]');
    await row.getByRole('button', { name: '更多消息操作' }).click();
    await desktop.getByRole('menuitem', { name: '转发', exact: true }).click();
    const dialog = desktop.getByRole('dialog').filter({ hasText: '逐条转发 1 条消息' });
    await dialog.waitFor();
    await dialog.locator('[data-conversation-choice]').filter({ hasText: 'Peer' }).first().click();
    await dialog.getByRole('button', { name: '转发', exact: true }).click();
    await desktop.getByText('已逐条转发', { exact: true }).last().waitFor();
    await waitForNumber(async () => await desktop.locator('[data-seq]').count(), count => count > rowsBefore,
      'forwarded copy of the received message is added');
  };
  await forwardReceived();
  const peerLiveSource = desktop.getByLabel('消息历史').locator('[data-forward-source="live"]').last();
  await peerLiveSource.waitFor();
  await waitForNumber(async () => (await peerLiveSource.innerText()).includes(receiverDisplayName) ? 1 : 0, value => value === 1,
    'my live source setting is used when another user forwards my message');
  await pool.execute('UPDATE users SET forward_privacy = 1 WHERE account_id = UUID_TO_BIN(?)', [receiver.id]);
  await pool.execute('UPDATE users SET forward_privacy = 0 WHERE account_id = UUID_TO_BIN(?)', [sender.id]);
  await forwardReceived();
  const peerSnapshotSource = desktop.getByLabel('消息历史').locator('[data-forward-source="snapshot"]').last();
  await peerSnapshotSource.waitFor();
  assert.ok((await peerSnapshotSource.innerText()).includes(receiverDisplayName), 'my snapshot setting is used when another user forwards my message');
  const receiverRenamed = receiverDisplayName + '-被转发后改名';
  await pool.execute('UPDATE users SET nickname = ? WHERE account_id = UUID_TO_BIN(?)', [receiverRenamed, receiver.id]);
  await desktop.reload();
  await desktop.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
  const peerLiveAfter = desktop.getByLabel('消息历史').locator('[data-forward-source="live"]').last();
  const peerSnapshotAfter = desktop.getByLabel('消息历史').locator('[data-forward-source="snapshot"]').last();
  await peerLiveAfter.waitFor();
  await peerSnapshotAfter.waitFor();
  await waitForNumber(async () => (await peerLiveAfter.innerText()).includes(receiverRenamed) ? 1 : 0, value => value === 1,
    'another user forwarding my message still follows my renamed profile');
  assert.ok((await peerSnapshotAfter.innerText()).includes(receiverDisplayName), 'my snapshot keeps the old name even after I rename');
  assert.equal((await peerSnapshotAfter.innerText()).includes(receiverRenamed), false);
  await pool.execute('UPDATE users SET nickname = ? WHERE account_id = UUID_TO_BIN(?)', [receiverProfile.nickname, receiver.id]);
  await pool.execute('UPDATE users SET forward_privacy = 0 WHERE account_id = UUID_TO_BIN(?)', [receiver.id]);

  mark('delete message and restore from message trash settings');
  const deletedText = '删除与恢复测试消息';
  await forwardComposer.fill(deletedText);
  await desktop.getByRole('button', { name: '发送', exact: true }).click();
  await desktop.getByText(deletedText, { exact: true }).waitFor({ timeout: 10_000 });
  const afterDelete=desktopList.getByText('删除后方定位行',{exact:true});
  await forwardComposer.fill('删除后方定位行');
  await desktop.getByRole('button', {name:'发送',exact:true}).click();
  await afterDelete.waitFor();
  const deleteRow = desktop.locator('[data-seq]').filter({ hasText: deletedText }).last();
  await deleteRow.getByRole('button', { name: '更多消息操作' }).click();
  await desktop.getByRole('menuitem', { name: '删除', exact: true }).click();
  const deleteDialog = desktop.getByRole('dialog', { name: '删除消息' });
  await deleteDialog.waitFor();
  const deleteBasis=await rowTop(afterDelete);
  await deleteDialog.getByRole('button', { name: '删除', exact: true }).click();
  await desktop.getByText(deletedText, { exact: true }).waitFor({ state: 'detached' });
  assert.ok(Math.abs(await rowTop(afterDelete)-deleteBasis)<=1,'delete moved the following row');
  const trashPage = await desktop.context().newPage();
  trashPage.setDefaultTimeout(20_000);
  trashPage.on('pageerror', error => pageErrors.push(error.message));
  await trashPage.goto(base + '/settings/messages');
  const trashEntry = trashPage.getByRole('link', { name: /消息回收站/ });
  await trashEntry.waitFor();
  await trashEntry.click();
  await trashPage.waitForURL('**/settings/messages/trash');
  await trashPage.locator('[aria-current="page"]').filter({ hasText: '消息回收站' }).waitFor();
  const trashItem = trashPage.locator('[data-trash-item]').filter({ hasText: deletedText });
  await trashItem.waitFor();
  await trashPage.locator('[data-trash-day]').first().waitFor();
  const trashConversation = trashPage.locator('[data-message-trash] form [data-choice-trigger]');
  await selectChoice(trashConversation, conversationId);
  assert.equal(await trashConversation.getAttribute('data-choice-trigger'), conversationId);
  const filteredTrash = trashPage.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === EP.messageTrash && response.request().method() === 'GET'
      && url.searchParams.get('conversation_id') === conversationId;
  });
  await trashPage.getByRole('button', { name: '筛选', exact: true }).click();
  await filteredTrash;
  await trashPage.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await trashItem.waitFor();
  await waitForNumber(async () => await trashItem.locator('[data-message-at][data-row-key]').count(), count => count === 1,
    'trash entry reuses the normal message bubble after the filtered reload');
  await trashItem.getByRole('button', { name: /恢复消息/ }).click();
  await trashItem.waitFor({ state: 'detached' });
  await trashPage.goto(base + '/settings/messages');
  await trashPage.getByText('聊天记录卡片', { exact: true }).waitFor();
  const trashLink = trashPage.locator('[data-message-settings] a[href="/settings/messages/trash"]');
  const recordRow = trashPage.locator('[data-setting-row="forward-cards"]');
  const searchOrder = trashPage.locator('[data-setting-row="search-order"]');
  await searchOrder.waitFor();
  const divider = (row: typeof recordRow) => row.evaluate(node => {
    const line = getComputedStyle(node, '::before');
    return line.content === 'none' ? '0px' : line.height;
  });
  assert.ok(await trashLink.evaluate(node => {
    const panel = node.parentElement!;
    return node.clientWidth === panel.clientWidth && getComputedStyle(node).marginInlineStart === '0px';
  }), 'navigation feedback reaches both edges of the settings card');
  assert.equal(await divider(recordRow), '1px', 'forward rows have a fine divider');
  assert.equal(await divider(searchOrder), await divider(recordRow), 'same divider in search and forwarding groups');
  assert.equal(await divider(trashLink), '0px', 'standalone navigation row has no duplicate divider');
  await trashPage.goto(desktop.url());
  await trashPage.getByText(deletedText, { exact: true }).waitFor({ timeout: 20_000 });
  await trashPage.close();
  await desktop.bringToFront();

  mark('sealed search, older history and compact record navigation');
  const searchPage = await desktop.context().newPage();
  searchPage.on('pageerror', error => pageErrors.push(error.message));
  searchPage.setDefaultTimeout(25_000);
  await searchPage.goto(base + '/messages');
  const box = searchPage.locator('[data-search-box]');
  await box.getByRole('button', { name: '添加', exact: true }).click();
  await searchPage.getByRole('menuitem', { name: '添加好友' }).click();
  const discovery = searchPage.getByRole('dialog',{name:'添加好友'});
  await discovery.getByRole('textbox',{name:'用户名或昵称'}).fill(receiver.name.slice(0,-1));
  await discovery.locator('[data-friend="'+receiver.id+'"]').getByRole('button',{name:'发消息'}).waitFor();
  assert.equal(await discovery.locator('[data-friend="'+receiver.id+'"]').count(),1);
  mark('sealed requests replace the pending entry and cancel clears the recipient badge');
  const {id:applicant, name:directoryHandle} = outsider;
  const inbox = await login(outsider, 1280);
  const navigation = inbox.getByRole('navigation',{name:'主导航'});
  await inbox.getByRole('button',{name:'展开侧栏'}).click();
  await navigation.getByRole('link',{name:'好友',exact:true}).click();
  await inbox.locator('[data-friend-actions]').waitFor();
  const inboxBadge = inbox.locator('[data-friend-actions] [data-navigation-badge]');
  const friendsBadge = navigation.locator('[data-request-total]');
  const messageBadge = navigation.locator('[data-unread-total]');
  const verifyBadges = async (incoming: number) => {
    for (const badge of [friendsBadge,inboxBadge]) {
      await badge.waitFor({state:incoming ? 'visible' : 'detached'});
      if (!incoming) continue;
      assert.equal(await badge.innerText(),String(incoming));
      assert.ok(await badge.evaluate(el=>{
        const rect=el.getBoundingClientRect();
        return rect.width>=12 && rect.height>=12 && rect.left>=0 && rect.top>=0 &&
          rect.right<=innerWidth && rect.bottom<=innerHeight;
      }),'request count must be inside the viewport');
    }
    assert.equal(await messageBadge.count(),0,'friend requests must not count as unread messages');
    assert.equal(await inbox.getByText('连接失败',{exact:true}).count(),0,'recipient shows a connection failure');
  };
  await verifyBadges(0);
  const captureBadges = process.env.CLOSECHAT_TEST_SCREENSHOTS === 'requests';
  try {
    await discovery.getByRole('textbox',{name:'用户名或昵称'}).fill(directoryHandle);
    const person = discovery.locator('[data-friend="'+applicant+'"]');
    for (const [name,path,count] of [
      ['发送申请',EP.friends.request,1], ['重新申请',EP.friends.request,1], ['撤销申请',EP.friends.cancel,0],
    ] as const) {
      const note = name === '重新申请' ? '这次重新填写验证信息' : '你好，来自读书会。';
      let confirm = person.getByRole('button',{name});
      if (path === EP.friends.request) {
        await confirm.click();
        const dialog = searchPage.getByRole('dialog',{name:'申请添加好友'});
        const field = dialog.getByRole('textbox',{name:'验证信息'});
        await field.fill(note);
        assert.equal(await store.directory.incoming(applicant),name === '发送申请' ? 0 : 1);
        confirm = dialog.getByRole('button',{name:'发送',exact:true});
      }
      const [reply] = await Promise.all([
        searchPage.waitForResponse(response => new URL(response.url()).pathname === path),
        confirm.click(),
      ]);
      assert(!reply.request().postData()?.includes(note));
      assert(!(await reply.text()).includes(note));
      assert.equal(reply.status(),200,name);
      assert.equal(await store.directory.incoming(applicant),count,name);
      await verifyBadges(count);
      if (captureBadges && name !== '重新申请') {
        await inbox.mouse.move(720,360);
        const stage = count ? 'received' : 'cancelled';
        await inbox.screenshot({path:'.local/friend-requests-'+stage+'.png',animations:'disabled'});
        if (count) {
          await inbox.setViewportSize({width:390,height:780});
          await verifyBadges(count);
          await inbox.screenshot({path:'.local/friend-requests-mobile.png',animations:'disabled'});
          await inbox.setViewportSize({width:1280,height:780});
        }
      }
      const received = await store.directory.page(applicant,{scope:'requests',text:''},true,async()=>({}));
      assert.equal(received.total,count);
      if (count) {
        assert.deepEqual(received.items[0]?.request,{outgoing:false,expired:false,verification:note});
        const sent = await store.directory.page(sender.id,{scope:'requests',text:directoryHandle},true,async()=>({}));
        assert.deepEqual(sent.items[0]?.request,{outgoing:true,expired:false,verification:note});
      }
    }
    await person.getByRole('button',{name:'发送申请'}).waitFor();
    const year = new Date().getFullYear();
    const {today} = await readCalendar(pool,sender.id,sender.id,year);
    const shared = await readCalendar(pool,receiver.id,sender.id,year,today);
    await assert.rejects(readCalendar(pool,applicant,sender.id,year,today),/not_found/);
    const incomingActivity = shared.detail?.conversations.find(row => row.id === conversationId);
    assert.ok(incomingActivity && incomingActivity.messages > 0);
    assert.deepEqual(incomingActivity.target,{kind:'direct',counterpart:'viewer'});
    const outgoingActivity = await readCalendar(pool,sender.id,sender.id,year,today);
    assert.deepEqual(outgoingActivity.detail?.conversations.find(row=>row.id===conversationId)?.target,
      {kind:'direct',counterpart:{accountId:receiver.id,username:receiver.name}});
    assert.equal(shared.detail?.own,undefined);
    const [original] = await pool.execute('SELECT profile_visibility FROM users WHERE account_id=UUID_TO_BIN(?)',[sender.id]);
    const visibility = (original as {profile_visibility:string}[])[0]!.profile_visibility;
    try {
      await pool.execute("UPDATE users SET profile_visibility='public' WHERE account_id=UUID_TO_BIN(?)",[sender.id]);
      const unrelated = await readCalendar(pool,applicant,sender.id,year,today);
      assert.deepEqual(unrelated.detail?.conversations,[]);
      assert.equal(unrelated.detail?.own,undefined);
      assert.equal(JSON.stringify(unrelated).includes(conversationId),false);
    } finally {
      await pool.execute('UPDATE users SET profile_visibility=? WHERE account_id=UUID_TO_BIN(?)',[visibility,sender.id]);
    }
  } finally {
    await inbox.context().close();
  }
  await searchPage.goBack();
  await box.waitFor();
  async function enterSearch(word: string) {
    const open = box.getByRole('button', { name: '打开搜索' });
    const input = searchPage.getByRole('textbox', { name: '搜索联系人和聊天记录' });
    const alreadyOpen = await input.waitFor({ state: 'visible', timeout: 800 }).then(() => true, () => false);
    if (!alreadyOpen) await open.click();
    await input.waitFor({ state: 'visible' });
    await input.click();
    await input.fill(word);
  }
  const searchPanel = searchPage.locator('[data-search-results]');
  await enterSearch('多转测试');
  await searchPanel.getByRole('button', { name: '更多聊天记录' }).click();
  const searchDialog = searchPage.getByRole('dialog', { name: '聊天记录' });
  await searchDialog.locator('[data-search-hit]').filter({ has: searchPage.locator('[data-forward-card]') }).first().waitFor();
  await searchDialog.locator('[data-search-hit] mark').first().waitFor();
  await searchDialog.locator('[data-separator]').first().waitFor({ state: 'attached' });
  await searchDialog.locator('[data-floating-time]').waitFor({ state: 'attached' });
  assert.ok(await searchDialog.locator('[data-separator]').count());
  assert.equal(await searchDialog.locator('[data-floating-time]').count(), 1);
  const wireSearch = searchPage.waitForResponse(response => new URL(response.url()).pathname === EP.search);
  await searchDialog.getByRole('textbox', { name: '搜索聊天记录' }).fill('远引锚点');
  const raw = await wireSearch;
  assert.equal(raw.status(), 200);
  assert.deepEqual(Object.keys(raw.request().postDataJSON()), ['ciphertext']);
  assert.deepEqual(Object.keys((await raw.json()).data), ['ciphertext']);
  assert.equal(searchPage.url().includes(encodeURIComponent('远引锚点')), false);
  await searchDialog.locator('[data-search-hit="128"]').click();
  await searchPage.locator('[aria-label="消息历史"] [data-seq="128"]').waitFor();
  await searchPage.waitForFunction(() => document.activeElement?.getAttribute('data-seq') === '128');
  await searchPage.setViewportSize({ width: 320, height: 740 });
  await searchPage.waitForFunction(() => {
    const composer = document.querySelector<HTMLElement>('[data-chat-composer]');
    const handle = document.querySelector<HTMLElement>('[aria-label="调整发送区域高度"]');
    if (!composer || !handle || window.getComputedStyle(handle).display !== 'none') return false;
    const rect = composer.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.width <= window.innerWidth;
  });
  await searchPage.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const anchored = searchPage.locator('[aria-label="消息历史"] [data-seq="128"]');
  const narrowComposer = await searchPage.locator('[data-chat-composer]').boundingBox();
  const bubble = anchored.getByText('远端引用锚点', { exact: true });
  await bubble.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await longPress(bubble);
  await searchPage.locator('[data-bubble-menu="bubble"]').waitFor();
  await searchPage.getByRole('menuitem', { name: '选择消息', exact: true }).click();
  await searchPage.locator('[data-selection-bar]').waitFor();
  assert.equal(await anchored.getAttribute('aria-checked'), 'true');
  const narrowBarLocator = searchPage.locator('[data-selection-bar]');
  await waitForNumber(async () => {
    const box = await narrowBarLocator.boundingBox();
    return box && narrowComposer ? Math.abs(box.height - narrowComposer.height) : 999;
  }, difference => difference < 20, 'narrow selection bar keeps the narrowed composer height');
  const narrowBar = await narrowBarLocator.boundingBox();
  assert.ok(narrowBar && narrowComposer && Math.abs(narrowBar.height - narrowComposer.height) < 20);
  await anchored.click({ position: { x: 5, y: 12 } });
  await searchPage.locator('[data-selection-bar]').waitFor({ state: 'detached' });

  mark('touch anchors on very tall messages and selection across reflow');
  const tallBubble = searchPage.locator('[data-message-history] [data-seq="129"] [data-message-bubble]');
  const nextBubble = searchPage.locator('[data-message-history] [data-seq="130"] [data-message-bubble]');
  mark('keeping the following message fixed through asynchronous collapse and expansion');
  await nextBubble.evaluate(node=>node.scrollIntoView({block:'center'}));
  const settledTop=()=>nextBubble.evaluate(async node=>{
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    return node.getBoundingClientRect().top;
  });
  const basis=await settledTop();
  for(const height of ['42px','']){
    await tallBubble.evaluate((node,height)=>{
      const wrapper=node.closest<HTMLElement>('[data-timeline-row]')!;
      wrapper.style.height=height;
      wrapper.style.overflow=height?'hidden':'';
    },height);
    const landed=await settledTop();
    const range=await nextBubble.evaluate(node=>{
      const list=node.closest('[data-message-history]')!;
      return [list.scrollTop,list.scrollHeight,list.clientHeight];
    });
    assert.ok(Math.abs(landed-basis)<=1,'following row should remain within one CSS pixel '+JSON.stringify({basis,landed,height,range}));
  }
  const point = await tallBubble.evaluate(node => {
    node.scrollIntoView({ block: 'center' });
    const rect = node.getBoundingClientRect();
    const viewport = node.closest('[data-message-history]')!.getBoundingClientRect();
    if (rect.top >= viewport.top || rect.bottom <= viewport.bottom) throw new Error('fixture must span the viewport');
    return { x: rect.left + rect.width / 2, y: viewport.top + viewport.height * 0.35 };
  });
  const pointMenu = searchPage.locator('[data-bubble-menu="point"]');
  async function checkPointMenu(y: number) {
    await pointMenu.waitFor();
    await waitForNumber(() => pointMenu.evaluate((node, y) => {
      const rect = node.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > innerHeight + 1 || rect.left < 0 || rect.right > innerWidth + 1) return Infinity;
      return Math.min(Math.abs(rect.top - y), Math.abs(rect.bottom - y));
    }, y), distance => distance < 24, 'tall bubble menu is fully visible beside the pointer');
    await searchPage.keyboard.press('Escape');
    await pointMenu.waitFor({ state: 'hidden' });
  }
  await searchPage.mouse.click(point.x, point.y);
  await checkPointMenu(point.y);
  const low = { x: point.x, y: point.y + 220 };
  await longPress(tallBubble, low);
  await checkPointMenu(low.y);
  await nextBubble.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await nextBubble.click();
  await searchPage.locator('[data-bubble-menu="bubble"]').waitFor();
  const topBefore = await nextBubble.evaluate(node => node.getBoundingClientRect().top);
  const heightBefore = await tallBubble.evaluate(node => node.getBoundingClientRect().height);
  await searchPage.getByRole('menuitem', { name: '选择消息', exact: true }).click();
  await searchPage.locator('[data-selection-bar]').waitFor();
  await searchPage.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const heightAfter = await tallBubble.evaluate(node => node.getBoundingClientRect().height);
  assert.ok(Math.abs(heightBefore - heightAfter) > 50, 'preceding message must actually reflow');
  const motion = await nextBubble.evaluate((node, top) => Math.abs(node.getBoundingClientRect().top - top) * devicePixelRatio, topBefore);
  assert.ok(motion <= 1, 'selected bubble top moved ' + motion + ' physical pixels');
  await searchPage.getByRole('button', { name: '取消选择' }).click();
  await searchPage.locator('[data-selection-bar]').waitFor({ state: 'detached' });
  await searchPage.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const motionAfterExit = await nextBubble.evaluate((node, top) =>
    Math.abs(node.getBoundingClientRect().top - top) * devicePixelRatio, topBefore);
  assert.ok(motionAfterExit <= 1, 'selected bubble top moved after exiting selection by ' + motionAfterExit + ' physical pixels');
  await searchPage.goto(base + '/messages');
  await enterSearch('');
  await searchPanel.locator('[data-search-peer]').first().waitFor();
  await searchPanel.getByRole('button', { name: '清空最近搜索' }).click();
  await searchPanel.getByText('暂无最近搜索').waitFor();
  await enterSearch(receiver.name);
  await searchPanel.getByRole('button', { name: '更多联系人' }).click();
  await searchPage.locator('[data-search-page] [data-search-peer] mark').first().waitFor();
  assert.equal(new URL(searchPage.url()).pathname, '/messages/search/contacts');
  await searchPage.goBack();
  await enterSearch('多选转发测试');
  await searchPanel.getByRole('button', { name: '更多聊天记录' }).click();
  await searchPage.locator('[data-search-page] [data-search-peer]').first().click();
  await searchPage.locator('[data-search-page] [data-search-hit]').first().waitFor();
  assert.equal(new URL(searchPage.url()).pathname, '/messages/search/records/' + conversationId);
  assert.equal(await searchPage.locator('[data-search-box]').evaluate(el => !!el.closest('[inert]')), true);
  for (const width of [320, 600, 960]) {
    await searchPage.setViewportSize({ width, height: 740 });
    await searchPage.locator('[data-search-timeline]').waitFor();
    await searchPage.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth);
  }

  await searchPage.goto(base + '/messages');
  await enterSearch('移动端文字在前');
  await searchPanel.getByRole('button', { name: '更多聊天记录' }).click();
  const imageSearchDialog = searchPage.getByRole('dialog', { name: '聊天记录' });
  const imageHit = imageSearchDialog.locator('[data-search-hit]').filter({ hasText: '移动端文字在前' }).first();
  await imageHit.waitFor();
  const imageSearchUrl = searchPage.url();
  const searchPreviewImage = imageHit.locator('[data-media-preview] img');
  await searchPreviewImage.waitFor({ timeout: 20_000 });
  await waitForNumber(async () => await searchPreviewImage.evaluate(async node => {
    const image = node as HTMLImageElement;
    await image.decode();
    return image.naturalWidth;
  }), width => width > 0, 'search result preview image loads through the shared chat media pipeline');
  await imageHit.locator('[data-media-preview]').getByRole('button', { name: '查看大图' }).click();
  const searchImageViewer = searchPage.getByRole('dialog', { name: '聊天图片' });
  await searchImageViewer.waitFor();
  const searchLargeImage = searchImageViewer.getByAltText('聊天图片大图');
  await searchLargeImage.waitFor();
  await waitForNumber(async () => await searchLargeImage.evaluate(async node => {
    const image = node as HTMLImageElement;
    await image.decode();
    return image.naturalWidth;
  }), width => width > 0, 'search result preview opens the shared full image viewer');
  assert.equal(searchPage.url(), imageSearchUrl,
    'opening a search result image does not navigate into the chat');
  await searchImageViewer.getByRole('button', { name: '关闭', exact: true }).click();
  await searchImageViewer.waitFor({ state: 'detached' });
  await searchPage.close();
  await desktop.bringToFront();

  mark('top tabs preserve chat and files scroll positions');
  await desktop.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[aria-label="消息历史"]');
    if (scroller) scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - Math.max(180, scroller.clientHeight * 0.6));
  });
  const anchorBeforeTabs = await chatAnchor();
  assert.ok(anchorBeforeTabs, 'chat reading anchor missing before switching tabs');
  await desktop.getByRole('link', { name: '文件', exact: true }).click();
  await desktop.getByRole('region', { name: '文件管理' }).waitFor();
  const tabFileScroller = desktop.locator('[data-files-scroll]');
  await tabFileScroller.locator('[data-file-id]').first().waitFor();
  await tabFileScroller.evaluate(node => {
    node.scrollTop = Math.max(0, (node.scrollHeight - node.clientHeight) * 0.45);
  });
  const fileAnchor = () => tabFileScroller.evaluate(node => {
    const top = node.getBoundingClientRect().top;
    const items = Array.from(node.querySelectorAll<HTMLElement>('[data-file-id]'));
    // 与 files.tsx 的 captureScroll 使用同一可见锚点：粘性日期头下方 42px 内的项不参与锚定。
    const item = items.find(candidate => candidate.getBoundingClientRect().bottom > top + 42);
    return item ? { id: item.dataset.fileId, offset: Math.round(item.getBoundingClientRect().top - top) } : null;
  });
  const anchorBeforeTabsFile = await fileAnchor();
  assert.ok(anchorBeforeTabsFile, 'file reading anchor missing before switching tabs');
  await desktop.getByRole('link', { name: '消息', exact: true }).click();
  await desktop.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
  await waitForNumber(async () => {
    const current = await chatAnchor();
    if (!current || current.seq !== anchorBeforeTabs.seq) return 999;
    return Math.abs(current.offset - anchorBeforeTabs.offset);
  }, difference => difference <= 8, 'restore chat scroll after switching to files and back');
  await desktop.getByRole('link', { name: '文件', exact: true }).click();
  await desktop.getByRole('region', { name: '文件管理' }).waitFor();
  await tabFileScroller.locator('[data-file-id]').first().waitFor();
  await waitForNumber(async () => {
    const current = await fileAnchor();
    if (!current || current.id !== anchorBeforeTabsFile.id) return 999;
    return Math.abs(current.offset - anchorBeforeTabsFile.offset);
  }, difference => difference <= 8, 'restore files scroll after switching to messages and back');
  await desktop.getByRole('link', { name: '消息', exact: true }).click();
  await desktop.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });

  // Chat contributions need an active conversation. Preserve the subsequent
  // non-friend send rejection and joined-tab assertions in their own phase.
  await verifyPlugins(desktop, conversationId, imageSeq, 129);
  await desktop.goto(base + '/messages/' + conversationId);
  await desktop.locator('[aria-label="输入消息"][contenteditable=true]').waitFor();
  await verifyComposer(desktop, base, conversationId, mark, stickerGate, async (ordinary, sticker) => {
    const result = await store.forward({ conversationId, sourceConversationId: conversationId,
      senderAccountId: sender.id, senderDeviceId: sender.deviceId, clientMsgId: 'picker-group',
      seqs: [ordinary, sticker], mode: 'group', includeSource: true, now: Date.now() });
    const group = await store.forwardGroup(sender.id, conversationId, result.messages[0]!.content!.forward_group!.group_id);
    assert.equal(group?.items[0]?.text, '[图片]');
    assert.equal(group?.items[1]?.images[0]?.presentation, 'sticker');
    assert.notEqual(group?.items[0]?.images[0]?.id, group?.items[1]?.images[0]?.id);
    const text = '对方发来的落点测试';
    const peer = await store.append({ conversationId, senderAccountId: receiver.id, senderDeviceId: receiver.deviceId,
      clientMsgId: 'browser-mobile-landing', chatType: 'cloud', body: text, now: Date.now() });
    await desktop.reload();
    await verifyMobileLanding(desktop, conversationId, peer.stored.seq, text, store, gateway);
  });
  mark('full sticker library: settled flyout, bounded rows and independent preview and GIF requests');
  await verifyFullPicker(desktop, store, stickerGate);
  mark('pack installation, animated inline send and still quote');
  const observerPage = await login(receiver,320);
  try {
    await verifyPackPicker(desktop,stickerGate,observerPage,packReads,mark);
    assert.ok(packBatches.some(size => size > 1), 'the live grid must batch device tickets');
  } finally { await observerPage.context().close(); }
  // Revoke on the server only after the old client is actually ready to send.
  // Editable alone is insufficient while the shared socket catches up.
  await desktop.getByRole('textbox', { name: '输入消息' }).fill('非好友状态下不应发出');
  const sendBeforeRemoval=desktop.getByRole('button',{name:'发送',exact:true});
  await sendBeforeRemoval.and(desktop.locator(':enabled')).waitFor();

  // A late bootstrap can refresh friendship between a SQL update and the
  // click. Revoke after the encrypted request arrives, before the real write.
  const appendMessage=store.append;
  store.append=async function(input){
    if(input.conversationId===conversationId&&input.body==='非好友状态下不应发出'){
      store.append=appendMessage;
      await fixture.pool.execute(
        "UPDATE friends SET status = 'removed' WHERE (account_id = UUID_TO_BIN(?) AND friend_id = UUID_TO_BIN(?)) OR (account_id = UUID_TO_BIN(?) AND friend_id = UUID_TO_BIN(?))",
        [sender.id,receiver.id,receiver.id,sender.id]);
    }
    return appendMessage.call(store,input);
  };
  await sendBeforeRemoval.click();
  const blocked = desktop.getByRole('dialog');
  await blocked.getByText('请先添加对方为好友').waitFor();
  await blocked.getByRole('button', { name: '知道了' }).click();

  await desktop.goto(base + '/messages/' + conversationId);
  await desktop.getByRole('textbox',{name:'输入消息'}).waitFor();

  mark('shared session across tabs and logout');
  const browserContext = desktop.context();
  const route = desktop.url();
  const count = socketStarts.get(sender.id);
  const secondTab = await browserContext.newPage();
  const thirdTab = await browserContext.newPage();
  await Promise.all([secondTab.goto(route), thirdTab.goto(route)]);
  mark('joined tabs: waiting for history');
  for (const page of [secondTab, thirdTab]) {
    page.setDefaultTimeout(20_000);
    await page.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
    await page.getByText('你们已不是好友，历史消息仍然保留。', { exact: true }).waitFor({ timeout: 20_000 });
  }
  assert.equal(socketStarts.get(sender.id), count, 'joining tabs do not authenticate another physical connection');
  mark('closing owner and reloading follower');
  await desktop.close();
  await thirdTab.reload();
  await thirdTab.getByRole('textbox', { name: '输入消息' }).waitFor({ timeout: 20_000 });
  assert.equal(socketStarts.get(sender.id), count, 'closing the first tab leaves the shared socket alive');
  mark('logout confirmation');
  await secondTab.getByRole('button', { name: '账户菜单' }).click();
  await secondTab.getByRole('menuitem', { name: '退出登录' }).click();
  await secondTab.getByRole('dialog', { name: '退出登录' }).getByRole('button', { name: '退出', exact: true }).click();
  mark('waiting for both login routes');
  await Promise.all([secondTab.waitForURL('**/login', { timeout: 20_000 }), thirdTab.waitForURL('**/login', { timeout: 20_000 })]);
  const motionContext = await browser.newContext({ viewport: { width: 960, height: 780 }, reducedMotion: 'no-preference' });
  try {
    const motionPage = await motionContext.newPage();
    motionPage.on('pageerror', error => pageErrors.push(error.message));
    await submitLogin(motionPage, sender.name, password);
    await motionPage.getByRole('button', { name: '稍后再说，先进入聊天' }).click();
    const peerName = users.find(entry => entry.id !== sender.id)!.name;
    await motionPage.getByRole('region', { name: '会话列表' }).getByRole('button', { name: peerName, exact: true })
      .getByText(peerName, { exact: true }).click();
    const motionCard = motionPage.locator('[data-forward-card]').last();
    await motionCard.waitFor({ timeout: 20_000 });
    await motionPage.evaluate(() => {
      const store = window as unknown as { __routeStates: string[] };
      store.__routeStates = [];
      const record = () => {
        const states = Array.from(document.querySelectorAll('[data-route-state]'))
          .map(element => element.getAttribute('data-route-state'));
        if (states.includes('leaving') && !store.__routeStates.includes('leaving')) store.__routeStates.push('leaving');
      };
      new MutationObserver(record).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-route-state'] });
      record();
    });
    await motionCard.click();
    await motionPage.waitForURL(url => url.pathname.includes('/forward/'));
    await motionPage.locator('[data-forward-route]').waitFor();
    const states = await motionPage.evaluate(() => (window as unknown as { __routeStates: string[] }).__routeStates);
    assert.ok(states.includes('leaving'), 'opening a chat record must use the route transition animation');
  } finally {
    await motionContext.close();
  }

  assert.deepEqual(pageErrors, [], 'browser runtime errors');
}

async function verifyComposer(page: Page, base: string, conversation: string, mark: (label: string) => void,
  stickerGate: { preview?: Promise<void>; materialize?: Promise<void> }, landing: (ordinary: number, sticker: number) => Promise<void>) {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const root = page.locator('[data-chat-composer]');
  const editor = root.getByRole('textbox', { name: '输入消息' });
  const list = page.locator('[data-message-history]');
  const committed = list.locator('[data-send-state="sent"]');
  const path = '/messages/' + conversation;
  const size = (width: number) => page.setViewportSize({ width, height: 780 });
  await page.bringToFront();
  await size(960);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await editor.fill('保留拖入前的文字');
  await button('发送').and(page.locator(':enabled')).waitFor();
  const frames = Buffer.alloc(96 * 192 * 4);
  for (let y = 0; y < 192; y++) for (let x = 0; x < 96; x++) {
    const offset = (y * 96 + x) * 4;
    frames.fill(y < 96 ? 45 : 210, offset, offset + 3);
    frames[offset + 3] = Math.hypot(x - 48, (y % 96) - 48) <= 42 ? 255 : 0;
  }
  const gif = await sharp(frames,
    { raw: { width: 96, height: 192, pageHeight: 96, channels: 4 } }).gif({ delay: [100, 140], loop: 0 }).toBuffer();
  const drop = async (target: typeof editor, mixed = false) => {
    await target.evaluate((node, input) => {
      const dataTransfer = new DataTransfer();
      const bytes = Uint8Array.from(atob(input.data), c => c.charCodeAt(0));
      dataTransfer.items.add(new File([bytes], 'motion.gif', { type: 'image/gif' }));
      if (input.mixed) dataTransfer.items.add(new File(['x'], 'reject.txt', { type: 'text/plain' }));
      for (const type of ['dragenter', 'dragover', 'drop']) {
        const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
        if (node.dispatchEvent(event)) throw new Error('file navigation was not suppressed');
      }
    }, { mixed, data: gif.toString('base64') });
  };
  mark('desktop image drop, cancellation and sealed GIF send');
  await drop(editor, true);
  await page.getByText('无法拖入图片', { exact: true }).first().waitFor();
  assert.equal(await editor.locator('[data-draft-image]').count(), 0);
  await drop(editor);
  await editor.locator('[data-draft-image] img').waitFor();
  await editor.press('End');
  await editor.press('Backspace');
  await editor.locator('[data-draft-image]').waitFor({ state: 'detached' });
  const dialog = page.getByRole('dialog').filter({ hasText: 'motion.gif' });
  await drop(list);
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await drop(list);
  await dialog.getByRole('button', { name: '发送（1）' }).click();
  const playing = committed.locator('[data-gif="playing"]');
  await playing.last().waitFor({ timeout: 20_000 });
  assert.equal(await editor.textContent(), '保留拖入前的文字');
  const mime = await playing.last().locator('img').evaluate(async node => (await (await fetch((node as HTMLImageElement).src)).blob()).type);
  assert.equal(mime, 'image/gif');
  assert.equal(await playing.last().evaluate(el => !!el.closest('[data-sticker]')), false);
  const originalSeq = await playing.last().evaluate(node => Number(node.closest('[data-seq]')!.getAttribute('data-seq')));
  await playing.last().click();
  const collected = page.waitForResponse(response => new URL(response.url()).pathname === EP.stickers.collect);
  await button('添加到表情').click();
  assert.deepEqual(Object.keys((await (await collected).json()).data), ['ciphertext']);
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  // 只改变滚动距离，让真实账号表情先停在屏幕外的预取带。
  const gap = await page.addStyleTag({ content: '[data-library-grid]::before { content:""; flex:0 0 370px }' });
  const tickets: string[] = [];
  const watchSticker = (request: import('playwright').Request) => {
    const url = new URL(request.url()).pathname;
    if (url.startsWith(EP.stickers.root + '/') && url.endsWith('/ticket')) tickets.push(url);
  };
  page.on('request', watchSticker);
  await editor.press('Home');
  await editor.press('ArrowRight');
  await button('表情').click();
  const popup = page.locator('[data-input-popover]');
  await popup.getByRole('button', { name: '表情符号', pressed: true }).waitFor();
  await popup.getByRole('button', { name: '😀', exact: true }).click();
  assert.equal(await editor.textContent(), '保😀留拖入前的文字');
  await popup.getByRole('button', { name: '退格', exact: true }).click();
  assert.equal(await editor.textContent(), '保留拖入前的文字');
  assert.equal(tickets.length, 0, 'symbols must not request any account sticker');
  const verifyTabs = async (container: typeof popup) => {
    const bounds = await container.evaluate(el => {
      const panel = el.getBoundingClientRect();
      const tabs = el.querySelector('[aria-label="输入面板"]')!.getBoundingClientRect();
      return { centered: Math.abs(panel.left + panel.right - tabs.left - tabs.right) < 2,
        bottom: panel.bottom - tabs.bottom, height: panel.height, top: panel.top };
    });
    assert.ok(bounds.centered && bounds.bottom >= 6 && bounds.bottom <= 16 && bounds.height > 180 && bounds.top >= 0,
      'floating picker geometry ' + JSON.stringify(bounds));
  };
  await verifyTabs(popup);
  assert.equal(await popup.getByRole('button', { name: '关闭表情符号' }).count(), 0);
  if (process.env.CLOSECHAT_TEST_SCREENSHOTS === 'motion') await popup.screenshot({ path: '.local/picker-desktop.png' });
  let allowPreview!: () => void;
  stickerGate.preview = new Promise<void>(resolve => { allowPreview = resolve; });
  const grid = page.locator('[data-library-grid]');
  let allowCatalog!: () => void;
  const heldCatalog = new Promise<void>(resolve => { allowCatalog = resolve; });
  const catalogUrl = (url: URL) => url.pathname === EP.stickers.list;
  await page.route(catalogUrl, async route => { await heldCatalog; await route.continue(); });
  try {
    await popup.getByRole('button', { name: 'GIF', exact: true }).click();
    const pending = popup.getByRole('status', {name:'正在加载表情'});
    await pending.waitFor();
    assert.ok(await pending.locator('[role="progressbar"]').count());
    assert.equal(await pending.locator('[data-sticker-outline]').count(), 0);
    allowCatalog();
    const outline = grid.locator('[data-sticker-outline="alpha"]');
    await outline.waitFor({ state: 'attached' });
    assert.ok(await outline.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.width > 30 && Math.abs(box.width - box.height) < 1
        && getComputedStyle(el).maskImage.includes('data:image/svg+xml')
        && el.closest('button')!.getAttribute('aria-busy') === 'true';
    }), 'the sealed transparent preview must expose a shaped placeholder before media transfer');
  } finally {
    allowCatalog();
    await page.unroute(catalogUrl);
    allowPreview();
    delete stickerGate.preview;
  }
  const thumb = grid.locator('img').first();
  await thumb.waitFor({ state: 'attached' });
  const nearby = await thumb.evaluate(async node => {
    const image = node as HTMLImageElement;
    await image.decode();
    return { src: image.src, top: image.getBoundingClientRect().top, type: (await (await fetch(image.src)).blob()).type,
      bottom: image.closest('[data-library-grid]')!.getBoundingClientRect().bottom };
  });
  assert.ok(nearby.top > nearby.bottom && nearby.top - nearby.bottom < 160);
  assert.equal(nearby.type, 'image/webp');
  assert.equal(tickets.filter(path => path.endsWith('/preview/ticket')).length, 1);
  assert.equal(tickets.filter(path => path.endsWith('/original/ticket')).length, 0);
  await grid.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.waitForFunction(src => {
    const image = document.querySelector<HTMLImageElement>('[data-library-grid] img');
    return image && image.src !== src && image.complete && image.naturalWidth > 0;
  }, nearby.src);
  assert.equal(await thumb.evaluate(async node => (await (await fetch((node as HTMLImageElement).src)).blob()).type), 'image/gif');
  assert.equal(tickets.filter(path => path.endsWith('/original/ticket')).length, 1);
  assert.equal(tickets.filter(path => path.endsWith('/preview/ticket')).length, 1);
  page.off('request', watchSticker);
  await gap.evaluate(node => node.parentNode?.removeChild(node));
  const insertSticker = async () => {
    await button('插入表情').first().click();
    await editor.locator('[data-draft-image]').waitFor();
    await popup.waitFor({ state: 'hidden' });
    assert.ok(await editor.evaluate(el => {
      const selection = window.getSelection();
      if (document.activeElement !== el || !selection?.rangeCount || !selection.isCollapsed ||
          !el.contains(selection.anchorNode)) return false;
      const before = selection.getRangeAt(0).cloneRange();
      before.setStart(el, 0);
      return !!before.cloneContents().querySelector('[data-draft-image]');
    }), 'inserting a sticker must leave the caret after the image');
  };
  await insertSticker();
  await button('发送').click();
  const insertedSticker = committed.filter({ hasText: '保留拖入前的文字' }).locator('[data-sticker] [data-gif="playing"]');
  await insertedSticker.waitFor();
  const stickerSeq = await insertedSticker.evaluate(node => Number(node.closest('[data-seq]')!.getAttribute('data-seq')));
  await insertedSticker.click();
  await page.getByRole('dialog', { name: '动画表情' }).getByRole('button', { name: '关闭', exact: true }).click();
  assert.ok(await insertedSticker.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const image = node.querySelector('img')!;
    return rect.width <= 157 && rect.height <= 157 && getComputedStyle(image).objectFit === 'contain' && image.alt === '动画表情';
  }));
  await verifyInputTab(page, 'gif');
  mark('inserting the first sticker keeps the empty desktop editor ready for typing');
  await editor.focus();
  assert.equal(await editor.textContent(), '');
  let repeatLists = 0;
  const countCatalog = (req: import('playwright').Request) => { if (catalogUrl(new URL(req.url()))) repeatLists++; };
  page.on('request', countCatalog);
  await button('表情').click();
  await insertSticker();
  page.off('request', countCatalog);
  assert.equal(repeatLists,0,'a warm GIF picker must not reread the catalog');
  await page.keyboard.type('x');
  assert.ok(await editor.evaluate(el => el.textContent === 'x' && el.firstChild === el.querySelector('[data-draft-image]')));
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  assert.equal(await editor.locator('[data-draft-image]').count(), 0);
  assert.equal(await editor.textContent(), '');
  mark('cloud preference invalidates an open library and a narrow settings page');
  const settings = await page.context().newPage();
  try {
    await settings.setViewportSize({ width: 320, height: 780 });
    await settings.goto(base + '/settings/messages');
    const toggle = settings.getByRole('switch', { name: '桌面端点击表情直接发送' });
    await toggle.and(settings.locator(':enabled')).waitFor();
    assert.equal(await toggle.isChecked(), false);
    await button('表情').click();
    await button('插入表情').first().waitFor();
    await toggle.click();
    await button('发送表情').first().waitFor();
    await settings.reload();
    await settings.getByRole('switch', { name: '桌面端点击表情直接发送', checked: true }).waitFor();
    await page.bringToFront();
    // 会话内任一标签页都可能领取附件，物化请求不一定来自点击所在页。
    const materialized = page.context().waitForEvent('response', r => new URL(r.url()).pathname.endsWith('/materialize') && r.ok());
    await button('发送表情').first().click();
    assert.deepEqual(Object.keys((await (await materialized).json()).data), ['ciphertext']);
    await button('关闭表情库').click();
    await toggle.click();
    await settings.getByRole('switch', { name: '桌面端点击表情直接发送', checked: false }).waitFor();
  } finally { await settings.close(); }
  mark('large GIF poster, explicit download, authorized encrypted cache replay');
  await page.bringToFront();
  const large = await sharp(randomBytes(960 * 1920 * 3), { raw: { width: 960, height: 1920, pageHeight: 960, channels: 3 } })
    .gif({ delay: [100, 140], loop: 0, effort: 1, dither: 0 }).toBuffer();
  assert.ok(large.length > 1536 * 1024 && large.length < 10 * 1024 * 1024);
  await root.locator('input[type=file]').first().setInputFiles({ name: 'large.gif', mimeType: 'image/gif', buffer: large });
  await editor.locator('[data-draft-image]').waitFor();
  await button('发送').click();
  const poster = committed.getByRole('button', { name: /^加载动图 .* MiB$/ });
  await poster.waitFor({ timeout: 20_000 });
  const id = await poster.evaluate(el => el.closest('[data-media-preview]')?.getAttribute('data-media-preview'));
  assert.ok(id);
  const original = EP.media.object(id, 'original');
  const requests: string[] = [];
  const watch = (req: import('playwright').Request) => {
    const url = new URL(req.url());
    if (url.pathname === original || url.pathname === EP.media.download(id, 'original') ||
      (url.pathname.endsWith('/original.enc') && req.method() === 'GET')) requests.push(url.pathname);
  };
  page.on('request', watch);
  await page.reload();
  await poster.waitFor();
  assert.equal(requests.filter(route => route.includes(id)).length, 0);
  await poster.click();
  const cached = list.locator('[data-media-preview="' + id + '"] [data-gif="playing"]');
  await cached.waitFor();
  assert.ok(requests.includes(EP.media.download(id, 'original')));
  requests.length = 0;
  await page.reload();
  await cached.waitFor();
  assert.ok(requests.includes(EP.media.download(id, 'original')));
  assert.equal(requests.filter(route => route.includes(id) && !route.endsWith('/ticket')).length, 0);
  page.off('request', watch);
  mark('cached large GIF plays in the library and a newly materialized sticker without another original');
  await cached.click();
  const added = page.waitForResponse(response => new URL(response.url()).pathname === EP.stickers.collect);
  await button('添加到表情').click();
  assert.ok((await added).ok());
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
  const originalReads: string[] = [];
  const countOriginal = (request: import('playwright').Request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && /\/original(?:\.enc)?$/.test(path)) originalReads.push(path);
  };
  page.on('request', countOriginal);
  try {
    await button('表情').click();
    await grid.getByRole('button', { name: '插入表情' }).first().waitFor();
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>('[data-library-grid] img')?.naturalWidth === 960);
    assert.equal(await thumb.evaluate(async node => (await (await fetch((node as HTMLImageElement).src)).blob()).type), 'image/gif');
    await insertSticker();
    await button('发送').click();
    await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLImageElement>(
      '[data-send-state="sent"] [data-sticker] [data-gif="playing"] img')).some(img => img.naturalWidth === 960));
    assert.deepEqual(originalReads, []);
    await button('表情').click();
    await popup.getByRole('button', { name: '管理', exact: true }).click();
    await grid.getByRole('button', { name: '删除表情' }).first().click();
    const confirmation = page.getByRole('dialog').filter({ hasText: '删除表情' });
    await confirmation.getByRole('button', { name: '删除', exact: true }).click();
    await confirmation.waitFor({ state: 'hidden' });
    if (!await popup.isVisible()) await button('表情').click();
    await popup.getByText('1/100', { exact: true }).waitFor();
    await button('关闭表情库').click();
  } finally { page.off('request', countOriginal); }
  mark('mobile symbol geometry, grapheme backspace, direct library send and input-to-bubble transition');
  const settled = () => root.evaluate(async el => {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    await Promise.all(el.getAnimations({ subtree: true }).filter(a => a.effect?.getTiming().iterations === 1)
      .map(a => a.finished.catch(() => undefined)));
  });
  await size(320);
  const face = root.locator('[data-input-symbol]');
  await face.waitFor();
  await settled();
  const restored = await face.boundingBox();
  assert.ok(restored && Math.abs(restored.width - 23) < 1 && Math.abs(restored.height - 19) < 1);
  await button('表情').click();
  const panel = page.locator('[data-input-panel]');
  await panel.getByRole('button', { name: 'GIF', pressed: true }).waitFor();
  await panel.getByRole('button', { name: '表情符号', exact: true }).click();
  await verifyInputTab(page, 'symbols');
  await button('切换到键盘').click();
  await panel.waitFor({ state: 'hidden' });
  await settled();
  for (const width of [320, 548, 600]) {
    await size(width);
    await root.locator('[data-input-symbol]').waitFor();
    await settled();
    const error = await root.locator('[data-input-symbol]').evaluate(node => {
      const a = node.getBoundingClientRect(), b = node.closest('button')!.getBoundingClientRect();
      return Math.max(Math.abs(a.x + a.width / 2 - b.x - b.width / 2), Math.abs(a.y + a.height / 2 - b.y - b.height / 2));
    });
    assert.ok(error < 1, 'smile icon centered inside its own button at ' + width);
    const image = await root.getByRole('button', { name: '选择图片', exact: true }).evaluate(button => {
      const hit = button.getBoundingClientRect();
      const glyph = button.querySelector('svg path')!.getBoundingClientRect();
      const face = button.closest('[data-chat-composer]')!.querySelector('[data-input-symbol]')!.getBoundingClientRect();
      return { target: [hit.width, hit.height], width: glyph.width, height: glyph.height,
        dx: (glyph.left + glyph.right - hit.left - hit.right) / 2,
        dy: (glyph.top + glyph.bottom - face.top - face.bottom) / 2, difference: glyph.height - face.height };
    });
    assert.deepEqual(image.target, [40, 40]);
    assert.ok(Math.abs(image.width - 22) < 1 && Math.abs(image.height - 22) < 1
      && Math.abs(image.dx) < 1 && Math.abs(image.dy) < 1 && Math.abs(image.difference) <= 1.5,
      'image outline should align with the smile at ' + width + ' ' + JSON.stringify(image));
    if (process.env.CLOSECHAT_TEST_SCREENSHOTS === 'motion') {
      await page.screenshot({ path: '.local/send-image-' + width + '.png', clip: { x: 0, y: 690, width, height: 90 } });
    }
  }
  await size(320);
  for (let index = 0; index < 3; index++) {
    await editor.fill('不开心');
    await button('发送').click();
    await committed.getByText('不开心', { exact: true }).nth(index).waitFor();
  }
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await root.evaluate(el => {
    const motions = new Set<string>();
    Object.assign(el, { __motions: motions });
    el.addEventListener('transitionrun', event => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const property = (event as TransitionEvent).propertyName;
      if (target.matches('[data-input-symbol]')) motions.add('face:' + property);
      if (target.matches('[data-input-symbol] > i')) motions.add('eyes:' + property);
      if (target.matches('[data-input-symbol] > svg')) motions.add('mouth:' + property);
      if (target.matches('[data-send-symbol]')) motions.add('send:' + property);
    });
  });
  await button('表情').click();
  await panel.getByRole('button', { name: '表情符号', pressed: true }).waitFor();
  await settled();
  await verifyTabs(panel);
  const corners = await panel.evaluate(el => {
    const box = el.getBoundingClientRect();
    const close = el.querySelector('[aria-label="关闭表情符号"]')!.getBoundingClientRect();
    const erase = el.querySelector('[aria-label="退格"]')!.getBoundingClientRect();
    const tabs = el.querySelector('[aria-label="输入面板"]')!.getBoundingClientRect();
    return { left: close.left - box.left, right: box.right - erase.right, dy: close.top - erase.top,
      clear: close.right < tabs.left && tabs.right < erase.left,
      sizes: [close.width, close.height, erase.width, erase.height] };
  });
  assert.ok(corners.clear && Math.abs(corners.left - corners.right) < 1 && Math.abs(corners.dy) < 1 &&
    corners.sizes.every(size => size >= 40), JSON.stringify(corners));
  const lastThree = await committed.getByText('不开心', { exact: true }).evaluateAll(rows => {
    const pill = document.querySelector('[data-input-pill]')!.getBoundingClientRect();
    const history = document.querySelector('[data-message-history]')!.getBoundingClientRect();
    const boxes = rows.map(row => row.closest('[data-message-bubble]')!.getBoundingClientRect().toJSON());
    return { boxes, top: history.top, edge: pill.top, visible: boxes.filter(rect => rect.top >= history.top && rect.bottom <= pill.top).length };
  });
  assert.equal(lastThree.visible, 3, 'opening the picker should keep all three short rows visible ' + JSON.stringify(lastThree));
  mark('mobile visible viewport, independent history and panel scroll, keyboard handoff');
  const inspectDock = () => list.evaluate(el => {
    const chat = el.closest('[data-chat-viewport]')!.getBoundingClientRect();
    const pill = document.querySelector('[data-input-pill]')!.getBoundingClientRect();
    const picker = document.querySelector('[data-input-panel]')?.getBoundingClientRect();
    const tabs = document.querySelector('[data-input-panel] [aria-label="输入面板"]')?.getBoundingClientRect();
    const last = el.querySelector('[data-history-body]')!.getBoundingClientRect();
    return { chatTop: chat.top, chatHeight: chat.height, pill: pill.bottom, top: pill.top, bottom: el.getBoundingClientRect().bottom,
      end: last.bottom, gap: el.scrollHeight - el.clientHeight - el.scrollTop,
      picker: picker?.bottom, tabs: tabs?.bottom, scroll: el.scrollTop };
  });
  const frame = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const pin = async () => { await list.evaluate(el => { el.scrollTop = el.scrollHeight; }); await frame(); };
  await pin();
  const dock = await inspectDock();
  assert.ok(dock.picker && dock.tabs && Math.abs(dock.picker - 780) < 1 && Math.abs(dock.tabs - 774) < 1
    && dock.bottom >= dock.pill && dock.end <= dock.top + 1 && dock.scroll > 60, JSON.stringify(dock));
  await list.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true, pointerId: 19 });
  await page.mouse.move(140, dock.top - 42);
  await page.mouse.wheel(0, -60);
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-message-history]')!;
    return el.scrollHeight - el.clientHeight - el.scrollTop > 55;
  });
  await list.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true, pointerId: 19 });
  await frame();
  const reading = await inspectDock();
  assert.ok(!!reading.picker && reading.gap > 55, 'scroll dismissed or repinned the panel ' + JSON.stringify(reading));
  await panel.getByRole('button', { name: 'GIF', exact: true }).click();
  await button('关闭表情库').waitFor();
  assert.equal(await button('关闭表情符号').count(), 0);
  await button('展开面板').click();
  await settled();
  const expanded = await inspectDock();
  assert.ok(expanded.top < dock.top && Math.abs(expanded.scroll - reading.scroll) < 2, JSON.stringify({ expanded, reading }));
  await button('收起面板').click();
  await panel.getByRole('button', { name: '表情符号', exact: true }).click();
  await settled();
  await pin();
  const viewport = async (height: number | null, offsetTop = 0, scale = 1) => {
    await page.evaluate(values => {
      const visual = window.visualViewport!;
      for (const [name, value] of Object.entries(values)) {
        if (values.height === null) Reflect.deleteProperty(visual, name);
        else Object.defineProperty(visual, name, { configurable: true, value });
      }
      visual.dispatchEvent(new Event('resize'));
      visual.dispatchEvent(new Event('scroll'));
    }, { height, offsetTop, scale });
    await frame();
    return inspectDock();
  };
  const expectDock = (state: Awaited<ReturnType<typeof inspectDock>>, height: number, top = 0) => {
    assert.ok(Math.abs(state.chatTop - top) < 1 && Math.abs(state.chatHeight - height) < 1 &&
      Math.abs(state.pill - (top + height - 6)) < 2 && Math.abs(state.gap) < 2, JSON.stringify(state));
  };
  const visibility = (hidden: boolean) => page.evaluate(hidden => {
    if (hidden) Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    else Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const focused = () => editor.evaluate(el => el === document.activeElement);
  try {
    // 较矮的键盘仅释放差额。中途不能先滚到屏底再被键盘推回来。
    await button('切换到键盘').click();
    const first = await viewport(550);
    assert.ok(first.pill >= dock.pill - 1 && first.pill <= 545, JSON.stringify(first));
    await panel.waitFor({ state: 'hidden' });
    expectDock(await inspectDock(), 550);
    assert.ok(await focused());
    expectDock(await viewport(470), 470);
    await button('表情').click();
    for (const height of [540, 682, 780]) {
      const state = await viewport(height);
      assert.ok(state.pill >= 463 && state.pill <= dock.pill + 1 && Math.abs(state.gap) < 2, JSON.stringify(state));
    }
    await settled();
    assert.ok(Math.abs((await inspectDock()).pill - dock.pill) < 2);
    await button('切换到键盘').click();
    for (const height of [720, 600]) {
      const moving = await viewport(height);
      assert.ok(Math.abs(moving.pill - dock.pill) < 2 && Math.abs(moving.gap) < 2, JSON.stringify(moving));
    }
    for (const height of [470, 610, 780]) expectDock(await viewport(height), height);
    // 视觉视口的平移可以单独上报，顶栏与编辑器必须沿同一个矩形移动。
    expectDock(await viewport(470, 180), 470, 180);
    await page.evaluate(() => {
      const visual = window.visualViewport!;
      Object.defineProperty(visual, 'offsetTop', { configurable: true, value: 310 });
      visual.dispatchEvent(new Event('scroll'));
    });
    await frame();
    expectDock(await inspectDock(), 470, 310);
    expectDock(await viewport(780, 310), 780);
    expectDock(await viewport(470, 180, 1.5), 780);
    expectDock(await viewport(160), 160);
    expectDock(await viewport(0), 780);
    await viewport(null);
    await button('表情').click();
    await settled();
    await root.evaluate(async el => {
      const toggle = el.querySelector<HTMLButtonElement>('[aria-label="切换到键盘"]')!;
      toggle.click();
      await new Promise<void>(done => requestAnimationFrame(() => done()));
      const box = el.querySelector('[data-input-panel]')?.parentElement;
      if (!box?.inert || !box.parentElement?.offsetHeight) throw Error('missing inert panel during handoff');
      toggle.click();
    });
    await settled();
    await button('切换到键盘').waitFor();
    assert.ok(Math.abs((await inspectDock()).pill - dock.pill) < 2 && !await focused());
    await button('切换到键盘').click();
    await panel.waitFor({ state: 'hidden' });
    await settled();
    expectDock(await inspectDock(), 780);

    mark('mobile file selection, cancellation and page visibility keep independent focus intent');
    const choose = async () => {
      const chooser = page.waitForEvent('filechooser');
      await button('选择图片').click();
      return chooser;
    };
    await viewport(470);
    const chooser = await choose();
    assert.ok(!await focused(), 'editing session must end before the native picker');
    await visibility(true);
    assert.ok(!await focused());
    await viewport(780);
    await visibility(false);
    await chooser.setFiles({ name: 'return.gif', mimeType: 'image/gif', buffer: gif });
    await root.getByAltText('return.gif').waitFor();
    await frame();
    expectDock(await inspectDock(), 780);
    assert.ok(await focused() && await button('选择图片').isEnabled());
    await editor.click();
    expectDock(await viewport(470), 470);
    await button('移除第 1 张图片').click();
    assert.ok(await focused());

    const cancel = await choose();
    await visibility(true);
    await cancel.element().dispatchEvent('cancel');
    assert.ok(!await focused());
    await visibility(false);
    expectDock(await viewport(780), 780);
    assert.ok(await focused());
    assert.equal(await root.locator('[data-shelf-image]').count(), 0);

    await editor.evaluate(el => el.blur());
    await (await choose()).setFiles({ name: 'unfocused.gif', mimeType: 'image/gif', buffer: gif });
    await root.getByAltText('unfocused.gif').waitFor();
    await button('移除第 1 张图片').click();
    assert.ok(!await focused());
  } finally {
    await visibility(false);
    await viewport(null);
  }
  await editor.fill('保留草稿');
  await editor.evaluate(el => {
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    } finally {
      Reflect.deleteProperty(document, 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    }
    if (document.activeElement === el) throw Error('background kept the mobile editor focused');
  });
  assert.equal(await editor.textContent(), '保留草稿');
  await button('表情').click();
  await button('关闭表情符号').click();
  await panel.waitFor({ state: 'hidden' });
  await settled();
  assert.ok(await editor.evaluate(el => document.activeElement !== el && el.textContent === '保留草稿'));
  await editor.fill('');
  await page.setViewportSize({ width: 320, height: 470 });
  await frame();
  const shrunken = await inspectDock();
  assert.ok(Math.abs(shrunken.pill - 464) < 2 && Math.abs(shrunken.gap) < 2, JSON.stringify(shrunken));
  await size(320);
  await frame();
  await button('表情').click();
  await settled();
  const reopened = await inspectDock();
  assert.ok(reopened.end <= reopened.top && Math.abs(reopened.gap) < 2 && reopened.bottom >= reopened.pill, JSON.stringify(reopened));
  const keyboard = await root.locator('[data-input-symbol]').boundingBox();
  assert.ok(keyboard && keyboard.width > keyboard.height, 'keycap frame expands from the smile circle');
  await panel.getByRole('button', { name: '😀', exact: true }).click();
  assert.equal(await editor.textContent(), '😀');
  await settled();
  const motions = await root.evaluate(el => Array.from((el as HTMLElement & { __motions: Set<string> }).__motions));
  for (const expected of ['face:width', 'face:height', 'eyes:transform', 'mouth:transform', 'send:transform', 'send:opacity']) {
    assert.ok(motions.includes(expected), 'missing ' + expected + ' among ' + motions.join(', '));
  }
  const symbols = panel.locator('[data-symbol-scroll]');
  const cells = symbols.locator('[data-symbol-row] button');
  if (await page.evaluate(() => typeof OffscreenCanvas === 'function' && typeof Worker === 'function')) {
    const glyph = symbols.locator('[data-symbol-glyph]').first();
    try { await glyph.waitFor({ state: 'attached', timeout: 12_000 }); }
    catch (cause) {
      const sample = await cells.first().evaluate(el => {
        const ctx = new OffscreenCanvas(44, 44).getContext('2d')!;
        ctx.font = Math.round((devicePixelRatio > 1 ? 72 : 44) * .8) + 'px ' + getComputedStyle(el).fontFamily;
        const m = ctx.measureText(el.getAttribute('aria-label')!);
        return { font:ctx.font, width:m.actualBoundingBoxLeft + m.actualBoundingBoxRight,
          height:m.actualBoundingBoxAscent + m.actualBoundingBoxDescent, dpr:devicePixelRatio };
      }).catch(() => null);
      throw new Error('No emoji atlas in visible rows, sample metrics ' + JSON.stringify(sample), { cause });
    }
    assert.ok(await glyph.evaluate(node => getComputedStyle(node).backgroundImage.includes('blob:')),
      'only a locally prepared sheet may replace a native symbol');
  }
  const firstCount = await cells.count();
  assert.ok(firstCount >= 28 && firstCount <= 84, 'first paint must stay bounded: ' + firstCount);
  const traversal = await symbols.evaluate(async root => {
    const frame = () => new Promise<void>(done => requestAnimationFrame(() => done()));
    const height = root.scrollHeight;
    const seen = new Set<string>();
    let peak = 0;
    let empty = 0;
    const end = height - root.clientHeight;
    for (let step = 0; step <= 32; step++) {
      root.scrollTop = Math.round((step <= 24 ? step / 24 : (32 - step) / 8) * end);
      await frame();
      await frame();
      const bounds = root.getBoundingClientRect();
      const keys = Array.from(root.querySelectorAll<HTMLElement>('[data-symbol-row] button'));
      peak = Math.max(peak, keys.length);
      let inView = 0;
      for (const key of keys) {
        seen.add(key.getAttribute('aria-label')!);
        const box = key.getBoundingClientRect();
        if (box.top < bounds.bottom - 56 && box.bottom > bounds.top) inView++;
      }
      if (!inView || root.scrollHeight !== height) empty++;
    }
    return { peak, empty, distinct: seen.size, height };
  });
  assert.ok(traversal.height > 4000 && traversal.peak < 230 && traversal.empty === 0
    && traversal.distinct > 700, 'unstable or incomplete symbol window ' + JSON.stringify(traversal));
  await panel.getByRole('button', { name: '旗帜', exact: true }).click();
  await panel.getByRole('button', { name: '🇺🇳', exact: true }).waitFor();
  await panel.getByRole('button', { name: '旗帜', pressed: true }).waitFor();
  const find = panel.getByRole('searchbox', { name: '搜索表情符号' });
  await find.fill('没有这个分类');
  await panel.getByText('没有匹配的表情符号').waitFor();
  await find.fill('人物宝宝');
  await panel.getByRole('button', { name: '👩‍💻', exact: true }).click();
  assert.equal(await editor.textContent(), '😀👩‍💻');
  await button('退格').click();
  assert.equal(await editor.textContent(), '😀');
  await button('退格').click();
  assert.equal(await editor.textContent(), '');
  await button('GIF').click();
  const library = panel.locator('[data-sticker-panel]');
  await library.getByText('1/100', { exact: true }).waitFor();
  const init = page.waitForResponse(r => new URL(r.url()).pathname === EP.stickers.uploadInit);
  const complete = page.waitForResponse(r => new URL(r.url()).pathname.startsWith(EP.stickers.root + '/uploads/')
    && new URL(r.url()).pathname.endsWith('/complete'));
  await verifyInputTab(page, 'gif');
  const mirror = await page.context().newPage();
  await mirror.setViewportSize({width:390,height:844});
  await mirror.goto(page.url());
  const mirrorPanel = mirror.locator('[data-sticker-panel]');
  const mirrorRevisions: string[] = [];
  mirror.on('request', request => {
    if (new URL(request.url()).pathname === EP.stickers.list)
      mirrorRevisions.push(request.headers()['x-closechat-stickers'] ?? '');
  });
  await mirror.getByRole('button', {name:'表情',exact:true}).click();
  await mirrorPanel.getByText('1/100', { exact:true }).waitFor();
  await page.bringToFront();
  const albumGif = await sharp(gif, { animated: true }).gif({ delay: [90, 160], loop: 0 }).toBuffer();
  await library.locator('input[type=file]').setInputFiles({ name: 'album.gif', mimeType: 'image/gif', buffer: albumGif });
  for (const response of await Promise.all([init, complete])) {
    assert.ok(response.ok(), 'sticker upload status ' + response.status());
    assert.deepEqual(Object.keys((await response.json()).data), ['ciphertext']);
  }
  await library.getByText('2/100', { exact: true }).waitFor();
  await mirrorPanel.getByText('2/100', { exact:true }).waitFor();
  const tile = library.getByRole('button', { name: '发送表情', exact: true }).first();
  await tile.and(page.locator(':enabled')).waitFor();
  const beforePress = await tile.boundingBox();
  assert.ok(beforePress);
  await page.mouse.move(beforePress.x + beforePress.width / 2, beforePress.y + beforePress.height / 2);
  let releaseSticker!: () => void;
  stickerGate.materialize = new Promise<void>(resolve => { releaseSticker = resolve; });
  let mobileDirect: Promise<import('playwright').Response>;
  try {
    await page.mouse.down();
    const pressed = await tile.boundingBox();
    await page.mouse.up();
    assert.ok(pressed && Math.abs(pressed.y - beforePress.y) < 1, 'sticker moved under the pointer ' + JSON.stringify({ beforePress, pressed }));
    await list.locator('[data-send-state="uploading"] [data-sticker]').last().waitFor({timeout: 5000});
    assert.ok(await tile.isEnabled() && !await tile.locator('[role="progressbar"]').count(),
      'sticker tile must not wait for server materialization');
    mobileDirect = page.context().waitForEvent('response', r => new URL(r.url()).pathname.endsWith('/materialize'));
  } finally {
    releaseSticker();
    delete stickerGate.materialize;
  }
  assert.ok((await mobileDirect).ok());
  assert.equal(await editor.textContent(), '');
  await library.getByRole('button', { name: '管理', exact: true }).click();
  await library.getByRole('button', { name: '删除表情' }).first().click();
  const remove = page.getByRole('dialog').filter({ hasText: '删除表情' });
  await remove.getByRole('button', { name: '删除', exact: true }).click();
  await remove.waitFor({ state: 'hidden' });
  await library.getByText('1/100', { exact: true }).waitFor();
  await mirrorPanel.getByText('1/100', { exact:true }).waitFor();
  assert.ok(new Set(mirrorRevisions.filter(revision => /^[a-f0-9]{64}$/.test(revision))).size >= 2);
  await mirror.close();
  await button('切换到键盘').click();
  await panel.waitFor({ state: 'hidden' });
  await button('表情').click();
  await panel.getByRole('button', { name: 'GIF', pressed: true }).waitFor();
  await button('切换到键盘').click();
  await panel.waitFor({ state: 'hidden' });
  mark('live outgoing bubble crosses the editor edge before docking beside the avatar');
  await settled();
  await editor.fill('i');
  await settled();
  const origin = await editor.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const line = range.getClientRects()[0]!;
    const field = el.getBoundingClientRect();
    return { left: line.left, top: line.top, fieldTop: field.top, right: el.parentElement!.getBoundingClientRect().right - 4 };
  });
  type Flight = { node: HTMLElement; animations: Animation[]; observer: MutationObserver; count: number };
  await list.evaluate(el => {
    const observer = new MutationObserver(records => {
      for (const record of records) {
        const node = record.target as HTMLElement;
        if (!node.hasAttribute('data-sending-motion')) continue;
        const prior = (window as unknown as { __flight?: Flight }).__flight;
        if (prior) { prior.count++; continue; }
        // 一起暂停输入栏，否则慢速取帧时占位文字会先于气泡恢复。
        const composer = document.querySelector('[data-chat-composer]')!;
        const animations = [
          ...el.getAnimations({ subtree: true }).filter(a => a.effect?.getTiming().duration === 240),
          ...composer.getAnimations({ subtree: true }).filter(a => a.effect?.getTiming().iterations === 1),
        ];
        for (const a of animations) { a.pause(); a.currentTime = 0; }
        Object.assign(window, { __flight: { node, animations, observer, count: 1 } });
      }
    });
    observer.observe(el, { attributes: true, subtree: true, attributeFilter: ['data-sending-motion'] });
  });
  await button('发送').click();
  const moving = list.locator('[data-message-bubble][data-sending-motion]');
  await moving.waitFor();
  const samples = [];
  for (const ms of [0, 38, 64, 115, 190, 239]) {
    samples.push(await moving.evaluate((bubble, ms) => {
      const { animations } = (window as unknown as { __flight: Flight }).__flight;
      for (const animation of animations) animation.currentTime = ms;
      const rect = bubble.getBoundingClientRect();
      const text = bubble.querySelector('[data-send-text]')!.getBoundingClientRect();
      bubble.style.pointerEvents = 'auto';
      const hit = document.elementFromPoint(text.left + 4, text.top + text.height / 2);
      bubble.style.pointerEvents = 'none';
      return { left: rect.left, top: rect.top, right: rect.right, width: rect.width, bottom: rect.bottom,
        textLeft: text.left, textTop: text.top, painted: bubble.contains(hit), color: getComputedStyle(bubble).backgroundColor,
        radius: getComputedStyle(bubble).borderRadius, alpha: Number(getComputedStyle(bubble).opacity), inFlow: getComputedStyle(bubble).position !== 'fixed' };
    }, ms));
    if (process.env.CLOSECHAT_TEST_SCREENSHOTS === 'motion') {
      await page.screenshot({ path: '.local/send-frame-' + ms + '.png', clip: { x: 0, y: 520, width: 320, height: 260 } });
    }
  }
  await page.evaluate(() => {
    for (const animation of (window as unknown as { __flight: Flight }).__flight.animations) {
      animation.currentTime = 0;
      animation.play();
    }
  });
  await moving.waitFor({ state: 'detached' });
  const finalText = committed.getByText('i', { exact: true }).last();
  await finalText.waitFor();
  const final = await finalText.evaluate(el => {
    const state = (window as unknown as { __flight: Flight }).__flight;
    const rect = state.node.getBoundingClientRect();
    return { same: state.node.contains(el), style: state.node.style.position, top: rect.top, right: rect.right, width: rect.width,
      color: getComputedStyle(state.node).backgroundColor, radius: getComputedStyle(state.node).borderRadius };
  });
  const first = samples[0]!, early = samples[1]!, middle = samples[2]!, end = samples.at(-1)!;
  const trace = JSON.stringify({ origin, samples, final });
  assert.ok(samples.every(s => s.painted), 'bubble clipped by history or covered by editor ' + trace);
  assert.ok(Math.abs(first.textLeft - origin.left) < 2 && Math.abs(first.textTop - origin.top) < 4, trace);
  assert.ok(samples.every(s => s.inFlow && Math.abs(s.right - final.right) < 1 && s.color === final.color && s.radius === final.radius)
    && early.left > first.left && early.width < first.width && Math.abs(middle.width - final.width) < 6, trace);
  assert.ok(early.alpha > first.alpha && early.alpha < end.alpha && middle.top < origin.fieldTop && middle.bottom > origin.fieldTop, trace);
  assert.ok((early.left - first.left) / (end.left - first.left) > .5 && (first.top - early.top) / (first.top - end.top) < .2, trace);
  assert.ok(final.same && !final.style && Math.abs(final.right - end.right) < 1 && Math.abs(final.top - end.top) < 1, trace);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await editor.fill('减少动态效果');
  await button('发送').click();
  await committed.getByText('减少动态效果', { exact: true }).last().waitFor();
  assert.equal(await page.evaluate(() => {
    const state = (window as unknown as { __flight: Flight }).__flight;
    state.observer.disconnect();
    Reflect.deleteProperty(window, '__flight');
    return state.count;
  }), 1);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await size(390);
  await landing(originalSeq, stickerSeq);
  await size(960);
  await page.goto(base + path);
}

async function verifyPackPicker(page: Page, gate: { materialize?:Promise<void>; message?:Promise<void> }, peer:Page,
  packReads:{tickets:Map<string,string>;relay:Set<string>;direct:Map<string,string>}, mark:(label:string)=>void) {
  // A mounted player can still be paused or stuck on its poster. Sample only its pixels,
  // after the fade, without leaving the conversation or opening the full-screen viewer.
  async function expectMotion(button: import('playwright').Locator) {
    const player = button.locator(motion);
    await player.waitFor();
    await player.evaluate(async node => {
      await Promise.allSettled(node.parentElement!.getAnimations().map(animation => animation.finished));
    });
    const frame = await player.screenshot({animations:'allow'});
    for (let attempt = 0; attempt < 5; attempt++) {
      await page.waitForTimeout(180);
      if (!frame.equals(await player.screenshot({animations:'allow'}))) return;
    }
    assert.fail('sent sticker must keep animating after acknowledgement');
  }
  async function checkSending(click:()=>Promise<unknown>, text:string[]) {
    let resume!:()=>void;
    gate.materialize = new Promise(resolve=>{resume=resolve;});
    try {
      await click();
      const bubble = page.locator('[data-message-history] [data-send-state="uploading"] [data-message-bubble]').last();
      const frame = bubble.locator('[data-media-preview^="pack-"]');
      await frame.locator(motion).waitFor();
      assert.deepEqual(await bubble.locator('[data-send-text]').allTextContents(),text);
      if (!text.length) {
        assert.equal(Math.round((await frame.boundingBox())!.width),156);
        assert.equal(await bubble.evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
      }
      return await frame.elementHandle();
    } finally { delete gate.materialize; resume(); }
  }
  const editor = page.getByRole('textbox',{name:'输入消息'});
  const popup = page.locator('[data-input-popover]');
  const browse = page.locator('[data-pack-popover]');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await editor.fill('你好世界');
  await editor.press('Home');
  await editor.press('ArrowRight');
  await editor.press('ArrowRight');
  await page.getByRole('button',{name:'表情',exact:true}).click();
  await popup.getByRole('button',{name:'贴纸',exact:true}).click();
  // A healthy bucket bypasses the relay. Fail only pack posters while letting tracks use signed GETs.
  const endpoint = process.env.CLOSECHAT_TEST_S3_ENDPOINT;
  const failed = new Set<string>();
  const fetched = new Set<string>();
  const posterUrl = (url:URL) => url.origin === endpoint && url.pathname.includes('/packs/') && url.pathname.endsWith('/preview.enc');
  const recordDirect = (response:import('playwright').Response) => {
    const url = new URL(response.url());
    if (url.origin === endpoint && response.request().method() === 'GET' && response.status() === 200) fetched.add(url.pathname);
  };
  if (endpoint) {
    page.on('response',recordDirect);
    await page.route(posterUrl,route=>{
      failed.add(new URL(route.request().url()).pathname);
      return route.abort('failed');
    });
  }
  await popup.getByRole('button',{name:'热门表情',exact:true}).click();
  assert.equal(await popup.getByRole('button',{name:'关闭贴纸',exact:true}).count(),0);
  const panelColor = () => popup.locator('[data-input-panel]').evaluate(el=>getComputedStyle(el).backgroundColor);
  assert.equal(await browse.evaluate(el=>getComputedStyle(el).backgroundColor),await panelColor());
  await browse.locator('[data-motion-sticker="playing"] :is(svg,canvas)').first().waitFor();
  await browse.getByRole('button',{name:'添加',exact:true}).first().click();
  await browse.getByRole('button',{name:'移除',exact:true}).first().waitFor();
  await browse.getByRole('button',{name:'关闭热门表情'}).click();
  const tile = popup.getByRole('button',{name:'露齿笑',exact:true});
  const motion = '[data-motion-sticker="playing"] :is(svg,canvas)';
  await popup.locator('[aria-label="我的贴纸包"] img').first().waitFor();
  await tile.locator(motion).waitFor();
  const grid = popup.locator('[data-pack-grid]');
  const cover = tile.locator('[data-motion-sticker]');
  const retained = await cover.locator('img').elementHandle();
  assert.ok(await grid.locator('[data-pack-tile]').count() < 64,'only nearby rows mount on open');
  const player = await tile.locator(motion).elementHandle();
  await grid.evaluate(el=>{ el.scrollTop=el.querySelector<HTMLElement>('[data-pack-row]')!.offsetHeight+50; });
  await grid.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await grid.evaluate(el=>{ el.scrollTop=0; });
  await expectMotion(tile);
  assert.ok(await player.evaluate(el=>el.isConnected),'reversing within overscan must resume the same player');
  await grid.evaluate(el=>{ el.scrollTop=el.scrollHeight; });
  await tile.locator('[data-motion-sticker="poster"] img').waitFor({state:'attached'});
  const poster = await cover.locator('img').getAttribute('src');
  await grid.evaluate(el=>{ el.scrollTop=0; });
  assert.ok(poster && await cover.evaluate((el,original)=>el.dataset.motionSticker==='playing' || el.querySelector('img')?.src===original,poster));
  await tile.locator(motion).waitFor();
  assert.ok(await retained.evaluate(el=>el instanceof HTMLImageElement && el.isConnected && el.naturalWidth > 0),'returning to the top retains the decoded cover');
  const asset = await tile.getAttribute('data-pack-tile');
  assert.ok(asset?.startsWith('pack-'));
  if (endpoint) {
    await page.unroute(posterUrl);
    page.off('response',recordDirect);
  }
  for (const variant of ['preview','original']) {
    const digest = packReads.tickets.get(asset+'/'+variant);
    assert.ok(digest,'cold tile lacks a device ticket: '+variant);
    const relay = !endpoint || variant === 'preview';
    if (endpoint) {
      const path = packReads.direct.get(digest);
      assert.ok(path && (relay ? failed : fetched).has(path),'signed pack read was not exercised: '+variant);
    }
    assert.equal(packReads.relay.has(digest),relay,'wrong cold tile delivery path: '+variant);
  }
  const reads: string[] = [];
  const record = (r: import('playwright').Request) => reads.push(new URL(r.url()).pathname);
  page.on('request',record);
  await tile.click();
  const draft = editor.locator('[data-draft-image][data-draft-sticker]');
  await draft.locator(motion).waitFor();
  assert.ok(await draft.evaluate(node=>node.clientWidth > 40 && getComputedStyle(node).backgroundColor==='rgba(0, 0, 0, 0)'));
  const uploaded = page.context().waitForEvent('response',{
    predicate:r=>new URL(r.url()).pathname.endsWith('/materialize') && r.status() !== 429,
    timeout:75_000,
  });
  await checkSending(()=>page.getByRole('button',{name:'发送',exact:true}).click(),['你好','世界']);
  assert.equal((await uploaded).status(),201,'mixed draft produces a staged media object');
  const row = page.locator('[data-message-history] [data-send-state="sent"]').filter({hasText:'你好世界'}).last();
  const inline = row.getByRole('button',{name:'查看贴纸 😀'});
  await expectMotion(inline);
  const sentId = await inline.locator('..').getAttribute('data-media-preview');
  assert.ok(sentId);
  const checkCache = (paths:string[],endpoint:typeof EP.media | typeof EP.stickers, id:string) => {
    for (const variant of ['original','preview'] as const) {
      const digest = packReads.tickets.get(id+'/'+variant);
      assert.ok(paths.includes(endpoint.download(id,variant)) || (id.startsWith('pack-') && digest),
        'each reference must obtain its own ticket');
      if (digest) {
        assert.ok(!packReads.relay.has(digest),'warm pack object was relayed again');
        const direct = packReads.direct.get(digest);
        if (direct) assert.ok(!paths.includes(direct),'warm pack object was fetched from the bucket again');
      }
      assert.ok(!paths.includes(endpoint.object(id,variant)), 'verified cache hit should not fetch the object: '+variant);
    }
  };
  page.off('request',record);
  checkCache(reads,EP.media,sentId);
  mark('reaction selection, peer playback, retained bubble and cancellation');
  const seq = await row.getAttribute('data-seq');
  const observer = peer.locator('[data-message-history] [data-seq="'+seq+'"]');
  await observer.locator('[data-message-bubble]').waitFor();
  const retainedBubble = await row.locator('[data-message-bubble]').elementHandle();
  const retainedSticker = await inline.elementHandle();
  await row.hover();
  await row.getByRole('button',{name:'更多消息操作'}).click();
  const picker = page.locator('[data-reaction-picker]');
  const reaction = picker.locator('[data-pack-tile]').first();
  await reaction.locator('[data-motion-sticker="playing"]').waitFor();
  // The menu may cover the message on screen. Sample the original canvas itself.
  const advancing = await inline.locator('canvas').evaluate(async canvas => {
    const sample = document.createElement('canvas');
    sample.width = sample.height = 32;
    const context = sample.getContext('2d',{willReadFrequently:true})!;
    const pixels = () => {
      context.clearRect(0,0,32,32);
      context.drawImage(canvas as HTMLCanvasElement,0,0,32,32);
      return context.getImageData(0,0,32,32).data;
    };
    const start = performance.now();
    const first = pixels();
    while (performance.now()-start < 1800) {
      await new Promise(requestAnimationFrame);
      if (pixels().some((value,i)=>value!==first[i])) return canvas.isConnected;
    }
    return false;
  });
  assert.ok(advancing,'the reaction menu paused an existing sticker');
  assert.ok(await picker.isVisible());
  const sticker = await reaction.getAttribute('data-pack-tile');
  assert.ok(sticker);
  const playback = page.locator('[data-reaction-motion="playing"] canvas').first().waitFor().then(()=>true,()=>false);
  await reaction.click();
  const chosen = row.locator('[data-reaction-id="'+sticker+'"][aria-pressed=true]:enabled');
  const received = observer.locator('[data-reaction-id="'+sticker+'"][aria-pressed=false]');
  await chosen.waitFor();
  await received.waitFor();
  assert.ok(await playback, 'local animation played during network confirmation');
  await received.locator('[data-reaction-avatars] .fui-Avatar').waitFor();
  await page.locator('[data-reaction-motion]').waitFor({state:'detached'});
  assert.ok(await retainedBubble.evaluate(node=>node.isConnected));
  assert.ok(await retainedSticker.evaluate(node=>node.isConnected));
  await chosen.click();
  await received.waitFor({state:'detached'});
  await row.locator('[data-reaction-id]').waitFor({state:'detached'});
  mark('animated viewer, quote, narrow panel and paired sticker acknowledgement');
  await inline.click();
  const viewer = page.getByRole('dialog',{name:'动画表情'});
  const animation = viewer.locator(motion);
  await animation.waitFor();
  const edge = () => animation.evaluate(el=>el.clientWidth);
  const fitted = await edge();
  assert.ok(fitted > 0 && fitted <= 512);
  await viewer.getByRole('button',{name:'缩小',exact:true}).click();
  assert.ok(Math.abs(await edge()-fitted/1.25)<=1);
  await viewer.getByRole('button',{name:'恢复适屏'}).click();
  assert.equal(await edge(),fitted);
  await viewer.getByRole('button',{name:'放大',exact:true}).click();
  assert.ok(Math.abs(await edge()-fitted*1.25)<=1);
  await viewer.getByRole('button',{name:'关闭',exact:true}).click();
  await row.hover();
  await row.getByRole('button',{name:'回复',exact:true}).click();
  await page.locator('[data-chat-composer] img[data-sticker-cover][alt="😀"]').waitFor();
  await page.getByRole('button',{name:'取消回复',exact:true}).click();
  const viewport = page.viewportSize()!;
  await page.setViewportSize({width:390,height:780});
  await page.getByRole('button',{name:'表情',exact:true}).click();
  const panel = page.locator('[data-input-panel]');
  await panel.getByRole('button',{name:'贴纸',exact:true}).click();
  assert.equal(await panel.getByRole('button',{name:'关闭贴纸',exact:true}).count(),1);
  await panel.getByRole('button',{name:'关闭贴纸',exact:true}).click();
  await panel.waitFor({state:'hidden'});
  assert.equal(await editor.evaluate(node=>node===document.activeElement),false);
  await page.getByRole('button',{name:'表情',exact:true}).click();
  await panel.getByRole('button',{name:'贴纸',pressed:true}).waitFor();
  const symbol = page.locator('[data-input-symbol]');
  const fold = symbol.locator('[data-sticker-fold]');
  await page.getByRole('button',{name:'切换到键盘'}).click();
  await panel.waitFor({state:'hidden'});
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('[data-sticker-fold]')!).opacity==='1');
  const stickerIcon = await symbol.boundingBox();
  assert.equal(stickerIcon?.height,stickerIcon?.width);
  assert.ok(!(await symbol.innerText()).includes('贴纸'));
  await page.getByRole('button',{name:'表情',exact:true}).click();
  await panel.getByRole('button',{name:'贴纸',pressed:true}).waitFor();
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('[data-sticker-fold]')!).opacity==='0');
  const keyboard = await symbol.boundingBox();
  assert.ok(keyboard && keyboard.width > keyboard.height);
  assert.equal(await fold.count(),1);
  const pendingFrame = await checkSending(()=>panel.getByRole('region',{name:'常用',exact:true}).getByRole('button',{name:'露齿笑',exact:true}).click(),[]);
  const direct = page.locator('[data-message-history] [data-send-state="sent"]').getByRole('button',{name:'查看贴纸 😀'}).nth(1);
  await direct.locator(motion).waitFor({timeout:75_000});
  // Check before screenshot() can scroll the target back into view. WebKit
  // clamps the chat scroll position if ACK detaches the last sticker box.
  assert.ok(await direct.evaluate((button, frame) => frame.isConnected &&
    frame === button.closest('[data-media-preview]') && !frame.getAttribute('data-media-preview')?.startsWith('pack-'), pendingFrame));
  const gap = await page.locator('[data-message-history]').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  assert.ok(Math.abs(gap) <= 2, 'sticker ACK shifted the timeline by ' + gap);
  await expectMotion(direct);
  assert.equal(Math.round((await direct.boundingBox())!.width),156);
  assert.equal(await editor.locator('[data-draft-image]').count(),0);
  if (await panel.isVisible()) await panel.getByRole('button',{name:'关闭贴纸',exact:true}).click();
  await page.setViewportSize(viewport);
  await editor.fill('');
  for (let i = 0; i < 2; i++) {
    await page.getByRole('button',{name:'表情',exact:true}).click();
    await popup.getByRole('button',{name:'贴纸',exact:true}).click();
    await popup.getByRole('button',{name:'露齿笑',exact:true}).first().click();
    await popup.waitFor({state:'hidden'});
    await draft.nth(i).locator(motion).waitFor();
  }
  let release!:()=>void;
  gate.message = new Promise(resolve=>{release=resolve;});
  const pair = page.locator('[data-message-history] [data-send-state="sent"]').last();
  try {
    await page.getByRole('button',{name:'发送',exact:true}).click();
    const shapes = pair.locator('[data-media-preview] [data-sticker-outline="alpha"]');
    await shapes.nth(1).waitFor({timeout:75_000});
    const one = await shapes.first().boundingBox(), two = await shapes.nth(1).boundingBox();
    assert.ok(one && two && one.width > 0 && one.width < 156 && one.x+one.width <= two.x && Math.abs(one.y-two.y) < 1);
    assert.equal(await pair.locator('[data-media-preview] .fui-Spinner').count(),0);
    assert.equal(await pair.locator('[data-send-text]').count(),0);
  } finally { delete gate.message; release(); }
  const sentStickers = pair.getByRole('button',{name:'查看贴纸 😀'});
  await expectMotion(sentStickers.first());
  await expectMotion(sentStickers.nth(1));
  mark('new page obtains device tickets and reuses verified pack objects');
  packReads.tickets.clear();
  packReads.relay.clear();
  // A fresh page has no decoded tiles or shared media scheduler from the chat.
  const settings = await page.context().newPage();
  reads.length = 0;
  settings.on('request',record);
  try {
    settings.setDefaultTimeout(10000);
    await settings.emulateMedia({reducedMotion:'no-preference'});
    await settings.goto(new URL('/settings/messages/stickers',page.url()).href);
    const manage = settings.getByRole('button',{name:'管理笑脸与人物'});
    const preview = settings.getByRole('region',{name:'我的贴纸包'}).getByRole('button',{name:'预览笑脸与人物'});
    await preview.locator('img').waitFor();
    const cover = await preview.locator('img').boundingBox();
    const packTitle = await preview.getByText('笑脸与人物',{exact:true}).boundingBox();
    const menu = await manage.boundingBox();
    assert.ok(cover && packTitle && menu && cover.x+cover.width<=packTitle.x && packTitle.x+packTitle.width<=menu.x);
    const library = settings.locator('[data-settings-group="贴纸库"]');
    const titles = await Promise.all(['热门表情','已归档贴纸包'].map(name=>library.getByText(name,{exact:true}).boundingBox()));
    assert.equal(titles[0]?.x,titles[1]?.x);
    const trigger = library.getByRole('button',{name:'热门表情',exact:true});
    await trigger.click();
    await settings.locator('[data-pack-popover]').getByRole('button',{name:'关闭热门表情'}).click();
    await settings.locator('[data-pack-popover]').waitFor({state:'hidden'});
    await preview.click();
    const dialog = settings.getByRole('dialog');
    await dialog.getByRole('button',{name:'露齿笑',exact:true}).click();
    await dialog.getByRole('button',{name:'返回贴纸包'}).waitFor();
    await dialog.locator(motion).first().waitFor();
    checkCache(reads,EP.stickers,asset!);
    await dialog.getByRole('button',{name:'关闭预览'}).click();
    await manage.click();
    await settings.getByRole('menuitem',{name:'归档'}).click();
    await settings.getByText('还没有贴纸包',{exact:true}).waitFor();
    await settings.getByRole('link',{name:/已归档贴纸包/}).click();
    await settings.locator('[data-settings-group="已归档贴纸包"]').waitFor();
    await manage.click();
    await settings.getByRole('menuitem',{name:'恢复'}).click();
    await settings.getByText('暂无归档',{exact:true}).waitFor();
    await settings.setViewportSize({width:390,height:780});
    await settings.goto(new URL('/settings/messages/stickers',page.url()).href);
    await settings.getByRole('link',{name:/热门表情/}).click();
    await settings.getByRole('searchbox',{name:'搜索热门表情包'}).waitFor();
  } finally { await settings.close(); }
  await page.bringToFront();
}

async function verifyFullPicker(page: Page, store: MySqlChatStore, gate: { synthetic?: Promise<void> }) {
  // 保留本机已看到的首项，追加固定 ID。替换首项会将被取消的旧票据误计入新目录的并发。
  const extraIds = Array.from({length:99}, () => randomUUID());
  const seal = store.sealForDevice;
  const ticket = (url: URL) => url.pathname.startsWith(EP.stickers.root + '/') && url.pathname.endsWith('/ticket');
  const requests = { preview: new Set<string>(), original: new Set<string>() };
  let unblock!: () => void;
  gate.synthetic = new Promise<void>(resolve => { unblock = resolve; });
  let filled!: () => void;
  const full = new Promise<void>(resolve => { filled = resolve; });
  const popup = page.locator('[data-input-popover]');
  const grid = popup.locator('[data-library-grid]');
  const capture = (request: import('playwright').Request) => {
    const url = request.url();
    if (!ticket(new URL(url))) return;
    requests[url.endsWith('/preview/ticket') ? 'preview' : 'original'].add(url);
    if (requests.preview.size >= 8 && requests.original.size >= 2) filled();
  };
  page.on('request', capture);
  store.sealForDevice = async function(device, bytes) {
    if (bytes.toString('utf8', 0, 13) === '{"stickers":[') {
      const { stickers } = JSON.parse(bytes.toString()) as import('@closechat/shared/protocol').StickerList;
      assert.ok(stickers[0]?.outline && stickers[0].outline.length === 96);
      bytes = Buffer.from(JSON.stringify({ stickers: Array.from({ length: 100 }, (_, i) =>
        ({ ...stickers[0], id: i ? extraIds[i - 1] : stickers[0]!.id, ...(i === 1 ? { outline: undefined, width: 48 } : {}) })) }));
    }
    return seal.call(this, device, bytes);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await page.getByRole('button', { name: '表情', exact: true }).click();
    await popup.getByText('100/100', { exact: true }).waitFor();
    await Promise.race([full, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('pending preview/original tickets ' + requests.preview.size + '/' + requests.original.size)), 8000);
    })]);
    assert.equal(requests.preview.size, 8);
    assert.equal(requests.original.size, 2);
    await popup.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished.catch(() => undefined))));
    const stats = await grid.evaluate(el => {
      const rows = Array.from(el.querySelectorAll('[data-sticker-row]'), row => row.getBoundingClientRect());
      const box = el.querySelector('[data-sticker-outline="bounds"]')!.getBoundingClientRect();
      return { total: rows.length, width: box.width, height: box.height, near: el.querySelectorAll('button').length,
        gap: rows[1]!.top - rows[0]!.bottom, last: rows.at(-1)!.bottom - rows[0]!.top,
        scroll: el.scrollHeight, alpha: el.querySelectorAll('[data-sticker-outline="alpha"]').length };
    });
    assert.equal(stats.total, 25);
    assert.ok(stats.near >= 16 && stats.near <= 32 && stats.alpha === stats.near - 1, JSON.stringify(stats));
    assert.ok(Math.abs(stats.width * 2 - stats.height) < 1 && Math.abs(stats.gap - 6) < 1
      && stats.scroll >= stats.last && stats.last > 1800, JSON.stringify(stats));
    if (process.env.CLOSECHAT_TEST_SCREENSHOTS === 'motion') await popup.screenshot({ path: '.local/picker-outline.png' });
    await popup.getByRole('button', { name: '表情符号', exact: true }).click();
    await popup.getByRole('button', { name: '😀', exact: true }).waitFor();
    await popup.getByRole('button', { name: 'GIF', exact: true }).click();
    await grid.locator('[data-sticker-outline]').first().waitFor();
    await grid.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await grid.locator('[data-sticker-row]').last().locator('button').first().waitFor();
    await grid.locator('[data-sticker-row]').first().locator('button').first().waitFor({ state: 'detached' });
    await popup.getByRole('button', { name: '关闭表情库' }).click();
    await popup.waitFor({ state: 'hidden' });
  } finally {
    clearTimeout(timer);
    store.sealForDevice = seal;
    unblock();
    delete gate.synthetic;
    page.off('request', capture);
  }
  await page.reload();
}

async function verifyInputTab(page: Page, expected: 'gif' | 'symbols') {
  assert.equal(await page.evaluate(() => localStorage.getItem('closechat.ui-input-tab.v1')), expected);
}

async function verifyMobileLanding(page: Page, conversation: string, seq: number, source: string,
  store: MySqlChatStore, gateway: ChatGateway) {
  const root = page.locator('[data-chat-composer]');
  const list = page.locator('[data-message-history]');
  const editor = root.getByRole('textbox', { name: '输入消息' });
  const peer = list.locator('[data-seq="' + seq + '"]').getByText(source, { exact: true });
  const send = root.getByRole('button', { name: '发送', exact: true });
  const frame = (width: number, height: number) => sharp({ create: { width, height, channels: 3,
    background: { r: 72, g: 120, b: 216 } } }).png().toBuffer();
  type Landing = {
    observer: MutationObserver; bubble?: HTMLElement; row?: HTMLElement;
    end?: number[]; problems: string[]; starts: number; read: () => number[];
  };
  type Probe = { __landing: Landing };
  await peer.waitFor({ timeout: 20_000 });
  for (const kind of ['reply', 'image', 'both'] as const) {
    const reply = kind !== 'image';
    const image = kind !== 'reply';
    if (reply) {
      await peer.click();
      await page.getByRole('menuitem', { name: '回复', exact: true }).click();
      await root.getByRole('button', { name: '取消回复' }).waitFor();
      assert.ok(await editor.evaluate(el => el === document.activeElement), 'touch reply must activate the composer');
    }
    if (image) {
      await root.locator('input[type=file]').first().setInputFiles({ name: kind + '.png', mimeType: 'image/png',
        buffer: kind === 'image' ? await frame(480, 270) : await frame(280, 360) });
      await root.locator('[data-shelf-image]').waitFor();
    }
    if (reply) await editor.fill(kind === 'reply' ? '收到' : '图片和文字一起回复，正文在移动端需要换行。');
    await send.and(page.locator(':enabled')).waitFor();
    await list.evaluate((el, expected) => {
      const state: Landing = {
        starts: 0, problems: [],
        read: () => {
          const box = state.bubble!.getBoundingClientRect();
          return [box.left, box.top, box.right, box.bottom];
        },
        observer: new MutationObserver(records => {
          for (const record of records) {
            if (record.attributeName !== 'data-sending-motion') continue;
            const bubble = record.target as HTMLElement;
            if (!bubble.hasAttribute('data-sending-motion')) continue;
            state.starts++;
            state.bubble = bubble;
            state.row = bubble.closest<HTMLElement>('[data-row-key]')!;
            const animation = bubble.getAnimations().find(a => a.effect?.getTiming().duration === 240)!;
            const current = animation.currentTime;
            animation.currentTime = 239;
            state.end = state.read();
            animation.currentTime = current ?? 0;
            if (document.querySelector('[data-chat-composer] :is([aria-label="取消回复"], [data-shelf-image])')) {
              state.problems.push('composer still occupied');
            }
          }
          if (!state.bubble || state.problems.length) return;
          if (!el.contains(state.bubble) || !state.row?.contains(state.bubble)) state.problems.push('row replaced');
          const quote = state.bubble.querySelector('[data-reply-to="' + expected.seq + '"]');
          if (expected.reply && !quote?.textContent?.includes(expected.source)) state.problems.push('quote disappeared');
          if (expected.image && !state.bubble.querySelector('[data-media-preview]')) state.problems.push('image disappeared');
        }),
      };
      Object.assign(window, { __landing: state });
      state.observer.observe(el, { childList: true, characterData: true, subtree: true, attributes: true,
        attributeFilter: ['data-send-state', 'data-awaiting-reply', 'data-sending-motion'] });
    }, { reply, source, seq, image });

    // 分开测量落位、ACK 和服务端投影，不靠固定延时碰运气。
    let write!: () => void, echo!: () => void;
    const allowWrite = new Promise<void>(resolve => { write = resolve; });
    const allowEcho = new Promise<void>(resolve => { echo = resolve; });
    const append = store.append;
    const publish = gateway.publishCommitted;
    let committedId: string | undefined;
    store.append = async function(input) {
      if (input.conversationId !== conversation) return append.call(store, input);
      await allowWrite;
      const result = await append.call(store, input);
      committedId = result.stored.server_msg_id;
      return result;
    };
    gateway.publishCommitted = async function(message, participants) {
      if (message.server_msg_id === committedId) await allowEcho;
      return publish.call(gateway, message, participants);
    };
    try {
      await send.click();
      await page.waitForFunction(() => {
        const s = (window as unknown as Probe).__landing;
        return s.end && !s.bubble?.hasAttribute('data-sending-motion');
      }, undefined, { timeout: 6000 });
      const pending = await page.evaluate(() => {
        const s = (window as unknown as Probe).__landing;
        return { box: s.read(), end: s.end!, spinner: !!s.row!.querySelector('[role=status]:is([aria-label="正在上传图片"], [aria-label="正在发送消息"])') };
      });
      assert.ok(pending.spinner, kind + ': missing pending state');
      write();
      await page.waitForFunction(() => (window as unknown as Probe).__landing.row?.dataset.sendState === 'sent');
      const ack = await page.evaluate(() => {
        const s = (window as unknown as Probe).__landing;
        return { box: s.read(), waiting: s.row!.hasAttribute('data-awaiting-reply'), spinner: !!s.row!.querySelector('[role=status]:is([aria-label="正在上传图片"], [aria-label="正在发送消息"])') };
      });
      assert.equal(ack.spinner, false);
      assert.equal(ack.waiting, reply);
      echo();
      await page.waitForFunction(() => !(window as unknown as Probe).__landing.row!.hasAttribute('data-awaiting-reply'));
      const final = await page.evaluate(async () => {
        const s = (window as unknown as Probe).__landing;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return { box: s.read(), problems: s.problems, starts: s.starts, style: s.bubble!.style.position };
      });
      const trace = JSON.stringify({ kind, pending, ack, final });
      assert.ok(final.starts === 1 && !final.style && !final.problems.length, trace);
      for (const sample of [pending.box, ack.box, final.box]) {
        assert.ok(sample.every((value, i) => Math.abs(value - pending.end[i]!) < 1), trace);
      }
      console.log('[landing] ' + trace);
    } finally {
      write();
      echo();
      store.append = append;
      gateway.publishCommitted = publish;
      await page.evaluate(() => {
        (window as unknown as Probe).__landing.observer.disconnect();
        Reflect.deleteProperty(window, '__landing');
      });
    }
  }
}
