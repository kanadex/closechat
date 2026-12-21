/*
 * 桌面弹层和移动底栏共用选择器。移动端输入面板与系统键盘共用底部空间。切换期间保留较高的一方，避免输入栏先落下再弹起。
 * 按固定行距保留整张字符表的滚动范围，只排版视口和缓冲行。内置字符只写进编辑区，账号表情沿用桌面表情库。最近使用仅保存在当前会话组件中。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { GlyphBatch, GlyphSheet } from './symbol-worker.ts';
import { flushSync } from 'react-dom';
import { Button, Input, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import {
  AnimalCatRegular, BackspaceRegular, EmojiRegular, FlagRegular, FoodAppleRegular, HeartRegular,
  HistoryRegular, LightbulbRegular, SearchRegular, SportSoccerRegular, VehicleCarRegular,
} from '@fluentui/react-icons';
import type { ImageAttachment } from '@closechat/shared/protocol';
import { useInputTab } from '../ui-preferences/send.ts';
import { StickerPicker } from './sticker-panel.tsx';
import { useReducedMotion } from './chat-images.tsx';

const categories = [
  { title: '最近使用', Icon: HistoryRegular, groups: [] },
  { title: '笑脸与人物', Icon: EmojiRegular, groups: [
    '笑开心快乐哈哈happy 😀 😃 😄 😁 😆 😅 😂 🤣 🥲 🥹 ☺️ 😊 😇 🙂 🙃 😉 😌',
    '爱喜欢飞吻love 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🥸 🤩 🥳',
    '生气哭伤心难过sad 😏 😒 😞 😔 😟 😕 🙁 ☹️ 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯',
    '惊讶害怕汗思考疑问 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🫣 🤭 🫢 🫡 🤫 🫠 🤥 😶 🫥 😐 🫤 😑 🫨 😬 🙄 😯 😦 😧 😮 😲',
    '困睡觉生病口罩 😴 🤤 🥱 😪 😮‍💨 😵 😵‍💫 🤐 🥴 🤢 🤮 🤧 😷 🤒 🤕 🤑 🤠 😈 👿 🤡 💩 👻 💀 👽 👾 🤖',
    '猫咪喵cat 😺 😸 😹 😻 😼 😽 🙀 😿 😾 🙈 🙉 🙊',
    '手赞好谢谢加油拍手ok 👋 🤚 🖐️ ✋ 🖖 🫱 🫲 🫳 🫴 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 🫵 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 🫶 👐 🤲 🤝 🙏 ✍️ 💅 🤳 💪',
    '人物宝宝家庭 👀 👁️ 👂 👃 👄 👅 🧠 🫀 👶 👧 🧒 👦 👩 🧑 👨 👵 🧓 👴 🙍 🙎 🙅 🙆 💁 🙋 🧏 🙇 🤦 🤷 👩‍💻 👨‍💻 👩‍🎓 👨‍🎓 🧑‍🚀 👑 🥷 🧚 🧜 🧙 🧛 🧟 🧞 🧝 🦸 🦹 💃 🕺 👫 👭 👬 🫂 👨‍👩‍👧‍👦',
  ] },
  { title: '动物与自然', Icon: AnimalCatRegular, groups: [
    '狗猫鼠兔狐狸熊猫动物喵dogcat 🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐻‍❄️ 🐨 🐯 🦁 🐮 🐷 🐽 🐸 🐵 🐒 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🪱 🐛 🦋 🐌 🐞 🐜 🪰 🪲 🕷️',
    '鱼龙海洋 🐢 🐍 🦎 🦖 🦕 🐙 🦑 🦐 🦀 🐡 🐠 🐟 🐬 🐳 🐋 🦈 🐊 🐅 🐆 🦓 🦍 🦧 🐘 🦒 🦌 🐕 🐈 🐈‍⬛ 🐓 🦜 🦢 🐇 🐿️ 🦔 🐾 🐉 🐲',
    '花草树玫瑰植物 🌵 🎄 🌲 🌳 🌴 🪴 🌱 🌿 ☘️ 🍀 🎍 🍃 🍂 🍁 🍄 🐚 🪨 💐 🌷 🌹 🥀 🌺 🌸 🌼 🌻 🪷',
    '太阳月亮星星火天气雨雪 🌞 🌝 🌛 🌜 🌚 🌕 🌖 🌗 🌘 🌑 🌒 🌓 🌔 🌙 🌎 🪐 ⭐ 🌟 ✨ ⚡ 🔥 🌈 ☀️ 🌤️ ⛅ 🌧️ ⛈️ ❄️ ☃️ ⛄ 💨 💧 💦 ☔ 🌊',
  ] },
  { title: '食物与饮料', Icon: FoodAppleRegular, groups: [
    '水果蔬菜苹果 🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍈 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🍆 🥑 🥦 🥬 🥒 🌶️ 🌽 🥕 🥔',
    '饭面汉堡美食 🍞 🥐 🥖 🥨 🥯 🥞 🧇 🧀 🥚 🍳 🥓 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🥙 🥗 🍜 🍝 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍘 🍥',
    '生日蛋糕甜品奶茶酒咖啡 🍡 🍢 🍧 🍨 🍦 🥧 🧁 🍰 🎂 🍮 🍭 🍬 🍫 🍿 🍩 🍪 🥛 🍼 🫖 ☕ 🍵 🧃 🥤 🧋 🍺 🍻 🥂 🍷 🍸 🍹 🥃 🧊 🍽️ 🥢',
  ] },
  { title: '活动', Icon: SportSoccerRegular, groups: [
    '运动足球篮球 ⚽ 🏀 🏈 ⚾ 🥎 🎾 🏐 🏉 🥏 🎱 🪀 🏓 🏸 🏒 🥍 🏏 🥅 ⛳ 🪁 🏹 🎣 🤿 🥊 🥋 🛹 ⛸️ 🎿 🏂 🏋️ 🤸 🏊 🚴 🏆 🥇 🥈 🥉 🏅',
    '游戏音乐艺术 🎪 🎭 🩰 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🪕 🎻 🎲 ♟️ 🎯 🎳 🎮 🎰 🧩',
  ] },
  { title: '旅行与地点', Icon: VehicleCarRegular, groups: [
    '交通车飞机火箭 🚗 🚕 🚙 🚌 🚎 🏎️ 🚓 🚑 🚒 🚐 🛻 🚚 🚛 🚜 🛴 🚲 🛵 🏍️ 🚂 🚄 🚅 🚆 🚇 🚉 ✈️ 🛫 🛬 🚁 🚀 🛸 ⛵ 🚤 🛳️ 🚢 🚦 🚧',
    '房子城市风景 🗺️ 🗽 🗼 🏰 🏯 🏟️ 🎡 🎢 🎠 ⛲ ⛱️ 🏖️ 🏝️ 🌋 ⛰️ 🏕️ 🏠 🏡 🏢 🏥 🏫 🌅 🌄 🌠 🌇 🌃 🌌 🌉',
  ] },
  { title: '物品', Icon: LightbulbRegular, groups: [
    '手机电脑相机时间 ⌚ 📱 💻 ⌨️ 🖥️ 🖱️ 🖨️ 💾 💿 📷 🎥 📺 📻 📞 🧭 ⏰ ⌛ 🔋 🔌 💡 🔦 🕯️',
    '礼物庆祝节日钱 🎉 🎊 🎈 🎁 🎀 🪄 🎏 🧧 🏮 💵 💰 💳 💎 💍 🧸 🛍️',
    '工具药钥匙书信 ⚙️ 🔧 🔨 🛠️ 🧰 💊 🩹 🧪 🧬 🔬 🧹 🪥 🛁 🛏️ 🚪 🔑 🗝️ 🔐 🔒 🔓 📦 📮 ✉️ 💌 📩 📚 📖 📝 ✏️ 📎 📌 📅 🔍 🔔',
  ] },
  { title: '符号', Icon: HeartRegular, groups: [
    '爱心喜欢love ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 🩷 🩵 🩶 💔 ❤️‍🔥 ❤️‍🩹 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 💋 💯 💢 💥 💫 💬 💤',
    '标志对错数字方向 ✅ ☑️ ✔️ ❌ ❎ ⭕ ❗ ❓ ⁉️ ⚠️ 🚫 🆗 🆕 🔝 ➕ ➖ ✖️ ➗ ♾️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ ⬆️ ↗️ ➡️ ↘️ ⬇️ ↙️ ⬅️ ↖️ 🔄 🎵 🎶 ♻️',
  ] },
  { title: '旗帜', Icon: FlagRegular, groups: [
    '旗帜彩虹 🏁 🚩 🎌 🏴 🏳️ 🏳️‍🌈 🏳️‍⚧️ 🏴‍☠️',
    '国家地区 🇨🇳 🇯🇵 🇰🇷 🇸🇬 🇲🇾 🇹🇭 🇮🇳 🇦🇺 🇳🇿 🇨🇦 🇺🇸 🇫🇷 🇩🇪 🇬🇧 🇪🇸 🇮🇹 🇷🇺 🇧🇷 🇲🇽 🇦🇷 🇿🇦 🇪🇬 🇪🇺 🇺🇳',
  ] },
];

const sheetColumns = 8;
const columns = 7;
const rowHeight = 44;
const titleHeight = 28;
const searchHeight = 42;
const symbolFont = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", emoji, sans-serif';

const stylesFor = makeStyles({
  panel: { height: '100%', display: 'flex', minHeight: 0, flexDirection: 'column', position: 'relative',
    backgroundColor: tokens.colorNeutralBackground2, borderRadius: '18px 18px 0 0', overflow: 'hidden' },
  desktop: { borderRadius: 0, paddingTop: '4px', boxSizing: 'border-box',
    '& [data-symbol-row] button': { fontSize: '26px', borderRadius: '12px' },
    '& [data-symbol-glyph]': { width: '33px' } },
  switching: { opacity: 0, transform: 'translateY(14px)', transitionDuration: '85ms', transitionProperty: 'transform, opacity' },
  categories: { display: 'flex', padding: '3px 8px', gap: '2px', overflowX: 'auto', flexShrink: 0, scrollbarWidth: 'none' },
  icon: { width: '34px', minWidth: '34px', height: '34px', borderRadius: '50%', padding: 0, color: tokens.colorNeutralForeground3 },
  active: { backgroundColor: tokens.colorNeutralBackground1Selected, color: tokens.colorBrandForeground1 },
  scroll: { overflowY: 'auto', overscrollBehavior: 'contain', overflowAnchor: 'none', flexGrow: 1, minHeight: 0, paddingInline: '10px',
    paddingBottom: 'calc(56px + env(safe-area-inset-bottom))', position: 'relative', scrollbarWidth: 'none' },
  searchBox: { height: searchHeight + 'px', display: 'flex', alignItems: 'center' },
  search: { width: '100%', borderRadius: '18px', marginBlock: '3px 6px' },
  sheet: { position: 'relative', contain: 'layout' },
  grid: { position: 'absolute', contain: 'layout paint', insetInline: 0, height: rowHeight + 'px', display: 'grid',
    gridTemplateColumns: 'repeat(' + columns + ', minmax(0, 1fr))', columnGap: '1px' },
  glyph: { display: 'block', width: 'clamp(31px, 9.125vw, 42px)', aspectRatio: '1', pointerEvents: 'none',
    backgroundSize: sheetColumns * 100 + '% ' + sheetColumns * 100 + '%', backgroundRepeat: 'no-repeat' },
  char: { display: 'grid', placeItems: 'center', backgroundColor: 'transparent', border: 0, borderRadius: '16px', padding: '1px', minWidth: 0, minHeight: '40px',
    cursor: 'pointer', fontFamily: symbolFont,
    fontSize: 'clamp(25px, 7.3vw, 34px)', lineHeight: 1.16, textAlign: 'center', touchAction: 'manipulation',
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover } },
    ':active': { transform: 'scale(.84)', backgroundColor: tokens.colorNeutralBackground1Pressed },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' } },
  title: { position: 'absolute', insetInline: 0, margin: 0, lineHeight: titleHeight + 'px', color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  tabs: { position: 'absolute', bottom: 'calc(8px + env(safe-area-inset-bottom))', left: '50%', transform: 'translateX(-50%)',
    isolation: 'isolate', display: 'grid', gridTemplateColumns: '96px 64px', alignItems: 'center',
    padding: '4px', borderRadius: '24px', border: '1px solid ' + tokens.colorNeutralStrokeAlpha,
    backgroundColor: 'color-mix(in srgb, ' + tokens.colorNeutralBackground1 + ' 86%, transparent)',
    boxShadow: tokens.shadow8, backdropFilter: 'blur(20px)' },
  indicator: { position: 'absolute', insetBlock: '4px', left: '4px', width: '96px', borderRadius: '20px',
    backgroundColor: tokens.colorBrandBackground2, pointerEvents: 'none', zIndex: -1,
    '@media (prefers-reduced-motion: no-preference)': { transitionProperty: 'width, transform',
      transitionDuration: tokens.durationNormal, transitionTimingFunction: tokens.curveDecelerateMid } },
  indicatorGif: { transform: 'translateX(96px)', width: '64px' },
  tab: { minWidth: 0, padding: '5px 6px', borderRadius: '20px', whiteSpace: 'nowrap',
    '&[aria-pressed=true]': { backgroundColor: 'transparent', color: tokens.colorBrandForeground1 } },
  erase: { position: 'absolute', bottom: 'calc(9px + env(safe-area-inset-bottom))', right: '10px',
    backdropFilter: 'blur(18px)', backgroundColor: tokens.colorNeutralBackgroundAlpha },
});

export function useInputPanel(editor: RefObject<HTMLDivElement>, blocked: boolean) {
  const [mobile, setMobile] = useState(() => matchMedia('(max-width: 767px)').matches);
  const [open, setOpen] = useState(false);
  const { gif, setGif, refresh } = useInputTab();
  const [expanded, expand] = useState(false);
  const [height, setHeight] = useState(0);
  const [covered, cover] = useState(0);
  const [switching, switchToKeyboard] = useState(false);
  const lastKeyboard = useRef(0);
  const lastWidth = useRef(innerWidth);
  useEffect(() => {
    if (!blocked && !open && !gif) return prepareFirstRows();
  }, [mobile, blocked, open, gif]);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const query = matchMedia('(max-width: 767px)');
    const measure = () => {
      setMobile(query.matches);
      if (Math.abs(lastWidth.current - innerWidth) > 40) lastKeyboard.current = 0;
      lastWidth.current = innerWidth;
      const bottom = query.matches && viewport && viewport.scale === 1
        ? Math.max(0, Math.round(innerHeight - viewport.height - viewport.offsetTop)) : 0;
      cover(bottom);
      if (bottom > 100 && editor.current === document.activeElement) lastKeyboard.current = bottom;
      setHeight(Math.min(innerHeight * .52, lastKeyboard.current || Math.max(228, Math.round(innerHeight * .38))));
    };
    measure();
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);
    window.addEventListener('resize', measure);
    return () => {
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [editor]);
  const close = () => { setOpen(false); expand(false); switchToKeyboard(false); };
  useEffect(() => { if (!mobile || blocked) close(); }, [mobile, blocked]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('[role="dialog"]')) close(); };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-message-history]')) close();
    };
    window.addEventListener('keydown', dismiss);
    document.addEventListener('pointerdown', outside);
    return () => { window.removeEventListener('keydown', dismiss); document.removeEventListener('pointerdown', outside); };
  }, [open]);
  useEffect(() => {
    if (!switching) return;
    const timer = window.setTimeout(close, 420);
    return () => window.clearTimeout(timer);
  }, [switching]);
  const keyboard = () => {
    if (!open) return;
    switchToKeyboard(true);
    expand(false);
    editor.current?.focus({ preventScroll: true });
  };
  const show = () => {
    refresh();
    if (covered > 100) { lastKeyboard.current = covered; setHeight(covered); }
    editor.current?.blur();
    setOpen(true);
    switchToKeyboard(false);
  };
  const keyboardSpace = covered > 60 ? covered : 0;
  const total = !open ? keyboardSpace : expanded
    ? Math.max(height, Math.round(innerHeight * .7)) : Math.max(height, keyboardSpace);
  return { mobile, open, gif, setGif, refresh, show, close, expanded, expand, keyboard, total, switching,
    covered: keyboardSpace, panelSize: expanded ? Math.max(0, total - keyboardSpace) : height };
}

const recentByEditor = new WeakMap<HTMLElement, string[]>();
const step = 3 * rowHeight;
const overscan = 4 * rowHeight;
const inventory = categories.map(({ title, groups }) => ({
  title, groups: groups.map(group => {
    const [keywords, ...values] = group.split(' ');
    return { terms: title + keywords, values };
  }),
}));

function symbolLayout(needle: string, recent: string[]) {
  let height = 0;
  const sections: Array<{ title: string; index: number; top: number }> = [];
  const rows: Array<{ top: number; values: string[] }> = [];
  inventory.forEach(({ title, groups }, index) => {
    const values = index === 0 ? (needle ? [] : recent) : groups.flatMap(group =>
      !needle || group.terms.includes(needle) ? group.values : group.values.filter(item => item.includes(needle)));
    if (!values.length) return;
    sections.push({ title, index, top: height });
    height += titleHeight;
    for (let offset = 0; offset < values.length; offset += columns) {
      rows.push({ top: height, values: values.slice(offset, offset + columns) });
      height += rowHeight;
    }
  });
  return { sections, rows, height };
}

const fullLayout = symbolLayout('', []);

// 图集索引只包含内置字表。最近使用和搜索结果通过字符查找，永不传给绘制线程。
const symbols = fullLayout.rows.flatMap(row => row.values);
const batchSize = sheetColumns ** 2;
const warmLimit = () => matchMedia('(max-width: 767px)').matches ? batchSize : batchSize * 2;
const glyphs = new Map<string, { url: string; position: string }>();
const sheets = new Set<HTMLImageElement>();
const listeners = new Set<() => void>();
let cursor = 0;
let painter: Worker | undefined;
let expiry: number | undefined;
let unsupported = false;

function releaseSheets() {
  painter?.terminate();
  painter = undefined;
  for (const sheet of sheets) URL.revokeObjectURL(sheet.src);
  sheets.clear();
  glyphs.clear();
  cursor = 0;
}

function scheduleExpiry() {
  window.clearTimeout(expiry);
  if (!listeners.size) expiry = window.setTimeout(releaseSheets, 90_000);
}

function drawSymbols() {
  if (painter || unsupported || cursor >= symbols.length || (!listeners.size && cursor >= warmLimit())) return;
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') return;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./symbol-worker.ts', import.meta.url), { type: 'module' });
  } catch { unsupported = true; return; }
  painter = worker;
  let timeout: number;
  const stop = (failed: boolean) => {
    window.clearTimeout(timeout);
    worker.terminate();
    if (worker !== painter) return;
    painter = undefined;
    unsupported = failed;
    scheduleExpiry();
  };
  const next = () => {
    if (cursor >= symbols.length || (!listeners.size && cursor >= warmLimit())) { stop(false); return; }
    window.clearTimeout(timeout);
    timeout = window.setTimeout(() => stop(true), 12_000);
    worker.postMessage({ values: symbols.slice(cursor, cursor + batchSize), font: symbolFont,
      columns: sheetColumns, size: devicePixelRatio > 1 ? 72 : 44 } satisfies GlyphBatch);
  };
  worker.onerror = () => stop(true);
  worker.onmessageerror = () => stop(true);
  worker.onmessage = async ({ data }: MessageEvent<GlyphSheet | null>) => {
    if (worker !== painter) return;
    if (!data || !data.image.size) { stop(true); return; }
    const sheet = new Image();
    sheet.src = URL.createObjectURL(data.image);
    sheets.add(sheet);
    try { await sheet.decode(); } catch {
      sheets.delete(sheet);
      URL.revokeObjectURL(sheet.src);
      stop(true);
      return;
    }
    if (worker !== painter) {
      sheets.delete(sheet);
      URL.revokeObjectURL(sheet.src);
      return;
    }
    for (const index of data.offsets) {
      const x = index % sheetColumns;
      const y = Math.floor(index / sheetColumns);
      const position = (100 * x / (sheetColumns - 1)) + '% ' + (100 * y / (sheetColumns - 1)) + '%';
      glyphs.set(symbols[cursor + index]!, { url: sheet.src, position });
    }
    cursor += batchSize;
    for (const update of listeners) update();
    next();
  };
  next();
}

function prepareFirstRows() {
  if (cursor >= warmLimit() || painter || unsupported || typeof OffscreenCanvas !== 'function') return;
  const start = () => { if (!document.hidden) drawSymbols(); };
  if (typeof window.requestIdleCallback === 'function') {
    const task = window.requestIdleCallback(start);
    return () => window.cancelIdleCallback(task);
  }
  const timer = window.setTimeout(start, 450);
  return () => window.clearTimeout(timer);
}

function subscribeSheets(update: () => void) {
  window.clearTimeout(expiry);
  listeners.add(update);
  drawSymbols();
  return () => { listeners.delete(update); scheduleExpiry(); };
}

const SymbolRow = memo(function SymbolRow({ top, values, grid, cell, glyph }: {
  top: number; values: string[]; grid: string; cell: string; glyph: string;
}) {
  const available = useSyncExternalStore(subscribeSheets, () => values.reduce((mask, key, index) =>
    glyphs.has(key) ? mask | (1 << index) : mask, 0));
  return <div className={grid} style={{ top }} data-symbol-row={top}>
    {values.map((value, index) => {
      const sprite = available & (1 << index) ? glyphs.get(value) : undefined;
      return <button key={value} type="button" className={cell} aria-label={value}>
        {sprite ? <span aria-hidden className={glyph} data-symbol-glyph
          style={{ backgroundImage: 'url("' + sprite.url + '")', backgroundPosition: sprite.position }} /> : value}
      </button>;
    })}
  </div>;
});

const SymbolRail = memo(function SymbolRail({ active, go }: { active: number; go: (index: number) => void }) {
  const styles = stylesFor();
  const rail = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    const bar = rail.current;
    const item = bar?.children[active] as HTMLElement | undefined;
    if (!bar || !item) return;
    if (item.offsetLeft < bar.scrollLeft || item.offsetLeft + item.clientWidth > bar.scrollLeft + bar.clientWidth)
      bar.scrollTo({ left: item.offsetLeft - bar.clientWidth / 2, behavior: reduced ? 'instant' : 'smooth' });
  }, [active, reduced]);
  return <div ref={rail} className={styles.categories} role="toolbar" aria-label="表情分类">
    {categories.map(({ title, Icon }, index) => <Button key={title} aria-label={title} aria-pressed={active === index}
      className={mergeClasses(styles.icon, active === index && styles.active)} appearance="subtle"
      icon={<Icon />} onClick={() => go(index)} />)}
  </div>;
});

const Symbols = memo(function Symbols({ editor, pick, expand }: {
  editor: RefObject<HTMLDivElement>; pick: (value: string) => void; expand: ((value: boolean) => void) | undefined;
}) {
  const styles = stylesFor();
  const reduced = useReducedMotion();
  const [query, search] = useState('');
  const [recent] = useState(() => editor.current && recentByEditor.get(editor.current) || []);
  const needle = query.trim().toLowerCase();
  const layout = useMemo(() => !needle && !recent.length ? fullLayout : symbolLayout(needle, recent), [needle, recent]);
  const list = useRef<HTMLDivElement>(null);
  const [viewport, resize] = useState(260);
  const [position, move] = useState({ band: 0, lead: 0, active: layout.sections[0]?.index ?? 0 });
  const previous = useRef(position);
  const painted = useRef({ start: 0, end: 0, viewport: 0, limit: 0 });
  const [focus, retain] = useState<number>();
  const jump = useRef<number>();
  const go = useCallback((index: number) => {
    if (needle) {
      jump.current = index;
      search('');
    } else {
      search('');
      const target = layout.sections.find(item => item.index === index);
      list.current?.scrollTo({ top: index && target ? searchHeight + target.top : 0, behavior: reduced ? 'instant' : 'smooth' });
    }
  }, [needle, layout, reduced]);

  // 分类和行共用内容坐标。滚动时只读 scrollTop，跨三行或分类边界才提交新窗口。
  const follow = useCallback((scrolling = false) => {
    const scroll = Math.max(0, list.current?.scrollTop ?? 0);
    const top = Math.max(0, scroll - searchHeight);
    const band = Math.floor(top / step);
    let active = layout.sections[0]?.index ?? 0;
    for (const section of layout.sections) {
      if (section.top > top + 14) break;
      active = section.index;
    }
    if (scroll > 0 && scroll >= painted.current.limit - 1) active = layout.sections.at(-1)?.index ?? active;
    if (band === previous.current.band && active === previous.current.active) return;
    const distance = band - previous.current.band;
    const lead = Math.abs(distance) > 1 ? Math.sign(distance) * Math.min(3, Math.abs(distance)) * step : 0;
    previous.current = { band, active, lead };
    // 仅在落点越过已提交的行时同步补齐，普通滚动保留浏览器的批量调度。
    const center = top + painted.current.viewport / 2;
    if (scrolling && (center < painted.current.start || center > painted.current.end)) flushSync(() => move(previous.current));
    else move(previous.current);
  }, [layout]);
  useLayoutEffect(() => {
    const root = list.current!;
    const measure = () => {
      const height = root.clientHeight;
      painted.current.viewport = height;
      painted.current.limit = root.scrollHeight - height;
      resize(height);
    };
    const observer = new ResizeObserver(() => { measure(); follow(); });
    observer.observe(root);
    return () => observer.disconnect();
  }, [follow]);
  const initialLayout = useRef(layout);
  useLayoutEffect(() => {
    if (initialLayout.current === layout) return;
    initialLayout.current = layout;
    const target = layout.sections.find(item => item.index === jump.current);
    jump.current = undefined;
    list.current!.scrollTo({ top: target?.index ? searchHeight + target.top : 0, behavior: 'instant' });
    follow();
  }, [layout, follow]);

  const start = position.band * step - overscan + Math.min(0, position.lead);
  const end = (position.band + 1) * step + viewport + (position.band ? overscan + Math.max(0, position.lead) : 0);
  useLayoutEffect(() => { Object.assign(painted.current, { start, end }); }, [start, end]);
  return <>
    <SymbolRail active={position.active} go={go} />
    <div className={styles.scroll} data-symbol-scroll ref={list} onScroll={() => follow(true)}>
      <div className={styles.searchBox}>
        <Input className={styles.search} type="search" placeholder="搜索" aria-label="搜索表情符号" value={query}
          contentBefore={<SearchRegular />} onFocus={() => expand?.(true)} onChange={(_, data) => search(data.value)} />
      </div>
      {!layout.rows.length && <Text>没有匹配的表情符号</Text>}
      <div style={{ height: layout.height }} className={styles.sheet} data-symbol-sheet
        onPointerDown={event => { if (event.target instanceof HTMLButtonElement) event.preventDefault(); }}
        onClick={event => {
          const value = event.target instanceof HTMLButtonElement && event.target.getAttribute('aria-label');
          if (value) pick(value);
        }}
        onFocus={event => retain(Number(event.target.parentElement?.dataset.symbolRow))} onBlur={() => retain(undefined)}>
        {layout.sections.map(({ title, index, top }) =>
          <h3 key={index} style={{ top }} className={styles.title} data-category={index}>{title}</h3>)}
        {layout.rows.map(({ top, values }) => top === focus || (top + rowHeight > start && top < end)
          ? <SymbolRow key={top} top={top} values={values} grid={styles.grid} cell={styles.char} glyph={styles.glyph} /> : null)}
      </div>
    </div>
  </>;
});

export function InputPanel({ editor, conversationId, canSend, close, input, expand, gif, switchTab, switching, desktop }: {
  desktop?: { className: string; disabled: boolean; onOpen: () => void; onInsert: (sticker: ImageAttachment, preview: File) => void };
  editor: RefObject<HTMLDivElement>;
  gif: boolean; switchTab: (gif: boolean) => void; switching: boolean;
  conversationId: string; canSend: boolean; close: () => void; input: (value: string) => void; expand: (value: boolean) => void;
}) {
  const styles = stylesFor();
  const onInput = useRef(input);
  onInput.current = input;
  const pick = useCallback((value: string) => {
    onInput.current(value);
    const root = editor.current;
    if (root) recentByEditor.set(root, [value, ...(recentByEditor.get(root) ?? []).filter(item => item !== value)].slice(0, 28));
  }, [editor]);
  return <StickerPicker conversationId={conversationId} canSend={canSend} gif={gif}
    {...(desktop ?? { onClose: close })}
    renderPanel={(library, present) => <div className={mergeClasses(styles.panel, desktop && styles.desktop, switching && styles.switching)} data-input-panel>
    {gif ? library : present && <Symbols editor={editor} pick={pick} expand={desktop ? undefined : expand} />}
    <div className={styles.tabs} role="group" aria-label="输入面板"
      onPointerDown={event => event.preventDefault()}>
      <span aria-hidden className={mergeClasses(styles.indicator, gif && styles.indicatorGif)} />
      <Button className={styles.tab} appearance="subtle" aria-pressed={!gif} onClick={() => switchTab(false)}>表情符号</Button>
      <Button className={styles.tab} appearance="subtle" aria-pressed={gif} onClick={() => switchTab(true)}>GIF</Button>
    </div>
    {!gif && <Button className={styles.erase} shape="circular" appearance="subtle" aria-label="退格" icon={<BackspaceRegular />}
      onPointerDown={event => event.preventDefault()} onClick={() => input('')} />}
  </div>} />;
}
