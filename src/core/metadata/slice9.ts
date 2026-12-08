
import type { Rect, Slice9 } from "../types";

export type SlicePatch = { source: Rect; target: Rect };

function boundaries(size: number, leading: number, trailing: number): readonly [number, number, number, number] {
  const head = Math.min(size, Math.max(0, leading));
  const tail = Math.min(size - head, Math.max(0, trailing));
  return [0, head, size - tail, size];
}

/** Uses half-open source edges and stretches only the central regions. */
export function layoutSlice9(
  slice: Slice9, width: number, height: number, targetWidth: number, targetHeight: number,
): SlicePatch[] {
  const sx = boundaries(width, slice.l, slice.r);
  const sy = boundaries(height, slice.t, slice.b);
  const dx = boundaries(targetWidth, sx[1], width - sx[2]);
  const dy = boundaries(targetHeight, sy[1], height - sy[2]);
  const patches: SlicePatch[] = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const source = { x: sx[col], y: sy[row], w: sx[col + 1] - sx[col], h: sy[row + 1] - sy[row] };
      const target = { x: dx[col], y: dy[row], w: dx[col + 1] - dx[col], h: dy[row + 1] - dy[row] };
      if (source.w && source.h && target.w && target.h) patches.push({ source, target });
    }
  }
  return patches;
}
