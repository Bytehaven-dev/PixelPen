import type { CelId, CelStore, PixelDocument, Pixels } from "../types";
import { mod } from "../drawing/geometry";
import { checkPixels, pixelWords } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { normalTransform } from "../normal/encoding";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import { tryPixelCapacity } from "../projectBudget";
import { rasterTargets, type BatchCelScope } from "./rasterTargets";
import { flipRaster, rotateRasterQuarter } from "./rotsprite";
import type { FlipAxis, PixelRaster } from "./rotsprite";

export type { BatchCelScope } from "./rasterTargets";

export type BatchCelOperation =
  | { kind: "translate"; dx: number; dy: number; wrapX?: boolean; wrapY?: boolean }
  | { kind: "flip"; axis: FlipAxis }
  | { kind: "rotate"; turns: number }
  | { kind: "fx"; apply: (pixels: Pixels, width: number, height: number) => PixelEdit };

export type BatchCelResult = { doc: PixelDocument; changedCelIds: CelId[] };

function placeRaster(
  raster: PixelRaster, width: number, height: number, dx: number, dy: number, wrapX = false, wrapY = false,
): Pixels {
  const output = new Uint8ClampedArray(width * height * 4);
  const fromX = wrapX ? 0 : Math.max(0, -dx);
  const toX = wrapX ? mod(dx, width) : Math.max(0, dx);
  const span = Math.min(raster.width - fromX, width - toX);
  if (span <= 0) return output;
  const shiftY = wrapY ? mod(dy, height) : dy;
  for (let row = 0; row < raster.height; row++) {
    const y = wrapY ? mod(row + shiftY, height) : row + shiftY;
    if (y < 0 || y >= height) continue;
    const from = (row * raster.width + fromX) * 4;
    const split = from + span * 4;
    const startOfRow = y * width * 4;
    output.set(raster.pixels.subarray(from, split), startOfRow + toX * 4);
    if (wrapX && span < raster.width) {
      output.set(raster.pixels.subarray(split, (row + 1) * raster.width * 4), startOfRow);
    }
  }
  return output;
}

function transformCel(doc: PixelDocument, pixels: Pixels, op: BatchCelOperation): Pixels {
  const { width, height, tileConfig } = doc;
  const raster: PixelRaster = { pixels, width, height };
  switch (op.kind) {
    case "fx": return op.apply(pixels, width, height).pixels;
    case "flip": return flipRaster(raster, op.axis).pixels;
    case "translate": {
      const wrapX = op.wrapX ?? tileConfig.wrapX;
      const wrapY = op.wrapY ?? tileConfig.wrapY;
      if (!(wrapX ? mod(op.dx, width) : op.dx) && !(wrapY ? mod(op.dy, height) : op.dy)) return pixels;
      return placeRaster(raster, width, height, op.dx, op.dy, wrapX, wrapY);
    }
    case "rotate": {
      const rotated = rotateRasterQuarter(raster, op.turns);
      if (rotated.width === width && rotated.height === height) return rotated.pixels;
      return placeRaster(rotated, width, height,
        Math.floor((width - rotated.width) / 2), Math.floor((height - rotated.height) / 2));
    }
  }
}

function paintedNormals(doc: PixelDocument, op: BatchCelOperation, targets: CelId[]) {
  const layer = doc.material3d?.layers.normal;
  if (!layer || (op.kind !== "flip" && op.kind !== "rotate")) return;
  const ids = new Set(doc.frames.map(frame => frame.cels[layer]).filter(Boolean));
  if (!targets.some(id => ids.has(id))) return;
  const shared = new Set<CelId>();
  for (const frame of doc.frames) {
    for (const [key, id] of Object.entries(frame.cels)) if (key !== layer && ids.has(id)) shared.add(id);
  }
  // Painted 3D normals always use +Y, independent of the sprite normal track.
  const direction = op.kind === "rotate" ? (op.turns % 4) * 90 : op.axis === "horizontal" ? "x" : "y";
  return { layer, ids, shared, orient: normalTransform(direction, false).apply };
}

function samePixels(a: Pixels, b: Pixels) {
  const words = pixelWords(a);
  return pixelWords(b).every((value, i) => value === words[i]);
}

/** Apply geometry once per linked cel. Only divergent color and normal bytes need separate storage. */
export function tryBatchTransformCels(doc: PixelDocument, scope: BatchCelScope, op: BatchCelOperation): Result<BatchCelResult> {
  if (op.kind === "translate" && (!Number.isSafeInteger(op.dx) || !Number.isSafeInteger(op.dy))) {
    return { ok: false, error: new AppError("INVALID_INPUT", getLocale() === "en-US"
      ? "Batch translation offsets must be integers." : "批量平移的偏移量必须是整数。") };
  }
  if (op.kind === "rotate" && !Number.isSafeInteger(op.turns)) {
    return { ok: false, error: new AppError("INVALID_INPUT", getLocale() === "en-US"
      ? "Batch rotation requires an integer number of quarter turns." : "批量旋转次数必须是整数。") };
  }
  let store: CelStore | undefined;
  const changedCelIds: CelId[] = [];
  const targets = rasterTargets(doc, scope).ids;
  const normals = paintedNormals(doc, op, targets);
  const split = new Map<CelId, CelId>();
  for (const id of targets) {
    const before = doc.celStore.get(id);
    if (!before) throw new RangeError(`Missing raster buffer for Cel ${id}.`);
    checkPixels(before, doc.width, doc.height);
    const after = transformCel(doc, before, op);
    if (before === after) continue;
    checkPixels(after, doc.width, doc.height);
    if (normals?.ids.has(id)) {
      const vectors = normals.shared.has(id) ? after.slice() : after;
      normals.orient(vectors);
      if (vectors !== after && !samePixels(after, vectors)) {
        const capacity = tryPixelCapacity(doc, (split.size + 1) * doc.width * doc.height);
        if (!capacity.ok) return capacity;
        const copy = "normal_" + crypto.randomUUID();
        split.set(id, copy);
        store ??= new Map(doc.celStore);
        store.set(copy, vectors);
        changedCelIds.push(copy);
      }
    }
    if (samePixels(before, after)) continue;
    store ??= new Map(doc.celStore);
    store.set(id, after);
    changedCelIds.push(id);
  }
  const frames = normals && split.size ? doc.frames.map(frame => {
    const copy = split.get(frame.cels[normals.layer]);
    return copy ? { ...frame, cels: { ...frame.cels, [normals.layer]: copy } } : frame;
  }) : doc.frames;
  return { ok: true, value: { doc: store ? { ...doc, frames, celStore: store } : doc, changedCelIds } };
}

export function batchTransformCels(...args: Parameters<typeof tryBatchTransformCels>): BatchCelResult {
  const result = tryBatchTransformCels(...args);
  if (!result.ok) {
    if (result.error.code !== "INVALID_INPUT") throw result.error;
    throw new RangeError(result.error.message);
  }
  return result.value;
}
