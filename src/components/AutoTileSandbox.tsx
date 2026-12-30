import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { resolveAutoTileLayout } from "../core/tiles/autotile";
import { atlasCoverage } from "../core/tiles/coverage";
import { TileCoverage } from "./TileCoverage";
import type { AutoTileKind } from "../core/tiles/autotile";
import { mapViewportBounds } from "../core/tiles/mapViewport";
import { createSandboxIsland, paintSandboxTerrain, SANDBOX_SIDE, sandboxSlotAt } from "../core/tiles/sandbox";
import type { Pixels, Point, Rect } from "../core/types";
import { label } from "../ui";

export type SandboxSession = { current: { terrain: boolean[]; zoom: 1 | 2 } | null };

export type AutoTileSandboxProps = {
  session?: SandboxSession;
  onLocate?: (rect: Rect) => void;
  mode: AutoTileKind;
  pixels: Pixels;
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
};

type Stroke = { pointerId: number; paint: boolean; last: Point | null };

const side = SANDBOX_SIDE;
const cellCount = side * side;

function pointerCell(event: PointerEvent<HTMLCanvasElement>): Point | null {
  // The canvas covers just the visible portion of the full, scrollable grid.
  const rect = event.currentTarget.parentElement!.getBoundingClientRect();
  const x = Math.floor((event.clientX - rect.left) / rect.width * side);
  const y = Math.floor((event.clientY - rect.top) / rect.height * side);
  return x >= 0 && x < side && y >= 0 && y < side ? { x, y } : null;
}

export function AutoTileSandbox({ session, onLocate, mode, pixels, width, height, tileWidth, tileHeight }: AutoTileSandboxProps) {
  const [terrain, setTerrain] = useState(() => session?.current?.terrain ?? Array<boolean>(cellCount).fill(false));
  const [zoom, setZoom] = useState<1 | 2>(() => session?.current?.zoom ?? 1);
  useLayoutEffect(() => {
    if (session) session.current = { terrain, zoom };
  }, [session, terrain, zoom]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const stroke = useRef<Stroke | null>(null);
  const layout = pixels.length === width * height * 4
    ? resolveAutoTileLayout(mode, width, height, tileWidth, tileHeight) : undefined;
  const coverage = useMemo(() => layout && atlasCoverage(layout, pixels, tileWidth, tileHeight),
    [layout, pixels, tileWidth, tileHeight]);
  const outputWidth = tileWidth * side;
  const outputHeight = tileHeight * side;

  useLayoutEffect(() => {
    const area = viewport.current, output = canvas.current;
    const context = output?.getContext("2d");
    if (!layout || !area || !output || !context) return;
    const atlas = new ImageData(pixels, width, height);
    // A 1024px cell would otherwise allocate an 8192² backing canvas beside the atlas.
    const render = () => {
      const view = mapViewportBounds({ width: outputWidth, height: outputHeight },
        area.scrollLeft, area.scrollTop, area.clientWidth, area.clientHeight, zoom);
      if (!view.w || !view.h) return;
      if (output.width !== view.w) output.width = view.w;
      if (output.height !== view.h) output.height = view.h;
      Object.assign(output.style, {
        left: view.x * zoom + "px", top: view.y * zoom + "px",
        width: view.w * zoom + "px", height: view.h * zoom + "px",
        backgroundPosition: -view.x * zoom + "px " + -view.y * zoom + "px",
      });
      context.clearRect(0, 0, view.w, view.h);
      context.globalCompositeOperation = "destination-over";
      context.fillStyle = "#384844";
      for (let y = Math.floor(view.y / tileHeight); y * tileHeight < view.y + view.h; y++) {
        for (let x = Math.floor(view.x / tileWidth); x * tileWidth < view.x + view.w; x++) {
          const slot = sandboxSlotAt(layout, terrain, x, y);
          if (!slot) continue;
          const dx = x * tileWidth - view.x, dy = y * tileHeight - view.y;
          const sx = slot.x * tileWidth, sy = slot.y * tileHeight;
          context.putImageData(atlas, dx - sx, dy - sy, sx, sy, tileWidth, tileHeight);
          context.fillRect(dx, dy, tileWidth, tileHeight);
        }
      }
    };
    const observer = new ResizeObserver(render);
    observer.observe(area);
    area.addEventListener("scroll", render);
    render();
    return () => { observer.disconnect(); area.removeEventListener("scroll", render); };
  }, [layout, pixels, width, height, mode, terrain, tileWidth, tileHeight, outputWidth, outputHeight, zoom]);

  function paintCells(from: Point, to: Point, paint: boolean) {
    setTerrain((previous) => paintSandboxTerrain(previous, from, to, paint));
  }

  function start(event: PointerEvent<HTMLCanvasElement>) {
    if (stroke.current || (event.button !== 0 && event.button !== 2)) return;
    const point = pointerCell(event);
    if (!point) return;
    event.preventDefault();
    const paint = event.button === 0;
    event.currentTarget.setPointerCapture(event.pointerId);
    stroke.current = { pointerId: event.pointerId, paint, last: point };
    paintCells(point, point, paint);
  }

  function move(event: PointerEvent<HTMLCanvasElement>) {
    const active = stroke.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const point = pointerCell(event);
    if (point) paintCells(active.last ?? point, point, active.paint);
    active.last = point;
  }

  function end(event: PointerEvent<HTMLCanvasElement>) {
    if (stroke.current?.pointerId === event.pointerId) stroke.current = null;
  }

  if (!layout) {
    return <p role="status" style={{ color: "var(--muted)" }}>
      {mode === "blob16"
        ? label("沙盒需要 4×4 格图集。", "Sandbox requires a 4×4 tile atlas.")
        : label("沙盒需要 8×6 或 12×4 格图集。", "Sandbox requires an 8×6 or 12×4 tile atlas.")}
    </p>;
  }

  return <div style={{ display: "grid", gap: 7, minWidth: 0 }}>
    {coverage && <TileCoverage key={mode} report={coverage} atlas locate={({ slot }) =>
      onLocate?.({ x: slot.x * tileWidth, y: slot.y * tileHeight, w: tileWidth, h: tileHeight })} />}
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
      <button type="button" className="pp-panel-btn" onClick={() => setTerrain(Array<boolean>(cellCount).fill(true))}>{label("填满", "Fill")}</button>
      <button type="button" className="pp-panel-btn" onClick={() => setTerrain(Array<boolean>(cellCount).fill(false))}>{label("清空", "Clear")}</button>
      <button type="button" className="pp-panel-btn" onClick={() => setTerrain(createSandboxIsland(Math.random() * 0x100000000))}>{label("随机岛屿", "Random island")}</button>
      <span className="spacer" />
      {[1, 2].map((value) => <button key={value} type="button" className="pp-chip-btn mono" aria-pressed={zoom === value}
        onClick={() => setZoom(value === 1 ? 1 : 2)}>{value}×</button>)}
    </div>
    <div ref={viewport} style={{
      overflow: "auto", scrollbarGutter: "stable", maxHeight: 250, border: "1px solid var(--rule)", borderRadius: 4, background: "var(--well)",
    }}>
      <div style={{ width: outputWidth * zoom, height: outputHeight * zoom, position: "relative" }}>
        <canvas
          ref={canvas}
          aria-label={label("8×8 地形沙盒", "8×8 terrain sandbox")} title={label("左键绘制，右键擦除", "Left-click to paint, right-click to erase")}
          onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
          onContextMenu={(event) => event.preventDefault()}
          style={{
            display: "block", position: "absolute",
            imageRendering: "pixelated", touchAction: "none", cursor: "crosshair",
            backgroundImage: "linear-gradient(to right, #34414e 1px, transparent 1px), linear-gradient(to bottom, #34414e 1px, transparent 1px)",
            backgroundSize: (tileWidth * zoom) + "px " + (tileHeight * zoom) + "px",
          }}
        />
      </div>
    </div>
  </div>;
}
