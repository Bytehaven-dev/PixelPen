import { useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { autoTileMaskAt, getAutoTileSlot, resolveAutoTileLayout } from "../core/tiles/autotile";
import type { AutoTileKind } from "../core/tiles/autotile";
import { createSandboxIsland, paintSandboxTerrain, SANDBOX_SIDE } from "../core/tiles/sandbox";
import type { Pixels, Point } from "../core/types";
import { label } from "../ui";

export type AutoTileSandboxProps = {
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
  const rect = event.currentTarget.getBoundingClientRect();
  const x = Math.floor((event.clientX - rect.left) / rect.width * side);
  const y = Math.floor((event.clientY - rect.top) / rect.height * side);
  return x >= 0 && x < side && y >= 0 && y < side ? { x, y } : null;
}

export function AutoTileSandbox({ mode, pixels, width, height, tileWidth, tileHeight }: AutoTileSandboxProps) {
  const [terrain, setTerrain] = useState(() => Array<boolean>(cellCount).fill(false));
  const [zoom, setZoom] = useState<1 | 2>(1);
  const canvas = useRef<HTMLCanvasElement>(null);
  const atlasCanvas = useRef<HTMLCanvasElement | null>(null);
  const stroke = useRef<Stroke | null>(null);
  const layout = pixels.length === width * height * 4
    ? resolveAutoTileLayout(mode, width, height, tileWidth, tileHeight) : undefined;
  const outputWidth = tileWidth * side;
  const outputHeight = tileHeight * side;

  useLayoutEffect(() => {
    if (!layout) return;
    const atlas = atlasCanvas.current ?? document.createElement("canvas");
    if (atlas.width !== width) atlas.width = width;
    if (atlas.height !== height) atlas.height = height;
    atlas.getContext("2d")?.putImageData(new ImageData(pixels, width, height), 0, 0);
    atlasCanvas.current = atlas;
  }, [layout, pixels, width, height]);

  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    const atlas = atlasCanvas.current;
    if (!layout || !context || !atlas) return;
    context.clearRect(0, 0, outputWidth, outputHeight);
    context.imageSmoothingEnabled = false;
    context.fillStyle = "#384844";
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const mask = autoTileMaskAt(mode, terrain, side, side, x, y);
        if (mask === null) continue;
        const slot = getAutoTileSlot(layout, mask);
        const targetX = x * tileWidth;
        const targetY = y * tileHeight;
        context.fillRect(targetX, targetY, tileWidth, tileHeight);
        context.drawImage(atlas, slot.x * tileWidth, slot.y * tileHeight, tileWidth, tileHeight,
          targetX, targetY, tileWidth, tileHeight);
      }
    }
  }, [layout, pixels, mode, terrain, tileWidth, tileHeight, outputWidth, outputHeight]);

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
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
      <button type="button" className="pp-panel-btn" onClick={() => setTerrain(Array<boolean>(cellCount).fill(true))}>{label("填满", "Fill")}</button>
      <button type="button" className="pp-panel-btn" onClick={() => setTerrain(Array<boolean>(cellCount).fill(false))}>{label("清空", "Clear")}</button>
      <button type="button" className="pp-panel-btn" onClick={() => setTerrain(createSandboxIsland(Math.random() * 0x100000000))}>{label("随机岛屿", "Random island")}</button>
      <span className="spacer" />
      {[1, 2].map((value) => <button key={value} type="button" className="pp-chip-btn mono" aria-pressed={zoom === value}
        onClick={() => setZoom(value === 1 ? 1 : 2)}>{value}×</button>)}
    </div>
    <div style={{
      overflow: "auto", maxHeight: 250, border: "1px solid var(--rule)", borderRadius: 4, background: "var(--well)",
    }}>
      <canvas
        ref={canvas} width={outputWidth} height={outputHeight}
        aria-label={label("8×8 地形沙盒", "8×8 terrain sandbox")} title={label("左键绘制，右键擦除", "Left-click to paint, right-click to erase")}
        onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
        onContextMenu={(event) => event.preventDefault()}
        style={{
          display: "block", width: outputWidth * zoom, height: outputHeight * zoom,
          imageRendering: "pixelated", touchAction: "none", cursor: "crosshair",
          backgroundImage: "linear-gradient(to right, #34414e 1px, transparent 1px), linear-gradient(to bottom, #34414e 1px, transparent 1px)",
          backgroundSize: (tileWidth * zoom) + "px " + (tileHeight * zoom) + "px",
        }}
      />
    </div>
  </div>;
}
