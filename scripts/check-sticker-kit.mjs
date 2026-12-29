/** Run the same edits against an extracted toolkit or the local workspace, without the chat service. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, webkit } from '../packages/api-server/node_modules/playwright/index.mjs';
import { openPack } from '../packages/api-server/src/media/sticker-archive.ts';

const cli = resolve(process.argv[2] ?? '.', 'dev/sticker-kit/cli.mjs');
const run = (cwd, ...args) => execFileSync(process.execPath, [cli, ...args], { cwd, stdio: 'pipe' });

async function check(engine) {
  const work = mkdtempSync(join(tmpdir(), 'clct-preview-'));
  const root = join(work, 'paper');
  const channel = process.env.CLOSECHAT_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined);
  const browser = await engine.launch(engine === chromium && channel ? {channel} : {});
  let service;
  try {
    run(work, 'init', root);
    const json = join(root, 'json/bounce.json');
    const cover = join(root, 'thumbs/bounce.svg');
    const manifest = join(root, 'manifest.json');
    const original = JSON.parse(readFileSync(json, 'utf8'));
    const pack = JSON.parse(readFileSync(manifest, 'utf8'));
    service = spawn(process.execPath, [cli, 'dev', root], { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] });
    const [buffer] = await once(service.stdout, 'data', { signal: AbortSignal.timeout(15000) });
    const url = buffer.toString().trim();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForSelector('#canvas svg path');
    const started = await page.evaluate(() => performance.timeOrigin);
    const timeline = page.getByRole('slider');
    await timeline.focus();
    await page.keyboard.press('ArrowRight');
    await page.getByLabel('播放速度').selectOption('.5');
    await page.getByLabel('搜索贴纸').fill('bounce');
    const image = page.locator('#list img');
    const initial = await image.getAttribute('src');
    assert.equal(await timeline.inputValue(), '1');

    writeFileSync(json, '{');
    await page.getByRole('alert').filter({ hasText: 'json/bounce.json' }).waitFor();
    assert.equal(await page.locator('#canvas svg').count(), 1);
    assert.equal(await page.locator('#pack').getAttribute('href'), null);
    writeFileSync(json + '.tmp', JSON.stringify({ ...original, op: 48 }));
    renameSync(json + '.tmp', json);
    await page.waitForSelector('#timeline[max="47"]');
    await page.locator('#notice').waitFor({ state: 'hidden' });
    assert.equal(await timeline.inputValue(), '1');
    assert.equal(await page.getByLabel('播放速度').inputValue(), '.5');
    assert.equal(await page.getByLabel('搜索贴纸').inputValue(), 'bounce');
    assert.equal(await image.getAttribute('src'), initial);

    writeFileSync(cover, readFileSync(cover, 'utf8').replace('#ffb728', '#2882ff'));
    await page.waitForFunction(old => {
      const img = document.querySelector('#list img');
      return img && img.getAttribute('src') !== old && img.naturalWidth === 160;
    }, initial);
    await page.locator('#react').click();
    await page.waitForSelector('#around svg path');
    await page.waitForSelector('#center svg path');
    await page.locator('#react').click();
    await page.waitForSelector('#timeline[max="47"]');
    assert.equal(await timeline.inputValue(), '1');
    mkdirSync(join(root, 'around'));
    writeFileSync(join(root, 'around/bounce.json'), JSON.stringify(original));
    await page.locator('#react').click();
    await page.locator('#generic').waitFor({ state: 'visible' });
    await page.locator('#generic').click();
    await page.locator('#generic').click();
    await page.locator('#react').click();
    pack.title = '共创贴纸';
    pack.items[0].name = '小球';
    writeFileSync(manifest, JSON.stringify(pack));
    await page.getByRole('heading', { name: '小球' }).waitFor();
    assert.equal(await page.evaluate(() => performance.timeOrigin), started);
    const archiveUrl = await page.locator('#pack').getAttribute('href');
    const bytes = await (await page.request.get(new URL(archiveUrl, url).href)).body();
    const { summary } = openPack(bytes);
    assert.equal(summary.title, pack.title);
    assert.match(summary.featured[0].reaction.around, /^pack-[a-f0-9]{64}$/);
    assert.equal(summary.revision + '.ccpack', archiveUrl);
    run(work, 'build', root);
    assert.deepEqual(readFileSync(join(work, 'dist', archiveUrl)), bytes);
    run(work, 'preview', join(work, 'dist', archiveUrl), '--out', 'review');
    await page.goto(pathToFileURL(join(work, 'review/index.html')).href);
    await page.waitForSelector('#canvas svg path');
    await page.getByRole('button', { name: '播放', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#timeline').valueAsNumber > 2);
    await page.getByRole('button', { name: '暂停', exact: true }).click();
    for (const width of [320, 600, 960, 1320]) {
      await page.setViewportSize({ width, height: 800 });
      assert.ok(await page.evaluate(() => {
        const rect = id => document.getElementById(id).getBoundingClientRect();
        return document.body.scrollWidth <= innerWidth && rect('time').right <= rect('prev').left
          && rect('next').right <= rect('rate').left;
      }), 'layout at ' + width);
    }
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'live edits, recovery, archive parity, offline playback and layout passed');
  } finally {
    await browser.close();
    if (service && service.exitCode === null) {
      const stopped = once(service, 'exit');
      service.kill();
      await stopped;
    }
    rmSync(work, { recursive: true, force: true });
  }
}

for (const engine of [chromium, webkit]) await check(engine);
