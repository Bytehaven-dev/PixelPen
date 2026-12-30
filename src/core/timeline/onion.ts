
import { compositeFrame } from "../compositor";
import type { CompositeFrameOptions } from "../compositor";
import type { FrameCache } from "../frameCache";
import { frameOrderKey } from "../layers/frameOrder";
import { isLayerEffectivelyVisible } from "../layers/tree";
import { projectError } from "../projectErrors";
import type { AnimationTag, LayerId, PixelDocument, Pixels } from "../types";

export type OnionSettings = {
  before: number;
  after: number;
  opacity: number;
  falloff: number;
  layers: "active" | "visible" | "custom";
  layerIds?: readonly LayerId[];
  skipLinked?: boolean;
  wrap?: boolean;
  placement: "below" | "above";
  beforeTint?: string;
  afterTint?: string;
};

/** Resolve the current playback range at render time, never store it in a preset. */
export type OnionView = OnionSettings & { range?: Pick<AnimationTag, "from" | "to"> };

export type OnionFrame = {
  frameIndex: number;
  distance: number;
  side: "before" | "after";
  tint: string;
  opacity: number;
  layerIds: readonly LayerId[];
  placement: OnionSettings["placement"];
};

export const DEFAULT_ONION_SETTINGS: Readonly<OnionSettings> = {
  before: 1, after: 0, opacity: 0.35, falloff: 0.25, layers: "visible", placement: "below",
};

function clamp(value: number, maximum: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(maximum, value)) : 0;
}

const coverage = new WeakMap<Uint8ClampedArray, boolean>();
function hasInk(pixels: Uint8ClampedArray | undefined) {
  if (!pixels) return false;
  const cached = coverage.get(pixels);
  if (cached !== undefined) return cached;
  let at = 3;
  while (at < pixels.length && !pixels[at]) at += 4;
  const ink = at < pixels.length;
  coverage.set(pixels, ink);
  return ink;
}

export const ONION_PRESETS = {
  previous: DEFAULT_ONION_SETTINGS,
  motion: { ...DEFAULT_ONION_SETTINGS, before: 1, after: 1, skipLinked: true, opacity: .42 },
  trail: { ...DEFAULT_ONION_SETTINGS, before: 3, after: 0, skipLinked: true, falloff: .32, layers: "active" },
} as const;

// Buffers are immutable. Compare distinct duplicate Cels at most once, without
// extending the lifetime of either buffer or storing a copy of the document.
const compared = new WeakMap<Uint8ClampedArray, WeakMap<Uint8ClampedArray, boolean>>();
function samePixels(a?: Uint8ClampedArray, b?: Uint8ClampedArray) {
  if (!a || !b || a.length !== b.length) return false;
  if (a === b) return true;
  let pairs = compared.get(a);
  if (!pairs) compared.set(a, pairs = new WeakMap());
  let same = pairs.get(b);
  if (same === undefined) {
    same = true;
    for (let i = 0; i < a.length; i += 4) {
      if (a[i + 3] !== b[i + 3] || (a[i + 3] && (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]))) {
        same = false;
        break;
      }
    }
    pairs.set(b, same);
  }
  return same;
}

type OnionSource = PixelDocument | (Pick<PixelDocument, "frames" | "layers" | "activeLayer">
  & Partial<Pick<PixelDocument, "celStore">>);

function sameGrid(a?: Uint32Array, b?: Uint32Array) {
  if (!a || !b || a.length !== b.length) return false;
  if (a === b) return true;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// sameInputs already ruled out a single identical raster. In an ordinary stack
// the top opaque pixel wins. Defer translucent blends to the compositor.
function sameFlatImage(doc: PixelDocument, ids: readonly LayerId[], a: number, b: number) {
  if (ids.length === 1) return false;
  function stack(index: number) {
    const cels = doc.frames[index].cels;
    return ids.map(id => Object.hasOwn(cels, id) ? doc.celStore.get(cels[id]) : undefined);
  }
  const left = stack(a), right = stack(b);
  for (let i = 0; i < doc.width * doc.height * 4; i += 4) {
    let x = ids.length - 1, y = x;
    while (x >= 0 && !left[x]?.[i + 3]) x--;
    while (y >= 0 && !right[y]?.[i + 3]) y--;
    if (x < 0 && y < 0) continue;
    if (x < 0 || y < 0) return false;
    const p = left[x]!, q = right[y]!;
    if (p[i + 3] !== 255 || q[i + 3] !== 255) return undefined;
    if (p[i] !== q[i] || p[i + 1] !== q[i + 1] || p[i + 2] !== q[i + 2]) return false;
  }
  return true;
}

/** Returns farthest ghosts first so nearer ghosts remain legible when composited. */
export function getOnionFrames(doc: OnionSource, currentFrame: number, settings: OnionView): OnionFrame[] {
  return selectOnionFrames(doc, currentFrame, settings, frame => frame);
}

export function onionArt(doc: PixelDocument, index: number, settings: OnionView, options: CompositeFrameOptions,
  cache?: Pick<FrameCache, "pixels"> | null) {
  return selectOnionFrames(doc, index, settings, (frame, read) => ({ ...frame, pixels: read() }), options, cache);
}

function selectOnionFrames<T extends OnionFrame>(
  doc: OnionSource,
  currentFrame: number,
  settings: OnionView,
  accept: (frame: OnionFrame, read: () => Pixels) => T,
  options: CompositeFrameOptions = {},
  cache?: Pick<FrameCache, "pixels"> | null,
): T[] {
  if (!Number.isInteger(currentFrame) || currentFrame < 0 || currentFrame >= doc.frames.length) return [];
  const visible = settings.layers === "visible";
  const layers = doc.layers.filter((layer, index) => (layer.kind === "raster" || (visible && layer.kind === "tilemap"))
    && (settings.layers !== "active" || index === doc.activeLayer)
    && (settings.layers !== "custom" || settings.layerIds?.includes(layer.id))
    && isLayerEffectivelyVisible(doc.layers, index));
  if (!layers.length) return [];
  const layerIds = layers.map(layer => layer.id);
  const full = "width" in doc && "height" in doc && doc.celStore ? doc : undefined;
  let source = full;
  function read(index: number) {
    if (cache) return cache.pixels(index, visible ? undefined : layerIds);
    if (!source) throw projectError("CORRUPT_PROJECT", "洋葱皮合成需要完整的画布数据。", "Onion skinning needs complete canvas data.");
    if (!visible && source === full) {
      const allowed = new Set(layerIds);
      source = { ...source, layers: source.layers.map(layer =>
        (layer.kind === "raster" || layer.kind === "tilemap") && !allowed.has(layer.id)
          ? { ...layer, visible: false } : layer) };
    }
    return compositeFrame(source, index, { ...options, forExport: true });
  }

  const ghosts: T[] = [];
  const before = Math.floor(clamp(settings.before, 3));
  const after = Math.floor(clamp(settings.after, 3));
  const from = settings.range?.from ?? 0, to = settings.range?.to ?? doc.frames.length - 1;
  // Scrubbing outside a paused range still shows the ordinary linear neighbors.
  const wrap = settings.wrap && Number.isInteger(from) && Number.isInteger(to)
    && from >= 0 && from <= currentFrame && currentFrame <= to && to < doc.frames.length;
  let remaining = wrap ? to - from : doc.frames.length - 1;
  const ordered = settings.skipLinked && layers.length > 1 ? doc.layers.filter(layer => layer.frameOrder) : [];
  const flat = settings.skipLinked && options.variantId == null && !options.draft && options.rootLayerId === undefined
    && layers.every(layer => layer.kind === "raster" && layer.parentId === null && !layer.clippingMask
      && layer.opacity === 100 && layer.blendMode === "normal" && !layer.liveFx?.length);
  function sameInputs(a: number, b: number) {
    if (options.draft || (ordered.length && frameOrderKey(ordered, a) !== frameOrderKey(ordered, b))) return false;
    const left = doc.frames[a].cels, right = doc.frames[b].cels;
    return layers.every(({ id, kind }) => {
      const x = Object.hasOwn(left, id) ? left[id] : undefined;
      const y = Object.hasOwn(right, id) ? right[id] : undefined;
      if (x === y) return true;
      if (kind === "tilemap") return x !== undefined && y !== undefined
        && sameGrid(full?.tilemapStore?.get(x), full?.tilemapStore?.get(y));
      if (!doc.celStore) return false;
      const p = x === undefined ? undefined : doc.celStore.get(x);
      const q = y === undefined ? undefined : doc.celStore.get(y);
      return p && q ? samePixels(p, q) : !hasInk(p ?? q);
    });
  }
  // Retain only the center and accepted ghosts, never a whole run of skipped cels.
  const accepted = new Map<number, Pixels | undefined>([[currentFrame, undefined]]);
  function* collect(side: OnionFrame["side"], count: number, direction: number, tint: string) {
    let previous = currentFrame, distance = 0, i = currentFrame;
    search: while (remaining > 0 && distance < count) {
      const opacity = clamp(settings.opacity, 1) * Math.max(0, 1 - clamp(settings.falloff, 1) * distance);
      if (!opacity) break;
      const adjacent = i;
      i += direction;
      if (wrap) {
        if (i < from) i = to;
        else if (i > to) i = from;
      } else if (i < 0 || i >= doc.frames.length) break;
      remaining--;
      let pixels: Pixels | undefined;
      if (settings.skipLinked) {
        // A hold of a rejected neighbor is still empty or identical to the last accepted frame.
        if (sameInputs(i, adjacent)) continue;
        const cels = doc.frames[i].cels;
        if (!options.draft && !layers.some(({ id, kind }) => Object.hasOwn(cels, id)
          && (kind === "tilemap" || !doc.celStore || hasInk(doc.celStore.get(cels[id]))))) continue;
        // Across a loop the same pose can be reached from opposite directions,
        // including visually identical frames with different occluded layers.
        for (const [index, cached] of accepted) {
          if (!wrap && index !== previous) continue;
          if (index !== adjacent && sameInputs(i, index)) continue search;
          const same = flat && full ? sameFlatImage(full, layerIds, i, index) : undefined;
          if (same) continue search;
          if (full && same === undefined) {
            pixels ??= read(i);
            if (!hasInk(pixels)) continue search;
            const other = cached ?? read(index);
            if (!cached) accepted.set(index, other);
            if (samePixels(pixels, other)) continue search;
          }
        }
      }
      previous = i;
      distance++;
      ghosts.push(accept({ frameIndex: i, distance, side, tint, opacity, layerIds, placement: settings.placement },
        () => pixels ??= read(i)));
      if (settings.skipLinked) accepted.set(i, pixels);
      yield;
    }
  }
  // Take one visible neighbor per side before going farther. Both walks share a
  // single lap, so a short loop keeps the nearest tints without drawing twice.
  const prior = collect("before", before, -1, settings.beforeTint ?? "#ec6090");
  const next = collect("after", after, 1, settings.afterTint ?? "#5bc5e8");
  for (let distance = 0; distance < Math.max(before, after); distance++) {
    prior.next();
    next.next();
  }
  return ghosts.sort((a, b) => b.distance - a.distance);
}
