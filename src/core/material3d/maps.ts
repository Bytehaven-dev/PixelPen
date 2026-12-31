import { compositeFrame } from "../compositor";
import { intersectRects } from "../drawing/geometry";
import type { Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { getLocale } from "../i18n";
import { newRasterLayer } from "../layers/edit";
import { encodeNormalChannel } from "../normal/encoding";
import { PALETTE_PRESETS } from "../palette/presets";
import { isSelected, type ActiveSelection } from "../selection/mask";
import { defaultMetadata, defaultTileConfig, materialMapsFromNormalMap, MAX_SIDE, PROJECT_FORMAT, PROJECT_VERSION } from "../types";
import type { Color, PixelDocument, Pixels } from "../types";
import { material3DChannels } from "./types";
import type { Material3DChannel, Material3DMaps, Material3DSettings } from "./types";

const names: Record<Material3DChannel, [string, string]> = {
  base: ["底色", "Base color"], height: ["高度", "Height"], normal: ["手绘法线", "Painted normal"],
  roughness: ["粗糙度", "Roughness"], metallic: ["金属度", "Metallic"], ao: ["环境光遮蔽", "Ambient occlusion"],
  emission: ["自发光", "Emission"],
};

// Erasing a data pixel restores the same value as a new channel. Base color
// retains its own alpha, including unoccupied slots on an atlas.
const defaults: Record<Material3DChannel, Color> = {
  base: [0, 0, 0, 0], height: [128, 128, 128, 255], normal: [128, 128, 255, 255],
  roughness: [192, 192, 192, 255], metallic: [0, 0, 0, 255], ao: [255, 255, 255, 255],
  emission: [0, 0, 0, 255],
};

const label = (zh: string, en: string) => getLocale() === "en-US" ? en : zh;

function sizeIssue(width: number, height: number, tileSize: number, atlas: boolean) {
  if (![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= MAX_SIDE)) {
    return projectError(width > MAX_SIDE || height > MAX_SIDE ? "LIMIT_EXCEEDED" : "INVALID_INPUT",
      "材质宽高须为 1 到 1024 像素。", "Material dimensions must be between 1 and 1024 px.");
  }
  if (!Number.isInteger(tileSize) || tileSize < 0 || tileSize > MAX_SIDE ||
      (atlas && (tileSize === 0 || width % tileSize || height % tileSize))) {
    return projectError("INVALID_INPUT", "图集宽高必须是格子边长的整数倍。", "Atlas dimensions must be multiples of the tile size.");
  }
}

function solid(size: number, color: Color): Pixels {
  const pixels = new Uint8ClampedArray(size * 4);
  pixels.set(color);
  const words = new Uint32Array(pixels.buffer);
  words.fill(words[0]);
  return pixels;
}

export function createMaterial3D(name: string, width: number, height: number, tileSize = 0) {
  const result = tryCreateMaterial3D(name, width, height, tileSize);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryCreateMaterial3D(name: string, width: number, height: number, tileSize = 0):
  Result<{ doc: PixelDocument; settings: Material3DSettings }> {
  const atlas = tileSize > 0;
  const issue = sizeIssue(width, height, tileSize, atlas);
  if (issue) return { ok: false, error: issue };
  const ids = {} as Material3DSettings["layers"];
  const cels: Record<string, string> = {};
  const celStore = new Map<string, Pixels>();
  const layers = material3DChannels.map(channel => {
    const id = ids[channel] = "mat3d_" + channel;
    const cel = cels[id] = "cel_" + channel;
    celStore.set(cel, solid(width * height, defaults[channel]));
    return { ...newRasterLayer(id, label(...names[channel])), visible: channel === "base" };
  });
  const settings: Material3DSettings = { layers: ids, normalSource: "height", strength: 2, tileSize, atlas };
  const normalMap = { enabled: false, cels: {} };
  const doc: PixelDocument = {
    format: PROJECT_FORMAT, version: PROJECT_VERSION, name, width, height, fps: 8, activeLayer: 0, activeFrame: 0,
    layers, frames: [{ id: "frm_0", cels, events: [], durationMs: 125 }], celStore,
    tilemapStore: new Map(), tilePixelStore: new Map(), tilesets: [], tags: [], exportProfiles: [],
    palette: [...PALETTE_PRESETS[0].colors, "#000000", "#404040", "#808080", "#C0C0C0", "#FFFFFF", "#8080FF"],
    paletteVariants: [], metadata: defaultMetadata(), normalMap, materialMaps: materialMapsFromNormalMap(normalMap),
    tileConfig: { ...defaultTileConfig(), gridW: tileSize || width, gridH: tileSize || height,
      showGrid: atlas, wrapX: !atlas, wrapY: !atlas },
    material3d: settings,
  };
  return { ok: true, value: { doc, settings } };
}

export function materialChannel(doc: PixelDocument, id = doc.layers[doc.activeLayer]?.id) {
  const layers = doc.material3d?.layers;
  return layers && material3DChannels.find(key => layers[key] === id);
}

/** Only the seven sources are mutually exclusive. User layers retain their
 * visibility across edits, undo, and reopening with a data channel selected. */
export function selectMaterial3DChannel(
  doc: PixelDocument, settings: Material3DSettings, channel: Material3DChannel,
): PixelDocument {
  const result = trySelectMaterial3DChannel(doc, settings, channel);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function trySelectMaterial3DChannel(
  doc: PixelDocument, settings: Material3DSettings, channel: Material3DChannel,
): Result<PixelDocument> {
  const id = settings.layers?.[channel];
  const activeLayer = doc.layers.findIndex(layer => layer.id === id && layer.kind === "raster");
  if (!id || activeLayer < 0) return { ok: false, error: projectError("CORRUPT_PROJECT",
    "找不到对应的材质栅格图层。", "This material's raster layer is missing.") };
  let layers = doc.layers;
  for (const [index, layer] of doc.layers.entries()) {
    const visible = layer.id === id;
    if (layer.visible === visible || !material3DChannels.some(key => settings.layers[key] === layer.id)) continue;
    if (layers === doc.layers) layers = layers.slice();
    layers[index] = { ...layer, visible };
  }
  const value = activeLayer === doc.activeLayer && layers === doc.layers ? doc : { ...doc, layers, activeLayer };
  return { ok: true, value };
}

/** Project only the 3D source layers onto sprite color. The selected drawing
 * layer can be ordinary artwork above a still-visible height/normal layer.
 * Don't change its selection, or persist the projected visibility to a PXP. */
export function spriteBaseView(doc: PixelDocument): PixelDocument {
  const material = doc.material3d;
  if (!material) return doc;
  const view = selectMaterial3DChannel(doc, material, "base");
  if (view === doc || materialChannel(doc)) return view;
  return view.layers === doc.layers ? doc : { ...view, activeLayer: doc.activeLayer };
}

/** Keep a missing frame cell distinct from a broken reference. */
export function tryReadMaterial3DCel(doc: PixelDocument, layerId: string): Result<{ id: string; pixels: Pixels } | undefined> {
  const frame = doc.frames[doc.activeFrame];
  if (!frame?.cels) return { ok: false, error: projectError("CORRUPT_PROJECT", "找不到当前帧数据。", "The current frame data is missing.") };
  if (!Object.hasOwn(frame.cels, layerId)) return { ok: true, value: undefined };
  const id = frame.cels[layerId];
  const pixels = doc.celStore.get(id);
  if (!pixels || pixels.length !== doc.width * doc.height * 4) {
    return { ok: false, error: projectError("CORRUPT_PROJECT", "材质图层像素缺失或尺寸不符。", "Missing or incorrectly sized material pixels.") };
  }
  return { ok: true, value: { id, pixels } };
}

/** Check stored paint before opacity and rounding can hide a faint stroke. */
export function hasPaintedNormal(doc: PixelDocument): boolean {
  const result = tryHasPaintedNormal(doc);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

function normalBounds(doc: PixelDocument, selection?: ActiveSelection) {
  const canvas = { x: 0, y: 0, w: doc.width, h: doc.height };
  return selection ? intersectRects(selection.bounds, canvas) : canvas;
}

export function tryHasPaintedNormal(doc: PixelDocument, selection?: ActiveSelection): Result<boolean> {
  if (!doc.material3d) return { ok: true, value: false };
  const ids = materialSourceIds(doc, doc.material3d);
  if (!ids.ok) return ids;
  const read = tryReadMaterial3DCel(doc, doc.material3d.layers.normal);
  if (!read.ok) return read;
  const pixels = read.value?.pixels;
  if (!pixels) return { ok: true, value: false };
  const [r, g, b] = defaults.normal, area = normalBounds(doc, selection);
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x, i = (y * doc.width + x) * 4; x < area.x + area.w; x++, i += 4) {
      if (pixels[i + 3] && (pixels[i] !== r || pixels[i + 1] !== g || pixels[i + 2] !== b) &&
          isSelected(selection, x, y)) return { ok: true, value: true };
    }
  }
  return { ok: true, value: false };
}

/** Data channels are independent of editor visibility. Scalar values use the
 * red byte, without sRGB conversion. Coverage blends into the channel default. */
function source(doc: PixelDocument, settings: Material3DSettings, channel: Material3DChannel, pixels?: Pixels) {
  const id = settings.layers[channel];
  const layer = doc.layers.find(item => item.id === id && item.kind === "raster");
  const fallback = defaults[channel];
  if (!layer || !pixels) return (_offset: number, component = 0) => fallback[component];
  const opacity = layer.opacity / 100;
  return (offset: number, component = 0) => {
    const a = pixels[offset + 3] * opacity;
    if (a === 255) return pixels[offset + component];
    return Math.round((a * pixels[offset + component] + (255 - a) * fallback[component]) / 255);
  };
}

function heightNormals(doc: PixelDocument, settings: Material3DSettings, normal: Pixels, pixels?: Pixels, selection?: ActiveSelection) {
  const { width, height } = doc;
  const w = settings.atlas ? settings.tileSize : width, h = settings.atlas ? settings.tileSize : height;
  const read = source(doc, settings, "height", pixels);
  const scale = settings.strength / (2 * 255);
  // Limit writes only. Neighbours across a mask edge or hole still come from
  // the full logical tile, using the same wrap as the exported normal map.
  const area = normalBounds(doc, selection);
  let wrote = !selection;
  for (let y = area.y; y < area.y + area.h; y++) {
    const above = (y % h === 0 ? h - 1 : -1) * width * 4;
    const below = (y % h === h - 1 ? 1 - h : 1) * width * 4;
    for (let x = area.x, i = (y * width + x) * 4; x < area.x + area.w; x++, i += 4) {
      if (selection) {
        if (!isSelected(selection, x, y)) continue;
        wrote = true;
      }
      const left = i + (x % w === 0 ? w - 1 : -1) * 4;
      const right = i + (x % w === w - 1 ? 1 - w : 1) * 4;
      const nx = (read(left) - read(right)) * scale;
      const ny = (read(i + below) - read(i + above)) * scale;
      const nz = 1 / Math.sqrt(1 + nx * nx + ny * ny);
      normal[i] = encodeNormalChannel(nx * nz);
      normal[i + 1] = encodeNormalChannel(ny * nz);
      normal[i + 2] = encodeNormalChannel(nz);
      normal[i + 3] = 255;
    }
  }
  return wrote;
}

function materialSourceIds(doc: PixelDocument, settings: Material3DSettings): Result<Set<string>> {
  const { width, height } = doc;
  const issue = sizeIssue(width, height, settings.tileSize, settings.atlas);
  if (issue) return { ok: false, error: issue };
  if (settings.normalSource !== "height" && settings.normalSource !== "paint") {
    return { ok: false, error: projectError("INVALID_INPUT", "法线来源无效。", "Invalid normal source.") };
  }
  if (!Number.isFinite(settings.strength) || settings.strength < 0 || settings.strength > 64) {
    return { ok: false, error: projectError("INVALID_INPUT", "法线强度须在 0 到 64 之间。", "Normal strength must be between 0 and 64.") };
  }
  const dataIds = new Set(material3DChannels.map(channel => settings.layers?.[channel]));
  const sources = doc.layers.filter(layer => dataIds.has(layer.id));
  if (dataIds.size !== material3DChannels.length || sources.length !== dataIds.size ||
      sources.some(layer => !layer.id || layer.kind !== "raster") || new Set(sources.map(layer => layer.id)).size !== dataIds.size) {
    return { ok: false, error: projectError("CORRUPT_PROJECT", "每个材质通道都需要独立的栅格图层。", "Each material channel needs a separate raster layer.") };
  }
  return { ok: true, value: dataIds };
}

/** Bake with the export sampler without composing unrelated maps. */
export function tryMakeHeightNormal(doc: PixelDocument, settings: Material3DSettings,
  patch?: { selection: ActiveSelection; previous?: Pixels }): Result<Pixels> {
  const ids = materialSourceIds(doc, settings);
  if (!ids.ok) return ids;
  const read = tryReadMaterial3DCel(doc, settings.layers.height);
  if (!read.ok) return read;
  const size = doc.width * doc.height * 4;
  const invalid = () => projectError("INVALID_INPUT", "请先选中要更新的像素。", "Select pixels to update first.");
  if (patch) {
    const { selection, previous } = patch;
    if (previous && previous.length !== size) return { ok: false, error: projectError("CORRUPT_PROJECT",
      "手绘法线尺寸不符。", "The painted normal map has the wrong size.") };
    if (!selection) return { ok: false, error: invalid() };
    const { x, y, w, h } = selection.bounds;
    if (![x, y, w, h].every(Number.isSafeInteger) || w <= 0 || h <= 0 || selection.mask.length !== w * h) {
      return { ok: false, error: invalid() };
    }
  }
  const normal = patch?.previous?.slice() ?? new Uint8ClampedArray(size);
  if (!heightNormals(doc, settings, normal, read.value?.pixels, patch?.selection)) return { ok: false, error: invalid() };
  return { ok: true, value: normal };
}

export function makeMaterial3DMaps(doc: PixelDocument, settings: Material3DSettings, variantId?: string | null): Material3DMaps {
  const result = tryMakeMaterial3DMaps(doc, settings, variantId);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

type ChannelCache = {
  normal?: {
    width: number; height: number; mode: "height" | "paint";
    atlas: boolean; tileSize: number; strength: number;
    pixels: Pixels | undefined; opacity: number; output: Pixels;
  };
  orm?: {
    width: number; height: number;
    ao: Pixels | undefined; aoOp: number;
    rough: Pixels | undefined; roughOp: number;
    metal: Pixels | undefined; metalOp: number;
    output: Pixels;
  };
  emission?: {
    width: number; height: number;
    pixels: Pixels | undefined; opacity: number; output: Pixels;
  };
};
const channelCache: ChannelCache = {};

function layerOpacityOf(doc: PixelDocument, id: string): number {
  const layer = doc.layers.find(item => item.id === id && item.kind === "raster");
  return layer ? layer.opacity : -1;
}

/** Single-entry cache for one model pane's immutable document snapshots.
 * Compare the projected stack, including ordinary artwork, after hiding data
 * layers and forcing the base visible. Exports and mutable drafts bypass it. */
export function createMaterial3DPreviewMaps() {
  let cached: { inputs: unknown[]; base: Pixels } | undefined;
  function readBase(view: PixelDocument) {
    const { width, height, activeFrame, layers } = view;
    const { cels } = view.frames[activeFrame];
    const inputs: unknown[] = [width, height, activeFrame];
    for (const layer of layers) {
      inputs.push(layer.id, layer.kind, layer.parentId, layer.visible, layer.opacity, layer.blendMode,
        layer.clippingMask, layer.groupMode, layer.frameOrder?.[activeFrame], layer.liveFx);
      const cel = Object.hasOwn(cels, layer.id) ? cels[layer.id] : undefined;
      if (layer.kind === "raster") inputs.push(cel, cel === undefined ? null : view.celStore.get(cel));
      if (layer.kind === "tilemap") inputs.push(cel, layer.tilesetId, view.tilesets, view.tilemapStore, view.tilePixelStore);
    }
    if (cached && cached.inputs.length === inputs.length && cached.inputs.every((item, i) => item === inputs[i])) return cached.base;
    const base = compositeFrame(view, activeFrame, { forExport: true });
    cached = { inputs, base };
    return base;
  }
  return (doc: PixelDocument, settings: Material3DSettings) => buildMaterial3DMaps(doc, settings, readBase);
}

/** Only known channel failures can fall back to the base layer. Compositor failures must propagate. */
export function tryMakeMaterial3DMaps(doc: PixelDocument, settings: Material3DSettings, variantId?: string | null): Result<Material3DMaps> {
  return buildMaterial3DMaps(doc, settings, view => compositeFrame(view, view.activeFrame, { forExport: true, variantId }));
}

function buildMaterial3DMaps(doc: PixelDocument, settings: Material3DSettings, readBase: (view: PixelDocument) => Pixels): Result<Material3DMaps> {
  const { width, height } = doc;
  const ids = materialSourceIds(doc, settings);
  if (!ids.ok) return ids;
  const unused = settings.normalSource === "paint" ? "height" : "normal";
  const inputs: Partial<Record<Material3DChannel, Pixels>> = {};
  for (const channel of material3DChannels) {
    if (channel === unused) continue;
    const input = tryReadMaterial3DCel(doc, settings.layers[channel]);
    if (!input.ok) return input;
    inputs[channel] = input.value?.pixels;
  }
  // Remove data layers entirely, so a user clipping layer can still attach
  // directly to the base. All ordinary layers use the standard compositor.
  const dataIds = ids.value;
  dataIds.delete(settings.layers.base);
  const layers = doc.layers.filter(layer => !dataIds.has(layer.id)).map(layer =>
    layer.id === settings.layers.base && !layer.visible ? { ...layer, visible: true } : layer);
  // Only a canvas preview supplies a skin. Never remap the data channels.
  const base = readBase({ ...doc, layers });

  const normalOp = layerOpacityOf(doc, settings.normalSource === "paint" ? settings.layers.normal : settings.layers.height);
  const normalSrc = settings.normalSource === "paint" ? inputs.normal : inputs.height;
  const cachedNormal = channelCache.normal;
  let normal: Pixels;
  if (cachedNormal && cachedNormal.width === width && cachedNormal.height === height
    && cachedNormal.mode === settings.normalSource
    && cachedNormal.pixels === normalSrc && cachedNormal.opacity === normalOp
    && (settings.normalSource === "paint"
      || (cachedNormal.atlas === settings.atlas && cachedNormal.tileSize === settings.tileSize && cachedNormal.strength === settings.strength))) {
    normal = cachedNormal.output;
  } else {
    normal = new Uint8ClampedArray(base.length);
    if (settings.normalSource === "paint") {
      const paint = source(doc, settings, "normal", inputs.normal);
      for (let i = 0; i < base.length; i += 4) {
        normal[i] = paint(i, 0); normal[i + 1] = paint(i, 1); normal[i + 2] = paint(i, 2); normal[i + 3] = 255;
      }
    } else {
      heightNormals(doc, settings, normal, inputs.height);
    }
    channelCache.normal = {
      width, height, mode: settings.normalSource,
      atlas: settings.atlas, tileSize: settings.tileSize, strength: settings.strength,
      pixels: normalSrc, opacity: normalOp, output: normal,
    };
  }

  const aoOp = layerOpacityOf(doc, settings.layers.ao);
  const roughOp = layerOpacityOf(doc, settings.layers.roughness);
  const metalOp = layerOpacityOf(doc, settings.layers.metallic);
  const cachedOrm = channelCache.orm;
  let orm: Pixels;
  if (cachedOrm && cachedOrm.width === width && cachedOrm.height === height
    && cachedOrm.ao === inputs.ao && cachedOrm.aoOp === aoOp
    && cachedOrm.rough === inputs.roughness && cachedOrm.roughOp === roughOp
    && cachedOrm.metal === inputs.metallic && cachedOrm.metalOp === metalOp) {
    orm = cachedOrm.output;
  } else {
    orm = new Uint8ClampedArray(base.length);
    const ao = source(doc, settings, "ao", inputs.ao);
    const rough = source(doc, settings, "roughness", inputs.roughness);
    const metal = source(doc, settings, "metallic", inputs.metallic);
    for (let i = 0; i < base.length; i += 4) {
      orm[i] = ao(i); orm[i + 1] = rough(i); orm[i + 2] = metal(i); orm[i + 3] = 255;
    }
    channelCache.orm = {
      width, height, ao: inputs.ao, aoOp, rough: inputs.roughness, roughOp, metal: inputs.metallic, metalOp, output: orm,
    };
  }

  const emissionOp = layerOpacityOf(doc, settings.layers.emission);
  const cachedEmission = channelCache.emission;
  let emission: Pixels;
  if (cachedEmission && cachedEmission.width === width && cachedEmission.height === height
    && cachedEmission.pixels === inputs.emission && cachedEmission.opacity === emissionOp) {
    emission = cachedEmission.output;
  } else {
    emission = new Uint8ClampedArray(base.length);
    const light = source(doc, settings, "emission", inputs.emission);
    for (let i = 0; i < base.length; i += 4) {
      emission[i] = light(i, 0); emission[i + 1] = light(i, 1); emission[i + 2] = light(i, 2); emission[i + 3] = 255;
    }
    channelCache.emission = { width, height, pixels: inputs.emission, opacity: emissionOp, output: emission };
  }

  return { ok: true, value: { width, height, base, normal, orm, emission } };
}
