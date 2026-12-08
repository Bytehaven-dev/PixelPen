import { registerHooks } from "node:module";
import { extname } from "node:path";

// Vite/TypeScript resolve these extensionless imports. Use the same resolution
// for Node's native type stripping without adding a dependency.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.includes("/src/core/") && specifier.startsWith(".") && !extname(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});

export const transparent = [0, 0, 0, 0];
export const red = [255, 0, 0, 255];
export const green = [0, 255, 0, 255];
export const blue = [0, 0, 255, 255];
export const white = [255, 255, 255, 255];

export const point = (x, y) => ({ x, y });
export const rect = (x, y, w, h) => ({ x, y, w, h });
export const rgba = (pixels, index) => [...pixels.subarray(index * 4, index * 4 + 4)];

export function image(rows, extra = {}) {
  const palette = { ".": transparent, r: red, g: green, b: blue, w: white, ...extra };
  return new Uint8ClampedArray(rows.flatMap((row) => [...row].flatMap((key) => palette[key])));
}

export function alphaGrid(pixels, width) {
  const height = pixels.length / 4 / width;
  return Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => pixels[(y * width + x) * 4 + 3] ? "1" : "0").join(""));
}

export function maskGrid(mask, width) {
  return Array.from({ length: mask.length / width }, (_, y) => [...mask.subarray(y * width, (y + 1) * width)].join(""));
}
