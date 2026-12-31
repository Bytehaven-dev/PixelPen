import { useLayoutEffect, useRef } from "react";

const settleByBar = new WeakMap<Element, () => void>();

/** Resolve a popup anchor at its final position without touching unrelated animations. */
export function settleToolbarMotion(anchor: Element | null): void {
  const bar = anchor?.closest(".controls");
  if (bar) settleByBar.get(bar)?.();
}

/**
 * Keep the dock's actual measurements final for scroll snapping, hit testing
 * and popover anchors. Only the painted edge and surviving controls travel.
 */
export function useToolbarMotion(vertical: boolean) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar?.parentElement) return;
    const stage = bar.parentElement;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    const axis = vertical ? "height" : "width";
    const moves = new Map<HTMLElement, Animation>();
    let previousSpan = 0;
    let previous = new Map<HTMLElement, number>();
    let unpaging: HTMLElement | null = null;
    function stop() {
      moves.forEach(move => move.cancel());
      moves.clear();
      bar?.removeAttribute("data-moving");
    }
    function settle() {
      stop();
      bar?.removeAttribute("data-resizing");
    }
    settleByBar.set(bar, () => {
      settle();
      // A press can commit a number and open a popup before the resize delivery.
      // Don't start a new transition underneath the already positioned popup.
      const span = bar.getBoundingClientRect()[axis];
      if (span !== previousSpan) {
        previousSpan = span;
        bar.style.setProperty("--dock-span", span + "px");
      }
    });
    // Blur commits the tool number after pointerdown, before the button's click.
    // Keep the press while the button travels, but allow a drag out of its
    // original bounds to cancel the click just as it would on a stationary button.
    const keepPress = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary || !event.isTrusted || !(event.target instanceof Element)) return;
      const button = event.target.closest("button");
      if (!button || button.disabled || (!bar.querySelector(".tool-number input:focus")
        && ![...moves.keys()].some(item => item.contains(button)))) return;
      const { pointerId } = event;
      const box = button.getBoundingClientRect();
      const leave = (move: PointerEvent) => {
        if (move.pointerId !== pointerId || !button.hasPointerCapture(pointerId)) return;
        if (move.clientX < box.left || move.clientX >= box.right || move.clientY < box.top || move.clientY >= box.bottom) {
          button.releasePointerCapture(pointerId);
        }
      };
      button.setPointerCapture(pointerId);
      button.addEventListener("pointermove", leave);
      button.addEventListener("lostpointercapture", () => button.removeEventListener("pointermove", leave), { once: true });
    };
    bar.addEventListener("pointerdown", keepPress, true);
    const observer = new ResizeObserver(entries => {
      // Ignore motion caused by a window/pane resize, without skipping the
      // next tool change if the dock itself still fitted at its old size.
      const entry = entries.find(item => item.target === bar);
      if (!entry) {
        settle();
        return;
      }
      // The paging observer may already have cleared page margins since this
      // resize was queued. Use the same live box for both position and span.
      const origin = bar.getBoundingClientRect();
      const span = origin[axis];
      const row = bar.querySelector<HTMLElement>(".control-fields");
      const resizing = entries.some(item => item.target === stage) || (unpaging !== null && unpaging === row);
      const animate = !resizing && !reduce.matches && previousSpan > 0 && span > 0 && span !== previousSpan;
      previousSpan = span;
      // If a scrub reverses mid-transition, continue from the visible positions.
      const center = (vertical ? origin.top : origin.left) + span / 2;
      const position = (item: HTMLElement) => {
        const rect = item.getBoundingClientRect();
        // The zoom group can gain buttons at a breakpoint. Keep its outer edge pinned.
        if (item.classList.contains("zoom-controls")) return (vertical ? rect.bottom : rect.right) - center;
        return (vertical ? rect.top : rect.left) - center;
      };
      const moving = new Map<HTMLElement, number>();
      if (animate) for (const item of moves.keys()) moving.set(item, position(item));
      stop();
      const paged = row && (vertical ? row.scrollHeight > row.clientHeight : row.scrollWidth > row.clientWidth);
      // A widened stage can drop its page margins and then both arrows in separate deliveries.
      unpaging = resizing && !vertical && !paged && row?.previousElementSibling ? row : null;
      const items = bar.querySelectorAll<HTMLElement>(
        ":scope > :not(.control-pages, .control-fields)" + (paged ? "" : ", .control-fields > *"),
      );
      // A page (including its arrows) or a newly inserted group already has
      // live targets at its final position. Reserve that space from frame one.
      // Share the free gap between neighbours and start the backdrop there too.
      let travel = Infinity;
      if (animate && (paged || [...items].some(item => item.parentElement === bar && !previous.has(item)))) {
        const gap = parseFloat(getComputedStyle(bar)[vertical ? "rowGap" : "columnGap"]) || 0;
        travel = gap / 2;
        const painted = parseFloat(getComputedStyle(bar, "::before")[axis]) + 2;
        if (Math.abs(painted - span) > gap) {
          bar.removeAttribute("data-resizing");
          bar.style.setProperty("--dock-span", span + Math.sign(painted - span) * gap + "px");
        }
      }
      const next = new Map<HTMLElement, number>();
      for (const item of items) if (item.offsetWidth) next.set(item, position(item));
      const last = previous;
      previous = next;
      bar.toggleAttribute("data-resizing", animate);
      bar.style.setProperty("--dock-span", span + "px");
      if (!animate) return;
      // CSS shortens a reversed transition. Read the live edge timing in milliseconds.
      const animations = bar.getAnimations({ subtree: true });
      const edge = animations.find(a => a instanceof CSSTransition && a.transitionProperty === axis
        && (a.effect as KeyframeEffect).target === bar);
      const timing = edge?.effect?.getTiming();
      if (!timing || typeof timing.duration !== "number") return;
      const { duration, easing } = timing;
      // Delay only incoming labels. Changing the delay of surviving fields can
      // rewind their fade and make the very controls we are moving disappear.
      if (!paged) for (const animation of animations) {
        if (!(animation instanceof CSSAnimation) || animation.animationName !== "pp-field-in") continue;
        const effect = animation.effect as KeyframeEffect;
        const fade = effect.getTiming().duration;
        if (last.has(effect.target as HTMLElement)) animation.finish();
        else if (typeof fade === "number") effect.updateTiming({ delay: Math.max(0, duration - fade) });
      }
      for (const [item, end] of next) {
        const start = last.get(item);
        if (start === undefined) continue;
        const offset = start - end + ((moving.get(item) ?? end) - end);
        const distance = Math.min(travel, Math.max(-travel, offset));
        if (Math.abs(distance) < 1) continue;
        const translate = vertical ? "0 " + distance + "px" : distance + "px 0";
        const move = item.animate({ translate: [translate, "none"] }, { duration, easing });
        moves.set(item, move);
        move.onfinish = () => {
          if (moves.get(item) === move) moves.delete(item);
          if (!moves.size) bar.removeAttribute("data-moving");
        };
      }
      if (!paged && moves.size) bar.setAttribute("data-moving", "");
    });
    // ToolFields is keyed by tool. A replacement can keep the exact same capped
    // width/height but invalidate the cached nodes. Re-measure in the next normal
    // resize delivery without reading layout on every brush or text update.
    const fields = new MutationObserver(records => {
      if (!records.some(({ target }) => target === bar
        || (target instanceof Element && target.classList.contains("control-fields")))) return;
      observer.unobserve(bar);
      observer.observe(bar, { box: "border-box" });
    });
    fields.observe(bar, { childList: true, subtree: true });
    observer.observe(bar, { box: "border-box" });
    observer.observe(stage, { box: "border-box" });
    reduce.addEventListener("change", settle);
    return () => {
      fields.disconnect();
      observer.disconnect();
      bar.removeEventListener("pointerdown", keepPress, true);
      settleByBar.delete(bar);
      reduce.removeEventListener("change", settle);
      settle();
      bar.style.removeProperty("--dock-span");
    };
  }, [vertical]);
  return ref;
}
