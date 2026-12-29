import type { Pixels, Point } from "../types";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import { mod } from "../drawing/geometry";
import { checkPixels, checkSize, pixelWords } from "../drawing/pixels";

export type PixelRaster = {
  pixels: Pixels;
  width: number;
  height: number;
  /** Optional 0/1 coverage plane, in the same raster coordinates. */
  mask?: Uint8Array;
};
export type RotatedRaster = PixelRaster & { offset: Point };
export type FlipAxis = "horizontal" | "vertical";

type Planes = { words: Uint32Array<ArrayBuffer>; mask?: Uint8Array };

// Covers a full 1024² selection, both EPX passes and the largest single-axis
// handle shear. Check before allocating either expanded plane or the output.
export const MAX_TRANSFORM_BYTES = 160 * 1024 * 1024;
function invalidTransform(zh: string, en: string): Result<never> {
  return { ok: false, error: new AppError("INVALID_INPUT", getLocale() === "en-US" ? en : zh) };
}

export function tryCheckTransformBudget(source: Pick<PixelRaster, "width" | "height" | "mask">,
  width: number, height: number, expand: boolean): Result<void> {
  if (![source.width, source.height, width, height].every(n => Number.isSafeInteger(n) && n > 0)) {
    return invalidTransform("选区宽高必须为正整数。", "Selection dimensions must be positive integers.");
  }
  const bytesPerPixel = source.mask ? 5 : 4;
  const input = source.width * source.height;
  const total = (input * (expand ? 1 + 4 + 16 : 1) + width * height) * bytesPerPixel;
  if (!Number.isSafeInteger(total) || total > MAX_TRANSFORM_BYTES) {
    return { ok: false, error: new AppError("LIMIT_EXCEEDED", getLocale() === "en-US"
      ? "Transform exceeds the 160 MiB working memory limit. Reduce the selection or angle."
      : "变换所需临时内存超过 160 MiB，请缩小选区或减小变换角度。") };
  }
  return { ok: true, value: undefined };
}

export function checkTransformBudget(...args: Parameters<typeof tryCheckTransformBudget>) {
  const checked = tryCheckTransformBudget(...args);
  if (!checked.ok) throw new RangeError(checked.error.message);
}

function readPlanes(raster: PixelRaster): Planes {
  const { pixels, width, height, mask } = raster;
  checkPixels(pixels, width, height);
  if (mask && mask.length !== width * height) throw new RangeError("Coverage length must match the raster.");
  return { words: pixelWords(pixels), mask };
}

function allocatePlanes(width: number, height: number, masked: boolean): Planes {
  checkSize(width, height);
  const words = new Uint32Array(width * height);
  return { words, mask: masked ? new Uint8Array(words.length) : undefined };
}

function asRaster(planes: Planes, width: number, height: number): PixelRaster {
  return { width, height, pixels: new Uint8ClampedArray(planes.words.buffer), mask: planes.mask };
}

function readMapped(
  source: Planes, width: number, height: number, indexAt: (x: number, y: number) => number,
): PixelRaster {
  const output = allocatePlanes(width, height, Boolean(source.mask));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = indexAt(x, y);
      if (from < 0) continue;
      const to = y * width + x;
      output.words[to] = source.words[from];
      if (output.mask && source.mask) output.mask[to] = source.mask[from];
    }
  }
  return asRaster(output, width, height);
}

export function resizeNearest(raster: PixelRaster, width: number, height: number): PixelRaster {
  const source = readPlanes(raster);
  if (width === raster.width && height === raster.height) return raster;
  checkTransformBudget(raster, width, height, false);
  return readMapped(source, width, height, (x, y) => {
    const sx = Math.floor((x + 0.5) * raster.width / width);
    const sy = Math.floor((y + 0.5) * raster.height / height);
    return sy * raster.width + sx;
  });
}

export function flipRaster(raster: PixelRaster, axis: FlipAxis): PixelRaster {
  const { width, height } = raster;
  const source = readPlanes(raster);
  checkTransformBudget(raster, width, height, false);
  return readMapped(source, width, height, (x, y) => axis === "horizontal"
    ? y * width + width - 1 - x
    : (height - 1 - y) * width + x);
}

/** Exact byte permutation for turns clockwise in the screen coordinate system. */
export function rotateRasterQuarter(raster: PixelRaster, turns: number): PixelRaster {
  if (!Number.isSafeInteger(turns)) throw new RangeError("The quarter-turn count must be an integer.");
  const { width, height } = raster;
  const source = readPlanes(raster);
  const quarter = mod(turns, 4);
  if (quarter) checkTransformBudget(raster, width, height, false);
  switch (quarter) {
    case 0: return raster;
    case 1: return readMapped(source, height, width, (x, y) => (height - 1 - x) * width + y);
    case 2: return readMapped(source, width, height, (x, y) => (height - 1 - y) * width + width - 1 - x);
    default: return readMapped(source, height, width, (x, y) => x * width + width - 1 - y);
  }
}

function equal(source: Planes, a: number, b: number): boolean {
  return source.words[a] === source.words[b] && (!source.mask || source.mask[a] === source.mask[b]);
}

function epxCorner(
  source: Planes, center: number, vertical: number, horizontal: number,
  oppositeVertical: number, oppositeHorizontal: number,
): number {
  return equal(source, vertical, horizontal) && !equal(source, vertical, oppositeVertical) &&
    !equal(source, horizontal, oppositeHorizontal) ? vertical : center;
}

/** Scale2x / EPX. Edge neighbors are clamped to the nearest input cell. */
export function scale2x(raster: PixelRaster): PixelRaster {
  const { width, height } = raster;
  const source = readPlanes(raster);
  const outW = width * 2;
  const outH = height * 2;
  const output = allocatePlanes(outW, outH, Boolean(source.mask));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const center = y * width + x;
      const up = y > 0 ? center - width : center;
      const down = y + 1 < height ? center + width : center;
      const left = x > 0 ? center - 1 : center;
      const right = x + 1 < width ? center + 1 : center;
      let upperLeft = center;
      let upperRight = center;
      let lowerLeft = center;
      let lowerRight = center;
      if (!equal(source, up, down) && !equal(source, left, right)) {
        if (equal(source, up, left)) upperLeft = up;
        if (equal(source, up, right)) upperRight = up;
        if (equal(source, down, left)) lowerLeft = down;
        if (equal(source, down, right)) lowerRight = down;
      }
      const top = 2 * y * outW + 2 * x;
      const bottom = top + outW;
      output.words[top] = source.words[upperLeft];
      output.words[top + 1] = source.words[upperRight];
      output.words[bottom] = source.words[lowerLeft];
      output.words[bottom + 1] = source.words[lowerRight];
      if (output.mask && source.mask) {
        output.mask[top] = source.mask[upperLeft];
        output.mask[top + 1] = source.mask[upperRight];
        output.mask[bottom] = source.mask[lowerLeft];
        output.mask[bottom + 1] = source.mask[lowerRight];
      }
    }
  }
  return asRaster(output, outW, outH);
}

function epxSampleIndex(source: Planes, width: number, height: number, x: number, y: number): number {
  const cx = Math.floor(x / 2);
  const cy = Math.floor(y / 2);
  const at = cy * width + cx;
  const up = cy > 0 ? at - width : at;
  const down = cy + 1 < height ? at + width : at;
  const left = cx > 0 ? at - 1 : at;
  const right = cx + 1 < width ? at + 1 : at;
  const bottom = y % 2 === 1;
  const rightHalf = x % 2 === 1;
  return epxCorner(source, at, bottom ? down : up, rightHalf ? right : left,
    bottom ? up : down, rightHalf ? left : right);
}

function rotationPlan(raster: PixelRaster, angleDeg: number) {
  if (!Number.isFinite(angleDeg)) throw new RangeError("The rotation angle must be finite.");
  const degrees = mod(angleDeg, 360);
  const turns = Math.round(degrees / 90);
  const residual = (degrees - turns * 90) * Math.PI / 180;
  const angle = degrees * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const width = Math.ceil(raster.width * Math.abs(cos) + raster.height * Math.abs(sin));
  const height = Math.ceil(raster.width * Math.abs(sin) + raster.height * Math.abs(cos));
  return { turns, residual, cos, sin, width, height };
}

/** Quarter turns use an exact permutation, without the enlarged EPX planes. */
export function tryCheckRotation(image: PixelRaster, angle: number, method: "nearest" | "rotsprite"): Result<void> {
  if (!Number.isFinite(angle)) return invalidTransform("请输入有效的旋转角度。", "Enter a finite rotation angle.");
  const plan = rotationPlan(image, angle);
  if (!plan.residual || (image.width === 1 && image.height === 1)) {
    if (!mod(plan.turns, 4)) return { ok: true, value: undefined };
    return tryCheckTransformBudget(image, image.width, image.height, false);
  }
  return tryCheckTransformBudget(image, plan.width, plan.height, method === "rotsprite");
}

function withOffset(source: PixelRaster, result: PixelRaster): RotatedRaster {
  return {
    ...result,
    offset: { x: Math.floor((source.width - result.width) / 2), y: Math.floor((source.height - result.height) / 2) },
  };
}

export function rotateNearest(raster: PixelRaster, angleDeg: number): RotatedRaster {
  const source = readPlanes(raster);
  const { turns, residual, cos, sin, width, height } = rotationPlan(raster, angleDeg);
  if (residual === 0) return withOffset(raster, rotateRasterQuarter(raster, turns));
  if (raster.width === 1 && raster.height === 1) return withOffset(raster, raster);
  checkTransformBudget(raster, width, height, false);
  const result = readMapped(source, width, height, (x, y) => {
    const dx = x + 0.5 - width / 2;
    const dy = y + 0.5 - height / 2;
    const sx = Math.floor(dx * cos + dy * sin + raster.width / 2);
    const sy = Math.floor(-dx * sin + dy * cos + raster.height / 2);
    return sx < 0 || sx >= raster.width || sy < 0 || sy >= raster.height ? -1 : sy * raster.width + sx;
  });
  return withOffset(raster, result);
}

function centralSample(at: number, size: number): number {
  const center = (at + 0.5 - size / 2) * 8;
  // The two central 8x cells are equidistant. Choose the one nearer the pivot.
  return center + (center > 0 ? -0.5 : 0.5);
}

const nearestShift = (value: number) => Math.sign(value) * Math.round(Math.abs(value));

/** Shear horizontally and then vertically about a pivot in canvas edge coordinates. */
export function trySkewRaster(
  raster: PixelRaster, origin: Point, pivot: Point, skewX: number, skewY: number,
  method: "nearest" | "rotsprite",
): Result<RotatedRaster> {
  if (![skewX, skewY, pivot.x, pivot.y, origin.x, origin.y].every(Number.isFinite)) {
    return invalidTransform("请检查斜切量与轴心坐标。", "The shear factors and pivot must be finite.");
  }
  const input = readPlanes(raster);
  if (!skewX && !skewY) return { ok: true, value: { ...raster, offset: { x: 0, y: 0 } } };

  const scale = method === "rotsprite" ? 8 : 1;
  const highW = raster.width * scale;
  const highH = raster.height * scale;
  const pivotX = (pivot.x - origin.x) * scale;
  const pivotY = (pivot.y - origin.y) * scale;
  const shiftX = (y: number) => nearestShift(skewX * (y + 0.5 - pivotY));
  const shiftY = (x: number) => nearestShift(skewY * (x + 0.5 - pivotX));
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (let y = 0; y < highH; y++) {
    const first = shiftX(y);
    const last = first + highW - 1;
    const yFirst = y + shiftY(first);
    const yLast = y + shiftY(last);
    left = Math.min(left, first);
    right = Math.max(right, last);
    top = Math.min(top, yFirst, yLast);
    bottom = Math.max(bottom, yFirst, yLast);
  }
  if (![left, top, right, bottom].every(Number.isSafeInteger)) {
    return invalidTransform("斜切超出坐标范围，请减小斜切量。", "The shear exceeds the supported raster coordinates.");
  }

  const offset = { x: Math.floor(left / scale) + 0, y: Math.floor(top / scale) + 0 };
  const width = Math.floor(right / scale) - offset.x + 1;
  const height = Math.floor(bottom / scale) - offset.y + 1;
  const budget = tryCheckTransformBudget(raster, width, height, scale === 8);
  if (!budget.ok) return budget;
  const expanded = scale === 8 ? scale2x(scale2x(raster)) : raster;
  const source = scale === 8 ? readPlanes(expanded) : input;
  const sampleCenter = (coordinate: number, localPivot: number) => {
    const center = (coordinate + 0.5) * scale;
    // On the 8x lattice, use the central subpixel nearer the pivot on ties.
    return scale === 1 || center < localPivot ? Math.floor(center) : center - 1;
  };
  const result = readMapped(source, width, height, (x, y) => {
    const outputX = sampleCenter(offset.x + x, pivotX);
    const sy = sampleCenter(offset.y + y, pivotY) - shiftY(outputX);
    const sx = outputX - shiftX(sy);
    if (sx < 0 || sx >= highW || sy < 0 || sy >= highH) return -1;
    return scale === 8 ? epxSampleIndex(source, expanded.width, expanded.height, sx, sy) : sy * highW + sx;
  });
  return { ok: true, value: { ...result, offset } };
}

/** Three EPX passes, a bijective rotation on the 8x lattice, and center sampling. */
export function rotateRotSprite(raster: PixelRaster, angleDeg: number): RotatedRaster {
  const { turns, residual, width, height } = rotationPlan(raster, angleDeg);
  if (residual === 0 || (raster.width === 1 && raster.height === 1)) {
    return withOffset(raster, rotateRasterQuarter(raster, residual === 0 ? turns : 0));
  }

  checkTransformBudget(raster, width, height, true);
  const expanded = scale2x(scale2x(raster));
  const source = readPlanes(expanded);
  const highW = expanded.width * 2;
  const highH = expanded.height * 2;
  const xShear = -Math.tan(residual / 2);
  const yShear = Math.sin(residual);
  const quarter = mod(turns, 4);

  const result = readMapped(source, width, height, (x, y) => {
    // The 8x pixel centers form a half-integer lattice around the pivot.
    // Inverting each integer translation in reverse order preserves the bijection.
    let dx = centralSample(x, width);
    let dy = centralSample(y, height);
    dx -= nearestShift(xShear * dy);
    dy -= nearestShift(yShear * dx);
    dx -= nearestShift(xShear * dy);
    let sx = dx;
    let sy = dy;
    switch (quarter) {
      case 1: sx = dy; sy = -dx; break;
      case 2: sx = -dx; sy = -dy; break;
      case 3: sx = -dy; sy = dx; break;
    }
    sx += highW / 2 - 0.5;
    sy += highH / 2 - 0.5;
    if (sx < 0 || sx >= highW || sy < 0 || sy >= highH) return -1;
    // Evaluate the third EPX pass at the requested center sample only.
    return epxSampleIndex(source, expanded.width, expanded.height, sx, sy);
  });
  return withOffset(raster, result);
}
