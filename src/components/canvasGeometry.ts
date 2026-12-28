import type { ControlBarPosition } from "../core/settings";
import type { Point, Rect } from "../core/types";

export const LEFT = 28, TOP = 24;
export const SCALES = [0.0625, 0.125, 0.25, 0.5, 0.75, ...Array.from({ length: 16 }, (_, i) => i + 1), 20, 24, 32, 40, 48, 64];

/** Relative to the main pane. Split controls already occupy their own grid track. */
export function canvasArea(w: number, h: number, dock?: ControlBarPosition): Rect {
  const x = LEFT + (dock === "left" ? 168 : 0);
  const y = TOP + (dock === "top" ? 56 : 0);
  return {
    x, y, w: Math.max(40, w - x - (dock === "right" ? 168 : 0)),
    h: Math.max(40, h - y - (dock === "bottom" ? 56 : 0)),
  };
}

export function fitCanvasZoom(area: Rect, width: number, height: number, pan: Point, split: boolean) {
  const shortSide = Math.min(area.w, area.h);
  const gap = split ? Math.max(8, Math.min(20, Math.round(shortSide * 0.06)))
    : Math.max(22, Math.min(64, Math.round(shortSide * 0.11)));
  const limit = Math.min((area.w - gap) / width, (area.h - gap) / height);
  let index = SCALES.length - 1;
  while (index >= 0 && SCALES[index] > limit) index--;
  // Large maps may need a scale below the smallest wheel step.
  if (index < 0) return Math.min(SCALES[0], area.w / width, area.h / height);
  const base = SCALES[index], next = SCALES[index + 1];
  if (split || base < 1 || !next) return base;

  // Gain at most one step. The rotate handle reaches 16 + 4.5 px above the
  // selection. Keep 24 px clear on every edge, including after origin rounding.
  const dx = area.w - width * next, dy = area.h - height * next;
  const x = Math.round(dx / 2 + pan.x), y = Math.round(dy / 2 + pan.y);
  return Math.min(x, dx - x, y, dy - y) >= 24 ? next : base;
}

/** Available strips outside a protected rectangle, in the same coordinate space. */
export function canvasMargins(area: Rect, art: Rect): Rect[] {
  const left = Math.min(area.x + area.w, art.x), top = Math.min(area.y + area.h, art.y);
  const right = Math.max(area.x, art.x + art.w), bottom = Math.max(area.y, art.y + art.h);
  return [
    { ...area, w: left - area.x }, { ...area, x: right, w: area.x + area.w - right },
    { ...area, h: top - area.y }, { ...area, y: bottom, h: area.y + area.h - bottom },
  ].filter(zone => zone.w > 0 && zone.h > 0);
}
