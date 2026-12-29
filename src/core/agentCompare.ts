import type { PixelDocument, Pixels } from "./types";
import { compositeFrame } from "./compositor";
import { pixelWords } from "./drawing/pixels";

export type AgentReview = {
  // Documents are immutable and share unchanged cels with the editor history.
  before: PixelDocument;
  after: PixelDocument;
  name: string;
  initialId: string;
};

export type FramePair = { id: string; before: number; after: number };

// Reorderings and inserts must never compare two unrelated frame IDs.
export function pairFrames(before: PixelDocument, after: PixelDocument): FramePair[] {
  const original = new Map(before.frames.map(({ id }, index) => [id, index]));
  const pairs = after.frames.map(({ id }, index) => {
    const match = original.get(id) ?? -1;
    original.delete(id);
    return { id, before: match, after: index };
  });
  for (const [id, index] of original) pairs.push({ id, before: index, after: -1 });
  return pairs;
}

// Agents may edit a frame other than the one selected in the editor. Native IPC
// allocates fresh buffers, so object identity alone would mark every cel as edited.
export function firstReviewFrame({ before, after, initialId }: AgentReview, pairs: FramePair[]): number {
  const initial = Math.max(0, pairs.findIndex(pair => pair.id === initialId));
  // Raster pixels and tile grids can use the same cel ID in different stores.
  const tileLayers = (doc: PixelDocument) => new Set(doc.layers?.filter(l => l.kind === "tilemap").map(l => l.id));
  const beforeTiles = tileLayers(before), afterTiles = before.layers === after.layers ? beforeTiles : tileLayers(after);
  const unchangedPixels = new Set<string>(), unchangedGrids = new Set<string>();
  const words = (doc: PixelDocument, id: string, grid: boolean) => {
    if (grid) return doc.tilemapStore?.get(id);
    const pixels = doc.celStore.get(id);
    return pixels && pixelWords(pixels);
  };
  function changed(pair: FramePair) {
    if (pair.before < 0 || pair.after < 0) return true;
    const a = before.frames[pair.before].cels, b = after.frames[pair.after].cels;
    if (Object.keys(a).length !== Object.keys(b).length) return true;
    for (const [layer, id] of Object.entries(a)) {
      const grid = beforeTiles.has(layer);
      if (id !== b[layer] || grid !== afterTiles.has(layer)) return true;
      const unchanged = grid ? unchangedGrids : unchangedPixels;
      if (unchanged.has(id)) continue;
      const x = words(before, id, grid), y = words(after, id, grid);
      if (x !== y) {
        if (!x || !y || x.length !== y.length) return true;
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return true;
      }
      unchanged.add(id);
    }
    return false;
  }
  if (changed(pairs[initial])) return initial;
  const match = pairs.findIndex(changed);
  return match === -1 ? initial : match;
}

export function reviewPixels(doc: PixelDocument, index: number, width: number, height: number, variantId: string | null): Pixels {
  if (index < 0) return new Uint8ClampedArray(width * height * 4);
  const frame = compositeFrame(doc, index, { forExport: true, variantId });
  if (doc.width === width && doc.height === height) return frame;
  // Pad instead of stretching an image after a canvas resize.
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < doc.height; y++) {
    pixels.set(frame.subarray(y * doc.width * 4, (y + 1) * doc.width * 4), y * width * 4);
  }
  return pixels;
}
