import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Brush, X } from "lucide-react";
import type { AgentBrush } from "../core/agentBrushes";
import type { PixelDocument } from "../core/types";
import { label } from "../ui";
import { brushDisplayName, brushMarkers } from "./AgentBrushMarkers";
import "./agentBrushes.css";

type Props = {
  brushes: AgentBrush[];
  layers?: PixelDocument["layers"];
  onStop: (brushId: string) => void;
  selection?: BrushSelection;
};
export type BrushSelection = { id?: string; toggle: (id: string) => void };

export function AgentBrushControls({ brushes, layers, onStop, selection }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const active = brushes.filter(brush => !brush.stopped).length;
  const title = label("管理画笔", "Manage brushes");
  const count = label(`${active} / ${brushes.length} 支可用`, `${active} of ${brushes.length} active`);
  const tip = title + " · " + count;
  const host = open ? (trigger.current?.closest("dialog") ?? document.body) : null;
  const markers = open && brushMarkers(brushes);

  function dismiss() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const button = trigger.current, panel = popup.current;
    if (!open || !button || !panel) return;
    // The task list scrolls inside a native modal. Keep the panel in the same
    // top layer, but outside the scrolling list and the editor's containers.
    // A transforming dialog would otherwise become the fixed positioning root.
    for (const animation of button.closest("dialog")?.getAnimations?.() ?? []) {
      if ("animationName" in animation && animation.animationName === "pp-dialog-in") animation.finish();
    }
    const position = () => {
      const rect = button.getBoundingClientRect();
      const left = Math.min(rect.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8);
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const upward = below < panel.offsetHeight && above > below;
      const top = upward ? rect.top - panel.offsetHeight - 4 : rect.bottom + 4;
      panel.style.left = Math.round(Math.max(8, left)) + "px";
      panel.style.top = Math.round(Math.max(8, Math.min(top, window.innerHeight - panel.offsetHeight - 8))) + "px";
    };
    position();
    panel.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(button);
    const outside = (event: Event) => {
      const node = event.target;
      if (node instanceof Node && !button.contains(node) && !panel.contains(node)) setOpen(false);
    };
    const scrolled = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(button)) setOpen(false);
    };
    window.addEventListener("resize", position);
    document.addEventListener("scroll", scrolled, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", scrolled, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [open]);

  return <span className="pp-brush-controls" data-shortcuts-local={open || undefined}
    onKeyDown={event => {
      if (event.key === "Escape" && (open || event.repeat)) {
        event.preventDefault();
        event.stopPropagation();
        if (open) dismiss();
      }
    }}>
    <button ref={trigger} type="button" className="icon-button pp-brush-trigger" aria-haspopup="dialog"
      aria-expanded={open} aria-controls={open ? id : undefined} data-tip={tip} aria-label={tip}
      onClick={() => setOpen(value => !value)}>
      <Brush aria-hidden /><span aria-hidden>{active}</span>
    </button>
    {host && markers && createPortal(
      <div ref={popup} id={id} className="pp-brush-panel" role="dialog" aria-label={title}
        tabIndex={-1} data-shortcuts-local>
        <div className="pp-brush-heading">
          <span className="pp-brush-title">{label("管理画笔", "Brushes")}</span>
          <span className="pp-brush-count">{count}</span>
          <button type="button" className="icon-button" aria-label={label("关闭画笔管理", "Close brush controls")}
            onClick={dismiss}><X aria-hidden /></button>
        </div>
        <div className="pp-brush-list">
          {brushes.map(brush => {
            const marker = markers.get(brush.id)!;
            const layer = layers?.find(l => l.id === brush.layer)?.name || label("图层", "Layer");
            const frame = label(`第 ${brush.frame + 1} 帧`, `Frame ${brush.frame + 1}`);
            const name = brushDisplayName(brush, brushes, layer, frame);
            const r = brush.bounds;
            const target = [frame, brush.name && layer, r && `(${r.x}, ${r.y}) ${r.w}×${r.h}`].filter(Boolean).join(" · ");
            const strokes = label(`${brush.opCount} 笔`, `${brush.opCount} ${brush.opCount === 1 ? "stroke" : "strokes"}`);
            const stop = brush.stopped ? label("已停止", "Stopped") : label("停止", "Stop");
            const action = label(`${stop} · 画笔 ${marker.number} · ${name}`, `${stop} · Brush ${marker.number} · ${name}`);
            const selected = !brush.stopped && selection?.id === brush.id;
            return <div className="pp-brush-row" key={brush.id} data-brush-id={brush.id}
              data-stopped={brush.stopped || undefined} data-selected={selected || undefined}>
              <button type="button" className="pp-brush-pick" aria-pressed={selected}
                aria-label={label(`标记画笔 ${marker.number} · ${name}`, `Highlight brush ${marker.number} · ${name}`)}
                disabled={brush.stopped || !selection} onClick={() => selection?.toggle(brush.id)}
                data-tip={[name, target].join(" · ")}>
                <span className="pp-brush-number" style={{ backgroundColor: marker.color }}>{marker.number}</span>
                <span className="pp-brush-info"><bdi>{name}</bdi><span>{target}</span></span>
              </button>
              <span className="pp-brush-strokes" data-tip={strokes}>{strokes}</span>
              <button type="button" className="pp-brush-stop" aria-label={action} aria-description={target + " · " + strokes}
                title={brush.stopped ? undefined : label("停止这支画笔，保留已画内容", "Stop this brush and keep its strokes")}
                aria-disabled={brush.stopped} tabIndex={brush.stopped ? -1 : 0}
                onClick={() => { if (!brush.stopped) onStop(brush.id); }}>{stop}</button>
            </div>;
          })}
        </div>
      </div>, host)}
  </span>;
}
