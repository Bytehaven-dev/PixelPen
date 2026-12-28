
import { isLayerEffectivelyVisible } from "../layers/tree";
import type { LayerId, PixelDocument } from "../types";

export type OnionSettings = {
  before: number;
  after: number;
  opacity: number;
  falloff: number;
  layers: "active" | "visible" | "custom";
  layerIds?: readonly LayerId[];
  skipLinked?: boolean;
  placement: "below" | "above";
  beforeTint?: string;
  afterTint?: string;
};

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

/** Returns farthest ghosts first so nearer ghosts remain legible when composited. */
export function getOnionFrames(
  doc: Pick<PixelDocument, "frames" | "layers" | "activeLayer"> & Partial<Pick<PixelDocument, "celStore">>,
  currentFrame: number,
  settings: OnionSettings,
): OnionFrame[] {
  if (!Number.isInteger(currentFrame) || currentFrame < 0 || currentFrame >= doc.frames.length) return [];
  const layerIds = doc.layers.filter((layer, index) => layer.kind === "raster"
    && (settings.layers !== "active" || index === doc.activeLayer)
    && (settings.layers !== "custom" || settings.layerIds?.includes(layer.id))
    && isLayerEffectivelyVisible(doc.layers, index)).map(layer => layer.id);
  if (!layerIds.length) return [];

  const ghosts: OnionFrame[] = [];
  const before = Math.floor(clamp(settings.before, 3));
  const after = Math.floor(clamp(settings.after, 3));
  function visibleId(cels: PixelDocument["frames"][number]["cels"], layer: LayerId) {
    if (!Object.hasOwn(cels, layer)) return;
    const id = cels[layer];
    return !doc.celStore || hasInk(doc.celStore.get(id)) ? id : undefined;
  }
  function collect(side: OnionFrame["side"], count: number, direction: number, tint: string) {
    let previous = currentFrame, distance = 0;
    for (let i = currentFrame + direction; i >= 0 && i < doc.frames.length && distance < count; i += direction) {
      const current = doc.frames[i].cels, last = doc.frames[previous].cels;
      if (settings.skipLinked) {
        if (!layerIds.some(id => visibleId(current, id) !== undefined)) continue;
        if (layerIds.every(id => {
          const a = visibleId(current, id);
          const b = visibleId(last, id);
          return a === b || (a !== undefined && b !== undefined && samePixels(doc.celStore?.get(a), doc.celStore?.get(b)));
        })) continue;
      }
      previous = i;
      distance++;
      const opacity = clamp(settings.opacity, 1) * Math.max(0, 1 - clamp(settings.falloff, 1) * (distance - 1));
      if (!opacity) break;
      ghosts.push({ frameIndex: i, distance, side, tint, opacity, layerIds, placement: settings.placement });
    }
  }
  collect("before", before, -1, settings.beforeTint ?? "#ec6090");
  collect("after", after, 1, settings.afterTint ?? "#5bc5e8");
  return ghosts.sort((a, b) => b.distance - a.distance);
}
