/*
 * React surface kit built from the same Fluent UI package the host uses. The host
 * provides its current theme tokens; plugin pages keep their own CSS for layout.
 */
import { cloneElement, createElement as h, isValidElement, useEffect, useId, useState } from 'react';
import { Button as FluentButton, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Dropdown, Field as FluentField, FluentProvider, Input as FluentInput, Menu, MenuItem, MenuItemRadio, MenuList, MenuPopover, MenuTrigger, Option, Switch as FluentSwitch, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { MotionBehaviourProvider, createPresenceComponent } from '@fluentui/react-motion';
import { ChevronRightRegular, EyeRegular, EyeOffRegular, ChevronDownRegular } from '@fluentui/react-icons';

const usePrimaryStyles = makeStyles({
  disabled: {
    ':disabled': {
      backgroundColor: 'color-mix(in srgb, ' + tokens.colorBrandBackground + ' 34%, ' + tokens.colorNeutralBackground2 + ')',
      color: tokens.colorNeutralForeground3, cursor: 'not-allowed',
    },
  },
});
const buttonHooks = {
  useButtonStyles_unstable(state) {
    const styles = usePrimaryStyles();
    if (state.appearance === 'primary' && state.disabled) {
      state.root.className = mergeClasses(state.root.className, styles.disabled);
    }
  },
};

const useStyles = makeStyles({
  stack: { display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 },
  group: { minWidth: 0, flexShrink: 0, width: '100%', containerType: 'inline-size', containerName: 'setting-group' },
  heading: { margin: '0 2px 8px', fontSize: tokens.fontSizeBase400, lineHeight: tokens.lineHeightBase400, fontWeight: tokens.fontWeightSemibold, color: tokens.colorNeutralForeground1 },
  panel: { display: 'flex', flexDirection: 'column', borderRadius: tokens.borderRadiusXLarge, backgroundColor: tokens.colorNeutralBackground2, border: '1px solid ' + tokens.colorNeutralStroke3, '--setting-inset': '16px', '@container setting-group (max-width: 400px)': { '--setting-inset': '12px' } },
  padded: { gap: '14px', padding: 'var(--setting-inset)' },
  row: { display: 'flex', gap: '14px', alignItems: 'center', boxSizing: 'border-box', minHeight: '56px', padding: '12px 0', marginInline: 'var(--setting-inset)', minWidth: 0, '& + &::before': { content: '""', position: 'absolute', insetInline: 'var(--line-inset, 0px)', top: 0, height: '1px', backgroundColor: tokens.colorNeutralStroke2 }, position: 'relative', '@container setting-group (max-width: 400px)': { gap: '8px' } },
  copy: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: '3px', overflowWrap: 'anywhere' },
  hint: { color: tokens.colorNeutralForeground3, lineHeight: '1.55' },
  actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
  action: { flexShrink: 0, maxWidth: '62%', '& .fui-Input': { minWidth: 0, maxWidth: '100%' }, display: 'flex', justifyContent: 'end', minWidth: 0 },
  link: { '--line-inset': 'var(--setting-inset)', padding: '14px var(--setting-inset)', marginInline: 0, borderRadius: tokens.borderRadiusXLarge, color: 'inherit', textDecoration: 'none', '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover } }, ':active': { backgroundColor: tokens.colorNeutralBackground2Pressed }, ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '1px' } },
  menuTrigger: { alignSelf: 'stretch', border: 0, marginInline: 0, background: 'transparent', font: 'inherit', textAlign: 'start', cursor: 'pointer' },
  choice: { justifyContent: 'space-between', maxWidth: '100%', width: '188px', '@container setting-group (max-width: 400px)': { width: '134px' } },
  label: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', minWidth: 0 },
  chevron: { flexShrink: 0, color: tokens.colorNeutralForeground2 },
  code: { fontFamily: tokens.fontFamilyMonospace, fontSize: '16px', backgroundColor: tokens.colorNeutralBackground3, padding: '4px 8px', borderRadius: tokens.borderRadiusMedium, userSelect: 'all', overflowWrap: 'anywhere' },
});

export function PluginRoot({ children }) {
  const [theme, setTheme] = useState(null);
  useEffect(() => {
    let live = true;
    let off = () => {};
    void (async () => {
      const init = await window.closechat.ready;
      if (!live) return;
      if (init?.theme?.tokens) setTheme(init.theme.tokens);
      off = window.closechat.theme.onChange(next => { if (next?.tokens) setTheme(next.tokens); });
    })();
    return () => { live = false; off(); };
  }, []);
  if (!theme) return null;
  return h(FluentProvider, { theme, customStyleHooks_unstable: buttonHooks, style: { background: 'transparent' } },
    h(MotionBehaviourProvider, { value: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'skip' : 'default' }, children));
}

export function Button({ appearance = 'secondary', ...props }) {
  return h(FluentButton, { appearance, ...props });
}

export function Group({ title, rows = false, children }) {
  const styles = useStyles();
  return h('section', { className: styles.group, 'aria-label': title },
    h('h2', { className: styles.heading }, title),
    h('div', { className: mergeClasses(styles.panel, !rows && styles.padded) }, children));
}

export function Panel({ children }) {
  const styles = useStyles();
  return h('div', { className: styles.stack }, children);
}

export function Row({ title, hint, children }) {
  const styles = useStyles();
  return h('div', { className: styles.row },
    h('span', { className: styles.copy }, h(Text, { weight: 'medium' }, title), hint ? h(Text, { size: 200, className: styles.hint }, hint) : null),
    children ? h('div', { className: styles.action }, children) : null);
}

const rowPopoverMotion = createPresenceComponent({
  enter: [
    { keyframes: [{ opacity: 0 }, { opacity: 1 }], duration: 140, easing: 'linear', fill: 'both' },
    { keyframes: [{ transform: 'translateY(6px) scale(.96)' }, { transform: 'translate(0px,0px) scale(1)' }], duration: 240, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', composite: 'add', fill: 'both' },
  ],
  exit: [
    { keyframes: [{ opacity: 1 }, { opacity: 0 }], duration: 100, easing: 'linear', fill: 'both' },
    { keyframes: [{ transform: 'translate(0px,0px) scale(1)' }, { transform: 'translateY(2px) scale(.98)' }], duration: 160, easing: 'cubic-bezier(0.4, 0, 1, 1)', composite: 'add', fill: 'both' },
  ],
});

export function Choice({ label, value, options, onChange, disabled }) {
  const styles = useStyles();
  const name = useId();
  const surfaceMotion = { children: (_state, { children, ...props }) => h(rowPopoverMotion, props, children) };
  return h(Menu, { surfaceMotion, checkedValues: { [name]: [value] },
    onCheckedValueChange: (_, data) => {
      const next = data.checkedItems[0];
      if (!disabled && next !== value && options.some(item => item.value === next)) onChange(next);
    } },
    h(MenuTrigger, { disableButtonEnhancement: true },
      h(FluentButton, { type: 'button', className: styles.choice, 'aria-label': label, disabled,
        icon: h(ChevronDownRegular), iconPosition: 'after' },
        h('span', { className: styles.label }, options.find(option => option.value === value)?.label ?? '请选择'))),
    h(MenuPopover, null, h(MenuList, null, options.map(option =>
      h(MenuItemRadio, { key: option.value, name, value: option.value }, option.label)))));
}

export function MenuRow({ title, hint, items, disabled = false }) {
  const styles = useStyles();
  const name = useId();
  const surfaceMotion = { children: (_state, { children, ...props }) => h(rowPopoverMotion, props, children) };
  return h(Menu, { surfaceMotion },
    h(MenuTrigger, { disableButtonEnhancement: true },
      h('button', { type: 'button', className: mergeClasses(styles.row, styles.link, styles.menuTrigger), disabled, 'aria-haspopup': 'menu' },
        h('span', { className: styles.copy }, h(Text, { weight: 'medium' }, title), hint ? h(Text, { size: 200, className: styles.hint }, hint) : null),
        h(ChevronRightRegular, { className: styles.chevron, 'aria-hidden': true }))),
    h(MenuPopover, { positioning: { position: 'below', align: 'end', offset: { crossAxis: -4, mainAxis: 4 } } },
      h(MenuList, null, items.map(item => item.checked !== undefined
        ? h(MenuItemRadio, { key: item.id, name, checked: item.checked, disabled: item.disabled, onClick: item.onSelect }, item.label)
        : h(MenuItem, { key: item.id, disabled: item.disabled, onClick: item.onSelect }, item.label)))));
}

export function ActionRow({ title, hint, disabled = false, onClick }) {
  const styles = useStyles();
  return h('button', { type: 'button', className: mergeClasses(styles.row, styles.link, styles.menuTrigger), disabled, onClick, 'aria-label': typeof title === 'string' ? title : undefined },
    h('span', { className: styles.copy }, h(Text, { weight: 'medium' }, title), hint ? h(Text, { size: 200, className: styles.hint }, hint) : null),
    h(ChevronRightRegular, { className: styles.chevron, 'aria-hidden': true }));
}

export function Confirm({ open, title, children, confirmLabel = '确认', busy = false, onConfirm, onCancel }) {
  return h(Dialog, { open, onOpenChange: (_event, data) => { if (!data.open) onCancel(); } },
    h(DialogSurface, null, h(DialogBody, null,
      h(DialogTitle, null, title),
      h(DialogContent, null, children),
      h(DialogActions, null,
        h(FluentButton, { onClick: onCancel, disabled: busy }, '取消'),
        h(FluentButton, { appearance: 'primary', onClick: onConfirm, disabled: busy }, busy ? '处理中…' : confirmLabel)))));
}

export function Hint({ children }) {
  const styles = useStyles();
  return h(Text, { size: 200, className: styles.hint }, children);
}

export function Actions({ children }) {
  const styles = useStyles();
  return h('div', { className: styles.actions }, children);
}

export function Field({ label, hint, error, children }) {
  const generated = useId();
  const id = isValidElement(children) && children.props.id !== undefined ? children.props.id : generated;
  const control = isValidElement(children) && children.props.id === undefined ? cloneElement(children, { id }) : children;
  return h(FluentField, { label, hint, validationMessage: error, validationState: error ? 'error' : 'none' }, control);
}

export function Password({ value, ...props }) {
  const [visible, setVisible] = useState(false);
  return h(FluentInput, { ...props, value, type: visible && value ? 'text' : 'password',
    root: { onBlurCapture: event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setVisible(false);
    } },
    contentAfter: value ? h(FluentButton, { type: 'button', size: 'small', appearance: 'transparent',
      icon: h(visible ? EyeOffRegular : EyeRegular), 'aria-label': visible ? '隐藏口令' : '显示口令',
      'aria-pressed': visible, onClick: () => setVisible(!visible) }) : null });
}

export function Input(props) { return h(FluentInput, props); }

export function Switch(props) { return h(FluentSwitch, props); }

export function Select({ label, value, options, onChange, disabled = false }) {
  const current = options.find(option => option.value === value) ?? options[0];
  return h(FluentField, { label },
    h(Dropdown, {
      value: current?.label ?? '',
      selectedOptions: current ? [current.value] : [],
      disabled,
      onOptionSelect: (_event, data) => { if (typeof data.optionValue === 'string') onChange(data.optionValue); },
      button: { style: { width: '100%' } },
    }, options.map(option => h(Option, { key: option.value, value: option.value }, option.label))));
}

export function Code({ children }) {
  const styles = useStyles();
  return h('code', { className: styles.code, 'data-plugin-code': '' }, children);
}
