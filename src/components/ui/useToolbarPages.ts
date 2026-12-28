import { useLayoutEffect, useRef, useState } from "react";

/** Keep every control in the tab order. Space out whole groups so each fits one scroll snap page. */
function layoutToolPages(row: HTMLElement, fields: HTMLElement[]) {
  const style = getComputedStyle(row);
  const gap = parseFloat(style.columnGap);
  const padding = parseFloat(style.paddingInlineStart);
  const capacity = row.getBoundingClientRect().width - 2 * padding;
  const items = fields.map(field => ({ field, width: field.getBoundingClientRect().width })).filter(item => item.width);
  // Ignore page margins and the space taken by arrows when deciding whether arrows are needed.
  const natural = items.reduce((sum, item) => sum + item.width + gap, 2 * padding - gap);
  const overflow = natural > row.parentElement!.getBoundingClientRect().width + .1;
  for (let first = 0; first < items.length;) {
    let used = items[first].width, next = first + 1;
    while (next < items.length && used + gap + items[next].width <= capacity) {
      used += gap + items[next++].width;
    }
    const space = Math.max(0, (capacity - used) / 2);
    // The flex gap straddling two pages replaces the two edge paddings.
    const trailing = space + (next < items.length ? 2 * padding - gap : 0);
    let offset = padding + space;
    for (let i = first; i < next; i++) {
      const { field, width } = items[i];
      field.style.marginInlineStart = overflow && i === first ? `${space}px` : "";
      field.style.marginInlineEnd = overflow && i === next - 1 ? `${trailing}px` : "";
      field.style.scrollMarginInlineStart = overflow ? `${offset}px` : "";
      offset += width + gap;
    }
    first = next;
  }
  return overflow;
}

export function useToolbarPages(selector = ":scope > *", vertical = false) {
  const row = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ overflow: false, start: true, end: true });
  useLayoutEffect(() => {
    const el = row.current!;
    if (vertical) return;
    const wrapper = el.parentElement!;
    let overflow = false;
    let items: HTMLElement[] = [];
    const updateEdges = () => {
      const start = el.scrollLeft <= 1;
      const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
      setEdges(prev => prev.overflow === overflow && prev.start === start && prev.end === end
        ? prev : { overflow, start, end });
    };
    const measure = () => {
      overflow = layoutToolPages(el, items);
      updateEdges();
    };
    const observer = new ResizeObserver(measure);
    const watch = () => {
      observer.disconnect();
      observer.observe(wrapper);
      observer.observe(el);
      items = [...el.querySelectorAll<HTMLElement>(selector)];
      for (const child of items) observer.observe(child);
      measure();
    };
    const changes = new MutationObserver(watch);
    changes.observe(el, { childList: true, subtree: true });
    watch();
    let wheelDelta = 0, lastWheel = 0;
    const wheel = (event: WheelEvent) => {
      if (!overflow || !event.deltaY || event.deltaX || event.ctrlKey || event.shiftKey || event.defaultPrevented
        || (event.target instanceof Element && event.target.closest(".pp-select-popover, .pp-timeline-onion-settings"))
        || (event.target instanceof HTMLInputElement && event.target === document.activeElement)) return;
      // Accumulate small trackpad deltas instead of jumping a page for each pixel.
      if (event.timeStamp - lastWheel > 150 || wheelDelta * event.deltaY < 0) wheelDelta = 0;
      lastWheel = event.timeStamp;
      wheelDelta += event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(wheelDelta) < 40) return;
      wheelDelta = 0;
      el.scrollLeft += Math.sign(event.deltaY) * el.clientWidth;
    };
    el.addEventListener("wheel", wheel, { passive: true });
    el.addEventListener("scroll", updateEdges, { passive: true });
    return () => {
      observer.disconnect();
      changes.disconnect();
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", updateEdges);
    };
  }, [selector, vertical, edges.overflow]);

  function page(direction: number) {
    const el = row.current!;
    el.scrollBy({ left: direction * el.clientWidth,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }
  return { row, edges, page };
}
