import { useEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import type { AgentBrush } from "../core/agentBrushes";
import type { PixelDocument } from "../core/types";
import { isLayerEffectivelyVisible } from "../core/layers/tree";
import { brushMarkers, placeBrushTips } from "./AgentBrushMarkers";
import "./agentBrushes.css";

type Props = {
  brushes: readonly AgentBrush[];
  roster?: readonly AgentBrush[];
  layers: PixelDocument["layers"];
  zoom: number;
  width: number;
  height: number;
  selected?: string;
};

export function AgentBrushTips({ brushes, roster = brushes, layers, zoom, width, height, selected }: Props) {
  const overlay = useRef<HTMLSpanElement>(null);
  const [pointer, setPointer] = useState<{ x: number; y: number }>();
  // Observe the canvas without capturing pointer input or blocking the user's pan and picker.
  useEffect(() => {
    const root = overlay.current;
    const pane = root?.closest<HTMLElement>(".canvas-viewport") ?? root?.parentElement;
    if (!pane || !root) return;
    const clear = () => setPointer(undefined);
    const move = (e: PointerEvent) => {
      if (e.buttons || e.pointerType === "touch") return clear();
      const rect = root.getBoundingClientRect();
      setPointer({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    };
    pane.addEventListener("pointermove", move, { passive: true });
    pane.addEventListener("pointerleave", clear);
    pane.addEventListener("pointerdown", clear);
    window.addEventListener("blur", clear);
    return () => {
      pane.removeEventListener("pointermove", move);
      pane.removeEventListener("pointerleave", clear);
      pane.removeEventListener("pointerdown", clear);
      window.removeEventListener("blur", clear);
    };
  }, []);
  const visible = brushes.filter(brush => {
    const index = layers.findIndex(layer => layer.id === brush.layer);
    return index >= 0 && isLayerEffectivelyVisible(layers, index);
  });
  const markers = brushMarkers(roster);
  if (selected) visible.sort((a, b) => Number(b.id === selected) - Number(a.id === selected));
  const tips = placeBrushTips(visible, zoom, width, height);
  let hovered: string | undefined;
  return <span ref={overlay} className="pp-brush-overlay" aria-hidden="true">{Array.from(tips, ([id, { x, y, dx, dy, size }]) => {
    const marker = markers.get(id);
    if (!marker) return null;
    const offset = Math.round(size * 3 / 19);
    const left = x - (dx > 0 ? offset : size - offset), top = y - (dy > 0 ? offset : size - offset);
    if (!hovered && pointer && pointer.x >= left && pointer.x < left + size && pointer.y >= top && pointer.y < top + size) {
      hovered = id;
    }
    const show = selected === id || hovered === id;
    const labelX = dx > 0 ? left + size + 1 : left - 11;
    const labelY = dy > 0 ? top + size - 14 : top;
    return <span key={id} className="agent-tip pp-brush-tip" data-brush-id={id} data-number={marker.number}
      style={{ left, top, color: marker.color }}>
      <Pencil size={size} strokeWidth={2.2} style={{ transform: `scale(${dx}, ${-dy})` }} />
      {show && <span className="pp-brush-tip-number" style={{
        left: Math.max(0, Math.min(width - 10, labelX)) - left,
        top: Math.max(0, Math.min(height - 14, labelY)) - top,
      }}>{marker.number}</span>}
    </span>;
  })}</span>;
}
