import type { Pixels } from "./types";
import { isolationAt } from "./fx/cleanup";
import { parseColor, readColor } from "./palette/color";

export const issues = ["suspect", "isolated", "translucent", "outside"] as const;
export type Issue = typeof issues[number];
export type Highlight = Issue | number | null;
export type CheckView = "color" | "silhouette" | "gray";
const flag = { isolated: 1, translucent: 2, outside: 4, suspect: 8 };

// As in MCP inspect_deep, the eight-neighbor count is a subset of the four-neighbor suspects.
export function inspectPixels(pixels: Pixels, width: number, height: number, palette: readonly string[]) {
  if (pixels.length !== width * height * 4) throw new RangeError("Invalid RGBA dimensions");
  const allowed = new Set(palette.map(parseColor));
  const counts = new Map<number, number>();
  const flags = new Uint8Array(width * height);
  const totals = { visible: 0, suspect: 0, isolated: 0, translucent: 0, outside: 0 };
  for (let i = 0; i < flags.length; i++) {
    const a = i * 4 + 3;
    if (!pixels[a]) continue;
    totals.visible++;
    const color = readColor(pixels, i * 4);
    counts.set(color, (counts.get(color) ?? 0) + 1);
    if (pixels[a] < 255) { flags[i] |= flag.translucent; totals.translucent++; }
    if (allowed.size && !allowed.has(color)) { flags[i] |= flag.outside; totals.outside++; }
    const isolation = isolationAt(pixels, width, i);
    if (isolation) { flags[i] |= flag.suspect; totals.suspect++; }
    if (isolation === 8) {
      flags[i] |= flag.isolated;
      totals.isolated++;
    }
  }
  const colors = Array.from(counts.keys()).sort((a, b) => counts.get(b)! - counts.get(a)! || a - b);
  const unused = [...allowed].filter(color => !counts.has(color));
  return { pixels, flags, totals, counts, colors, unused, allowed };
}

export type ArtReport = ReturnType<typeof inspectPixels>;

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
