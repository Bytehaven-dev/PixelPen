import type { Point, SelectionMask } from "../types";
import { isSelected } from "./mask";

export type AntSegment = { from: Point; to: Point };

function collectRuns(
  start: number, end: number, direction: (at: number) => number,
  emit: (from: number, to: number) => void,
) {
  let runStart = start;
  let sign = 0;
  for (let at = start; at <= end; at++) {
    const next = at < end ? direction(at) : 0;
    if (next === sign) continue;
    if (sign === 1) emit(runStart, at);
    if (sign === -1) emit(at, runStart);
    sign = next;
    runStart = at;
  }
}

/** Coalesced pixel-edge segments, oriented with selected pixels on the right. */
export function marchingAnts(selection: SelectionMask, maxSegments = Infinity): AntSegment[] {
  if (!selection?.mask.length) return [];
  const { x, y, w, h } = selection.bounds;
  const edges: AntSegment[] = [];
  const at = (px: number, py: number) => Number(isSelected(selection, px, py));
  for (let row = y; row <= y + h; row++) {
    if (edges.length > maxSegments) return [];
    collectRuns(x, x + w, (column) => at(column, row) - at(column, row - 1), (from, to) => {
      edges.push({ from: { x: from, y: row }, to: { x: to, y: row } });
    });
  }
  for (let column = x; column <= x + w; column++) {
    if (edges.length > maxSegments) return [];
    collectRuns(y, y + h, (row) => at(column - 1, row) - at(column, row), (from, to) => {
      edges.push({ from: { x: column, y: from }, to: { x: column, y: to } });
    });
  }
  return edges.length > maxSegments ? [] : edges;
}
