import { useLayoutEffect, useRef, useState } from "react";

// Close logically first. Only the inert surface stays mounted while its opacity
// settles. Reopening reuses the element and cancels the pending removal.
export function usePopupPresence<T, E extends HTMLElement = HTMLDivElement>(current: T | null) {
  const ref = useRef<E>(null);
  const [last, setLast] = useState(current);
  const closing = current === null && last !== null;
  useLayoutEffect(() => {
    if (current !== null) {
      setLast(current);
      return;
    }
    if (!closing) return;
    const fade = ref.current?.getAnimations?.().find(a => "transitionProperty" in a && a.transitionProperty === "opacity");
    if (!fade) {
      setLast(null);
      return;
    }
    let active = true;
    const remove = () => { if (active) setLast(null); };
    void fade.finished.then(remove, remove);
    return () => { active = false; };
  }, [current, closing]);
  return { ref, displayed: current ?? last, closing };
}

// A transforming parent changes both the anchor's geometry and the containing
// block for fixed popovers. Leave unrelated transitions and spinners running.
export function finishPanelEntrance(host: Element | null, name: "pp-dialog-in" | "pp-rail-enter" | "transform") {
  for (const animation of host?.getAnimations?.() ?? []) {
    if (("animationName" in animation && animation.animationName === name)
      || ("transitionProperty" in animation && animation.transitionProperty === name)) animation.finish();
  }
}

// A portalled surface and its opener form one interaction area. The caller
// owns focus and keyboard behavior, and can add listeners to the same signal.
export function bindPanelDismissal(
  panel: HTMLElement,
  trigger: HTMLElement | null,
  dismiss: () => void,
  onMove = dismiss,
  onResize = onMove,
) {
  const listeners = new AbortController();
  const { signal } = listeners;
  const anchor = trigger?.getBoundingClientRect();
  function outside(event: Event) {
    const target = event.target;
    if (target instanceof Node && !trigger?.contains(target) && !panel.contains(target)) dismiss();
  }
  document.addEventListener("pointerdown", outside, { capture: true, signal });
  document.addEventListener("focusin", outside, { capture: true, signal });
  document.addEventListener("scroll", event => {
    if (!trigger || !anchor || !(event.target instanceof Node) || !event.target.contains(trigger)) return;
    // Scrolling a button into view can deliver its scroll event after open.
    const rect = trigger.getBoundingClientRect();
    if (rect.left !== anchor.left || rect.top !== anchor.top) onMove();
  }, { capture: true, signal });
  window.addEventListener("resize", onResize, { signal });
  return listeners;
}

// A collapsing section can move a button without resizing it. A new sibling
// (e.g. a scan result or an Agent job) can even leave the parent's size intact.
export function observePanelPosition(
  trigger: HTMLElement,
  panel: HTMLElement,
  reposition: (rect: DOMRect) => void,
  dismiss: () => void,
  signal: AbortSignal,
) {
  function measure() {
    if (signal.aborted) return;
    const rect = trigger.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.right <= 0 || rect.left >= window.innerWidth
      || rect.bottom <= 0 || rect.top >= window.innerHeight || trigger.matches(":disabled") || trigger.closest("[inert]")) {
      dismiss();
      return;
    }
    reposition(rect);
  }
  // Watch only the open trigger's ancestor chain, never entire subtrees.
  const size = new ResizeObserver(measure);
  size.observe(panel);
  const layout = new MutationObserver(measure);
  for (let node: HTMLElement | null = trigger; node && node !== document.body; node = node.parentElement) {
    size.observe(node, { box: "border-box" });
    layout.observe(node, { childList: true, attributeFilter: ["disabled", "inert", "hidden", "style", "class"] });
  }
  signal.addEventListener("abort", () => {
    size.disconnect();
    layout.disconnect();
  });
  measure();
}

export function bindAnchoredPanel(
  panel: HTMLElement,
  trigger: HTMLElement | null,
  dismiss: () => void,
  options: { reposition?: () => void; restoreFocus?: () => void } = {},
) {
  panel.focus({ preventScroll: true });
  const listeners = bindPanelDismissal(panel, trigger, dismiss, closeAndRestore, options.reposition);
  function closeAndRestore() {
    // The launcher can differ from the positioning anchor (for example, an
    // editor command opened from the menu while another tool is selected).
    const restore = panel.contains(document.activeElement);
    listeners.abort();
    dismiss();
    if (!restore) return;
    if (options.restoreFocus) options.restoreFocus();
    else trigger?.focus({ preventScroll: true });
  }
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    // A cancelled press on the opener can move focus back without toggling it.
    if (!panel.contains(document.activeElement) && !trigger?.contains(document.activeElement)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) closeAndRestore();
  }, { signal: listeners.signal });
  return () => listeners.abort();
}
