import { isSelected } from "../selection/mask";
import type { Pixels, SelectionMask } from "../types";
import { pixelWords } from "./pixels";
import type { TileWrapOptions } from "./symmetry";

/**
 * Close short breaks in horizontal and vertical strokes. 0 = original barrier,
 * 1 = open, 2 = virtual barrier. Never use a virtual barrier to infer another.
 */
export function sealGaps(open: Uint8Array, sample: Pixels, width: number, height: number, gap: number, wrap: TileWrapOptions) {
  const colors = pixelWords(sample);
  function scan(lines: number, length: number, lineStep: number, step: number, repeat?: boolean) {
    if (length < 4) return;
    for (let line = 0; line < lines; line++) {
      const start = line * lineStep;
      const cell = (n: number) => start + (n < 0 ? n + length : n >= length ? n - length : n) * step;
      for (let i = 0; i < length; i++) {
        if (open[start + i * step] || (!repeat && i + 2 >= length) || !open[cell(i + 1)]) continue;
        const limit = Math.min(i + gap + 1, repeat ? i + length - 2 : length - 1);
        let end = i + 2;
        while (end <= limit && open[cell(end)]) end++;
        if (end > limit) continue;
        // Only continue a visible stroke of the same color. Unrelated details,
        // transparent space and narrow channels between thin walls stay open.
        const left = cell(i);
        const ink = colors[left];
        if (!sample[left * 4 + 3] || ink !== colors[cell(end)]) continue;
        const before = (i > 0 || repeat) && colors[cell(i - 1)] === ink;
        const after = (end + 1 < length || repeat) && colors[cell(end + 1)] === ink;
        if (before || after) {
          for (let j = i + 1; j < end; j++) open[cell(j)] = 2;
        }
      }
    }
  }
  scan(height, width, width, 1, wrap.wrapX);
  scan(width, height, 1, width, wrap.wrapY);
}

/** One pixel per pass, clipped on each pass so expansion cannot jump selection holes. */
export function offsetRegion(
  mask: Uint8Array, width: number, height: number, distance: number,
  options: TileWrapOptions & { selection?: SelectionMask; diagonal?: boolean },
): Uint8Array {
  if (!distance) return mask;
  const { wrapX, wrapY, selection, diagonal } = options;
  const grow = distance > 0;
  const target = grow ? 1 : 0;
  let source = mask;
  let next: Uint8Array = new Uint8Array(mask.length);
  for (let pass = 0; pass < Math.abs(distance); pass++) {
    next.set(source);
    let changed = false;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const above = y ? row - width : wrapY ? source.length - width : -1;
      const below = y + 1 < height ? row + width : wrapY ? 0 : -1;
      for (let x = 0; x < width; x++) {
        const index = row + x;
        if (source[index] === target) continue;
        if (grow && selection && !isSelected(selection, x, y)) continue;
        const left = x ? x - 1 : wrapX ? width - 1 : -1;
        const right = x + 1 < width ? x + 1 : wrapX ? 0 : -1;
        const adjacent = (left < 0 ? !grow : source[row + left] === target)
          || (right < 0 ? !grow : source[row + right] === target)
          || (above < 0 ? !grow : source[above + x] === target)
          || (below < 0 ? !grow : source[below + x] === target);
        if (adjacent || (diagonal && (
          (above >= 0 && ((left >= 0 && source[above + left] === target) || (right >= 0 && source[above + right] === target))) ||
          (below >= 0 && ((left >= 0 && source[below + left] === target) || (right >= 0 && source[below + right] === target)))
        ))) {
          next[index] = target;
          changed = true;
        }
      }
    }
    if (!changed) return source;
    const previous = source;
    source = next;
    next = previous;
  }
  return source;
}

/** Four screen pixels of dead travel prevent small stylus movements from changing the setting. */
export function dragTolerance(start: number, dx: number) {
  const delta = Math.sign(dx) * Math.round(Math.max(0, Math.abs(dx) - 4) / 2);
  return Math.min(255, Math.max(0, start + delta));
}
