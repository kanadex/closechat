#!/usr/bin/env node
/*
 * Contract check for the browser fixture without MySQL, Redis or MinIO.
 * It mirrors the DOM shapes and the assertions the fixture relies on, so selector and
 * evaluation mistakes fail here instead of in CI. Run: node scripts/check-browser-fixture.mjs
 */
import { chromium, webkit } from '../packages/api-server/node_modules/playwright/index.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../plugins/sdk/cli.mjs';
import { sealSurfaceDocument } from '../packages/plugin-loader/ui-surface.ts';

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
const check = (name, run) => checks.push({ name, run });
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
    assert(await keys.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length === 7), 'symbol grid columns');
    await keys.locator('button').first().click();
    assert((await page.locator('#msg-input').textContent()).includes('😘'), 'symbol did not enter the editor');
    await page.locator('.picker footer').getByText('GIF', { exact: true }).click();
    assert(await keys.locator('img').count() > 0, 'account library is empty');
    await keys.locator('button').first().click();
    assert((await page.locator('#msg-input').textContent()).includes('😘'), 'library send changed the draft');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const motion = await page.evaluate(() => {
      document.querySelector('#btn-send').click();
      const bubble = document.querySelector('.bubble.own[data-sending-motion]');
      const keys = bubble?.getAnimations()[0]?.effect.getKeyframes();
      return keys?.map(key => [parseFloat(key.left), parseFloat(key.width)]);
    });
    assert(motion?.length >= 7 && motion[0][1] > motion.at(-1)[1], 'missing in-composer bubble contraction');
    assert(Math.abs(motion[0][0] + motion[0][1] - motion[1][0] - motion[1][1]) < 1, 'right edge moved too early');
    await page.locator('[data-sending-motion]').waitFor({ state: 'detached' });
  }
  await page.locator('[data-width="960"]').click();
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
    section { height:42px; padding:0 42px; display:flex; align-items:center }
    [data-row-key] { display:flex; flex-direction:row-reverse; gap:10px; padding:0 16px 8px }
    [data-message-bubble] { width:204px; background:#dfd; border-radius:8px; overflow:hidden }
    [data-reply-to] { height:30px } [data-media-preview] { height:140px }
  </style><main data-message-history></main>
  <footer><aside></aside><section><div contenteditable>发送</div></section></footer>`);
  const results = await page.evaluate(async code => {
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const motion = await import(url).finally(() => URL.revokeObjectURL(url));
    const list = document.querySelector('main');
    const pane = document.querySelector('footer');
    const editor = pane.querySelector('[contenteditable]');
    const shelf = pane.querySelector('aside');
    const samples = [];
    for (const early of [false, true]) for (const height of [36, 91, 127]) {
      const id = String(samples.length);
      list.replaceChildren();
      shelf.style.height = height + 'px';
      let accepted = false;
      const accept = () => { accepted = true; };
      const release = () => {
        shelf.style.height = '0px';
        motion.composerReleased(pane, id);
      };
      motion.measureSend(pane, editor, id, accept);
      if (early) { accept(); release(); }
      list.innerHTML = '<div data-row-key="local:' + id + '" data-send-state="sending">' +
        '<span style="width:36px"></span><div><div><div data-message-bubble>' +
        (height === 91 ? '' : '<div data-reply-to>对方</div><span data-send-text>发送</span>') +
        (height === 36 ? '' : '<div data-media-preview></div>') +
        '</div></div><div style="height:26px"></div></div></div>';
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
      flight.pause();
      flight.currentTime = 239;
      const end = rect();
      flight.finish();
      await flight.finished;
      const final = rect();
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
  for (const { name, run } of checks) {
    const page = await browser.newPage({ viewport: { width: 960, height: 780 }, reducedMotion: 'reduce' });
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
    } finally { await page.close(); }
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
else console.log('\n' + contractsRun + ' fixture contracts hold (' + checks.length + ' per engine)');
