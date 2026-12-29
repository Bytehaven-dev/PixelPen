import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Bookmark, Camera, Plus, X } from "lucide-react";
import type { HistorySnapshot, HistorySnapshotSlot, HistorySnapshotSlots, HistoryStack } from "../core/history";
import type { Locale } from "../core/settings";
import "./panels.css";

export type HistoryPanelProps = {
  history: HistoryStack;
  snapshots: HistorySnapshotSlots;
  comparingSlot: HistorySnapshotSlot | null;
  anchor?: HTMLElement | null;
  onJump: (index: number) => void;
  onRestorePoints?: () => void;
  onSaveSnapshot: (slot: HistorySnapshotSlot) => void;
  onCompareSnapshot: (slot: HistorySnapshotSlot | null) => void;
  onClose: () => void;
  locale?: Locale;
};

type ComparisonPress = { pointerId: number; start: number; previous: HistorySnapshotSlot | null };
const SLOTS = [0, 1, 2] as const;
const HOLD_MS = 200;

function SnapshotThumbnail({ snapshot }: { snapshot: HistorySnapshot }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const scale = Math.min(1, 28 / Math.max(snapshot.width, snapshot.height));
  const width = Math.max(1, Math.round(snapshot.width * scale));
  const height = Math.max(1, Math.round(snapshot.height * scale));

  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    const image = context.createImageData(width, height);
    for (let y = 0; y < height; y++) {
      const sourceY = Math.floor((y + 0.5) * snapshot.height / height);
      for (let x = 0; x < width; x++) {
        const sourceX = Math.floor((x + 0.5) * snapshot.width / width);
        const source = (sourceY * snapshot.width + sourceX) * 4;
        const dest = (y * width + x) * 4;
        image.data.set(snapshot.pixels.subarray(source, source + 4), dest);
      }
    }
    context.putImageData(image, 0, 0);
  }, [snapshot, width, height]);

  return <canvas ref={canvas} width={width} height={height} aria-hidden="true" />;
}

export function HistoryPanel({
  history, snapshots, comparingSlot, anchor, onJump, onRestorePoints, onSaveSnapshot, onCompareSnapshot, onClose, locale = "zh-CN",
}: HistoryPanelProps) {
  const english = locale === "en-US";
  const panel = useRef<HTMLElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const press = useRef<ComparisonPress | null>(null);
  const latestClose = useRef<() => void>(() => {});
  const entries = useMemo(() => [null, ...history.entries], [history]);
  const cursor = history.undoDepth;
  const formatTime = useMemo(() => new Intl.DateTimeFormat(locale, { timeStyle: "short" }), [locale]);
  const closeLabel = english ? "Close history" : "关闭历史记录";

  function dismiss() {
    onCompareSnapshot(null);
    onClose();
  }
  latestClose.current = dismiss;

  useLayoutEffect(() => {
    const element = panel.current!;
    const previous = document.activeElement;
    current.current?.focus({ preventScroll: true });
    return () => {
      if (element.contains(document.activeElement)) {
        const restore = anchor?.getClientRects().length && !anchor.matches(":disabled") ? anchor : previous;
        if (restore instanceof HTMLElement) restore.focus({ preventScroll: true });
      }
    };
  }, [anchor]);

  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  useLayoutEffect(() => {
    if (!anchor) return;
    const element = panel.current!;
    const titlebar = anchor.closest(".titlebar");
    const place = () => {
      if (!anchor.getClientRects().length) {
        latestClose.current();
        return;
      }
      const bounds = anchor.getBoundingClientRect();
      const bottom = titlebar?.getBoundingClientRect().bottom ?? bounds.bottom;
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      const right = Math.min(window.innerWidth - width - 6, bounds.right - width);
      const y = bottom + height + 10 <= window.innerHeight || bounds.top < height + 10
        ? bottom + 4 : bounds.top - height - 4;
      element.style.left = `${Math.max(6, right)}px`;
      element.style.top = `${Math.max(6, Math.min(y, window.innerHeight - height - 6))}px`;
    };
    place();
    // Menu and action labels can collapse after the window resize event has fired.
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    observer?.observe(anchor);
    if (anchor.parentElement) observer?.observe(anchor.parentElement);
    const left = titlebar?.querySelector(".titlebar-left");
    if (left) observer?.observe(left);
    observer?.observe(element);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, entries.length, locale]);

  useEffect(() => {
    function clickOutside(event: PointerEvent) {
      if (!(event.target instanceof Node) || panel.current?.contains(event.target)) return;
      if (anchor?.contains(event.target)) {
        // Only a completed click toggles the panel. Keep focus here if the press is cancelled.
        event.preventDefault();
        return;
      }
      latestClose.current();
    }
    document.addEventListener("pointerdown", clickOutside);
    return () => document.removeEventListener("pointerdown", clickOutside);
  }, [anchor]);

  function endComparison(pointerId: number, slot: HistorySnapshotSlot, cancelled: boolean) {
    const started = press.current;
    if (!started || started.pointerId !== pointerId) return;
    press.current = null;
    const held = performance.now() - started.start >= HOLD_MS;
    onCompareSnapshot(cancelled || held ? started.previous : started.previous === slot ? null : slot);
  }

  const title = english ? "History" : "历史记录";
  return <section ref={panel} className="pp-history" role="dialog" aria-label={title} tabIndex={-1}
    onBlur={event => {
      // A blur to the document body has no following focusin.
      if (document.hasFocus() && !event.currentTarget.contains(event.relatedTarget)) dismiss();
    }}
    onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) dismiss();
      } else if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled");
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.target === event.currentTarget || event.target === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    }}>
    <header className="pp-panel-head">
      <h2>{title}</h2>
      {onRestorePoints && <button type="button" className="pp-button" style={{ marginLeft: "auto" }} onClick={onRestorePoints}>
        <Bookmark />{english ? "Restore points" : "工程还原点"}
      </button>}
      <button className="pp-icon" type="button" onClick={dismiss} aria-label={closeLabel} title={closeLabel}>
        <X aria-hidden="true" />
      </button>
    </header>
    <div className="pp-snapshots" role="group" aria-label={english ? "Visual snapshots" : "视觉快照"}>
      {SLOTS.map((slot) => {
        const snapshot = snapshots[slot];
        const slotName = english ? `Snapshot ${slot + 1}` : `快照 ${slot + 1}`;
        const saveLabel = english ? `Save ${slotName.toLowerCase()}` : `保存${slotName}`;
        const compareLabel = english ? `Compare ${slotName.toLowerCase()}` : `对比${slotName}`;
        return <div key={slot} className="pp-snapshot">
          {snapshot ? <>
            <button type="button" className="pp-snapshot-compare checker checker-slate"
              aria-label={compareLabel} aria-pressed={comparingSlot === slot}
              title={`${snapshot.label ?? slotName} · ${english ? "Hold to compare, click to pin" : "按住对比，短按锁定"}`}
              onPointerDown={(event) => {
                if (event.button !== 0 || press.current) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                press.current = { pointerId: event.pointerId, start: performance.now(), previous: comparingSlot };
                onCompareSnapshot(slot);
              }}
              onPointerUp={(event) => endComparison(event.pointerId, slot, false)}
              onPointerCancel={(event) => endComparison(event.pointerId, slot, true)}
              onLostPointerCapture={(event) => endComparison(event.pointerId, slot, true)}
              onClick={(event) => { if (event.detail === 0) onCompareSnapshot(comparingSlot === slot ? null : slot); }}>
              <SnapshotThumbnail snapshot={snapshot} />
              <span aria-hidden="true">{slot + 1}</span>
            </button>
            <button type="button" className="pp-icon" aria-label={saveLabel} title={saveLabel}
              onClick={() => onSaveSnapshot(slot)}>
              <Camera aria-hidden="true" />
            </button>
          </> : <button type="button" className="pp-snapshot-placeholder" aria-label={saveLabel} title={saveLabel}
            onClick={() => onSaveSnapshot(slot)}>
            <Plus size={13} aria-hidden="true" />{slotName}
          </button>}
        </div>;
      })}
    </div>
    <ol className="pp-history-steps" aria-label={english ? "History steps" : "历史步骤"} onKeyDown={(event) => {
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      const buttons = [...event.currentTarget.querySelectorAll("button")];
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : index + (event.key === "ArrowUp" ? -1 : 1);
      event.preventDefault();
      event.stopPropagation();
      buttons[Math.max(0, Math.min(next, buttons.length - 1))]?.focus();
    }}>
      {entries.map((entry, index) => {
        const title = entry ? entry.label || (english ? `Step ${index}` : `第 ${index} 步`)
          : english ? "Earliest state" : "最早状态";
        return <li key={index}>
          <button type="button" ref={cursor === index ? current : null} aria-current={cursor === index ? "step" : undefined}
            data-future={index > cursor} onClick={() => { onCompareSnapshot(null); onJump(index); }}>
            {entry?.label && <span className="pp-history-index" aria-hidden="true">{index}</span>}
            <span className="pp-ellipsis" title={title}>{title}</span>
            {entry?.timestamp !== undefined && Number.isFinite(entry.timestamp) && Math.abs(entry.timestamp) <= 8.64e15 &&
              <span className="pp-history-time">{formatTime.format(entry.timestamp)}</span>}
          </button>
        </li>;
      })}
    </ol>
  </section>;
}

export default HistoryPanel;
