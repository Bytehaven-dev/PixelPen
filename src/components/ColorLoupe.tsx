import { useLayoutEffect, useRef } from "react";
import { label } from "../ui";
import { LOUPE_SIDE, sampleNeighborhood } from "../core/palette/eyedropper";
import type { SampleSource } from "../core/palette/eyedropper";
import type { PixelDocument, Point, Rect } from "../core/types";
import { parseColor } from "../core/palette/color";
import { canvasMargins } from "./canvasGeometry";
import "./colorLoupe.css";

type Props = {
  doc: PixelDocument; point: Point; anchor: Point; source: SampleSource; color: string; secondary: boolean;
  area: Rect; art: Rect;
};

function placeLoupe(area: Rect, art: Rect, anchor: Point) {
  const clear = canvasMargins(area, art);
  const nearby = canvasMargins(area, { x: anchor.x - 14, y: anchor.y - 14, w: 28, h: 28 });
  // Use the closest clear margin first. If the art fills the viewport, keep
  // the full magnifier beside the sample until even that no longer fits.
  for (const [width, height, zones] of [
    [190, 94, clear], [190, 94, nearby], [86, 22, clear], [86, 22, nearby],
  ] as const) {
    let best: Point | undefined, score = Infinity;
    for (const zone of zones) {
      if (zone.w < width + 6 || zone.h < height + 6) continue;
      const x = Math.max(zone.x + 3, Math.min(zone.x + zone.w - width - 3, anchor.x - width / 2));
      const y = Math.max(zone.y + 3, Math.min(zone.y + zone.h - height - 3, anchor.y - height / 2));
      const dx = Math.max(0, x - anchor.x, anchor.x - x - width);
      const dy = Math.max(0, y - anchor.y, anchor.y - y - height);
      if (Math.max(dx, dy) < 14) continue;
      const distance = Math.hypot(dx, dy);
      if (distance < score) { best = { x, y }; score = distance; }
    }
    if (best) return { left: Math.round(best.x), top: Math.round(best.y), width, height };
  }
  // At the smallest split width the compact swatch still fits the ruler.
  return { left: 2, top: 1, width: 86, height: 22 };
}

export function ColorLoupe({ doc, point, anchor, source, color, secondary, area, art }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const position = placeLoupe(area, art, anchor);
  const compact = position.width < 190;
  useLayoutEffect(() => {
    if (compact) return;
    const samples = sampleNeighborhood(source, doc, point);
    ref.current?.getContext("2d")?.putImageData(new ImageData(samples, LOUPE_SIDE, LOUPE_SIDE), 0, 0);
  }, [doc, source, point, compact]);
  const from = source.kind === "layer" ? label("当前层", "Layer") : source.kind === "material"
    ? label("材质", "Material") : label("可见层", "Visible");
  const target = secondary ? label("背景", "BG") : label("前景", "FG");
  const mode = source.skin === "display" ? label("显示色", "Display") : label("源色", "Source");
  return <div className="pp-loupe" data-compact={compact || undefined} aria-hidden="true" style={position}>
    {!compact && <div className="pp-loupe-grid checker checker-slate">
      <canvas ref={ref} width={LOUPE_SIDE} height={LOUPE_SIDE} />
    </div>}
    <div className="pp-loupe-info">
      {!compact && <small>{source.skin ? from + " · " + mode : from + " → " + target}</small>}
      <div className="pp-loupe-chip checker checker-slate"><span style={{ backgroundColor: color }} /></div>
      <strong className="mono">{color}</strong>
      {!compact && <small className="mono">{source.skin && target + " · "}α {Math.round((parseColor(color) & 255) * 100 / 255)}%</small>}
    </div>
  </div>;
}
