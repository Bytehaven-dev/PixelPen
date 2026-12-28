import type { PixelDocument, Pixels, SelectionMask } from "../types";
import { checkPixels, PixelEditor } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { rasterTargets } from "../selection/rasterTargets";
import { createSelectionMask, isSelected } from "../selection/mask";
import type { ActiveSelection } from "../selection/mask";

/** Largest empty neighborhood around a visible pixel. Selection edges never hide neighbors. */
export function isolationAt(pixels: Pixels, width: number, index: number): 0 | 4 | 8 {
  const a = index * 4 + 3, stride = width * 4;
  const left = index % width > 0, right = index % width < width - 1;
  if (!pixels[a] || pixels[a - stride] || pixels[a + stride]
    || (left && pixels[a - 4]) || (right && pixels[a + 4])) return 0;
  if ((left && (pixels[a - stride - 4] || pixels[a + stride - 4]))
    || (right && (pixels[a - stride + 4] || pixels[a + stride + 4]))) return 4;
  return 8;
}

function visitIsolated(
  pixels: Pixels, width: number, height: number, selection: SelectionMask, visit: (index: number) => void,
) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (isSelected(selection, x, y) && isolationAt(pixels, width, i) === 8) visit(i);
    }
  }
}

export function findIsolatedPixels(
  pixels: Pixels, width: number, height: number, selection: SelectionMask = null,
): ActiveSelection {
  checkPixels(pixels, width, height);
  const mask = new Uint8Array(width * height);
  visitIsolated(pixels, width, height, selection, (i) => { mask[i] = 1; });
  return createSelectionMask({ x: 0, y: 0, w: width, h: height }, mask);
}

export function isolatedPixelPreview(doc: PixelDocument, selection: SelectionMask) {
  const { width, height, activeFrame, activeLayer, layers, frames } = doc;
  const layer = layers[activeLayer];
  const id = frames[activeFrame].cels[layer.id];
  const pixels = id && layer.kind === "raster" ? doc.celStore.get(id) : undefined;
  if (!pixels) return null;
  const hits = findIsolatedPixels(pixels, width, height, selection);
  if (!hits.mask.length) return null;
  const { references: links, skipped } = rasterTargets(doc, { kind: "activeCel" });
  const count = hits.mask.reduce((sum, byte) => sum + byte, 0);
  return { pixels, width, height, hits, count, links, locked: skipped > 0 };
}

export type IsolatedPreview = NonNullable<ReturnType<typeof isolatedPixelPreview>>;

export function removeIsolatedPixels(
  pixels: Pixels, width: number, height: number, selection: SelectionMask = null,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  visitIsolated(pixels, width, height, selection, (i) => edit.write(i, [0, 0, 0, 0]));
  return edit.finish();
}
