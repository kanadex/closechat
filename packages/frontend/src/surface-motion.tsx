/* Fluent presence animations retain placement, dismissal and keyboard behavior. */
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject, type ComponentProps } from "react";
import { resolvePositioningShorthand, type PositioningProps } from "@fluentui/react-positioning";
import {
  Accordion, AccordionHeader, AccordionItem, type AccordionPanelProps,
  useAccordionPanel_unstable, useAccordionPanelStyles_unstable, renderAccordionPanel_unstable,
  Button, Dialog, Menu, MenuItemRadio, MenuList, MenuPopover, MenuTrigger, Popover,
  makeStyles, tokens, useFieldControlProps_unstable
} from "@fluentui/react-components";

import { ChevronDownRegular } from '@fluentui/react-icons';
import { createPresenceComponent, type AtomMotion } from "@fluentui/react-motion";

// Fluent's disabled hover rule can outlive the pointer-down transition.
// Use only on a pending primary action, leaving secondary and subtle buttons alone.
export const pendingAccentStyle = {
  backgroundColor: 'color-mix(in srgb, ' + tokens.colorBrandBackground + ' 34%, ' + tokens.colorNeutralBackground2 + ')',
  color: tokens.colorNeutralForeground2,
  cursor: 'not-allowed',
} as const;

const FLYOUT_ORIGIN = "var(--closechat-flyout-origin, center top)";

function flyoutOffset(distance: number, scale: number): string {
  return `translate(calc(var(--fui-positioning-slide-direction-x, 0px) * ${distance}), calc(var(--fui-positioning-slide-direction-y, -1px) * ${distance})) scale(${scale})`;
}

function opacityMotion(from: number | string, to: number, duration: number): AtomMotion {
  return { keyframes: [{ opacity: from }, { opacity: to }], duration, easing: "linear", fill: "both" };
}

const restingTransform = "translate(0px, 0px) scale(1)";
const flyoutEnterStart = `var(--closechat-flyout-start-transform, ${flyoutOffset(6, 0.96)})`;

// Add the animation after Fluent's positioning transform so scaling never moves the placement itself.
function flyoutMovement(from: string, to: string, origin: string, duration: number, easing: string): AtomMotion[] {
  return [
    { keyframes: [{ transform: from }, { transform: to }], duration, easing, composite: "add", fill: "both" },
    { keyframes: [{ transformOrigin: origin }, { transformOrigin: origin }], duration, fill: "both" }
  ];
}

export const popoverMotion = createPresenceComponent({
  enter: [
    opacityMotion("var(--closechat-flyout-start-opacity, 0)", 1, 140),
    ...flyoutMovement(flyoutEnterStart, restingTransform, "0px 0px", 240, "cubic-bezier(0.16, 1, 0.3, 1)")
  ],
  exit: [
    opacityMotion(1, 0, 100),
    ...flyoutMovement(restingTransform, flyoutOffset(2, 0.98), FLYOUT_ORIGIN, 160, "cubic-bezier(0.4, 0, 1, 1)")
  ]
});

const modalTiming = { duration: 250, fill: "both" } as const;
const modalOrigin = "var(--closechat-dialog-origin, center)";
const modalHidden = { opacity: 0, scale: "0.5", transformOrigin: modalOrigin };
const modalShown = { opacity: 1, scale: "1", transformOrigin: modalOrigin };

export const dialogMotion = createPresenceComponent({
  enter: { ...modalTiming, keyframes: [modalHidden, modalShown], easing: "cubic-bezier(0, 0, 0.2, 1)" },
  exit: { ...modalTiming, keyframes: [modalShown, modalHidden], easing: "cubic-bezier(0.4, 0, 1, 1)" }
});

export type Anchor = { x: number; y: number };

export function triggerRect(target: EventTarget | null): DOMRect | null {
  const button = target instanceof Element ? target.closest("button, a[href], [role=button], [role=menuitem], [role=menuitemradio], [role=row]") : null;
  return button?.getBoundingClientRect() ?? null;
}

export function triggerCenter(target: EventTarget | null): Anchor | null {
  const rect = triggerRect(target);
  if (!rect) return null;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function getRestingPosition(surface: HTMLElement) {
  // Remove the contribution of the current animation to the viewport rectangle.
  const style = getComputedStyle(surface);
  const [ox = 0, oy = 0] = style.transformOrigin.split(" ").map(parseFloat);
  const [sx = 1, sy = sx] = style.scale === "none" ? [] : style.scale.split(" ").map(parseFloat);
  const [tx = 0, ty = 0] = style.translate === "none" ? [] : style.translate.split(" ").map(parseFloat);
  const rect = surface.getBoundingClientRect();
  const left = rect.left - tx - (1 - sx) * ox;
  const top = rect.top - ty - (1 - sy) * oy;
  return { left, top, width: rect.width / sx, height: rect.height / sy };
}

export function setSurfaceAnchor(surface: HTMLElement, property: string, anchor: Anchor) {
  const { left, top } = getRestingPosition(surface);
  surface.style.setProperty(property, `${anchor.x - left}px ${anchor.y - top}px`);
}

/** Bind the initiating control to this request, including after async work or menu dismissal. */
export function dialogAnchor(surface:HTMLElement|null, anchor:Anchor|null|undefined) {
  if(!surface||!anchor)return;
  surface.dataset.explicitOrigin='true';
  setSurfaceAnchor(surface,'--closechat-dialog-origin',anchor);
}

// A sandbox can suggest a visual origin only inside its own visible viewport.
export function frameAnchor(frame:HTMLIFrameElement|null,value:unknown):Anchor|null {
  if(!frame||!value||typeof value!=='object')return null;
  const {x,y}=value as Partial<Anchor>;
  if(typeof x!=='number'||typeof y!=='number'||!Number.isFinite(x)||!Number.isFinite(y)
    ||x<0||y<0||x>frame.clientWidth||y>frame.clientHeight||!frame.offsetWidth||!frame.offsetHeight)return null;
  const rect=frame.getBoundingClientRect();
  const left=rect.left+(frame.clientLeft+x)*rect.width/frame.offsetWidth;
  const top=rect.top+(frame.clientTop+y)*rect.height/frame.offsetHeight;
  return left>=0&&top>=0&&left<=innerWidth&&top<=innerHeight?{x:left,y:top}:null;
}

export function setFlyoutStart(surface: HTMLElement, trigger: DOMRect | null, anchorExit = false) {
  const style = surface.style;
  if (!trigger || !trigger.width || !trigger.height) {
    if (anchorExit) style.removeProperty("--closechat-flyout-origin");
    style.removeProperty("--closechat-flyout-start-transform");
    style.removeProperty("--closechat-flyout-start-opacity");
    return;
  }
  const rect = surface.getBoundingClientRect();
  const computed = getComputedStyle(surface);
  const matrix = new DOMMatrixReadOnly(computed.transform === "none" ? undefined : computed.transform);
  const placement = new DOMMatrixReadOnly(style.transform || undefined);
  const [ox = 0, oy = 0] = computed.transformOrigin.split(" ").map(parseFloat);
  const left = rect.left - matrix.e + placement.e - (1 - matrix.a) * ox;
  const top = rect.top - matrix.f + placement.f - (1 - matrix.d) * oy;
  const width = rect.width / matrix.a;
  const height = rect.height / matrix.d;
  if (!width || !height) return;
  if (anchorExit) style.setProperty("--closechat-flyout-origin",
    `${trigger.left + trigger.width / 2 - left}px ${trigger.top + trigger.height / 2 - top}px`);
  style.setProperty("--closechat-flyout-start-transform",
    `translate(${trigger.left - left}px, ${trigger.top - top}px) scale(${trigger.width / width}, ${trigger.height / height})`
  );
  style.setProperty("--closechat-flyout-start-opacity", "0.32");
}

const SURFACE_SELECTOR = ".fui-DialogSurface";

// Controlled dialogs that open outside DialogTrigger can use the last activation in this task.
export function installSurfaceOrigin(): () => void {
  let anchor: Anchor | null = null;
  let expiry = 0;
  const capture = (event: MouseEvent) => {
    anchor = event.detail > 0 ? { x: event.clientX, y: event.clientY } : triggerCenter(event.target);
    window.clearTimeout(expiry);
    expiry = window.setTimeout(() => { anchor = null; }, 120);
  };
  const observer = new MutationObserver((records) => {
    if (!anchor) return;
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        const surface = node.matches(SURFACE_SELECTOR) ? node : node.querySelector<HTMLElement>(SURFACE_SELECTOR);
        if (!surface || surface.dataset.explicitOrigin) continue;
        // A viewport-sized viewer has its resting origin at (0,0). Measuring its
        // animated rect here would force another style/layout flush during enter.
        if (surface.hasAttribute("data-viewport-dialog"))
          surface.style.setProperty("--closechat-dialog-origin", anchor.x + "px " + anchor.y + "px");
        else setSurfaceAnchor(surface, "--closechat-dialog-origin", anchor);
      }
    }
  });
  document.addEventListener("click", capture, true);
  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    document.removeEventListener("click", capture, true);
    window.clearTimeout(expiry);
    observer.disconnect();
  };
}

const flyout = {
  children: (_: unknown, { children, ...props }: Parameters<NonNullable<NonNullable<ComponentProps<typeof Menu>["surfaceMotion"]>["children"]>>[1]) => (
    <FlyoutMotion {...props}>{children}</FlyoutMotion>
  )
} satisfies NonNullable<ComponentProps<typeof Menu>["surfaceMotion"]>;

const FlyoutMotion = popoverMotion;

function useFlyoutAnchor(positioning: ComponentProps<typeof Menu>["positioning"], anchorRef?: RefObject<HTMLElement>) {
  const anchor = useRef<DOMRect | null>(null);
  const options = resolvePositioningShorthand(positioning);
  const onPositioningEnd: PositioningProps["onPositioningEnd"] = (event) => {
    options.onPositioningEnd?.(event);
    if (!(event.target instanceof HTMLElement)) return;
    setFlyoutStart(event.target, anchorRef?.current?.getBoundingClientRect() ?? anchor.current, !!anchorRef);
  };
  return { anchor, positioning: { ...options, ...(anchorRef ? {target:anchorRef.current} : {}), onPositioningEnd } };
}

export function AppMenu(props: ComponentProps<typeof Menu>) {
  const { anchor, positioning } = useFlyoutAnchor(props.positioning);
  return <Menu {...props} positioning={positioning} surfaceMotion={flyout} onOpenChange={(event, data) => {
    if (data.open) anchor.current = triggerRect(event.target);
    props.onOpenChange?.(event, data);
  }} />;
}

// A row can own activation and focus while its trailing icon owns placement and motion.
export function AppPopover({anchorRef, ...props}: ComponentProps<typeof Popover> & {anchorRef?: RefObject<HTMLElement>}) {
  const { anchor, positioning } = useFlyoutAnchor(props.positioning, anchorRef);
  return <Popover {...props} positioning={positioning} surfaceMotion={flyout} onOpenChange={(event, data) => {
    if (data.open && !anchorRef) anchor.current = triggerRect(event.target);
    props.onOpenChange?.(event, data);
  }} />;
}

/**
 * Retain presentation data until Fluent finishes the exit motion. Action
 * handlers still consult the live target. Never pass secrets or credentials.
 */
export function useDialogContent<T>(current: T | null) {
  const [last, keep] = useState<T | null>(current);
  const visible = useRef(current !== null);
  useLayoutEffect(() => {
    visible.current = current !== null;
    if (current !== null) keep(current);
  }, [current]);
  return {
    content: current ?? last,
    onExited: () => { if (!visible.current) keep(null); },
  };
}

export function AppDialog({ onEntered, onExited, ...props }: ComponentProps<typeof Dialog> & { onEntered?: () => void; onExited?: () => void }) {
  return (
    <Dialog {...props} surfaceMotion={{
      children: (_, { children, visible, appear, unmountOnExit }) => (
        <DialogMotion visible={visible ?? false} appear={appear ?? false} unmountOnExit={unmountOnExit ?? false}
          onMotionFinish={(_, { direction }) => { if (direction === "exit") onExited?.(); else onEntered?.(); }}>
          {children}
        </DialogMotion>
      )
    }} />
  );
}

const DialogMotion = dialogMotion;

export function AppAccordionPanel(props: AccordionPanelProps) {
  const state = useAccordionPanel_unstable(props, null);
  useAccordionPanelStyles_unstable(state);
  // React 18 drops boolean inert on DOM elements. Keep Fluent's closing
  // panel unfocusable until the motion finishes by using its HTML form.
  if (!state.open) Reflect.set(state.root, 'inert', '');
  return renderAccordionPanel_unstable(state);
}

const useDisclosureStyles = makeStyles({
  root: { minWidth: 0, overflowWrap: 'anywhere' },
  header: { paddingInline: tokens.spacingHorizontalXS, fontWeight: tokens.fontWeightSemibold,
    borderRadius: tokens.borderRadiusMedium, minHeight: '36px',
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover } } },
  panel: { margin: 0, minWidth: 0 },
  external: { display: 'contents' },
});

// Keep AccordionPanel mounted while closing. Fluent owns the height, fade,
// direction changes, reduced-motion behavior and final unmount.
export function AppDisclosure({ title, defaultOpen = false, children, className }: {
  title: string; defaultOpen?: boolean; children: ReactNode; className?: string;
}) {
  const styles = useDisclosureStyles();
  return <Accordion collapsible defaultOpenItems={defaultOpen ? ['body'] : []} className={styles.root}
    data-disclosure="">
    <AccordionItem value="body" className={className}>
      <AccordionHeader button={{className: styles.header}} expandIconPosition="end">{title}</AccordionHeader>
      <AppAccordionPanel className={styles.panel}>{children}</AppAccordionPanel>
    </AccordionItem>
  </Accordion>;
}

// A toolbar or progress row can own the trigger outside the panel.
export function AppCollapse({ open, id, labelledBy, children }: {
  open: boolean; id: string; labelledBy: string; children: ReactNode;
}) {
  const styles = useDisclosureStyles();
  return <Accordion className={styles.external} collapsible openItems={open ? ['body'] : []}>
    <AccordionItem value="body" className={styles.external}>
      <AppAccordionPanel id={id} role="region" aria-labelledby={labelledBy} className={styles.panel}>
        {children}
      </AppAccordionPanel>
    </AccordionItem>
  </Accordion>;
}

const useChoiceStyles = makeStyles({
  trigger: { justifyContent: 'space-between', textAlign: 'start' },
  inline: {
    minWidth: 0, justifySelf: 'start', paddingInline: tokens.spacingHorizontalXS, marginInlineStart: '-4px',
    gap: tokens.spacingHorizontalXS, whiteSpace: 'nowrap',
    '& .fui-Button__icon': { fontSize: tokens.fontSizeBase300, width: 'auto' },
    '& > span:first-child': { borderBottom: '1px dotted '+tokens.colorNeutralStroke1Hover },
  },
  label: { minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
  list: { maxHeight: 'min(320px, 55vh)', maxWidth: 'min(360px, 85vw)', overflowY: 'auto', overflowWrap: 'anywhere' },
});

export function ChoiceMenu<Value extends string>({ options, value, onChange, selectedLabel, label, disabled, inline }: {
  options: readonly { value: Value; label: string }[];
  value: Value;
  onChange: (value: Value) => void;
  selectedLabel?: string;
  label?: string;
  disabled?: boolean;
  inline?: boolean;
}) {
  const styles = useChoiceStyles();
  const field = useFieldControlProps_unstable({}, { supportsLabelFor: true });
  return <AppMenu checkedValues={{ choice: [value] }} onCheckedValueChange={(_, data) => {
    const selected = options.find(option => option.value === data.checkedItems[0]);
    if (!disabled && selected && selected.value !== value) onChange(selected.value);
  }}>
    <MenuTrigger disableButtonEnhancement>
      <Button {...field} {...(label ? { 'aria-label': label } : {})} disabled={!!disabled}
        data-choice-trigger={value} type="button" appearance={inline ? 'subtle' : 'secondary'}
        className={inline ? styles.inline : styles.trigger} icon={<ChevronDownRegular />} iconPosition="after">
        <span className={styles.label}>{selectedLabel ?? options.find(option => option.value === value)?.label}</span>
      </Button>
    </MenuTrigger>
    <MenuPopover><MenuList className={styles.list}>
      {options.map(option => <MenuItemRadio key={option.value} data-choice-value={option.value} name="choice" value={option.value}>{option.label}</MenuItemRadio>)}
    </MenuList></MenuPopover>
  </AppMenu>;
}
