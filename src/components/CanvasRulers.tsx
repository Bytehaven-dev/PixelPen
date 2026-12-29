import { memo } from "react";
import type { Point, Rect } from "../core/types";
import { LEFT, TOP } from "./canvasGeometry";

type ScaleProps = {
  vertical: boolean;
  origin: number;
  extent: number;
  zoom: number;
  edge: number;
  limit: number;
};

// Ticks only change with the viewport. Leave the pointer markers outside this
// component so moving a pen doesn't rebuild either scale.
const Scale = memo(function Scale({ vertical, origin, extent, zoom, edge, limit }: ScaleProps) {
  const start = vertical ? TOP : LEFT;
  const from = Math.max(start, origin);
  const to = Math.min(limit, origin + extent * zoom);
  if (to <= from) return null;
  const major = 2 ** Math.max(0, Math.ceil(Math.log2(34 / zoom)));
  const minor = Math.max(1, major / 2);
  const first = Math.max(0, Math.ceil((start - origin) / (minor * zoom)) * minor);
  const ticks = [];
  for (let n = first; n <= extent; n += minor) {
    const at = Math.round(origin + n * zoom);
    if (at >= limit) break;
    const numbered = n % major === 0;
    const len = numbered ? 6 : 3;
    const half = vertical ? 6 : String(n).length * 3;
    ticks.push(<g key={n} className={numbered ? "ruler-major" : "ruler-minor"}>
      <path d={vertical ? `M${edge - len} ${at + .5}h${len}` : `M${at + .5} ${edge - len}v${len}`} />
      {numbered && at + half <= limit && <text x={vertical ? edge - 8 : at} y={vertical ? at : edge - 14}
        textAnchor={vertical ? "end" : "middle"} dominantBaseline="central"
        textLength={vertical && n >= 1000 ? LEFT - 9 : undefined} lengthAdjust="spacingAndGlyphs">{n}</text>}
    </g>);
  }
  return <g className={vertical ? "ruler-left" : "ruler-top"}>
    {vertical
      ? <rect className="ruler-band" data-guide-axis="x" x={edge - LEFT} y={from} width={LEFT} height={to - from} />
      : <rect className="ruler-band" data-guide-axis="y" x={from} y={edge - TOP} width={to - from} height={TOP} />}
    {ticks}
  </g>;
});

type RulersProps = {
  width: number; height: number; zoom: number;
  boardX: number; boardY: number;
  pane: { w: number; h: number };
  area: Rect;
  pinLeft: boolean; pinTop: boolean;
  hover: Point | null;
  canDrag: boolean;
};

// The normal 5px clearance keeps guides on the first row/column reachable.
// When a dock blocks that strip, fall back to the reserved viewport gutter.
function rulerEdge(origin: number, gutter: number, workStart: number, pinned: boolean) {
  if (pinned || (workStart > gutter && origin - 5 - gutter < workStart)) return gutter;
  return Math.max(gutter, Math.round(origin) - 5);
}

export function CanvasRulers({ width, height, zoom, boardX, boardY, pane, area, pinLeft, pinTop, hover, canDrag }: RulersProps) {
  const left = rulerEdge(boardX, LEFT, area.x, pinLeft);
  const top = rulerEdge(boardY, TOP, area.y, pinTop);
  const sx = hover && Math.round(boardX + (hover.x + .5) * zoom);
  const sy = hover && Math.round(boardY + (hover.y + .5) * zoom);
  const visible = boardX < pane.w && boardY < pane.h && boardX + width * zoom > LEFT && boardY + height * zoom > TOP;
  return <svg className="rulers" width={pane.w} height={pane.h} aria-hidden data-draggable={canDrag || undefined}>
    {visible && <>
      <Scale vertical={false} origin={boardX} extent={width} zoom={zoom} edge={top} limit={pane.w} />
      <Scale vertical origin={boardY} extent={height} zoom={zoom} edge={left} limit={pane.h} />
      {sx !== null && sx >= LEFT && sx < pane.w && <path className="ruler-pointer" d={`M${sx} ${top - 7}v7`} />}
      {sy !== null && sy >= TOP && sy < pane.h && <path className="ruler-pointer" d={`M${left - 7} ${sy}h7`} />}
    </>}
  </svg>;
}
