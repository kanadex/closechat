/*
 * 桌面弹层和移动底栏共用选择器。窄屏会话跟随当前可见矩形，原生选图交接编辑焦点，面板退场可中断。
 * 按固定行距保留整张字符表的滚动范围，只排版视口和缓冲行。内置字符只写进编辑区，账号表情沿用桌面表情库。最近使用仅保存在当前会话组件中。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { GlyphBatch, GlyphSheet } from './symbol-worker.ts';
import { flushSync } from 'react-dom';
import { Button, Input, SkeletonItem, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import {
  AnimalCatRegular, BackspaceRegular, DismissRegular, EmojiRegular, FlagRegular, FoodAppleRegular, HeartRegular,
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
  categories: { display: 'flex', padding: '3px 8px', gap: '2px', overflowX: 'auto', flexShrink: 0, scrollbarWidth: 'none' },
  icon: { width: '34px', minWidth: '34px', height: '34px', borderRadius: '50%', padding: 0, color: tokens.colorNeutralForeground3 },
  active: { backgroundColor: tokens.colorNeutralBackground1Selected, color: tokens.colorBrandForeground1 },
  scroll: { overflowY: 'auto', overscrollBehavior: 'contain', overflowAnchor: 'none', flexGrow: 1, minHeight: 0, paddingInline: '10px',
    paddingBottom: 'calc(50px + var(--picker-edge, 8px))', position: 'relative', scrollbarWidth: 'none' },
  searchBox: { height: searchHeight + 'px', display: 'flex', alignItems: 'center' },
  search: { width: '100%', borderRadius: '18px', marginBlock: '3px 6px',
    '@media (max-width: 767px)': { '& input': { fontSize: '16px' } } },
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
  tabs: { position: 'absolute', bottom: 'var(--picker-edge, 8px)', left: '50%', transform: 'translateX(-50%)',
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
  dismiss: { left: '10px' },
  erase: { right: '10px' },
  corner: { position: 'absolute', bottom: 'calc(1px + var(--picker-edge, 8px))',
    width: '40px', height: '40px', minWidth: '40px', padding: 0,
    backdropFilter: 'blur(18px)', backgroundColor: tokens.colorNeutralBackgroundAlpha },
});

export function useInputPanel(editor: RefObject<HTMLDivElement>, fileInput: RefObject<HTMLInputElement>,
  restoreEditor: (options?: FocusOptions) => void, blocked: boolean) {
  const [mobile, setMobile] = useState(() => matchMedia('(max-width: 767px)').matches);
  const { gif, setGif, refresh } = useInputTab();
  const [open, setOpen] = useState(false);
  const [expanded, expand] = useState(false);
  const [present, setPresent] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const openPicker = useRef<() => void>();
  const picking = useRef<'idle' | 'choosing' | 'unfocused' | 'returning' | 'returned'>('idle');
  const [heldSize, hold] = useState<number>();
  const close = useCallback(() => {
    setOpen(false);
    expand(false);
  }, []);

  // 支持此指令的浏览器直接调整布局视口。仅在窄屏会话内声明，离开时保留原页面的缩放策略。
  useLayoutEffect(() => {
    if (!mobile) return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta || /interactive-widget\s*=/i.test(meta.content)) return;
    const original = meta.content;
    const content = original + ', interactive-widget=resizes-content';
    meta.content = content;
    return () => { if (meta.content === content) meta.content = original; };
  }, [mobile]);

  useLayoutEffect(() => {
    const field = editor.current;
    const file = fileInput.current;
    const chat = field?.closest<HTMLElement>('[data-chat-viewport]');
    const stage = chat?.parentElement;
    if (!field || !file || !chat || !stage || blocked) return;
    const viewport = window.visualViewport;
    const query = matchMedia('(max-width: 767px)');
    let editingWindow: { width: number; height: number; nativeViewBottom?: number } | undefined;
    let pending: { height: number; timeout: number; events: AbortController } | undefined;
    let frame = 0;
    const reset = () => {
      editingWindow = undefined;
      chat.style.removeProperty('--chat-top');
      chat.style.removeProperty('--chat-visible');
      chat.style.removeProperty('--chat-full');
    };
    const cancelLaunch = () => {
      if (!pending) return;
      window.clearTimeout(pending.timeout);
      pending.events.abort();
      pending = undefined;
    };
    const launch = (editing: boolean) => {
      if (pending) {
        cancelLaunch();
        if (!query.matches || document.hidden || !document.hasFocus() || !navigator.userActivation.isActive ||
            !field.isContentEditable || field.closest('[inert]') || document.activeElement !== document.body) return;
      }
      picking.current = editing ? 'choosing' : 'unfocused';
      reset();
      file.click();
    };
    const availableHeight = () => {
      const height = stage.clientHeight;
      // 缩小页面后可见视口仍以 CSS 像素报告。放大浏览时保留浏览器的平移空间。
      if (!viewport || viewport.scale > 1 || viewport.height <= 0) return height;
      // 原生让位期间底边由布局决定。平移只改变顶边，收起时视觉高度可能晚于布局恢复。
      if (editingWindow && viewport.scale === 1 && (height < editingWindow.height || editingWindow.nativeViewBottom !== undefined)) {
        const top = viewport.offsetTop;
        return top > 0 && top < height ? height - top : height;
      }
      return Math.min(height, viewport.height);
    };
    openPicker.current = () => {
      if (!query.matches) return file.click();
      if (pending) return;
      if (document.activeElement !== field) return launch(false);
      const full = Math.max(stage.clientHeight, editingWindow?.height ?? 0);
      const contracted = Math.round(availableHeight()) < full;
      field.blur();
      // 原生窗口切走时可能冻结尚未归还的输入法区域。只在已有遮挡且能检查用户激活时等待。
      if (!contracted || !navigator.userActivation?.isActive) return launch(true);
      const events = new AbortController();
      pending = { height: full, timeout: window.setTimeout(() => launch(true), 450), events };
      for (const name of ['pointerdown', 'keydown', 'focusin']) {
        document.addEventListener(name, cancelLaunch, { capture: true, signal: events.signal });
      }
      window.addEventListener('blur', cancelLaunch, { signal: events.signal });
      schedule();
    };
    const layout = () => {
      frame = 0;
      if (pending && Math.round(availableHeight()) >= pending.height) launch(true);
      if (!query.matches || document.hidden || picking.current !== 'idle') {
        reset();
        return;
      }
      const height = stage.clientHeight;
      if (editingWindow && editingWindow.width !== stage.clientWidth) reset();
      if (editingWindow && viewport) {
        const bottom = Math.round(viewport.offsetTop + viewport.height);
        // 布局恢复时只忽略仍在追赶的旧底边。可见区域重新收缩可能与恢复同帧到达。
        const catchingUp = editingWindow.nativeViewBottom !== undefined && bottom >= editingWindow.nativeViewBottom && bottom < height;
        if (viewport.scale === 1 && bottom > 0 && (height < editingWindow.height || catchingUp)) {
          editingWindow.nativeViewBottom = bottom;
        } else delete editingWindow.nativeViewBottom;
      }
      const full = Math.max(height, editingWindow?.height ?? 0);
      const visible = availableHeight();
      if (editingWindow && editingWindow.nativeViewBottom === undefined && full === height && visible === height && document.activeElement !== field) {
        editingWindow = undefined;
        chat.style.removeProperty('--chat-full');
      }
      if (Math.round(visible) < height) {
        chat.style.setProperty('--chat-visible', visible + 'px');
        chat.style.setProperty('--chat-top', (viewport?.offsetTop ?? 0) + 'px');
      } else {
        chat.style.removeProperty('--chat-visible');
        chat.style.removeProperty('--chat-top');
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(layout);
    };
    const edit = (event: Event) => {
      if (!query.matches || !(event.target instanceof Element)) return;
      if (event.target !== field && !event.target.matches('input[type="search"]')) return;
      // 系统恢复焦点不等于再次请求输入。已有焦点的编辑器也能通过触摸或键入开启下一次编辑。
      if (event.type === 'focusin' && event.target === field && picking.current !== 'idle' &&
          !surface.current?.hasAttribute('data-panel-open')) return;
      if (editingWindow && picking.current === 'idle') {
        if (editingWindow.nativeViewBottom !== undefined && stage.clientHeight >= editingWindow.height &&
            (event.type === 'pointerdown' || event.type === 'focusin')) {
          delete editingWindow.nativeViewBottom;
        }
        return;
      }
      picking.current = 'idle';
      editingWindow ??= { width: stage.clientWidth, height: stage.clientHeight };
      chat.style.setProperty('--chat-full', editingWindow.height + 'px');
      schedule();
    };
    const breakpoint = () => {
      cancelLaunch();
      setMobile(query.matches);
      schedule();
    };
    const hide = () => {
      cancelLaunch();
      cancelAnimationFrame(frame);
      frame = 0;
      reset();
      if (!query.matches) return;
      const active = document.activeElement;
      if (active === field) field.blur();
      else if (active instanceof HTMLInputElement && chat.contains(active)) active.blur();
    };
    const resume = () => {
      if (document.hidden) return;
      const active = document.activeElement;
      if (picking.current === 'returning') {
        if (!document.hasFocus()) return;
        picking.current = 'returned';
        if (query.matches && field.isContentEditable && !field.closest('[inert]') &&
            (active === document.body || active === file)) restoreEditor();
      }
      schedule();
    };
    const visibility = () => document.hidden ? hide() : resume();
    const finishPicking = () => {
      if (picking.current === 'choosing') picking.current = 'returning';
      else if (picking.current === 'unfocused') picking.current = 'returned';
      resume();
    };
    const events = new AbortController();
    const options = { signal: events.signal };
    query.addEventListener('change', breakpoint, options);
    viewport?.addEventListener('resize', schedule, options);
    viewport?.addEventListener('scroll', schedule, options);
    window.addEventListener('resize', schedule, options);
    window.addEventListener('focus', resume, options);
    window.addEventListener('pageshow', resume, options);
    window.addEventListener('pagehide', hide, options);
    document.addEventListener('visibilitychange', visibility, options);
    for (const name of ['pointerdown', 'focusin', 'beforeinput', 'keydown']) chat.addEventListener(name, edit, options);
    file.addEventListener('change', finishPicking, options);
    file.addEventListener('cancel', finishPicking, options);
    layout();
    return () => {
      cancelLaunch();
      openPicker.current = undefined;
      events.abort();
      cancelAnimationFrame(frame);
      reset();
    };
  }, [editor, fileInput, restoreEditor, blocked]);

  // 视口变化只裁掉面板已覆盖的部分。最后一段变化结束后才释放差额，键盘没有改变视口时也能退场。
  useLayoutEffect(() => {
    const node = surface.current;
    const chat = node?.closest<HTMLElement>('[data-chat-viewport]');
    if (!node || !chat || heldSize === undefined) return;
    const release = () => hold(undefined);
    let previous = chat.clientHeight;
    let timer = window.setTimeout(release, 600);
    const resize = () => {
      if (previous === chat.clientHeight) return;
      previous = chat.clientHeight;
      window.clearTimeout(timer);
      if (!node.offsetHeight) {
        // 在绘制前完成卸载，否则紧接着收起键盘会再次露出已完全覆盖的面板。
        flushSync(() => {
          setPresent(false);
          release();
        });
      } else timer = window.setTimeout(release, 150);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(chat);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [heldSize]);

  useLayoutEffect(() => {
    if (!mobile || blocked) {
      picking.current = 'idle';
      close();
      hold(undefined);
      setPresent(false);
      return;
    }
    if (open || !present || heldSize !== undefined) return;
    let current = true;
    const finish = () => {
      if (!current) return;
      const active = surface.current?.getAnimations().filter(a => a.playState === 'running') ?? [];
      if (active.length) {
        // CSS 改变目标会取消旧过渡，只有最后一段结束才能卸载面板。
        void Promise.allSettled(active.map(effect => effect.finished)).then(finish);
        return;
      }
      setPresent(false);
    };
    finish();
    return () => { current = false; };
  }, [mobile, blocked, open, present, close, heldSize]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('[role="dialog"]')) close();
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [open, close]);

  const show = () => {
    hold(undefined);
    refresh();
    editor.current?.blur();
    setPresent(true);
    setOpen(true);
  };
  const keyboard = () => {
    picking.current = 'idle';
    const node = surface.current;
    if (node) hold(parseFloat(getComputedStyle(node).getPropertyValue('--cc-panel-size')) || node.offsetHeight);
    close();
  };
  const requestKeyboard = useCallback(() => {
    picking.current = 'idle';
    // 显式编辑允许浏览器将光标带入视口。选图归来只恢复选区。
    restoreEditor({ preventScroll: false });
  }, [restoreEditor]);
  const pickImage = () => openPicker.current?.();
  return { mobile, open, gif, setGif, refresh, show, close, keyboard, requestKeyboard, heldSize, expanded, expand, surface, present, pickImage };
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
const sheetFor = new Map(symbols.map((value, i) => [value, Math.floor(i / batchSize)]));
const readySheets = new Set<number>();
const glyphs = new Map<string, { url: string; position: string }>();
const sheets = new Set<HTMLImageElement>();
const listeners = new Map<() => void, Set<number>>();
function nextSheet() {
  for (const demand of listeners.values()) {
    for (const id of demand) if (!readySheets.has(id)) return id;
  }
}
let painter: Worker | undefined;
let expiry: number | undefined;
let unsupported = false;

function releaseSheets() {
  painter?.terminate();
  painter = undefined;
  for (const sheet of sheets) URL.revokeObjectURL(sheet.src);
  sheets.clear();
  glyphs.clear();
  readySheets.clear();
}

function scheduleExpiry() {
  window.clearTimeout(expiry);
  if (!listeners.size) expiry = window.setTimeout(releaseSheets, 90_000);
}

function drawSymbols() {
  if (painter || unsupported || nextSheet() === undefined) return;
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') {
    useNativeSymbols();
    return;
  }
  let worker: Worker;
  try {
    worker = new Worker(new URL('./symbol-worker.ts', import.meta.url), { type: 'module' });
  } catch { useNativeSymbols(); return; }
  painter = worker;
  let timeout: number;
  let active = 0;
  const stop = (failed: boolean) => {
    window.clearTimeout(timeout);
    worker.terminate();
    if (worker !== painter) return;
    painter = undefined;
    if (failed) useNativeSymbols();
    scheduleExpiry();
  };
  const next = () => {
    const id = nextSheet();
    if (id === undefined) { stop(false); return; }
    active = id;
    const cursor = id * batchSize;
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
      glyphs.set(symbols[active * batchSize + index]!, { url: sheet.src, position });
    }
    readySheets.add(active);
    for (const [update, demand] of listeners) if (demand.has(active)) update();
    next();
  };
  next();
}

function useNativeSymbols() {
  unsupported = true;
  for (const update of listeners.keys()) update();
}

function subscribeSheets(values: string[], update: () => void) {
  window.clearTimeout(expiry);
  const demand = new Set<number>();
  for (const value of values) {
    const id = sheetFor.get(value);
    if (id !== undefined) demand.add(id);
  }
  listeners.set(update, demand);
  queueMicrotask(drawSymbols);
  return () => { listeners.delete(update); scheduleExpiry(); };
}

const SymbolRow = memo(function SymbolRow({ top, values, grid, cell, glyph }: {
  top: number; values: string[]; grid: string; cell: string; glyph: string;
}) {
  const subscribe = useCallback((update: () => void) => subscribeSheets(values, update), [values]);
  const available = useSyncExternalStore(subscribe, () => values.reduce((mask, key, index) => {
    const id = sheetFor.get(key);
    return unsupported || id === undefined || readySheets.has(id) ? mask | (1 << index) : mask;
  }, 0));
  return <div className={grid} style={{ top }} data-symbol-row={top}>
    {values.map((value, index) => {
      const sprite = available & (1 << index) ? glyphs.get(value) : undefined;
      return <button key={value} type="button" className={cell} aria-label={value}>
        {sprite ? <span aria-hidden className={glyph} data-symbol-glyph
          style={{ backgroundImage: 'url("' + sprite.url + '")', backgroundPosition: sprite.position }} />
          : available & (1 << index) ? value
          : <SkeletonItem as="span" animation="wave" shape={/^[🇦-🇿🏳🏴]/u.test(value) ? 'rectangle' : 'circle'}
              data-symbol-placeholder aria-hidden style={{ width: '72%', height: '72%', pointerEvents: 'none' }} />}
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

export function InputPanel({ editor, conversationId, canSend, close, input, expand, gif, switchTab, desktop }: {
  desktop?: { className: string; disabled: boolean; onOpen: () => void; onInsert: (sticker: ImageAttachment, preview: File) => void };
  editor: RefObject<HTMLDivElement>;
  gif: boolean; switchTab: (gif: boolean) => void;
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
    renderPanel={(library, present) => <div className={mergeClasses(styles.panel, desktop && styles.desktop)} data-input-panel>
    {gif ? library : present && <Symbols editor={editor} pick={pick} expand={desktop ? undefined : expand} />}
    <div className={styles.tabs} role="group" aria-label="输入面板"
      onPointerDown={event => event.preventDefault()}>
      <span aria-hidden className={mergeClasses(styles.indicator, gif && styles.indicatorGif)} />
      <Button className={styles.tab} appearance="subtle" aria-pressed={!gif} onClick={() => switchTab(false)}>表情符号</Button>
      <Button className={styles.tab} appearance="subtle" aria-pressed={gif} onClick={() => switchTab(true)}>GIF</Button>
    </div>
    {!desktop && !gif && <Button className={mergeClasses(styles.corner, styles.dismiss)} shape="circular" appearance="subtle"
      aria-label="关闭表情符号" icon={<DismissRegular />} onClick={close} />}
    {!gif && <Button className={mergeClasses(styles.corner, styles.erase)} shape="circular" appearance="subtle" aria-label="退格" icon={<BackspaceRegular />}
      onPointerDown={event => event.preventDefault()} onClick={() => input('')} />}
  </div>} />;
}
