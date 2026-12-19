import manifest from '../../manifest.json' with { type: 'json' };
import type { SurfaceInit, SurfaceTheme } from '@closechat/plugin-sdk';

const host = window.closechat;
const root = document.getElementById('choices');
let pluginId = '';
let current = '';
let busy = false;
const options = manifest.client.colors.map(([id,label,color]) => ({ id:id!, label:label!, color:color! }));
const buttons = new Map<string,HTMLButtonElement>();

function resize() {
  const height = Math.ceil(document.body.getBoundingClientRect().height);
  if (height > 0) host.resize(height);
}

function update(theme?: SurfaceTheme) {
  if (theme) current = theme.accent;
  for (const { id, label } of options) {
    const button = buttons.get(id)!;
    const selected = pluginId + '/' + id === current;
    button.setAttribute('aria-disabled', String(busy));
    button.setAttribute('aria-pressed', String(selected));
    button.setAttribute('aria-label', label + (selected ? '（已选择）' : ''));
  }
  requestAnimationFrame(resize);
}

function render() {
  if (!root) throw Error('missing_root');
  for (const option of options) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'choice';
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.backgroundColor = option.color;
    swatch.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = option.label;
    button.append(swatch, label);
    button.addEventListener('click', () => void choose(option.id));
    buttons.set(option.id, button);
    root.append(button);
  }
}

async function choose(id: string) {
  const key = pluginId + '/' + id;
  if (busy || key === current || !buttons.has(id)) return;
  busy = true;
  update();
  try {
    await host.theme.setAccent(key);
    current = key;
    void host.log('saved').catch(()=>{});
  } catch {
    void host.log('failed').catch(()=>{});
    await host.toast('error', '无法保存强调色');
  } finally {
    busy = false;
    update();
  }
}

async function start() {
  if (!host) throw Error('host_required');
  const init = await host.ready as SurfaceInit;
  pluginId = init.plugin.id;
  render();
  update(init.theme);
  host.theme.onChange(update);
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resize).observe(document.body);
}

void start();
