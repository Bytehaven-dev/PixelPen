import { compositeFrame, frameViewportReader } from "./compositor";
import { pixelWords } from "./drawing/pixels";
import { projectRangeError } from "./projectErrors";
import type { PixelDocument, Pixels } from "./types";
import type { AgentDrawing } from "./agentDrawing";

function sampleAxis(size: number, target: number) {
  const axis = new Uint32Array(target);
  for (let i = 0; i < target; i++) axis[i] = Math.floor((i + .5) * size / target);
  return axis;
}

function sampleRows(pixels: Pixels, width: number, xs: Uint32Array, ys: Uint32Array, first: number, end: number): Pixels {
  const source = pixelWords(pixels);
  const output = new Uint8ClampedArray(xs.length * (end - first) * 4);
  const target = pixelWords(output);
  let index = 0;
  for (let y = first; y < end; y++) {
    const row = ys[y] * width;
    for (let x = 0; x < xs.length; x++) target[index++] = source[row + xs[x]];
  }
  return output;
}

export function nearestThumbnail(pixels: Pixels, width: number, height: number, w: number, h: number) {
  return width === w && height === h ? pixels
    : sampleRows(pixels, width, sampleAxis(width, w), sampleAxis(height, h), 0, h);
}

/** Check at dispatch time, after the board and split view had a chance to render. */
export function* agentThumbnailSlices(strokes: AgentDrawing["strokes"], frame: number,
  variant: string | null, width: number, height: number): Generator<void, Pixels> {
  const doc = strokes.preview;
  const full = strokes.peek(frame, variant);
  if (full) return nearestThumbnail(full, doc.width, doc.height, width, height);
  return yield* thumbnailSlices(doc, frame, variant, width, height);
}

/** Advance a strip or tile at a time so scrolling can cancel work between slices. */
export function* thumbnailSlices(doc: PixelDocument, frame: number, variantId: string | null | undefined,
  w: number, h: number): Generator<void, Pixels> {
  const { width, height, layers } = doc;
  const options = { variantId, forExport: true };
  const output = new Uint8ClampedArray(w * h * 4);
  const xs = sampleAxis(width, w), ys = sampleAxis(height, h);
  // For pointwise blends, sampling each input at the same coordinates gives the exact sampled composite.
  if ((w < width || h < height) && layers.every((layer) =>
    layer.kind !== "tilemap" && !layer.liveFx?.some((fx) => fx.enabled))) {
    const { cels } = doc.frames[frame];
    const sources = new Map<string, Pixels>();
    for (const layer of layers) {
      if (layer.kind !== "raster" || !Object.hasOwn(cels, layer.id)) continue;
      const id = cels[layer.id];
      const pixels = doc.celStore.get(id);
      if (!pixels || pixels.length !== width * height * 4) {
        throw projectRangeError("CORRUPT_PROJECT", "缩略图的图层像素缺失或尺寸不符。", "Thumbnail layer pixels are missing or incorrectly sized.");
      }
      sources.set(id, pixels);
    }
    const rows = Math.max(1, Math.floor(65536 / (w * layers.length)));
    for (let y = 0; y < h; y += rows) {
      const end = Math.min(h, y + rows);
      const celStore = new Map<string, Pixels>();
      for (const [id, pixels] of sources) celStore.set(id, sampleRows(pixels, width, xs, ys, y, end));
      const strip = compositeFrame({ ...doc, width: w, height: end - y, celStore }, frame, options);
      if (y === 0 && end === h) return strip;
      output.set(strip, y * w * 4);
      if (end < h) yield;
    }
    return output;
  }

  // Neighbor-dependent effects and tilemaps keep their original coordinate system and effect halo.
  const read = frameViewportReader(doc, frame, options);
  const target = pixelWords(output);
  const edge = 32;
  let ty = 0;
  for (let y = 0; y < height; y += edge) {
    const firstY = ty;
    const bottom = Math.min(height, y + edge);
    while (ty < h && ys[ty] < bottom) ty++;
    if (ty === firstY) continue;
    let tx = 0;
    for (let x = 0; x < width; x += edge) {
      const firstX = tx;
      const right = Math.min(width, x + edge);
      while (tx < w && xs[tx] < right) tx++;
      if (tx === firstX) continue;
      const input = pixelWords(read({ x, y, w: right - x, h: bottom - y }));
      for (let j = firstY; j < ty; j++) {
        const row = (ys[j] - y) * (right - x);
        for (let i = firstX; i < tx; i++) target[j * w + i] = input[row + xs[i] - x];
      }
      if (ty < h || tx < w) yield;
    }
  }
  return output;
}
