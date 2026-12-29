import { compositeFrame } from "./compositor";
import { pixelWords } from "./drawing/pixels";
import { MAX_ATLAS_SIDE, nextPow2, placeAtlasSlots } from "./atlasLayout";
import { adaptPreviewPlane, atlasMaterials, materialHash, materialPlane } from "./atlasMaterials";
import { fadeSkinEmission, needsEmissionFade } from "./pbr/skinEmission";
import { clippingBase, isLayerEffectivelyVisible, layerAncestors } from "./layers/tree";
import { frameOrderKey } from "./layers/frameOrder";
import { resolveAutoTileLayout } from "./tiles/autotile";
import type { EngineOptions, ExportTarget, MaterialChannel, PackingOptions, PixelDocument, Pixels, Rect } from "./types";

export type AtlasPreviewRect = {
  frameIndex: number;
  slot: number;
  x: number;
  y: number;
  w: number;
  h: number;
  duplicateOf?: number;
  empty: boolean;
};

export type AtlasPreviewResult = {
  tileError?: "grid" | "blob16" | "blob47" | "tsx" | "empty";
  tiles?: { columns: number; rows: number; frame: number; w: number; h: number };
  width: number;
  height: number;
  pixels: Pixels;
  rects: AtlasPreviewRect[];
  totalFrames: number;
  uniqueSlots: number;
  deduplicatedCount: number;
  occupancyPct: number;
  vramBytes: number;
  /** Estimated size is still reported, but no clipped canvas is returned. */
  overLimit?: boolean;
};

const MAX_ATLAS_PIXELS = MAX_ATLAS_SIDE ** 2;

export function hashRgba(pixels: Pixels, w: number, h: number): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < pixels.length; i++) {
    const b = pixels[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (Math.imul(h2, 33) ^ b) >>> 0;
  }
  return `${w}x${h}:${h1.toString(16)}:${h2.toString(16)}`;
}

/** Compare the exact same part before and after the skin, including hidden slot overrides. */
function atlasEmissionFade(
  doc: PixelDocument, index: number, variantId: string | null | undefined, diffuse: Pixels, emission?: Pixels, rootLayerId?: string,
) {
  if (!emission || !needsEmissionFade(doc, variantId, emission)) return;
  const original = compositeFrame(doc, index, { forExport: true, rootLayerId });
  const faded = fadeSkinEmission({ diffuse, emission }, original).emission;
  return faded === emission ? undefined : faded;
}

function trimRgba(src: Pixels, w: number, h: number, emission?: Pixels) {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const alpha = (y * w + x) * 4 + 3;
      if (src[alpha] || emission?.[alpha]) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { pixels: new Uint8ClampedArray(4), x: 0, y: 0, w: 1, h: 1, empty: true };
  }
  const tw = maxX - minX + 1;
  const th = maxY - minY + 1;
  if (tw === w && th === h) return { pixels: src, x: 0, y: 0, w, h, empty: false };
  const out = new Uint8ClampedArray(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const srcStart = ((minY + y) * w + minX) * 4;
    out.set(src.subarray(srcStart, srcStart + tw * 4), y * tw * 4);
  }
  return { pixels: out, x: minX, y: minY, w: tw, h: th, empty: false };
}

function blitWithExtrude(
  output: Uint32Array,
  atlasW: number,
  atlasH: number,
  input: Uint32Array,
  srcW: number,
  srcH: number,
  dx: number,
  dy: number,
  extrude: number,
  scale: number,
  rowWidth = srcW / scale,
  start = 0,
) {
  const minY = -extrude;
  const maxY = srcH + extrude;
  const minX = -extrude;
  const maxX = srcW + extrude;
  for (let oy = minY; oy < maxY; oy++) {
    const ty = dy + oy;
    if (ty < 0 || ty >= atlasH) continue;
    const sy = Math.floor(Math.max(0, Math.min(srcH - 1, oy)) / scale);
    for (let ox = minX; ox < maxX; ox++) {
      const tx = dx + ox;
      if (tx < 0 || tx >= atlasW) continue;
      const sx = Math.floor(Math.max(0, Math.min(srcW - 1, ox)) / scale);
      output[ty * atlasW + tx] = input[start + sy * rowWidth + sx];
    }
  }
}

/**
 * Pure TypeScript real-time atlas packer preview matching PixelPen's PackingOptions
 * (layout, trim, dedup, padding, extrude, integer scale, POT & square constraints).
 */
export function buildAtlasPreview(
  doc: PixelDocument,
  options: PackingOptions,
  extra: { frame?: number; source?: AtlasSource; variantId?: string | null; layoutOnly?: boolean;
    diffuseOnly?: boolean; previewChannel?: MaterialChannel; target?: ExportTarget; engineOptions?: EngineOptions } = {},
): AtlasPreviewResult {
  const scale = Math.max(1, Math.min(8, Math.round(options.scale || 1)));
  const padding = Math.max(0, Math.min(MAX_ATLAS_SIDE, Math.round(options.padding || 0)));
  const extrude = Math.max(0, Math.min(MAX_ATLAS_SIDE / 2, Math.round(options.extrude || 0)));
  const selection = extra.source ?? atlasSources(doc, options.layerSplit, extra.frame ?? 0, extra.frame !== undefined)[0];
  if (!selection) return invalidPreview("empty");
  const view = sourceDocument(doc, selection);
  const inputs = sourceInputs(view, selection.rootLayerId);
  const materials = extra.diffuseOnly ? [] : atlasMaterials(doc, selection, extra.variantId);
  const splitLayer = selection.rootLayerId !== undefined;
  const emissionMap = materials.find(map => map.channel === "emission");
  const frameIndices = extra.frame !== undefined && extra.frame >= 0 && extra.frame < doc.frames.length
    ? [extra.frame]
    : doc.frames.map((_, idx) => idx).slice(selection.first ?? 0, (selection.last ?? doc.frames.length - 1) + 1);

  type Source = Rect & { pixels?: Pixels; empty: boolean; fadedEmission?: Pixels };
  type SlotEntry = {
    slot: number;
    firstFrame: number;
    source: Source;
    w: number;
    h: number;
    empty: boolean;
    x: number;
    y: number;
  };

  const slots: SlotEntry[] = [];
  const hashToSlots = new Map<string, number[]>();
  const linked = new Map<string, number>();
  const frameMapping: Array<{ frameIndex: number; slot: number; duplicateOf?: number; empty: boolean }> = [];
  const full = { x: 0, y: 0, w: doc.width, h: doc.height, empty: false };
  const material = (id?: string) => id ? doc.celStore.get(id) : undefined;
  const render = (index: number) => {
    const pixels = compositeFrame(view, index, {
      forExport: true, rootLayerId: selection.rootLayerId, variantId: extra.variantId ?? null,
    });
    const emission = material(emissionMap?.cels[doc.frames[index].id]);
    const fadedEmission = emissionMap?.temporary ? undefined
      : atlasEmissionFade(view, index, extra.variantId, pixels, emission, selection.rootLayerId);
    // Split emission is bounded by the part's diffuse mask. Only merged light
    // may extend the crop beyond the sprite onto a transparent background.
    const crop = options.trim ? trimRgba(pixels, doc.width, doc.height, splitLayer ? undefined : fadedEmission ?? emission)
      : { ...full, pixels };
    return { ...crop, fadedEmission };
  };
  const oversizedSource = doc.width * doc.height > MAX_ATLAS_PIXELS;
  let sourcePixels = 0;

  for (const frameIndex of frameIndices) {
    const { cels, id } = doc.frames[frameIndex];
    const signature = JSON.stringify([
      selection.rootLayerId === undefined ? frameOrderKey(view.layers, frameIndex) : "",
      ...inputs.map(layer => Object.hasOwn(cels, layer.id) ? cels[layer.id] : null),
      ...materials.map(map => map.cels[id]),
    ]);
    const prior = linked.get(signature);
    let base: Source;
    let existingSlot = options.dedup ? prior : undefined;
    if (prior !== undefined) {
      base = slots[prior].source;
    } else if (!oversizedSource && (options.trim || options.dedup)) {
      // Nearest-neighbor integer scaling preserves equality. Hash only the unscaled image.
      const source = render(frameIndex);
      if (options.dedup) {
        let key = hashRgba(source.pixels, source.w, source.h);
        for (const map of materials) key += ":" + materialHash(map.channel, doc.width, source, material(map.cels[id]), splitLayer);
        const candidates = hashToSlots.get(key) ?? [];
        existingSlot = candidates.find(index => {
          const { source: saved, firstFrame } = slots[index];
          const other = saved.pixels ? { ...saved, pixels: saved.pixels } : render(firstFrame);
          const a = pixelWords(source.pixels), b = pixelWords(other.pixels);
          for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
          return materials.every(map => materialHash(map.channel, doc.width, source, material(map.cels[id]), splitLayer,
            { crop: other, rgba: material(map.cels[doc.frames[firstFrame].id]) }) !== undefined);
        });
        if (existingSlot === undefined) {
          candidates.push(slots.length);
          hashToSlots.set(key, candidates);
        }
      }
      if (existingSlot === undefined) sourcePixels += source.w * source.h + (source.fadedEmission?.length ?? 0) / 4;
      base = !extra.layoutOnly && sourcePixels <= MAX_ATLAS_PIXELS ? source
        : { x: source.x, y: source.y, w: source.w, h: source.h, empty: source.empty };
    } else {
      // Dimensions are sufficient for the entire layout. Defer rendering until it fits.
      base = { ...full };
    }
    linked.set(signature, existingSlot ?? slots.length);
    if (existingSlot !== undefined) {
      frameMapping.push({
        frameIndex,
        slot: existingSlot,
        duplicateOf: slots[existingSlot].firstFrame,
        empty: base.empty,
      });
      continue;
    }
    const slot = slots.length;
    slots.push({
      slot,
      firstFrame: frameIndex,
      source: base,
      w: base.empty ? 1 : base.w * scale,
      h: base.empty ? 1 : base.h * scale,
      empty: base.empty,
      x: 0,
      y: 0,
    });
    frameMapping.push({ frameIndex, slot, empty: base.empty });
  }

  const border = extrude * 2;
  const { w: atlasW, h: atlasH, overLimit: layoutOverLimit } = placeAtlasSlots(slots, { ...options, extrude, padding });
  const overLimit = oversizedSource || layoutOverLimit;
  const pixels = new Uint8ClampedArray(overLimit || extra.layoutOnly ? 0 : atlasW * atlasH * 4);
  if (pixels.length) {
    const map = materials.find(item => item.channel === extra.previewChannel);
    for (const s of slots) {
      // Linked frames share a source even if the layout explicitly keeps separate slots.
      if (s.empty) continue;
      const source = s.source.pixels ? { ...s.source, pixels: s.source.pixels } : render(s.firstFrame);
      if (!s.source.pixels && !source.fadedEmission) s.source.pixels = source.pixels;
      const input = map ? materialPlane(map.channel, doc.width, source,
        material(map.cels[doc.frames[s.firstFrame].id]), splitLayer) : pixelWords(source.pixels);
      blitWithExtrude(pixelWords(pixels), atlasW, atlasH, input, s.w, s.h, s.x, s.y, extrude, scale);
    }
    if (map && extra.target) adaptPreviewPlane(doc, pixels, map.channel, extra.target, extra.engineOptions);
  }

  const usedArea = slots.reduce((sum, s) => sum + (s.w + border) * (s.h + border), 0);
  const totalArea = atlasW * atlasH;
  const occupancyPct = totalArea > 0 ? Math.min(100, Number(((usedArea / totalArea) * 100).toFixed(1))) : 0;
  const rects: AtlasPreviewRect[] = frameMapping.map((item) => {
    const s = slots[item.slot];
    return {
      frameIndex: item.frameIndex,
      slot: item.slot,
      x: s.x,
      y: s.y,
      w: s.w,
      h: s.h,
      duplicateOf: item.duplicateOf,
      empty: item.empty,
    };
  });

  return {
    width: atlasW,
    height: atlasH,
    overLimit,
    pixels,
    rects,
    totalFrames: frameIndices.length,
    uniqueSlots: slots.length,
    deduplicatedCount: frameIndices.length - slots.length,
    occupancyPct,
    vramBytes: totalArea * 4 * (1 + materials.length),
  };
}

type TileSource = { frame: number; name?: string; rootLayerId?: string; itemId?: string };
export type AtlasSource = TileSource & { first?: number; last?: number };

/** Mirrors sync.rs selections + selected_frame and paperdoll::parts. */
export function atlasSources(doc: PixelDocument, split: PackingOptions["layerSplit"], frame: number, currentOnly: boolean, mapTarget = false): AtlasSource[] {
  const range = currentOnly ? { first: frame, last: frame } : {};
  if (split === "byTag") {
    const tags = doc.tags.filter(tag => !currentOnly || frame >= tag.from && frame <= tag.to);
    if (tags.length) return tags.map(tag => ({
      name: tag.name, frame: frame >= tag.from && frame <= tag.to ? frame : tag.from,
      first: tag.from, last: tag.to, ...range,
    }));
  }
  if (split === "byTopLevelLayer" || split === "bySlotItem") {
    const items: AtlasSource[] = [];
    for (const layer of doc.layers) {
      if (layer.parentId !== null || layer.kind === "reference" || layer.clippingMask) continue;
      if (split === "bySlotItem" && layer.kind === "group" && layer.groupMode === "slot") {
        for (const child of doc.layers) {
          if (child.parentId === layer.id && child.kind !== "reference" && !child.clippingMask) {
            items.push({ frame, ...range, name: layer.name + " / " + child.name, rootLayerId: layer.id, itemId: child.id });
          }
        }
      } else if (layer.visible) items.push({ frame, ...range, name: layer.name, rootLayerId: layer.id });
    }
    // Native map profiles only emit branches that contain a tilemap.
    if (mapTarget) {
      const parents = new Map(doc.layers.map(layer => [layer.id, layer.parentId]));
      const branches = new Set<string>();
      for (const layer of doc.layers) {
        if (layer.kind !== "tilemap") continue;
        for (let id: string | null | undefined = layer.id; id && !branches.has(id); id = parents.get(id)) branches.add(id);
      }
      return items.filter(item => item.rootLayerId && branches.has(item.rootLayerId));
    }
    return items;
  }
  return [{ frame, ...range }];
}

export function tileSources(doc: PixelDocument, split: PackingOptions["layerSplit"], frame: number, currentOnly: boolean): TileSource[] {
  return atlasSources(doc, split, frame, currentOnly).map(({ first: _first, last: _last, ...source }) => source);
}

export function sourceDocument(doc: PixelDocument, { itemId, rootLayerId }: TileSource) {
  return itemId ? { ...doc, layers: doc.layers.map(layer =>
    layer.id === rootLayerId || layer.parentId === rootLayerId
      ? { ...layer, visible: layer.id === rootLayerId || layer.id === itemId } : layer) } : doc;
}

// Use the same slot overrides and attached clipping stack for both material
// generation and the preview's linked-frame signature.
export function sourceInputs(view: PixelDocument, rootLayerId?: string) {
  return view.layers.filter((layer, index) => {
    if (layer.kind !== "raster" && layer.kind !== "tilemap") return false;
    if (!isLayerEffectivelyVisible(view.layers, index)) return false;
    if (rootLayerId === undefined) return true;
    const root = layerAncestors(view.layers, index).at(-1)!;
    const base = root.clippingMask ? clippingBase(view.layers, view.layers.indexOf(root)) : root;
    return base?.id === rootLayerId;
  });
}

function invalidPreview(tileError: AtlasPreviewResult["tileError"]): AtlasPreviewResult {
  return {
    width: 0, height: 0, pixels: new Uint8ClampedArray(0), rects: [], totalFrames: 0, uniqueSlots: 0,
    deduplicatedCount: 0, occupancyPct: 0, vramBytes: 0, tileError,
  };
}

/** A TileSet is one source frame cut into the authored grid. See atlas::pack_tile_materials. */
export function buildTilePreview(
  doc: PixelDocument, options: PackingOptions, source: TileSource | undefined, variantId: string | undefined, tsx: boolean,
  layoutOnly = false, previewChannel?: MaterialChannel, engineOptions?: EngineOptions,
): AtlasPreviewResult {
  if (!source) return invalidPreview("empty");
  const { gridW, gridH, autoTileMode: mode } = doc.tileConfig;
  if (!gridW || !gridH || doc.width % gridW || doc.height % gridH) return invalidPreview("grid");
  const columns = doc.width / gridW, rows = doc.height / gridH;
  const layout = mode === "none" ? undefined : resolveAutoTileLayout(mode, doc.width, doc.height, gridW, gridH);
  if (mode !== "none" && !layout) return invalidPreview(mode);
  const count = layout?.slots.length ?? columns * rows;
  const { frame, rootLayerId } = source;
  const scale = Math.max(1, Math.min(8, Math.round(options.scale || 1)));
  const padding = Math.max(0, Math.round(options.padding || 0));
  const extrude = Math.max(0, Math.round(options.extrude || 0));
  const w = gridW * scale, h = gridH * scale, gap = padding + extrude * 2;
  let width = columns * (w + gap) - padding, height = rows * (h + gap) - padding;
  if (options.square) width = height = Math.max(width, height);
  if (options.pot) { width = nextPow2(width); height = nextPow2(height); }
  const overLimit = width > MAX_ATLAS_SIDE || height > MAX_ATLAS_SIDE;
  if (!overLimit && tsx && (Math.floor((width + padding) / (w + gap)) !== columns
    || Math.floor((height + padding) / (h + gap)) !== rows)) return invalidPreview("tsx");
  const pixels = new Uint8ClampedArray(overLimit || layoutOnly ? 0 : width * height * 4);
  const rects: AtlasPreviewRect[] = [];
  const materials = atlasMaterials(doc, source, variantId);
  if (!overLimit && !layoutOnly) {
    const view = sourceDocument(doc, source);
    const diffuse = compositeFrame(view, frame, { forExport: true, variantId, rootLayerId });
    const map = materials.find(item => item.channel === previewChannel);
    const rgba = map && doc.celStore.get(map.cels[doc.frames[frame].id]);
    const fadedEmission = map?.channel === "emission" && !map.temporary
      ? atlasEmissionFade(view, frame, variantId, diffuse, rgba, rootLayerId) : undefined;
    const input = map ? materialPlane(map.channel, doc.width,
      { x: 0, y: 0, w: doc.width, h: doc.height, pixels: diffuse, empty: false, fadedEmission },
      rgba, rootLayerId !== undefined) : pixelWords(diffuse);
    const output = pixelWords(pixels);
    for (let slot = 0; slot < count; slot++) {
      const col = slot % columns, row = Math.floor(slot / columns);
      const x = col * (w + gap) + extrude, y = row * (h + gap) + extrude;
      blitWithExtrude(output, width, height, input, w, h, x, y, extrude, scale, doc.width, row * gridH * doc.width + col * gridW);
      // Avoid creating millions of SVG nodes on dense 1px grids.
      if (count <= 2048) rects.push({ frameIndex: frame, slot, x, y, w, h, empty: false });
    }
    if (map && !tsx) adaptPreviewPlane(doc, pixels, map.channel, "godot-tileset", engineOptions);
  }
  return {
    width, height, pixels, rects, overLimit, tiles: { columns, rows, frame, w, h },
    totalFrames: 1, uniqueSlots: count, deduplicatedCount: 0, vramBytes: width * height * 4 * (1 + materials.length),
    occupancyPct: Math.round(1000 * count * (w + 2 * extrude) * (h + 2 * extrude) / (width * height)) / 10,
  };
}
