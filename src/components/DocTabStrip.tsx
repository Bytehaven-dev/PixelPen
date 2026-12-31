import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent, MutableRefObject, PointerEvent as ReactPointerEvent, ReactNode, WheelEvent as ReactWheelEvent } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { AgentDrawing } from "../core/agentDrawing";
import { computeReorderShift, computeReorderSlot } from "../core/uiControlMath";
import type { DragItemMetric } from "../core/uiControlMath";
import { isTabDirty } from "../core/workspace";
import type { DocTab } from "../core/workspace";
import { IconButton, label } from "../ui";
import { agentJobHint, AgentTabStatus } from "./AgentTabStatus";

type TabDragState = {
  pointerId: number;
  id: string;
  from: number;
  title: string;
  dirty: boolean;
  originX: number;
  originY: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  metrics: readonly DragItemMetric[];
  moved: boolean;
  cancel: () => void;
  cleanup: () => void;
};

type TabGhost = {
  id: string;
  from: number;
  title: string;
  dirty: boolean;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  metrics: readonly DragItemMetric[];
  outside: boolean;
};

export type DocTabStripProps = {
  tabs: readonly DocTab[];
  activeTabId: string;
  hasActivity: boolean;
  stripRef?: MutableRefObject<HTMLDivElement | null>;
  agentDrawings: ReadonlyMap<string, AgentDrawing>;
  agentCompletedTabs: ReadonlyMap<string, { revision: number }>;
  agentAssigned: string | null;
  agentWriteChoices: ReadonlyArray<{ id: string; tabId: string | null }>;
  menuTabTarget?: string;
  displayTabName: (item: DocTab) => string;
  tabDescription: (item: DocTab) => string | undefined;
  renderIndicators: (item: DocTab, title: string) => ReactNode;
  onWheel: (event: ReactWheelEvent<HTMLElement>) => void;
  onSwitch: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (from: number, to: number) => void;
  onContextMenu: (item: DocTab, x: number, y: number) => void;
  onReviewApproval: (approvalId: string) => void;
};

export const DocTabStrip = memo(function DocTabStrip(props: DocTabStripProps) {
  const {
    tabs, activeTabId, hasActivity, stripRef, agentDrawings, agentCompletedTabs, agentAssigned,
    agentWriteChoices, menuTabTarget, displayTabName, tabDescription, renderIndicators,
    onWheel, onSwitch, onClose, onReorder, onContextMenu, onReviewApproval,
  } = props;

  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (stripRef) stripRef.current = strip.current;
    return () => { if (stripRef && stripRef.current === strip.current) stripRef.current = null; };
  }, [stripRef]);
  const tabDragRef = useRef<TabDragState | null>(null);
  const tabGhostRef = useRef<HTMLDivElement>(null);
  const edgeScrollRafRef = useRef(0);
  const suppressTabClickRef = useRef<number | null>(null);
  const latestTabs = useRef(tabs);
  const latestReorder = useRef(onReorder);
  latestTabs.current = tabs;
  latestReorder.current = onReorder;

  const [tabGhost, setTabGhost] = useState<TabGhost | null>(null);
  const [tabDrop, setTabDrop] = useState<{ slot: number; x: number } | null>(null);

  const tabOrder = tabs.map(item => item.id).join("\0");
  const dragging = tabGhost !== null;

  useLayoutEffect(() => {
    const docbar = strip.current?.closest<HTMLElement>(".docbar");
    if (!docbar) return;
    if (dragging) docbar.setAttribute("data-dragging-tab", "true");
    else docbar.removeAttribute("data-dragging-tab");
  }, [dragging]);

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const edge = new IntersectionObserver(entries => {
      for (const entry of entries) {
        entry.target.closest(".doc-tab")?.toggleAttribute("data-title-clipped", !entry.isIntersecting);
      }
    }, { root: el, rootMargin: "0px 0px 0px -8px" });
    el.querySelectorAll(".doc-title").forEach(title => edge.observe(title));
    return () => edge.disconnect();
  }, [tabOrder]);

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    // The saved slots belong to this tab order and these untransformed widths.
    tabDragRef.current?.cancel();
    const reveal = () => el.querySelector(".doc-tab.current")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const cards = el.querySelectorAll<HTMLElement>(".doc-tab");
    const observer = new ResizeObserver(() => {
      const drag = tabDragRef.current;
      if (drag && drag.metrics.some(({ left, width }, i) => cards[i]?.offsetLeft !== left || cards[i].offsetWidth !== width)) drag.cancel();
      reveal();
      updateTabDrop();
    });
    observer.observe(el);
    cards.forEach(item => observer.observe(item));
    return () => observer.disconnect();
  }, [activeTabId, tabOrder, hasActivity]);

  useEffect(() => () => {
    tabDragRef.current?.cleanup();
    cancelAnimationFrame(edgeScrollRafRef.current);
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "grabbing";
    return () => { document.body.style.cursor = prevCursor; };
  }, [dragging]);

  function computeTabDrop(
    clientX: number,
    drag: { from: number; offsetX: number; metrics: readonly DragItemMetric[] },
  ): { slot: number; x: number } | null {
    const scroller = strip.current;
    if (!scroller || !drag.metrics.length) return null;
    const rect = scroller.getBoundingClientRect();
    const contentX = clientX - rect.left + scroller.scrollLeft;
    const ghostLeft = contentX - drag.offsetX;
    const slot = computeReorderSlot(drag.metrics, drag.from, ghostLeft);
    let x: number;
    if (slot === 0) {
      x = Math.max(2, drag.metrics[0].left - 3);
    } else if (slot >= drag.metrics.length) {
      const last = drag.metrics[drag.metrics.length - 1];
      x = last.left + last.width + 1;
    } else {
      const prev = drag.metrics[slot - 1];
      const next = drag.metrics[slot];
      x = Math.round((prev.left + prev.width + next.left) / 2) - 1;
    }
    return { slot, x };
  }

  // The wheel and edge auto-scroll both move the strip under a stationary pointer.
  function updateTabDrop() {
    const drag = tabDragRef.current;
    if (!drag?.moved) return;
    const next = computeTabDrop(drag.x, drag);
    setTabDrop(prev => prev?.slot === next?.slot && prev?.x === next?.x ? prev : next);
  }

  function ensureEdgeAutoScroll() {
    if (edgeScrollRafRef.current) return;
    const tick = () => {
      edgeScrollRafRef.current = 0;
      const drag = tabDragRef.current;
      const scroller = strip.current;
      if (!drag?.moved || !scroller || scroller.scrollWidth <= scroller.clientWidth) return;
      const rect = scroller.getBoundingClientRect();
      const dx = drag.x < rect.left + 20 ? -8 : drag.x > rect.right - 20 ? 8 : 0;
      if (!dx) return;
      const prevScroll = scroller.scrollLeft;
      scroller.scrollLeft += dx;
      if (scroller.scrollLeft !== prevScroll) edgeScrollRafRef.current = requestAnimationFrame(tick);
    };
    edgeScrollRafRef.current = requestAnimationFrame(tick);
  }

  function startTabDrag(event: ReactPointerEvent<HTMLButtonElement>, item: DocTab, index: number, title: string) {
    if (event.button !== 0 || tabDragRef.current || latestTabs.current.length <= 1) return;
    const { currentTarget: source, pointerId } = event;
    const scroller = strip.current;
    const metrics: DragItemMetric[] = Array.from(scroller?.querySelectorAll<HTMLElement>(".doc-tab") ?? [])
      .map((el) => ({ left: el.offsetLeft, width: el.offsetWidth }));
    if (metrics.length <= 1 || !metrics[index]) return;
    const card = source.closest<HTMLElement>(".doc-tab")?.getBoundingClientRect();
    const offsetX = card ? event.clientX - card.left : metrics[index].width / 2;
    const offsetY = card ? event.clientY - card.top : 12;
    const width = card ? card.width : metrics[index].width;
    const height = card ? card.height : 25;
    const dirty = isTabDirty(item);

    const onMove = (moveEvent: PointerEvent) => {
      const drag = tabDragRef.current;
      if (!drag || moveEvent.pointerId !== drag.pointerId) return;
      drag.x = moveEvent.clientX;
      drag.y = moveEvent.clientY;
      if (!drag.moved) {
        if (Math.hypot(drag.x - drag.originX, drag.y - drag.originY) < 4) return;
        drag.moved = true;
        source.setPointerCapture(drag.pointerId);
      }
      moveEvent.preventDefault();
      const bar = strip.current?.closest<HTMLElement>(".docbar") ?? strip.current;
      const barRect = bar?.getBoundingClientRect();
      const outside = barRect ? (drag.y < barRect.top - 44 || drag.y > barRect.bottom + 44) : false;
      if (!outside) updateTabDrop();
      if (tabGhostRef.current) {
        tabGhostRef.current.style.transform = `translate3d(${Math.round(drag.x - drag.offsetX)}px, ${Math.round(drag.y - drag.offsetY)}px, 0)`;
      }
      setTabGhost((prev) => (
        prev && prev.id === drag.id && prev.outside === outside
          ? prev
          : {
              id: drag.id, from: drag.from, title: drag.title, dirty: drag.dirty,
              x: drag.x, y: drag.y, offsetX: drag.offsetX, offsetY: drag.offsetY,
              width: drag.width, height: drag.height, metrics: drag.metrics, outside,
            }
      ));
      const el = strip.current;
      if (outside) {
        cancelAnimationFrame(edgeScrollRafRef.current);
        edgeScrollRafRef.current = 0;
      } else if (el && el.scrollWidth > el.clientWidth) {
        const rect = el.getBoundingClientRect();
        if (drag.x < rect.left + 20 || drag.x > rect.right - 20) ensureEdgeAutoScroll();
      }
    };

    const finish = (endEvent: PointerEvent | null, cancelled: boolean) => {
      const drag = tabDragRef.current;
      if (!drag) return;
      if (endEvent && endEvent.pointerId !== drag.pointerId) return;
      drag.cleanup();
      tabDragRef.current = null;
      cancelAnimationFrame(edgeScrollRafRef.current);
      edgeScrollRafRef.current = 0;
      setTabGhost(null);
      setTabDrop(null);
      // Escape can precede the matching release by an arbitrary amount of time.
      if (drag.moved || cancelled) suppressTabClickRef.current = drag.pointerId;
      if (cancelled || !drag.moved || !endEvent) return;
      const bar = strip.current?.closest<HTMLElement>(".docbar") ?? strip.current;
      const barRect = bar?.getBoundingClientRect();
      if (barRect && (endEvent.clientY < barRect.top - 44 || endEvent.clientY > barRect.bottom + 44)) return;
      const drop = computeTabDrop(endEvent.clientX, drag);
      if (!drop) return;
      const currentFrom = latestTabs.current.findIndex((tabItem) => tabItem.id === drag.id);
      if (currentFrom < 0 || drop.slot === currentFrom || drop.slot === currentFrom + 1) return;
      latestReorder.current(currentFrom, drop.slot);
    };

    const onUp = (upEvent: PointerEvent) => finish(upEvent, false);
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.type === "lostpointercapture" && cancelEvent.target !== source) return;
      finish(cancelEvent, true);
    };
    const cancel = () => finish(null, true);
    const onKeyDown = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || key.isComposing || key.keyCode === 229 || key.defaultPrevented) return;
      key.preventDefault();
      key.stopPropagation();
      cancel();
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKeyDown, true);
      source.removeEventListener("lostpointercapture", onCancel);
      if (source.hasPointerCapture(pointerId)) source.releasePointerCapture(pointerId);
    };

    tabDragRef.current = {
      pointerId, id: item.id, from: index, title, dirty,
      originX: event.clientX, originY: event.clientY, x: event.clientX, y: event.clientY,
      offsetX, offsetY, width, height, metrics, moved: false, cancel, cleanup,
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", onKeyDown, true);
    source.addEventListener("lostpointercapture", onCancel);
  }

  function guardTabClick(event: ReactMouseEvent) {
    const pointer = suppressTabClickRef.current;
    if (pointer === null || event.detail === 0 || (event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerId !== pointer)) return;
    suppressTabClickRef.current = null;
    event.preventDefault();
    event.stopPropagation();
  }

  return <>
    <div className="doc-tabs" role="tablist" aria-label={label("工程标签", "Project tabs")} ref={strip} onWheel={onWheel} onScroll={updateTabDrop}
      onPointerDownCapture={event => { if (suppressTabClickRef.current === event.pointerId) suppressTabClickRef.current = null; }}
      data-sortable={tabs.length > 1 ? "true" : undefined} onClickCapture={guardTabClick}>
      {tabs.map((item, index) => {
        const selected = item.id === activeTabId;
        const approval = agentWriteChoices.find(entry => entry.tabId === item.id);
        const job = agentDrawings.get(item.id);
        const done = agentCompletedTabs.get(item.id)?.revision === item.revision;
        const title = displayTabName(item);
        const description = tabDescription(item);
        const hint = job ? [description ?? title, agentJobHint(job)].filter(Boolean).join(" · ") : description ?? title;
        const isDraggedSource = tabGhost?.id === item.id;
        const shiftX = tabGhost && !tabGhost.outside && tabDrop !== null
          ? computeReorderShift(tabGhost.metrics, tabGhost.from, tabDrop.slot, index, 4)
          : 0;
        const tabStyle: CSSProperties | undefined = tabGhost
          ? { transform: isDraggedSource ? `translate3d(${shiftX}px, 0, 0) scale(0.96)` : `translate3d(${shiftX}px, 0, 0)` }
          : undefined;
        return <div key={item.id} className={"doc-tab" + (selected ? " current" : "")}
          style={tabStyle}
          data-agent-drawing={!!job || undefined}
          data-has-status={!!approval || !!job || done || undefined}
          data-agent-assigned={agentAssigned === item.id || undefined}
          data-menu-target={menuTabTarget === item.id || undefined}
          data-dragging={isDraggedSource ? "true" : undefined}
          data-shift={shiftX ? (shiftX < 0 ? "left" : "right") : undefined}
          onPointerDown={(event) => { if (event.button === 1) event.preventDefault(); }}
          onContextMenu={(event) => {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            onContextMenu(item, event.clientX || bounds.left, bounds.bottom + 3);
          }}
          onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onClose(item.id); } }}>
          <button type="button" className="doc-name" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
            aria-description={description}
            data-tip={tabGhost ? undefined : hint}
            onKeyDown={event => {
              if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
              const count = tabs.length;
              const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
                : event.key === "ArrowLeft" ? (index + count - 1) % count
                : event.key === "ArrowRight" ? (index + 1) % count : -1;
              if (next < 0) return;
              event.preventDefault();
              if (next !== index) {
                onSwitch(tabs[next].id);
                strip.current?.querySelectorAll<HTMLButtonElement>(".doc-name")[next]?.focus({ preventScroll: true });
              }
            }}
            onPointerDown={(event) => startTabDrag(event, item, index, title)}
            onClick={() => onSwitch(item.id)}>
            {renderIndicators(item, title)}
          </button>
          <AgentTabStatus title={title} job={job} done={done}
            onReview={approval ? () => onReviewApproval(approval.id) : undefined} />
          <IconButton icon={X} title={label("关闭 ", "Close ") + title} className="doc-close" click={() => onClose(item.id)} />
        </div>;
      })}
      {tabDrop !== null && tabGhost && !tabGhost.outside
        && tabDrop.slot !== tabGhost.from && tabDrop.slot !== tabGhost.from + 1 && (
        <div className="doc-tab-insertion" style={{ left: tabDrop.x }} aria-hidden="true" />
      )}
    </div>
    {tabGhost && createPortal(
      <div
        ref={tabGhostRef}
        className={"doc-tab-drag-ghost" + (tabGhost.outside ? " is-outside" : "")}
        aria-hidden="true"
        style={{
          width: tabGhost.width,
          height: tabGhost.height,
          transform: `translate3d(${Math.round((tabDragRef.current?.x ?? tabGhost.x) - tabGhost.offsetX)}px, ${Math.round((tabDragRef.current?.y ?? tabGhost.y) - tabGhost.offsetY)}px, 0)`,
        }}
      >
        <div className="doc-tab-drag-ghost-card">
          {tabGhost.dirty && <i className="doc-dirty" />}
          <span>{tabGhost.title}</span>
        </div>
      </div>,
      document.body,
    )}
  </>;
});
