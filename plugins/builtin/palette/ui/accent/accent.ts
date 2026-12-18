import type { SurfaceInit, SurfaceTheme } from '@closechat/plugin-sdk';

const host = window.closechat;
const root = document.getElementById('choices');
let pluginId = '';
let current = '';
let busy = false;
let latest: SurfaceTheme | undefined;

function resize() {
  const height = Math.ceil(document.body.getBoundingClientRect().height);
  if (height > 0) host.resize(height);
}

function render(theme: SurfaceTheme) {
  latest = theme;
  if (!root) return;
  const options = theme.options.filter(option => option.id.startsWith(pluginId + '/'));
  root.replaceChildren(...options.map(option => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'choice';
    button.disabled = busy;
    button.setAttribute('aria-pressed', String(option.id === current));
    button.setAttribute('aria-label', option.label + (option.id === current ? '（已选择）' : ''));
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.backgroundColor = option.color;
    swatch.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = option.label;
    button.append(swatch, label);
    button.addEventListener('click', () => void choose(option.id));
    return button;
  }));
  requestAnimationFrame(resize);
}

async function choose(id: string) {
  const theme = latest;
  if (busy || id === current || !theme || !theme.options.some(option => option.id === id)) return;
  busy = true;
  render(theme);
  try {
    await host.theme.setAccent(id);
    current = id;
  } catch {
    await host.toast('error', '无法保存强调色');
  } finally {
    busy = false;
    if (latest) render(latest);
  }
}

async function start() {
  if (!host) throw Error('host_required');
  const init = await host.ready as SurfaceInit;
  pluginId = init.plugin.id;
  current = init.theme.accent;
  render(init.theme);
  host.theme.onChange(theme => { current = theme.accent; render(theme); });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resize).observe(document.body);
}

void start();
