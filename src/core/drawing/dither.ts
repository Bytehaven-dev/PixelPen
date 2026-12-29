import type { Color, Pixels, Point } from "../types";
import { visitBrushPixels } from "./brushes";
import type { BrushOptions } from "./brushes";
import { mod } from "./geometry";
import { PixelEditor } from "./pixels";
import type { PixelEdit } from "./pixels";

export type BayerMode = "bayer2" | "bayer4" | "bayer8";
export type DitherPattern =
  | { kind: BayerMode; coverage?: number }
  | { kind: "checker" | "diagonal" | "vertical" }
  | { kind: "custom"; matrix: readonly (readonly boolean[])[] };

export type DitherOptions = BrushOptions & { pattern: DitherPattern; foreground: Color } & (
  { mode?: "single" } | { mode: "dual"; background: Color }
);

const bayer2 = [[0, 2], [3, 1]];
function doubleBayer(matrix: number[][]): number[][] {
  const side = matrix.length;
  return Array.from({ length: side * 2 }, (_, y) =>
    Array.from({ length: side * 2 }, (_, x) =>
      4 * matrix[y % side][x % side] + bayer2[Math.floor(y / side)][Math.floor(x / side)],
    ),
  );
}
const bayer4 = doubleBayer(bayer2);
const bayer8 = doubleBayer(bayer4);
const bayerMatrices = { bayer2, bayer4, bayer8 };

/** A fraction of 0 selects no ranks and a fraction of 1 selects every rank. */
export function bayerThreshold(mode: BayerMode, x: number, y: number): number {
  const matrix = bayerMatrices[mode];
  const side = matrix.length;
  return (matrix[mod(y, side)][mod(x, side)] + 0.5) / (side * side);
}

export function createDitherPattern(pattern: DitherPattern): readonly (readonly boolean[])[] {
  switch (pattern.kind) {
    case "checker": return [[true, false], [false, true]];
    case "vertical": return [[true, false]];
    case "diagonal": return [
      [true, true, false, false],
      [false, true, true, false],
      [false, false, true, true],
      [true, false, false, true],
    ];
    case "custom": {
      const w = pattern.matrix[0]?.length ?? 0;
      if (w === 0 || pattern.matrix.some((row) => row.length !== w)) {
        throw new RangeError("A custom dither pattern requires a nonempty rectangular matrix.");
      }
      return pattern.matrix;
    }
    default: {
      const coverage = pattern.coverage ?? 0.5;
      if (!Number.isFinite(coverage) || coverage < 0 || coverage > 1) {
        throw new RangeError("Dither coverage must be between 0 and 1.");
      }
      const matrix = bayerMatrices[pattern.kind];
      const level = Math.round(coverage * matrix.length ** 2);
      return matrix.map((row) => row.map((rank) => rank < level));
    }
  }
}

export function stampDither(
  pixels: Pixels, width: number, height: number, points: Iterable<Point>, options: DitherOptions,
): PixelEdit {
  const edit = new PixelEditor(pixels, width, height);
  paintDither(edit, width, height, points, options);
  return edit.finish();
}

export function paintDither(
  edit: PixelEditor, width: number, height: number, points: Iterable<Point>, options: DitherOptions,
) {
  const matrix = createDitherPattern(options.pattern);
  visitBrushPixels(width, height, points, options, (index, x, y, orient) => {
    const on = matrix[mod(y, matrix.length)][mod(x, matrix[0].length)];
    const color = on ? options.foreground : options.mode === "dual" ? options.background : undefined;
    if (color) edit.write(index, orient ? orient(color) : color, options.alphaLock);
  });
}
