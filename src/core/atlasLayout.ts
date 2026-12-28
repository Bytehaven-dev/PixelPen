import type { PackingOptions, Rect } from "./types";
import { validGridColumns } from "./exportProfile";

export const MAX_ATLAS_SIDE = 4096;

type Size = Pick<Rect, "w" | "h">;
const area = (s: Size) => s.w * s.h;
const edge = (s: Size) => Math.max(s.w, s.h);
const score = (a: Size, b: Size) => area(a) - area(b) || edge(a) - edge(b) || a.w - b.w;
export const nextPow2 = (value: number) => 2 ** Math.ceil(Math.log2(Math.max(1, value)));

function constrain(w: number, h: number, options: PackingOptions) {
  if (options.square) w = h = Math.max(w, h);
  return options.pot ? { w: nextPow2(w), h: nextPow2(h) } : { w, h };
}

// Keep the free rectangles maximal, matching atlas.rs split_free.
function splitFree(free: Rect[], used: Rect) {
  const split: Rect[] = [];
  const right = used.x + used.w, bottom = used.y + used.h;
  for (const r of free) {
    if (right <= r.x || bottom <= r.y || r.x + r.w <= used.x || r.y + r.h <= used.y) {
      split.push(r);
      continue;
    }
    if (used.x > r.x) split.push({ ...r, w: used.x - r.x });
    if (right < r.x + r.w) split.push({ ...r, x: right, w: r.x + r.w - right });
    if (used.y > r.y) split.push({ ...r, h: used.y - r.y });
    if (bottom < r.y + r.h) split.push({ ...r, y: bottom, h: r.y + r.h - bottom });
  }
  split.sort((a, b) => area(b) - area(a));
  const maximal: Rect[] = [];
  for (const r of split) {
    if (!maximal.some(a => a.x <= r.x && a.y <= r.y && a.x + a.w >= r.x + r.w && a.y + a.h >= r.y + r.h)) {
      maximal.push(r);
    }
  }
  return maximal;
}

function maxRects(bin: Size, sizes: Size[], order: number[]) {
  let free = [{ ...bin, x: 0, y: 0 }];
  const placed: Rect[] = [];
  for (const index of order) {
    const { w, h } = sizes[index];
    let best: Rect | undefined, short = Infinity, long = Infinity;
    for (const r of free) {
      const dx = r.w - w, dy = r.h - h;
      if (dx < 0 || dy < 0) continue;
      const s = Math.min(dx, dy), l = Math.max(dx, dy);
      if (!best || s < short || (s === short && (l < long ||
        (l === long && (r.y < best.y || (r.y === best.y && r.x < best.x)))))) {
        best = r;
        short = s;
        long = l;
      }
    }
    if (!best) return;
    const used = { x: best.x, y: best.y, w, h };
    placed[index] = used;
    free = splitFree(free, used);
  }
  return placed;
}

/** Same candidate bins, tie breaks and final size scoring as atlas.rs packed_layout. */
function packedLayout(footprints: Size[], options: PackingOptions) {
  const { padding } = options;
  const limit = MAX_ATLAS_SIDE + padding;
  const total = footprints.reduce((sum, size) => sum + area(size), 0);
  if (total > limit * limit) return;
  const order = footprints.map((_, i) => i).sort((a, b) =>
    edge(footprints[b]) - edge(footprints[a]) || area(footprints[b]) - area(footprints[a]) || a - b);
  function axes(min: number) {
    if (options.pot) return Array.from({ length: 13 }, (_, i) => (1 << i) + padding).filter(n => n >= min);
    const n = Math.max(min, Math.floor(Math.sqrt(total)));
    return [...new Set([min, n, Math.floor(n * 5 / 4), Math.floor(n * 3 / 2), n * 2, limit].filter(v => v <= limit))];
  }
  const widths = axes(Math.max(...footprints.map(s => s.w)));
  const heights = axes(Math.max(...footprints.map(s => s.h)));
  const bins: Size[] = [];
  for (const w of widths) for (const h of heights) if (w * h >= total) bins.push({ w, h });
  let best: { size: Size; placed: Rect[] } | undefined;
  for (const bin of bins.sort(score)) {
    const placed = maxRects(bin, footprints, order);
    if (!placed) continue;
    const w = Math.max(...placed.map(r => r.x + r.w)) - padding;
    const h = Math.max(...placed.map(r => r.y + r.h)) - padding;
    const size = constrain(w, h, options);
    if (!best || score(size, best.size) < 0) best = { size, placed };
  }
  return best;
}

/** Slots contain scaled content sizes. Set their inner origins, excluding extrusion. */
export function placeAtlasSlots(slots: Rect[], options: PackingOptions) {
  if (!slots.length) return { w: 1, h: 1, overLimit: false };
  const { padding, extrude, layout } = options;
  const gap = 2 * extrude + padding;
  if (layout === "packed") {
    const result = packedLayout(slots.map(({ w, h }) => ({ w: w + gap, h: h + gap })), options);
    if (result) {
      result.placed.forEach((rect, index) => {
        slots[index].x = rect.x + extrude;
        slots[index].y = rect.y + extrude;
      });
      return { ...result.size, overLimit: false };
    }
    // A failed pack has no native regions. Fall through for an estimate only.
  }
  const requested = layout === "grid" && validGridColumns(options.columns, MAX_ATLAS_SIDE) ? options.columns : undefined;
  const cols = layout === "stripH" ? slots.length : layout === "stripV" ? 1 : requested ?? Math.ceil(Math.sqrt(slots.length));
  const stepX = Math.max(...slots.map(s => s.w)) + gap;
  const stepY = Math.max(...slots.map(s => s.h)) + gap;
  slots.forEach((slot, i) => {
    slot.x = (i % cols) * stepX + extrude;
    slot.y = Math.floor(i / cols) * stepY + extrude;
  });
  const size = constrain(cols * stepX - padding, Math.ceil(slots.length / cols) * stepY - padding, options);
  return { ...size, overLimit: layout === "packed" || edge(size) > MAX_ATLAS_SIDE };
}
