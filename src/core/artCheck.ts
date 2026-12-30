import type { PixelDocument, Pixels } from "./types";
import { compositeFrame } from "./compositor";
import { isolationAt } from "./fx/cleanup";
import { frameOrderKey } from "./layers/frameOrder";
import { formatColor, parseColor, readColor } from "./palette/color";
import { buildPaletteSwap, findPaletteVariant } from "./palette/swap";

export const issues = ["suspect", "isolated", "translucent", "outside"] as const;
export type Issue = typeof issues[number];
export type Highlight = Issue | number | null;
export type CheckView = "color" | "silhouette" | "gray";
const flag = { isolated: 1, translucent: 2, outside: 4, suspect: 8 };

export function inspectionPalette(doc: PixelDocument, variant: string | null) {
  const swap = findPaletteVariant(doc, variant);
  return swap ? Array.from(buildPaletteSwap(doc.palette, swap).values(), formatColor) : doc.palette;
}

// As in MCP inspect_deep, the eight-neighbor count is a subset of the four-neighbor suspects.
function countIssues(pixels: Pixels, width: number, allowed: Set<number>, flags?: Uint8Array, counts?: Map<number, number>) {
  const totals = { visible: 0, suspect: 0, isolated: 0, translucent: 0, outside: 0 };
  for (let i = 0; i < pixels.length / 4; i++) {
    const a = i * 4 + 3;
    if (!pixels[a]) continue;
    totals.visible++;
    const color = readColor(pixels, i * 4);
    if (counts) counts.set(color, (counts.get(color) ?? 0) + 1);
    let bits = 0;
    if (pixels[a] < 255) { bits |= flag.translucent; totals.translucent++; }
    if (allowed.size && !allowed.has(color)) { bits |= flag.outside; totals.outside++; }
    const isolation = isolationAt(pixels, width, i);
    if (isolation) { bits |= flag.suspect; totals.suspect++; }
    if (isolation === 8) { bits |= flag.isolated; totals.isolated++; }
    if (flags) flags[i] = bits;
  }
  return totals;
}

export function inspectPixels(pixels: Pixels, width: number, height: number, palette: readonly string[]) {
  if (pixels.length !== width * height * 4) throw new RangeError("Invalid RGBA dimensions");
  const allowed = new Set(palette.map(parseColor));
  const counts = new Map<number, number>();
  const flags = new Uint8Array(width * height);
  const totals = countIssues(pixels, width, allowed, flags, counts);
  const colors = Array.from(counts.keys()).sort((a, b) => counts.get(b)! - counts.get(a)! || a - b);
  const unused = [...allowed].filter(color => !counts.has(color));
  return { pixels, flags, totals, counts, colors, unused, allowed };
}

export type ArtReport = ReturnType<typeof inspectPixels>;
export type FrameIssues = ArtReport["totals"];

/** Per-frame counts only. Linked cels with different draw orders can produce different images. */
export function scanFrameIssues(doc: PixelDocument, variant: string | null, progress?: (completed: number) => void) {
  const allowed = new Set(inspectionPalette(doc, variant).map(parseColor));
  const seen = new Map<string, FrameIssues>();
  return doc.frames.map((frame, index) => {
    const key = JSON.stringify([frameOrderKey(doc.layers, index), frame.cels]);
    let totals = seen.get(key);
    if (!totals) {
      totals = countIssues(compositeFrame(doc, index, { forExport: true, variantId: variant }), doc.width, allowed);
      seen.set(key, totals);
    }
    progress?.(index + 1);
    return totals;
  });
}

export function nextIssueFrame(hits: readonly number[], frame: number) {
  return hits.find(index => index > frame) ?? hits.find(index => index < frame);
}

export function checkPreview(report: ArtReport, view: CheckView, highlight: Highlight, dark: boolean) {
  const { pixels, flags, totals, counts } = report;
  const length = highlight === null ? 0 : typeof highlight === "number" ? counts.get(highlight) ?? 0 : totals[highlight];
  const matches = new Uint32Array(length);
  const image = pixels.slice();
  let n = 0;
  for (let i = 0; i < flags.length; i++) {
    const k = 4 * i;
    if (!pixels[k + 3]) continue;
    if (view !== "color") {
      const level = view === "silhouette" ? (dark ? 255 : 0)
        : Math.floor((2126 * pixels[k] + 7152 * pixels[k + 1] + 722 * pixels[k + 2] + 5000) / 10000);
      image[k] = image[k + 1] = image[k + 2] = level;
    }
    if (!length || highlight === null) continue;
    if (typeof highlight === "number" ? readColor(pixels, k) === highlight : (flags[i] & flag[highlight])) {
      matches[n++] = i;
      if (typeof highlight === "string") {
        image[k] = 255; image[k + 1] = 55; image[k + 2] = 120; image[k + 3] = 255;
      }
    } else {
      image[k + 3] = Math.round(image[k + 3] * 0.18);
    }
  }
  return { image, matches };
}
