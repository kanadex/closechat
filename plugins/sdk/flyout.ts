// Pure motion and placement shared by the host and standalone surfaces.
const FLYOUT_ORIGIN = "var(--closechat-flyout-origin, center top)";

function flyoutOffset(distance: number, scale: number): string {
  return `translate(calc(var(--fui-positioning-slide-direction-x, 0px) * ${distance}), calc(var(--fui-positioning-slide-direction-y, -1px) * ${distance})) scale(${scale})`;
}

function opacityMotion(from: number | string, to: number, duration: number) {
  return { keyframes: [{ opacity: from }, { opacity: to }], duration, easing: "linear", fill: "both" as const };
}

const restingTransform = "translate(0px, 0px) scale(1)";
const flyoutEnterStart = `var(--closechat-flyout-start-transform, ${flyoutOffset(6, 0.96)})`;

// Add the animation after Fluent's positioning transform so scaling never moves the placement itself.
function flyoutMovement(from: string, to: string, origin: string, duration: number, easing: string) {
  return [
    { keyframes: [{ transform: from }, { transform: to }], duration, easing, composite: "add" as const, fill: "both" as const },
    { keyframes: [{ transformOrigin: origin }, { transformOrigin: origin }], duration, fill: "both" as const }
  ];
}

export const flyoutMotion = {
  enter: [
    opacityMotion("var(--closechat-flyout-start-opacity, 0)", 1, 140),
    ...flyoutMovement(flyoutEnterStart, restingTransform, "0px 0px", 240, "cubic-bezier(0.16, 1, 0.3, 1)")
  ],
  exit: [
    opacityMotion(1, 0, 100),
    ...flyoutMovement(restingTransform, flyoutOffset(2, 0.98), FLYOUT_ORIGIN, 160, "cubic-bezier(0.4, 0, 1, 1)")
  ]
};

export function triggerRect(target: EventTarget | null): DOMRect | null {
  const button = target instanceof Element ? target.closest("button, a[href], [role=button], [role=menuitem], [role=menuitemradio], [role=row]") : null;
  return button?.getBoundingClientRect() ?? null;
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
