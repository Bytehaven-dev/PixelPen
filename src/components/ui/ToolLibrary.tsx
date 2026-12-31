import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";

// Keep both libraries attached to their button, even when it sits over artwork.
// A stamp command can open without a button, in which case the dock is the anchor.
export function placeToolLibrary(panel: HTMLElement, button: HTMLElement | null) {
  const gap = 6;
  const dock = button?.closest<HTMLElement>(".controls") ?? document.querySelector<HTMLElement>(".controls");
  const rect = (button ?? dock?.querySelector(".controls-head") ?? dock)?.getBoundingClientRect();
  const width = panel.offsetWidth;
  const edge = dock?.dataset.dock;
  // In narrow windows, clamping a side flyout would cover the button itself.
  const toRight = edge === "left" && rect && innerWidth - rect.right >= width + 2 * gap;
  const toLeft = edge === "right" && rect && rect.left >= width + 2 * gap;
  const left = !rect ? (innerWidth - width) / 2 : toRight ? rect.right + gap
    : toLeft ? rect.left - width - gap : rect.left;
  panel.style.left = Math.round(Math.max(gap, Math.min(left, innerWidth - width - gap))) + "px";
  panel.removeAttribute("data-compact");
  if (toLeft || toRight) {
    panel.dataset.side = toRight ? "right" : "left";
    panel.style.bottom = "";
    panel.style.maxHeight = "";
    panel.style.top = Math.round(Math.max(gap, Math.min(rect.top, innerHeight - panel.offsetHeight - gap))) + "px";
    return;
  }
  // Reserve a row plus all fixed controls, even if the previous cap hid some of
  // them. Switching between short and long lists alone must not flip the shelf.
  const list = panel.querySelector<HTMLElement>(".brush-list, .stamp-list")!;
  const required = () => panel.offsetHeight - list.offsetHeight + (panel.scrollHeight - panel.clientHeight)
    + parseFloat(getComputedStyle(list).minHeight);
  const minimum = required();
  const above = Math.floor((rect?.top ?? innerHeight) - 2 * gap);
  const below = rect ? Math.floor(innerHeight - rect.bottom - 2 * gap) : 0;
  let up = above >= below || (edge === "bottom" && above >= minimum);
  // Keep a bottom dock opening upward across shelf changes if tighter spacing
  // alone leaves enough room for the current stamp and one complete row.
  if (!up && edge === "bottom" && list.classList.contains("stamp-list")) {
    panel.toggleAttribute("data-compact", true);
    up = above >= required();
  }
  const space = up ? above : below;
  panel.dataset.side = up ? "top" : "bottom";
  panel.toggleAttribute("data-compact", space < minimum);
  panel.style.maxHeight = space + "px";
  panel.style[up ? "top" : "bottom"] = "";
  panel.style[up ? "bottom" : "top"] = innerHeight - space - gap + "px";
}

// Let the IME consume Escape without forwarding a legacy 229 event to the
// document's outside-panel listener. A held key only cancels one level.
export function libraryEscape(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  event.stopPropagation();
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
  event.preventDefault();
  return !event.repeat;
}

export function ToolLibraryList({ className, category, children }: {
  className: string; category: string; children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const previous = useRef(category);
  useLayoutEffect(() => {
    if (previous.current === category) return;
    previous.current = category;
    const el = list.current!;
    el.scrollTop = 0;
    // The popup already animates on open. Fade only subsequent categories.
    el.dataset.switched = "";
  }, [category]);
  return <div ref={list} className={className}><div key={category}>{children}</div></div>;
}

// While a requested operation is in flight, a pointer must not start a stroke
// with the previous tool. A click can still follow a cancelled pointerdown.
export function guardToolLibrary(panel: HTMLElement, reposition: () => void) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  function guard(event: Event) {
    const target = event.target;
    if (!(target instanceof Element) || panel.contains(target) || !target.closest(".shell")) return;
    // The window close handler will explain why the pending dialog blocks quit.
    const closing = target.closest(".win-close");
    if (event.type === "click" && closing) return;
    if (event.type === "focusin") {
      panel.focus({ preventScroll: true });
      return;
    }
    // A failure can re-enable the controls between press and release. Keep
    // that release on the shelf so it cannot toggle away the error message.
    if (event.type === "pointerdown" && event instanceof PointerEvent && event.isTrusted && !closing) {
      panel.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
    event.stopPropagation();
  }
  panel.focus({ preventScroll: true });
  for (const event of ["pointerdown", "click", "contextmenu", "focusin"]) {
    document.addEventListener(event, guard, options);
  }
  window.addEventListener("resize", reposition, options);
  document.addEventListener("scroll", reposition, options);
  return () => controller.abort();
}
