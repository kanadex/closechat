#!/usr/bin/env node
/*
 * Contract check for the browser fixture without MySQL, Redis or MinIO.
 * It mirrors the DOM shapes and the assertions the fixture relies on, so selector and
 * evaluation mistakes fail here instead of in CI. Run: node scripts/check-browser-fixture.mjs
 */
import { chromium, webkit } from '../packages/api-server/node_modules/playwright/index.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { reactionTables } from '../packages/api-server/src/schema.ts';
import { loadPacks } from '../packages/api-server/src/media/sticker-archive.ts';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { readBuild } from './build/revision.ts';
import { build } from 'esbuild';
import { compile } from '../plugins/sdk/cli.mjs';
import { sealSurfaceDocument } from '../packages/plugin-loader/ui-surface.ts';
import { decodePlaintext, encodePlaintext, openMessage, sealMessage } from '../packages/shared/src/crypto.ts';
import { projectConversation } from '../packages/shared/src/projection.ts';
import { defaultSearchPreferences, MAX_STICKER_PACKS, messageSummary, summaryCovers } from '../packages/shared/src/protocol.ts';
import { encodeOutline } from '../packages/shared/src/sticker-format.ts';
import { AdminService, serviceChecks } from '../packages/api-server/src/admin/admin-service.ts';
import { notices } from '../packages/api-server/src/clct.notices.ts';
import { generateTotpSecret, sealMfaCredential, totpCode, totpStep } from '../packages/api-server/src/admin/mfa.ts';
import { hashPassword } from '../packages/api-server/src/password.ts';
import { FakeAdminStore, FakeAuditStore } from '../tests/s0/admin-fixtures.ts';
import { EnvironmentCommand } from '../packages/api-server/src/env-command.ts';
import { activityPeriod, earlierActivity } from '../packages/api-server/src/activity/persistence.ts';
import { renderEnvExample } from '../packages/api-server/src/config-schema.ts';
import { encryptImageVariant } from '../packages/frontend/src/image-upload.ts';
import { randomBytes } from 'node:crypto';
import sharp from '../packages/api-server/node_modules/sharp/lib/index.js';

const page_html = `<!doctype html><meta charset="utf-8">
<style>
  body { margin: 0; font: 14px system-ui; }
  #nav { display: flex; gap: 4px; }
  #nav a { font-size: 14px; }
  #nav svg { width: 1.2em; height: 1.2em; }
  #list { position: relative; height: 300px; width: 260px; overflow: auto; }
  #split { position: absolute; top: 0; right: -5px; width: 9px; height: 20px; cursor: ew-resize; }
  .row { height: 40px; }
  .tall { height: 600px; }
  #toasts { position: fixed; top: 0; right: 0; }
  #live { position: absolute; }
  [data-media-preview] { width: 320px; aspect-ratio: 8; overflow: hidden; }
  [data-media-preview] img { width: 100%; height: 100%; object-fit: cover; object-position: 50% 50%; }
  dialog { padding: 0; border: 0; }
</style>
<nav id="nav" aria-label="主导航">
  <a href="#"><svg viewBox="0 0 20 20"></svg><span>消息</span></a>
  <a href="#"><svg viewBox="0 0 20 20"></svg><span>好友</span></a>
  <a href="#"><svg viewBox="0 0 20 20"></svg><span>设置</span></a>
</nav>
<form>
  <label id="user-label" for="user">用户名<span aria-hidden="true">*</span></label>
  <input id="user">
  <label id="pass-label" for="pass">密码<span aria-hidden="true">*</span></label>
  <input id="pass" type="password">
  <button type="submit">登录</button>
</form>
<div id="toasts"><div id="live" aria-live="assertive">登录失败用户名或密码不正确</div><div class="toast-title">登录失败</div></div>
<div id="list" aria-label="消息历史"></div>
<div role="region" aria-label="会话列表"><span>图前</span></div>
<div id="composer"><div id="split" role="separator" tabindex="0" aria-label="调整会话列表宽度"></div></div>
<div id="bubble" aria-haspopup="menu"><span>图前</span><div data-media-preview><img alt="a"></div><span>图间</span><div data-media-preview><img alt="b"></div><span>图后</span></div>
<dialog id="viewer" aria-label="聊天图片"><button aria-label="放大">+</button><img alt="聊天图片大图" width="200" height="25" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="></dialog>
<script>
  const list = document.getElementById('list');
  const heights = Array.from({ length: 200 }, (_, index) => index === 90 ? 600 : 40);
  let mounted = new Set();
  const lead = document.createElement('div');
  const tail = document.createElement('div');
  list.append(lead, tail);
  function offsets() { const out = []; let total = 0; for (const height of heights) { out.push(total); total += height; } return out; }
  const layout = offsets();
  function render() {
    const start = Math.max(0, layout.findLastIndex(value => value <= list.scrollTop));
    const end = Math.min(heights.length, start + 12);
    for (const index of mounted) if (index < start || index >= end) { document.getElementById('row-' + index)?.remove(); mounted.delete(index); }
    for (let index = start; index < end; index++) {
      if (mounted.has(index)) continue;
      const row = document.createElement('div');
      row.className = heights[index] === 600 ? 'row tall' : 'row';
      row.id = 'row-' + index;
      row.dataset.seq = String(index + 1);
      row.textContent = String(index + 1);
      list.insertBefore(row, tail);
      mounted.add(index);
    }
    lead.style.height = layout[start] + 'px';
    tail.style.height = Math.max(0, layout.at(-1) + heights.at(-1) - layout[end - 1] - heights[end - 1]) + 'px';
  }
  list.addEventListener('scroll', () => requestAnimationFrame(render));
  render();

  // Width preference shared by keyboard stepping, mirroring the app's grid clamp.
  const split = document.getElementById('split');
  const composer = document.getElementById('composer');
  let width = 94;
  const clamp = value => Math.max(60, Math.min(200, value));
  function paint() { composer.style.width = width + 'px'; }
  paint();
  split.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    width = clamp(width + (event.key === 'ArrowRight' ? 12 : -12));
    paint();
  });
  document.getElementById('viewer').addEventListener('click', event => {
    if (!event.target.closest('[aria-label="放大"]')) return;
    // The real viewer sets both dimensions so the frame keeps the image's ratio.
    const image = document.getElementById('viewer').querySelector('img');
    image.style.width = '640px';
    image.style.height = '80px';
  });
</script>`;

const checks = [];
const check = (name, run, options = {}) => checks.push({ name, run, options });
const assert = (condition, message) => { if (!condition) throw new Error(message); };

check('chat clock follows visible messages and yields to the next timestamp', async page => {
  await page.goto(new URL('../dev/ui/chat/index.html', import.meta.url).href);
  await page.locator('[data-state=long]').click();
  await page.locator('#message-container').evaluate(async root => {
    root.style.scrollBehavior = 'auto';
    const clock = root.querySelector('.clock span'), top = root.getBoundingClientRect().top;
    const rows = root.querySelectorAll('[data-at]'), next = root.querySelectorAll('[data-clock]')[1];
    const move = async (row, gap) => {
      root.scrollTop += row.getBoundingClientRect().top - top - gap;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    };
    for (const index of [0, 1, 2, 1]) {
      await move(rows[index], -2);
      if (clock.textContent !== rows[index].dataset.at || Math.abs(clock.getBoundingClientRect().top - top - 12) > 1)
        throw new Error('clock mismatch at ' + index + ': ' + clock.textContent + '/' + (clock.getBoundingClientRect().top - top));
    }
    await move(next, 20);
    if (Math.abs(clock.getBoundingClientRect().bottom + 4 - next.getBoundingClientRect().top) > 1) throw new Error('missing clock push');
    if (getComputedStyle(root.querySelector('[data-notice]')).position === 'sticky') throw new Error('notice sticks');
  });
});

check('cloud files prototype fits phone and desktop widths', async page => {
  await page.goto(new URL('../dev/ui/files/index.html', import.meta.url).href);
  for (const [width, expected] of [[320,1], [600,1], [960,2], [1600,2], [1920,3], [2560,4]]) {
    await page.setViewportSize({ width, height: 760 });
    await page.locator('#theme').click();
    await page.locator('#mode').selectOption({ label: '空间已满' });
    await page.locator('main').waitFor();
    const columns = await page.locator('.cards').first().evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    if (columns !== expected) throw new Error(`${width}px: expected ${expected} columns, got ${columns}`);
    await page.locator('article:has(.more)').first().evaluate(row => {
      const bounds = row.getBoundingClientRect();
      const parts = [...row.querySelectorAll('.photo, footer button')].map(el => el.getBoundingClientRect());
      if (parts.length !== 3 || parts.some((rect, i) => Math.abs(rect.top + rect.bottom - bounds.top - bounds.bottom) > 2 || (i && rect.left < parts[i - 1].right))) throw new Error('card actions not centered');
      const body = row.closest('.body').getBoundingClientRect();
      const panel = row.closest('main');
      if (Math.abs(body.left + body.right - 2 * panel.getBoundingClientRect().left - panel.clientWidth) > 2 || (panel.clientWidth >= 1100 && body.width >= panel.clientWidth)) throw new Error('lost centered content width');
    });
    for (const label of ['缩略图加载', '缩略图失败']) {
      await page.locator('#mode').selectOption({ label });
      await page.locator('.photo.pending').first().evaluate(frame => {
        const a = frame.getBoundingClientRect(), b = frame.firstElementChild.getBoundingClientRect();
        if (Math.abs(a.left + a.right - b.left - b.right) > 2 || Math.abs(a.top + a.bottom - b.top - b.bottom) > 2) throw new Error('thumbnail not centered');
      });
    }
    await page.locator('#mode').selectOption({ label: '空间已满' });
    await page.evaluate(() => {
      const [first, second] = document.querySelectorAll('section[data-day]');
      const header = first.firstElementChild;
      const h = header.getBoundingClientRect().height;
      const scroll = document.querySelector('#files-scroll');
      const top = scroll.getBoundingClientRect().top + scroll.clientTop;
      const boundary = second.getBoundingClientRect().top - top + scroll.scrollTop;
      for (const fraction of [1.5, .75, .5, .25, 0, .5, 1.5]) {
        scroll.scrollTop = boundary - fraction * h;
        const a = header.getBoundingClientRect(), b = second.firstElementChild.getBoundingClientRect();
        if (fraction === 1.5 && innerWidth <= 600) {
          const left = scroll.getBoundingClientRect().left + scroll.clientLeft;
          if (a.left > left + 1 || a.right < left + scroll.clientWidth - 1
            || ![2, scroll.clientWidth / 2, scroll.clientWidth - 2].every(x =>
              header.contains(document.elementFromPoint(left + x, top + 1)))) throw new Error('uncovered day header edge');
        }
        if (Math.abs(a.top - top - Math.min(0, (fraction - 1) * h)) > 1 || Math.abs(b.top - top - fraction * h) > 1)
          throw new Error('incorrect push-off at ' + fraction + ': ' + a.top + '/' + b.top);
      }
      scroll.scrollTop = 0;
    });
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) {
      throw new Error('files overflow at ' + width);
    }
  }
});

check('required marker still matches getByLabel', async page => {
  const input = await page.getByLabel(/^密码\s*\*?$/u).getAttribute('id');
  assert(input === 'pass', 'unexpected label target ' + input);
  let strict = false;
  try { await page.getByLabel('密码', { exact: true }).count() && await page.getByLabel('密码', { exact: true }).first().getAttribute('id'); } catch { strict = true; }
  assert(!strict, 'exact label matching unexpectedly worked; the fixture no longer needs the star-tolerant pattern');
});

check('toast title needs exact matching', async page => {
  assert(await page.getByText('登录失败', { exact: true }).count() === 1, 'exact toast match is not unique');
  let multiple = false;
  try { await page.getByText('登录失败').waitFor({ timeout: 500 }); } catch { multiple = true; }
  assert(multiple, 'non-exact toast matching no longer collides; simplify the fixture');
});

check('evaluateAll needs a function, not a string', async page => {
  const links = page.getByRole('navigation', { name: '主导航' }).getByRole('link');
  const viaString = await links.evaluateAll('links => links.length');
  const viaFunction = await links.evaluateAll(links => links.length);
  assert(viaString === undefined, 'string evaluation no longer returns undefined; revisit the trap note');
  assert(viaFunction === 3, 'function evaluation returned ' + viaFunction);
  const scale = await links.evaluateAll(links => links.map(link => {
    const icon = link.querySelector('svg');
    if (!icon) return [];
    const { width, height } = icon.getBoundingClientRect();
    const font = parseFloat(getComputedStyle(link).fontSize);
    return [width / font, height / font];
  }));
  assert(scale.length === 3 && scale.every(size => size.length === 2 && size.every(value => Math.abs(value - 1.2) < 0.02)),
    'icon ratios ' + JSON.stringify(scale));
});

check('keyboard stepping reaches the clamp', async page => {
  const handle = page.getByRole('separator', { name: '调整会话列表宽度' });
  const width = async () => (await page.locator('#composer').boundingBox()).width;
  for (let step = 0; step < 5; step++) await handle.press('ArrowLeft');
  for (let attempt = 0; attempt < 40 && Math.abs(await width() - 60) >= 1; attempt++) await new Promise(r => setTimeout(r, 25));
  assert(Math.abs(await width() - 60) < 1, 'width after five steps: ' + await width());
});

check('viewport poll survives an async render', async page => {
  const list = page.getByLabel('消息历史');
  await list.evaluate(node => { node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.65; });
  let visible = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    visible = await list.evaluate(async node => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const view = node.getBoundingClientRect();
      return Array.from(node.querySelectorAll('[data-seq]')).some(row => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > view.top && rect.top < view.bottom;
      });
    });
    if (visible) break;
    await new Promise(r => setTimeout(r, 40));
  }
  assert(visible, 'no row intersected the viewport after settling');
});

check('synthetic paste carries files', async page => {
  const result = await page.locator('#bubble').evaluate((node, base64) => {
    const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'clipboard.png', { type: 'image/png' }));
    let seen = -1;
    node.addEventListener('paste', event => { seen = event.clipboardData.files.length; }, { once: true });
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    return { seen, viaInitDict: (() => { const event = new Event('paste'); Object.defineProperty(event, 'clipboardData', { value: data }); return event.clipboardData.files.length; })() };
  }, 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
  assert(result.seen === 1, 'ClipboardEvent files: ' + JSON.stringify(result));
});

check('duplicate text across list and message needs a scoped locator', async page => {
  let ambiguous = false;
  try { await page.getByText('图前', { exact: true }).waitFor({ timeout: 500 }); } catch { ambiguous = true; }
  assert(ambiguous, 'conversation preview and bubble text no longer collide; the fixture can drop scoping');
  const scoped = await page.locator('#bubble').getByText('图前', { exact: true }).count();
  assert(scoped === 1, 'scoped locator resolved to ' + scoped);
});

check('media frame keeps an extreme ratio and crops', async page => {
  const frame = page.locator('[data-media-preview]').first();
  const box = await frame.boundingBox();
  assert(Math.abs(box.width / box.height - 8) < 0.05, 'frame ratio ' + box.width / box.height);
  const style = await frame.locator('img').evaluate(image => {
    const css = getComputedStyle(image);
    return [css.objectFit, css.objectPosition];
  });
  assert(style[0] === 'cover' && style[1] === '50% 50%', 'crop style ' + style.join(' '));
});

check('mixed content order and images stay adjacent', async page => {
  const order = await page.locator('#bubble').evaluate(node => Array.from(node.childNodes)
    .map(child => child instanceof HTMLElement && child.hasAttribute('data-media-preview') ? '图片' : child.textContent));
  assert(JSON.stringify(order) === JSON.stringify(['图前', '图片', '图间', '图片', '图后']), 'order ' + JSON.stringify(order));
});

check('viewer zoom scales inside a dialog', async page => {
  await page.evaluate(() => document.getElementById('viewer').showModal());
  const full = page.getByRole('dialog', { name: '聊天图片' }).getByAltText('聊天图片大图');
  const inspect = await full.evaluate(image => ({ html: image.outerHTML,
    computed: getComputedStyle(image).width, rect: image.getBoundingClientRect().width,
    open: (image.closest('dialog')?.open ?? false) }));
  const before = (await full.boundingBox()).width;
  await page.getByRole('button', { name: '放大' }).click();
  const after = (await full.boundingBox()).width;
  const style = await full.evaluate(image => image.getAttribute('style'));
  assert(after > before, 'zoom did not grow: before=' + before + ' after=' + after + ' ' + JSON.stringify({ ...inspect, style, after }));
});

check('search prototype opens recent peers and changes panes without overflow', async page => {
  await page.goto(new URL('../dev/ui/search/index.html', import.meta.url).href);
  for (const width of [320, 600, 960]) {
    await page.setViewportSize({ width, height: 720 });
    const input = page.locator('aside input');
    await input.fill('');
    await input.click();
    await page.locator('#results .tools').filter({ hasText: '最近搜索' }).waitFor({ timeout: 3000 });
    await input.fill('我欢你');
    await page.locator('#results section').last().getByRole('button', { name: '更多' }).click();
    await page.locator('nav .row').first().click();
    await page.locator('article mark').first().waitFor();
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth && document.querySelector('dialog').scrollWidth <= innerWidth), 'overflow at ' + width);
    await page.keyboard.press('Escape');
    await page.locator('dialog').waitFor({ state: 'hidden' });
  }
});

check('composer switches from a seven-column Unicode grid to the account GIF library', async page => {
  await page.goto(new URL('../dev/ui/chat/index.html', import.meta.url).href);
  for (const width of [320, 600]) {
    await page.locator('[data-width="' + width + '"]').click();
    const aligned = await page.locator('.mobile-add-btn[aria-label="选择图片"]').evaluate(button => {
      const target = button.getBoundingClientRect();
      const frame = button.querySelector('rect');
      const box = frame.getBoundingClientRect();
      const stroke = parseFloat(getComputedStyle(frame).strokeWidth);
      return target.width === 40 && target.height === 40 && Math.abs(box.width + stroke - 22) < 1
        && Math.abs(box.left + box.right - target.left - target.right) < 2
        && Math.abs(box.top + box.bottom - target.top - target.bottom) < 2;
    });
    assert(aligned, 'mobile image outline size and centering at ' + width);
    await page.locator('#btn-add').click();
    const keys = page.locator('.picker.open .keys');
    if (width === 600) {
      assert(await keys.locator('img').count() > 0, 'narrow picker lost the selected GIF tab');
      await page.locator('.picker footer').getByText('表情符号', { exact: true }).click();
    }
    const close = page.getByRole('button', { name: '关闭表情符号', exact: true });
    await close.click();
    assert(!await keys.isVisible() && await page.evaluate(() => document.activeElement !== document.querySelector('#msg-input')),
      'close should dismiss the picker without focusing the editor');
    await page.locator('#btn-add').click();
    assert(await keys.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length === 7), 'symbol grid columns');
    await keys.locator('button').first().click();
    assert((await page.locator('#msg-input').textContent()).includes('😘'), 'symbol did not enter the editor');
    const input = page.locator('#msg-input');
    assert(await input.evaluate(el => document.activeElement !== el), 'mobile symbol summoned the keyboard');
    await page.locator('#btn-add').click();
    assert(!await keys.isVisible() && await input.evaluate(el => document.activeElement === el), 'keyboard switch lost focus');
    await page.locator('#btn-add').click();
    assert(await input.evaluate(el => document.activeElement !== el), 'picker kept the mobile editor focused');
    await page.locator('.picker footer').getByText('GIF', { exact: true }).click();
    assert(await keys.locator('img').count() > 0, 'account library is empty');
    await keys.locator('button').first().click();
    assert((await page.locator('#msg-input').textContent()).includes('😘'), 'library send changed the draft');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const motion = await page.evaluate(() => {
      document.querySelector('#btn-send').click();
      const bubble = document.querySelector('.bubble.own[data-sending-motion]');
      const keys = bubble?.getAnimations()[0]?.effect.getKeyframes();
      const flight = bubble?.getAnimations()[0];
      flight?.pause();
      const samples = keys?.map(key => {
        flight.currentTime = key.offset * 240;
        const box = bubble.getBoundingClientRect();
        return [box.left,box.width];
      });
      flight?.play();
      return samples;
    });
    assert(motion?.length >= 7 && motion[0][1] > motion.at(-1)[1], 'missing in-composer bubble contraction');
    assert(motion.every(([left,width]) => Math.abs(left+width-motion.at(-1)[0]-motion.at(-1)[1]) < 1), 'right edge missed avatar gutter');
    await page.locator('[data-sending-motion]').waitFor({ state: 'detached' });
  }
  await page.locator('[data-width="960"]').click();
  const editor = page.locator('#msg-input');
  await editor.fill('');
  await page.locator('.composer-toolbar [title="表情"]').click();
  await page.locator('.picker.open .keys button').first().click();
  await page.keyboard.type('x');
  assert(await editor.evaluate(el => document.activeElement === el && el.querySelector('[data-draft-image]') &&
    el.lastChild.textContent === 'x'), 'empty desktop editor lost the caret after inserting a sticker');
  await page.locator('.composer-toolbar [title="表情"]').click();
  const picker = page.locator('.picker.open');
  await picker.getByRole('button', { name: 'GIF', pressed: true }).waitFor();
  await picker.getByRole('button', { name: '表情符号' }).click();
  assert(await picker.evaluate(el => {
    const panel = el.getBoundingClientRect();
    const bar = el.querySelector('footer').getBoundingClientRect();
    return Math.abs(panel.left + panel.right - bar.left - bar.right) < 2 && panel.bottom - bar.bottom >= 7;
  }), 'desktop picker footer is not centered');
  await picker.locator('.keys button').first().click();
  assert((await page.locator('#msg-input').textContent()).includes('😘'), 'desktop symbol lost');
});

// 运行正式动画模块，固定合成内容的尺寸，独立调换入队应答和本地行的到达顺序。
const sendMotion = stripTypeScriptTypes(readFileSync(
  new URL('../packages/frontend/src/pages/send-motion.ts', import.meta.url), 'utf8'));
check('mobile replies and images land at the released composer boundary in either delivery order', async page => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 390, height: 780 });
  await page.setContent(`<style>
    body { margin:0; font:16px/22px sans-serif; display:flex; flex-direction:column; height:100vh }
    main { flex:1; display:flex; flex-direction:column; justify-content:flex-end; overflow:hidden }
    footer { padding:6px; }
    section { grid-template-rows:0px 42px; padding:0 42px; display:grid; align-items:center }
    [data-row-key] { display:flex; flex-direction:row-reverse; gap:10px; padding:0 16px 8px }
    [data-message-bubble] { width:204px; background:#dfd; border-radius:8px; overflow:hidden }
    .short > div { display:flex; flex-direction:row-reverse; width:fit-content }
    .short [data-message-bubble] { width:fit-content; font-size:14px; padding:6px 13px; max-width:100%;
      background:linear-gradient(33deg, #bbc, #dfd); border-radius:15px 2px 9px 8px; box-shadow:1px 2px 3px #aaa }
    [data-reply-to] { height:30px } [data-media-preview] { height:140px }
  </style><main data-message-history></main>
  <footer><aside></aside><section><span></span><div contenteditable>发送</div></section></footer>`);
  const results = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const motion = await import(url).finally(() => URL.revokeObjectURL(url));
    const list = document.querySelector('main');
    const pane = document.querySelector('footer');
    const editor = pane.querySelector('[contenteditable]');
    const shelf = pane.querySelector('aside');
    const pill = editor.parentElement;
    const samples = [];
    for (const early of [false, true]) for (const [replyHeight, shelfHeight] of [[0,0], [52,0], [0,91], [52,91]]) {
      const id = String(samples.length);
      list.replaceChildren();
      const height = replyHeight + shelfHeight;
      shelf.style.height = shelfHeight + 'px';
      pill.style.transition = 'none';
      pill.style.gridTemplateRows = replyHeight + 'px 42px';
      let accepted = false;
      const accept = () => { accepted = true; };
      const release = () => {
        shelf.style.height = '0px';
        pill.style.transition = 'grid-template-rows 100ms ease-out';
        pill.style.gridTemplateRows = '0px 42px';
        motion.composerReleased(pane, id);
        if (pill.offsetHeight !== 42) throw Error('send measured before reply row collapsed');
      };
      motion.measureSend(pane, editor, id, accept);
      if (early) { accept(); release(); }
      list.innerHTML = '<div data-row-key="local:' + id + '" data-send-state="sending">' +
        '<span style="width:36px"></span><div><div><div data-message-bubble>' +
        (!replyHeight ? '' : '<div data-reply-to>对方</div><span data-send-text>发送</span>') +
        (!shelfHeight ? '' : '<div data-media-preview></div>') +
        '</div></div><div style="height:26px"></div></div></div>';
      if (!height) {
        list.firstElementChild.classList.add('short');
        list.querySelector('[data-message-bubble]').innerHTML = '<span data-send-text>i</span>';
      }
      const bubble = list.querySelector('[data-message-bubble]');
      const rect = () => {
        const r = bubble.getBoundingClientRect();
        return [r.left, r.top, r.right, r.bottom];
      };
      motion.playSendMotion(list);
      if (!early) {
        if (!accepted || bubble.hasAttribute('data-sending-motion')) throw Error('motion started before composer commit');
        motion.composerReleased(pane, 'different');
        if (bubble.hasAttribute('data-sending-motion')) throw Error('unrelated commit triggered animation');
        release();
      }
      const flight = bubble.getAnimations()[0];
      if (!flight) throw Error('missing motion after composer commit');
      const tracks = bubble.getAnimations({ subtree: true });
      for (const track of tracks) {
        track.pause();
        if (track.effect.getKeyframes().some(frame => 'minWidth' in frame || 'width' in frame || 'marginLeft' in frame))
          throw Error('layout animation on bubble');
      }
      const snapshots = [];
      if (!height) for (const ms of [0, 38, 64, 115, 190]) {
        for (const track of tracks) track.currentTime = ms;
        const css = getComputedStyle(bubble);
        snapshots.push({ box: rect(), theme: [css.backgroundImage,css.borderRadius,css.boxShadow,css.fontSize],
          position: css.position, text: bubble.firstChild.getBoundingClientRect().left,
          letters: bubble.firstChild.getBoundingClientRect().width, layout: bubble.offsetWidth });
      }
      for (const track of tracks) track.currentTime = 239;
      const end = rect();
      flight.finish();
      await flight.finished;
      const final = rect();
      if (!height) {
        const css = getComputedStyle(bubble);
        const theme = [css.backgroundImage,css.borderRadius,css.boxShadow,css.fontSize];
        if (!snapshots.every(s => s.position !== 'fixed' && Math.abs(s.box[2] - final[2]) < 1 &&
            s.layout === bubble.offsetWidth && Math.abs(s.letters - bubble.firstChild.getBoundingClientRect().width) < .5 &&
            JSON.stringify(s.theme) === JSON.stringify(theme)) ||
            snapshots[0].text >= snapshots[1].text || Math.abs(snapshots[2].box[0] - final[0]) > 7) {
          throw Error('different bubble during contraction ' + JSON.stringify({ snapshots, final }));
        }
      }
      motion.playSendMotion(list);
      samples.push({ height, early, end, final, clean: !bubble.style.position &&
        !bubble.hasAttribute('data-sending-motion') && !editor.hasAttribute('data-send-origin') });
    }
    return samples;
  }, sendMotion);
  for (const sample of results) {
    assert(sample.clean && sample.end.every((v, i) => Math.abs(v - sample.final[i]) < 1), JSON.stringify(sample));
  }
});

check('mobile image taps open the viewer and a held image offers the selection menu', async page => {
  await page.goto(new URL('../dev/ui/chat/index.html', import.meta.url).href);
  await page.locator('[data-width="320"]').click();
  const image = page.locator('#msg-m5 .image-frame img.is-ready');
  await image.click();
  const viewer = page.getByRole('dialog', { name: '聊天图片' });
  await viewer.waitFor();
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  await image.dispatchEvent('pointerdown', { pointerType: 'touch', isPrimary: true, button: 0 });
  const choice = page.locator('#panel-msg').getByRole('button', { name: '选择消息' });
  await choice.waitFor();
  await image.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true, button: 0 });
  await image.dispatchEvent('click');
  assert(!await viewer.count() && !await page.locator('.selection-bar.show').count(), 'release triggered a second action');
  await choice.click();
  await page.locator('#msg-m5.selected img.is-ready').waitFor();
});

check('chat prototype multi-select, forward dialog and nested chat-record viewer work', async page => {
  await page.goto(new URL('../dev/ui/chat/index.html', import.meta.url).href);
  await page.locator('#message-container').waitFor();
  await page.locator('#msg-m1').hover();
  await page.locator('#msg-m1 .msg-actions button[title="更多"]').click();
  await page.locator('#menu-m1').getByText('选择消息', { exact: true }).click();
  await page.locator('.bubble-wrap.selected').first().waitFor();
  await page.locator('#msg-m2 .bubble').click();
  await page.locator('.selection-bar.show').getByText('已选择 2 条', { exact: true }).waitFor({ timeout: 5000 });
  await page.locator('.selection-bar').getByRole('button', { name: '合并转发' }).click();
  const dialog = page.getByRole('dialog', { name: '合并转发' });
  assert(await dialog.count() === 1, 'forward target dialog did not open');
  await dialog.locator('[data-confirm-forward]').click();
  assert(await page.locator('.selection-bar.show').count() === 0, 'selection bar did not close after confirming forward');
  await page.locator('button.forward-card').first().click();
  assert(await page.locator('#group-viewer.open').count() === 1, 'chat-record viewer did not open');
  const nested = page.locator('#group-viewer [data-nested-group]');
  assert(await nested.count() === 1, 'nested chat-record card missing');
  await nested.click();
  assert(await page.locator('#group-viewer.open .snapshot-row').count() === 2, 'nested chat-record body did not open');
});

check('cache prototype separates per-conversation actions from image cleanup', async page => {
  await page.goto(new URL('../dev/ui/settings/index.html', import.meta.url).href);
  await page.locator('.nav [data-page=data]').click();
  assert((await page.locator('[data-view=data]').innerText()).includes('缓存与云空间'),'missing cache explanation in prototype');
  await page.locator('[data-page=history]').click();
  const rows = page.locator('#historyRows .history-entry');
  assert((await rows.first().innerText()).includes('Lin'), 'prototype default order');
  await page.locator('[data-sort=size]').click();
  assert((await rows.first().innerText()).includes('Alex'), 'size order');
  await page.setViewportSize({width:320,height:700});
  await page.locator('#selectChats').check();
  await rows.first().locator('input').uncheck();
  await page.locator('[data-action=batch]').click();
  await page.getByRole('menuitem',{name:'清理所选会话'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'清理'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('.history-entry').length===1);
  await page.locator('.back').click();
  assert((await page.locator('#historyTotal').innerText()).includes('29 MiB / 320 MiB'), 'lost directory total');
  await page.locator('[data-page=cache]').click();
  await page.locator('#cacheSource').selectOption('pack');
  strictEqual(await page.locator('#cacheRows .cache-row:visible').count(),1);
  await page.locator('#cacheRows .cache-row:visible').getByText(/贴纸包/).waitFor();
  await page.getByRole('button',{name:'图片缓存操作'}).click();
  await page.getByRole('menuitem',{name:/30 天/}).click();
  await page.getByRole('dialog').getByRole('button',{name:'取消'}).click();
  await page.locator('#imageCount').filter({hasText:/共 3 项/}).waitFor();
  await page.getByRole('button',{name:/清理范围/}).click();
  await page.getByRole('menuitem',{name:/30 天/}).click();
  await page.getByRole('dialog').getByRole('button',{name:'清理'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('#cacheRows .cache-row').length===2);
  await page.locator('.back').click();
  assert((await page.locator('#historyTotal').innerText()).includes('29 MiB / 320 MiB'), 'image cleanup lost history');
  await page.getByRole('button',{name:/清理缓存/}).click();
  await page.getByRole('menuitem',{name:'清理全部本地缓存'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'清理'}).click();
  await page.waitForFunction(()=>!document.querySelector('#cacheRows .cache-row') && !document.querySelector('.history-entry'));
});

check('settings prototype message page opens the trash and restores synthetic messages', async page => {
  await page.goto(new URL('../dev/ui/settings/index.html', import.meta.url).href);
  await page.getByRole('button', { name: '消息', exact: true }).click();
  const messages = page.locator('section[data-view="messages"]');
  await messages.waitFor({ state: 'visible' });
  assert((await messages.locator('h3').allTextContents()).join('/') === '聊天记录/发送/转发/搜索', 'settings categories must match the message subpage');
  await page.setViewportSize({ width: 320, height: 700 });
  const direct = messages.getByRole('switch', { name: /桌面端点击表情直接发送/ });
  assert(!await direct.isChecked(), 'default sticker action inserts');
  await direct.press('Space');
  assert(await direct.isChecked(), 'keyboard switch failed');
  const gap = messages.getByRole('button', { name: '模糊搜索' });
  await gap.click();
  await page.getByRole('menuitemradio', { name: '最多间隔 2 字', checked: true }).waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert(await gap.textContent() === '最多间隔 6 字', 'keyboard did not change the selected search gap');
  await gap.click();
  await page.keyboard.press('Escape');
  assert(await gap.evaluate(node => document.activeElement === node), 'choice trigger must regain focus');
  await messages.getByRole('button', { name: '打开回收站' }).click();
  const trash = page.locator('section[data-view="trash"]');
  await trash.waitFor({ state: 'visible' });
  assert(await trash.locator('[data-restore]').count() === 3, 'trash prototype did not seed three messages');
  await trash.locator('[data-restore]').first().click();
  assert(await trash.locator('[data-restore]').count() === 2, 'restoring did not remove one trash row');
  while (await trash.locator('[data-restore]').count()) await trash.locator('[data-restore]').first().click();
  assert(await page.locator('#trashEmpty').isVisible(), 'empty trash state did not appear');
});

check('plugin prototype filters cards and opens details and logs at narrow widths', async page => {
  await page.goto(new URL('../dev/ui/plugins/index.html?state=intro', import.meta.url).href);
  await page.getByRole('button',{name:'我已了解'}).click();
  for (const width of [320,600,960]) {
    await page.setViewportSize({width,height:720});
    assert(await page.locator('.grid article').count() === 24,'plugin list contract');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'plugin layout overflow');
    await page.getByPlaceholder('搜索插件').fill('调色板');
    await page.getByRole('button',{name:'详情'}).click();
    await page.getByText('权限与依赖',{exact:true}).waitFor();
    await page.getByRole('button',{name:'插件',exact:true}).click();
    assert(await page.getByPlaceholder('搜索插件').inputValue()==='调色板','plugin filter lost');
    await page.getByPlaceholder('搜索插件').fill('');
  }
  await page.getByRole('button',{name:'日志',exact:true}).click();
  assert((await page.locator('pre').innerText()).includes('INFO'),'plugin log');
});

// Exercise production components and the SDK in memory. No service, account or LAN is involved.
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  colorScheme: 'dark', reducedMotion: 'no-preference' };
check('symbol worker fits wide emoji or keeps native keys usable without OffscreenCanvas', async page => {
  if (!await page.evaluate(()=>typeof OffscreenCanvas === 'function')) {
    await openHost(page,'/composer');
    await page.getByRole('button',{name:'表情',exact:true}).tap();
    const key = page.locator('[data-input-panel]').getByRole('button',{name:'😀',exact:true});
    assert(await key.textContent()==='😀','native emoji missing without an atlas');
    await key.tap();
    assert(await page.getByRole('textbox',{name:'输入消息'}).textContent()==='😀','native key did not insert the symbol');
    return;
  }
  const source = stripTypeScriptTypes(readFileSync(new URL('../packages/frontend/src/pages/symbol-worker.ts', import.meta.url), 'utf8'));
  const results = await page.evaluate(async source => {
    const override = `
      const proto = Object.getPrototypeOf(new OffscreenCanvas(1,1).getContext('2d'));
      proto.measureText = function (value) {
        const em = parseFloat(this.font);
        return { actualBoundingBoxLeft:0, actualBoundingBoxRight:em * (value === '😀' ? 1.25 : 2),
          actualBoundingBoxAscent:em, actualBoundingBoxDescent:em * .2 };
      };`;
    const url = URL.createObjectURL(new Blob([override, source], {type:'text/javascript'}));
    const worker = new Worker(url);
    const results = [];
    try {
      for (const size of [44,72]) {
        const sheet = await new Promise((resolve,reject) => {
          const timer = setTimeout(()=>reject(Error('symbol worker timed out')),5000);
          worker.onmessage = event => { clearTimeout(timer); resolve(event.data); };
          worker.onerror = event => { clearTimeout(timer); reject(Error(event.message)); };
          worker.postMessage({values:['😀','👩‍💻'], columns:2, size, font:'sans-serif'});
        });
        const bitmap = await createImageBitmap(sheet.image);
        const ctx = new OffscreenCanvas(size * 2, size).getContext('2d');
        ctx.drawImage(bitmap,0,0);
        bitmap.close();
        const ink = x => ctx.getImageData(x,0,size,size).data.some((n,i)=>i%4===3 && n>0);
        results.push({size,offsets:sheet.offsets, first:ink(0), adjacent:ink(size)});
      }
    } finally { worker.terminate(); URL.revokeObjectURL(url); }
    return results;
  },source);
  for (const result of results) assert(result.offsets.join() === '0' && result.first && !result.adjacent,
    'wide emoji lost or leaked into next cell ' + JSON.stringify(result));
}, phone);

let hostBundle, encoderBundle, tileBundle, projectionBundle, cacheBundle;
async function openHost(page, path, adminRoute) {
  const sdk = readFileSync(new URL('../plugins/sdk/plugin-ui.js', import.meta.url), 'utf8').replace(/<\/script/gi, '<\\/script');
  const html = '<!doctype html><html><head><script data-closechat-runtime>' + sdk + '</script></head>' +
    '<body><button id="action">waiting</button><script>closechat.ready.then(({surface})=>{closechat.resize(128);' +
    'if(surface.id==="settings"){closechat.menu.set([{id:"inspect",label:"Inspect"}]);' +
    'closechat.menu.onAction(()=>document.getElementById("action").textContent="menu")}' +
    'const a=document.getElementById("action");a.textContent="ready";a.onclick=()=>a.textContent="pressed"})</script></body></html>';
  hostBundle ??= build({
    write: false, bundle: true, format: 'esm', jsx: 'automatic',
    define: { 'import.meta.env': '{}', __CLCT_BUILD__: JSON.stringify(readBuild(fileURLToPath(new URL('..',import.meta.url)))) },
    external: ['module'], loader: { '.svg':'dataurl', '.jpg':'dataurl', '.png':'dataurl', '.ico':'dataurl' },
    // 仅隔离 App 启动时的三个联网入口。保留正式路由树、授权失效监听和设置页挂载边界。
    plugins: [{name:'offline-workspace', setup(builder) {
      builder.onResolve({filter:/^\.\/(session\.ts|socket-context\.tsx|plugins\/runtime\.ts)$/}, args => {
        if (/[\\/]app\.tsx$/.test(args.importer)) return {path:args.path,namespace:'offline-workspace'};
      });
      builder.onLoad({filter:/.*/,namespace:'offline-workspace'}, () => ({contents:
        'export const bootSession=()=>{}, signOut=()=>{}, attachPlugins=()=>{}, SocketProvider=({children})=>children;'}));
    }}],
    stdin: { loader: 'tsx', resolveDir: fileURLToPath(new URL('../packages/frontend/src/', import.meta.url)), contents: `
      import { StrictMode, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { App } from './app.tsx';
      import { AdminApp } from './admin/admin-app.tsx';
      import { PluginDatabasePage } from './admin/plugin-storage.tsx';
      import { adminApi } from './admin/admin-api.ts';
      import { PersonalFields, DetailVisibility, DiscoveryFields } from './profile-fields.tsx';
      import { initialScopes, privacySummary } from '@closechat/shared/profile';
      import { ProfilePage, ProfileCardPage, useProfileCard } from './pages/profile.tsx';
      import { DirectorySearch, FriendsPage, ClctNotices } from './pages/friends.tsx';
      import { AppThemeProvider } from './theme.tsx';
      import { AppToastProvider } from './feedback.tsx';
      import { PageTransition } from './motion.tsx';
      import { SettingsPage } from './pages/settings.tsx';
      import { ChatComposer } from './pages/chat-composer.tsx';
      import { ChatPane } from './pages/chat-pane.tsx';
      import { MessagesPage } from './pages/messages.tsx';
      import { ConversationRow } from './pages/conversation-list.tsx';
      import { SocketProvider } from './socket-context.tsx';
      import { sharedChat } from './session-channel.ts';
      import { SearchBox } from './search/search.tsx';
      import { socketStore } from './socket.ts';
      import { useStore } from './stores.ts';
      import { StickerPicker } from './pages/sticker-panel.tsx';
      import { ImageFrame } from './pages/chat-images.tsx';
      import { cacheSource, mediaCache } from './media-cache.ts';
      import { prepareAndUploadImage, prepareAndUploadSticker } from './image-upload.ts';
      import { api } from './api.ts';
      import { pluginState } from './plugins/runtime.ts';
      import { conversationsStore, friendsStore, sessionStore, invalidateStickers } from './stores.ts';
      import { navigate, tabResume, usePath } from './router.tsx';
      import { initializeTelemetry } from './telemetry.ts';
      import { ADMIN_EP } from '@closechat/shared/admin';
      import { EP } from '@closechat/shared/endpoints';
      if(location.pathname.startsWith('/admin/')) initializeTelemetry('admin-web',ADMIN_EP.telemetry);
      if(location.pathname === '/settings/about') initializeTelemetry('chat-web',EP.telemetry);
      window.go = navigate;
      if (location.pathname === '/media-cache') window.fixtureMedia = { api, conversationsStore, cacheSource, mediaCache, prepareAndUploadImage, prepareAndUploadSticker,
        sessionStore,socketStore,sharedChat,
        invalidateStickers, openLibrary: async () => {
          await mediaCache.activateScope('account:device','generation');
          sessionStore.set({phase:'authenticated',identity:{account_id:'account',device_id:'device',session_id:'session'},
            profile:{account_id:'account',nickname:'Fixture',username:'fixture'},
            device:{authKey:new Uint8Array(256).fill(5),authKeyId:'generation'}});
          navigate('/library');
        } };
      sessionStore.set(s => ({...s,profile:{account_id:'fixture',username:'fixture',nickname:'Fixture',privacy:{}}}));
      if (location.pathname.startsWith('/settings')) {
        const options = {profile:'public',nickname:'friends',bio:'self',joinedAt:'friends',
          isSearchable:true,fuzzy:true,nicknameSearch:true,sharesPresence:true,
          revision:1,scopes:initialScopes(),heatmap:true,pending:[],details:{gender:'',birthday:'',region:''},
          available:{discovery:true,scopes:true,heatmap:true,activity:true,notices:true,applications:true}};
        window.deliverPreferences = (error='') => friendsStore.set(s => ({
          ...s, error, summary:error ? undefined : {incoming:0,options}
        }));
        if (location.pathname !== '/settings/privacy') window.deliverPreferences();
      }
      const messages = location.pathname === '/messages';
      const workspace = location.pathname === '/settings/data' || messages;
      if (location.pathname === '/reading' || location.pathname === '/summaries') {
        if (location.pathname === '/summaries') Object.assign(api, window.summaryFixture);
        sessionStore.set(s=>({...s,phase:'authenticated',identity:{account_id:'fixture',device_id:'fixture',session_id:'fixture'},
          device:{authKey:new Uint8Array(256).fill(5),authKeyId:'generation'}}));
        socketStore.set({state:'ready',synced:true,attempt:0,problem:''});
        sharedChat.reconnectNow = () => {};
        // This host has no session worker. Reaction scenarios install the encrypted peer below.
        sharedChat.reaction = () => crypto.randomUUID();
        tabResume.visit(sessionStore.get().identity.session_id,location.pathname);
        window.readFixture = {api,sharedChat,conversationsStore,socketStore};
      }
      function Reading() {
        const current = useStore(conversationsStore).conversations[0];
        if (!current) return null;
        return <SocketProvider><div style={{display:'flex',position:'fixed',inset:0}}>
          {innerWidth > 760 && <aside style={{width:270}}><ConversationRow conversation={current} accountId="fixture" now={Date.now()}
            active onOpen={()=>{}} onProfile={()=>{}} /></aside>}
          <div data-chat-stage style={{flex:1,minWidth:0}}><section data-chat-viewport style={{display:'flex',flexDirection:'column',height:innerWidth>767?'100%':undefined}}>
            <ChatPane conversation={current} />
          </section></div>
        </div></SocketProvider>;
      }
      if (workspace) {
        localStorage.setItem('closechat.onboarded.fixture','1');
        sessionStore.set(s=>({...s,phase:'authenticated',identity:{account_id:'fixture',device_id:'fixture',session_id:'fixture'}}));
        await mediaCache.activateScope('fixture:device','generation');
        window.fixtureMedia = {mediaCache};
      }
      const slots = ['settings.page','appearance.accent'];
      const bundle = {id:'fixture.host',name:'Fixture',version:'1.0.0',permissions:['ui.surface.v1','settings.page.v1'],
        client:{slots,colors:[['blue','Blue','#1166aa']],surfaces:slots.map((slot,i)=>({
          slot,id:i?'accent':'settings',title:'Fixture',html:${JSON.stringify(html)}}))}};
      pluginState.set(s => ({...s,pending:false,ready:true,entries:[{bundle,active:true}]}));
      function PersonalFixture() {
        const [value,change] = useState({gender:'',birthday:'2000-02-28',region:''});
        const [scopes,setScopes] = useState(initialScopes());
        const [discovery,edit] = useState({isSearchable:true,fuzzy:true,nicknameSearch:true});
        return <><PersonalFields value={value} change={change} scopes={scopes}/>
          <DetailVisibility scopes={scopes} change={setScopes}/>
          <DiscoveryFields value={discovery} change={edit}/></>;
      }
      if (location.pathname === '/fixture-notices') {
        const notices = ${JSON.stringify(notices.filter(n => n.kind === 'privacy' && n.setting))};
        window.showNotice = (isSearchable, groups = ['discovery','scopes','heatmap']) => {
          const prefs = {revision:isSearchable ? 1 : 2,isSearchable,fuzzy:isSearchable,
            nicknameSearch:isSearchable,scopes:initialScopes(),heatmap:true};
          const pending = notices.filter(n=>groups.includes(n.setting)).map(notice =>
            ({...notice,description:privacySummary(notice.setting,prefs)}));
          friendsStore.set(s=>({...s,summary:{options:{...prefs,pending}}}));
        };
        window.showNotice(true);
      }
      if (messages || ['/community','/fixture-profile','/fixture-search'].includes(location.pathname)) {
        sessionStore.set(s=>({...s,phase:'authenticated',identity:{account_id:'fixture',device_id:'fixture',session_id:'fixture'},
          device:{authKey:new Uint8Array(256).fill(5),authKeyId:'generation'}}));
        api.directory = async (_,packet) => window.calendarReply ? window.calendarReply(packet) : window.communityData;
        window.activityPeople = (viewer, peer) => {
          sessionStore.set(s=>({...s,profile:{...s.profile,avatar:viewer}}));
          conversationsStore.set(s=>({...s,conversations:[{
            conversation_id:'one',peer_account_id:'peer-id',peer_username:'peer',
            peer_nickname:'聊天列表里的名字',peer_avatar:peer
          }]}));
        };
        if (messages) {
          api.conversations = async () => ({conversations:[]});
          socketStore.set({state:'ready',synced:true,attempt:0,problem:''});
        }
        if (messages || location.pathname === '/fixture-search') {
          tabResume.visit(sessionStore.get().identity.session_id,location.pathname);
          api.search = async () => window.searchData;
        }
        api.profileOf = async username => ({username, nickname:username==='solo'?undefined:username==='same'?username:'星野',
          bio:'在这里记录生活。', presence:username==='solo'?'online':'offline',joinedAt:'2025-12-18T12:00:00Z',
          relationship:username==='fixture'?'self':'friend',avatar:window.fixturePortrait ?? null,
          homepageAvailable:true,display:window.displayPacket});
        adminApi.pluginSchema = async () => ({
          version:'1.0.0',digest:'fixture-plan',packageHash:'fixture-package',blockers:[],
          actions:[{table:'records',sql:'CREATE TABLE fixture_records (id INTEGER)'}],
        });
      }
      function People() {
        const profile = useProfileCard();
        return <div style={{padding:24}}>
          {['peer','same','solo'].map(user=><button key={user} onClick={e=>profile.show(user,e.currentTarget)}>{user}</button>)}
          {profile.card}
        </div>;
      }
      function Screen() {
        const path = usePath();
        if (path==='/fixture-notices') return <ClctNotices/>;
        if (path==='/fixture-search') return <div style={{width:'min(360px,100vw)', container:'conversation-list / inline-size'}}>
          <SearchBox active={false}/>
        </div>;
        if (path==='/fixture-requests') return <DirectorySearch scope="requests" dialogOrigin="/friends"/>;
        if (path==='/community') return <PersonalFixture/>;
        if (path==='/fixture-table') return <PluginDatabasePage ready actor={{is_root:true}} bundle={{...bundle,
          storage:{tables:[{name:'records',scope:'account',columns:[{name:'id',type:'string'}],primary:['id']}]}}}/>;
        if (path==='/fixture-people') return <People/>;
        if (path.startsWith('/profiles/card/')) return <main style={{height:'100dvh',display:'flex',flexDirection:'column'}}>
          <ProfileCardPage username={path.split('/').at(-1)}/></main>;
        if (path==='/peer' || path==='/solo') return <ProfilePage authenticated username={path.slice(1)}/>;
        if (path.split('?')[0]==='/fixture-profile') return <PageTransition path="/fixture-profile">
          <ProfilePage authenticated username="peer"/>
        </PageTransition>;
        if (path.split('?')[0]==='/fixture-owner') return <ProfilePage authenticated username="fixture"/>;
        if (path.startsWith('/messages/')) return null;
        if (path.startsWith('/friends')) return <main style={{height:'100dvh',display:'flex',flexDirection:'column'}}>
          <FriendsPage path={path}/></main>;
        if(path === '/summaries') return <SocketProvider><div style={{height:'100dvh'}}><MessagesPage/></div></SocketProvider>;
        if(path === '/reading') return <Reading/>;
        if(path === '/media-cache') return null;
        if(path === '/library') return <div style={{width:360,height:390}}>
          {window.fixtureMedia?.frames?.map(attachment =>
            <ImageFrame key={attachment.id} attachment={attachment} onOpen={()=>{}} />)}
          <StickerPicker gif canSend conversationId="fixture" onClose={()=>navigate('/media-cache')} renderPanel={panel=>panel} />
        </div>;
        if(path === '/composer') return <div data-chat-stage style={{position:'fixed',inset:0}}>
          <section data-chat-viewport style={{display:'flex',flexDirection:'column'}}>
            <div data-message-history style={{flex:1}}/>
            <ChatComposer isFriend canSend accountId="fixture" conversationId="fixture" onClearReply={()=>{}}/>
          </section></div>;
        return <PageTransition path="/settings"><SettingsPage projectionRevision={0}/></PageTransition>;
      }
      createRoot(document.querySelector('#root')).render(<StrictMode><AppThemeProvider><AppToastProvider>
        {location.pathname.startsWith('/admin/') ? <AdminApp/> : messages ? <SocketProvider><App/></SocketProvider>
          : workspace ? <App/> : <Screen/>}</AppToastProvider></AppThemeProvider></StrictMode>);
    ` },
  });
  const js = Buffer.from((await hostBundle).outputFiles[0].contents);
  const css = readFileSync(new URL('../packages/frontend/src/styles.css', import.meta.url), 'utf8');
  const url = 'https://fixture.test' + path;
  await page.route('**/*', route => {
    const target = route.request().url();
    if (target === 'https://fixture.test/admin/api/v1/telemetry' || target === 'https://fixture.test/api/v1/telemetry') {
      return route.fulfill({json:{enabled:true,environment:'development',dsn:'https://publickey@fixture.test/42',
        errors:true,sessions:true,performance:true,tracesSampleRate:1}});
    }
    if (target.startsWith('https://fixture.test/api/42/envelope/')) return route.fulfill({json:{}});
    if (adminRoute && target.startsWith('https://fixture.test/admin/api/v1/')) return adminRoute(route);
    // WebKit 也会把页面自产的 blob: 交给路由。让浏览器解析，不能按外部网络请求拦截。
    if (target.startsWith('blob:https://fixture.test/')) return route.continue();
    if (target === url || new URL(target).origin==='https://fixture.test' && new URL(target).pathname==='/fixture-profile') {
      return route.fulfill({ contentType:'text/html', body:
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<style>' + css + '</style><div id="root"></div><script type="module" src="/host.js"></script>' });
    }
    if (target === 'https://fixture.test/host.js') return route.fulfill({ contentType:'text/javascript', body:js });
    if (target === 'https://fixture.test/symbol-worker.ts') return route.fulfill({contentType:'text/javascript',
      body:stripTypeScriptTypes(readFileSync(new URL('../packages/frontend/src/pages/symbol-worker.ts', import.meta.url), 'utf8'))});
    if (target === 'https://fixture.test/media-cache-worker.ts') {
      cacheBundle ??= build({bundle:true,write:false,format:'esm',
        entryPoints:[fileURLToPath(new URL('../packages/frontend/src/media-cache-worker.ts',import.meta.url))]});
      return cacheBundle.then(bundle=>route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text}));
    }
    if (target === 'https://fixture.test/projection-worker.ts') {
      projectionBundle ??= build({bundle:true,write:false,format:'esm',
        entryPoints:[fileURLToPath(new URL('../packages/frontend/src/projection-worker.ts',import.meta.url))]});
      return projectionBundle.then(bundle=>route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text}));
    }
    if (target === 'https://fixture.test/sticker-render-worker.ts') {
      tileBundle ??= build({bundle:true,write:false,format:'esm',
        entryPoints:[fileURLToPath(new URL('../packages/frontend/src/media/sticker-render-worker.ts',import.meta.url))]});
      return tileBundle.then(bundle=>route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text}));
    }
    if (target === 'https://fixture.test/webp-worker.ts') {
      encoderBundle ??= build({bundle:true, write:false,format:'esm',loader:{'.wasm':'dataurl'},
        entryPoints:[fileURLToPath(new URL('../packages/frontend/src/webp-worker.ts',import.meta.url))]});
      return encoderBundle.then(bundle => route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text}));
    }
    return route.abort();
  });
  await page.goto(url, {timeout:12000});
  page.setDefaultTimeout(5000);
}

async function assertDiagnosticAnchor(page) {
  const dialog=page.getByRole('dialog',{name:'诊断信息'});
  await dialog.evaluate(async el=>{ await Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{}))); });
  const delta=await dialog.evaluate(el=>{
    const icon=document.querySelector('button[aria-label="查看诊断信息"] > span:last-child').getBoundingClientRect();
    const box=el.getBoundingClientRect();
    const transform=el.style.getPropertyValue('--closechat-flyout-start-transform');
    const start=new DOMMatrixReadOnly(transform);
    const [ox,oy]=el.style.getPropertyValue('--closechat-flyout-origin').split(' ').map(parseFloat);
    const end=Math.min(innerWidth-12,Math.max(12+box.width,icon.right));
    return [box.left+start.e-icon.left,box.top+start.f-icon.top,
      box.width*start.a-icon.width,box.height*start.d-icon.height,box.right-end,
      box.left+ox-icon.left-icon.width/2,box.top+oy-icon.top-icon.height/2];
  });
  assert(delta.every(d=>Math.abs(d)<2),'diagnostics must open from the chevron and align to its end '+JSON.stringify(delta));
}

check('chat about and settings keep the viewport at the pane edge and deliver Web Vitals on pagehide', async page=>{
  await openHost(page,'/settings/about');
  for (const [path, selector, width] of [
    ['/settings/about','[data-settings-group="项目信息"]',920],
    ['/settings','section[aria-label="当前账户"]',960],
    ['/settings/profile','[data-settings-group="账户资料"]',960],
    ['/settings/privacy','[data-settings-group="Sentry 遥测"]',960],
    ['/settings/security','[data-settings-group="服务器验证"]',960],
    ['/settings/appearance','[data-settings-group="外观模式"]',960],
  ]) {
    if (path!=='/settings/about') await page.evaluate(path=>window.go(path),path);
    const column=page.locator('[data-settings-content]').filter({has:page.locator(selector)});
    await column.waitFor();
    const bounds=await column.evaluate(el=>{
      const pane=el.parentElement;
      const rect=el.getBoundingClientRect();
      const viewport=pane.getBoundingClientRect();
      return {edge:pane.parentElement.getBoundingClientRect().right-viewport.right,
        width:rect.width, left:rect.left-viewport.left, right:viewport.left+pane.clientWidth-rect.right,
        overflow:pane.scrollWidth-pane.clientWidth};
    });
    assert(Math.abs(bounds.edge)<1 && bounds.width===width && bounds.left>100 &&
      Math.abs(bounds.left-bounds.right)<1 && bounds.overflow<2,path+' '+JSON.stringify(bounds));
  }
  const request=page.waitForRequest(req=>req.url().includes('/api/42/envelope/') &&
    req.postData()?.includes('"transaction":"web.vitals"'));
  const {fcp,ttfb}=await page.evaluate(()=>{
    const fcp=performance.getEntriesByName('first-contentful-paint','paint')[0]?.startTime;
    const ttfb=performance.getEntriesByType('navigation')[0]?.responseStart;
    window.dispatchEvent(new Event('pagehide'));
    return {fcp,ttfb};
  });
  const raw=(await request).postData();
  const event=JSON.parse(raw.split('\n')[2]);
  strictEqual(event.tags.surface,'chat-web');
  assert(fcp>0 && !raw.includes('https://fixture.test/'));
  strictEqual(event.measurements.fcp.value,fcp);
  // A routed document can have responseStart=0 in WebKit. web-vitals excludes that sample.
  strictEqual(event.measurements.ttfb?.value,ttfb>0 ? ttfb : undefined);
}, {viewport:{width:1800,height:580}});

check('chat about identifies the build and respects local Sentry choices across reloads', async page=>{
  const envelopes = [];
  page.on('request',req=>{
    if (req.url().startsWith('https://fixture.test/api/42/envelope/')) envelopes.push(req.postData());
  });
  await openHost(page,'/settings/about');
  const button=name=>page.getByRole('button',{name,exact:true});
  const build=readBuild(fileURLToPath(new URL('..',import.meta.url)));
  await page.getByText('版本 '+build.display,{exact:true}).waitFor();
  strictEqual(await page.getByRole('link',{name:'QQ 群'}).getAttribute('href'),'https://qm.qq.com/q/n3qfQcibia');
  strictEqual(await page.getByRole('link',{name:'项目主页'}).getAttribute('href'),'https://github.com/kanadex/closechat');
  const developers=page.locator('[data-settings-group="开发者"] a');
  strictEqual(await developers.count(),3);
  const aligned=await developers.evaluateAll(links=>links.every(link=>{
    const [avatar,text,mark]=Array.from(link.children).map(el=>el.getBoundingClientRect());
    return avatar.width===48 && avatar.right<text.left && mark.left>text.right &&
      Math.abs(avatar.y+avatar.height/2-mark.y-mark.height/2)<1 && Math.abs(mark.right-link.getBoundingClientRect().right)<1;
  }));
  assert(aligned,'developer avatar, label and service mark must share one row');
  strictEqual(await page.locator('[data-settings-group="贴纸美术"] a').count(),3);
  await button('查看诊断信息').click({position:{x:20,y:20}});
  const dialog=page.getByRole('dialog');
  await page.getByText('Copyright © 2026 kanadex',{exact:true}).waitFor();
  const area=dialog.getByRole('textbox',{name:'诊断文本'});
  await page.waitForFunction(()=>document.querySelector('textarea[aria-label="诊断文本"]')?.value.includes('SentryUid: '));
  assert(await area.evaluate(el=>el.readOnly && el.wrap==='off' && el.scrollHeight>el.clientHeight));
  const buttons=await dialog.getByRole('button').evaluateAll(items=>items.map(el=>el.getBoundingClientRect().top));
  assert(buttons.length===3 && Math.max(...buttons)-Math.min(...buttons)<1,'diagnostic toolbar must stay aligned');
  await assertDiagnosticAnchor(page);
  if (process.argv.includes('--about-only')) await page.screenshot({path:'.local/diagnosis-mobile.png',scale:'css'});
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
    writeText: async text => {
      // The opening snapshot can finish while the popover is animating.
      window.visibleReport=document.querySelector('textarea[aria-label="诊断文本"]')?.value;
      window.reportText=text;
    },
  }}));
  await button('复制诊断信息').click();
  const [report,visible]=await page.evaluate(()=>[window.reportText,window.visibleReport]);
  assert(visible.includes('ReactVersion: ') && !/^App/m.test(visible));
  assert(visible.startsWith('WebVersion: '+build.display+'\nPackageVersion: '+build.version));
  assert(visible.includes('SentrySdkEnabled: True') && visible.includes('WebSurface: chat-web'));
  assert(!visible.includes('AdminServer.') && !visible.includes('publickey'));
  strictEqual(report,visible,'clipboard and read-only report must be identical');
  const errorRequest=page.waitForRequest(req=>req.url().includes('/api/42/envelope/') &&
    req.postData()?.includes('"type":"event"'));
  await page.evaluate(()=>window.dispatchEvent(new ErrorEvent('error',{error:new TypeError('do-not-upload-fixture-body')})));
  const raw=(await errorRequest).postData();
  const errorPayload=JSON.parse(raw.split('\n')[2]);
  assert(!raw.includes('do-not-upload-fixture-body') && !raw.includes('https://fixture.test/'));
  strictEqual(errorPayload.tags.surface,'chat-web');
  strictEqual(errorPayload.release,build.release);
  strictEqual(errorPayload.exception.values[0].type,'TypeError');
  await button('刷新').click();
  await page.waitForFunction(value=>document.querySelector('textarea[aria-label="诊断文本"]')?.value!==value,visible);
  await page.waitForFunction(id=>document.querySelector('textarea[aria-label="诊断文本"]')?.value.includes('SentryLastErrorEventId: '+id),errorPayload.event_id);
  assert(envelopes.some(s=>s.includes('"type":"session"')));
  assert(envelopes.every(s=>!s.includes('Fixture') && !s.includes('publickey')));
  await button('关闭').click();
  await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='查看诊断信息',null,{timeout:1500});
  await button('查看诊断信息').locator(':scope > span:last-child').click();
  await area.waitFor();
  await assertDiagnosticAnchor(page);
  await button('关闭').click();
  await dialog.waitFor({state:'hidden'});
  await button('查看诊断信息').press('Enter');
  await area.waitFor();
  await assertDiagnosticAnchor(page);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await button('复制群号').click();
  strictEqual(await page.evaluate(()=>window.reportText),'957371760');
  await page.evaluate(()=>window.go('/settings/privacy'));
  for(const label of ['错误报告','性能追踪','会话健康度']) {
    const control=page.getByRole('switch',{name:label,exact:true});
    await control.waitFor();
    assert(await control.isChecked());
    await control.press('Space');
    assert(!(await control.isChecked()));
  }
  strictEqual(await page.evaluate(()=>localStorage.getItem('closechat.telemetry.chat-web.uid')),null);
  const count=envelopes.length;
  await page.goto('https://fixture.test/settings/about');
  await button('查看诊断信息').click();
  await page.waitForFunction(()=>document.querySelector('textarea[aria-label="诊断文本"]')?.value.includes('SentryConfigStatus: ready'));
  const disabled=await area.inputValue();
  assert(disabled.includes('SentryTelemetryEnabled: False') && disabled.includes('SentrySdkEnabled: False') && !disabled.includes('SentryUid:'));
  strictEqual(envelopes.length,count);
}, phone);
function communityPacket(value) {
  const ciphertext = sealMessage(Buffer.alloc(256,5),encodePlaintext({
    salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0,
  },Buffer.from(JSON.stringify(value))),'server-to-client').toString('base64');
  return {ciphertext};
}

check('community views keep user lookup aligned with search results and carry the query into the directory', async page => {
  await openHost(page,'/fixture-search');
  const peer = {id:'peer',username:'fy',nickname:'fy',usernameRanges:[],nicknameRanges:[],count:1};
  await page.evaluate(({search,directory}) => {
    window.searchData = search;
    window.communityData = directory;
  },{search:communityPacket({preferences:defaultSearchPreferences, contacts:[peer],
      records:[{...peer,id:'other',username:'book'}], hits:[]}),
    directory:communityPacket({items:[],total:0,next:null})});
  const input = page.getByRole('textbox',{name:'搜索联系人和聊天记录'});
  const panel = page.locator('[data-search-results]');
  const lookup = panel.getByRole('region',{name:'搜索用户'});
  const row = lookup.getByRole('button');
  await input.click();
  const recent = panel.getByRole('button',{name:'进入综合搜索'});
  await recent.getByText('按用户名或昵称查找').waitFor();
  await panel.getByRole('button',{name:'清空最近搜索'}).waitFor();
  strictEqual(await panel.getByText('搜索用户',{exact:true}).count(),0);
  strictEqual(await recent.locator('.fui-Avatar').count(),0);
  const searchIcon = await recent.locator(':scope > svg').boundingBox();
  const recentName = await recent.getByText('进入综合搜索').boundingBox();
  const peerAvatar = await panel.locator('[data-search-peer="peer"] .fui-Avatar').first().boundingBox();
  assert(Math.abs(searchIcon.x+searchIcon.width/2-peerAvatar.x-peerAvatar.width/2)<1 &&
    Math.abs(recentName.x-peerAvatar.x-peerAvatar.width-12)<1,'search command alignment');
  if(process.argv.includes('--navigation-preview')) await panel.screenshot({path:'.local/diagnosis-search-recent.png',animations:'disabled'});
  await input.fill('fy');
  await panel.getByRole('button',{name:'更多聊天记录'}).waitFor();
  strictEqual(await panel.locator('[data-search-section]').evaluateAll(sections=>
    sections.map(section=>section.dataset.searchSection).join(',')),'contacts,records,people');
  strictEqual(await row.innerText(),'fy');
  const bounds = await row.boundingBox();
  const contact = await panel.locator('[data-search-peer="peer"]').boundingBox();
  assert(Math.abs(bounds.x-contact.x)<1 && Math.abs(bounds.width-contact.width)<1 && bounds.height>=36);
  strictEqual(await lookup.evaluate(el=>getComputedStyle(el).borderTopWidth),'1px');
  const background = () => row.evaluate(el=>getComputedStyle(el).backgroundColor);
  const idle = await background();
  await row.hover({position:{x:bounds.width-12,y:bounds.height/2}});
  assert(await background() !== idle);
  if(process.argv.includes('--navigation-preview')) await panel.screenshot({path:'.local/diagnosis-search.png',animations:'disabled'});
  await page.setViewportSize({width:320,height:640});
  const term = 'longkey'.repeat(7);
  await input.fill(term);
  await row.getByText(term).waitFor();
  assert(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth));
  assert(await row.locator('span').evaluate(el=>el.scrollWidth>el.clientWidth && getComputedStyle(el).textOverflow==='ellipsis'));
  await row.press('Enter');
  const target = page.getByRole('textbox',{name:'用户名或昵称'});
  strictEqual(await target.inputValue(),term);
  assert(!page.url().includes(term));
  await page.evaluate(()=>window.go('/fixture-search'));
  await input.click();
  await panel.getByRole('button',{name:'清空最近搜索'}).waitFor();
  await input.pressSequentially('fy');
  await panel.getByRole('button',{name:'更多聊天记录'}).waitFor();
  strictEqual(await row.innerText(),'fy');
  const narrow = await row.boundingBox();
  await row.click({position:{x:narrow.width-12,y:narrow.height/2}});
  strictEqual(await target.inputValue(),'fy');
});

async function messageDirectory(page) {
  await openHost(page,'/messages');
  await page.evaluate(({search,directory})=>{
    window.searchData=search;
    window.communityData=directory;
  },{search:communityPacket({preferences:defaultSearchPreferences,contacts:[],records:[],hits:[]}),
    directory:communityPacket({items:[],total:0,next:null})});
  const tab=name=>page.getByRole('navigation',{name:'主导航'}).getByRole('link',{name,exact:true});
  return {
    messages:tab('消息'), friends:tab('好友'),
    add:page.getByRole('button',{name:'添加',exact:true}),
    command:page.getByRole('menuitem',{name:'添加好友'}),
    home:page.getByRole('button',{name:'搜索好友'}),
    field:page.getByRole('textbox',{name:'用户名或昵称'}),
    parent:page.getByRole('navigation',{name:'页面层级'}).getByRole('link'),
  };
}

check('community views open add friend under Friends from the mobile message shortcuts',async page=>{
  const {messages,friends,add,command,home,field,parent}=await messageDirectory(page);
  await add.tap();
  await page.evaluate(()=>{
    window.directoryFrames=[];
    function sample() {
      const list=document.querySelector('[data-friend-actions]');
      const field=document.querySelector('input[aria-label="用户名或昵称"]');
      window.directoryFrames.push(list?'friends':field?'add':'messages');
      if (!field) requestAnimationFrame(sample);
    }
    sample();
  });
  await command.tap();
  await field.waitFor();
  await page.waitForFunction(()=>window.directoryFrames.includes('add'));
  strictEqual(await page.evaluate(()=>window.directoryFrames.includes('friends')),false);
  strictEqual(new URL(page.url()).pathname,'/friends/add');
  strictEqual(await friends.getAttribute('aria-current'),'page');
  strictEqual(await parent.innerText(),'好友');
  strictEqual(await parent.getAttribute('href'),'/friends');
  if (process.argv.includes('--directory-preview')) {
    await field.evaluate(el=>Promise.all(el.closest('[data-route-state]').getAnimations().map(animation=>animation.finished)));
    await page.screenshot({path:'.local/diagnosis-add-friend-'+page.context().browser().browserType().name()+'.png',
      clip:{x:0,y:0,width:390,height:390},scale:'css'});
  }
  await page.goBack();
  await home.waitFor();
  strictEqual(new URL(page.url()).pathname,'/friends');
  await page.goForward();
  await field.waitFor();
  await parent.tap();
  await home.waitFor();
  await messages.tap();
  await add.waitFor();
  await friends.tap();
  await home.waitFor();
  strictEqual(new URL(page.url()).pathname,'/friends');

  await messages.tap();
  const input=page.getByRole('textbox',{name:'搜索联系人和聊天记录'});
  await input.fill('fixture');
  await page.getByRole('button',{name:'搜索用户 fixture'}).tap();
  strictEqual(await field.inputValue(),'fixture');
  strictEqual(await parent.getAttribute('href'),'/friends');
  await messages.tap();
  await add.waitFor();
  await friends.tap();
  strictEqual(await field.inputValue(),'fixture');
  await field.press('Escape');
  await home.waitFor();
  strictEqual(new URL(page.url()).pathname,'/friends');
  await page.getByRole('button',{name:'添加好友',exact:true}).tap();
  strictEqual(await field.inputValue(),'');
  strictEqual(await parent.getAttribute('href'),'/friends');
  await parent.tap();
  await home.waitFor();
},phone);

check('community views keep the desktop add friend dialog over Messages without changing the Friends tab',async page=>{
  const {messages,friends,add,command,home}=await messageDirectory(page);
  await add.click();
  await command.click();
  const dialog=page.getByRole('dialog',{name:'添加好友'});
  await dialog.getByRole('button',{name:'关闭搜索'}).click();
  await dialog.waitFor({state:'detached'});
  await page.waitForURL(url=>url.pathname==='/messages');
  strictEqual(await messages.getAttribute('aria-current'),'page');
  await friends.click();
  await home.waitFor();
  strictEqual(new URL(page.url()).pathname,'/friends');
});

check('community views load one complete settings form and only offer retry after failure', async page => {
  await openHost(page,'/settings/privacy');
  const panel = page.locator('[data-settings-content]');
  await panel.locator('.fui-Spinner').waitFor();
  strictEqual(await panel.locator('[data-settings-group],button').count(),0);
  await page.evaluate(()=>window.deliverPreferences('隐私设置读取失败'));
  await panel.getByRole('button',{name:'重试'}).waitFor();
  strictEqual(await panel.locator('[data-settings-group]').count(),0);
  await page.evaluate(()=>window.deliverPreferences());
  await panel.getByRole('button',{name:'生日可见范围'}).waitFor();
  const order = await panel.locator('[data-settings-group]').evaluateAll(rows=>rows.map(row=>row.dataset.settingsGroup));
  strictEqual(order.join(','),'可见范围,陌生人搜索,资料展示,主页活动,在线状态,Sentry 遥测');
  assert(await panel.getByRole('switch',{name:'昵称搜索'}).isChecked());
  assert(await panel.getByRole('switch',{name:'向好友显示在线状态'}).isChecked());
  strictEqual(await panel.getByRole('button',{name:'重试'}).count(),0);
  if(process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-privacy.png',animations:'disabled'});
  await panel.getByRole('switch',{name:'模糊匹配'}).click();
  assert(await panel.getByRole('switch',{name:'昵称搜索'}).isDisabled());
  await panel.getByRole('button',{name:'撤销修改'}).click();
  assert(await panel.getByRole('switch',{name:'昵称搜索'}).isChecked());
});



check('community views show effective privacy changes in one flowing paragraph', async page => {
  await openHost(page,'/fixture-notices');
  const dialog = page.getByRole('alertdialog',{name:'隐私设置有更新'});
  const summary = dialog.locator('[data-notice-summary]');
  await summary.waitFor();
  assert((await summary.innerText()).startsWith('陌生人搜索新增了模糊匹配和昵称搜索，默认开启。陌生人只需'));
  const groups = dialog.locator('[data-settings-group]');
  strictEqual(await groups.count(),3);
  const birthday = dialog.getByRole('button',{name:'生日可见范围'});
  await birthday.waitFor();
  for (const width of [960,390,320]) {
    await page.setViewportSize({width,height:800});
    await page.evaluate(()=>document.fonts.ready);
    const geometry = await summary.evaluate(el=>{
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = Array.from(range.getClientRects(),rect=>Math.round(rect.top));
      const line = Number.parseFloat(getComputedStyle(el).lineHeight);
      return {flow:tops.every((y,i)=>!i || y-tops[i-1]<=line+2), overflow:el.scrollWidth>el.clientWidth};
    });
    assert(geometry.flow && !geometry.overflow,'notice text must reflow at '+width);
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().bottom <= innerHeight+1),
      'notice must fit the viewport at '+width);
    if (process.argv.includes('--navigation-preview') && width!==320)
      await dialog.screenshot({path:'.local/diagnosis-notice-'+width+'.png',animations:'disabled'});
  }
  await dialog.getByRole('switch',{name:'模糊匹配'}).click();
  assert((await summary.innerText()).includes('保存后，陌生人需要输入完整的用户名'));
  await dialog.getByRole('switch',{name:'通过用户名找到我'}).click();
  assert((await summary.innerText()).includes('保存后，陌生人无法'));
  await birthday.click();
  await page.getByRole('menuitemradio',{name:'仅好友',exact:true}).click();
  assert((await summary.innerText()).includes('生日仅好友可见'));
  assert(!(await dialog.getByRole('switch',{name:'通过用户名找到我'}).isChecked()));
  await page.evaluate(()=>window.showNotice(false,['discovery','scopes']));
  await summary.filter({hasText:'本次更新不会重新开启'}).waitFor();
  assert(!(await summary.innerText()).includes('保存后'));
  strictEqual(await groups.count(),2);
  await page.evaluate(()=>window.showNotice(false,['scopes']));
  await groups.filter({hasText:'生日'}).waitFor();
  strictEqual(await groups.count(),1);
  assert(!(await summary.innerText()).includes('陌生人'));
  await page.evaluate(()=>window.showNotice(true,['discovery']));
  await dialog.getByRole('switch',{name:'模糊匹配'}).waitFor();
  strictEqual(await birthday.count(),0);
});


check('community views keep usernames distinct from nicknames in the profile and both card layouts', async page => {
  await openHost(page,'/community');
  const avatar = 'data:image/png;base64,'+(await sharp({create:{
    width:48,height:48,channels:3,background:'#237b8a',
  }}).png().toBuffer()).toString('base64');
  await page.evaluate(({portrait,empty})=>{
    window.fixturePortrait=portrait;
    window.communityData=empty;
    window.go('/fixture-people');
  },{portrait:communityPacket({avatar}),empty:communityPacket({year:new Date().getFullYear(),
    firstYear:2025,today:new Date().getFullYear()+'-12-31',hidden:true,days:[]})});
  const button = name => page.getByRole('button',{name,exact:true});
  const visit = path => page.evaluate(path=>window.go(path),path);
  const preview = process.argv.includes('--navigation-preview');
  const checkIdentity = async (mode,user,nickname) => {
    const identity = page.locator('[data-profile-identity="'+mode+'"]');
    await identity.getByText(user,{exact:true}).waitFor();
    const rows = await identity.evaluate(node=>Array.from(node.children).map(el=>{
      const style=getComputedStyle(el);
      const box=el.getBoundingClientRect();
      return {text:el.textContent,left:box.left,center:box.left+box.width/2,
        top:box.top,bottom:box.bottom,size:parseFloat(style.fontSize),weight:Number(style.fontWeight)};
    }));
    const status = user==='solo' ? '在线' : '离线';
    deepStrictEqual(rows.map(row=>row.text),nickname?[nickname,user,status]:[user,status]);
    const handle=rows.at(-2);
    assert(handle.weight===400 && (!nickname || rows[0].weight>handle.weight && rows[0].size>handle.size),
      'username styled as a nickname');
    const axis=mode==='page'?'center':'left';
    assert(rows.every(row=>Math.abs(row[axis]-handle[axis])<1),'identity alignment '+JSON.stringify(rows));
    const nameGap = mode==='page' ? 0 : 2;
    const presenceGap = mode==='page' ? 8 : 2;
    if(nickname) assert(Math.abs(handle.top-rows[0].bottom-nameGap)<1,'nickname spacing '+JSON.stringify(rows));
    assert(Math.abs(rows.at(-1).top-handle.bottom-presenceGap)<1,'presence spacing '+JSON.stringify(rows));
    if(mode==='page') {
      const heading=identity.getByRole('heading');
      assert(await heading.evaluate(node=>{
        const style=getComputedStyle(node);
        return style.marginTop==='0px' && style.marginBottom==='0px';
      }),'profile heading has default margins');
    }
    const image = page.locator(mode==='page'?'article img':'[aria-label="打开个人主页"] img').first();
    assert(await image.evaluate(async el=>{await el.decode();return el.naturalWidth===48;}),'card image');
  };
  await page.setViewportSize({width:960,height:700});
  for (const user of ['peer','same','solo']) {
    await button(user).click();
    await checkIdentity('card',user,user==='peer'?'星野':null);
    if (preview && user!=='same') await page.locator('.fui-PopoverSurface').screenshot({
      path:'.local/diagnosis-profile-card-'+user+'.png',animations:'disabled'});
    await button('打开个人主页').press('Escape');
    await page.locator('[data-profile-identity="card"]').waitFor({state:'detached'});
  }
  for (const width of [320,428,720]) {
    await page.setViewportSize({width,height:740});
    const user=width===428?'solo':'peer';
    await button(user).click();
    await checkIdentity('mobile',user,user==='peer'?'星野':null);
    await button('更多操作').waitFor();
    const bio=await page.getByText('在这里记录生活。',{exact:true}).boundingBox();
    const joined=await page.getByText(/^加入于/).boundingBox();
    assert(bio && joined && Math.abs(joined.y-bio.y-bio.height-12)<1,'mobile profile detail spacing');
    const send=button('发消息');
    const bounds=await send.evaluate(node=>{
      const rect=node.getBoundingClientRect();
      const avatar=document.querySelector('[aria-label="打开个人主页"]').getBoundingClientRect();
      return [rect.left,innerWidth-rect.right,avatar.left];
    });
    assert(bounds[0]>0 && Math.max(...bounds)-Math.min(...bounds)<1,'mobile action insets '+bounds.join(','));
    if(preview && width===428) await page.screenshot({path:'.local/diagnosis-profile-contact.png',animations:'disabled'});
    await button('打开个人主页').click();
    await checkIdentity('page',user,user==='peer'?'星野':null);
    if(preview && width!==320) await page.locator('article').screenshot({
      path:width===720?'.local/diagnosis-profile-name.png':'.local/diagnosis-profile-online.png',animations:'disabled'});
    assert(!(await page.title()).includes('@'));
    await visit('/fixture-people');
  }
});

function calendarMonthEnd(month,today) {
  const [year,number] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year,number,0)).toISOString().slice(0,10);
  return last<today ? last : today;
}

async function serveCalendar(page, reply) {
  await page.exposeFunction('calendarReply',async ciphertext=>{
    const bytes = openMessage(Buffer.alloc(256,5),Buffer.from(ciphertext,'base64'),'client-to-server');
    const {command} = JSON.parse(decodePlaintext(bytes).payload.toString('utf8'));
    strictEqual(command.action,'activity');
    return reply(command.window,command.year);
  });
}

check('community views keep a rolling calendar across New Year and open future dates in a selected year',async page=>{
  await page.emulateMedia({colorScheme:'dark'});
  await openHost(page,'/community');
  await page.setViewportSize({width:1120,height:920});
  const today='2027-01-01';
  const recentFrom='2025-12-29';
  const history=[
    {date:'2026-12-31',count:13,level:2,partial:true},
    {date:today,count:87,level:4,partial:false},
  ];
  const calls=[];
  let hidden=false;
  await serveCalendar(page,(window,year)=>{
    calls.push(window);
    const recent=window==='recent';
    if(recent) year=2027;
    if(hidden) return communityPacket({year,today,firstYear:2027,hidden:true,days:[]});
    const period=activityPeriod(year,today,undefined,window);
    const from=recent ? recentFrom : typeof window==='object' ? period.from : year+'-01-01';
    const to=typeof window==='object' ? period.to : recent ? today : year+'-12-31';
    const days=history.filter(day=>day.date>=from && day.date<=to);
    const result={year,today,firstYear:2026,days,...(recent ? {recentFrom} : {})};
    if(!period) return communityPacket(result);
    const count=days.filter(day=>day.date>=period.from && day.date<=period.to).reduce((sum,day)=>sum+day.count,0);
    return communityPacket({...result,detail:{date:period.from,endDate:period.to,month:period.month,
      ...earlierActivity(period,null),private:count>0,privateCount:count,conversations:[]}});
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor();
  const grid=page.locator('[data-activity-calendar]');
  const tiles=grid.locator('button');
  const panel=page.locator('[data-settings-group="年度活动"]');
  const preview=async name=>{
    if(process.argv.includes('--navigation-preview')) await panel.screenshot({
      path:'.local/diagnosis-activity-'+name+'.png',animations:'disabled'});
  };
  const switchTo=async name=>{
    await button('活动年份').click();
    await page.getByRole('menuitemradio',{name,exact:true}).click();
  };
  await page.evaluate(()=>window.go('/fixture-profile'));
  await heading('2027年1月');
  deepStrictEqual(calls,['recent']);
  await page.getByText('活跃 2 天，至少有 100 次活动',{exact:true}).waitFor();
  await page.getByText('87 次私有活动',{exact:true}).waitFor();
  strictEqual(await tiles.count(),369);
  strictEqual(await tiles.first().getAttribute('aria-label'),'2025年12月29日没有活动');
  strictEqual(await tiles.last().getAttribute('tabindex'),'0');
  strictEqual(await grid.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),53);
  await preview('recent');
  await button('2026年12月31日至少有 13 次活动').click();
  await heading('2026年12月31日');
  strictEqual(new URL(page.url()).search,'');
  await button('2027年1月1日有 87 次活动').click({modifiers:['Shift']});
  await heading('2026年12月31日至2027年1月1日');
  strictEqual(await grid.locator('[aria-pressed=true]').count(),2);
  await switchTo('2027 年');
  await heading('2027年1月');
  strictEqual(new URL(page.url()).search,'?from=2027-01-01&to=2027-01-01');
  strictEqual(await tiles.count(),365);
  strictEqual(await tiles.last().getAttribute('aria-label'),'2027年12月31日没有活动');
  await page.getByText('活跃 1 天，共有 87 次活动',{exact:true}).waitFor();
  await preview('natural');
  await button('2027年3月2日没有活动').click();
  await heading('2027年3月2日');
  await page.getByText('当天暂无活动记录',{exact:true}).waitFor();
  strictEqual(new URL(page.url()).search,'?from=2027-03-02&to=2027-03-02');
  await page.reload();
  await heading('2027年3月2日');
  strictEqual(await button('2027年3月2日没有活动').getAttribute('tabindex'),'0');
  await button('显示更多活动').click();
  await heading('2027年2月');
  await button('显示更多活动').click();
  await heading('2027年1月');
  await page.getByText('87 次私有活动',{exact:true}).waitFor();
  await button('查看整月').click();
  await heading('2027年3月');
  strictEqual(new URL(page.url()).search,'?from=2027-03-01&to=2027-03-31');
  await page.setViewportSize({width:320,height:740});
  await switchTo('近一年');
  await heading('2027年1月');
  strictEqual(new URL(page.url()).search,'');
  strictEqual(await tiles.count(),369);
  assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth+1),'rolling calendar overflow');
  await preview('recent-mobile');
  await button('查看全年').click();
  await heading('2027年1月1日');
  strictEqual(await tiles.count(),365);
  strictEqual(new URL(page.url()).search,'?from=2027-01-01&to=2027-01-01');
  hidden=true;
  await tiles.first().focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await grid.waitFor({state:'detached'});
  deepStrictEqual(calls.at(-1),{from:'2027-01-02',to:'2027-01-02'});
});

check('community views page through calendar months, gaps and selected ranges', async page => {
  await openHost(page,'/community');
  const button = name => page.getByRole('button',{name,exact:true});
  const periods = page.locator('[data-activity-period]');
  const dates = page.locator('[data-activity-calendar] button');
  const calls = [];
  let hidden = false;
  let fail = false;
  let release;
  const pending = new Promise(resolve=>{release=resolve;});
  const year = 2026;
  const today = '2026-12-28';
  const days = ['2026-01-01','2026-12-12',today].map(date=>({
    date,count:date==='2026-12-12'?14:4,level:date==='2026-12-12'?3:2,partial:false,
  }));
  const result = {year,firstYear:2019,today};
  await serveCalendar(page,async query=>{
    calls.push(query);
    if (hidden) return communityPacket({...result,days:[],hidden:true});
    if (fail) throw Error('offline');
    const month=typeof query==='string'?'2026-12':query.month;
    const date=month?month+'-01':query.from;
    const endDate=month ? calendarMonthEnd(month,today) : query.to;
    const adjacent=new Date(Date.parse(date.slice(0,7)+'-01')-86400000).toISOString().slice(0,7);
    const previous={month:adjacent};
    const active=['2026-01','2025-12','2019-06'].find(m=>m<date.slice(0,7));
    const previousActiveMonth=active===adjacent ? undefined : active;
    if (query.from==='2026-01-03') await pending;
    const empty=month==='2026-11';
    const messages=month==='2026-01'?4:month?18:4;
    const conversations=empty?[]:[{id:'one',target:{kind:'direct',counterpart:'viewer'},messages,
      attachments:0,added:0,removed:0,reads:0}];
    return communityPacket({...result,days:query==='recent'?days:[],recentFrom:'2025-12-29',detail:{
      date,endDate,month,previous,previousActiveMonth,
      private:false,privateCount:0,conversations,
    }});
  });
  await page.setViewportSize({width:1120,height:920});
  await page.evaluate(()=>window.go('/fixture-profile'));
  await page.getByRole('heading',{name:'2026年12月',exact:true}).waitFor();
  deepStrictEqual(calls,['recent']);
  strictEqual(await dates.and(page.locator('[aria-pressed=true]')).count(),0);
  await button('2026年12月28日有 4 次活动').click();
  await page.getByRole('heading',{name:'2026年12月28日'}).waitFor();
  assert(!new URL(page.url()).search,'a single day must not change the profile URL');
  deepStrictEqual(calls.at(-1),{from:today,to:today});
  fail=true;
  await button('显示更多活动').click();
  await button('重试').waitFor();
  strictEqual(await periods.count(),1);
  fail=false;
  await button('重试').click();
  await page.getByText('该月暂无活动记录').waitFor();
  deepStrictEqual(calls.at(-1),{month:'2026-11'});
  strictEqual(new URL(page.url()).search,'?from=2026-11-01&to=2026-11-30');
  strictEqual(await periods.count(),2);
  await button('跳至2026年1月').click();
  await page.getByRole('heading',{name:'2026年1月',exact:true}).waitFor();
  await button('显示更多活动').click();
  await page.getByRole('heading',{name:'2025年12月'}).waitFor();
  await button('跳至2019年6月').click();
  await page.getByRole('heading',{name:'2019年6月'}).waitFor();
  strictEqual(new URL(page.url()).search,'?from=2019-06-01&to=2019-06-30');
  deepStrictEqual(await periods.evaluateAll(nodes=>nodes.map(el=>el.dataset.activityPeriod)),
    [today,'2026-11','2026-01','2025-12','2019-06']);
  await button('显示更多活动').waitFor();
  if(process.argv.includes('--navigation-preview')) await page.locator('[data-settings-group="年度活动"]').screenshot({
    path:'.local/diagnosis-activity-months.png',animations:'disabled'});
  await button('查看整月').click();
  await page.getByRole('heading',{name:'2026年12月',exact:true}).waitFor();
  strictEqual(await periods.count(),1);
  const january=day=>button('2026年1月'+day+'日'+(day===1?'有 4 次活动':'没有活动'));
  await january(3).click();
  await page.waitForFunction(()=>document.querySelector('[aria-live="polite"][aria-busy=true]'));
  const spinner=page.locator('[aria-live="polite"][aria-busy=true] [role="progressbar"]');
  await spinner.waitFor();
  // The scrollable heatmap has its own intrinsic width. The loader belongs to the panel.
  const frame=await page.locator('[data-settings-group="年度活动"]').boundingBox();
  const indicator=await spinner.boundingBox();
  assert(Math.abs(frame.x+frame.width/2-indicator.x-indicator.width/2)<1,'loading indicator must be centered');
  if(process.argv.includes('--navigation-preview')) await page.locator('[data-settings-group="年度活动"]').screenshot({
    path:'.local/diagnosis-activity-loading.png',animations:'disabled'});
  // The Jan 3 tooltip covers Jan 1. Keep it visible for this pointer hit test.
  await page.mouse.move(1,1);
  await january(3).hover();
  await page.getByRole('tooltip').filter({hasText:'2026年1月3日没有活动'}).waitFor();
  assert(await january(1).evaluate(day=>{
    const box=day.getBoundingClientRect();
    return document.elementFromPoint(box.left+box.width/2,box.top+box.height/2)===day;
  }),'a day tooltip must leave nearby dates clickable');
  await january(1).click();
  await page.getByRole('heading',{name:'2026年1月1日',exact:true}).waitFor();
  release();
  await january(5).click({modifiers:['Shift']});
  await page.getByRole('heading',{name:'2026年1月1日至5日'}).waitFor();
  deepStrictEqual(calls.at(-1),{from:'2026-01-01',to:'2026-01-05'});
  strictEqual(await dates.and(page.locator('[aria-pressed=true]')).count(),5);
  await page.setViewportSize({width:320,height:740});
  await button('选择时段').click();
  await january(4).click();
  await january(1).click();
  await page.getByRole('heading',{name:'2026年1月1日至4日'}).waitFor();
  const heading = await periods.first().getByRole('heading').boundingBox();
  const whole = await button('查看整月').boundingBox();
  assert(heading.height<=24 && whole.height<=32,'wrapped date range or whole month action');
  await button('显示更多活动').click();
  await page.getByRole('heading',{name:'2025年12月'}).waitFor();
  deepStrictEqual(calls.at(-1),{month:'2025-12'});
  assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth+1),'timeline overflow');
  if(process.argv.includes('--navigation-preview')) await page.locator('[data-settings-group="年度活动"]').screenshot({
    path:'.local/diagnosis-activity-range.png',animations:'disabled'});
  hidden=true;
  await button('显示更多活动').click();
  await page.locator('[data-activity-calendar]').waitFor({state:'detached'});
  strictEqual(await periods.count(),0);
});

check('community views select whole years, cross New Year and keep paging through a multi-year range',async page=>{
  await page.emulateMedia({colorScheme:'dark'});
  await openHost(page,'/community');
  await page.locator('html[data-theme="dark"]').waitFor();
  const button = name => page.getByRole('button',{name,exact:true});
  const heading = name => page.getByRole('heading',{name,exact:true}).waitFor();
  const periods = page.locator('[data-activity-period]');
  const dates = page.locator('[data-activity-calendar] button');
  const calls = [];
  const today = '2026-12-28';
  const history = Array.from({length:5},(_,i)=>2022+i).flatMap(y=>
    ['01-04','04-01','05-22','09-02','11-22','12-11','12-31'].map((day,i)=>({
      date:y+'-'+day,count:(i+1)*2,level:i%4+1,partial:false,
    }))).filter(item=>item.date<=today);
  await serveCalendar(page,(window,year)=>{
    if(window==='recent')year=2026;
    calls.push(window);
    const days = history.filter(d=>d.date.startsWith(year+'-'));
    if (!window) return communityPacket({year,firstYear:2022,today,days});
    const month = typeof window==='string' ? year+'-12' : window.month;
    const rangeStart = window.from==='2023-12-31' && window.to>='2024-12-31' ? window.from : undefined;
    const date = month ? month+'-01' : rangeStart ? window.to.slice(0,4)+'-01-01' : window.from;
    const endDate = month ? calendarMonthEnd(month,today) : window.to;
    const previous = rangeStart ? {from:rangeStart,to:(Number(date.slice(0,4))-1)+'-12-31'}
      : {month:new Date(Date.parse(date.slice(0,7)+'-01')-86400000).toISOString().slice(0,7)};
    const count = history.filter(d=>d.date>=date && d.date<=endDate).reduce((n,d)=>n+d.count,0);
    return communityPacket({year,firstYear:2022,today,days,recentFrom:window==='recent'?'2025-12-29':undefined,detail:{
      date,endDate,month,rangeStart,previous,private:!!count,privateCount:count,conversations:[],
    }});
  });
  async function switchYear(year) {
    await button('活动年份').click();
    await page.getByRole('menuitemradio',{name:year+' 年',exact:true}).click();
    await heading(year+'年12月');
  }
  await page.setViewportSize({width:1120,height:920});
  await page.evaluate(()=>window.go('/fixture-profile'));
  await heading('2026年12月');
  const pick=button('选择时段');
  const controls=page.getByRole('group',{name:'活动时段'});
  assert(await controls.evaluate(node=>!['transparent','rgba(0, 0, 0, 0)'].includes(getComputedStyle(node).backgroundColor)));
  const left = await pick.boundingBox();
  const right = await button('查看全年').boundingBox();
  assert(left.height===right.height && left.y===right.y && right.x>left.x+left.width);
  await button('查看全年').click();
  await heading('2026年1月1日至12月28日');
  deepStrictEqual(calls.at(-1),{from:'2026-01-01',to:today});
  await switchYear(2024);
  strictEqual(new URL(page.url()).search,'?from=2024-12-01&to=2024-12-31');
  await page.reload();
  await heading('2024年12月');
  const before = calls.length;
  await button('查看全年').click();
  await heading('2024年1月1日至12月31日');
  strictEqual(calls.length,before+1);
  strictEqual(await dates.and(page.locator('[aria-pressed=true]')).count(),366);
  strictEqual(await dates.and(page.locator('[data-boundary=true]')).count(),2);
  await button('显示更多活动').click();
  await heading('2023年12月');
  strictEqual(await periods.count(),2);
  if(process.argv.includes('--navigation-preview')) await page.locator('[data-settings-group="年度活动"]').screenshot({
    path:'.local/diagnosis-activity-year.png',animations:'disabled'});
  const link = new URL(page.url());
  deepStrictEqual(Object.fromEntries(link.searchParams),{from:'2023-12-01',to:'2023-12-31'});
  await page.goBack();
  await heading('2024年1月1日至12月31日');
  await page.getByRole('heading',{name:'2023年12月',exact:true}).waitFor({state:'detached'});
  await page.goForward();
  await heading('2023年12月');
  const beforeRefresh=calls.length;
  await page.reload();
  await heading('2023年12月');
  strictEqual(await periods.count(),1);
  deepStrictEqual(calls.slice(beforeRefresh),[undefined,{month:'2023-12'}]);
  await switchYear(2024);
  await dates.last().click();
  await heading('2024年12月31日');
  if(process.argv.includes('--navigation-preview')) await page.locator('[data-settings-group="年度活动"]').screenshot({
    path:'.local/diagnosis-activity-controls.png',animations:'disabled'});
  await switchYear(2025);
  await dates.nth(90).click({modifiers:['Shift']});
  await heading('2024年12月31日至2025年4月1日');
  deepStrictEqual(calls.at(-1),{from:'2024-12-31',to:'2025-04-01'});
  strictEqual(new URL(page.url()).search,'?from=2024-12-31&to=2025-04-01');
  await page.reload();
  await heading('2024年12月31日至2025年4月1日');
  deepStrictEqual(calls.at(-1),{from:'2024-12-31',to:'2025-04-01'});
  await page.setViewportSize({width:320,height:740});
  await pick.click();
  await dates.last().click();
  await switchYear(2023);
  await dates.last().click();
  await heading('2025年1月1日至12月31日');
  deepStrictEqual(calls.at(-1),{from:'2023-12-31',to:'2025-12-31'});
  await page.getByText('已选2023年12月31日至2025年12月31日').waitFor();
  const title = await button('活动年份').locator('span').first().boundingBox();
  const stats = await page.getByText('活跃 7 天，共有 56 次活动',{exact:true}).boundingBox();
  assert(Math.abs(title.x-stats.x)<3,'narrow year and summary alignment');
  await button('显示更多活动').click();
  await heading('2024年1月1日至12月31日');
  deepStrictEqual(calls.at(-1),{from:'2023-12-31',to:'2024-12-31'});
  strictEqual(new URL(page.url()).search,'?from=2023-12-31&to=2024-12-31');
  await button('显示更多活动').click();
  await heading('2023年12月31日');
  deepStrictEqual(calls.at(-1),{from:'2023-12-31',to:'2023-12-31'});
  await button('显示更多活动').click();
  await heading('2023年11月');
  strictEqual(await periods.count(),4);
  assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth+1),'multi-year timeline overflow');
  if(process.argv.includes('--navigation-preview')) await page.locator('[data-settings-group="年度活动"]').screenshot({
    path:'.local/diagnosis-activity-years.png',animations:'disabled'});
});

check('community views page through empty months even before the earliest record',async page=>{
  await openHost(page,'/community');
  const base = {year:2026,firstYear:2026,today:'2026-12-28',days:[
    {date:'2026-12-06',count:9,level:2,partial:false},
    {date:'2026-12-27',count:75,level:4,partial:false},
  ]};
  const calls=[];
  await serveCalendar(page,window=>{
    calls.push(window);
    if (!window) return communityPacket(base);
    const month=typeof window==='string' ? '2026-12' : window.month;
    const date=month ? month+'-01' : window.from;
    const previous={month:new Date(Date.parse(date.slice(0,7)+'-01')-86400000).toISOString().slice(0,7)};
    const endDate=month ? calendarMonthEnd(month,base.today) : window.to;
    const total=base.days.filter(day=>day.date>=date && day.date<=endDate).reduce((sum,day)=>sum+day.count,0);
    const conversations=date<='2026-12-27' && endDate>='2026-12-27'
      ? [{id:'one',target:{kind:'direct',counterpart:'viewer'},messages:12,attachments:3,added:0,removed:0,reads:0}]
      : [];
    const privateCount=total-(conversations.length ? 15 : 0);
    return communityPacket({...base,recentFrom:window==='recent'?'2025-12-29':undefined,detail:{date,endDate,month,previous,
      private:privateCount>0,privateCount,conversations}});
  });
  await page.setViewportSize({width:1100,height:920});
  await page.evaluate(()=>window.go('/fixture-profile'));
  await page.getByRole('heading',{name:'2026年12月',exact:true}).waitFor();
  const tile=page.getByRole('button',{name:'2026年12月27日有 75 次活动'});
  await tile.click();
  const more=page.getByRole('button',{name:'显示更多活动'});
  await more.waitFor();
  const preview=process.argv.includes('--navigation-preview');
  const calendar=page.locator('[data-settings-group="年度活动"]');
  if(preview)await calendar.screenshot({path:'.local/diagnosis-activity-first.png',animations:'disabled'});
  strictEqual(await calendar.getByRole('button',{name:/^追加/}).count(),0);
  await more.click();
  await page.getByRole('heading',{name:'2026年11月',exact:true}).waitFor();
  await page.getByText('该月暂无活动记录').waitFor();
  strictEqual(await tile.getAttribute('aria-pressed'),'true');
  await page.getByText('60 次私有活动',{exact:true}).waitFor();
  if(preview)await calendar.screenshot({path:'.local/diagnosis-activity-first-expanded.png',animations:'disabled'});
  await more.click();
  await page.getByRole('heading',{name:'2026年10月',exact:true}).waitFor();
  strictEqual(await page.getByText('该月暂无活动记录').count(),2);
  await more.waitFor();
  if(preview)await calendar.screenshot({path:'.local/diagnosis-activity-empty.png',animations:'disabled'});
  await page.getByRole('button',{name:'查看整月'}).click();
  await page.getByRole('heading',{name:'2026年12月',exact:true}).waitFor();
  deepStrictEqual(calls.at(-1),{month:'2026-12'});
  await page.getByText('69 次私有活动',{exact:true}).waitFor();
  strictEqual(await page.locator('[data-activity-period]').count(),1);
  await page.getByRole('button',{name:'2026年12月24日没有活动'}).click();
  await page.getByRole('heading',{name:'2026年12月24日',exact:true}).waitFor();
  await page.getByText('当天暂无活动记录',{exact:true}).waitFor();
  strictEqual(new URL(page.url()).search,'');
  for (const [month,last] of [['11','30'],['10','31'],['09','30'],['08','31']]) {
    const count=calls.length;
    await more.click();
    await page.getByRole('heading',{name:'2026年'+Number(month)+'月',exact:true}).waitFor();
    strictEqual(new URL(page.url()).search,'?from=2026-'+month+'-01&to=2026-'+month+'-'+last);
    deepStrictEqual(calls.slice(count),[{month:'2026-'+month}]);
    if (preview && month==='09') await calendar.screenshot({
      path:'.local/diagnosis-activity-september.png',animations:'disabled'});
    if (preview) console.log('activity interval',new URL(page.url()).search,JSON.stringify(calls.at(-1)));
  }
  strictEqual(await page.locator('[data-activity-period]').count(),5);
  const start=calls.length;
  await page.reload();
  await page.getByRole('heading',{name:'2026年8月',exact:true}).waitFor();
  deepStrictEqual(calls.slice(start),[undefined,{month:'2026-08'}]);
  if (preview) await calendar.screenshot({path:'.local/diagnosis-activity-refresh.png',animations:'disabled'});
  strictEqual(await page.locator('[data-activity-period]').count(),1);
});


check('community views use the shared panel, birthday chooser, activity calendar and mobile requests', async page => {
  await openHost(page,'/community');
  const button = name => page.getByRole('button',{name,exact:true});
  await page.setViewportSize({width:320,height:780});
  const age=button('年龄可见范围');
  await age.getByText('公开').waitFor();
  await age.click();
  await page.getByRole('menuitemradio',{name:'仅自己'}).click();
  await age.getByText('仅自己').waitFor();
  await button('生日可见范围').getByText('公开').waitFor();
  await page.locator('[data-settings-group="更多资料"]').getByText('仅自己可见',{exact:true}).waitFor();
  const align = await page.locator('[data-settings-group="更多资料"]').evaluate(el =>
    Array.from(el.querySelectorAll('button[aria-label="性别"],button[aria-label="生日"],.fui-Input'),
      item => item.getBoundingClientRect().width));
  assert(align.length===3 && Math.max(...align)-Math.min(...align)<2,'personal field widths '+align);
  assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth+1),'personal fields overflow');
  if(process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-display.png',animations:'disabled'});
  const search = name=>page.getByRole('switch',{name,exact:true});
  const fuzzy = search('模糊匹配'), nick = search('昵称搜索'), master = search('通过用户名找到我');
  assert(await master.isChecked() && await fuzzy.isChecked() && await nick.isChecked(),'discovery defaults');
  await fuzzy.click();
  assert(!await nick.isChecked() && await nick.isDisabled(),'exact lookup must disable nickname matching');
  await fuzzy.click();
  assert(!await nick.isChecked() && await nick.isEnabled(),'nickname matching needs its own choice');
  await nick.click();
  await master.click();
  assert(await nick.isDisabled() && await fuzzy.isDisabled() && !await fuzzy.isChecked(),'master off');
  await master.click();
  assert(!await fuzzy.isChecked() && await nick.isDisabled(),'initial reactivation must be exact');
  assert(!(await page.locator('[data-settings-group="陌生人搜索"]').innerText()).includes('·'),'search copy');
  await button('生日').click();
  await button('2000-02-28').focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(()=>document.activeElement.getAttribute('aria-label')==='2000-02-29');
  await page.keyboard.press('Enter');
  await button('生日').getByText('2000-02-29').waitFor();
  await button('生日').click();
  await button('清除生日').click();
  await button('生日').getByText('选择生日').waitFor();
  await page.evaluate(()=>window.go('/fixture-table'));
  await page.getByText('plugin_account_id',{exact:true}).waitFor();
  await button('字段与约束').click();
  await page.getByText('plugin_account_id',{exact:true}).waitFor({state:'hidden'});
  await button('待执行语句（1）').click();
  await page.getByText('CREATE TABLE fixture_records (id INTEGER)',{exact:true}).waitFor();
  await button('核对计划摘要与安装包摘要').click();
  await page.getByText('fixture-package',{exact:true}).waitFor();
  const visit = async (path,value) => {
    await page.evaluate(({path,packet}) => {
      window.communityData=packet;
      if (location.pathname!==path) window.go(path);
    },{path,packet:communityPacket(value)});
  };
  const year=new Date().getFullYear();
  const date=year+'-01-01';
  const days=[{date,count:9,level:2,partial:false}];
  for(let i=2;i<355;i++){
    const count=(i*7+i%11)%22;
    if(count && i%5) days.push({date:new Date(Date.UTC(year,0,i+1)).toISOString().slice(0,10),count,
      level:count<4?1:count<12?2:3,partial:i===2});
  }
  const viewerImage = 'data:image/png;base64,'+(await sharp({create:{
    width:24,height:24,channels:3,background:'#1274ac',
  }}).png().toBuffer()).toString('base64');
  const peerImage = 'data:image/png;base64,'+(await sharp({create:{
    width:24,height:24,channels:3,background:'#964423',
  }}).png().toBuffer()).toString('base64');
  await page.evaluate(([viewer,peer])=>window.activityPeople(viewer,peer),[viewerImage,peerImage]);
  const direct = {id:'one',target:{kind:'direct',counterpart:'viewer'},messages:3,attachments:1,added:1,reads:0,removed:0};
  const group = {id:'two',target:{kind:'group',title:'开发交流群'},messages:1,attachments:0,added:0,reads:0,removed:0};
  const calendar={year,firstYear:year-1,today:year+'-12-31',days,
    detail:{date,endDate:date,private:true,privateCount:3,conversations:[direct,group]}};
  const display=sealMessage(Buffer.alloc(256,5),encodePlaintext({
    salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0,
  },Buffer.from(JSON.stringify({gender:'female',monthDay:'02-29',zodiac:'双鱼座',region:'星河'}))),'server-to-client').toString('base64');
  await page.evaluate(ciphertext=>{window.displayPacket={ciphertext};},display);
  await visit('/fixture-profile',calendar);
  await page.getByText('2 月 29 日',{exact:true}).waitFor();
  await page.getByText('双鱼座',{exact:true}).waitFor();
  await page.getByText('星河',{exact:true}).waitFor();
  assert(!(await page.locator('[aria-label="基本资料"]').innerText()).includes('岁'),'hidden age on profile');
  const identity = page.locator('article').filter({has:page.getByRole('heading',{name:'星野'})});
  await identity.getByText('peer',{exact:true}).waitFor();
  const checkProfile = async minimum => {
    assert(await identity.evaluate((el,min)=>{
      const avatar=el.querySelector('.fui-Avatar').getBoundingClientRect();
      const heading=el.querySelector('h1').getBoundingClientRect();
      const style=getComputedStyle(el);
      return style.borderTopWidth==='0px' && style.backgroundColor==='rgba(0, 0, 0, 0)' &&
        avatar.width>=min && Math.abs(avatar.width-avatar.height)<1 && heading.top>avatar.bottom &&
        Math.abs(avatar.left+avatar.width/2-heading.left-heading.width/2)<1 && el.scrollWidth<=el.clientWidth;
    },minimum),'profile portrait, heading or panel');
  };
  await checkProfile(128);
  await page.locator('[data-activity-calendar]').waitFor();
  if(process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-profile-mobile.png',animations:'disabled'});
  await page.setViewportSize({width:1120,height:1000});
  await checkProfile(192);
  if(process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-profile.png',animations:'disabled'});
  await page.setViewportSize({width:320,height:780});
  const total = days.reduce((sum,day)=>sum+day.count,0);
  await page.getByText('活跃 '+days.length+' 天，至少有 '+total+' 次活动',{exact:true}).waitFor();
  const tile=button(year+'年1月1日有 9 次活动');
  await tile.hover();
  await page.getByRole('tooltip').filter({hasText:'9 次活动'}).waitFor();
  assert(await tile.getAttribute('title')===null,'calendar used browser tooltip');
  await tile.click();
  await page.getByText('3 次私有活动',{exact:true}).waitFor();
  await page.getByText('发送了 4 条消息',{exact:true}).waitFor();
  const action = (kind,label) => page.locator('[data-activity-kind="'+kind+'"]')
    .getByRole('button',{name:label+'，打开会话',exact:true});
  const expectAvatar = async (kind,label,src) => {
    const destination = action(kind,label);
    await destination.waitFor();
    if (src) {
      const avatar=destination.locator('img');
      await avatar.waitFor();
      strictEqual(await avatar.getAttribute('src'),src);
    } else strictEqual(await destination.locator('img').count(),0);
  };
  await expectAvatar('messages','发给你',viewerImage);
  await expectAvatar('attachments','发给你',viewerImage);
  await expectAvatar('added','与你成为好友',viewerImage);
  await expectAvatar('messages','发送至 开发交流群',null);
  assert(!(await page.locator('ol').innerText()).includes('聊天列表里的名字'),'viewer-relative label in activity');
  assert(!(await page.locator('[data-settings-group="年度活动"]').innerText()).includes('·'),'unexpected separator');
  if (process.argv.includes('--navigation-preview')) {
    await page.locator('[data-settings-group="年度活动"]').evaluate(node=>node.scrollIntoView({block:'start'}));
    await page.screenshot({path:'.local/diagnosis-activity-mobile.png',animations:'disabled'});
    await page.setViewportSize({width:1120,height:1000});
    await tile.hover();
    await page.getByRole('tooltip').filter({hasText:'9 次活动'}).waitFor();
    await page.screenshot({path:'.local/diagnosis-activity.png',animations:'disabled'});
    await page.setViewportSize({width:320,height:780});
  }
  assert(!await page.locator('[data-activity-kind="reads"],[data-activity-kind="removed"]').count(),
    'private reading or friendship removal appeared on visitor timeline');
  await tile.focus();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('tooltip').filter({hasText:year+'年1月2日没有活动'}).waitFor();
  assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth+1),'activity page overflow');
  const count=await page.locator('[data-activity-calendar] button').count();
  assert(count===(Date.UTC(year+1,0,1)-Date.UTC(year,0,1))/86400000,'calendar date count');
  await action('messages','发给你').click();
  await page.waitForURL(url=>url.pathname==='/messages/one');
  const owner = {...calendar,detail:{date,endDate:date,private:false,privateCount:0,
    own:{messages:3,attachments:1,added:1,removed:1,reads:3,minutes:0,historical:0},
    conversations:[{...direct,target:{kind:'direct',counterpart:{accountId:'peer-id',username:'peer'}},
      removed:1,reads:3}]}};
  await visit('/fixture-owner',owner);
  await tile.click();
  await expectAvatar('messages','发给 peer',peerImage);
  await expectAvatar('attachments','发给 peer',peerImage);
  await expectAvatar('reads','来自 peer',peerImage);
  await expectAvatar('added','与 peer 成为好友',peerImage);
  await expectAvatar('removed','与 peer 解除好友关系',peerImage);
  if (process.argv.includes('--navigation-preview')) {
    await page.locator('[data-settings-group="年度活动"]').evaluate(node=>node.scrollIntoView({block:'start'}));
    await page.screenshot({path:'.local/diagnosis-activity-owner.png',animations:'disabled'});
  }
  const nextDay=year+'-01-03';
  const fallback={...calendar,detail:{...calendar.detail,date:nextDay,endDate:nextDay,conversations:[
    {...direct,target:{kind:'direct',counterpart:{accountId:'different',username:'other'}}},
    {...group,target:undefined,peer:'legacy-peer'},
    {...direct,id:'gone',target:{kind:'direct',counterpart:null},messages:0,added:0},
  ]}};
  await visit('/fixture-owner',fallback);
  await button(year+'年1月3日至少有 16 次活动').click();
  await expectAvatar('messages','发给 other',null);
  await expectAvatar('messages','查看会话',null);
  await expectAvatar('attachments','查看会话',null);
  assert(!(await page.locator('ol').innerText()).includes('legacy-peer'));
  await visit('/fixture-owner',{year,firstYear:year,today:year+'-12-31',hidden:true,days:[]});
  await tile.click();
  await page.locator('[data-activity-calendar]').waitFor({state:'detached'});
  assert(!await action('messages','发给 other').count(),'hidden heatmap retained the previous activity');
  const long = '我们之前在开源社区见过。'.repeat(10);
  const entries = Array.from({length:28},(_,i)=>({
    username:i ? 'peer'+i : 'very-long-name-for-a-narrow-screen',account_id:'u'+i,
    relationship:i<12?'pending_in':i<24?'pending_out':i===24?'available':'friend',
    request:{outgoing:i>=12,expired:i===24,verification:i===0?long:i===12?'你好，想和你聊聊项目。':''},
    requested_at:Date.now()-(i<12?0:i<24?1:i===24?31:32)*86400000,tag:null}));
  await visit('/friends',{total:0,items:[],next:null});
  const toolbar=page.locator('[data-friend-actions]');
  await toolbar.waitFor();
  const actions=await toolbar.locator('button').evaluateAll(nodes=>nodes.map(n=>{
    const r=n.getBoundingClientRect();return {x:r.x,w:r.width,h:r.height};
  }));
  strictEqual(actions.length,3);
  assert(actions.every(({w,h},i)=>w===h && w===actions[0].w && (i===0 || actions[i].x-actions[i-1].x===w)),
    'friend shortcuts have unequal hit areas '+JSON.stringify(actions));
  await visit('/friends/requests',{total:entries.length,items:entries,next:null});
  const dividers=page.locator('[data-day-heading]');
  await dividers.first().waitFor();
  strictEqual(await dividers.first().innerText(),'今天');
  strictEqual(await dividers.nth(1).innerText(),'昨天');
  strictEqual(await dividers.count(),4);
  assert(await dividers.evaluateAll(nodes=>nodes.every(node=>{
    const last=node.parentElement.lastElementChild;
    return getComputedStyle(node).borderBottomWidth==='0px' && last.hasAttribute('data-friend') &&
      getComputedStyle(last).borderBottomStyle==='solid' && parseFloat(getComputedStyle(last).borderBottomWidth)>0;
  })),'day heading or last request border');
  assert(await page.locator('[data-friend="u1"] [data-request-body]').evaluate(el=>getComputedStyle(el).borderTopStyle==='solid'));
  const firstRow=page.locator('[data-friend="u0"]');
  const menu = name=>page.getByRole('menuitem',{name,exact:true});
  if(process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-requests.png',animations:'disabled'});
  await firstRow.getByRole('button',{name:'待处理，申请操作'}).click();
  await menu('接受').waitFor();
  await menu('拒绝').waitFor();
  await page.keyboard.press('Escape');
  await menu('接受').waitFor({state:'hidden'});
  assert(await page.getByRole('dialog').count()===0,'mobile directory must be a route');
  const pending = page.getByRole('button',{name:'待处理，申请操作'});
  assert(await pending.evaluateAll(nodes=>{
    const first=nodes[0].getBoundingClientRect();
    return nodes.length===12 && nodes.every(node=>{
      const box=node.getBoundingClientRect();
      const name=node.previousElementSibling.getBoundingClientRect();
      return box.height<=28 && box.right<=innerWidth && name.right<=box.left &&
        Math.abs(box.top+box.height/2-name.top-name.height/2)<1 &&
        Math.abs(box.left-first.left)<1 && Math.abs(box.right-first.right)<1;
    });
  }),'pending button wraps, overlaps the name or drifts between rows');
  await firstRow.getByRole('button',{name:'展开'}).click();
  await firstRow.getByRole('region').getByText(long,{exact:true}).waitFor();
  await firstRow.getByRole('button',{name:'收起'}).click();
  await page.getByText('已过期',{exact:true}).waitFor();
  strictEqual(await page.getByText('已添加',{exact:true}).count(),3);
  assert(await page.locator('[data-friends-list]').evaluate(node => {
    node.scrollTop=180;
    const first=node.querySelector('[data-day-heading]');
    return node.scrollTop>0 && Math.abs(first.getBoundingClientRect().top-node.getBoundingClientRect().top)<1 &&
      node.scrollWidth<=node.clientWidth+1;
  }),'request divider or scroll viewport');
  const reapply = async () => {
    await button('已发送，申请操作').first().click();
    await menu('撤销申请').waitFor();
    await menu('重新申请').click();
  };
  await reapply();
  const application=page.getByRole('dialog',{name:'申请添加好友'});
  strictEqual(await application.locator('[data-profile-identity="request"]').innerText(),entries[12].username);
  const message=application.getByRole('textbox',{name:'验证信息'});
  strictEqual(await message.inputValue(),entries[12].request.verification);
  await message.fill('只修改草稿');
  if(process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-application.png',animations:'disabled'});
  await application.getByRole('button',{name:'取消'}).click();
  await application.waitFor({state:'hidden'});
  await reapply();
  strictEqual(await message.inputValue(),entries[12].request.verification);
  await page.keyboard.press('Escape');
  await application.waitFor({state:'hidden'});
  await button('已过期，申请操作').click();
  await menu('重新申请').waitFor();
  strictEqual(await menu('撤销申请').count(),0);
  await page.keyboard.press('Escape');
  await menu('重新申请').waitFor({state:'hidden'});
  await page.setViewportSize({width:1120,height:820});
  const history=[entries[12],entries[24],entries[25]];
  await visit('/fixture-requests',{total:3,items:history,next:null});
  const requests=page.getByRole('dialog',{name:'好友申请'});
  await requests.getByText('已添加',{exact:true}).waitFor();
  strictEqual(await requests.locator('[data-day-heading]').count(),3);
  assert(await requests.locator('[data-friend]').evaluateAll(rows=>rows.length===3 && rows.every(row=>{
    const avatar=row.firstElementChild.getBoundingClientRect();
    const main=row.querySelector('[data-request-body]').getBoundingClientRect();
    const start=row.closest('[data-friends-list]').querySelector('[data-day-heading]').getBoundingClientRect();
    return Math.abs(avatar.top+avatar.height/2-main.top-main.height/2)<1 &&
      avatar.left>=start.left && getComputedStyle(row).borderBottomStyle==='solid';
  })),'standalone date groups must each end with a rule, with a centered avatar');
  // A sticky heading can cover a real border. Check the painted line in the empty gutter below each avatar.
  const snapshot = await requests.screenshot({animations:'disabled'});
  if(process.argv.includes('--navigation-preview')) writeFileSync('.local/diagnosis-requests-desktop.png',snapshot);
  const {data,info} = await sharp(snapshot).greyscale().raw().toBuffer({resolveWithObject:true});
  const bottomEdges = await requests.evaluate(dialog=>{
    const box = dialog.getBoundingClientRect();
    return Array.from(dialog.querySelectorAll('[data-friend]'),row=>{
      const rect = row.getBoundingClientRect();
      return {x:Math.round(rect.left-box.left+6), y:Math.round(rect.bottom-box.top-1)};
    });
  });
  for(const {x,y} of bottomEdges){
    const background = data[(y-4)*info.width+x];
    assert([-1,0,1].some(offset=>Math.abs(data[(y+offset)*info.width+x]-background)>5),
      'date group border covered at '+y);
  }
  await reapply();
  await application.getByRole('button',{name:'取消'}).click();
  await application.waitFor({state:'hidden'});
  await requests.getByText('已添加',{exact:true}).waitFor();
});

async function exerciseSidebar(page, linkName) {
  const sidebar = page.locator('aside[data-sidebar-collapsed]');
  await sidebar.getByRole('link',{name:linkName,exact:true}).waitFor();
  await page.emulateMedia({reducedMotion:'no-preference'});
  const observations = await sidebar.evaluate(async (side, linkName) => {
    const toggle = side.querySelector('button[aria-label$="侧栏"]');
    const link = [...side.querySelectorAll('a')].find(node => node.getAttribute('aria-label')===linkName);
    const icon = link.querySelector('svg');
    const brand = side.querySelector('[data-brand-actions]').parentElement;
    const next = () => new Promise(resolve => requestAnimationFrame(resolve));
    const widths = [];
    let changedNode = false, wrapped = false, overflow = false, clipped = false;
    const locations = [], heights = [], iconSizes = [], headerHeights = [];
    function sample() {
      const rect = icon.getBoundingClientRect();
      const outer = side.getBoundingClientRect();
      const row = link.getBoundingClientRect();
      widths.push(Math.round(outer.width));
      locations.push(rect.x-outer.x);
      heights.push(row.height);
      iconSizes.push(rect.width);
      headerHeights.push(brand.getBoundingClientRect().height);
      changedNode ||= !side.contains(icon) || !side.contains(toggle);
      clipped ||= rect.left < outer.left || rect.right > outer.right;
      overflow ||= document.documentElement.scrollWidth>innerWidth+1;
      for (const label of side.querySelectorAll('nav a > span > span, [data-brand-actions] + span')) {
        const style=getComputedStyle(label);
        wrapped ||= label.scrollHeight>parseFloat(style.lineHeight)*1.5+2;
      }
    }
    async function sweep(reverse) {
      toggle.click();
      for(let i=0; i<55; i++) {
        await next();
        sample();
        if (reverse && i===3) toggle.click();
        if (i>5 && !side.parentElement.getAnimations().some(anim=>anim.playState==='running')) break;
      }
    }
    await next(); sample();
    await sweep(false);
    const end = widths.at(-1);
    await sweep(false);
    await sweep(true);
    const span = values => Math.max(...values)-Math.min(...values);
    return {initial:widths[0],end,restored:widths.at(-1),steps:new Set(widths).size,
      label:linkName,iconTravel:span(locations),iconResize:span(iconSizes),rowResize:span(heights),
      headerResize:span(headerHeights),changedNode,wrapped,clipped,overflow};
  },linkName);
  console.log('sidebar geometry',JSON.stringify(observations));
  const o=observations;
  assert(o.initial===o.restored && o.initial+o.end===322 && o.steps>=4 &&
    o.iconResize<1 && o.rowResize<1 && o.headerResize<1 && o.iconTravel<=21 &&
    !o.changedNode && !o.wrapped && !o.clipped && !o.overflow, 'sidebar layout '+JSON.stringify(o));
  await page.emulateMedia({reducedMotion:'reduce'});
}

check('workspace navigation preserves icon and row geometry during rapid reversal', async page => {
  await openHost(page,'/settings/data');
  await exerciseSidebar(page,'消息');
});

check('admin console holds account identity, config drafts and responsive routes', async page => {
  const dir = mkdtempSync(join(tmpdir(),'closechat-console-'));
  try {
    const file = join(dir,'.env');
    writeFileSync(file,renderEnvExample().replace('CLOSECHAT_DB_MYSQL_PASSWORD=','CLOSECHAT_DB_MYSQL_PASSWORD=never-display')
      .replace('CLOSECHAT_MEDIA_DOWNLOAD_PAIR=360',''));
    const command = new EnvironmentCommand(dir,{});
    const store = new FakeAdminStore();
    const audit = new FakeAuditStore();
    const kek = randomBytes(32);
    const secret = generateTotpSecret();
    const passwordHash = await hashPassword('fixture-password');
    const operator = store.addAccount({username:'operator',passwordHash,mfaCiphertext:sealMfaCredential(kek,secret,0)});
    store.root = {...store.root,initialized:true,rootAccountId:operator};
    let authTime = Date.now();
    let applied = false;
    const schemaPlan = async expected => {
      const digest = 'a'.repeat(64);
      if (expected !== undefined) {
        assert(expected===digest && !applied,'unexpected schema command');
        applied = true;
      }
      return {
        digest,target:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',checkedAt:Date.now(),blockers:[],
        tables:[...reactionTables.map(({name,columns,constraints})=>({name,exists:true,constraints,
          columns:Object.entries(columns).map(([name,definition])=>({name,definition,
            actual:definition.split(' NOT NULL')[0].replace(/ NULL$/,''),required:definition.includes('NOT NULL')}))})),
          {name:'profile_options',exists:applied,constraints:['PRIMARY KEY (account_id)'],
          columns:[{name:'account_id',actual:applied?'binary(16)':null,required:applied?true:null,definition:'BINARY(16) NOT NULL'}]}],
        actions:applied ? [] : [{table:'profile_options',sql:'CREATE TABLE IF NOT EXISTS profile_options (account_id BINARY(16) PRIMARY KEY)'}],
        applied:expected===undefined?0:1,
      };
    };
    let clearTarget;
    let reportCase='legacy-client';
    const service = new AdminService({environment:command,store,audit,kek,now:()=>authTime,
      community:schemaPlan,clearDetails:async account=>{clearTarget=account;return 1;},
      adminSecret:randomBytes(32),checkServices:serviceChecks({'隔离连接':async()=>true})});
    const actor = await service.actorFor(operator);
    const avatar = 'data:image/png;base64,'+(await sharp({create:{width:16,height:16,channels:3,background:'blue'}}).png().toBuffer()).toString('base64');
    const user = {account_id:store.addAccount({username:'member',passwordHash}),username:'member',nickname:'成员',status:'active',
      avatar,is_root:false,roles:['moderator'],joined_at:Date.now()};
    const now = Math.floor(Date.now()/3600000)*3600000;
    const activity = Array.from({length:168},(_,i)=>({start:now-(167-i)*3600000,total:i%5,denied:0,failed:0}));
    const sample = {at:now,uptime:121,rss:83886080,heap:16777216,hostMemory:2**33,capacity:4,cpu:2.5,loop:5,interval:10000};
    const chat = {partialNodes:true,nodes:[{...sample,connections:12,media:{version:null,state:'retained'}}],
      hours:activity.map((h,i)=>i===155?{start:h.start,text:0,media:0,minutes:0,invalid:true}
        :{start:h.start,text:i%6,media:i%3,minutes:i?60:0})};
    const sub = name => page.getByRole('tab',{name,exact:true});
    const writes = [];
    const styleErrors = [];
    page.on('console', message => {
      if (message.type()==='error' && message.text().includes('::-ms-reveal')) styleErrors.push(message.text());
    });
    // Keep request bodies and credentials out of failure diagnostics.
    const write = async (path, operation) => {
      const index = writes.push(path+' pending') - 1;
      try {
        const result = await operation();
        writes[index] = path+' ok';
        return result;
      } catch (error) {
        writes[index] = path+' '+(error.code ?? error.name);
        return null;
      }
    };
    const unexpected = [];
    let devicesSocket;
    const devices=[
      {id:'phone',model:'iPhone',platform:'iOS',online:'online',loginAt:now-86400000,lastSeen:now,ip:'2001:db8:ab12:3456:7890:1111:2222:3333',location:'测试地区'},
      {id:'desktop',model:'Windows',platform:'Windows',online:'offline',loginAt:now-5000,lastSeen:now-3000,ip:'192.0.2.1',location:null},
    ];
    await page.routeWebSocket('**/users/*/devices/events', socket => { devicesSocket=socket; });
    await openHost(page,'/admin/',async route=>{
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.slice('/admin/api/v1'.length);
      const body = request.postDataJSON() ?? {};
      let data;
      if (path === '/me') data = {actor};
      else if (path === '/diagnostics') data={version:'0.1.0-Soule',release:'clct-fixture',runtime:'v24',platform:'linux',osRelease:'6',arch:'x64',
        uptime:121,memory:{rss:83886080,heapUsed:1024,heapTotal:2048,external:4096},startupDurationMs:32,stages:[{stage:'listener',ms:32}],
        environment:'development',sdkVersion:'10',enabled:true,configured:true,active:true,uid:'service-fixture',
        errors:true,performance:true,sessions:true,tracesSampleRate:0.1,
        delivery:{accepted:2,failed:0,dropped:0,lastEvent:'',lastResult:'HTTP 200',lastAttemptAt:now}};
      else if (path === '/overview') data = {observedAt:now,management:sample,chat,accounts:2,registrations:1,active:2,invitations:3,remaining:6,grants:1,
        pending:0,backlogLimit:500,uptime:8123,memory:90000000,limiter:'redis',plugins:{installed:2,enabled:1},activity};
      else if (path === '/activity') {
        const start=Math.floor((now+8*3600000)/86400000)*86400000-8*3600000;
        const days=Array.from({length:30},(_,i)=>({start:start-(29-i)*86400000,active:i?3:0,readers:i?2:0,senders:i?2:0,
          text:i*4,media:i,inbound:i*1200,outbound:i*6000,minutes:i===0?0:i===29?1:1440,incomplete:!i||i===29}));
        data={timeZone:'Asia/Shanghai',observedAt:now,lastSample:now,weekly:null,monthly:12,days,
          flushes:[{at:now-1000,events:128,duration:53}]};
        if (reportCase==='large') {
          Object.assign(days[29],{active:24316,senders:18316,readers:20316,text:20000});
          Object.assign(days[28],{active:20400,senders:16000,readers:15000,text:17000});
          Object.assign(days[3],{active:123456789,senders:123456789,readers:0,text:123456789});
          Object.assign(data,{weekly:41208,monthly:123489001});
        } else if (reportCase==='clock' || reportCase==='recovered') {
          Object.assign(days[29],{active:2,senders:2,readers:0});
          Object.assign(days[26],{active:8,senders:8,readers:0,historical:true,confirmedActive:7});
          if (reportCase==='clock') {
            data.lastSample=start-3000;
            Object.assign(days[29],{minutes:0,sampleIssue:'clock'});
          }
          Object.assign(data,{monthly:null,limits:{
            weekly:{reason:'history',confirmed:9,minimum:9},monthly:{reason:'history',confirmed:10,minimum:10},
          }});
        } else if (reportCase==='history') {
          Object.assign(days[29],{active:8,senders:8,readers:0});
          Object.assign(days[28],{active:8,senders:8,readers:0,historical:true,confirmedActive:6});
          Object.assign(days[3],{active:51,senders:51,readers:0,historical:true,confirmedActive:0});
          Object.assign(data,{monthly:null,limits:{weekly:{reason:'history',confirmed:16,minimum:16},
            monthly:{reason:'history',confirmed:21,minimum:51}}});
        }
      }
      else if (path === '/environment/schema') data = request.method()==='GET' ? await service.communitySchema(actor)
        : await write(path,()=>service.communitySchema(actor,body));
      else if (path === '/users/'+user.account_id+'/details/clear') data = await write(path,async()=>{
        await service.clearDetails(actor,user.account_id,body.action_token);
        return {cleared:true};
      });
      else if (path === '/environment/document') {
        try { data = command.document(body.draft,true); }
        catch (error) {return route.fulfill({status:400,json:{code:error.message,message:'配置校验失败',data:{fields:error.fields}}});}
      }
      else if (path === '/environment/test') data = await service.testEnvironment(actor,body.draft,body.trial);
      else if (path === '/environment/preview') data = service.previewEnvironment(actor,body.draft);
      else if (path === '/environment' && request.method()==='GET') data = command.snapshot(true);
      else if (path === '/environment' && request.method()==='POST')
        data = await write(path,()=>service.applyEnvironment(actor,body,'fixture-apply'));
      else if (path === '/users') {
        const query = url.searchParams;
        const off = Number(query.get('offset'));
        const available = query.get('status') === 'suspended'
          ? [{...user,username:'paused',status:'suspended'}]
          : [user,{...user,account_id:actor.account_id,username:actor.username,is_root:true}];
        data = {users: off ? [{...user,username:'last'}] : available,total:query.get('limit')==='10'?21:available.length};
      }
      else if (path === '/users/'+user.account_id+'/devices') data={devices};
      else if (path === '/grants' && request.method()==='GET') {
        data = await service.listGrants(actor,{
          limit:Number(url.searchParams.get('limit')),offset:Number(url.searchParams.get('offset')),
        });
      } else if (path === '/grants' && request.method()==='POST') {
        data = await write(path,()=>service.createGrant(actor,{
          username:body.username,role:body.role,expiresInDays:body.expires_in_days,actionToken:body.action_token,
        }));
      } else if (path === '/reauth' && request.method()==='POST') {
        assert(!Object.hasOwn(body,'password'),'unexpected action password');
        data = await write(path,()=>service.reauth(actor,body));
      }
      else if (path === '/plugins/logs') data={ready:true,events:[]};
      else if (path === '/audit' && url.searchParams.get('outcome')==='denied') data={events:[],total:0};
      else if (path === '/audit') data={events:[{event_id:'example',request_id:'example-request',action:'configuration.apply',
        outcome:'success',actor_username:actor.username,target_type:'configuration',metadata:{version:'z'.repeat(100)},occurred_at:now}],total:1};
      else if (path === '/invitations') data=url.searchParams.get('status')==='active'
        ? {invitations:[{invitation_id:'12345678-aaaa-1111-1111-222222222222',status:'active',used_count:1,max_uses:3,
          created_at:now,expires_at:now+3600000}],total:1} : {invitations:[],total:0};
      else { unexpected.push(path); return route.abort(); }
      if (data === null) return route.fulfill({status:400,json:{code:'fixture_write_failed'}});
      return route.fulfill({json:{code:0,data}});
    });
    const link = name => page.getByRole('link',{name,exact:true});
    const button = name => page.getByRole('button',{name,exact:true});
    const responsive = async width => {
      await page.setViewportSize({width,height:820});
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
      const overflow = await page.locator('html,main,[data-settings-body],[data-settings-group], [role="dialog"]').evaluateAll(
        nodes=>nodes.filter(node=>node.scrollWidth>node.clientWidth+2).map(node=>[node.tagName,node.getAttribute('aria-label'),node.clientWidth,node.scrollWidth]));
      assert(!overflow.length,'admin overflow at '+width+' '+JSON.stringify(overflow));
      const insets=await page.locator('[data-settings-body]').evaluateAll(nodes=>nodes.filter(el=>el.clientWidth>0).map(el=>
        el.parentElement.getBoundingClientRect().right-el.getBoundingClientRect().right));
      assert(insets.every(inset=>Math.abs(inset)<1),'settings scroll edge at '+width+' '+JSON.stringify(insets));
    };
    const checkFilters = async (name, paired) => {
      const trigger = button(name);
      await trigger.waitFor();
      await responsive(2200);
      const layout=await trigger.evaluate(el=>{
        const rect=el.getBoundingClientRect();
        const peer=el.nextElementSibling.getBoundingClientRect();
        return {width:rect.width,delta:Math.abs(rect.y+rect.height/2-peer.y-peer.height/2)};
      });
      assert(layout.width>=145 && layout.width<=240 && layout.delta<3,name+' desktop '+JSON.stringify(layout));
      if(paired) {
        const second=await button(paired).boundingBox();
        assert(second && second.width===layout.width,'unequal desktop filters');
      }
      await responsive(320);
      assert(await trigger.evaluate(el=>Math.abs(el.clientWidth-el.parentElement.clientWidth)<4),name+' compact width');
    };
    const confirm = async (path, title) => {
      const dialog = page.getByRole('dialog').filter({hasText:'验证器动态码'});
      authTime += 30_000;
      await dialog.waitFor();
      assert(await dialog.getByLabel(/^口令/).count()===0,'action requested an extra password');
      await dialog.getByLabel(/^验证器动态码/).fill(totpCode(secret,totpStep(authTime)));
      const start = writes.length;
      const success = page.locator('.fui-ToastTitle').filter({hasText:title});
      // The notification can appear and expire independently of the closing dialog.
      try {
        await Promise.all([
          success.waitFor({state:'visible'}),
          dialog.getByRole('button',{name:'确认',exact:true}).click(),
        ]);
        const duration = await success.evaluate(node => {
          const timer = node.closest('.fui-ToastContainer')?.querySelector('[data-timer-status]');
          if (!timer) return null;
          const value = getComputedStyle(timer).animationDuration;
          return parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
        });
        assert(duration===3600, title+' notification timer '+duration+'ms');
        await dialog.waitFor({state:'hidden'});
      } catch (error) {
        throw new Error(path+' '+JSON.stringify(writes.slice(start))+' '+error.message);
      }
      const trace = writes.slice(start);
      assert(trace.length===2 && trace[0]==='/reauth ok' && trace[1]===path+' ok','write sequence '+JSON.stringify(trace));
    };
    await page.getByText('欢迎回来，operator').waitFor();
    await page.getByText('2.5%',{exact:true}).waitFor();
    await page.getByText(/部分进程样本不可用/).waitFor();
    await page.getByText(/1 个小时段数据异常/).waitFor();
    await page.getByText(/读取失败，沿用最近有效策略/).waitFor();
    await page.getByRole('slider',{name:'消息发送趋势'}).press('Home');
    await sub('审计活动').click();
    await button('7 天').click();
    await page.getByRole('slider',{name:'审计事件趋势'}).press('End');
    const insets = await page.evaluate(()=>{
      const row=document.querySelector('[data-settings-group="运行状态"] > div > :nth-child(2)');
      const links=Array.from(document.querySelectorAll('[data-settings-group="常用入口"] > div > a'));
      return [row,...links].map((element,i)=>{
        const style=getComputedStyle(element);
        return {left:style.marginLeft,top:style.borderTopWidth,rounded:style.borderTopLeftRadius,icons:element.querySelectorAll('svg').length};
      });
    });
    assert(insets.length===7 && insets.slice(2).every(x=>x.left===insets[0].left && x.top===insets[0].top &&
      x.rounded==='0px' && x.icons===2),'grouped settings geometry '+JSON.stringify(insets));
    await link('关于 CloseChat').click();
    await page.getByText('常用链接',{exact:true}).waitFor();
    await responsive(1680);
    const geometry=await page.locator('[data-settings-group="项目信息"]').evaluate(el=>{
      const pane=el.closest('[data-settings-body]');
      const frame=pane.getBoundingClientRect();
      const content=el.getBoundingClientRect();
      return {right:frame.right,edge:pane.parentElement.getBoundingClientRect().right,
        width:content.width,center:(content.left+content.right)/2-frame.left-pane.clientWidth/2,
        overflow:pane.scrollHeight>pane.clientHeight,margin:frame.right-content.right};
    });
    assert(Math.abs(geometry.right-geometry.edge)<1 && geometry.overflow && geometry.margin>100 &&
      Math.abs(geometry.center)<1 && Math.abs(geometry.width-872)<1,'full-width settings scroller and centered content '+JSON.stringify(geometry));
    if (process.argv.includes('--about-only')) {
      await page.screenshot({path:'.local/project-desktop.png'});
      await page.locator('[data-settings-group="鸣谢"]').scrollIntoViewIfNeeded();
      await page.screenshot({path:'.local/about-desktop.png'});
    }
    const pane=page.locator('[data-settings-group="项目信息"]').locator('xpath=ancestor::*[@data-settings-body]');
    await pane.evaluate(el=>el.scrollTop=0);
    const bounds=await pane.boundingBox();
    await page.mouse.move(bounds.x+bounds.width-36,bounds.y+120);
    await page.mouse.wheel(0,200);
    await page.waitForFunction(()=>document.querySelector('[data-settings-group="项目信息"]').closest('[data-settings-body]').scrollTop>0);
    await button('查看诊断信息').click();
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="诊断文本"]')?.value.includes('AdminServer.SentryUid: service-fixture'));
    const text=await page.getByRole('textbox',{name:'诊断文本'}).inputValue();
    assert(text.includes('WebSurface: admin-web') && text.includes('AdminServer.SentryLastResult: HTTP 200'));
    assert(text.includes('ChatServer[0].Connections: 12') && text.includes('AdminServer.ResidentMemory: 80.00 MiB (83886080 Bytes)'));
    assert(!text.includes('never-display') && !text.includes('WebSocketState:'));
    await assertDiagnosticAnchor(page);
    if (process.argv.includes('--about-only')) await page.screenshot({path:'.local/diagnosis-admin.png'});
    await responsive(320);
    await button('关闭').click();
    await page.getByRole('dialog').waitFor({state:'hidden'});
    await responsive(1260);
    await link('隐私与遥测').click();
    const reportErrors=page.getByRole('switch',{name:'错误报告',exact:true});
    await reportErrors.press('Space');
    assert(!(await reportErrors.isChecked()));
    strictEqual(await page.evaluate(()=>localStorage.getItem('closechat.telemetry.chat-web')),null);
    const dbLink = link('数据库同步');
    const badge = dbLink.locator('[data-database-attention]');
    await badge.filter({hasText:/^1$/}).waitFor();
    const badgeStyle = () => badge.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.backgroundColor,style.fontSize,style.height,style.minWidth,style.borderRadius];
    });
    const expandedStyle = await badgeStyle();
    await exerciseSidebar(page,'数据库同步');
    const navigation = page.getByRole('navigation',{name:'管理导航'});
    const operations = navigation.getByRole('button',{name:/服务与运维/});
    async function togglePanel(trigger, animated) {
      const result = await trigger.evaluate(async button => {
        const item = button.closest('.fui-AccordionItem');
        const icon = button.querySelector('.fui-AccordionHeader__expandIcon');
        const right = icon && button.getBoundingClientRect().right-icon.getBoundingClientRect().right;
        const before = button.getAttribute('aria-expanded');
        button.click();
        const frames = [];
        for (let i=0; i<5 && !frames.length; i++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          for (const animation of item.getAnimations({subtree:true})) {
            const keys = animation.effect.getKeyframes();
            if (keys.some(key => 'height' in key || 'maxHeight' in key)) {
              // Fluent's reduced-motion path uses a one millisecond completion.
              frames.push(animation.effect.getTiming().duration);
              if (before==='true' && !item.querySelector('.fui-AccordionPanel[inert]')) throw Error('closing panel remains interactive');
              await animation.finished.catch(()=>{});
            }
          }
        }
        return {right,before,after:button.getAttribute('aria-expanded'),frames};
      });
      assert(result.before!==result.after && result.right!==null && result.right<=24 &&
        animated===result.frames.some(duration => duration>1),'disclosure motion '+JSON.stringify(result));
    }
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    await togglePanel(operations,true);
    await page.emulateMedia({reducedMotion:'reduce'});
    await dbLink.waitFor({state:'hidden'});
    await operations.locator('[data-navigation-badge]').waitFor();
    assert(await link('用户活跃').isVisible(),'collapsing operations hid an independent group');
    await button('折叠侧栏').click();
    await dbLink.locator('[data-navigation-badge="rail"]').waitFor();
    const railHeights = await navigation.locator('.fui-AccordionHeader').evaluateAll(nodes =>
      nodes.map(node => node.parentElement.getBoundingClientRect().height));
    assert(railHeights.join() === '0,13,13,13','unexpected collapsed separators '+JSON.stringify(railHeights));
    if (process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-admin-rail.png',animations:'disabled'});
    assert(JSON.stringify(await badgeStyle()) === JSON.stringify(expandedStyle), 'database counter changed style');
    await button('展开侧栏').click();
    await operations.locator('[data-navigation-badge]').waitFor();
    await operations.press('Space');
    await badge.waitFor();
    await responsive(320);
    await page.locator('[data-navigation-badge="shortcut"]').waitFor();
    await button('打开菜单').click();
    await badge.waitFor();
    assert(JSON.stringify(await badgeStyle()) === JSON.stringify(expandedStyle), 'database counter changed style');
    const snapshot = process.argv.includes('--navigation-preview');
    const drawer = page.getByRole('dialog',{name:'管理端菜单'});
    for (const width of [320,430,600]) {
      await responsive(width);
      const bounds = await drawer.evaluate(root => {
        const nav = root.querySelector('nav');
        const links = Array.from(nav.querySelectorAll('a'));
        return {
          drawer: root.clientWidth, nav: nav.clientWidth, overflow: nav.scrollWidth - nav.clientWidth,
          edges: links.map(el => [el.offsetWidth,el.offsetHeight]),
        };
      });
      assert(bounds.drawer<=width-40 && Math.abs(bounds.drawer-bounds.nav)<=1 && bounds.overflow<=1 &&
        bounds.edges.length>=10 && bounds.edges.every(([w,h]) => w>=bounds.nav-20 && h>=40),
        'mobile drawer geometry '+width+' '+JSON.stringify(bounds));
      if (snapshot && width===430) await page.screenshot({path:'.local/diagnosis-admin-drawer.png',animations:'disabled'});
    }
    await dbLink.click();
    await page.locator('[data-business-table="profile_options"]').getByText('缺失',{exact:true}).waitFor();
    for (const width of [320,1080]) {
      await responsive(width);
      if (snapshot && width===1080) await page.screenshot({path:'.local/diagnosis-admin-database.png',animations:'disabled'});
      const panels = await page.locator('[data-settings-group="业务库"] > div, [data-business-table] > div').evaluateAll(nodes =>
        nodes.map(node => {
          const style = getComputedStyle(node);
          return [style.backgroundColor,style.borderRadius,style.borderColor,style.paddingLeft].join('|');
        }));
      assert(panels.length > 1 && new Set(panels).size === 1, 'inconsistent database panels at '+width);
      const guidance = await page.locator('[data-sync-guidance] > span').evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect().left));
      const buttonBounds = await button('验证并同步 1 项').boundingBox();
      assert(guidance.length === 2 && guidance.every(x => Math.abs(x-buttonBounds.x)<1),'connection hint alignment at '+width);
    }
    const searchSchema=page.getByLabel('搜索表和字段',{exact:true});
    await searchSchema.fill('seen_revision');
    await page.getByRole('region',{name:'消息回应与可见回执',exact:true}).waitFor();
    strictEqual(await page.locator('[data-business-table]').count(),1);
    await searchSchema.fill('');
    const fields = page.locator('[data-business-table="profile_options"]').getByRole('button',{name:'字段与约束'});
    await togglePanel(fields,false);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    await togglePanel(fields,true);
    const sql = button('待执行语句（1）');
    await togglePanel(sql,true);
    await togglePanel(sql,true);
    await page.emulateMedia({reducedMotion:'reduce'});
    await button('验证并同步 1 项').click();
    await confirm('/environment/schema','数据库结构已同步');
    await page.getByText('结构一致',{exact:true}).waitFor();
    assert(applied && !await dbLink.locator('[data-database-attention]').count(),'badge not cleared after schema verification');
    await link('用户活跃').click();
    await page.getByText('≥ 3',{exact:true}).waitFor();
    const metrics=page.getByRole('region',{name:'按账号去重'});
    const captureMetrics=async name=>{
      if (!snapshot) return;
      await metrics.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
      await metrics.screenshot({path:'.local/diagnosis-activity-'+name+'.png',animations:'disabled'});
    };
    reportCase='clock';
    await button('刷新').click();
    await metrics.getByText('采样时间异常，请核对各节点时钟',{exact:true}).waitFor();
    for (const text of ['2','9','10']) await metrics.getByText(text,{exact:true}).waitFor();
    assert(!(await metrics.innerText()).includes('≥ 8'),'a sample clock error replaced distinct counts with the peak');
    await captureMetrics('clock');
    reportCase='recovered';
    await button('刷新').click();
    await metrics.getByText('1 分钟',{exact:true}).waitFor();
    for (const text of ['2','9','10']) await metrics.getByText(text,{exact:true}).waitFor();
    assert(!(await metrics.innerText()).includes('异常'),'sample warning persisted after a healthy report');
    await captureMetrics('recovered');
    reportCase='history';
    await button('刷新').click();
    await metrics.getByText('16',{exact:true}).waitFor();
    await metrics.getByText('≥ 51',{exact:true}).waitFor();
    assert((await metrics.innerText()).includes('已确认 21 个账号') && !(await metrics.innerText()).includes('异常'),
      'legacy counts lost the confirmed union or showed an index error');
    reportCase='large';
    await button('刷新').click();
    await metrics.getByText('2.4万',{exact:true}).waitFor();
    for (const text of ['24,316','4.1万','41,208','1.2亿','123,489,001']) {
      assert((await metrics.innerText()).includes(text),'missing deployment count '+text);
    }
    await captureMetrics('large');
    for (const width of [320,600,960]) {
      await responsive(width);
      assert(await metrics.evaluate(el=>Array.from(el.children).every(card=>card.scrollWidth<=card.clientWidth+1)),
        'large account counts overflowed the metric cards at '+width);
    }
    await responsive(1080);
    await page.getByRole('slider',{name:'活跃账号每日趋势'}).press('Home');
    await button('30 天').click();
    await sub('消息量').click();
    await page.getByRole('slider',{name:'消息量每日趋势'}).press('End');
    await sub('连接流量').click();
    await page.getByRole('slider',{name:'连接流量每日趋势'}).press('Home');
    await button('末页').click();
    await page.getByText('未采集',{exact:true}).waitFor();
    const recording = page.waitForEvent('download');
    await button('导出 CSV').click();
    const download=await recording;
    const lines=(await import('node:fs')).readFileSync(await download.path(),'utf8').trim().split(/\r?\n/);
    assert(lines[0].includes('日期 Asia/Shanghai') && lines.length===31 && lines[1].includes(',,,,,,,,0,未采集') &&
      lines.at(-1).includes(',24316,18316,20316,') && lines[4].includes(',123456789,123456789,0,') &&
      lines.at(-1).endsWith(',24316'),'activity export mismatch');
    await download.delete();
    await responsive(320);
    const records=page.getByRole('region',{name:'逐日活跃记录横向滚动'});
    assert(await records.evaluate(el=>el.scrollWidth>el.clientWidth),'activity table not scrollable');
    await responsive(1080);
    await page.getByText('128 个事件',{exact:true}).waitFor();
    await page.getByText('提交前处理耗时 53 ms',{exact:true}).waitFor();
    await link('日志').click();
    const log=page.getByRole('log',{name:'运行事件'});
    const batch=log.locator('[data-source="活跃统计"][data-channel="服务端"]');
    await batch.filter({hasText:'已提交 128 个事件'}).waitFor();
    await page.getByLabel('筛选日志',{exact:true}).fill('活跃统计');
    assert((await batch.innerText()).includes('53 ms') && !(await log.locator('[data-channel="审计"]').count()),
      'activity commit logs did not preserve source and duration');
    await page.getByLabel('筛选日志',{exact:true}).fill('');
    await log.locator('[data-channel="审计"]').first().waitFor();
    await button('折叠侧栏').click();
    await button('展开侧栏').click();
    await responsive(320);
    await button('打开菜单').click();
    await link('授权').click();
    await checkFilters('按角色筛选','授权排序');
    await sub('授予角色').click();
    await button('选择授权账号').click();
    const choice = page.getByRole('dialog').getByRole('button',{name:/member/});
    await choice.waitFor();
    assert(!((await choice.innerText()).includes('@')),'prefixed username');
    await choice.locator('img').evaluate(image=>image.decode());
    await choice.click();
    await responsive(320);
    await button('授予角色').click();
    await confirm('/grants','授权已生效');
    assert(store.grants.size===1,'expected exactly one grant');
    const [[grantId,grant]] = store.grants;
    assert(grant.accountId===user.account_id && grant.role==='viewer' &&
      grant.grantedBy===operator && grant.expiresAt===null,'grant target or scope mismatch');
    assert(audit.events.some(event=>event.action==='grant.create' && event.targetId===grantId && event.outcome==='success'),
      'missing grant audit');
    const row = page.locator('[data-admin-row="'+grantId+'"]');
    for (const text of [user.username,'只读','有效','长期']) await row.getByText(text,{exact:true}).waitFor();
    await sub('转移根身份').click();
    await button('选择新根管理员').click();
    await choice.click();
    await page.getByLabel('输入 TRANSFER 确认').fill('TRANSFER');
    await button('转移根身份').click();
    await page.getByText(/将根身份转移给 member/).waitFor();
    await button('取消').click();
    await responsive(600);
    await responsive(960);
    await responsive(1366);
    await link('环境配置').click();
    await button('预览补齐').click();
    await page.getByLabel('文件行差异').getByText(/CLOSECHAT_MEDIA_DOWNLOAD_PAIR=360/).waitFor();
    assert(!readFileSync(file,'utf8').includes('CLOSECHAT_MEDIA_DOWNLOAD_PAIR=360'),'repair preview wrote file');
    await button('加入草稿').click();
    await button('编辑配置文件').click();
    const editor = page.getByLabel('配置文件内容');
    const source = await editor.inputValue();
    assert(!source.includes('never-display') && source.includes('CLOSECHAT_ADMIN_PORT='),'wrong file projection');
    await editor.fill('CLOSECHAT_DB_MYSQL_PASSWORD=forbidden');
    await button('应用到表单').click();
    await page.getByText(/只允许列表中的可编辑键/).waitFor();
    await button('还原文本').click();
    assert(await editor.inputValue()===source,'editor restore failed');
    await editor.fill(source.replace('CLOSECHAT_MEDIA_DOWNLOAD_MODE=direct','export CLOSECHAT_MEDIA_DOWNLOAD_MODE = "relay"  # transfer'));
    await button('应用到表单').click();
    await button('放弃草稿（1）').waitFor();
    await link('邀请码').click();
    await page.getByText('暂无邀请码').waitFor();
    await checkFilters('邀请排序');
    await responsive(1366);
    await button('邀请排序').click();
    await page.getByRole('menuitemradio',{name:'到期时间升序'}).click();
    await page.getByRole('checkbox',{name:'只看我创建的'}).check({force:true});
    await sub('有效').click();
    await page.getByText('12345678',{exact:true}).waitFor();
    await button('创建邀请').click();
    await button('创建邀请码').waitFor();
    await link('环境配置').click();
    await button('放弃草稿（1）').waitFor();
    const tab = name=>page.getByRole('navigation',{name:'配置分类'}).getByRole('button',{name});
    await tab(/管理端/).click();
    const port = page.getByLabel('管理端口',{exact:true});
    await port.fill('17880');
    await button('测试配置').click();
    await page.getByText('请修正配置',{exact:true}).waitFor();
    await button('返回配置').click();
    await port.fill('18087');
    await tab(/MySQL/).click();
    const credential = page.getByLabel('数据库口令',{exact:true});
    assert((await credential.inputValue())==='', 'old credential echoed');
    await credential.fill('changed #example');
    await responsive(320);
    await responsive(600);
    await responsive(960);
    await responsive(1366);
    await button('测试配置').click();
    await page.getByText('配置测试通过',{exact:true}).waitFor();
    await page.getByText(/独立内存窗口放行 3 \/ 3/).waitFor();
    await page.getByLabel(/同账号请求/).fill('5');
    await button('重新测试').click();
    await page.getByText(/独立内存窗口放行 5 \/ 5/).waitFor();
    await responsive(320);
    await responsive(1366);
    await button('返回配置').click();
    await button('全部保存').click();
    await page.getByText('direct → relay').waitFor();
    await page.getByText('17883 → 18087').waitFor();
    assert(!(await page.getByRole('dialog').innerText()).includes('changed #example'),'secret in preview');
    assert(!command.snapshot().history.length,'preview wrote the file');
    await button('验证并发布').click();
    await confirm('/environment','已保存配置');
    assert(audit.events.some(event=>event.action==='configuration.apply' && event.outcome==='success'),'missing configuration audit');
    assert(command.snapshot().history.length===1,'unexpected publication count');
    assert(readFileSync(file,'utf8').includes('export CLOSECHAT_MEDIA_DOWNLOAD_MODE = "relay"  # transfer'),'file formatting lost');
    const saved = parseEnv(readFileSync(file,'utf8'));
    assert(saved.CLOSECHAT_MEDIA_DOWNLOAD_PAIR==='360','upgrade was not applied');
    assert(saved.CLOSECHAT_DB_MYSQL_PASSWORD==='changed #example' && saved.CLOSECHAT_ADMIN_PORT==='18087'
      && saved.CLOSECHAT_MEDIA_DOWNLOAD_MODE==='relay','global save was not applied');
    await button('版本历史').click();
    await button('撤销此次变更').click();
    await button('放弃草稿（2）').waitFor();
    await responsive(320);
    assert(!(await page.locator('body').innerText()).includes('never-display'),'secret visible');
    await button('打开菜单').click();
    await link('审计').click();
    const auditDetail = page.locator('[data-disclosure]').getByRole('button').first();
    await auditDetail.click();
    await page.getByText('example-request').waitFor();
    const region = page.getByRole('region',{name:'审计事件横向滚动'});
    assert(await region.evaluate(el=>{el.scrollLeft=100;return el.scrollLeft>0;}),'audit scroll not local');
    await sub('拒绝').click();
    await page.getByText('暂无审计记录').waitFor();
    await sub('全部').click();
    await auditDetail.waitFor();
    await responsive(320);
    await responsive(1366);
    const bounded=async title=>{
      const widths=await page.locator('[data-settings-group="'+title+'"] form [data-choice-trigger]').evaluateAll(
        els=>els.map(el=>el.clientWidth));
      assert(widths.length && widths.every(w=>w>=140 && w<=240),title+' choice widths '+JSON.stringify(widths));
    };
    await bounded('筛选审计事件');
    await link('用户').click();
    await button('管理 member').waitFor();
    await bounded('账号目录');
    await sub('已停用').click();
    await button('管理 paused').waitFor();
    await sub('全部').click();
    await button('每页条数').click();
    await page.getByRole('menuitemradio',{name:'每页 10 条'}).click();
    await button('末页').click();
    await button('管理 last').waitFor();
    await button('首页').click();
    await button('管理 member').waitFor();
    await responsive(320);
    await page.getByRole('list',{name:'用户列表'}).waitFor();
    await responsive(1366);
    await button('管理 member').click();
    await page.getByText('账号详情',{exact:true}).click();
    await page.getByRole('dialog').locator('img').first().evaluate(image=>image.decode());
    await button('清除扩展资料').click();
    await confirm('/users/'+user.account_id+'/details/clear','扩展资料已清除');
    assert(clearTarget===user.account_id,'detail clear must bind the selected account');
    const deviceTab = page.getByRole('tab',{name:'登录设备'});
    await deviceTab.click().catch(async error => {
      throw new Error(error.message + ' ' + await page.locator('.fui-DialogSurface').evaluateAll(nodes => JSON.stringify(
        nodes.map(node => [node.getAttribute('aria-hidden'),node.inert,node.querySelectorAll('[role=tab]').length])
      )));
    });
    const dialog=page.getByRole('dialog');
    const devicesShown=dialog.getByRole('article');
    await devicesShown.first().getByText('iPhone',{exact:true}).waitFor();
    await dialog.getByText('1 台在线',{exact:true}).waitFor();
    await dialog.getByRole('button',{name:'设备排序'}).click();
    await page.getByRole('menuitemradio',{name:'按登录时间'}).click();
    await devicesShown.first().getByText('Windows',{exact:true}).waitFor();
    await responsive(320);
    assert(await devicesShown.evaluateAll(cards=>cards.length===2 && cards.every(card=>
      card.querySelector('svg') && card.scrollWidth<=card.clientWidth+1)), 'device cards overflow');
    devices.shift();
    devicesSocket.send('changed');
    await dialog.getByText('已登录 1 台',{exact:true}).waitFor();
    assert(await devicesShown.count()===1,'device refresh retained removed rows');
    assert(!styleErrors.length,'unsupported password reveal rule');
    assert(!unexpected.length,JSON.stringify(unexpected));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

check('cumulative HTTP read clears 39 legacy messages and refreshes the tail without WebSocket', async page => {
  await openHost(page, '/reading');
  await page.bringToFront();
  const device = Buffer.alloc(256,5);
  const rows = Array.from({length:40}, (_,i) => ({seq:i+1,sender:'peer',at:1700000000000+i*1000,
    ciphertext:sealMessage(device,encodePlaintext({salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},
      Buffer.from(JSON.stringify({text:'历史来信 '+(i+1)}))),'server-to-client').toString('base64')}));
  await page.evaluate(rows => {
    const f = window.readFixture;
    f.socketStore.set({state:'idle',synced:false,attempt:0,problem:''});
    f.sharedChat.subscribe = () => () => {};
    f.sharedChat.markRead = f.sharedChat.markVisible = () => { throw Error('no socket available'); };
    f.reads = [];
    f.head = 39;
    const base = {conversation_id:'test',peer_account_id:'peer',peer_username:'Peer',peer_nickname:'Peer',
      peer_avatar:null,is_friend:true,presence:'unknown',last_seq:1,last_message_at:rows[0].at,unread:1,last_message:null};
    const wire = (head,unread) => ({...base,last_seq:head,unread,last_message_at:rows[head-1].at,
      last_message:{...rows[head-1],sender_account_id:'peer'}});
    f.api.history = async () => ({
      messages:rows.slice(0,f.head),conversation:wire(f.head,f.head===39?39:1),
      next_before:1,next_after:f.head,has_more:false,has_newer:false,
    });
    f.api.markRead = async (id,seq) => {
      f.reads.push([id,seq]);
      return {conversation:wire(seq,0)};
    };
    f.discover = () => {
      f.head = 40;
      const previous = f.conversationsStore.get();
      f.conversationsStore.set({...previous,conversations:[{...previous.conversations[0],last_seq:40,unread:1}]});
    };
    f.conversationsStore.set({phase:'ready',error:'',conversations:[base]});
  },rows);
  const cleared = seq=>page.waitForFunction(seq=>{
    const row=window.readFixture.conversationsStore.get().conversations[0];
    return row.unread===0 && row.last_seq===seq && row.last_message.text==='历史来信 '+seq;
  },seq);
  await cleared(39);
  const upper = page.locator('[data-unread-above]');
  await upper.waitFor();
  const count=Number(await upper.getAttribute('data-unread-above'));
  assert(count>0 && count<39,'the visible tail is excluded from the visit count');
  await page.locator('[data-seq="19"]').evaluate(node=>node.scrollIntoView({block:'center'}));
  await page.waitForFunction(count=>{
    const n=Number(document.querySelector('[data-unread-above]')?.getAttribute('data-unread-above'));
    return n>0 && n<count;
  },count);
  await upper.click();
  await page.locator('[data-seq="1"]').waitFor();
  await upper.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'回到最新消息',exact:true}).click();
  await page.getByRole('button',{name:'回到最新消息',exact:true}).waitFor({state:'hidden'});
  await page.evaluate(()=>window.readFixture.discover());
  await cleared(40);
  await page.locator('[data-seq="40"]').waitFor();
  const receipts = await page.evaluate(()=>window.readFixture.reads);
  assert(JSON.stringify(receipts)===JSON.stringify([['test',39],['test',40]]),'unexpected reads '+JSON.stringify(receipts));
});

for (const width of [320,600,960]) check('long chat history keeps measured rows, media and local jumps at '+width, async page => {
  await openHost(page,'/reading');
  const key=Buffer.alloc(256,5);
  const seal=content=>sealMessage(key,encodePlaintext({salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},
    Buffer.from(JSON.stringify(content))),'server-to-client').toString('base64');
  const history=Array.from({length:350},(_,index)=>{
    const seq=index+1;
    const content={text:'第'+seq+'条 '+(seq%13===0?'自动换行的正文'.repeat(31):'普通消息')};
    if(seq===350) content.reply_to={reply_to_msg_id:16,sender_account_id:'peer',quote_text:'第16条'};
    if(seq===348 || seq===349) content.attachment={
      id:'history-'+seq, kind:'image', width:136, height:92, mime:'image/webp', bytes:100,
      ...(seq===349?{presentation:'sticker'}:{}),
    };
    return {seq,at:1700000000000+seq*1000,sender:'peer',ciphertext:seal(content)};
  });
  await page.evaluate(async history=>{
    const f=window.readFixture;
    f.pages=[];
    f.media=[];
    const poster=await new Promise(done=>document.createElement('canvas').toBlob(done));
    f.api.image=async (id,kind)=>{f.media.push([id,kind]); return poster;};
    const listeners=new Set();
    f.sharedChat.subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn);};
    f.recall=ciphertext=>listeners.forEach(fn=>fn({type:'message.new',message:{
      conversation_id:'test',seq:351,created_at:Date.now(),sender_account_id:'peer',ciphertext}}));
    f.api.history=async(_,opts)=>{
      f.pages.push(opts);
      const end=opts.before_seq?opts.before_seq-1:history.length;
      const start=Math.max(0,end-50);
      return {messages:history.slice(start,end),next_before:start+1,next_after:end,has_more:start>0,has_newer:false};
    };
    f.conversationsStore.set({phase:'ready',error:'',conversations:[{conversation_id:'test',peer_account_id:'peer',
      peer_username:'Peer',peer_nickname:'Peer',peer_avatar:null,is_friend:true,presence:'unknown',unread:0,
      last_seq:history.length,last_message_at:history.at(-1).at,last_message:null}]});
  },history);
  const list=page.locator('[data-message-history]');
  const posters=list.locator('[data-media-preview] img');
  const loaded=()=>page.waitForFunction(()=>document.querySelectorAll('[data-message-history] [data-media-preview] img').length===2);
  await loaded();
  const scroll=ratio=>list.evaluate(async (el,ratio)=>{
    if(!ratio) el.dispatchEvent(new Event('touchstart'));
    el.scrollTop=(el.scrollHeight-el.clientHeight)*ratio;
    const top=el.scrollTop;
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    const rect=el.getBoundingClientRect();
    const rows=Array.from(el.querySelectorAll('[data-seq]'));
    const first=rows.find(node=>node.getBoundingClientRect().bottom>rect.top);
    if(!first || first.getBoundingClientRect().top>=rect.bottom) throw Error('empty viewport at '+ratio);
    if(Math.abs(el.scrollTop-top)>1) throw Error('scroll position overridden at '+ratio);
    const clock=el.querySelector('[data-floating-time]');
    if(ratio && (clock.hidden || first.querySelector('time')?.textContent!==clock.textContent)) throw Error('stale clock at '+ratio);
    return {seq:Number(first.dataset.seq),height:el.scrollHeight,rows:rows.length,offset:first.getBoundingClientRect().top-rect.top};
  },ratio);
  for(let seq=301;seq>1;seq-=50) {
    const before=await scroll(0);
    assert(before.seq===seq,'wrong page at head: '+before.seq);
    await page.waitForFunction(seq=>window.readFixture.pages.some(p=>p.before_seq===seq),seq);
    await list.evaluate(el=>el.dispatchEvent(Object.assign(new Event('touchend'),{touches:[]})));
    await page.waitForFunction(()=>document.querySelector('[data-message-history][aria-busy="false"]'));
    const anchor=list.locator('[data-seq="'+seq+'"]');
    const after=await anchor.evaluate(async node=>{
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      return node.getBoundingClientRect().top-node.closest('[data-message-history]').getBoundingClientRect().top;
    });
    assert(Math.abs(after-before.offset)<=2,'prepend displaced '+seq+' by '+(after-before.offset));
  }
  const requests=await page.evaluate(()=>window.readFixture.pages.length);
  assert(await posters.count()===0,'offscreen image nodes retained');
  const height=await list.evaluate(el=>el.scrollHeight);
  if(width===320) await list.evaluate(async el=>{
    const height=el.scrollHeight;
    const box=el.getBoundingClientRect();
    const start=performance.now();
    let step=el.clientHeight/5;
    el.dispatchEvent(new Event('touchstart'));
    do {
      if(el.scrollTop>height-el.clientHeight*3) step=-Math.abs(step);
      if(el.scrollTop<el.clientHeight*2) step=Math.abs(step);
      el.scrollTop+=step;
      const expected=el.scrollTop;
      await new Promise(requestAnimationFrame);
      const visible=Array.from(el.querySelectorAll('[data-seq]')).some(node=>{
        const rect=node.getBoundingClientRect();
        return rect.bottom>box.top && rect.top<box.bottom;
      });
      if(!visible || el.scrollHeight!==height || Math.abs(el.scrollTop-expected)>1)
        throw Error('drag interrupted at '+expected+' observed '+el.scrollTop+' visible '+visible);
    } while(performance.now()-start<3000);
    el.dispatchEvent(Object.assign(new Event('touchend'),{touches:[]}));
  });
  for(const ratio of [.82,.3,.99,.1,.56,1]) {
    const sample=await scroll(ratio);
    assert(sample.height===height && sample.rows<80,'unexpected history geometry '+JSON.stringify(sample));
  }
  await loaded();
  assert(await page.evaluate(()=>window.readFixture.media.length===2),'return to media fetched it twice');
  const quote=list.locator('[data-reply-to="16"]');
  await quote.getByRole('button',{name:'定位原消息'}).click();
  await list.locator('[data-seq="16"]:focus').waitFor();
  assert(await quote.count()===0,'far jump left the whole list mounted');
  await page.evaluate(data=>window.readFixture.recall(data),seal({text:'',system:{kind:'recall',target_seq:16}}));
  await list.locator('[data-seq="16"]').getByText('撤回了一条消息').waitFor();
  await page.getByRole('button',{name:'返回引用消息'}).click();
  await quote.getByText('原消息已撤回').waitFor();
  assert(await page.evaluate(n=>window.readFixture.pages.length===n,requests),'already loaded jump requested more history');
}, width===960?{}:{...phone,viewport:{width,height:844}});

for (const mobile of [false,true]) check('unread replies follow visible rows and reuse quote jumps '+(mobile?'touch':'desktop'), async page => {
  await openHost(page,'/reading');
  await page.bringToFront();
  const device = Buffer.alloc(256,5);
  const rows = Array.from({length:103}, (_,index) => {
    const seq = index + 1;
    const value = {text:'消息 ' + seq, ...([61,81,101].includes(seq)
      ? {reply_to:{reply_to_msg_id:1,sender_account_id:'fixture',quote_text:'开头'}} : {})};
    const ciphertext = sealMessage(device,encodePlaintext({salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},
      Buffer.from(JSON.stringify(value))),'server-to-client').toString('base64');
    return {seq, sender:seq===1?'fixture':'peer', at:1700000000000+seq*1000,ciphertext};
  });
  const seal = value => ({ciphertext:sealMessage(device,encodePlaintext({
    salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0,
  },Buffer.from(JSON.stringify(value))),'server-to-client').toString('base64')});
  const incoming = [7,16,22,61,72,81,100];
  const indexes = {};
  for (let first=1; first<=54; first++) {
    const previous = incoming.filter(seq=>seq<first);
    const local = incoming.filter(seq=>seq>=first && seq<first+50);
    const special = seq=>[61,81].includes(seq);
    indexes[first]=seal({first:7,last:100,before:first,count:previous.length,
      reply:previous.filter(special).at(-1)||0,incoming:local,replies:local.filter(special)});
  }
  const previews = rows.map(row=>seal({text:'消息 '+row.seq}));
  await page.evaluate(({rows,indexes,previews}) => {
    const f = window.readFixture;
    f.pages = [];
    f.unread = new Set([7,16,22,61,72,81,100]);
    const replies = new Set([61,81,101]);
    let head = 100;
    const summary = pivot => {
      const ids = [...f.unread], above = ids.filter(seq=>seq<pivot);
      const reply = seq => replies.has(seq);
      const navigation = {pivot,first:ids[0]||0,last:ids.at(-1)||0,reply:ids.filter(reply).at(-1)||0,
        above:above.length,above_reply:above.filter(reply).at(-1)||0};
      f.conversationsStore.set({phase:'ready',error:'',conversations:[{conversation_id:'test',peer_account_id:'peer',
        peer_username:'Peer',peer_nickname:'Peer',peer_avatar:null,is_friend:true,presence:'unknown',
        last_seq:head,last_message_at:rows[head-1].at,unread:ids.length,
        last_message:{seq:head,text:'消息 '+head,sender_account_id:'peer',at:rows[head-1].at,navigation}}]});
    };
    const listeners = new Set();
    f.dispatch = frame => { for (const listener of listeners) listener(frame); };
    f.sharedChat.subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    f.receipts = [];
    f.sharedChat.markRead = () => { throw Error('HTTP receipt failed'); };
    f.api.markRead = async (_id,seq) => {
      f.receipts.push(seq);
      if (seq===100) await new Promise(resolve=>{ f.release=resolve; });
      for (const id of f.unread) if (id<=seq) f.unread.delete(id);
      const current = f.conversationsStore.get().conversations[0];
      return {conversation:{...current,unread:f.unread.size,last_message:{seq:head,
        at:rows[head-1].at,sender_account_id:'peer',...previews[head-1]}}};
    };
    f.sharedChat.markVisible = (_id,pivot,visible) => {
      for (const seq of visible) f.unread.delete(seq);
      summary(pivot);
    };
    f.arrive = () => {
      head = 101;
      f.unread.add(head);
      summary(0);
      for (const listener of listeners) listener({type:'message.new',message:{
        conversation_id:'test',seq:head,sender_account_id:'peer',created_at:rows[100].at,ciphertext:rows[100].ciphertext}});
    };
    f.forward = () => {
      head = 103;
      f.unread.add(102);
      f.unread.add(103);
      summary(0);
      f.dispatch({type:'message.batch',messages:rows.slice(101).map(row => ({
        conversation_id:'test',seq:row.seq,sender_account_id:'peer',created_at:row.at,ciphertext:row.ciphertext,
      }))});
    };
    f.api.history = async (_id,opts) => {
      f.pages.push(opts);
      const first = opts.around_seq ? Math.max(1,opts.around_seq-24) : opts.before_seq ? 1 : head-49;
      const end = opts.before_seq ? opts.before_seq-1 : Math.min(head,first+49);
      return {messages:rows.slice(first-1,end),reading:indexes[first],next_before:first,next_after:end,has_more:first>1,has_newer:end<head};
    };
    summary(0);
  },{rows,indexes,previews});
  await page.locator('[data-unread-target="81"]').waitFor();
  if (!mobile) {
    const preview = await page.locator('[data-conversation="test"]').innerText();
    assert(preview.includes('[有新回复]消息 100'), 'reply prefix must not replace the latest preview: '+preview);
  }
  await page.waitForFunction(()=>!!window.readFixture.release);
  await page.evaluate(()=>window.readFixture.release());
  await page.waitForFunction(()=>window.readFixture.conversationsStore.get().conversations[0].unread===0);
  await page.locator('[data-unread-target="81"]').waitFor();
  const center = seq => page.locator('[data-seq="'+seq+'"]').evaluate(row => row.scrollIntoView({block:'center'}));
  await center(81);
  await page.locator('[data-unread-target="61"]').waitFor();
  const bottomButton = page.getByRole('button',{name:'回到最新消息',exact:true});
  const appearance = () => bottomButton.evaluate(button => {
    const style = getComputedStyle(button);
    return [style.color,style.backgroundColor,style.borderColor,style.borderRadius,style.height,
      button.querySelector('svg path')?.getAttribute('d')];
  });
  const plain = await appearance();
  await page.evaluate(()=>window.readFixture.arrive());
  await page.locator('[data-unread-below="1"]').waitFor();
  if (!mobile) await page.locator('[data-conversation="test"] [data-unread-reply]').waitFor();
  await page.locator('[data-unread-target="61"]').click();
  await page.locator('[data-unread-target="7"][data-unread-above="3"]').waitFor();
  await page.locator('[data-unread-target="7"]').click();
  await page.waitForFunction(()=>window.readFixture.pages.some(opts=>opts.around_seq===7) && window.readFixture.unread.has(101));
  await page.locator('[data-seq="7"]').waitFor();
  await page.waitForFunction(()=>{
    const row = document.querySelector('[data-seq="7"]').getBoundingClientRect();
    const list = document.querySelector('[data-message-history]').getBoundingClientRect();
    return row.top>=list.top && row.bottom<=list.bottom;
  });
  await page.locator('[data-unread-below="1"]').waitFor();
  const controls = await page.getByRole('toolbar',{name:'消息列表工具'}).evaluate(bar => {
    const button = bar.querySelector('button[aria-label="回到最新消息"]');
    const icon = button.querySelector('svg').getBoundingClientRect();
    const label = button.querySelector('[data-unread-below]').getBoundingClientRect();
    const box = button.getBoundingClientRect();
    const body = document.querySelector('[data-message-history]').getBoundingClientRect();
    return { buttons:bar.querySelectorAll('button').length,text:button.innerText.trim(),
      width:box.width,height:box.height,inside:box.right<=body.right && box.bottom<=body.bottom && box.left>=body.left,
      centered:Math.abs((icon.left + label.right) - (box.left + box.right))<=3 && icon.right<label.left,
      inherited:getComputedStyle(button).color===getComputedStyle(button.querySelector('[data-unread-below]')).color };
  });
  assert(JSON.stringify(await appearance())===JSON.stringify(plain),'the count must retain the original return button and arrow');
  assert(controls.buttons===1 && controls.text==='1' && controls.inside && controls.centered && controls.inherited
    && controls.width>=60 && controls.width<=82 && controls.height>=32 && controls.height<=38,
    'one compact, centered return-to-bottom control '+JSON.stringify(controls));
  assert(await page.locator('[data-message-history]').getByRole('button',{name:'加载更新的消息'}).count()===1,
    'next-page control must remain available at the history edge');
  await page.getByRole('button',{name:'回到最新消息',exact:true}).click();
  await page.waitForFunction(()=>!window.readFixture.unread.has(101));
  await page.waitForFunction(()=>window.readFixture.conversationsStore.get().conversations[0].unread===0);
  await page.locator('[data-unread-below]').waitFor({state:'detached'});
  assert(!await page.locator('[data-unread-below]').count(), 'reading the newest row leaves no lower badge');
  if (!mobile) assert(!await page.locator('[data-unread-reply]').count(), 'read replies must clear the prefix');
  await page.locator('[data-unread-target="16"]').click();
  await page.locator('[data-seq="16"]').waitFor();
  await page.locator('[data-unread-target="16"]').waitFor({state:'hidden'});
  await page.getByRole('button',{name:'回到最新消息',exact:true}).click();
  await page.getByRole('button',{name:'回到最新消息',exact:true}).waitFor({state:'hidden'});
  await page.evaluate(()=>window.readFixture.forward());
  await page.waitForFunction(()=>[102,103].every(seq=>!window.readFixture.unread.has(seq)));
  await page.locator('[data-seq="103"]').waitFor();

  // The list has advanced by five full pages plus one. Keep both the tail and the read response pending separately.
  await center(81);
  await bottomButton.waitFor();
  const tail = Array.from({length:50},(_,i)=>({seq:305+i,sender:'peer',at:1700100000000+i*1000,
    ...seal({text:'跨页 '+(305+i)})}));
  await page.evaluate(tail => {
    const f = window.readFixture;
    f.pages=[];
    f.api.history=async (_id,opts)=>{
      f.pages.push(opts);
      await new Promise(resolve=>{f.deliverTail=resolve;});
      return {messages:tail,next_before:305,next_after:354,has_more:true,has_newer:false};
    };
    const current=f.conversationsStore.get().conversations[0];
    const last=tail.at(-1);
    f.api.markRead=async (_id,seq)=>{
      if (seq!==354) throw Error('intermediate receipt '+seq);
      await new Promise(resolve=>{f.confirmTail=resolve;});
      return {conversation:{...current,last_seq:354,unread:0,last_message:{...last,sender_account_id:'peer'}}};
    };
    f.conversationsStore.set({phase:'ready',error:'',conversations:[{...current,last_seq:354,unread:251,
      last_message:{...last,sender_account_id:'peer',text:'跨页 354',
        navigation:{first:104,last:354,reply:0,above:0,above_reply:0,pivot:0}}}]});
  },tail);
  await bottomButton.locator('[data-unread-below="251"]').waitFor();
  const scrollTop = () => page.locator('[data-message-history]').evaluate(list=>list.scrollTop);
  const origin=await scrollTop();
  await bottomButton.click();
  await page.waitForFunction(()=>!!window.readFixture.deliverTail);
  await bottomButton.waitFor({state:'detached'});
  assert(Math.abs((await scrollTop())-origin)<2,'waiting for the latest page must not pin the end of an old page');
  assert(!await page.getByText('加载更新的消息',{exact:true}).count(),'no loading text at the edge');
  await page.evaluate(()=>window.readFixture.deliverTail());
  await page.waitForFunction(()=>!!window.readFixture.confirmTail);
  await page.waitForFunction(()=>{
    const list=document.querySelector('[data-message-history]');
    return list.querySelector('[data-seq="354"]') && list.scrollHeight-list.scrollTop-list.clientHeight<2;
  });
  const jumps=await page.evaluate(()=>window.readFixture.pages);
  assert(jumps.length===1 && !Object.keys(jumps[0]).some(k=>k.endsWith('_seq')),
    'one latest request, no page walk '+JSON.stringify(jumps));
  assert(!await bottomButton.count(),'return button must disappear before the HTTP receipt completes');
  await page.evaluate(()=>window.readFixture.confirmTail());
  await page.waitForFunction(()=>window.readFixture.conversationsStore.get().conversations[0].unread===0);

  const latest = Array.from({length:50},(_,i)=>({seq:99951+i,sender:'peer',at:1700100000000+i*1000,
    ...seal({text:'补漏 '+(99951+i)})}));
  await page.evaluate(({latest,preview,checkpoint,visibility})=>{
    const f=window.readFixture;
    f.pages=[];
    f.api.history=async (_id,opts)=>{
      f.pages.push(opts);
      return {messages:latest,next_before:99951,next_after:100000,has_more:true,has_newer:false};
    };
    const current=f.conversationsStore.get().conversations[0];
    f.dispatch({type:'sync.response',request_id:'resume',checkpoint,visibility,messages:[],friends:[],requests:[],
      presence:{},conversations:[{...current,last_seq:100000,unread:0,
        last_message:{seq:100000,at:latest.at(-1).at,sender_account_id:'peer',...preview}}]});
  },{latest,preview:seal({text:'补漏 100000'}),visibility:seal({marks:[]}),
    checkpoint:seal({request_id:'resume',token:'fixture',heads:[{conversation_id:'test',through:100000}]})});
  await page.locator('[data-seq="100000"]').waitFor();
  const pages=await page.evaluate(()=>window.readFixture.pages);
  assert(pages.length===1 && !Object.keys(pages[0]).some(key=>key.endsWith('_seq')),'following a checkpoint fetches only the latest page: '+JSON.stringify(pages));
  await page.evaluate(preview => {
    const f = window.readFixture;
    const current = f.conversationsStore.get().conversations[0];
    const older = {...current,last_seq:9,last_message_at:1,last_message:{seq:9,at:1,sender_account_id:'peer',...preview}};
    f.dispatch({type:'sync.slice',request_id:'resume',conversations:[older,{...older,conversation_id:'next-room'}]});
  },seal({text:'摘要续页'}));
  await page.waitForFunction(()=>window.readFixture.conversationsStore.get().conversations.length===2);
  const merged = await page.evaluate(()=>window.readFixture.conversationsStore.get().conversations.map(row=>row.last_message.text));
  assert(merged.join('/')==='补漏 100000/摘要续页','summary pages preserve the newer live preview');
},mobile?{viewport:{width:390,height:740},hasTouch:true}:{});

check('symbol worker follows mounted rows, leaves usable placeholders and skips intermediate sheets', async page => {
  if (!await page.evaluate(()=>typeof OffscreenCanvas === 'function')) return;
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.batches = [];
    Worker.prototype.postMessage = function(data,...rest) {
      if (Array.isArray(data.values)) {
        window.batches.push(data.values);
        if (window.batches.length === 1) {
          window.releaseSheet = () => post.call(this,data,...rest);
          return;
        }
      }
      return post.call(this,data,...rest);
    };
  });
  await openHost(page,'/composer');
  await page.getByRole('button',{name:'表情',exact:true}).click();
  const sheet = page.locator('[data-symbol-sheet]');
  const first = sheet.getByRole('button',{name:'😀',exact:true});
  await first.locator('[data-symbol-placeholder]').waitFor();
  await first.click();
  assert((await page.getByRole('textbox',{name:'输入消息'}).textContent()).includes('😀'), 'pending glyph lost its input');
  await page.evaluate(()=>window.releaseSheet());
  await sheet.locator('[data-symbol-glyph]').first().waitFor();
  await page.locator('[data-symbol-scroll]').evaluate(el=>el.scrollTop=el.scrollHeight);
  await page.waitForFunction(()=>window.batches.length>1 && !document.querySelector('[data-symbol-placeholder]'));
  const batches = await page.evaluate(()=>window.batches);
  assert(batches.flat().length < 512 && batches.every(row=>row.length<=64), 'worker traversed the full inventory on a jump');
  assert(new Set(batches.map(row=>row.join())).size===batches.length, 'duplicate glyph batch');
});

check('sticker covers preserve conversation geometry through loading, errors and scrolling', async page => {
  await page.setViewportSize({width:440,height:824});
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'no-preference'});
  const artwork = async symbol => {
    const source = new URL('../stickers/builtin/smileys-people/thumbs/'+symbol+'.svg', import.meta.url);
    const webp = await sharp(readFileSync(source)).resize(160,160).webp({quality:90}).toBuffer();
    const alpha = await sharp(webp).resize(24,24,{fit:'fill'}).extractChannel('alpha').raw().toBuffer();
    return { webp: webp.toString('base64'), outline: encodeOutline(alpha).toString('base64') };
  };
  const eyes = await artwork('1f440');
  const glasses = await artwork('1f913');
  const attachment = (id,alt,outline) => ({
    id, kind:'image', presentation:'sticker', mime:'application/x-tgsticker',
    width:512, height:512, bytes:120, lottie:{pack:'fixture',item:id,alt}, outline,
  });
  const one = (id,alt,outline) => ({text:alt,attachment:attachment(id,alt,outline)});
  const samples = [
    {text:'普通消息'},
    one('eyes','👀',eyes.outline),
    {text:'👀 和 [看一看]👀',inline_media:[
      {offset:5,attachment:attachment('eyes','[看一看]',eyes.outline)},
      {offset:10,attachment:attachment('eyes','👀',eyes.outline)},
    ]},
    one('missing','[这是一个很长的贴纸名称]'),
    one('corrupt','👨‍👩‍👧‍👦','invalid'),
    {text:'👀'},
    {...one('protected','[不可见]',eyes.outline),protected_by:'hidden'},
    one('eyes','👀',eyes.outline),
    one('glasses','👀',glasses.outline),
  ];
  const device = Buffer.alloc(256,5);
  const seal = async (_,bytes) => sealMessage(device,encodePlaintext(
    {salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},Buffer.from(bytes)),'server-to-client').toString('base64');
  const now = Date.now();
  const conversations = await Promise.all(Array.from({length:320},(_,i)=>{
    const content = samples[i] ?? one(i<160?'eyes':'distant','👀',eyes.outline);
    return projectConversation({
      conversation_id:String(i),peer_username:'peer'+i,peer_account_id:'account'+i,peer_avatar:null,
      is_friend:true,last_message_at:now-i,last_seq:12,unread:i===7 ? 12 : 0,
      last_message:{seq:12,at:now-i,sender_account_id:i%2 ? 'fixture' : 'other',
        text:messageSummary(content),...summaryCovers(content),protected_by:content.protected_by,
        navigation:i===7 ? {first:1,last:12,reply:12,pivot:0,above:0,above_reply:0} : undefined},
    },'offline','fixture',seal);
  }));
  await page.addInitScript(({conversations,images})=>{
    const hold = new Promise(resolve=>{window.releaseCovers=resolve;});
    window.coverReads=[];
    window.summaryFixture={
      conversations:async()=>({conversations}),
      image:async(id,variant)=>{
        window.coverReads.push([id,variant]);
        await hold;
        if(id==='missing') throw Error('unavailable');
        if(id==='corrupt') return new Blob(['bad'],{type:'image/webp'});
        const data=Uint8Array.from(atob(images[id]),c=>c.charCodeAt(0));
        return new Blob([data],{type:'image/webp'});
      },
    };
  },{conversations,images:{eyes:eyes.webp,glasses:glasses.webp,distant:eyes.webp}});
  await openHost(page,'/summaries');
  const rows=page.locator('[data-conversation]');
  const loaded=index=>page.waitForFunction(i=>{
    const image=document.querySelector('[data-conversation="'+i+'"] img[data-sticker-cover]');
    return image?.naturalWidth && getComputedStyle(image).opacity==='1';
  },index);
  const geometry=jump=>rows.evaluateAll((nodes,index)=>{
    const list=nodes[0].parentElement;
    if(index!==undefined) list.scrollTop=nodes[index].offsetTop-nodes[0].offsetTop+7;
    return {height:list.scrollHeight,scroll:list.scrollTop,rows:nodes.map(node=>{
      const row=node.getBoundingClientRect();
      return [row.y,row.height];
    })};
  },jump);
  const compare=async before=>{
    const after=await geometry();
    strictEqual(after.rows.length,before.rows.length);
    const moved=after.rows.filter(([y,h],i)=>y!==before.rows[i][0] || h!==before.rows[i][1]).length;
    const delta={moved,height:after.height-before.height,scroll:after.scroll-before.scroll};
    if (process.argv.includes('--navigation-preview')) {
      console.log('conversation geometry',page.viewportSize().width,before.rows.length,before.height,before.scroll,delta);
    }
    deepStrictEqual(delta,{moved:0,height:0,scroll:0});
  };
  const capture=async state=>{
    if (!process.argv.includes('--navigation-preview')) return;
    if (state==='waiting') {
      // Capture the highlight across the actual mask, without cancelling the running wave.
      await page.waitForFunction(()=>{
        const node=document.querySelector('[data-conversation="1"] [data-sticker-outline="alpha"]');
        const transform=getComputedStyle(node,'::after').transform;
        return transform!=='none' && Math.abs(new DOMMatrixReadOnly(transform).m41)<node.offsetWidth/4;
      });
    }
    const engine=page.context().browser().browserType().name();
    await page.screenshot({path:'.local/diagnosis-summary-outline-'+engine+'-'+state+'-3x.png'});
  };
  const row=i=>page.locator('[data-conversation="'+i+'"]');
  let before;
  try {
    await page.waitForFunction(()=>window.coverReads.length>=4);
    before=await geometry();
    strictEqual(before.rows.length,320);
    assert(before.rows.every(([,h])=>h===before.rows[0][1]),'waiting rows differ from text');
    const shape = i=>row(i).locator('[data-sticker-outline="alpha"]').first();
    const mask = i=>shape(i).evaluate(node=>getComputedStyle(node).maskImage);
    const original = await mask(1);
    assert(original.includes('data:image/svg+xml'),'missing alpha mask');
    strictEqual(await mask(2),original);
    strictEqual(await row(2).locator('[data-sticker-outline="alpha"]').count(),2);
    assert(await mask(8)!==original,'different stickers with the same alt must not share a mask');
    const wave = await shape(1).evaluate(node=>{
      const style=getComputedStyle(node,'::after');
      return {gradient:style.backgroundImage,transform:style.transform};
    });
    assert(wave.gradient.includes('linear-gradient'),'missing Fluent skeleton gradient');
    await page.waitForFunction(previous=>{
      const mask=document.querySelector('[data-conversation="1"] [data-sticker-outline="alpha"]');
      return mask && getComputedStyle(mask,'::after').transform!==previous;
    },wave.transform);
    for (const i of [3,4]) await row(i).locator('[data-sticker-outline="bounds"]').waitFor();
    strictEqual(await row(245).locator('[data-sticker-outline]').count(),0);
    assert(!(await row(3).innerText()).includes('[这是一个很长的贴纸名称]'),'fallback text visible');
    await row(3).getByRole('img',{name:'贴纸 [这是一个很长的贴纸名称]'}).waitFor();
    await capture('waiting');
    // Sample the transition too. An intermediate resize can move Safari's scroll anchor.
    await rows.evaluateAll(nodes=>{
      const targets=[...nodes,...document.querySelectorAll('[data-sticker-slot]')];
      const initial=new Map(targets.map(node=>[node,node.getBoundingClientRect()]));
      const changed=new Set();
      const observer=new ResizeObserver(entries=>{
        for (const {target} of entries) {
          const a=initial.get(target), b=target.getBoundingClientRect();
          if (a.width!==b.width || a.height!==b.height) changed.add(target);
        }
      });
      for (const target of targets) observer.observe(target);
      window.finishCoverCheck=()=>{
        observer.disconnect();
        return changed.size;
      };
    });
  } finally {
    await page.evaluate(()=>window.releaseCovers());
  }
  await loaded(1);
  for (const i of [3,4]) await row(i).locator('[data-sticker-slot] svg').waitFor();
  await page.waitForFunction(()=>!document.querySelector('[data-conversation="1"] [data-sticker-outline]'));
  strictEqual(await page.evaluate(()=>window.finishCoverCheck()),0,'transient row or slot resize');
  await capture('ready');
  await compare(before);
  strictEqual(await row(2).locator('img[data-sticker-cover]').count(),2);
  assert((await row(2).innerText()).includes('👀 和'),'plain emoji replaced');
  strictEqual(await row(5).locator('[data-sticker-slot]').count(),0);
  strictEqual(await row(6).locator('[data-sticker-slot]').count(),0);
  await row(7).locator('[data-unread-reply]').waitFor();
  await row(7).getByLabel('未读 12').waitFor();
  const reads=await page.evaluate(()=>window.coverReads);
  assert(reads.every(([,variant])=>variant==='preview'),'animation fetched for a summary');
  deepStrictEqual(reads.map(([id])=>id).sort(),['corrupt','eyes','glasses','missing']);
  for (const width of [320,600,960]) {
    await page.setViewportSize({width,height:740});
    await page.emulateMedia({colorScheme:width===320?'dark':'light',reducedMotion:width===600?'reduce':'no-preference'});
    if(width===960) {
      const split=page.getByRole('separator',{name:'调整会话列表宽度'});
      await split.waitFor();
      await page.waitForFunction(()=>!document.querySelector('[data-conversation] img[data-sticker-cover]'));
      const handle=await split.boundingBox();
      await page.mouse.move(handle.x+4,handle.y+20);
      await page.mouse.down();
      await page.mouse.move(handle.x+244,handle.y+20);
      await page.mouse.up();
      assert(Number(await split.getAttribute('aria-valuenow'))>300,'desktop list still collapsed');
    }
    await rows.first().evaluate(node=>node.parentElement.scrollTop=0);
    await loaded(1);
    const scrolled=await geometry(244);
    assert(scrolled.scroll>10000,'deep scroll not exercised');
    await loaded(245);
    await compare(scrolled);
    assert(await rows.locator('img[data-sticker-cover]').count()<32,'offscreen covers retained');
  }
  strictEqual(await page.evaluate(()=>window.coverReads.filter(([id])=>id==='distant').length),1,'warm cover re-fetched');
}, {deviceScaleFactor:3});

check('sticker pack cache exposes stored covers and effects without downloading or extending the cleanup age',async page=>{
  await openHost(page,'/media-cache');
  const seal = value => ({ciphertext:sealMessage(Buffer.alloc(256,5),encodePlaintext(
    {salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},Buffer.from(JSON.stringify(value))),'server-to-client').toString('base64')});
  const poster = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
  const effect = gzipSync(readFileSync(new URL('../dev/sticker-kit/default.json',import.meta.url)));
  const key = Buffer.alloc(32,15).toString('base64');
  const records = [];
  for (const [digit,variant,data] of [['a','preview',poster],['b','original',effect]]) {
    const sticker_id = 'pack-'+digit.repeat(64);
    const object_key = 'packs/'+sticker_id.slice(5)+'/'+variant+'.enc';
    const {envelope,sha256} = await encryptImageVariant(key,object_key,Uint8Array.from(data).buffer);
    records.push({ticket:{sticker_id,variant,key,object_key,sha256,size:envelope.size,direct_url:null,
      mime:variant==='preview'?'image/webp':'application/x-tgsticker'},
      bytes:Array.from(new Uint8Array(await envelope.arrayBuffer()))});
  }
  const tickets = [];
  await page.exposeFunction('inspectTickets',(request_id,items)=>{
    tickets.push(...items);
    return seal({account:'account',request_id,tickets:items.map(([id,v])=>
      records.find(r=>r.ticket.sticker_id===id && r.ticket.variant===v)?.ticket ?? null)});
  });
  const before = await page.evaluate(async records=>{
    const {mediaCache:cache,sessionStore,socketStore,sharedChat}=window.fixtureMedia;
    await cache.activateScope('account:device','generation');
    sessionStore.set({phase:'authenticated',identity:{account_id:'account',device_id:'device',session_id:'session'},
      profile:{account_id:'account',username:'fixture',nickname:'Fixture'},
      device:{authKey:new Uint8Array(256).fill(5),authKeyId:'generation'}});
    socketStore.set({...socketStore.get(),synced:true,packTickets:true});
    const listeners = new Set();
    sharedChat.subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn);};
    let count = 0;
    sharedChat.packBatch=items=>{
      const request_id='inspect-'+(++count);
      window.inspectTickets(request_id,items).then(data=>listeners.forEach(fn=>fn({type:'stickers.tickets.result',request_id,data})));
      return request_id;
    };
    for(const {ticket,bytes} of records){
      const mediaId='sticker/'+ticket.sticker_id;
      if(!await cache.write({mediaId,source:mediaId,digest:ticket.sha256,variant:ticket.variant},
        new Blob([new Uint8Array(bytes)]))) throw Error('missing stored envelope');
    }
    const before=await cache.list();
    const fetch=window.fetch;
    window.unexpectedReads=[];
    window.fetch=(url,...rest)=>{
      if(String(url).includes('stickers')) window.unexpectedReads.push(String(url));
      return fetch(url,...rest);
    };
    window.go('/settings/data/cache-content');
    return before;
  },records);
  strictEqual(before.length,2);
  const rows=page.locator('[data-cache-kind="pack"]');
  await rows.filter({hasText:'封面'}).locator('img').waitFor();
  strictEqual(await rows.count(),2);
  strictEqual(tickets.length,1,'do not open an animation to list its metadata');
  await rows.filter({hasText:'动画'}).getByRole('button',{name:'预览本机副本'}).click();
  await rows.locator('[data-motion-sticker="playing"]').waitFor();
  await rows.getByRole('button',{name:'停止预览'}).click();
  strictEqual(tickets.length,2);
  assert((await page.evaluate(()=>window.unexpectedReads)).length===0,'cache browser downloaded a new object');
  const after = await page.evaluate(()=>window.fixtureMedia.mediaCache.list());
  strictEqual(JSON.stringify(before),JSON.stringify(after),'inspection changed age or ownership');
  await page.getByRole('button',{name:'筛选缓存来源'}).click();
  await page.locator('[data-choice-value="chat"]').click();
  await page.getByText('暂无缓存内容',{exact:true}).waitFor();
  strictEqual(await rows.count(),0);
  await page.getByRole('button',{name:'筛选缓存来源'}).click();
  await page.locator('[data-choice-value="pack"]').click();
  await rows.first().waitFor();
  assert(await rows.first().evaluate(node=>node.scrollWidth<=node.clientWidth),'narrow pack card overflow');
},{viewport:{width:320,height:780}});

for (const worker of [true,false]) check('sticker pack cache keeps concurrent grids inside the scope and clear barriers '
  +(worker?'in a worker':'without workers'),async page=>{
  await openHost(page,'/media-cache');
  const key = Buffer.alloc(32,15).toString('base64');
  const records = await Promise.all(Array.from({length:80},async (_,i)=>{
    const sticker_id='pack-'+i.toString(16).padStart(64,'0');
    const object_key='packs/'+sticker_id.slice(5)+'/preview.enc';
    const {envelope,sha256}=await encryptImageVariant(key,object_key,new Uint8Array(2971).fill(i).buffer);
    return {ticket:{sticker_id,key,object_key,sha256,size:envelope.size,variant:'preview',mime:'image/webp',direct_url:null},
      data:Buffer.from(await envelope.arrayBuffer()).toString('base64')};
  }));
  const stats=await page.evaluate(async ({records,worker})=>{
    const {api,mediaCache:cache}=window.fixtureMedia;
    const jobs = {read:0,touch:0,put:0};
    const original = window.Worker;
    const send = original.prototype.postMessage;
    if (!worker) window.Worker = undefined;
    else original.prototype.postMessage = function(message,...args) {
      const batch = message?.batch;
      if (batch && Object.hasOwn(jobs,batch.type)) {
        jobs[batch.type]++;
        if (batch.type==='put' && batch.entries.some(entry=>'item' in entry)) throw Error('unfiltered cache write');
      }
      return send.call(this,message,...args);
    };
    await cache.activateScope('pack-device');
    const inputs=records.map(({ticket,data},index)=>{
      const mediaId='sticker/'+ticket.sticker_id;
      const input={mediaId,source:mediaId,variant:ticket.variant,digest:ticket.sha256};
      const blob=new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))]);
      return {input,blob,index,ticket};
    });
    const scans=IDBIndex.prototype.getAll;
    let scansAtWrite=0;
    const transactions = {};
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function(...args){
      const start = performance.now();
      const tx = transaction.apply(this,args);
      const name = tx.mode+'/'+Array.from(tx.objectStoreNames).join(',');
      const group = transactions[name] ??= {count:0,ms:0};
      group.count++;
      tx.addEventListener('complete',()=>{group.ms+=Math.round(performance.now()-start);});
      return tx;
    };
    IDBIndex.prototype.getAll=function(...args) {
      if (this.name==='scope' && this.objectStore.name==='records') scansAtWrite++;
      return scans.apply(this,args);
    };
    const run=async fn=>{
      const start=performance.now();
      for(let i=0;i<inputs.length;i+=8) await Promise.all(inputs.slice(i,i+8).map(fn));
      return Math.round(performance.now()-start);
    };
    const write=async ({input,blob})=>{
      if (!await cache.write(input,blob)) throw Error('pack write');
    };
    const writeMs=await run(write);
    IDBIndex.prototype.getAll=scans;
    const readMs=await run(async ({input,blob})=>{
      const hit=await cache.read(input,undefined,true);
      if (!hit || hit.size!==blob.size || await hit.text()!==await blob.text()) throw Error('wrong cache entry');
    });
    const snapshots=()=>jobs.read+(transactions['readonly/keys,payloads,records']?.count ?? 0);
    const reads=snapshots();
    const device=new Uint8Array(256);
    const {signal}=new AbortController();
    const openMs=await run(async ({ticket,index})=>{
      const hit=await api.sticker(ticket.sticker_id,ticket.variant,device,signal,undefined,undefined,false,ticket);
      if (hit.size!==2971 || new Uint8Array(await hit.arrayBuffer()).some(value=>value!==index)) throw Error('wrong pack bytes');
    });
    const ticketReads=snapshots()-reads;
    window.Worker=original;
    original.prototype.postMessage=send;
    IDBDatabase.prototype.transaction=transaction;
    const tail=inputs.slice(-8).map(write);
    const change=cache.activateScope('next-device');
    const after=inputs.slice(-8).map(({input})=>cache.read(input,undefined,true));
    await Promise.all([...tail,change]);
    if ((await Promise.all(after)).some(Boolean)) throw Error('pack crossed scope');
    return {writeMs,readMs,openMs,scansAtWrite,reads,ticketReads,transactions,jobs};
  },{records,worker});
  console.log('pack cache 80',stats);
  if (worker) {
    deepStrictEqual(stats.jobs,{read:20,touch:20,put:10});
    assert(!stats.transactions['readonly/keys,payloads,records'] && !stats.transactions['readwrite/payloads,records']
      && !stats.transactions['readwrite/records'],'cache worker fell back to page transactions');
  }
  assert(stats.scansAtWrite>0 && stats.scansAtWrite<=10,'redundant per-object cache scans');
  assert(stats.ticketReads===10,'opening a granted batch split its encrypted cache window');
  assert(stats.reads===10,
    'scope key, records and payloads must share the same read transaction per window');
  assert(stats.transactions['readonly/keys']?.count===10,'unexpected independent key lookups on read');
});

check('sticker library paints the cached outline before validation and reuses a verified preview across reloads', async page => {
  await openHost(page,'/media-cache');
  const device = Buffer.alloc(256,5);
  const packet = payload => sealMessage(device,encodePlaintext({salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},
    Buffer.from(JSON.stringify(payload))),'server-to-client').toString('base64');
  const revision = 'b'.repeat(64);
  const stickers = [{id:'item',kind:'image',width:16,height:16,bytes:60,mime:'image/webp',outline:'Q'.repeat(96)}];
  const objectKey = 'stickers/fixture/preview.enc';
  const key = Buffer.alloc(32,7).toString('base64');
  const pixel = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
  const {envelope,sha256} = await encryptImageVariant(key,objectKey,Uint8Array.from(pixel).buffer);
  const bytes = Buffer.from(await envelope.arrayBuffer());
  const versions=[];
  let tickets=0, reads=0, hold, release;
  const pause = () => { hold = new Promise(resolve=>{release=resolve;}); };
  await page.route('**/stickers',async route=>{
    const known=route.request().headers()['x-closechat-stickers'];
    versions.push(known);
    await hold;
    const result=versions.length>2 ? {base:revision,revision:'c'.repeat(64),added:[],order:[]} :
      known ? {revision,unchanged:true} : {revision,stickers};
    await route.fulfill({json:{data:{packet:packet(result)}}});
  });
  await page.route('**/stickers/item/preview/ticket',async route=>{
    tickets++;
    await hold;
    await route.fulfill({json:{data:{ciphertext:packet({sticker_id:'item',key,object_key:objectKey,
      variant:'preview',sha256,size:bytes.length,direct_url:'https://fixture.test/sticker-object'})}}});
  });
  await page.route('**/sticker-object',route=>{
    reads++;
    return route.fulfill({contentType:'application/octet-stream',body:bytes});
  });
  const open = async () => {
    await page.waitForFunction(()=>!!window.fixtureMedia);
    await page.evaluate(()=>window.fixtureMedia.openLibrary());
  };
  const preview = page.locator('[data-library-grid] img');
  pause();
  try {
    await open();
    await page.getByRole('status',{name:'正在加载表情'}).locator('[role=progressbar]').waitFor();
    release();
    await preview.waitFor();
    await page.evaluate(()=>window.go('/media-cache'));
    await page.locator('[data-sticker-panel]').waitFor({state:'detached'});
    await page.evaluate(()=>window.go('/library'));
    await preview.waitFor();
    assert(versions.length===1,'a warm open fetched the directory');
    await page.goto('https://fixture.test/media-cache');
    pause();
    await open();
    await page.locator('[data-sticker-outline=alpha]').waitFor();
    assert(!await page.getByRole('status',{name:'正在加载表情'}).count(),'lost warm layout while validating');
    release();
    await preview.waitFor();
    assert(versions.length===2 && versions[1]===revision && tickets===2 && reads===1,
      'unexpected directory, ticket or bucket traffic '+JSON.stringify({versions:versions.length,tickets,reads}));
    await page.evaluate(()=>window.fixtureMedia.invalidateStickers());
    await page.getByText('还没有表情').waitFor();
    assert(await page.evaluate(async()=>!(await window.fixtureMedia.mediaCache.stats()).entries),'deleted object retained');
  } finally { release(); }
});

for (const mobile of [false,true]) check('cache route fades in the application shell '+(mobile?'touch':'desktop'), async page => {
  await openHost(page,'/settings/data');
  const pictures = page.getByRole('link',{name:/查看缓存内容/});
  const groups = page.getByRole('link',{name:/按会话管理/});
  const back = page.getByRole('navigation',{name:'页面层级'}).getByRole('link',{name:'本地缓存'});
  const press = locator => mobile ? locator.tap() : locator.click();
  await pictures.waitFor();
  await page.evaluate(() => {
    const surface = document.querySelector('[data-settings-body]').closest('[data-route-state]');
    const sidebar = document.querySelector('[data-settings-split]');
    const trace = [];
    const observer = new MutationObserver(() => {
      const animation = surface.getAnimations()[0];
      const frames = animation?.effect?.getKeyframes() ?? [];
      trace.push({
        state:surface.dataset.routeState, inert:surface.inert, duration:animation?.effect?.getTiming().duration,
        from:Number(frames[0]?.opacity), to:Number(frames.at(-1)?.opacity), text:surface.textContent,
      });
      if (surface.inert && window.backOnFade) {
        window.backOnFade = false;
        history.back();
      }
    });
    observer.observe(surface, {attributes:true, attributeFilter:['data-route-state']});
    window.routeSample = () => ({
      trace:trace.splice(0), connected:sidebar.isConnected && surface.isConnected &&
        document.querySelector('[data-settings-body]').closest('[data-route-state]')===surface,
    });
  });
  const settled = () => page.waitForFunction(() => {
    const surface = document.querySelector('[data-settings-body]')?.closest('[data-route-state]');
    return surface && !surface.inert && !surface.getAnimations().length && getComputedStyle(surface).opacity==='1';
  });
  const transition = async (trigger, target, from, to) => {
    await press(trigger);
    await target.waitFor();
    await settled();
    const {trace,connected} = await page.evaluate(()=>window.routeSample());
    const [exit, enter] = trace;
    assert(connected && trace.length===2 && exit.state==='leaving' && exit.inert && exit.text.includes(from) &&
      exit.from===1 && exit.to===0 && enter.state==='current' && !enter.inert && enter.text.includes(to) &&
      enter.from===0 && enter.to===1 &&
      exit.duration===200 && enter.duration===200, 'lost serial settings fade '+JSON.stringify({from,to,connected,trace}));
  };
  await transition(groups, back, '按会话管理','聊天记录缓存');
  await transition(back, pictures, '聊天记录缓存','本地缓存');
  await transition(pictures, back, '查看缓存内容','缓存内容');
  const body = await page.locator('[data-settings-body]').elementHandle();
  await page.evaluate(()=>window.dispatchEvent(new Event('closechat:invalidate')));
  await page.waitForFunction(previous=>!previous.isConnected,body);
  await back.waitFor();
  const reset = await page.evaluate(()=>window.routeSample());
  assert(reset.connected && !reset.trace.length,'permission change replaced the settings shell');
  await transition(back, pictures, '缓存内容','本地缓存');
  const help = page.locator('[data-settings-group="缓存与云空间"]');
  assert((await help.innerText()).includes('清理本地缓存不会减少云空间用量，也不会删除已经发送的消息。'),'missing cloud quota explanation');
  await page.evaluate(()=>{ window.backOnFade = true; });
  await press(pictures);
  await page.waitForFunction(()=>!window.backOnFade && location.pathname==='/settings/data');
  await settled();
  const interrupted = await page.evaluate(()=>window.routeSample());
  assert(interrupted.connected && interrupted.trace[0]?.inert && await pictures.isVisible() &&
    !await back.count(), 'back during exit stranded the cache route');
  await page.emulateMedia({reducedMotion:'reduce'});
  await press(pictures);
  await back.waitFor();
  await page.goBack();
  await pictures.waitFor();
  await settled();
  const reduced = await page.evaluate(()=>window.routeSample());
  assert(reduced.connected && !reduced.trace.some(row=>row.duration),'reduced motion still animates a cache page');
}, {reducedMotion:'no-preference', ...(mobile?{hasTouch:true,isMobile:true,viewport:{width:375,height:760}}:{})});

async function checkRecoveredStorage(page) {
  await page.getByRole('link', {name:/按会话管理/}).waitFor({timeout:5000});
  const valid = await page.evaluate(async () => {
    const cache = window.fixtureMedia.mediaCache;
    await cache.saveCatalog('fixture:device',{revision:'a'.repeat(64),stickers:[]});
    const input = {source:'fixture',mediaId:'restored',variant:'preview',digest:'1'.repeat(64)};
    const saved = await cache.write(input, new Blob([new Uint8Array(33).fill(1)]));
    const image = await cache.read(input);
    return saved && image?.size === 33 && (await cache.snapshotTotal()).entries === 1 &&
      (await cache.readCatalog('fixture:device'))?.revision === 'a'.repeat(64);
  });
  assert(valid, 'Retry rendered a healthy overview but did not restore encrypted reads and writes');
}

check('cache recovery after another tab blocks an upgrade', async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  const other = await page.context().newPage();
  try {
    await other.route('**/*',route=>route.fulfill({contentType:'text/html',body:'<!doctype html>'}));
    await other.goto('https://fixture.test/old');
    await other.evaluate(() => new Promise((resolve,reject) => {
      const opening = indexedDB.open('closechat-media-cache',3);
      opening.onupgradeneeded = () => {
        const db = opening.result;
        db.createObjectStore('keys');
        db.createObjectStore('payloads');
        const records = db.createObjectStore('records',{keyPath:'key'});
        records.createIndex('scope','scope');
        records.createIndex('envelope',['scope','variant','digest']);
      };
      opening.onsuccess = () => { window.oldConnection = opening.result; resolve(); };
      opening.onerror = () => reject(opening.error);
    }));
    await page.evaluate(async () => {
      const open = IDBFactory.prototype.open;
      window.opens = 0;
      IDBFactory.prototype.open = function(...args) {
        if(args[0]==='closechat-media-cache') window.opens++;
        return open.apply(this,args);
      };
      await window.fixtureMedia.mediaCache.activateScope('fixture:device','generation');
      window.go('/settings/data');
    });
    const retry = page.getByRole('button',{name:'重试'});
    await retry.waitFor({timeout:5000});
    const message = await page.locator('[data-settings-body]').innerText();
    await retry.click();
    await retry.waitFor({timeout:5000});
    await other.evaluate(()=>window.oldConnection.close());
    await checkRecoveredStorage(page);
    assert(message.includes('其他标签') && !message.includes('0 B'), 'missing upgrade guidance '+message);
    assert(await page.evaluate(()=>window.opens===1),'blocked retries queued more opens');
  } finally { await other.close(); }
});

check('cache recovery after site storage becomes available without reloading', async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  await page.evaluate(async () => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function(...args) {
      if(args[0]==='closechat-media-cache') throw new DOMException('fixture-private-detail','SecurityError');
      return open.apply(this,args);
    };
    window.restoreStorage = () => { IDBFactory.prototype.open = open; };
    await window.fixtureMedia.mediaCache.activateScope('fixture:device','generation');
    window.go('/settings/data');
  });
  const retry = page.getByRole('button',{name:'重试'});
  await retry.waitFor({timeout:5000});
  const message = await page.locator('[data-settings-body]').innerText();
  await page.evaluate(()=>window.restoreStorage());
  await retry.click();
  await checkRecoveredStorage(page);
  assert(message.includes('站点数据') && !message.includes('fixture-private-detail'),'unsafe or missing permission guidance');
});

check('cache recovery retries an aborted upgrade and preserves an independently readable card', async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  await page.evaluate(async () => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function(...args) {
      const req = open.apply(this,args);
      if (args[0]==='closechat-media-cache') req.addEventListener('upgradeneeded',()=>req.transaction.abort());
      return req;
    };
    window.restoreStorage = () => { IDBFactory.prototype.open = open; };
    await window.fixtureMedia.mediaCache.activateScope('fixture:device','generation');
    window.go('/settings/data');
  });
  const retry = page.getByRole('button',{name:'重试'});
  await retry.waitFor({timeout:5000});
  await page.evaluate(()=>window.restoreStorage());
  await retry.click();
  await checkRecoveredStorage(page);
  await page.evaluate(() => {
    const start = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function(...args) {
      if(args[0]==='snapshotUsage') throw new DOMException('private-detail','NotFoundError');
      return start.apply(this,args);
    };
    window.restoreStorage = () => { IDBDatabase.prototype.transaction = start; };
  });
  await page.getByRole('button',{name:'本地缓存操作'}).click();
  await page.getByRole('menuitem',{name:'刷新'}).click();
  await page.getByText(/缓存结构/).waitFor({timeout:5000});
  const image = page.locator('[data-settings-group="加密图片缓存"]');
  const history = page.locator('[data-settings-group="聊天记录缓存"]');
  assert(await image.getByRole('link').isVisible() && !(await image.innerText()).includes('已用 0 B') &&
    !/已用|private-detail/.test(await history.innerText()),'failed history suppressed valid images or showed fake stats');
  await page.evaluate(()=>window.restoreStorage());
  await retry.click();
  await history.getByRole('link').waitFor({timeout:5000});
  assert((await history.innerText()).includes('已用') && !(await history.innerText()).includes('已用 0 B'),'lost catalog after retry');
});

check('cache recovery releases a stale connection and respects newer databases', async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  await page.evaluate(async () => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function(...args) {
      const req = open.apply(this,args);
      req.addEventListener('success',()=>{ window.cacheDb=req.result; });
      return req;
    };
    const cache = window.fixtureMedia.mediaCache;
    await cache.activateScope('fixture:device','generation');
    window.cacheDb.close();
    window.cacheDb.dispatchEvent(new Event('close'));
    window.go('/settings/data');
  });
  await checkRecoveredStorage(page);
  await page.evaluate(async () => {
    window.go('/media-cache');
    await new Promise((resolve,reject) => {
      const opening = indexedDB.open('closechat-media-cache',window.cacheDb.version+1);
      opening.onblocked = () => reject(new Error('active connection blocked the next version'));
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => { opening.result.close(); resolve(); };
    });
    window.go('/settings/data');
  });
  await page.getByText(/较新版本/).waitFor({timeout:5000});
  const entries = await page.evaluate(()=>new Promise((resolve,reject)=>{
    const opening = indexedDB.open('closechat-media-cache');
    opening.onsuccess = () => {
      const count = opening.result.transaction('payloads').objectStore('payloads').count();
      count.onsuccess = () => resolve(count.result);
      count.onerror = () => reject(count.error);
      opening.result.close();
    };
  }));
  assert(entries===2,'older client modified newer data');
});

check('history cache authenticates candidate rows, handles damage and clears a single conversation', async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  const result = await page.evaluate(async () => {
    const {api, mediaCache:cache} = window.fixtureMedia;
    const scope = 'fixture:device';
    await cache.activateScope(scope, 'generation');
    const row = n => ({seq:n, sender:'sender',at:10+n,ciphertext:'opaque-'+n,cache_tag:String(n).repeat(43)});
    await cache.saveHistory('alpha','generation',[row(1),row(2)]);
    await cache.saveHistory('beta','generation',[row(1)]);
    await cache.saveCatalog(scope,{revision:'a'.repeat(64),stickers:[{id:'catalog-private-id',outline:'private-outline'}]});
    const catalog = await cache.readCatalog(scope);
    const total = await cache.snapshotTotal();
    const image = await cache.write({mediaId:'sticker/item',source:'fixture',variant:'preview',digest:'1'.repeat(64)},
      new Blob([new Uint8Array(33).fill(1)]));
    if (!image || (await cache.clearOlderThan(0,'images')) !== 1 || (await cache.snapshotTotal()).bytes !== total.bytes) {
      throw Error('image-only cleanup failed or removed snapshot data');
    }
    const other = await cache.historyCandidates('alpha','different-key',{});
    const req = task => new Promise((resolve,reject) => {
      task.onsuccess=()=>resolve(task.result); task.onerror=()=>reject(task.error);
    });
    const db = await req(indexedDB.open('closechat-media-cache'));
    const meta = await req(db.transaction('snapshots').objectStore('snapshots').getAll());
    const hints = [];
    window.fetch = async (url,opts) => {
      const hint = opts.headers.get('x-closechat-history');
      hints.push(hint);
      const data = hint.includes(row(2).cache_tag) ? {reuse:[{seq:2,tag:row(2).cache_tag}],messages:[row(3)]}
        : {messages:[row(2),row(3)]};
      return Response.json({data});
    };
    const read = async () => (await api.history('alpha',{},undefined,'generation')).messages.map(m=>m.ciphertext).join();
    const first = await read();
    const candidates = await cache.historyCandidates('alpha','generation',{before_seq:3});
    const key = candidates.find(r=>r.seq===2).key;
    await req(db.transaction('payloads','readwrite').objectStore('payloads').delete(key));
    const recovered = await read();
    const usage = await cache.snapshotUsage();
    await cache.clearHistory(candidates[0].group);
    const left = await cache.snapshotUsage();
    if ((await cache.historyCandidates('alpha','generation',{})).length ||
        (await cache.snapshotTotal()).bytes !== left.catalog + left.groups[0].bytes) throw Error('group range mismatch');
    await cache.revoke('beta',[1]);
    const revoked = await cache.snapshotUsage();
    await cache.activateScope('other:device','generation');
    const switched = await cache.snapshotUsage();
    db.close();
    return {catalog,other,meta,first,recovered,hints,usage,left,revoked,switched};
  });
  assert(result.catalog.stickers[0].outline==='private-outline' && !result.other.length,'catalog or key scope');
  assert(!/alpha|beta|opaque|sender|private/.test(JSON.stringify(result.meta)), 'plaintext in snapshot index');
  assert(result.first==='opaque-2,opaque-3' && result.first===result.recovered && result.hints.length===3 &&
    result.hints[2]==='v1','history merge, authorization or recovery');
  assert(result.usage.groups.length===2 && result.usage.groups[0].entries===3 && result.usage.groups[0].bytes>0 &&
    result.left.groups.length===1 && !result.revoked.groups.length && result.revoked.catalog>0 && !result.switched.catalog,
    'cache scope and deletion');
});

check('history cache upgrades v4, retains more than 4096 rows and evicts by encrypted bytes', async page => {
  await openHost(page, '/media-cache');
  await page.waitForFunction(() => !!window.fixtureMedia);
  const data = await page.evaluate(async () => {
    const {mediaCache: cache, cacheSource} = window.fixtureMedia;
    const scope = 'fixture:v4', generation = 'generation';
    const group = await cacheSource('prior', 0);
    const tag = 'a'.repeat(43), key = JSON.stringify([scope, group, 1]);
    const secret = await crypto.subtle.generateKey({name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encode = value => new TextEncoder().encode(JSON.stringify(value));
    const row = seq => ({seq, cache_tag:tag, ciphertext:'original', at:20, sender:'fixture'});
    const additionalData = encode(['closechat.snapshot.v1',scope,group,1,generation,tag]);
    const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData}, secret, encode(row(1)));
    const bytes = iv.byteLength + ciphertext.byteLength;
    const req = r => new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const open = indexedDB.open('closechat-media-cache',4);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('keys').put(secret,scope);
      db.createObjectStore('payloads').put({iv,ciphertext}, key);
      const records = db.createObjectStore('records',{keyPath:'key'});
      records.createIndex('scope','scope');
      records.createIndex('envelope',['scope','variant','digest']);
      const snapshots = db.createObjectStore('snapshots',{keyPath:'key'});
      snapshots.createIndex('scope','scope');
      snapshots.createIndex('group',['scope','group']);
      snapshots.put({scope,group,seq:1,generation,tag,used:1,key,bytes});
      db.createObjectStore('snapshotUsage').put({entries:1,bytes},scope);
    };
    (await req(open)).close();
    await cache.activateScope(scope,generation);
    const migrated = (await cache.snapshotUsage()).groups[0];
    const restored = await cache.restoreHistory(await cache.historyCandidates('prior',generation,{}));
    for (let i=0; i<41; i++) {
      await cache.saveHistory('large',generation,Array.from({length:100},(_,j)=>row(i*100+j+1)));
    }
    const previous = await cache.snapshotTotal();
    const recent = await cache.historyCandidates('large',generation,{});
    const older = await cache.historyCandidates('large',generation,{before_seq:401});
    const newer = await cache.historyCandidates('large',generation,{after_seq:401});
    const around = await cache.historyCandidates('large',generation,{around_seq:365});
    await cache.saveHistory('large',generation,[row(401),row(401)]);
    const unchanged = await cache.snapshotTotal();
    await cache.revoke('large',[401,401]);
    const missing = await cache.historyCandidates('large',generation,{around_seq:401});
    // 只放大旧行的计量，避免 CI 实际分配数百 MiB。其余 4100 行都经过正式加密写入。
    const db = await req(indexedDB.open('closechat-media-cache'));
    const total = await cache.snapshotTotal();
    const limit = 320 * 1024 * 1024;
    const tx = db.transaction(['snapshots','snapshotUsage'],'readwrite');
    const inflated = limit - total.bytes + bytes;
    tx.objectStore('snapshots').put({scope,group,seq:1,generation,tag,used:1,key,bytes:inflated});
    tx.objectStore('snapshotUsage').put({...migrated,bytes:inflated},[scope,group]);
    await req(tx.objectStore('snapshotUsage').put({...total, bytes:limit},scope));
    await cache.saveHistory('large',generation,[row(1)]);
    const full = await cache.snapshotTotal();
    await cache.saveHistory('large',generation,[row(4101)]);
    const after = await cache.snapshotTotal();
    const groups = (await cache.snapshotUsage()).groups;
    const orphan = await req(db.transaction('payloads').objectStore('payloads').getKey(key));
    const aged = db.transaction('snapshots','readwrite').objectStore('snapshots');
    await req(aged.put({...recent[0], used:1}));
    const expired = await cache.clearOlderThan(7*86_400_000);
    const kept = await cache.snapshotTotal();
    const keptGroups = (await cache.snapshotUsage()).groups;
    if (expired !== 1 || kept.bytes !== after.bytes - recent[0].bytes || keptGroups[0]?.bytes !== kept.bytes ||
        await req(db.transaction('payloads').objectStore('payloads').getKey(recent[0].key))) throw Error('age scope accounting');
    db.close();
    await cache.clearAll();
    return {migrated,bytes,restored:restored[0]?.ciphertext,previous,unchanged,full,after,groups,orphan,
      windows:[recent.length,recent[0]?.seq,older[0]?.seq,newer[0]?.seq,around[0]?.seq,missing.some(r=>r.seq===401)],
      cleared:await cache.snapshotTotal(),remaining:(await cache.snapshotUsage()).groups.length};
  });
  assert(data.migrated?.bytes===data.bytes && data.migrated.lastAccessed===1 && data.restored==='original','v4 upgrade lost ciphertext');
  assert(data.previous.entries===4101 && data.unchanged.bytes===data.previous.bytes && data.unchanged.entries===4101,
    'row count or overwrite changed accounting');
  assert(data.windows.join() === '100,4100,400,402,365,false','wrong history windows '+data.windows);
  assert(data.full.bytes===320*1024*1024 && data.groups.length===1 && !data.orphan &&
    data.groups[0].entries===4100 && data.after.entries===4100 && data.after.bytes===data.groups[0].bytes &&
    data.after.bytes<320*1024*1024 && data.cleared.bytes===0 && !data.remaining, 'byte eviction/clear '+JSON.stringify(data));
});

check('history selection follows groups across pages, sorting and missing peers', async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  await page.evaluate(async () => {
    const {conversationsStore,mediaCache} = window.fixtureMedia;
    const names = ['小满','陈夏','林嘉言','苇岸','六月的晴天','Annie','阿良','星野','山茶花和柠檬树','Kiki','周屿','云帆'];
    conversationsStore.set({phase:'ready',error:'',conversations:Array.from({length:49},(_,id)=>({
      conversation_id:'demo'+id, peer_username:names[id]??'示例会话 '+(id+1),peer_avatar:null,
    }))});
    await mediaCache.activateScope('fixture:device','generation');
    for(let i=0;i<50;i++) await mediaCache.saveHistory('demo'+i,'generation',[
      {seq:1,sender:'fixture',at:10,ciphertext:'x'.repeat(Math.ceil(25500/(1+i*.28))),cache_tag:'a'.repeat(43)}]);
    await mediaCache.saveCatalog('fixture:device',{revision:'a'.repeat(64),stickers:[]});
    window.go('/settings/data');
  });
  await page.getByRole('link',{name:/按会话管理/}).click();
  const rows = page.locator('[data-history-usage]');
  await rows.first().getByRole('checkbox',{name:'选择 小满',exact:true}).waitFor();
  assert(await rows.count()===48,'history page bound');
  await page.getByRole('checkbox',{name:'全选会话'}).click();
  await page.getByRole('button',{name:'下一页'}).click();
  await page.getByText(/未列出的会话/).waitFor();
  assert(await rows.count()===2 && await rows.last().getByRole('checkbox').isChecked(),'not all pages selected');
  await rows.last().getByRole('checkbox').click();
  await page.getByRole('button',{name:'按大小升序'}).click();
  await rows.first().getByText(/未列出的会话/).waitFor();
  assert(!(await rows.first().getByRole('checkbox').isChecked()),'selection drifted after sort');
  await page.getByRole('button',{name:'会话缓存操作'}).click();
  await page.getByRole('menuitem',{name:'清理所选会话'}).click();
  await page.getByRole('dialog').getByText(/选中的 49 个会话/).waitFor();
  await page.getByRole('dialog').getByRole('button',{name:'清理',exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll('[data-history-usage]').length===1);
  const ok = await page.evaluate(async()=>{
    const {mediaCache} = window.fixtureMedia;
    const usage = await mediaCache.snapshotUsage();
    return usage.groups.length===1 && (await mediaCache.historyCandidates('demo49','generation',{})).length===1 &&
      (await mediaCache.snapshotTotal()).bytes===usage.groups[0].bytes+usage.catalog;
  });
  assert(ok,'wrong group or inconsistent total after cross-page cleanup');
});

for (const mobile of [false,true]) check('visible cache cleanup preserves history and respects age '+(mobile?'touch':'desktop'), async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  const before = await page.evaluate(async () => {
    const {mediaCache:cache} = window.fixtureMedia;
    const scope = 'fixture:device';
    await cache.activateScope(scope,'generation');
    await cache.saveHistory('private','generation',[{seq:1,sender:'fixture',at:10,ciphertext:'opaque',cache_tag:'x'.repeat(43)}]);
    await cache.saveCatalog(scope,{stickers:[],revision:'e'.repeat(64)});
    for (const [index,days] of [35,9,0].entries()) {
      const saved = await cache.write({mediaId:'sticker/age'+days,source:'fixture',
        variant:index===1?'preview':'original',digest:String(index).repeat(64)}, new Blob([new Uint8Array(33).fill(1)]));
      if (!saved) throw Error('missing image fixture');
    }
    const request = indexedDB.open('closechat-media-cache');
    const db = await new Promise((resolve,reject)=>{
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
    const tx = db.transaction('records','readwrite');
    const cursor = tx.objectStore('records').openCursor();
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      const days = Number(row.value.mediaId.slice('sticker/age'.length));
      row.update({...row.value,lastAccessed:Date.now()-days*86400000});
      row.continue();
    };
    await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});
    db.close();
    const snapshots = await cache.snapshotTotal();
    window.go('/settings/data');
    return snapshots;
  });
  const press = locator => mobile ? locator.tap() : locator.click();
  const global = page.getByRole('button',{name:'本地缓存操作',exact:true});
  await global.filter({hasText:'清理缓存'}).waitFor();
  await press(page.getByRole('link',{name:/查看缓存内容/}));
  const card = page.locator('[data-settings-group="加密图片缓存"]');
  const ranges = card.getByRole('button',{name:'清理范围',exact:true});
  await card.getByText(/共 3 项/).waitFor();
  strictEqual(await page.locator('[data-cache-kind="personal"]').count(),3);
  assert((await ranges.innerText()).includes('清理范围') &&
    await card.evaluate(el=>el.scrollWidth<=el.clientWidth), 'missing range control or horizontal overflow');
  const dialog = page.getByRole('dialog');
  for (const [days,action,left] of [[0,'取消',3],[30,'清理',2],[7,'清理',1],[0,'清理',0]]) {
    if (mobile) await ranges.tap();
    else await ranges.press('Enter');
    const name = days ? '清理 '+days+' 天未使用的缓存' : '清理全部图片缓存';
    await press(page.getByRole('menuitem',{name,exact:true}));
    await dialog.getByText(/聊天记录缓存会保留/).waitFor();
    await press(dialog.getByRole('button',{name:action,exact:true}));
    await dialog.waitFor({state:'hidden'});
    await card.getByText(new RegExp('共 '+left+' 项')).waitFor();
    const after = await page.evaluate(async () => {
      const cache=window.fixtureMedia.mediaCache;
      return {images:(await cache.stats()).entries,snapshots:await cache.snapshotTotal()};
    });
    assert(after.images===left && JSON.stringify(after.snapshots)===JSON.stringify(before),
      'cleanup changed the wrong records '+JSON.stringify(after));
  }
  assert(await ranges.isDisabled(),'empty image cleanup still enabled');
},mobile ? {...phone,viewport:{width:320,height:720}} : {});

for (const mobile of [false,true]) check('history management with avatars, ordering and confirmed selection '+(mobile?'touch':'desktop'), async page => {
  await openHost(page,'/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  const bytes = await page.evaluate(async () => {
    const {mediaCache:cache,conversationsStore} = window.fixtureMedia;
    const scope='fixture:device';
    await cache.activateScope(scope,'generation');
    conversationsStore.set({phase:'ready',error:'',conversations:['Alpha','Beta','VeryLongDisplayName'.repeat(5)].map((name,i)=>({
      conversation_id:'chat'+i, peer_username:name, peer_avatar:null,
    }))});
    for (const [i,n] of [240,10,80].entries()) {
      await cache.saveHistory('chat'+i,'generation',[{seq:1,sender:'fixture',at:10,ciphertext:'x'.repeat(n),cache_tag:'a'.repeat(43)}]);
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    await cache.saveCatalog(scope,{stickers:[],revision:'f'.repeat(64)});
    const total = await cache.snapshotTotal();
    window.go('/settings/data');
    return total.bytes;
  });
  const press = async locator => mobile ? locator.tap() : locator.click();
  const home = page.locator('[data-settings-group="聊天记录缓存"]');
  await home.waitFor();
  const body = page.locator('[data-settings-body]');
  const text = await home.innerText();
  assert(text.includes((bytes<1024?bytes+' B':(bytes/1024).toFixed(1)+' KiB')+' / 320 MiB') &&
    !/表情目录|·|清理/.test(text) && !(await home.locator('[data-history-usage]').count()), 'wrong cache overview '+text);
  await press(home.getByRole('link'));
  const rows = page.locator('[data-history-usage]');
  const button = name => page.getByRole('button',{name,exact:true});
  const menu = name => page.getByRole('menuitem',{name,exact:true});
  const first = async name => rows.first().getByText(name,{exact:true}).waitFor();
  await first('Alpha');
  assert(await rows.locator('.fui-Avatar').count()===3 && !await button('清理').count() &&
    await body.evaluate(el=>el.scrollWidth<=el.clientWidth), 'missing avatars, exposed actions or overflow');
  await press(button('按大小升序'));
  await first('Beta');
  await press(button('按时间降序'));
  await rows.first().getByText(/VeryLongDisplayName/).waitFor();
  await press(button('按时间升序'));
  await first('Alpha');
  await press(button('Alpha 的缓存操作'));
  await press(menu('清理此会话'));
  await press(page.getByRole('dialog').getByRole('button',{name:'取消'}));
  await page.getByRole('dialog').waitFor({state:'hidden'});
  assert(await rows.count()===3,'cancel removed data');
  await press(page.getByRole('checkbox',{name:'全选会话'}));
  await press(page.getByRole('checkbox',{name:'选择 Beta'}));
  await press(button('会话缓存操作'));
  await press(menu('清理所选会话'));
  await page.getByRole('dialog').getByText(/选中的 2 个会话/).waitFor();
  await press(page.getByRole('dialog').getByRole('button',{name:'清理',exact:true}));
  await first('Beta');
  const result = await page.evaluate(async()=>window.fixtureMedia.mediaCache.snapshotUsage());
  assert(await rows.count()===1 && result.groups.length===1 && result.catalog>0,'batch clear crossed scope');
  await press(page.getByRole('navigation',{name:'页面层级'}).getByRole('link',{name:'本地缓存'}));
  await home.waitFor();
  await press(button('本地缓存操作'));
  await press(menu('清理全部本地缓存'));
  await press(page.getByRole('dialog').getByRole('button',{name:'清理',exact:true}));
  await home.getByText(/已用 0 B/).waitFor();
  assert(await page.evaluate(async()=>!(await window.fixtureMedia.mediaCache.snapshotTotal()).entries),'total retained after clear');
},mobile ? {...phone,viewport:{width:320,height:720}} : {});

check('WebP fallback encrypts decodable variants for untyped photos and animated stickers', async page => {
  await openHost(page, '/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  const results = await page.evaluate(async () => {
    const { api, prepareAndUploadImage, prepareAndUploadSticker } = window.fixtureMedia;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 320;
    const context = canvas.getContext('2d');
    context.fillStyle = '#4e90ee';
    context.fillRect(0,0,640,320);
    const photo = async type => new Blob([await (await new Promise(done => canvas.toBlob(done,type))).arrayBuffer()]);
    const jpeg = await photo('image/jpeg'), png = await photo('image/png');
    const frame = '2c0000000001000100000202440100';
    const gif = new Blob([Uint8Array.from(('47494638396101000100800000000000ffffff'+frame+frame+'3b')
      .match(/../g),hex=>parseInt(hex,16))],{type:'image/gif'});
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const key = await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['decrypt']);
    const results = [];
    const init = request => {
      const uploads = {};
      for (const variant of ['original','preview']) uploads[variant] = {url:variant,size:request[variant].size};
      return {uploads,key:btoa(String.fromCharCode(...raw)),key_prefix:'uploads/test',mode:'local',media_id:'photo',sticker_id:'sticker'};
    };
    api.initImage = (_,request)=>init(request);
    api.initSticker = init;
    api.completeImage = api.completeSticker = id=>({id});
    api.putImageBytes = async (variant,blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const plain = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(1,13),
        additionalData:new Uint8Array([1,...new TextEncoder().encode('uploads/test/'+variant+'.enc')])},
        key,new Uint8Array([...bytes.slice(29),...bytes.slice(13,29)]));
      const header = String.fromCharCode(...new Uint8Array(plain,0,12));
      const type = header.startsWith('GIF') ? 'gif' : header.startsWith('RIFF') && header.endsWith('WEBP') ? 'webp' : 'unknown';
      const img = new Image();
      img.src = URL.createObjectURL(new Blob([plain],{type:'image/'+type}));
      try {
        await img.decode();
        results.push([variant,type,img.naturalWidth,img.naturalHeight].join('/'));
      } finally { URL.revokeObjectURL(img.src); }
    };
    const send = file=>prepareAndUploadImage(x=>x,'chat',file,new AbortController().signal);
    if (typeof OffscreenCanvas === 'function') {
      OffscreenCanvas.prototype.convertToBlob = async () => { throw Error('unsupported'); };
    }
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function(done) { original.call(this,done,'image/png'); };
    await send(jpeg);
    Object.defineProperty(window,'OffscreenCanvas',{value:undefined,configurable:true});
    Object.defineProperty(window,'createImageBitmap',{value:undefined,configurable:true});
    await send(png);
    HTMLCanvasElement.prototype.toBlob = done=>done(null);
    await prepareAndUploadSticker(x=>x,gif);
    const count = results.length;
    Object.defineProperty(window,'Worker',{value:undefined,configurable:true});
    const code = await send(png).then(()=>'unexpected success',error=>error.message);
    if (code !== 'image_webp_unavailable' || count !== results.length) throw Error('unsafe export '+code);
    return results.sort();
  });
  assert(results.join() === ['original/webp/640/320','preview/webp/512/256','original/webp/640/320',
    'preview/webp/512/256','original/gif/1/1','preview/webp/1/1'].sort().join(), JSON.stringify(results));
});

for (const version of [2,3]) check('WebP media cache upgrades version '+version+' without dropping the original encrypted payload', async page => {
  await openHost(page, '/media-cache');
  await page.waitForFunction(()=>!!window.fixtureMedia);
  const result = await page.evaluate(async version => {
    const scope = 'fixture:upgrade', variant = 'preview', digest = '1'.repeat(64);
    const mediaId = 'old', key = [scope,mediaId,variant].join(String.fromCharCode(0));
    const secret = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = new TextEncoder().encode(JSON.stringify(['closechat.media-cache.v1',scope,mediaId,variant,digest]));
    const envelope = new Uint8Array(33).fill(1);
    const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData},secret,envelope);
    await new Promise((resolve,reject)=>{
      const opening = indexedDB.open('closechat-media-cache',version);
      opening.onupgradeneeded = ()=>{
        const db = opening.result;
        db.createObjectStore('keys').put(secret,scope);
        db.createObjectStore('payloads').put({iv,ciphertext},key);
        const records = db.createObjectStore('records',{keyPath:'key'});
        records.createIndex('scope','scope');
        if (version === 3) records.createIndex('envelope',['scope','variant','digest']);
        records.put({key,scope,mediaId,variant,digest,source:'prior',bytes:4,storedBytes:61,createdAt:1,lastAccessed:1});
      };
      opening.onsuccess = ()=>{opening.result.close();resolve();};
      opening.onerror = ()=>reject(opening.error);
    });
    const {mediaCache} = window.fixtureMedia;
    await mediaCache.activateScope(scope);
    const hit = await mediaCache.read({mediaId:'new',source:'current',variant,digest},undefined,true);
    await mediaCache.saveCatalog(scope,{revision:'a'.repeat(64),stickers:[]});
    return {size:hit?.size,entries:(await mediaCache.stats()).entries, catalog:(await mediaCache.snapshotUsage()).catalog};
  }, version);
  assert(result.size===33 && result.entries===1 && result.catalog>0,'v'+version+' envelope upgrade '+JSON.stringify(result));
});

for (const large of [true,false]) check(large
  ? 'one large GIF download unlocks visible aliases and separately sealed library art'
  : 'small GIF library first shares encrypted originals and downloads again only after cleanup', async page => {
  await openHost(page, '/media-cache');
  const packet = data => sealMessage(Buffer.alloc(256,5), encodePlaintext(
    {salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0}, Buffer.from(JSON.stringify(data))), 'server-to-client').toString('base64');
  const width = large ? 960 : 96;
  const gif = await sharp(randomBytes(width*width*6), {raw:{width,height:width*2,pageHeight:width,channels:3}})
    .gif({delay:[100,140],loop:0,effort:1,dither:0}).toBuffer();
  assert((gif.length>1572864)===large,'unexpected multi-frame GIF size');
  const item = {kind:'image',mime:'image/gif',bytes:gif.length,width,height:width};
  const pixel = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
  const objects = new Map();
  for (const name of ['preview','message','library','different']) {
    const key = randomBytes(32).toString('base64');
    const object_key = name + '.enc';
    const data = name==='preview' ? pixel : Buffer.from(gif);
    if (name==='different') data[13] ^= 1;
    const {envelope,sha256} = await encryptImageVariant(key,object_key,Uint8Array.from(data).buffer);
    objects.set(name,{key,object_key,sha256,size:envelope.size,body:Buffer.from(await envelope.arrayBuffer())});
  }
  const tickets = [], downloads = [];
  let denySource = false;
  await page.route('**/stickers',route=>route.fulfill({json:{data:{packet:packet({
    revision:'c'.repeat(64),stickers:[{...item,id:'library'},{...item,id:'different'}]})}}}));
  await page.route(/\/(media|stickers)\/[^/]+\/(original|preview)\/ticket$/,async route=>{
    const [kind,id,variant] = new URL(route.request().url()).pathname.split('/').slice(-4);
    const original = variant==='original';
    if (original) tickets.push(id);
    if (original && (id==='denied' || (denySource && kind==='media'))) {
      return route.fulfill({status:404,json:{code:'not_found',message:'unavailable'}});
    }
    const name = !original ? 'preview' : kind==='media' ? 'message' : id;
    const {body,...object} = objects.get(name);
    const ticket = { ...object, variant, mime:original?'image/gif':'image/webp',
      ...(original?{gif_tag:(id==='different'?'b':'a').repeat(64)}:{}),
      ...(kind==='media'?{media_id:id,source:{conversation:'fixture',seq:id==='first'?1:2}}:{sticker_id:id}),
      direct_url:'https://fixture.test/gif-bucket/'+name };
    await route.fulfill({json:{data:{ciphertext:packet(ticket)}}});
  });
  await page.route('**/gif-bucket/*',route=>{
    const name = route.request().url().split('/').at(-1);
    if (name!=='preview') downloads.push(name);
    return route.fulfill({contentType:'application/octet-stream',body:objects.get(name).body});
  });
  await page.route(/\/(media|stickers)\/[^/]+\/original$/,route=>{
    downloads.push('relay');
    return route.fulfill({status:404});
  });
  const mount = async ids => {
    await page.waitForFunction(()=>!!window.fixtureMedia);
    await page.evaluate(({ids,item})=>{
      window.fixtureMedia.frames=ids.map(id=>({...item,id,...(id==='first'?{}:{presentation:'sticker'})}));
      return window.fixtureMedia.openLibrary();
    },{ids,item});
  };
  const frame = id => page.locator('[data-media-preview="'+id+'"]');
  const tile = page.locator('[data-library-grid] img');
  const playing = async id => frame(id).locator('[data-gif="playing"]').waitFor({timeout:6000});
  const libraryPlaying = async () => {
    await page.waitForFunction(({width,large})=>{
      const [first,other]=document.querySelectorAll('[data-library-grid] img');
      return first?.naturalWidth===width && other?.naturalWidth===(large ? 1 : width);
    },{width,large},{timeout:6000});
    const types = await tile.evaluateAll(images=>Promise.all(images.map(async img=>(await (await fetch(img.src)).blob()).type)));
    assert(types.join()===(large?'image/gif,image/webp':'image/gif,image/gif'),'wrong library variants '+types);
  };
  if (!large) {
    await mount([]);
    await libraryPlaying();
    const reopen = async clear => {
      await page.evaluate(()=>window.go('/media-cache'));
      await tile.first().waitFor({state:'detached'});
      if (clear) {
        const count = await page.evaluate(async()=>{
          const cache=window.fixtureMedia.mediaCache;
          await cache.clearOlderThan(0,'images');
          return (await cache.stats()).entries;
        });
        assert(count===0,'images remained after cleanup');
      }
      await page.evaluate(item=>{
        window.fixtureMedia.frames=[{...item,id:'fresh'}];
        window.go('/library');
      },item);
      await playing('fresh');
      await libraryPlaying();
      return page.evaluate(async bytes=>(await window.fixtureMedia.mediaCache.originalCandidates(bytes)).map(row=>row.mediaId),item.bytes);
    };
    const warm=await reopen(false);
    assert(warm.length===2 && warm.includes('sticker/library') && warm.includes('sticker/different') &&
      downloads.length===2 && !downloads.includes('message'),'library original duplicated '+JSON.stringify({warm,downloads}));
    const cold=await reopen(true);
    assert(cold.length===2 && downloads.length===4 && downloads.filter(name=>name==='different').length===2,
      'wrong number of originals after clearing and reopening '+JSON.stringify({cold,downloads}));
    return;
  }
  await mount(['first','repeat','denied']);
  await tile.nth(1).waitFor();
  await frame('repeat').locator('[data-gif="poster"]').waitFor();
  assert(!tickets.length && !downloads.length,'cold posters fetched originals');
  await frame('first').getByRole('button',{name:/加载动图/}).click();
  await playing('first');
  await playing('repeat');
  await libraryPlaying();
  assert(tickets.includes('repeat') && tickets.includes('library') && tickets.includes('denied'),'missing independent authorization');
  assert(await frame('denied').locator('[data-gif="poster"]').count()===1,'denied ID played');
  assert(downloads.join()==='message','unexpected network read '+downloads);
  const temporary = await page.evaluate(async () => {
    const {api,mediaCache} = window.fixtureMedia;
    const probe = api.image('temporary','original',new Uint8Array(256).fill(5),
      new AbortController().signal,undefined,'only-this-message',true);
    const miss = await probe.then(()=>false,error=>error.message==='media_cache_miss');
    const originals = (await mediaCache.stats()).original;
    // 模拟升级前保存的原图，仅保留密文摘要和旧的来源字段。
    const db = await new Promise((resolve,reject)=>{
      const open = indexedDB.open('closechat-media-cache');
      open.onsuccess = ()=>resolve(open.result);
      open.onerror = ()=>reject(open.error);
    });
    await new Promise((resolve,reject)=>{
      const tx = db.transaction('records','readwrite');
      const records = tx.objectStore('records');
      const all = records.getAll();
      all.onsuccess = ()=>{
        for (const row of all.result) {
          if (row.variant==='original') { delete row.gifTag; records.put(row); }
        }
      };
      tx.oncomplete = resolve;
      tx.onabort = ()=>reject(tx.error);
    });
    db.close();
    return {miss,originals};
  });
  assert(temporary.miss && temporary.originals.entries===1,'temporary access or duplicate cached originals '+JSON.stringify(temporary));
  const reload = async () => {
    await page.evaluate(()=>history.replaceState(null,'','/media-cache'));
    await page.reload();
  };
  await reload();
  await mount(['fresh']);
  await playing('fresh');
  await libraryPlaying();
  await page.emulateMedia({reducedMotion:'reduce'});
  await frame('fresh').locator('[data-gif="poster"]').waitFor();
  await page.emulateMedia({reducedMotion:'no-preference'});
  await playing('fresh');
  const assertCleared = async () => {
    await frame('fresh').locator('[data-gif="poster"]').waitFor();
    await page.waitForFunction(()=>document.querySelector('[data-library-grid] img')?.naturalWidth===1);
    assert(await tile.first().evaluate(async img=>(await (await fetch(img.src)).blob()).type)==='image/webp','library did not release GIF');
    assert(await page.evaluate(async()=>!(await window.fixtureMedia.mediaCache.stats()).original.entries),'retained encrypted GIF');
  };
  const settings = await page.context().newPage();
  try {
    await openHost(settings,'/media-cache');
    await settings.waitForFunction(()=>!!window.fixtureMedia);
    await settings.evaluate(async()=>{
      await window.fixtureMedia.mediaCache.activateScope('account:device','generation');
      window.go('/settings/data');
    });
    await settings.getByRole('button',{name:'本地缓存操作'}).click();
    await settings.getByRole('menuitem',{name:'清理全部本地缓存'}).click();
    await settings.getByRole('dialog').getByRole('button',{name:'清理',exact:true}).click();
    await assertCleared();
  } finally { await settings.close(); }
  assert(downloads.join()==='message','cache clear downloaded an object '+downloads);
  await frame('fresh').getByRole('button',{name:/加载动图/}).click();
  await playing('fresh');
  await libraryPlaying();
  await page.evaluate(()=>window.go('/settings/data/cache-content'));
  await page.getByRole('button',{name:'清理范围',exact:true}).click();
  await page.getByRole('menuitem',{name:'清理全部图片缓存'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'清理',exact:true}).click();
  await page.getByText(/共 0 项/).waitFor();
  await page.evaluate(()=>window.go('/library'));
  await assertCleared();
  assert(downloads.join()==='message,message','old memory cache survived or cleanup fetched an original '+downloads);
  await frame('fresh').getByRole('button',{name:/加载动图/}).click();
  await playing('fresh');
  await libraryPlaying();
  await reload();
  denySource = true;
  await mount([]);
  await tile.first().waitFor();
  const removed = await page.evaluate(async()=>{
    const end = performance.now()+6000;
    do {
      if (!(await window.fixtureMedia.mediaCache.stats()).original.entries) return true;
      await new Promise(resolve=>requestAnimationFrame(resolve));
    } while(performance.now()<end);
    return false;
  });
  assert(removed,'rejected source was not evicted');
  assert(await tile.first().evaluate(async img=>(await (await fetch(img.src)).blob()).type)==='image/webp','revoked source reused');
  assert(downloads.join()==='message,message,message','cache probe downloaded an object '+downloads);
  denySource = false;
  await page.evaluate(()=>window.go('/media-cache'));
  await tile.first().waitFor({state:'detached'});
  const encrypted = await page.evaluate(async () => {
    const {api,mediaCache} = window.fixtureMedia;
    const device = new Uint8Array(256).fill(5);
    const {signal} = new AbortController();
    const [library,chat] = await Promise.all([
      api.sticker('library','original',device,signal),
      api.image('concurrent','original',device,signal),
    ]);
    const request = r => new Promise((resolve,reject)=>{
      r.onsuccess=()=>resolve(r.result);
      r.onerror=()=>reject(r.error);
    });
    const db = await request(indexedDB.open('closechat-media-cache'));
    const rows = await request(db.transaction('records').objectStore('records').getAll());
    const originals = rows.filter(row=>row.variant==='original');
    const payload = await request(db.transaction('payloads').objectStore('payloads').get(originals[0].key));
    db.close();
    return {count:originals.length,owner:originals[0].mediaId,iv:payload.iv.length,stored:payload.ciphertext.byteLength,
      bytes:library.size,chat:chat.size,total:(await mediaCache.stats()).original.entries};
  });
  assert(downloads.length===4 && encrypted.count===1 && encrypted.total===1 && encrypted.bytes===gif.length &&
    encrypted.chat===gif.length && encrypted.iv===12 && encrypted.stored===gif.length+29+16,
    'concurrent original not shared in the encrypted store '+JSON.stringify({encrypted,downloads}));
}, {reducedMotion:'no-preference',viewport:{width:960,height:1250}});

check('repeated media IDs obtain independent tickets and share only verified ciphertext across reloads', async page => {
  await openHost(page, '/media-cache');
  const device = Buffer.alloc(256, 5);
  const fileKey = Buffer.alloc(32, 6).toString('base64');
  const objectKey = 'media/fixture/preview.enc';
  const { envelope, sha256 } = await encryptImageVariant(fileKey, objectKey, new TextEncoder().encode('preview').buffer);
  const bytes = Buffer.from(await envelope.arrayBuffer());
  let tickets = 0, reads = 0;
  await page.route('**/media/*/preview/ticket', async route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-3);
    tickets++;
    if (id === 'denied') return route.fulfill({ status:404, json:{code:'not_found',message:'removed'} });
    const ticket = { media_id:id, variant:'preview', key:fileKey, object_key:objectKey, size:bytes.length, sha256,
      direct_url:'https://fixture.test/bucket/preview', source:{conversation:'chat',seq:Number(id)} };
    const ciphertext = sealMessage(device, encodePlaintext({ salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0 },
      Buffer.from(JSON.stringify(ticket))), 'server-to-client').toString('base64');
    await route.fulfill({json:{data:{ciphertext}}});
  });
  await page.route('**/bucket/preview', async route => {
    reads++;
    await new Promise(resolve=>setTimeout(resolve,80));
    await route.fulfill({contentType:'application/octet-stream',body:bytes});
  });
  const setup = async () => {
    await page.waitForFunction(()=>!!window.fixtureMedia);
    await page.evaluate(async () => {
      const { mediaCache, api } = window.fixtureMedia;
      await mediaCache.activateScope('account:device');
      const device = new Uint8Array(256).fill(5);
      window.readImage = async (id,display,only) => {
        const blob = await api.image(String(id),'preview',device,new AbortController().signal,undefined,display,only);
        return blob.text();
      };
    });
  };
  await setup();
  const burst = await page.evaluate(()=>Promise.all([1,2,3,4].map(id=>window.readImage(id))));
  assert(burst.every(value=>value==='preview') && tickets===4 && reads===1,'cold burst '+JSON.stringify({tickets,reads}));
  await page.reload();
  await setup();
  assert(await page.evaluate(()=>window.readImage(5))==='preview' && tickets===5 && reads===1,'cross-ID reload');
  assert(await page.evaluate(()=>window.readImage('denied').catch(e=>e.status))===404 && reads===1,'denied alias');
  assert(await page.evaluate(()=>window.readImage(6,'temporary'))==='preview' && reads===2,'temporary grant joined ordinary cache');
  const stats = await page.evaluate(()=>window.fixtureMedia.mediaCache.stats());
  assert(stats.entries===1,'duplicate payload or temporary write '+JSON.stringify(stats));
  await page.evaluate(()=>window.fixtureMedia.mediaCache.revoke('chat',[1,2,3,4]));
  assert(await page.evaluate(()=>window.readImage(7,undefined,true).catch(e=>e.message))==='media_cache_miss' && reads===2,
    'cache-only request downloaded after revocation');
  assert(await page.evaluate(()=>window.readImage(8))==='preview' && reads===3 && tickets===9,'revocation did not remove the envelope');
  console.log('media aliases',JSON.stringify({tickets,reads}));
  await page.addInitScript(()=>Object.defineProperty(window,'indexedDB',{value:undefined}));
  await page.reload();
  await setup();
  await page.evaluate(async ()=>{
    await window.readImage(9);
    await window.readImage(10);
  });
  assert(reads===4 && tickets===11,'disabled IndexedDB lost same-device envelope sharing');
  await page.evaluate(async ()=>{
    await window.fixtureMedia.mediaCache.activateScope('other:device');
    await window.readImage(11);
  });
  assert(reads===5 && tickets===12,'device scope retained another account’s envelope');
});

for (const width of [960, 320]) check('reply image, jump and live recall at '+width, async page => {
  await openHost(page,'/reading');
  const at = Date.now() - 86400000;
  const link = { reply_to_msg_id:1, sender_account_id:'peer', at, quote_text:'单图说明' };
  const image = { id:'original', width:84, height:110 };
  const encrypted = content => sealMessage(Buffer.alloc(256,5),encodePlaintext(
    {salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},Buffer.from(JSON.stringify(content))),
    'server-to-client').toString('base64');
  const rows = [
    {text:width === 320 ? '原消息\n'.repeat(48) : '原消息'},
    {text:'多图回复',reply_to:{...link,reply_media:'image',image_count:3,quote_text:'多图说明'}},
    {text:'回复正文',reply_to:{...link,reply_media:'sticker',image}},
  ].map((content,i)=>({seq:i+1,at:at+i*1000,sender:i===1?'fixture':'peer',ciphertext:encrypted(content)}));
  await page.evaluate(async rows=>{
    const f=window.readFixture;
    const canvas=document.createElement('canvas');
    canvas.width=84; canvas.height=110;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#235686'; ctx.fillRect(0,0,84,110);
    ctx.fillStyle='#ffdd88'; ctx.beginPath(); ctx.arc(42,55,26,0,Math.PI*2); ctx.fill();
    const blob=await new Promise(done=>canvas.toBlob(done));
    f.media=[];
    f.api.image=async (id,kind)=>{ f.media.push([id,kind]); return blob; };
    const listeners=new Set();
    f.sharedChat.subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn);};
    f.recall=ciphertext=>listeners.forEach(fn=>fn({type:'message.new',message:{
      conversation_id:'test',seq:4,created_at:Date.now(),sender_account_id:'peer',ciphertext}}));
    f.api.history=async()=>({messages:rows,next_before:1,next_after:3,has_more:false,has_newer:false});
    f.conversationsStore.set({phase:'ready',error:'',conversations:[{conversation_id:'test',peer_account_id:'peer',
      peer_username:'Peer',peer_nickname:'Peer',peer_avatar:null,is_friend:true,presence:'unknown',unread:0,
      last_seq:3,last_message_at:rows[2].at,last_message:null}]});
  },rows);
  const card = page.locator('[data-seq="3"] [data-reply-to]');
  await card.locator('img').waitFor({timeout:6000});
  await card.locator('time').waitFor();
  const multiple=page.locator('[data-seq="2"] [data-reply-to]');
  assert(!(await multiple.locator('img').count()) && (await multiple.textContent()).includes('3 张图片'),'multi-image summary');
  assert(await page.evaluate(()=>JSON.stringify(window.readFixture.media))==='[["original","preview"]]','quote loaded other media');
  if (width===960) {
    for (const colorScheme of ['light','dark']) {
      await page.emulateMedia({colorScheme});
      for (const quote of [card,multiple]) {
        const jump=quote.getByRole('button',{name:'定位原消息'});
        const background=()=>quote.evaluate(node=>getComputedStyle(node).backgroundColor);
        await page.mouse.move(1,1);
        const rest=await background();
        await jump.hover();
        const hover=await background();
        const readable=await jump.evaluate(button=>{
          const block=button.closest('[data-reply-to]');
          const time=block.querySelector('time');
          const text=getComputedStyle(block.closest('[data-message-bubble]')).color;
          return button.matches(':hover') && getComputedStyle(button).backgroundColor==='rgba(0, 0, 0, 0)'
            && [button,time,time.previousElementSibling].every(el=>getComputedStyle(el).color===text);
        });
        assert(readable,'jump covered quote or replaced bubble colors on hover in '+colorScheme);
        await page.mouse.down();
        const pressed=await background();
        await page.mouse.move(1,1);
        await page.mouse.up();
        assert(/^rgba\(0, 0, 0, 0\.\d+\)$/.test(rest) && new Set([rest,hover,pressed]).size===3 && await background()===rest,
          'quote surface must change on hover and press, then restore: '+JSON.stringify({colorScheme,rest,hover,pressed}));
      }
    }
    if (process.argv.includes('--navigation-preview')) await multiple.getByRole('button').hover();
  }
  if(process.argv.includes('--navigation-preview')) await page.screenshot({path:'.local/diagnosis-reply-'+width+'.png'});
  if (width===320) {
    const history = page.getByLabel('消息历史');
    const frame = card.locator('[data-reply-image]');
    await history.evaluate(list => { list.scrollTop = 0; });
    await card.locator('img').waitFor({ state: 'detached' });
    assert(await frame.evaluate(node => node.getBoundingClientRect().top >= innerHeight),
      'offscreen reply keeps its frame without the preview');
    await frame.scrollIntoViewIfNeeded();
    await card.getByAltText('引用图片').evaluate(image => image.decode());
    await card.getByText('单图说明').tap();
    assert(!await page.getByRole('button',{name:'返回引用消息'}).count(),'caption jumped');
    await card.getByRole('button',{name:'查看引用图片'}).tap();
    await page.getByRole('group',{name:'动画表情查看工具'}).waitFor({timeout:5000});
    await page.waitForFunction(()=>window.readFixture.media.some(([id,kind])=>id==='original'&&kind==='original'));
  } else {
    const box=await card.locator('img').boundingBox();
    await page.mouse.click(box.x+5,box.y+5);
    await page.getByRole('button',{name:'返回引用消息'}).waitFor({timeout:5000});
  }
  await page.evaluate(data=>window.readFixture.recall(data),encrypted({text:'',system:{kind:'recall',target_seq:1}}));
  await card.getByText('原消息已撤回').waitFor({timeout:5000});
  assert((await multiple.textContent())==='原消息已撤回' && !(await card.locator('img,button,time').count()),'recalled quote leaked');
  assert(!await page.getByRole('group',{name:'动画表情查看工具'}).count(),'recalled viewer still open');
}, width===960?{}:{...phone,viewport:{width,height:844}});

async function collapseReactionPicker(picker, closed, inspectTimeline = false) {
  const button = picker.getByRole('button', { name: '收起回应' });
  const trace = await button.evaluateHandle((toggle, inspectTimeline) => {
    const panel = toggle.closest('[data-reaction-picker]');
    const frames = [];
    const poses = [];
    if (inspectTimeline) {
      // Seek only the rail. Moving the header and grid ourselves would mask
      // a stale frame from either layer when they run on independent clocks.
      const observer = new MutationObserver(() => {
        if (panel.dataset.expanded !== 'false') return;
        observer.disconnect();
        const motion = panel.getAnimations()[0];
        if (!motion || motion.startTime === null) return;
        const head = panel.querySelector('[data-reaction-header]');
        const grid = panel.querySelector('[data-pack-grid]');
        const time = motion.currentTime;
        try {
          for (const fraction of [.2, .997]) {
            motion.currentTime = motion.effect.getComputedTiming().duration * fraction;
            const box = window.readFixture.railBox(panel);
            poses.push({
              height: box.height,
              alpha: Number(getComputedStyle(head).opacity),
              headerTop: head.getBoundingClientRect().top - box.top,
              gridTop: grid.getBoundingClientRect().top - box.top,
              headerHeight: head.getBoundingClientRect().height,
              border: panel.clientTop,
            });
          }
        } finally {
          motion.currentTime = time;
        }
      });
      observer.observe(panel, { attributes: true, attributeFilter: ['data-expanded'] });
    }
    // Playwright can still be waiting for the moving toggle while the rail expands.
    toggle.addEventListener('click', () => {
      const start = performance.now();
      function sample() {
        const head = panel.querySelector('[data-reaction-header]');
        const animation = panel.getAnimations()[0];
        const { height, layoutHeight } = window.readFixture.railBox(panel);
        frames.push({
          ms: Math.round(performance.now() - start),
          height, layoutHeight,
          alpha: head ? Number(getComputedStyle(head).opacity) : null,
          progress: animation?.effect.getComputedTiming().progress ?? null,
          expanded: panel.dataset.expanded === 'true',
        });
        if (head && panel.isConnected) requestAnimationFrame(sample);
      }
      sample();
    }, { capture: true, once: true });
    return { frames, poses };
  }, inspectTimeline);
  try {
    await button.click();
    await picker.getByRole('button', { name: '展开回应' }).waitFor();
    await picker.evaluate(async node => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await Promise.allSettled(node.getAnimations().map(animation => animation.finished));
    });
    const { frames: fold, poses } = await trace.jsonValue();
    const detail = JSON.stringify(fold);
    assert(fold[0]?.expanded && fold.some(s => !s.expanded && s.progress > 0 && s.progress < 1 &&
      s.height > closed.height && s.height < fold[0].height), 'missing collapse transition ' + detail);
    assert(!fold.some(s => s.height <= 56 && s.alpha > .05), 'header flashed on collapse ' + detail);
    assert(fold.every(s => s.alpha === null ||
      Math.abs(s.alpha - (s.height - closed.height) / (s.layoutHeight - closed.height)) < .01),
      'header opacity drifted from the visible height ' + detail);
    assert(!fold.some((s, i) => i && s.height > fold[i - 1].height + 1), 'picker grew on collapse ' + detail);
    const end = fold.at(-1);
    assert(!end.expanded && end.alpha === null && Math.abs(end.height - closed.height) <= 1,
      'picker did not settle after collapse ' + detail);
    if (inspectTimeline) {
      assert(poses.length === 2 && poses[0].height > closed.height + 1 && poses[1].height <= closed.height + 1 &&
        poses.every(pose => {
          const open = (pose.height - closed.height) / (fold[0].height - closed.height);
          const top = pose.border + pose.headerHeight * open;
          return Math.abs(pose.alpha - open) < .01 && Math.abs(pose.gridTop - top) < 1 &&
            Math.abs(pose.headerTop + pose.headerHeight - top) < 1;
        }), 'reaction layers drifted from panel height ' + JSON.stringify(poses));
    }
  } finally {
    await trace.dispose();
  }
}

// Hold only the surface motion. No wall-clock threshold: even on a busy runner
// the first row must load and play without waiting for the flyout to finish.
async function expectConcurrentStickers(trigger, surface, tile) {
  const motion = await trigger.evaluateHandle(async (button, selector) => {
    button.click();
    for (let i=0;i<8;i++) {
      await new Promise(requestAnimationFrame);
      const animations = document.querySelector(selector)?.getAnimations() ?? [];
      if (!animations.length) continue;
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = animation.effect.getTiming().duration / 2;
      }
      return animations;
    }
    throw Error('missing opening motion '+selector);
  },surface);
  try {
    await tile.locator('img').evaluate(image=>image.decode());
    await tile.locator('[data-motion-sticker="playing"] canvas').waitFor({state:'attached'});
    assert(await motion.evaluate(animations=>animations.every(a=>a.playState==='paused')),
      'surface finished before its sticker started');
  } finally {
    await motion.evaluate(animations=>animations.forEach(a=>a.play()));
    await motion.dispose();
  }
}

for (const width of [320,960]) for (const follow of [true,false]) check((follow
  ? 'reaction history keeps its bottom and reader position at '
  : 'reaction picker, live encrypted update and physical visibility at ')+width, async page => {
  await openHost(page,'/reading');
  page.setDefaultTimeout(6500);
  const seal = value => ({ciphertext:sealMessage(Buffer.alloc(256,5),encodePlaintext(
    {salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},Buffer.from(JSON.stringify(value))),'server-to-client').toString('base64')});
  const rows=Array.from({length:18},(_,i)=>({seq:i+1,at:1700000000000+i*1000,sender:i===17?'fixture':'peer',
    ...seal(follow && i===16 ? {text:'',attachment:{id:'sample-image',kind:'image',mime:'image/webp',
      width:120,height:145,bytes:512}} : {text:i===0?'长消息'.repeat(280):'原消息 '+(i+1)})}));
  const data=JSON.parse(readFileSync(new URL('../dev/sticker-kit/default.json',import.meta.url),'utf8'));
  const track=gzipSync(JSON.stringify({...data,op:36})).toString('base64');
  const poster=(await sharp({create:{width:40,height:40,channels:3,background:'#ffba00'}}).webp().toBuffer()).toString('base64');
  const items=Array.from({length:215},(_,i)=>({id:'pack-'+String(i).padStart(64,'0'),name:'笑脸'+i,group:0,
    kind:'image',presentation:'sticker',mime:'application/x-tgsticker',bytes:88,width:512,height:512,
    lottie:{pack:'smiles',item:'emoji'+i,alt:'😁'},reaction:{around:'pack-'+'a'.repeat(64),restFrame:2}}));
  const actual = {};
  const profile = process.argv.includes('--reaction-profile');
  const actualPack = process.argv.includes('--built-pack') || process.argv.includes('--reaction-preview');
  if (profile || actualPack) {
    const {assets,tracks}=loadPacks(fileURLToPath(new URL('../stickers/dist/',import.meta.url)));
    items.splice(0,items.length);
    for (const {attachment,preview,original} of assets.values()) {
      items.push(attachment);
      actual[attachment.id]={preview:preview.toString('base64'),original:original.toString('base64')};
      actual[attachment.reaction.around]={original:tracks.get(attachment.reaction.around).toString('base64')};
    }
  }
  const packs=[{id:'smiles',title:'示例包',revision:'ab',count:items.length,featured:items.slice(0,5)}];
  // Exercise the full directory on desktop without fabricating another archive.
  // Only the active pack's details should enter the grid.
  if (width===960 && !follow && !profile) {
    for (let i=1;i<MAX_STICKER_PACKS;i++) {
      packs.push({id:'pack'+i,title:'贴纸包 '+i,revision:'revision'+i,count:items.length,featured:[items[i%items.length]]});
    }
  }
  const directory=installed=>seal({installed:installed.length ? packs.map(p=>p.id) : [],packs,large:true,dynamic:false,archived:[]});
  await page.exposeFunction('issueTickets',(request_id,items)=>seal({account:'fixture',request_id,
    tickets:items.map(([sticker_id,variant])=>({sticker_id,variant}))}));
  await page.evaluate(()=>{
    const original=Worker.prototype.postMessage;
    window.packetJobs=[];
    Worker.prototype.postMessage=function(data,...transfer) {
      if (data?.body instanceof Uint8Array && data?.iv instanceof Uint8Array)
        window.packetJobs.push([data.key.length,data.iv.length,data.body.length,Object.keys(data).sort().join(',')]);
      return original.call(this,data,...transfer);
    };
  });
  const wave=(seqs,revision=1,remove=false)=>({type:'message.reaction.changed',
    data:seal({account:'fixture',conversation_id:'test',reactions:seqs.map(seq=>({seq,revision,seen:0,mine:0,
      groups:remove?[]:[{sticker:items[0],count:1,chosen:false,latest:0,actors:['peer']}]}))})});
  await page.evaluate(({rows,empty,added,detail,poster,track,actual,initial})=>{
    const f=window.readFixture;
    const listeners=new Set();
    f.sharedChat.subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn);};
    // Layout bounds remain constant during a clip reveal. Measure the visible
    // edge, including the unclipped compact/expanded endpoints.
    f.railBox = node => {
      const {top,height}=node.getBoundingClientRect();
      const clip=getComputedStyle(node).clipPath;
      if (clip==='none') return {top,height,layoutHeight:height};
      const edges=clip.split(' round')[0].match(/-?[\d.]+px/g)?.map(parseFloat);
      if (!clip.startsWith('inset(') || !edges?.length) throw Error('unexpected reaction clip '+clip);
      return {top,height:height-edges[0]-(edges[2]??edges[0]),layoutHeight:height};
    };
    f.commands=[];
    f.socketStore.set({...f.socketStore.get(),packTickets:true});
    f.batches=[];
    f.sharedChat.packBatch=items=>{
      f.batches.push(items);
      const request_id='p'+f.batches.length;
      window.issueTickets(request_id,items).then(data=>f.emit({type:'stickers.tickets.result',request_id,data}));
      return request_id;
    };
    f.flights=[];
    f.reads=[];
    new MutationObserver(entries=>{
      for (const entry of entries) for (const node of entry.addedNodes) {
        if (node.dataset?.reactionMotion) f.flights.push(node.dataset.reactionMotion);
      }
    }).observe(document.body,{childList:true});
    f.emit=frame=>listeners.forEach(fn=>fn(frame));
    f.sharedChat.reaction=command=>{
      f.commands.push(command);
      if (initial && command.action==='reaction.list') {
        queueMicrotask(()=>f.emit(initial));
      }
      return 'r'+f.commands.length;
    };
    f.api.history=async()=>({messages:rows,next_before:1,next_after:18,has_more:false,has_newer:false});
    f.api.image=async()=>new Blob([Uint8Array.from(atob(poster),x=>x.charCodeAt(0))],{type:'image/webp'});
    f.api.stickerPacks=async()=>f.installed?added:empty;
    f.api.packDetails=async()=>detail;
    const buffers=new Map();
    for (const [id,source] of Object.entries(actual)) for (const [variant,data] of Object.entries(source)) {
      buffers.set(id+variant,new Blob([Uint8Array.from(atob(data),x=>x.charCodeAt(0))],
        {type:variant==='preview'?'image/webp':'application/x-tgsticker'}));
    }
    f.api.sticker=async(id,variant,_key,_signal,_reserve,_access,_cacheOnly,ticket)=>{
      if (ticket?.sticker_id!==id || ticket.variant!==variant) throw Error("missing batch ticket");
      f.reads.push([id,variant]);
      const preview=variant==='preview';
      return buffers.get(id+variant) ?? new Blob([Uint8Array.from(atob(preview?poster:track),x=>x.charCodeAt(0))],
        {type:preview?'image/webp':'application/x-tgsticker'});
    };
    f.conversationsStore.set({phase:'ready',error:'',conversations:[{conversation_id:'test',peer_account_id:'peer',
      peer_username:'Peer',peer_nickname:'Peer',peer_avatar:null,is_friend:true,presence:'unknown',unread:0,
      last_seq:18,last_message_at:rows.at(-1).at,last_message:null}]});
  },{rows,actual,initial:follow ? wave([18]) : null,empty:directory([]),added:directory(['smiles']),detail:seal({items,groups:['常用']}),poster,track});
  const notify=frame=>page.evaluate(frame=>window.readFixture.emit(frame),frame);
  const update=(snapshot,request_id)=>notify({type:'message.reaction.changed',request_id,
    data:seal({account:'fixture',conversation_id:'test',reactions:[snapshot]})});
  const row=page.locator('[data-seq="18"]');
  const bubble=row.locator('[data-message-bubble]');
  if (follow) {
    const history=page.locator('[data-message-history]');
    await history.evaluate(el=>{
      window.followTrail=[];
      const track=()=>{
        const box=el.querySelector('[data-history-body]');
        const state=[el.scrollTop,el.scrollHeight,el.clientHeight,box?.offsetHeight,box?.style.minHeight,
          el.querySelectorAll('[data-reaction-strip]').length];
        if (JSON.stringify(state)!==JSON.stringify(window.followTrail.at(-1))) window.followTrail.push(state);
        requestAnimationFrame(track);
      };
      track();
    });
    const settle=()=>history.evaluate(async el=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      await Promise.allSettled(el.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations===1).map(a=>a.finished));
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      return el.scrollHeight-el.scrollTop-el.clientHeight;
    });
    await bubble.locator('[data-reaction-strip]').waitFor({state:'attached'});
    const gaps=[await settle()];
    const measureMotion=async (batch,growing)=>{
      const target=page.locator('[data-seq="16"] [data-message-bubble]');
      await target.evaluate(el=>{
        const animate=Element.prototype.animate;
        window.heightProbe=new Promise(resolve=>{
          Element.prototype.animate=function(...args){
            const animation=animate.apply(this,args);
            if (this.hasAttribute('data-reaction-slot') && el.contains(this)) {
              Element.prototype.animate=animate;
              const duration=animation.effect.getTiming().duration;
              animation.pause();
              queueMicrotask(()=>{
                const heights=[0,.33,1].map(fraction=>{
                  animation.currentTime=duration*fraction;
                  return el.getBoundingClientRect().height;
                });
                animation.currentTime=0;
                animation.play();
                resolve(heights);
              });
            }
            return animation;
          };
        });
      });
      await notify(batch);
      const samples=await page.evaluate(()=>Promise.race([window.heightProbe,new Promise(resolve=>setTimeout(()=>resolve([]),1800))]));
      const [a,b,c]=samples;
      assert(growing ? a<b && b<c : a>b && b>c,'bubble motion missing '+JSON.stringify(samples));
    };
    for(const seqs of [[16,17],[10,11,12,13,14,15],[5,6,7,8,9]]) {
      if (seqs[0]===16) await measureMotion(wave(seqs),true);
      else await notify(wave(seqs));
      await page.locator('[data-seq="'+seqs.at(-1)+'"] [data-reaction-strip]').waitFor({state:'attached'});
      gaps.push(await settle());
    }
    const imageBubble=page.locator('[data-seq="17"] [data-message-bubble]');
    await imageBubble.locator('img').first().waitFor();
    await imageBubble.evaluate(el=>{
      const badge=el.querySelector('[data-reaction-slot]');
      window.retract=[];
      const record=()=>{
        const {height,top}=el.getBoundingClientRect();
        window.retract.push([height,top,badge.isConnected ? Number(getComputedStyle(badge).opacity) : 0]);
        if (badge.isConnected) requestAnimationFrame(record);
      };
      record();
    });
    await measureMotion(wave([16,17,18],2,true),false);
    await bubble.locator('[data-reaction-strip]').waitFor({state:'detached'});
    gaps.push(await settle());
    const retract=await page.evaluate(()=>window.retract);
    const [endHeight]=retract.at(-1);
    assert(!retract.some(([h,,alpha],i)=>h<endHeight-1 || i && alpha>retract[i-1][2]+.03),
      'image overshot or badge reappeared '+JSON.stringify(retract.slice(-8)));
    assert(gaps.every(gap=>Math.abs(gap)<=2),'response waves displaced bottom '+JSON.stringify([gaps,await page.evaluate(()=>window.followTrail.slice(-12))]));
    await history.evaluate(el=>{el.scrollTop=100;});
    await settle();
    const before=await history.evaluate(el=>el.scrollTop);
    await notify(wave([18],3));
    await bubble.locator('[data-reaction-strip]').waitFor({state:'attached'});
    await settle();
    assert(Math.abs(await history.evaluate(el=>el.scrollTop)-before)<2,'reader pinned during history');

    // The route saves the first visible message. Replay the same snapshot after each
    // real unmount, with reactions both above and inside the restored viewport.
    const anchor=history.locator('[data-seq="5"]');
    const offset=()=>anchor.evaluate(el=>el.getBoundingClientRect().top-el.closest('[data-message-history]').getBoundingClientRect().top);
    await anchor.evaluate(el=>{
      const list=el.closest('[data-message-history]');
      list.scrollTop+=el.getBoundingClientRect().top-list.getBoundingClientRect().top+8;
    });
    await settle();
    const expected=await offset();
    await page.evaluate(rows=>{
      const f=window.readFixture;
      f.api.history=async(_,query)=>{
        if (query.before_seq===3) return {messages:rows.slice(0,2),next_before:1,next_after:2,has_more:false,has_newer:true};
        f.restored=query.around_seq;
        return {messages:rows.slice(2),next_before:3,next_after:18,has_more:true,has_newer:false};
      };
    },rows);
    const visits=[];
    for (let i=0;i<3;i++) {
      await page.evaluate(()=>window.go('/media-cache'));
      await history.waitFor({state:'detached'});
      await page.goBack();
      await anchor.waitFor({state:'attached'});
      await settle();
      await notify(wave([3,5,6,7]));
      await anchor.locator('[data-reaction-strip]').waitFor({state:'attached'});
      await settle();
      visits.push([await page.evaluate(()=>window.readFixture.restored),await offset()]);
    }
    await history.evaluate(el=>{el.scrollTop=0;});
    const first=history.locator('[data-seq="3"]');
    await first.waitFor({state:'attached'});
    await history.locator('[data-seq="1"]').waitFor({state:'attached'});
    await settle();
    const retained=await first.evaluate(el=>el.getBoundingClientRect().top);
    await notify(wave([1,2,4]));
    await history.locator('[data-seq="2"] [data-reaction-strip]').waitFor({state:'attached'});
    await settle();
    const drift=await first.evaluate(el=>el.getBoundingClientRect().top)-retained;
    assert(visits.every(([seq,y])=>seq===5 && Math.abs(y-expected)<=1) && Math.abs(drift)<=1,
      'late reaction displacement '+JSON.stringify({expected,visits,drift}));
    return;
  }
  const original=await bubble.elementHandle();
  strictEqual(await bubble.locator('[data-reaction-strip]').count(),0,'empty reactions must not add any nodes');
  if (profile) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Profiler.enable');
    await page.evaluate(()=>{ window.readFixture.installed=true; });
    for (const phase of ['cold','expand','warm']) {
      if (phase==='warm') await page.keyboard.press('Escape');
      if (phase==='warm') {
        await page.locator('[data-reaction-header]').waitFor({state:'detached'});
        await page.mouse.click(2,2);
        await page.locator('[data-reaction-picker]').waitFor({state:'detached'});
      }
      await cdp.send('Profiler.start');
      const timing=await page.evaluate(async phase=>{
        const start=performance.now();
        const frames=[], longs=[];
        const observer=new PerformanceObserver(list=>longs.push(...list.getEntries().map(e=>[Math.round(e.startTime-start),Math.round(e.duration)])));
        observer.observe({type:'longtask'});
        const tick=()=>frames.push(Math.round(performance.now()-start)) && frames.at(-1)<1100 && requestAnimationFrame(tick);
        requestAnimationFrame(tick);
        document.querySelector(phase==='expand'?'[data-reaction-toggle]':'[data-seq="18"] button[aria-label="更多消息操作"]').click();
        await new Promise(resolve=>setTimeout(resolve,1150));
        observer.disconnect();
        return {frames:frames.slice(0,25),longs,canvas:document.querySelectorAll('[data-pack-tile] canvas').length,
          svg:document.querySelectorAll('[data-pack-tile] svg').length,reads:window.readFixture.reads.length};
      },phase);
      const {profile:trace}=await cdp.send('Profiler.stop');
      const names=new Map(),parents=new Map(),times=new Map();
      for (const {id,callFrame,children=[]} of trace.nodes) {
        names.set(id,callFrame.functionName || '@'+callFrame.lineNumber);
        children.forEach(child=>parents.set(child,id));
      }
      trace.samples.forEach((id,index)=>{
        const stack=new Set();
        for(let frame=id;frame;frame=parents.get(frame)) stack.add(names.get(frame));
        for(const name of stack) times.set(name,(times.get(name) ?? 0)+trace.timeDeltas[index]);
      });
      console.log(phase,timing,[...times].sort((a,b)=>b[1]-a[1]).slice(0,23).map(([name,time])=>name+' '+Math.round(time/1000)).join(', '));
    }
    return;
  }
  await page.evaluate(()=>{window.probe=[];window.__closechatRowRenderProbe=seq=>window.probe.push(seq);});
  if (width>767) await row.getByRole('button',{name:'更多消息操作'}).click();
  else {
    const rect=await bubble.boundingBox();
    const touch={pointerType:'touch',isPrimary:true,button:0,pointerId:9,clientX:rect.x+8,clientY:rect.y+8};
    await bubble.dispatchEvent('pointerdown',touch);
    await page.getByRole('menuitem',{name:'选择消息',exact:true}).waitFor();
    await page.waitForTimeout(1300);
    await bubble.dispatchEvent('pointerup',touch);
    await bubble.dispatchEvent('click',{...touch,detail:1});
    await page.getByRole('menuitem',{name:'选择消息',exact:true}).waitFor();
  }
  const picker=page.locator('[data-reaction-picker]');
  const expand=picker.getByRole('button',{name:'展开回应'});
  // The menu and the compact rail have separate entrance animations. Let both
  // settle before clicking the toggle that moves with them.
  const waitForEntrance=()=>picker.evaluate(async panel=>{
    for (const node of [panel.closest('[data-bubble-menu]'),panel]) {
      await Promise.allSettled(node.getAnimations().map(animation=>animation.finished));
    }
  });
  async function waitForPlayback(minimum,stage) {
    try {
      await picker.locator('[data-motion-sticker="playing"]').nth(minimum-1).waitFor();
    } catch (error) {
      const state=await picker.evaluateAll(([panel])=>({
        expanded:panel?.dataset.expanded ?? 'detached',hidden:document.hidden,
        reads:window.readFixture.reads.length,batches:window.readFixture.batches.map(batch=>batch.length),
        nodes:Object.fromEntries(['[data-pack-tile]','img','canvas','svg','[data-motion-sticker=playing]']
          .map(selector=>[selector,panel?.querySelectorAll(selector).length ?? 0])),
      }));
      throw Error(stage+' expected '+minimum+' playing stickers '+JSON.stringify(state)+'\n'+error.message);
    }
  }
  await picker.getByRole('button',{name:'添加贴纸包'}).waitFor();
  await waitForEntrance();
  const closed=await picker.boundingBox();
  await picker.evaluate(node=>{
    window.railSamples=[];
    const sample=()=>{
      const box=window.readFixture.railBox(node);
      window.railSamples.push({top:box.top,height:box.height});
      if (node.isConnected && box.height<343) requestAnimationFrame(sample);
    };
    sample();
  });
  await expand.click();
  await picker.getByRole('button',{name:'管理贴纸包'}).waitFor();
  await page.waitForFunction(()=>window.readFixture.railBox(document.querySelector('[data-reaction-picker]')).height>300);
  await picker.evaluate(async node=>{await Promise.allSettled(node.getAnimations().map(a=>a.finished));});
  const opened=await picker.boundingBox();
  const samples=await page.evaluate(()=>window.railSamples);
  assert(samples.some(s=>s.height>closed.height+1 && s.height<opened.height-1),'missing reveal between compact and full');
  assert(samples.every((s,i)=>s.top<=closed.y+1 && s.top>=opened.y-1 &&
    (!i || s.top<=samples[i-1].top+1)) && Math.abs(opened.y-Math.min(closed.y,780-8-opened.height))<1,
    'reaction rail jumped or lost its anchor '+JSON.stringify({closed,opened,samples}));
  assert(Math.abs(opened.width-closed.width)<1 && opened.width<=width-15 && opened.x>=0 &&
    opened.x+opened.width<=width+1 && opened.y>=0 && opened.y+opened.height<=780,'picker overflow '+JSON.stringify({closed,opened}));
  await collapseReactionPicker(picker, closed);
  const compactPrompt=await picker.getByRole('button',{name:'添加贴纸包'}).boundingBox();
  const compactBar=await picker.boundingBox();
  assert(Math.abs(compactPrompt.y+compactPrompt.height/2-compactBar.y-compactBar.height/2)<1,'empty prompt off centre');
  await expand.click();
  await picker.getByRole('button',{name:'管理贴纸包'}).waitFor();
  await page.evaluate(()=>{window.readFixture.installed=true;});
  await notify({type:'stickers.changed',packet:seal({type:'stickers.changed',account:'fixture'})});
  const first=picker.getByRole('button',{name:items[0].name,exact:true});
  await first.locator('img').waitFor();
  await first.locator('[data-motion-sticker="playing"]').waitFor();
  await picker.locator('[data-pack-tile]').nth(8).waitFor({state:'attached'});
  const mounted=await picker.locator('[data-pack-tile]').count();
  assert(mounted>7 && mounted<128,'the reaction grid mounted '+mounted+' buttons on entry');
  if (actualPack) {
    await waitForPlayback(49,'built pack');
    if (process.argv.includes('--reaction-preview')) await page.screenshot({path:'_bin/audit/artifacts/reaction-panel-'+width+'.png'});
  }
  const grid=picker.locator('[data-pack-grid]');
  if (packs.length>1) {
    const tabs=picker.getByRole('group',{name:'已添加的贴纸包'});
    const last=packs.at(-1);
    const tail=tabs.getByRole('button',{name:last.title,exact:true});
    assert(await tabs.locator('button').count()<=16,'opening a pack mounted the entire directory');
    await tabs.evaluate(node=>{node.scrollLeft=node.scrollWidth;});
    await tail.click();
    await picker.getByRole('button',{name:'收起回应'}).click();
    await expand.click();
    await tabs.getByRole('button',{name:last.title,exact:true,pressed:true}).waitFor();
    assert(await tail.evaluate(el=>{
      const viewport=el.closest('[role=group]').getBoundingClientRect();
      const rect=el.getBoundingClientRect();
      return rect.left>=viewport.left-1 && rect.right<=viewport.right+1;
    }),'selected pack scrolled out of view on reopen');
    await tabs.evaluate(node=>{node.scrollLeft=0;});
    await tabs.getByRole('button',{name:packs[0].title,exact:true}).click();
    await first.locator('[data-motion-sticker="playing"]').waitFor();
  }
  if (actualPack) {
    // Move a decoded preview just below the fold into view. A late visibility
    // event may resume the player but must never restart the tile from zero.
    const tile = grid.locator('[data-pack-row]').nth(8).locator('button').first();
    await tile.locator('img').evaluate(image=>image.decode());
    await tile.locator('[data-sticker-outline]').waitFor({state:'detached'});
    const samples = await tile.evaluate(async item=>{
      const list = item.closest('[data-pack-grid]');
      const slot = item.parentElement;
      await Promise.allSettled(slot.getAnimations({subtree:true}).map(a=>a.finished));
      const edge = list.getBoundingClientRect().bottom;
      const rect = item.getBoundingClientRect();
      const opacity = () => Number(getComputedStyle(slot).opacity) * Number(getComputedStyle(item).opacity);
      const before = opacity();
      list.scrollTop += rect.bottom-edge+2;
      const start = performance.now();
      let min = before;
      do {
        await new Promise(requestAnimationFrame);
        min = Math.min(min,opacity());
      } while (performance.now()-start<520);
      return {before,min,below:rect.top>=edge,shown:item.getBoundingClientRect().bottom<=edge+1};
    });
    assert(samples.below && samples.shown && samples.before===1 && samples.min===1,
      'prefetched sticker flashed during scroll '+JSON.stringify(samples));
  }
  const canvas=await first.locator('canvas').elementHandle();
  await grid.evaluate(list=>{list.scrollTop=list.querySelector('[data-pack-row]').offsetHeight+10;});
  await grid.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await grid.evaluate(list=>{list.scrollTop=0;});
  await first.locator('[data-motion-sticker="playing"]').waitFor();
  assert(await canvas.evaluate(el=>el.isConnected),'a short scroll rebuilt the animation');
  await collapseReactionPicker(picker, closed);
  if (process.argv.includes('--reaction-preview')) await page.screenshot({path:'_bin/audit/artifacts/reaction-bar-'+width+'.png'});
  const originalTile=await first.elementHandle();
  const readsBefore=await page.evaluate(()=>window.readFixture.reads.length);
  await expand.click();
  const retainedTile=picker.locator('[data-pack-tile]').nth(20);
  const retainedPoster=await retainedTile.locator('img').elementHandle();
  const retainedPlayer=actualPack ? await retainedTile.locator('canvas').elementHandle() : null;
  await retainedPoster.evaluate(el=>el.decode());
  await picker.evaluate(node=>Promise.allSettled(node.getAnimations().map(a=>a.finished)));
  await collapseReactionPicker(picker, closed, true);
  assert(await originalTile.evaluate(node=>node.isConnected),'compact row was recreated');
  assert(await grid.evaluate(list=>{
    const rows=list.querySelector('[data-pack-rows]');
    if (!rows) return true;
    if (rows.getAttribute('aria-hidden')!=='true') return false;
    const buttons = rows.querySelectorAll('button');
    for (const button of buttons) {
      button.focus({preventScroll:true});
      if (document.activeElement===button) return false;
    }
    return true;
  }), 'closed grid still exposes focusable tiles');
  assert(await retainedPoster.evaluate(node=>node.isConnected && node.complete),'reopening rebuilt a loaded row');
  if (retainedPlayer) {
    assert(await retainedPlayer.evaluate(el=>el.isConnected),'collapse destroyed a live pack player');
    await expand.click();
    await picker.evaluate(node=>Promise.allSettled(node.getAnimations().map(a=>a.finished)));
    // A retained canvas and a "playing" marker alone cannot prove the row resumed.
    await page.waitForFunction(canvas=>{
      if (!canvas.isConnected || !canvas.width) return false;
      const buffer = document.createElement('canvas');
      buffer.width = buffer.height = 24;
      const ctx = buffer.getContext('2d',{willReadFrequently:true});
      ctx.drawImage(canvas,0,0,24,24);
      const pixels = ctx.getImageData(0,0,24,24).data;
      if (!pixels.some(Boolean)) return false;
      window.readFixture.previousPose ??= pixels;
      return pixels.some((value,index)=>value!==window.readFixture.previousPose[index]);
    },retainedPlayer);
    await collapseReactionPicker(picker,closed);
  }
  const stable=await picker.boundingBox();
  assert(Math.abs(stable.y-closed.y)<=1 && Math.abs(stable.height-closed.height)<=1,'second collapse displaced rail '+JSON.stringify({closed,stable}));
  if (process.argv.includes('--reaction-preview')) {
    const loads=await page.evaluate(()=>({reads:window.readFixture.reads.length,batches:window.readFixture.batches.map(b=>b.length)}));
    console.log('pack geometry',JSON.stringify({width,mounted,readsBefore,...loads}));
  }
  await first.click();
  const badge=row.locator('[data-reaction-id]');
  await badge.waitFor();
  await page.locator('[data-reaction-motion="playing"] canvas').first().waitFor().catch(async error=>{
    throw Error(error.message+JSON.stringify(await page.evaluate(()=>({
      flights:window.readFixture.flights, reads:window.readFixture.reads.length,
      motion:document.querySelector('[data-reaction-motion]')?.outerHTML.slice(0,300),
    }))));
  });
  if (process.argv.includes('--reaction-preview')) await page.screenshot({path:'_bin/audit/artifacts/reaction-effect-'+width+'.png'});
  await picker.waitFor({state:'detached'});
  const commands=await page.evaluate(()=>window.readFixture.commands);
  const id='r'+(commands.findIndex(c=>c.action==='reaction.set')+1);
  assert(commands.filter(c=>c.action==='reaction.list').some(c=>c.seqs.includes(1)&&c.seqs.includes(18)),'snapshot should be batched');
  const mine={seq:18,revision:1,seen:0,mine:1,groups:[{sticker:items[0],count:1,chosen:true,latest:0,actors:["fixture"]}]};
  await update(mine,id);
  await page.locator('[data-reaction-motion]').waitFor({state:'detached'});
  await badge.evaluate(el=>{if(el.disabled)throw Error('reaction not acknowledged');});
  await bubble.locator('[data-reaction-avatars] .fui-Avatar').waitFor();
  const incoming={seq:18,revision:2,seen:0,mine:1,groups:[{...mine.groups[0],count:2,latest:2,actors:['fixture','peer']}]};
  const scroller=page.locator('[data-message-history]');
  await scroller.evaluate(el=>{el.scrollTop=0;});
  await page.waitForFunction(()=>document.querySelector('[data-seq="18"]').getBoundingClientRect().top>innerHeight);
  await update(incoming);
  await badge.locator('[data-reaction-avatars] .fui-Avatar').nth(1).waitFor({state:'attached'});
  await update(mine);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  deepStrictEqual(await page.evaluate(()=>window.readFixture.flights),['flight']);
  assert(!(await page.evaluate(()=>window.readFixture.commands.some(c=>c.action==='reaction.seen'))),'offscreen reaction acknowledged');
  await scroller.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  await page.waitForFunction(()=>window.readFixture.commands.some(c=>c.action==='reaction.seen'));
  await page.locator('[data-reaction-motion]').waitFor({state:'detached'});
  await update(incoming);
  await update({...incoming,seen:2});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  deepStrictEqual(await page.evaluate(()=>window.readFixture.flights),['flight','incoming']);
  if (process.argv.includes('--reaction-preview')) await page.screenshot({path:'_bin/audit/artifacts/reaction-pair-'+width+'.png'});
  for (const id of [items[0].id,items[0].reaction.around]) {
    strictEqual(await page.evaluate(id=>window.readFixture.reads.filter(r=>r[0]===id && r[1]==='original').length,id),1);
  }
  assert(await original.evaluate(el=>el.isConnected && el.textContent.startsWith('原消息 18') && !!el.querySelector('[data-reaction-strip]')),'original bubble replaced');
  assert(await page.evaluate(()=>window.readFixture.batches.some(batch=>batch.length>1)), 'picker did not batch');
  const jobs=await page.evaluate(()=>window.packetJobs);
  assert(jobs.some(job=>job[2]>32*1024) && jobs.every(([key,iv,,fields])=>key===32 && iv===32 && fields==='body,id,iv,key'),
    'pack detail did not use the packet-only worker');
  assert(!await page.evaluate(()=>window.probe.includes(18)),'reaction rerendered message content');
  for (const [theme,color] of [['dark','rgb(255, 255, 255)'],['light','rgb(123, 195, 119)']]) {
    await page.emulateMedia({colorScheme:theme,reducedMotion:'no-preference'});
    await page.locator('html[data-theme="'+theme+'"]').waitFor();
    await badge.evaluate(async el=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      await Promise.allSettled(el.getAnimations().map(a=>a.finished));
    });
    strictEqual(await badge.evaluate(el=>getComputedStyle(el).backgroundColor),color,theme+' outgoing background');
    if (process.argv.includes('--reaction-preview')) await page.screenshot({path:'_bin/audit/artifacts/reaction-embedded-'+theme+'-'+width+'.png'});
  }
  await update({...mine,revision:3,groups:[{...mine.groups[0],actors:undefined,count:1}]});
  await badge.getByText('1',{exact:true}).waitFor();
  await update({...mine,revision:4,groups:[{...mine.groups[0],actors:undefined,count:45}]});
  await badge.getByText('45',{exact:true}).waitFor();
  strictEqual(await badge.locator('[data-reaction-avatars]').count(),0);
  await update({...mine,revision:5});
  await badge.click();
  await page.waitForFunction(()=>window.readFixture.commands.at(-1).sticker===null);
  await notify({type:'error',code:'reaction_changed',request_id:'r'+await page.evaluate(()=>window.readFixture.commands.length)});
  await row.locator('[data-reaction-id][aria-pressed=true]').waitFor();
  if (width>767) for (const aim of [246,480,300]) {
    if (aim===300) await page.evaluate(()=>Object.defineProperty(window,'ScrollTimeline',{value:undefined,configurable:true}));
    const history = page.locator('[data-message-history]');
    const seq = await history.evaluate((el,y)=>{
      const buttons = [...el.querySelectorAll('[aria-label="更多消息操作"]')];
      const score = button=>Math.abs(button.getBoundingClientRect().top-y);
      return buttons.sort((a,b)=>score(a)-score(b))[0].closest('[data-seq]').dataset.seq;
    },aim);
    const trigger = page.locator('[data-seq="'+seq+'"]').getByRole('button',{name:'更多消息操作'});
    await trigger.click();
    await waitForEntrance();
    await expand.click();
    await picker.getByRole('button',{name:'收起回应'}).waitFor();
    await waitForPlayback(25,'menu scroll aim='+aim+' seq='+seq);
    await picker.evaluate(node=>Promise.allSettled(node.getAnimations().map(a=>a.finished)));
    await trigger.evaluate(button=>{
      const scroller=button.closest('[data-message-history]');
      const picker=document.querySelector('[data-reaction-picker]');
      const menu=picker.closest('[data-bubble-menu]');
      const y=scroller.scrollTop;
      const top=picker.getBoundingClientRect().top;
      const gap=top-button.getBoundingClientRect().top;
      const movement=picker.closest('[data-reaction-surface]').getAnimations();
      const native=typeof ScrollTimeline==='function' && movement.some(a=>a.timeline instanceof ScrollTimeline);
      const state=window.menuTrace={top,gap,y,placements:0,reads:0,frames:[],native};
      const measure=button.getBoundingClientRect.bind(button);
      button.getBoundingClientRect=()=>{state.reads++;return measure();};
      const changes=new MutationObserver(list=>{state.placements+=list.length;});
      changes.observe(menu,{attributes:true,attributeFilter:['data-popper-placement']});
      let active=true;
      state.finish=()=>{ active=false; changes.disconnect(); delete button.getBoundingClientRect; };
      const frame=()=>{
        const box=picker.getBoundingClientRect();
        const actual=measure().top;
        state.frames.push([scroller.scrollTop,box.top,actual,
          box.top-Math.max(8,Math.min(innerHeight-8-box.height,actual+gap))]);
        if(active) requestAnimationFrame(frame);
      };
      frame();
    });
    const point=await history.evaluate(el=>{
      const r=el.getBoundingClientRect();
      for(let x=r.left+32;x<r.right-10;x+=60) {
        const y=r.top+r.height/2;
        if(el.contains(document.elementFromPoint(x,y)))return {x,y};
      }
      throw Error('no visible history');
    });
    await page.mouse.move(point.x,point.y);
    for (let i=0;i<8;i++) await page.mouse.wheel(0,-5);
    await page.waitForFunction(()=>window.menuTrace.frames.some(frame=>frame[0]<window.menuTrace.y-18)).catch(async e=>{
      throw Error('no wheel movement '+JSON.stringify([point,await page.evaluate(()=>window.menuTrace.frames.slice(-3))]));
    });
    await page.waitForFunction(()=>window.menuTrace.frames.some(frame=>frame[0]<=window.menuTrace.y-38));
    for (let i=0;i<8;i++) await page.mouse.wheel(0,5);
    await page.waitForFunction(()=>Math.abs(document.querySelector('[data-message-history]').scrollTop-window.menuTrace.y)<2).catch(async e=>{
      throw Error('wheel reverse '+JSON.stringify(await page.evaluate(()=>window.menuTrace.frames.slice(-3))));
    });
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const trace=await page.evaluate(()=>{
      const s=window.menuTrace;
      s.finish();
      const samples=s.frames.filter((row,i)=>!i || row[0]!==s.frames[i-1][0]);
      return {...s,frames:samples.slice(0,4),steps:samples.length,
        peak:Math.max(...s.frames.map(row=>Math.abs(row[3])))};
    });
    const evidence=JSON.stringify(trace);
    if (process.argv.includes('--menu-scroll-only')) console.log('reaction menu scroll',evidence);
    assert(trace.steps>=3 && trace.peak<=1 && trace.placements<3 && trace.reads<3,'menu lagged behind history '+evidence);
    if (aim===300) assert(!trace.native,'missing passive fallback coverage');
    if (aim===480) assert(Math.abs(trace.top-428)<2,'fixture did not exercise the viewport edge');
    await picker.getByRole('button',{name:'收起回应'}).click();
    await expand.waitFor();
    await page.keyboard.press('Escape');
    await picker.waitFor({state:'detached'});
  }

  if (width===960 && actualPack) {
    const more=row.getByRole('button',{name:'更多消息操作'});
    await expectConcurrentStickers(more,'[data-reaction-picker]',picker.locator('[data-pack-tile]').first());
    await picker.evaluate(node=>Promise.allSettled(node.getAnimations().map(a=>a.finished)));
    await expectConcurrentStickers(expand,'[data-reaction-picker]',picker.locator('[data-pack-row] [data-pack-tile]').first());

    // Jump to the end, destroy the portal, then reopen at the top. A cached
    // preview must be present even before its row becomes a playback target.
    const tail = grid.locator('[data-pack-row]').last();
    await grid.evaluate(list=>{list.scrollTop=list.scrollHeight;});
    const cover = await tail.locator('button img').first().evaluate(async img=>{
      await img.decode();
      return img.src;
    });
    const distant = grid.locator('[data-pack-row]').first();
    await distant.locator('[data-motion-sticker=poster] img').first().waitFor({state:'attached'});
    await distant.locator('canvas').first().waitFor({state:'detached'});
    await page.mouse.click(2,2);
    await picker.waitFor({state:'detached'});
    await more.click();
    await expand.click();
    strictEqual(await tail.locator('img').first().getAttribute('src'),cover);
    await grid.evaluate(list=>{list.scrollTop=list.scrollHeight;});
    await tail.locator('[data-motion-sticker=playing] canvas').first().waitFor();
    strictEqual(await tail.locator('button img').first().getAttribute('src'),cover);
    await page.mouse.click(2,2);
    await picker.waitFor({state:'detached'});

    const input=page.locator('[data-chat-composer]').getByRole('button',{name:'表情',exact:true});
    const popover=page.locator('[data-input-popover]');
    await page.evaluate(()=>{window.readFixture.api.messageSettings=async()=>({desktop_sticker_direct:true});});
    await input.click();
    await popover.getByRole('button',{name:'贴纸',exact:true}).click();
    await popover.locator('[data-pack-tile] [data-motion-sticker=playing]').first().waitFor();
    await page.mouse.click(2,2);
    await popover.waitFor({state:'detached'});
    await expectConcurrentStickers(input,'[data-input-popover]',popover.locator('[data-pack-tile]').first());
  }
}, {viewport:{width,height:780},hasTouch:width===320,reducedMotion:'no-preference'});

for (const width of [960,320,600]) check('reply always focuses the editor and preserves the draft at '+width, async page => {
  await openHost(page,'/reading');
  const rows = [1,2].map(seq=>({seq,at:1700000000000+seq*1000,sender:'peer',
    ciphertext:sealMessage(Buffer.alloc(256,5),encodePlaintext({salt:0n,sessionId:0n,msgId:0n,seqNo:0,timestamp:0},
      Buffer.from(JSON.stringify({text:seq===1?'超长摘要'.repeat(100):'回复目标 '+seq}))),'server-to-client').toString('base64')}));
  await page.evaluate(rows=>{
    const f=window.readFixture;
    f.sharedChat.subscribe=()=>()=>{};
    f.api.history=async()=>({messages:rows,next_before:1,next_after:2,has_more:false,has_newer:false});
    f.conversationsStore.set({phase:'ready',error:'',conversations:[{conversation_id:'test',peer_account_id:'peer',
      peer_username:'Peer',peer_nickname:'Peer',peer_avatar:null,is_friend:true,presence:'unknown',unread:0,
      last_seq:2,last_message_at:rows[1].at,last_message:null}]});
  }, rows);
  const field=page.getByRole('textbox',{name:'输入消息'});
  const row=seq=>page.locator('[data-seq="'+seq+'"]');
  const reply=page.getByRole('menuitem',{name:'回复',exact:true});
  const preview=page.getByRole('button',{name:'取消回复'});
  const focused=()=>field.evaluate(el=>document.activeElement===el);
  await row(2).waitFor();
  const baseline=await field.boundingBox();
  const checkReply = async () => {
    const slot=page.locator('[data-input-pill] [data-composer-reply]');
    await slot.locator('time').waitFor();
    const pill=page.locator('[data-input-pill]');
    await pill.evaluate(async el=>{await Promise.allSettled(el.getAnimations().map(a=>a.finished));});
    const [box,editor,cancel,bounds]=await Promise.all([slot,field,preview,pill].map(el=>el.boundingBox()));
    assert(box.y+box.height<=editor.y+1 && cancel.x+cancel.width<=bounds.x+bounds.width+1,'long quote displaced editor or dismiss');
    if(width<768) assert(Math.abs(baseline.y-editor.y)<1,'reply moved the bottom input row');
    if(process.argv.includes('--navigation-preview')) await pill.screenshot({path:'.local/diagnosis-composer-'+width+'.png'});
  };
  if(width>767) {
    const quick=seq=>row(seq).getByRole('button',{name:'回复',exact:true}).click();
    await field.evaluate(el=>el.blur());
    await quick(1);
    await preview.waitFor();
    await checkReply();
    assert(await focused(),'desktop reply did not activate the editor');
    await field.evaluate(el=>el.blur());
    await quick(1);
    assert(await focused(),'repeating a reply did not restore focus');
    await field.evaluate(el=>el.blur());
    await row(2).getByRole('button',{name:'更多消息操作'}).click();
    await reply.click();
    await reply.waitFor({state:'hidden'});
    assert(await focused(),'desktop menu reply did not activate the editor');
    await field.fill('一二三');
    await field.evaluate(el=>getSelection().setBaseAndExtent(el.firstChild,1,el.firstChild,2));
    for(const seq of [2,2,1]) {
      await quick(seq);
      assert(await focused() && await page.evaluate(()=>getSelection().toString()==='二'),'reply changed the selection');
    }
    await row(1).getByRole('button',{name:'更多消息操作'}).click();
    await reply.click();
    await reply.waitFor({state:'hidden'});
    assert(await focused(),'menu reply failed to restore the desktop editing session');
    await page.keyboard.insertText('新');
    assert(await field.textContent()==='一新三','reply moved the insertion point');
    await row(1).locator('[data-message-bubble]').press('Enter');
    await reply.press('Enter');
    await reply.waitFor({state:'hidden'});
    assert(await focused(),'keyboard menu reply lost editor focus');
    await page.keyboard.insertText('字');
    assert(await field.textContent()==='一新字三','keyboard menu reply moved the insertion point');

    await preview.click();
    await page.emulateMedia({reducedMotion:'no-preference'});
    const settle = () => page.locator('[data-input-pill]').evaluate(async pill=>{
      await Promise.allSettled(pill.getAnimations().map(animation=>animation.finished));
      await new Promise(resolve=>requestAnimationFrame(resolve));
    });
    await settle();
    // 第二项退场时正好覆盖发送按钮上方的空白。两处点击都会聚焦正文，单看焦点无法区分。
    const send = await page.getByRole('button',{name:'发送',exact:true}).boundingBox();
    const mode = page.getByRole('button',{name:'发送方式'});
    const ctrlEnter = page.locator('[role="menuitemradio"]').filter({hasText:'按 Ctrl+Enter 发送'});
    const enter = page.getByRole('menuitemradio',{name:'按 Enter 发送',exact:true});
    await mode.click();
    await ctrlEnter.click();
    await ctrlEnter.waitFor({state:'detached'});
    await mode.click();
    await enter.click();
    await page.mouse.click(send.x+send.width/2,send.y-12);
    await ctrlEnter.waitFor({state:'detached'});
    await mode.click();
    assert(await enter.getAttribute('aria-checked')==='true',
      'clicking the composer while the menu exits changed the send shortcut');
    await enter.press('Escape');
    await ctrlEnter.waitFor({state:'detached'});
    await field.fill('长草稿'.repeat(200));
    await field.evaluate(el=>{
      getSelection().collapse(el.firstChild,el.firstChild.length);
      el.scrollTop=el.scrollHeight;
    });
    await quick(2);
    await settle();
    const caret=await field.evaluate(el=>{
      const range=getSelection().getRangeAt(0);
      const rect=range.getBoundingClientRect(), box=el.getBoundingClientRect();
      return {inside:el.contains(range.startContainer),top:rect.top-box.top,bottom:rect.bottom-box.bottom,height:rect.height};
    });
    assert(caret.inside && caret.height>0 && caret.top>=-1 && caret.bottom<=1,
      'reply clipped the caret below the editor: '+JSON.stringify(caret));

    // An active editing host can lack a document selection after a native selection change.
    await field.fill('前后');
    await field.evaluate(el=>getSelection().collapse(el.firstChild,1));
    await page.waitForFunction(()=>getSelection().focusOffset===1);
    await settle();
    await field.evaluate(()=>getSelection().removeAllRanges());
    await quick(2);
    await settle();
    const restored=await field.evaluate(el=>document.activeElement===el && el.contains(getSelection().focusNode));
    await page.keyboard.insertText('中');
    const draft=await field.textContent();
    assert(restored && draft==='前中后','reply lost the insertion point: '+JSON.stringify({restored,draft}));

    // A pointer can still move over the fading menu between mouseup and the next keystroke.
    const menu=page.locator('[data-bubble-menu]');
    let typed='';
    for(const [i,seq] of [1,2,2,1].entries()) {
      await row(seq).getByRole('button',{name:'更多消息操作'}).click();
      await reply.hover();
      const box=await reply.boundingBox();
      await reply.click();
      await page.mouse.move(box.x+box.width*.58,box.y+box.height*.6);
      assert(await focused(),'closing reply menu reclaimed focus on mousemove');
      if(i%2) await menu.waitFor({state:'detached'});
      const key='abcd'[i];
      await page.keyboard.press(key);
      typed+=key;
      await menu.waitFor({state:'detached'});
      assert(await focused() && await field.textContent()==='前中'+typed+'后',
        'menu reply lost the next keystroke or changed its position at step '+(i+1));
    }
    const trigger=row(1).getByRole('button',{name:'更多消息操作'});
    await trigger.click();
    await reply.waitFor();
    await page.keyboard.press('Escape');
    await menu.waitFor({state:'detached'});
    assert(await trigger.evaluate(el=>el===document.activeElement),'dismissing without a reply lost the menu trigger');
    return;
  }
  const meta = page.locator('meta[name=viewport]');
  assert((await meta.getAttribute('content')).includes('interactive-widget=resizes-content'),'missing native resize policy');
  // Touch bubbles use user-select:none. A selectable name outside the editor exercises the native selection guard.
  const selectedText=await row(1).locator('[data-message-bubble]').evaluate(el=>{
    const range=document.createRange();
    range.selectNodeContents(document.querySelector('[data-chat-viewport] header'));
    const selection=getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    el.click();
    const text=selection.toString();
    selection.removeAllRanges();
    return text;
  });
  assert(selectedText.includes('Peer'),'selection outside the editor was lost '+JSON.stringify(selectedText));
  assert(!await reply.count(),'selection outside the editor opened a reply menu');
  const touchReply = async seq => {
    await row(seq).locator('[data-message-bubble]').tap();
    await reply.tap();
    await preview.waitFor();
    await reply.waitFor({state:'hidden'});
    assert(await focused(),'touch reply lost focus after menu exit');
  };
  await touchReply(1);
  await checkReply();
  await field.fill('保留草稿');
  await field.evaluate(el=>getSelection().setBaseAndExtent(el.firstChild,0,el.firstChild,2));
  await touchReply(1);
  await page.getByRole('button',{name:'表情',exact:true}).tap();
  await page.locator('[data-input-panel]').waitFor();
  await touchReply(2);
  await page.locator('[data-input-panel]').waitFor({state:'detached'});
  assert(await focused() && await field.textContent()==='保留草稿','panel reply lost editor or draft');
  const geometry=await page.evaluate(async()=>{
    const view=visualViewport;
    const header=document.querySelector('[data-chat-viewport] header');
    const before=header.getBoundingClientRect().height;
    const samples=[];
    for(const [height,offsetTop] of [[618,60],[470,180],[470,374],[844,0]]) {
      for(const [key,value] of Object.entries({height,offsetTop,scale:.8})) Object.defineProperty(view,key,{configurable:true,value});
      view.dispatchEvent(new Event('resize'));
      view.dispatchEvent(new Event('scroll'));
      await new Promise(done=>requestAnimationFrame(done));
      const rect=header.getBoundingClientRect();
      const pill=document.querySelector('[data-input-pill]').getBoundingClientRect();
      samples.push([rect.top-offsetTop, rect.height-before, pill.bottom-offsetTop-height+6, scrollY]);
    }
    for(const key of ['height','offsetTop','scale']) Reflect.deleteProperty(view,key);
    return samples;
  });
  assert(geometry.every(row=>row.every(n=>Math.abs(n)<1)), 'reply moved the header or missed the visible bottom '+JSON.stringify(geometry));
  // Android can return the entire viewport with the original selection still active.
  const dismiss=async()=>{
    const result=await field.evaluateHandle(el=>{
      const active=document.activeElement===el;
      const {anchorNode,anchorOffset,focusNode,focusOffset}=getSelection();
      // A blur followed by focus can dismiss the IME even when the final caret matches.
      const event=active?'blur':'focus';
      let interrupted=false;
      const changed=()=>{ interrupted=true; };
      el.addEventListener(event,changed);
      return ()=>{
        el.removeEventListener(event,changed);
        const selection=getSelection();
        return {
          stable:!interrupted && (document.activeElement===el)===active,
          sameRange:!active || (selection.anchorNode===anchorNode && selection.anchorOffset===anchorOffset &&
            selection.focusNode===focusNode && selection.focusOffset===focusOffset),
        };
      };
    });
    await preview.tap();
    await preview.waitFor({state:'detached'});
    const {stable,sameRange}=await result.evaluate(read=>read());
    await result.dispose();
    assert(await field.textContent()==='保留草稿','cancelling a reply changed the draft');
    assert(stable,'cancelling a reply interrupted editor focus at '+page.viewportSize().height);
    assert(sameRange,'cancelling a reply moved the draft selection');
  };
  await page.setViewportSize({width,height:514});
  await field.evaluate(el=>getSelection().collapse(el.firstChild,2));
  assert(await focused(),'keyboard case needs an active editor');
  await dismiss();
  await page.setViewportSize({width,height:844});
  await touchReply(1);
  await page.setViewportSize({width,height:514});
  await field.evaluate(el=>getSelection().setBaseAndExtent(el.firstChild,1,el.firstChild,3));
  await page.setViewportSize({width,height:844});
  assert(await focused(),'keyboard dismissal case needs a still-focused editor');
  // Resizing a fixture can't model an Android keyboard. Check the tap default separately.
  const tapPrevented=await preview.evaluate(button=>{
    const {left,top}=button.getBoundingClientRect();
    const dispatch=(type,x)=>{
      const touch={identifier:7,clientX:x,clientY:top+5};
      const event=Object.assign(new Event(type,{bubbles:true,cancelable:true}),{
        touches:type==='touchstart'?[touch]:[],changedTouches:[touch],
      });
      button.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const consumed=dispatch('touchstart',left+5);
    dispatch('touchend',left-24);
    return consumed;
  });
  assert(tapPrevented,'a tap on cancel could reactivate the focused editor');
  assert(await preview.isVisible() && await focused(),'sliding off cancel cleared the reply or blurred the editor');
  await dismiss();
  await page.keyboard.insertText('中');
  assert(await field.textContent()==='保中稿','typing after cancel lost the selected draft range');
  await field.fill('保留草稿');
  await touchReply(2);
  await field.evaluate(el=>el.blur());
  await dismiss();
  await touchReply(1);
  await field.evaluate(el=>getSelection().collapse(el.firstChild,2));
  await dismiss();
  const header=page.locator('[data-chat-viewport] header');
  const originalHeight=await header.evaluate(el=>el.getBoundingClientRect().height);
  for (let i=0;i<3;i++) {
    await field.evaluate(el=>el.blur());
    await field.tap();
    await page.setViewportSize({width,height:514});
    const samples=await header.evaluate(async el=>{
      const samples=[];
      for(const [height,offsetTop] of [[184,0],[514,0],[414,100],[514,0]]) {
        for (const [key,value] of Object.entries({height,offsetTop})) Object.defineProperty(visualViewport,key,{configurable:true,value});
        visualViewport.dispatchEvent(new Event('resize'));
        visualViewport.dispatchEvent(new Event('scroll'));
        await new Promise(done=>requestAnimationFrame(done));
        const rect=el.getBoundingClientRect();
        const dock=document.querySelector('[data-input-pill]').getBoundingClientRect();
        samples.push([rect.top-offsetTop,rect.height,dock.bottom,scrollY]);
      }
      for(const key of ['height','offsetTop']) Reflect.deleteProperty(visualViewport,key);
      return samples;
    });
    assert(samples.every(([top,h,bottom,scroll])=>Math.abs(top)<1 && h===originalHeight && Math.abs(bottom-508)<1 && scroll===0),
      'direct edit moved the document or counted the keyboard twice '+JSON.stringify(samples));
    await page.setViewportSize({width,height:844});
  }
  await page.setViewportSize({width:960,height:844});
  await page.waitForFunction(()=>document.querySelector('meta[name=viewport]').content==='width=device-width, initial-scale=1');
  if (await page.evaluate(()=>matchMedia('(pointer: coarse)').matches)) {
    await field.evaluate(el=>{
      getSelection().setBaseAndExtent(el.firstChild,0,el.firstChild,2);
      el.blur();
    });
    await touchReply(2);
  }
}, width===960?{}:{...phone,viewport:{width,height:844},reducedMotion:width===320?'reduce':'no-preference'});

check('native keyboard resize keeps one bottom edge through opening and closing', async page => {
  await page.addInitScript(()=>{
    // A keyboard API may be present without exposing any geometry in native resize mode.
    window.overlayWrites=[];
    const keyboard=navigator.virtualKeyboard ?? new EventTarget();
    if(!navigator.virtualKeyboard) Object.defineProperty(navigator,'virtualKeyboard',{value:keyboard});
    Object.defineProperty(keyboard,'overlaysContent',{get:()=>false,set:v=>window.overlayWrites.push(v)});
  });
  await openHost(page,'/composer');
  const field=page.getByRole('textbox',{name:'输入消息'});
  await field.tap();
  const trace=await page.evaluate(async()=>{
    const stage=document.querySelector('[data-chat-stage]');
    const chat=document.querySelector('[data-chat-viewport]');
    const dock=document.querySelector('[data-input-pill]');
    const history=document.querySelector('[data-message-history]');
    const gap=dock.getBoundingClientRect().bottom-history.getBoundingClientRect().bottom;
    const samples=[];
    const frame=()=>new Promise(done=>requestAnimationFrame(done));
    const visual=(height,offsetTop)=>{
      for(const [key,value] of Object.entries({height,offsetTop})) Object.defineProperty(visualViewport,key,{configurable:true,value});
      visualViewport.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('scroll'));
    };
    for(const reversed of [false,true]) {
      // A real layout contraction, a pan and a lagging visual height can span distinct frames.
      for(const [layout,height,top] of [[730,730,0],[514,344,30],[514,514,0],[514,344,30],
        [650,374,0],[844,374,0],[844,514,0],[844,844,0]]) {
        if(reversed) visual(height,top);
        stage.style.height=layout+'px';
        window.dispatchEvent(new Event('resize'));
        if(!reversed) visual(height,top);
        await frame();
        samples.push([layout-6,dock.getBoundingClientRect().bottom,history.getBoundingClientRect().bottom+gap,
          chat.getBoundingClientRect().top-top,scrollY]);
      }
    }
    // The new visual-only contraction may arrive before the restored layout gets a paint.
    stage.style.height='514px';
    window.dispatchEvent(new Event('resize'));
    visual(514,0);
    await frame();
    stage.style.height='844px';
    window.dispatchEvent(new Event('resize'));
    visual(374,0);
    await frame();
    const visualOnly=dock.getBoundingClientRect().bottom;
    for(const key of ['height','offsetTop']) Reflect.deleteProperty(visualViewport,key);
    stage.style.removeProperty('height');
    window.dispatchEvent(new Event('resize'));
    await frame();
    return {samples,visualOnly};
  });
  assert(trace.samples.every(([expected,bottom,history,top,y])=>Math.abs(bottom-expected)<1 && Math.abs(history-expected)<1 &&
    Math.abs(top)<1 && !y),'native resize moved the bottom twice '+JSON.stringify(trace));
  assert(Math.abs(trace.visualOnly-368)<1,'native resize blocked a subsequent visual-only keyboard');
  for(let i=0;i<3;i++) {
    await page.getByRole('button',{name:'表情',exact:true}).tap();
    await page.waitForFunction(()=>document.querySelector('[data-input-panel]')?.getBoundingClientRect().height>=299);
    await page.getByRole('button',{name:'切换到键盘'}).tap();
    const positions=await page.evaluate(async()=>{
      const stage=document.querySelector('[data-chat-stage]');
      const dock=document.querySelector('[data-input-pill]');
      const values=[];
      for(const height of [740,620,544,514,844]) {
        stage.style.height=height+'px';
        window.dispatchEvent(new Event('resize'));
        await new Promise(done=>requestAnimationFrame(done));
        values.push(Math.round(dock.getBoundingClientRect().bottom));
      }
      stage.style.removeProperty('height');
      return values;
    });
    assert(JSON.stringify(positions)==='[538,538,538,508,838]','panel returned on immediate keyboard close '+positions);
    assert(!await page.locator('[data-input-panel]').count(),'fully covered panel stayed mounted');
  }
  assert(await page.evaluate(()=>window.overlayWrites.length===0),'chat changed native keyboard avoidance');
},phone);

check('zoomed-out keyboard follows the visible area without moving the document', async page => {
  await openHost(page,'/composer');
  const field=page.getByRole('textbox',{name:'输入消息'});
  await field.tap();
  const move=async (height,top,scale)=>page.evaluate(async ({height,top,scale})=>{
    const view=visualViewport;
    for(const [key,value] of Object.entries({height,offsetTop:top,scale})) Object.defineProperty(view,key,{configurable:true,value});
    view.dispatchEvent(new Event('resize'));
    view.dispatchEvent(new Event('scroll'));
    await new Promise(done=>requestAnimationFrame(done));
    const chat=document.querySelector('[data-chat-viewport]').getBoundingClientRect();
    const dock=document.querySelector('[data-input-pill]').getBoundingClientRect();
    return {top:chat.top-top,bottom:dock.bottom-top,root:document.querySelector('#root').clientHeight,scroll:window.scrollY};
  },{height,top,scale});
  for (const scale of [.8,1]) {
    for(const [height,top] of [[700,40],[514,140],[514,330],[514,0],[844,0]]) {
      const pos=await move(height,top,scale);
      assert(Math.abs(pos.top)<1 && Math.abs(pos.bottom-height+6)<1 && pos.root===844 && pos.scroll===0,
        'visual movement displaced the document or covered the field '+JSON.stringify({scale,height,top,pos}));
    }
    await page.getByRole('button',{name:'表情',exact:true}).tap();
    await page.waitForFunction(()=>document.querySelector('[data-input-panel]')?.getBoundingClientRect().height>=299);
    await page.getByRole('button',{name:'切换到键盘'}).tap();
    for (const [height,top] of [[750,50],[640,120],[544,200],[470,285]]) {
      const pos=await move(height,top,scale);
      assert(Math.abs(pos.top)<1 && Math.abs(pos.bottom-(Math.min(height,544)-6))<1,
        'zoomed handoff moved twice '+JSON.stringify({scale,height,top,pos}));
    }
    await page.locator('[data-input-panel]').waitFor({state:'detached'});
    await move(844,0,scale);
  }
},phone);

check('composer keeps the dock between the two endpoints throughout a delayed IME transition', async page => {
  await openHost(page, '/composer');
  await page.getByRole('button', {name:'表情',exact:true}).tap();
  await page.waitForFunction(() => document.querySelector('[data-input-panel]')?.getBoundingClientRect().height >= 299);
  const traces = await page.evaluate(async () => {
    const frame = () => new Promise(done => requestAnimationFrame(done));
    const visual = window.visualViewport;
    const bottom = () => Math.round(document.querySelector('[data-input-pill]').getBoundingClientRect().bottom - visual.offsetTop);
    const resize = (height, offsetTop) => {
      Object.defineProperties(visual, {height:{configurable:true,value:height}, offsetTop:{configurable:true,value:offsetTop}});
      visual.dispatchEvent(new Event('resize'));
      visual.dispatchEvent(new Event('scroll'));
    };
    const traces = [];
    for (const [target, pan] of [[614,0],[494,240],[614,180]]) {
      const start = bottom();
      const samples = [start];
      document.querySelector('[aria-label="切换到键盘"]').click();
      for (let i=0; i<7; i++) { await frame(); samples.push(bottom()); }
      for (const fraction of [.08,.24,.49,.72,.9,1]) {
        resize(Math.round(844+(target-844)*fraction),Math.round(pan*fraction));
        await frame();
        samples.push(bottom());
      }
      const end = performance.now()+400;
      do { await frame(); samples.push(bottom()); } while(performance.now()<end);
      traces.push({start,samples,goal:target-6});
      const reverse = [bottom()];
      document.querySelector('[aria-label="表情"]').click();
      await frame();
      reverse.push(bottom());
      for(const fraction of [.8,.5,.2,0]) {
        resize(Math.round(844+(target-844)*fraction),Math.round(pan*fraction));
        await frame();
        reverse.push(bottom());
      }
      const finish = performance.now()+260;
      do { await frame(); reverse.push(bottom()); } while(performance.now()<finish);
      traces.push({start:target-6,samples:reverse,goal:start});
    }
    return traces;
  });
  for (const {start,samples,goal} of traces) {
    console.log('dock', start, '->', goal, 'range', Math.min(...samples), Math.max(...samples), 'frames', samples.length);
    const direction = Math.sign(goal-start);
    assert(Math.abs(samples[0]-start)<=1 && Math.abs(samples.at(-1)-goal)<=1 &&
      samples.every((v,i)=> !i || direction*(v-samples[i-1]) >= -1) &&
      (Math.abs(goal-start)<2 || samples.some(v=>v>Math.min(start,goal)+1 && v<Math.max(start,goal)-1)), JSON.stringify({start,goal,samples}));
  }
}, phone);

check('keyboard and composer share space when the browser resizes the layout itself', async page => {
  await openHost(page, '/composer');
  await page.getByRole('textbox',{name:'输入消息'}).tap();
  const layout = height => page.setViewportSize({width:390,height});
  await layout(514);
  await page.waitForFunction(()=>document.documentElement.clientHeight===514);
  await page.evaluate(()=>{
    window.positions=[];
    function record() {
      window.positions.push(Math.round(document.querySelector('[data-input-pill]').getBoundingClientRect().bottom));
      window.record=requestAnimationFrame(record);
    }
    record();
    document.querySelector('[aria-label="表情"]').click();
  });
  const pause = ms => page.evaluate(ms=>new Promise(resolve=>setTimeout(resolve,ms)),ms);
  await pause(170);
  for (const height of [575,682,761,844]) await layout(height);
  await pause(280);
  const forward = await page.evaluate(()=>{
    const positions=window.positions;
    window.positions=[];
    document.querySelector('[aria-label="切换到键盘"]').click();
    return positions;
  });
  await pause(440);
  await layout(750);
  await pause(115);
  await layout(614);
  await pause(410);
  const backward = await page.evaluate(()=>{cancelAnimationFrame(window.record);return window.positions;});
  for (const [samples,from,to] of [[forward,508,538],[backward,538,608]]) {
    const low=Math.min(...samples), high=Math.max(...samples);
    console.log('layout dock',from,'->',to,'range',low,high);
    assert(Math.abs(samples[0]-from)<=1 && Math.abs(samples.at(-1)-to)<=1 && low>=from-1 && high<=to+1 &&
      samples.every((y,i)=>!i || y>=samples[i-1]-1), JSON.stringify(samples));
  }
  await layout(844);
  await page.getByRole('button',{name:'表情',exact:true}).tap();
  await page.waitForFunction(()=>document.querySelector('[data-input-panel]')?.getBoundingClientRect().height>=299);
  await page.getByRole('button',{name:'切换到键盘'}).tap();
  await layout(735);
  await page.getByRole('button',{name:'表情',exact:true}).tap();
  await layout(844);
  await pause(680);
  const reopened = await page.locator('[data-input-panel]').evaluate(node=>({
    height:node.getBoundingClientRect().height, inert:!!node.closest('[inert]'),
  }));
  assert(Math.abs(reopened.height-300)<1 && !reopened.inert,'previous handoff closed a reopened panel');
}, phone);

check('keyboard handoff never crops an already resized chat a second time', async page => {
  await openHost(page, '/composer');
  const layout = height => page.setViewportSize({width:354,height});
  await layout(616);
  await page.getByRole('button',{name:'表情',exact:true}).tap();
  await page.waitForFunction(()=>document.querySelector('[data-input-panel]')?.getBoundingClientRect().height>=299);
  await page.evaluate(()=>{
    window.track=[];
    function record() {
      const chat=document.querySelector('[data-chat-viewport]');
      window.track.push([chat.parentElement.clientHeight,chat.clientHeight,
        Math.round(document.querySelector('[data-input-pill]').getBoundingClientRect().bottom)]);
      window.record=requestAnimationFrame(record);
    }
    record();
  });
  await page.getByRole('button',{name:'切换到键盘'}).tap();
  await layout(389);
  const report = height => page.evaluate(async height=>{
    const visual=window.visualViewport;
    if (height === null) Reflect.deleteProperty(visual,'height');
    else Object.defineProperty(visual,'height',{configurable:true,value:height});
    visual.dispatchEvent(new Event('resize'));
    for (let i=0;i<3;i++) await new Promise(resolve=>requestAnimationFrame(resolve));
  },height);
  // The layout has lost 227 px. An intermediate visual viewport subtracts that inset again.
  await report(162);
  await report(164.5);
  await report(null);
  await page.locator('[data-input-panel]').waitFor({state:'detached'});
  const samples=await page.evaluate(()=>{cancelAnimationFrame(window.record);return window.track;});
  const last=samples.at(-1);
  const trajectory = samples.map(([, , y])=>y);
  console.log('overlapping resize',trajectory[0],'->',last[2],'range',Math.min(...trajectory),Math.max(...trajectory));
  assert(last[0]===389 && last[2]===383 &&
    samples.some(([, , y])=>y>311 && y<382) &&
    samples.every(([stage,chat,y],i)=>stage===chat && y>=309 && y<=384 && (!i || y>=samples[i-1][2]-1)),
    JSON.stringify(samples));
  await page.evaluate(()=>{
    Object.defineProperty(visualViewport,'offsetTop',{configurable:true,value:85});
    visualViewport.dispatchEvent(new Event('scroll'));
  });
  await report(304);
  const panned=await page.locator('[data-chat-viewport]').boundingBox();
  assert(panned?.y===85 && panned.height===304,'panned viewport was ignored after layout resize');
  await page.evaluate(()=>Reflect.deleteProperty(visualViewport,'offsetTop'));
  await report(null);
  await layout(616);
  await report(162);
  assert(await page.locator('[data-chat-viewport]').evaluate(el=>el.clientHeight===162),'legitimate visual-only resize lost');
  await report(null);
  await page.getByRole('button',{name:'表情',exact:true}).tap();
  await page.waitForFunction(()=>document.querySelector('[data-input-panel]')?.getBoundingClientRect().height>=299);
  await page.getByRole('button',{name:'切换到键盘'}).tap();
  const first=await page.evaluate(async ()=>{
    const chat=document.querySelector('[data-chat-viewport]');
    chat.parentElement.style.height='389px';
    window.dispatchEvent(new Event('resize'));
    const samples=[];
    for(let i=0;i<4;i++) {
      await new Promise(resolve=>requestAnimationFrame(resolve));
      samples.push(document.querySelector('[data-input-pill]').getBoundingClientRect().bottom);
    }
    return samples;
  });
  assert(first.every(y=>Math.abs(y-310)<1),'stage changed before dvh '+JSON.stringify(first));
}, phone);

check('native chooser leaves the resized editing window before launch and resumes once in foreground', async page => {
  await openHost(page, '/composer');
  const field = page.getByRole('textbox',{name:'输入消息'});
  const button = page.getByRole('button',{name:'选择图片'});
  const focused = () => field.evaluate(el=>document.activeElement===el);
  await field.tap();
  await field.evaluate(el=>{
    window.chooserFocus = [];
    for (const name of ['blur','focus']) el.addEventListener(name,()=>window.chooserFocus.push(name));
    window.launches = [];
    document.querySelector('[data-chat-composer] input[type=file]').addEventListener('click',()=>{
      window.launches.push([document.activeElement===el,document.querySelector('[data-chat-stage]').clientHeight]);
    });
  });
  const layout = async height => {
    await page.setViewportSize({width:390,height});
    await page.waitForFunction(h=>document.querySelector('[data-chat-stage]').clientHeight===h,height);
  };
  await layout(514);
  const pending = page.waitForEvent('filechooser');
  await button.tap();
  for (const h of [610,765,844]) await layout(h);
  const chooser = await pending;
  const launches = await page.evaluate(()=>window.launches);
  console.log('chooser launch [editing, height]',JSON.stringify(launches));
  assert(JSON.stringify(launches)==='[[false,844]]','launched over the keyboard '+JSON.stringify(launches));
  await page.evaluate(()=>{
    Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>false});
    window.dispatchEvent(new Event('blur'));
  });
  const gif = {mimeType:'image/gif',buffer:Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')};
  await chooser.setFiles(['one','two'].map(name=>({...gif,name:name+'.gif'})));
  await page.getByAltText('two.gif').waitFor();
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  assert(!await focused(),'visible page without window focus claimed the editor');
  await page.evaluate(()=>{
    Reflect.deleteProperty(document,'hasFocus');
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
  });
  assert(await focused() && await page.evaluate(()=>window.chooserFocus.join(',')==='blur,focus'),
    'missing or repeated editing session after file selection');
  await page.keyboard.type('a');
  assert(await field.textContent()==='a','typing did not resume at returned caret');
  await page.keyboard.press('Backspace');
  const [second] = await Promise.all([page.waitForEvent('filechooser'),button.tap()]);
  await button.focus();
  await second.element().dispatchEvent('cancel');
  assert(await button.evaluate(el=>el===document.activeElement),'cancel stole focus from another control');
  await field.tap();
  await layout(514);
  await button.tap();
  await field.tap();
  await layout(844);
  await page.evaluate(()=>new Promise(done=>setTimeout(done,500)));
  assert(await focused() && await page.evaluate(()=>window.launches.length===2),'interrupted chooser opened late');
}, phone);

check('native chooser return ignores stale viewport until the next edit', async page => {
  await openHost(page, '/composer');
  const field = page.getByRole('textbox',{name:'输入消息'});
  await field.tap();
  const resize = height => page.evaluate(async height => {
    Object.defineProperty(visualViewport,'height',{value:height,configurable:true});
    visualViewport.dispatchEvent(new Event('resize'));
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    return document.querySelector('[data-chat-viewport]').clientHeight;
  }, height);
  for (const cancel of [false,true]) {
    assert(await resize(510) === 510,'initial keyboard');
    const opening = page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'选择图片'}).tap();
    if (!cancel) {
      assert(await resize(635)===635,'editor dropped behind a partially closed keyboard');
      await resize(844);
    }
    const chooser = await opening;
    assert(!await field.evaluate(el=>el===document.activeElement),'native chooser kept an editing session');
    if (cancel) await resize(844);
    if (cancel) await chooser.element().dispatchEvent('cancel');
    else await chooser.setFiles({ name:'fixture.gif',mimeType:'image/gif',buffer:Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64') });
    const height = await resize(508.75);
    assert(height===844 && await field.evaluate(el=>el===document.activeElement),'stale chooser height '+height);
    assert(await resize(510)===844,'old keyboard was reapplied on scroll');
    await field.tap();
    assert(await resize(844)===844 && await resize(510)===510,'fresh keyboard');
  }
  await field.evaluate(el=>el.blur());
  await resize(844);
  const [other] = await Promise.all([page.waitForEvent('filechooser'),page.getByRole('button',{name:'选择图片'}).tap()]);
  await other.element().dispatchEvent('cancel');
  assert(await resize(509)===844 && !await field.evaluate(el=>el===document.activeElement),'unfocused chooser restored the IME');
}, phone);

check('settings page and embedded SDK surface become interactive and recover from lost ready', async page => {
  await openHost(page, '/settings');
  const enter = path => page.locator('[data-settings-mobile-root] a[href="'+path+'"]').tap();
  const active = async () => {
    const frame = page.locator('[data-plugin-viewport] iframe[data-themed=true]');
    await frame.waitFor({timeout:2500});
    assert(!await frame.evaluate(el=>el.inert || !!el.parentElement.querySelector('[aria-label="正在加载"]')), 'loader still active');
    const action = page.frameLocator('iframe').getByRole('button',{name:'ready'});
    await action.tap();
    await page.frameLocator('iframe').getByRole('button',{name:'pressed'}).waitFor();
    if (page.url().endsWith(path)) {
      await page.getByRole('button',{name:'更多操作'}).tap();
      await page.getByRole('menuitem',{name:'Inspect'}).tap();
      await page.frameLocator('iframe').getByRole('button',{name:'menu',exact:true}).waitFor();
    }
  };
  const path = '/settings/plugins/fixture.host/settings';
  for (const to of [path,'/settings/appearance']) {
    await enter(to);
    await active();
    await page.evaluate(()=>window.go('/settings'));
    // PageTransition keeps the departing iframe alive until its exit completes.
    // The lost-ready listener below must only observe the next document.
    await page.locator('[data-plugin-viewport] iframe').waitFor({state:'detached'});
    await page.locator('[data-settings-mobile-root]').waitFor();
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.evaluate(()=>{
    window.addEventListener('message',event=>{
      const frame = document.querySelector('[data-plugin-viewport] iframe');
      if (!window.held && frame && event.source===frame.contentWindow && event.data?.source==='closechat.plugin' && event.data.type==='ready') {
        event.stopImmediatePropagation();
        window.held=frame;
        window.postMessage({source:'closechat.plugin',type:'ready'},'*');
      }
    },true);
  });
  await enter(path);
  await page.waitForFunction(()=>!!window.held);
  assert(await page.evaluate(()=>window.held.inert && getComputedStyle(window.held).visibility==='visible'), 'frame must lay out under the cover');
  await page.getByRole('alert').getByRole('button',{name:'重新加载'}).tap({timeout:11000});
  await active();
  assert(await page.evaluate(()=>!window.held.isConnected),'retry retained previous document');
}, phone);

check('sandboxed plugin surface runs its own HTML, theme tokens and message bridge', async page => {
  const root = mkdtempSync(join(tmpdir(), 'closechat-surface-browser-'));
  try {
    mkdirSync(join(root, 'ui', 'panel'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'surface-browser', version: '1.0.0', private: true }));
    writeFileSync(join(root, 'README.md'), '# Surface browser fixture\n');
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({
      id: 'fixture.browser-surface', name: '界面浏览器夹具', author: 'Fixture', description: '浏览器隔离界面夹具', version: '1.0.0', apiVersion: 1,
      engines: { client: '^1.0.0' }, platforms: ['web'], requires: [], optional: [],
      permissions: ['ui.surface.v1', 'settings.page.v1'],
      client: { slots: ['settings.page'], surfaces: [{ id: 'settings', title: '设置', slot: 'settings.page', entry: 'ui/panel/index.html' }] },
    }));
    writeFileSync(join(root, 'ui', 'panel', 'index.html'), [
      '<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="./panel.css"></head><body>',
      '<div id="out">waiting</div><script type="module" src="./panel.ts"></script></body></html>',
    ].join('\n'));
    writeFileSync(join(root, 'ui', 'panel', 'panel.css'), 'body{color:var(--cc-colorNeutralForeground1,#000)}');
    writeFileSync(join(root, 'ui', 'panel', 'panel.ts'), [
      'const host=window.closechat;',
      '(async()=>{const init=await host.ready;const out=document.getElementById("out");if(out)out.textContent=init.theme.tokens.colorBrandBackground;',
      'await host.storage.set("seed","ok");await host.storage.get("seed");await host.local.set("publicComputer",true);await host.local.get("publicComputer");',
      'await host.passkey.create({});await host.copy("ok");await host.toast("success","已保存");',
      'await host.navigate("/settings");await host.theme.setAccent("fixture.browser-surface/ocean");host.resize(180);})();',
    ].join(''));
    const { bundle } = await compile(root, false);
    const document = sealSurfaceDocument(bundle.client.surfaces[0].html);
    await page.setContent('<main></main>');
    await page.evaluate((html) => {
      const frame = document.createElement('iframe');
      frame.id = 'plugin-frame';
      frame.sandbox = 'allow-scripts';
      frame.srcdoc = html;
      const bridge = [];
      window.__surfaceBridge = bridge;
      window.addEventListener('message', event => {
        if (event.source !== frame.contentWindow) return;
        const message = event.data;
        if (!message || message.source !== 'closechat.plugin') return;
        if (message.type === 'ready') {
          frame.contentWindow.postMessage({ source: 'closechat.host', type: 'event', event: 'init', data: {
            plugin: { id: 'fixture.browser-surface', name: '界面浏览器夹具', version: '1.0.0' },
            surface: { id: 'settings', title: '设置' },
            theme: { mode: 'dark', preference: 'dark', accent: 'fixture.browser-surface/ocean', options: [],
              tokens: { colorBrandBackground: '#123456', colorNeutralForeground1: '#fefefe' } },
          } }, '*');
          return;
        }
        if (message.type !== 'request') return;
        bridge.push({ method: message.method, args: message.args });
        const value = message.method === 'storage.get' ? 'ok' : message.method === 'theme.get' ? {} : true;
        frame.contentWindow.postMessage({ source: 'closechat.host', type: 'response', id: message.id, ok: true, value }, '*');
      });
      document.querySelector('main').append(frame);
    }, document);
    const frame = page.frameLocator('#plugin-frame');
    await frame.locator('#out').waitFor();
    assert((await frame.locator('#out').textContent()) === '#123456', 'theme token was not delivered to the frame');
    assert((await frame.locator('body').evaluate(node => getComputedStyle(node).color)) === 'rgb(254, 254, 254)', 'host theme CSS variables were not applied');
    await page.waitForFunction(() => (window.__surfaceBridge ?? []).some(item => item.method === 'resize' && item.args.height === 180));
    const methods = await page.evaluate(() => (window.__surfaceBridge ?? []).map(item => item.method));
    for (const method of ['storage.set', 'storage.get', 'local.set', 'local.get', 'passkey.create', 'copy', 'toast', 'navigate', 'theme.setAccent', 'resize']) assert(methods.includes(method), 'bridge method missing: ' + method);
    const blocked = await frame.locator('body').evaluate(() => { try { return typeof window.parent.document; } catch { return 'blocked'; } });
    assert(blocked === 'blocked', 'sandbox exposed the parent document');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const fixtureSource = readFileSync(fileURLToPath(new URL('../packages/api-server/tests/chat.browser-fixture.ts', import.meta.url)), 'utf8');
const secrecy = fixtureSource.split("mark('transport secrecy');")[1]?.split("mark('history');")[0] ?? '';
const responsePromise = secrecy.indexOf('const listResponse = desktop.waitForResponse(');
const reloadTrigger = secrecy.indexOf('await desktop.reload();');
const responseConsumed = secrecy.indexOf('await (await listResponse).text()');
check('register list response before triggering reload', async () => {
  assert(responsePromise >= 0 && reloadTrigger > responsePromise && responseConsumed > reloadTrigger,
    'register waitForResponse without await, trigger reload, then await the response');
});

const failures = [];
let contractsRun = 0;

async function runEngine(engine, browser) {
  for (const { name, run, options } of checks) {
    if (process.argv.includes('--about-only') && !/^(chat about|admin console)/.test(name)) continue;
    if (process.argv.includes('--navigation-only') && !/^(workspace navigation|admin console|community views)/.test(name)) continue;
    if (process.argv.includes('--community-only') && !name.startsWith('community views')) continue;
    if (process.argv.includes('--directory-only') && !/^community views .*(add friend|user lookup)/.test(name)) continue;
    if (process.argv.includes('--pack-cache-only') && !/^(cache prototype |sticker pack cache |visible cache cleanup )/.test(name)) continue;
    if (process.argv.includes('--stickers-only') && !name.startsWith('sticker ')) continue;
    if (process.argv.includes('--admin-only') && !name.startsWith('admin console')) continue;
    if (process.argv.includes('--built-pack') && !name.startsWith('reaction picker')) continue;
    if (process.argv.includes('--menu-scroll-only') && (!name.startsWith('reaction picker') || !name.endsWith('960'))) continue;
    if (process.argv.includes('--reaction-follow-only') && !name.startsWith('reaction history')) continue;
    if (process.argv.includes('--reaction-profile') && (engine!=='chromium' || !name.startsWith('reaction picker') || !name.endsWith('960'))) continue;
    if (process.argv.includes('--reactions-only') && !name.startsWith('reaction ')) continue;
    if (process.argv.includes('--reply-only') && !/^(reply |chat prototype|mobile replies )/.test(name)) continue;
    if (process.argv.includes('--history-only') && !/^(long chat history|unread replies|cumulative HTTP|chat clock|history cache|reply |mobile replies )/.test(name)) continue;
    const context = await browser.newContext({ viewport: { width: 960, height: 780 }, reducedMotion: 'reduce', ...options });
    const page = await context.newPage();
    const label = engine + ' · ' + name;
    try {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      await page.setContent(page_html);
      try { await run(page); } catch (error) {
        throw new Error((error instanceof Error ? error.message : String(error)) + (errors.length ? ' | page errors: ' + errors.join(' / ') : ''));
      }
      contractsRun++;
      console.log('ok   ' + label);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(label + ': ' + message);
      console.log('FAIL ' + label + ': ' + message);
    } finally { await context.close(); }
  }
  await browser.close();
}

const channel = process.env.CLOSECHAT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined);
// Playwright's Windows Edge channel crashes creating an opaque-origin sandbox iframe when site isolation trials are active.
const edgeArgs = process.platform === 'win32' && channel ? ['--disable-site-isolation-trials'] : [];
await runEngine('chromium', await chromium.launch({ ...(channel ? { channel } : {}), ...(edgeArgs.length ? { args: edgeArgs } : {}) }));

// 同一组契约在 WebKit 上再跑一遍：Safari/iOS 的克隆、选择区与 DPI 行为与 Chromium 不同。
const requireWebkit = process.env.CLOSECHAT_BROWSER_REQUIRE_WEBKIT === '1';
try {
  await runEngine('webkit', await webkit.launch());
} catch (error) {
  if (requireWebkit) throw error;
  console.log('skip webkit · ' + (error instanceof Error ? error.message.split('\n')[0] : String(error)));
}
if (failures.length) { console.error('\n' + failures.join('\n')); process.exitCode = 1; }
else console.log('\n' + contractsRun + ' fixture contracts hold (' + (process.argv.some(arg=>arg.endsWith('-only')) ? 'filtered' : checks.length+' per engine') + ')');
