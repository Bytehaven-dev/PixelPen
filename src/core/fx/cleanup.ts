import type { Pixels, SelectionMask } from "../types";
import { checkPixels, PixelEditor } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { createSelectionMask, isSelected } from "../selection/mask";
import type { ActiveSelection } from "../selection/mask";

function hasNeighbor(pixels: Pixels, width: number, height: number, x: number, y: number): boolean {
  for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
    for (let column = Math.max(0, x - 1); column <= Math.min(width - 1, x + 1); column++) {
      if ((row !== y || column !== x) && pixels[(row * width + column) * 4 + 3] !== 0) return true;
    }
  }
  return false;
}

function visitIsolated(
  pixels: Pixels, width: number, height: number, selection: SelectionMask, visit: (index: number) => void,
) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (pixels[i * 4 + 3] && isSelected(selection, x, y) && !hasNeighbor(pixels, width, height, x, y)) visit(i);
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

export function removeIsolatedPixels(
  pixels: Pixels, width: number, height: number, selection: SelectionMask = null,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  visitIsolated(pixels, width, height, selection, (i) => edit.write(i, [0, 0, 0, 0]));
  return edit.finish();
}
