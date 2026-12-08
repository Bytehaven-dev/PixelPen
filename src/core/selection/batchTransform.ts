import type { CelId, CelStore, FrameId, LayerId, PixelDocument, Pixels } from "../types";
import { mod } from "../drawing/geometry";
import { checkPixels, pixelWords } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "../layers/tree";
import { flipRaster, rotateRasterQuarter } from "./rotsprite";
import type { FlipAxis, PixelRaster } from "./rotsprite";

export type BatchCelScope =
  | { kind: "selection"; frameIds?: readonly FrameId[]; layerIds?: readonly LayerId[] }
  | { kind: "cells"; cells: readonly { frameId: FrameId; layerId: LayerId }[] }
  | { kind: "activeLayer" }
  | { kind: "visibleLayers" };

export type BatchCelOperation =
  | { kind: "translate"; dx: number; dy: number; wrapX?: boolean; wrapY?: boolean }
  | { kind: "flip"; axis: FlipAxis }
  | { kind: "rotate"; turns: number }
  | { kind: "fx"; apply: (pixels: Pixels, width: number, height: number) => PixelEdit };

export type BatchCelResult = { doc: PixelDocument; changedCelIds: CelId[] };

function selectedCels(doc: PixelDocument, scope: BatchCelScope): Set<CelId> {
  const layers = new Set(doc.layers.filter(({ id, kind }, index) =>
    kind === "raster" && !isLayerEffectivelyLocked(doc.layers, index) &&
    (scope.kind !== "visibleLayers" || isLayerEffectivelyVisible(doc.layers, index)) &&
    (scope.kind !== "activeLayer" || index === doc.activeLayer) &&
    (scope.kind !== "selection" || !scope.layerIds || scope.layerIds.includes(id))).map(({ id }) => id));
  const ids = new Set<CelId>();

  if (scope.kind === "cells") {
    const frames = new Map(doc.frames.map((frame) => [frame.id, frame]));
    for (const { frameId, layerId } of scope.cells) {
      const frame = frames.get(frameId);
      if (layers.has(layerId) && frame && Object.hasOwn(frame.cels, layerId)) ids.add(frame.cels[layerId]);
    }
    return ids;
  }

  const frames = scope.kind === "selection" && scope.frameIds ? new Set(scope.frameIds) : null;
  for (const frame of doc.frames) {
    if (frames && !frames.has(frame.id)) continue;
    for (const layerId of layers) {
      if (Object.hasOwn(frame.cels, layerId)) ids.add(frame.cels[layerId]);
    }
  }
  return ids;
}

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

/** Transform each targeted raster CelId once. All references keep their original links. */
export function batchTransformCels(doc: PixelDocument, scope: BatchCelScope, op: BatchCelOperation): BatchCelResult {
  if (op.kind === "translate" && (!Number.isSafeInteger(op.dx) || !Number.isSafeInteger(op.dy))) {
    throw new RangeError("Batch translation offsets must be integers.");
  }
  if (op.kind === "rotate" && !Number.isSafeInteger(op.turns)) {
    throw new RangeError("Batch rotation requires an integer number of quarter turns.");
  }
  let store: CelStore | undefined;
  const changedCelIds: CelId[] = [];
  for (const id of selectedCels(doc, scope)) {
    const before = doc.celStore.get(id);
    if (!before) throw new RangeError(`Missing raster buffer for Cel ${id}.`);
    checkPixels(before, doc.width, doc.height);
    const after = transformCel(doc, before, op);
    if (before === after) continue;
    checkPixels(after, doc.width, doc.height);
    const words = pixelWords(before);
    if (pixelWords(after).every((value, i) => value === words[i])) continue;
    store ??= new Map(doc.celStore);
    store.set(id, after);
    changedCelIds.push(id);
  }
  return { doc: store ? { ...doc, celStore: store } : doc, changedCelIds };
}
