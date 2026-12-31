import type { Color, Pixels, Point } from "../types";
import type { BrushSettings } from "./brushPresets";
import { brushCenter, createBrushMask, paintBrush, visitBrushPixels } from "./brushes";
import type { BrushMask, BrushOptions, BrushShape } from "./brushes";
import { checkPixelPoint } from "./geometry";
import type { PixelEditor } from "./pixels";

const transparent: Color = [0, 0, 0, 0];
const full = 255 * 100 * 255; // Tip coverage × tool opacity × ink alpha.

/** Keep the existing binary silhouette. Even tips have four central pixels.
 * Place the end of the fade half a pixel beyond the last ring of centers. */
function tipWeights({ size, mask }: BrushMask, shape: BrushShape, hardness: number) {
  if (hardness === 100 || size <= 2) return;
  const radius = Math.floor((size - 1) / 2);
  // Use hundredths of a pixel and divide last so half-byte ties round up.
  const fade = radius * (100 - hardness) + 50;
  const weights = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const x = i % size, y = Math.floor(i / size);
    const dx = radius - Math.min(x, size - 1 - x), dy = radius - Math.min(y, size - 1 - y);
    const distance = shape === "circle" ? Math.min(radius, Math.hypot(dx, dy)) : Math.max(dx, dy);
    weights[i] = Math.min(255, Math.round(255 * (100 * (radius - distance) + 50) / fade));
  }
  return weights;
}

/** One byte per touched pixel in lazily allocated 32×32 blocks. Projected
 * coordinates make wrapped and mirrored copies share the same maximum. */
function strokeCoverage(width: number) {
  const stride = Math.ceil(width / 32);
  const blocks = new Map<number, Uint8Array>();
  let current: Uint8Array | undefined, last = -1;
  return (x: number, y: number, weight: number) => {
    const key = (y >>> 5) * stride + (x >>> 5);
    if (key !== last || !current) {
      last = key;
      current = blocks.get(key);
      if (!current) blocks.set(key, current = new Uint8Array(32 * 32));
    }
    const i = (y & 31) * 32 + (x & 31);
    if (current[i] >= weight) return false;
    current[i] = weight;
    return true;
  };
}

/** Retain the immutable stroke origin across preview flushes. Recompute only
 * stronger hits from that origin, independently of event and frame cadence. */
export function createBrushPainter(
  source: Pixels, width: number, height: number, tool: "brush" | "eraser",
  brush: BrushSettings, color: Color, options: BrushOptions,
) {
  const erase = tool === "eraser", { alphaLock } = options;
  const ink = erase ? transparent : color;
  const strength = brush.opacity * (erase ? 255 : ink[3]);
  const solid = strength === 100 * 255 && (brush.hardness === 100 || brush.width <= 2);
  // A 1px dab always has the same weight. Reapplying it from the original is
  // idempotent, including when a corrected tip is withdrawn and revisited.
  const stronger = solid || brush.width === 1 ? undefined : strokeCoverage(width);
  const tips = new Map<number, { mask: BrushMask; weights?: Uint8Array }>();
  const out: [number, number, number, number] = [0, 0, 0, 0];
  // A corrected tip can be withdrawn. Directional ink can change orientation
  // on another pass. Only skip dabs whose contribution cannot change.
  const corrected = brush.width === 1 && (brush.perfect || brush.cleanup);
  const radialDabs = options.symmetry?.mode === "radial" && !corrected && (erase || options.normalInvertY === undefined)
    ? new Set<string>() : undefined;
  function* pendingDabs(points: Iterable<Point>, size: number) {
    for (const point of points) {
      checkPixelPoint(point);
      // Even transparent ink must report the first projected selection hit.
      if (!strength && options.selectionContact?.hit !== false) continue;
      if (radialDabs) {
        const { x, y } = brushCenter(point, width, height, options);
        const key = `${size}:${x}:${y}`;
        if (radialDabs.has(key)) continue;
        // Bound long strokes. Evicted dabs still use per-pixel peak coverage.
        if (radialDabs.size >= 4096) radialDabs.clear();
        radialDabs.add(key);
      }
      yield point;
    }
  }
  return (edit: PixelEditor, size: number, points: Iterable<Point>) => {
    if (erase && alphaLock) return;
    let tip = tips.get(size);
    if (!tip) {
      const mask = options.brush?.size === size ? options.brush : createBrushMask(size, brush.shape);
      tip = { mask, weights: tipWeights(mask, brush.shape, brush.hardness) };
      tips.set(size, tip);
    }
    const { mask, weights } = tip;
    const projected = { ...options, brush: mask };
    if (!strength || radialDabs) points = pendingDabs(points, size);
    if (solid) return paintBrush(edit, width, height, points, ink, projected);
    visitBrushPixels(width, height, points, projected, (index, x, y, orient, maskIndex) => {
      const weight = weights ? weights[maskIndex] : 255;
      const offset = index * 4, alpha = source[offset + 3];
      if (!strength || (alphaLock && !alpha) || (stronger && !stronger(x, y, weight))) return;
      const amount = weight * strength;
      const src = orient && !erase ? orient(ink) : ink;
      if (amount === full) {
        edit.write(index, src, alphaLock);
        return;
      }
      if (erase) {
        const next = Math.round(alpha * (full - amount) / full);
        if (next === alpha) return;
        if (!next) {
          edit.write(index, transparent);
          return;
        }
        out[0] = source[offset];
        out[1] = source[offset + 1];
        out[2] = source[offset + 2];
        out[3] = next;
      } else {
        // Straight RGBA source-over, rounding only the final bytes. Locked
        // pixels mix RGB at the selected strength and retain their own alpha.
        const foreground = amount * 255, background = (full - amount) * (alphaLock ? 255 : alpha);
        const total = foreground + background;
        out[3] = alphaLock ? alpha : Math.round(total / full);
        if (!out[3]) return;
        for (let c = 0; c < 3; c++) out[c] = Math.round((src[c] * foreground + source[offset + c] * background) / total);
      }
      edit.write(index, out);
    });
  };
}
