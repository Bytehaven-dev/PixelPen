import { useLayoutEffect, useRef } from "react";
import { label } from "../ui";
import { LOUPE_SIDE, sampleNeighborhood } from "../core/palette/eyedropper";
import type { SampleSource } from "../core/palette/eyedropper";
import type { PixelDocument, Point } from "../core/types";
import { parseColor } from "../core/palette/color";
import "./colorLoupe.css";

type Props = {
  doc: PixelDocument; point: Point; anchor: Point; source: SampleSource; color: string; secondary: boolean;
  size: { w: number; h: number };
};

export function ColorLoupe({ doc, point, anchor, source, color, secondary, size }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const samples = sampleNeighborhood(source, doc, point);
    ref.current?.getContext("2d")?.putImageData(new ImageData(samples, LOUPE_SIDE, LOUPE_SIDE), 0, 0);
  }, [doc, source.pixels, point]);
  const left = Math.max(4, Math.min(size.w - 194, anchor.x + 212 < size.w ? anchor.x + 20 : anchor.x - 210));
  const top = Math.max(4, Math.min(size.h - 98, anchor.y > 116 ? anchor.y - 110 : anchor.y + 18));
  const from = source.kind === "layer" ? label("当前层", "Layer") : source.kind === "material"
    ? label("材质", "Material") : label("可见层", "Visible");
  const target = secondary ? label("背景", "BG") : label("前景", "FG");
  return <div className="pp-loupe" aria-hidden="true" style={{ left, top }}>
    <div className="pp-loupe-grid checker checker-slate">
      <canvas ref={ref} width={LOUPE_SIDE} height={LOUPE_SIDE} />
    </div>
    <div className="pp-loupe-info">
      <small>{from} → {target}</small>
      <div className="pp-loupe-chip checker checker-slate"><span style={{ backgroundColor: color }} /></div>
      <strong className="mono">{color}</strong>
      <small className="mono">α {Math.round((parseColor(color) & 255) * 100 / 255)}%</small>
    </div>
  </div>;
}
