import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";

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
