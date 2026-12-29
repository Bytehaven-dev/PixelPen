import { compositeFrameViewport } from "./compositor";
import { BoundsAccumulator, intersectRects } from "./drawing/geometry";
import { pixelWords } from "./drawing/pixels";
import { asserting, assertValid, invalid, valid, type ValidationResult } from "./validation";
import { tryAddLayer, idAllocator } from "./layers/edit";
import { isLayerEffectivelyVisible, layerAncestors } from "./layers/tree";
import { isSelected } from "./selection/mask";
import { MAX_FRAMES, MAX_LAYERS, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS } from "./types";
import { projectPixelCount } from "./projectBudget";
import type { PixelDocument, Pixels, Point, Rect, SelectionMask } from "./types";

// Keep each frame's tight rectangle relative to a common origin, including pauses with no pixels.
type SpriteFrame = { durationMs: number; image: (Rect & { pixels: Pixels }) | null };
export type Sprite = Rect & { frames: SpriteFrame[]; fps: number };
export type CaptureRange = "current" | "selected" | "all";
export type Placement = Point & { flipX: boolean; flipY: boolean };
export type Sequence = { source: number; target: number }[];
export type Repeat = "once" | "still" | "selected" | "all";
export const SPRITE_LIMIT = 32 * 1024 * 1024;

export function frameIndexes(doc: PixelDocument, range: CaptureRange, ids: readonly string[]) {
  if (range === "current") return [doc.activeFrame];
  const selected = new Set(ids);
  return doc.frames.flatMap((frame, i) => range === "all" || selected.has(frame.id) ? [i] : []);
}

function isolate(doc: PixelDocument, ids: readonly string[]) {
  const keep = new Set<string>();
  doc.layers.forEach((_, index) => {
    const chain = layerAncestors(doc.layers, index);
    if (chain.some(layer => ids.includes(layer.id)) && isLayerEffectivelyVisible(doc.layers, index)) {
      chain.forEach(layer => keep.add(layer.id));
    }
  });
  // Preserve stack order so a clipping mask cannot attach to an unrelated lower layer.
  return { ...doc, layers: doc.layers.map(layer => keep.has(layer.id) ? layer : { ...layer, visible: false }) };
}

function crop(pixels: Pixels, region: Rect, mask: SelectionMask) {
  const bounds = new BoundsAccumulator();
  const words = pixelWords(pixels);
  for (let y = 0, i = 0; y < region.h; y++) {
    for (let x = 0; x < region.w; x++, i++) {
      if (!pixels[i * 4 + 3]) continue;
      if (mask && !isSelected(mask, region.x + x, region.y + y)) words[i] = 0;
      else bounds.add(x, y);
    }
  }
  const box = bounds.rect;
  if (!box) return null;
  if (box.w === region.w && box.h === region.h) return { ...region, pixels };
  const copy = new Uint8ClampedArray(box.w * box.h * 4);
  for (let y = 0; y < box.h; y++) {
    const start = ((box.y + y) * region.w + box.x) * 4;
    copy.set(pixels.subarray(start, start + box.w * 4), y * box.w * 4);
  }
  return { ...box, x: region.x + box.x, y: region.y + box.y, pixels: copy };
}

export async function tryCaptureSprite(doc: PixelDocument, indexes: number[], mask: SelectionMask,
  layers: readonly string[] | null, trim: boolean, variantId?: string | null, signal?: AbortSignal): Promise<ValidationResult<Sprite>> {
  const canvas = { x: 0, y: 0, w: doc.width, h: doc.height };
  const region = mask ? intersectRects(canvas, mask.bounds) : canvas;
  const source = layers ? isolate(doc, layers) : doc;
  const bounds = new BoundsAccumulator();
  const frames: SpriteFrame[] = [];
  let bytes = 0, lastYield = performance.now();
  if (!region.w || !region.h) return invalid("EDIT_REJECTED", "sprite.empty", "selection");
  for (const index of indexes) {
    if (signal?.aborted) return invalid("CANCELLED", "sprite.cancelled", "frames", {}, undefined, { cause: signal.reason });
    if (!doc.frames[index]) return invalid("INVALID_INPUT", "sprite.frames", "frames", { limit: MAX_FRAMES }, frames.length + 1);
    const pixels = compositeFrameViewport(source, index, { forExport: true, variantId }, region);
    const image = crop(pixels, region, mask);
    if (image) {
      bounds.add(image.x, image.y);
      bounds.add(image.x + image.w - 1, image.y + image.h - 1);
      bytes += image.pixels.byteLength;
      if (bytes > SPRITE_LIMIT) return invalid("LIMIT_EXCEEDED", "sprite.bytes", "bytes", { limit: SPRITE_LIMIT }, frames.length + 1);
    }
    frames.push({ image, durationMs: doc.frames[index].durationMs });
    if (performance.now() - lastYield >= 14) {
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  const tight = bounds.rect;
  if (!tight) return invalid("EDIT_REJECTED", "sprite.invisible", "frames");
  const box = trim ? tight : region;
  for (const { image } of frames) {
    if (image) { image.x -= box.x; image.y -= box.y; }
  }
  return valid({ ...box, frames, fps: doc.fps });
}

export function spriteSequence(doc: PixelDocument, sprite: Sprite, repeat: Repeat, ids: readonly string[], still = 0): Sequence {
  if (repeat === "still") return [{ source: still, target: doc.activeFrame }];
  if (repeat === "once") return sprite.frames.map((_, source) => ({ source, target: doc.activeFrame + source }));
  return frameIndexes(doc, repeat, ids).map((target, i) => ({ source: i % sprite.frames.length, target }));
}

export const origin: Placement = { x: 0, y: 0, flipX: false, flipY: false };

export function centered(sprite: Sprite, box: Rect): Placement {
  return { ...origin, x: box.x + Math.floor((box.w - sprite.w) / 2), y: box.y + Math.floor((box.h - sprite.h) / 2) };
}

export function renderSprite(sprite: Sprite, index: number, width = sprite.w, height = sprite.h, position = origin): Pixels | null {
  const image = sprite.frames[index].image;
  if (!image) return null;
  const { flipX, flipY } = position;
  const left = position.x + (flipX ? sprite.w - image.x - image.w : image.x);
  const top = position.y + (flipY ? sprite.h - image.y - image.h : image.y);
  const x0 = Math.max(0, -left), x1 = Math.min(image.w, width - left);
  const y0 = Math.max(0, -top), y1 = Math.min(image.h, height - top);
  if (x0 >= x1 || y0 >= y1) return null;
  const result = new Uint8ClampedArray(width * height * 4);
  const source = pixelWords(image.pixels), dest = pixelWords(result);
  for (let y = y0; y < y1; y++) {
    const start = (flipY ? image.h - y - 1 : y) * image.w;
    const target = (top + y) * width + left;
    if (!flipX) dest.set(source.subarray(start + x0, start + x1), target + x0);
    else for (let x = x0; x < x1; x++) dest[target + x] = source[start + image.w - x - 1];
  }
  if (x0 || y0 || x1 < image.w || y1 < image.h) {
    for (let i = 3; i < result.length; i += 4) if (result[i]) return result;
    return null;
  }
  return result;
}

/** Plan the whole edit before allocating canvas-sized buffers or touching the undo stack. */
export function tryCheckPlacement(doc: PixelDocument, sprite: Sprite, sequence: Sequence): ValidationResult<void> {
  if (doc.layers.length >= MAX_LAYERS) return invalid("LIMIT_EXCEEDED", "layer.limit", "layers", { limit: MAX_LAYERS });
  if (!sequence.length) return invalid("INVALID_INPUT", "sprite.frames", "frames", { limit: MAX_FRAMES });
  let length = doc.frames.length, count = 0;
  for (const [i, { source, target }] of sequence.entries()) {
    if (!Number.isInteger(source) || !sprite.frames[source] || !Number.isInteger(target) || target < 0 || target > length || target >= MAX_FRAMES) {
      return invalid(target >= MAX_FRAMES ? "LIMIT_EXCEEDED" : "INVALID_INPUT", "sprite.frames", "frames", { limit: MAX_FRAMES }, i + 1);
    }
    if (target === length) length++;
    if (sprite.frames[source].image) count++;
  }
  if (!count) return invalid("EDIT_REJECTED", "sprite.noPixels", "frames");
  if (doc.width > MAX_SIDE || doc.height > MAX_SIDE) {
    return invalid("LIMIT_EXCEEDED", "sheet.side", "dimensions", { limit: MAX_SIDE });
  }
  if (projectPixelCount(doc) + count * doc.width * doc.height > MAX_UNIQUE_CEL_PIXELS) {
    return invalid("LIMIT_EXCEEDED", "sprite.pixels", "pixels", { limit: MAX_UNIQUE_CEL_PIXELS });
  }
  return valid(undefined);
}

export function tryInsertSprite(doc: PixelDocument, sprite: Sprite, name: string, sequence: Sequence, position: Placement): ValidationResult<PixelDocument> {
  const checked = tryCheckPlacement(doc, sprite, sequence);
  if (!checked.ok) return checked;
  const added = tryAddLayer(doc, name);
  if (!added.ok) return added;
  const next = added.value;
  const layerId = next.layers[next.activeLayer].id;
  const frames = next.frames.slice(), celStore = new Map(next.celStore);
  const frameId = idAllocator("frm", frames.map(frame => frame.id));
  const celId = idAllocator("cel", [...celStore.keys(), ...next.tilemapStore?.keys() ?? []]);
  const view = { ...position, x: Math.round(position.x), y: Math.round(position.y) };
  for (const { source, target } of sequence) {
    if (target === frames.length) {
      frames.push({ id: frameId(), cels: {}, events: [], durationMs: sprite.frames[source].durationMs });
    }
    const pixels = renderSprite(sprite, source, next.width, next.height, view);
    if (!pixels) continue;
    const id = celId(), before = frames[target];
    celStore.set(id, pixels);
    frames[target] = { ...before, cels: { ...before.cels, [layerId]: id } };
  }
  if (celStore.size === doc.celStore.size) return invalid("EDIT_REJECTED", "sprite.outside", "position");
  return valid({ ...next, frames, celStore, activeFrame: sequence[0].target });
}

export function trySpriteProject(blank: PixelDocument, sprite: Sprite, name: string): ValidationResult<PixelDocument> {
  const base = { ...blank, name, width: sprite.w, height: sprite.h, fps: sprite.fps, activeFrame: 0, layers: [], frames: [] };
  return tryInsertSprite(base, sprite, name, spriteSequence(base, sprite, "once", []), origin);
}

export async function captureSprite(...args: Parameters<typeof tryCaptureSprite>): Promise<Sprite> {
  const result = await tryCaptureSprite(...args);
  if (!result.ok && result.error.code === "CANCELLED") args[6]?.throwIfAborted();
  return assertValid(result);
}

export const checkPlacement = asserting(tryCheckPlacement);
export const insertSprite = asserting(tryInsertSprite);
export const spriteProject = asserting(trySpriteProject);
