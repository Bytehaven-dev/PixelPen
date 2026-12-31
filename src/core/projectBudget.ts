import { getLocale } from "./i18n";
import { AppError, type Result } from "./errors";
import { projectError } from "./projectErrors";
import { hasLoneSurrogate, propertyWireValue } from "./projectJson";
import { isOrderSlot, validFrameOrder } from "./layers/frameOrder";
import {
  getMaterialMaps, MATERIAL_CHANNELS, MAX_CUSTOM_BRUSHES, MAX_FRAMES, MAX_LAYERS, MAX_SIDE, MAX_TILEMAP_SIDE,
  MAX_UNIQUE_CEL_PIXELS, PROJECT_FORMAT, PROJECT_VERSION,
} from "./types";
import type { CelId, LayerId, MaterialMapsData, PixelDocument, ProjectManifest, TilemapStore } from "./types";

export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
export type WireManifest = Omit<ProjectManifest, "normalMap">;
export type Size = { w: number; h: number };
export type TilemapBuffer = { size: Size; tileIndices: Set<Set<number>> };
type BufferLayout = {
  celSizes: Map<CelId, Size>;
  tilemapSizes: Map<CelId, Size>;
  tilePixelSizes: Map<CelId, Size>;
  tilemapBuffers: Map<CelId, TilemapBuffer>;
  pixels: number;
};
const validSide = (size: number) => Number.isInteger(size) && size >= 1 && size <= MAX_SIDE;

const corrupt = (zh: string, en: string) => ({ ok: false as const, error: projectError("CORRUPT_PROJECT", zh, en) });
const limit = (zh: string, en: string) => ({ ok: false as const, error: projectError("LIMIT_EXCEEDED", zh, en) });
const record = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);

function projectMaps(doc: ProjectManifest): Result<MaterialMapsData> {
  if ((!doc?.materialMaps && !doc?.normalMap) || (doc.materialMaps && !record(doc.materialMaps.cels))
    || (doc.normalMap && !record(doc.normalMap.cels))) {
    return corrupt("工程材质信息缺失。", "Missing project material data.");
  }
  return { ok: true, value: doc.materialMaps && !doc.normalMap ? doc.materialMaps : getMaterialMaps(doc) };
}

// A project can have thousands of references. Reuse the immutable success result in this loop.
const added = Object.freeze({ ok: true, value: undefined } as const);
function addBuffer(buffers: Map<CelId, Size>, id: CelId, size: Size): Result<void> {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return corrupt("工程中的像素数据标识无效。", "Invalid pixel data reference.");
  const previous = buffers.get(id);
  if (previous && (previous.w !== size.w || previous.h !== size.h)) return corrupt("共享的像素数据尺寸不一致。", "Linked pixel data has inconsistent dimensions.");
  buffers.set(id, size);
  return added;
}

/** The same storage IDs and dimensions drive editor preflight and the PXP1 encoder.
 * Indexed maps, tile images and RGBA cels have separate namespaces. No pixel data is copied. */
export function tryProjectBufferLayout(manifest: WireManifest, maps: MaterialMapsData): Result<BufferLayout> {
  if (!record(manifest) || typeof manifest.format !== "string" || !manifest.format
    || !Number.isSafeInteger(manifest.version) || manifest.version < 1) {
    return corrupt("工程格式或版本信息缺失。", "The project format or version is missing.");
  }
  if (manifest.format !== PROJECT_FORMAT || manifest.version !== PROJECT_VERSION) {
    return { ok: false, error: projectError("UNSUPPORTED_FORMAT", "不支持此工程格式或版本，请使用兼容版本的 PixelPen 打开。",
      "Unsupported project format or version. Open it with a compatible version of PixelPen.") };
  }
  const { width, height, layers, frames } = manifest;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1
    || !Array.isArray(layers) || layers.length < 1 || !Array.isArray(frames) || frames.length < 1) {
    return corrupt("工程尺寸、图层或帧信息无效。", "Invalid project dimensions, layers or frames.");
  }
  if (layers.length > MAX_LAYERS || frames.length > MAX_FRAMES) {
    return limit(`工程最多包含 ${MAX_LAYERS} 个图层和 ${MAX_FRAMES} 帧。`,
      `A project can contain up to ${MAX_LAYERS} layers and ${MAX_FRAMES} frames.`);
  }
  const layerIds = new Set<string>();
  for (const layer of layers) {
    if (!layer || typeof layer.id !== "string" || !layer.id || layerIds.has(layer.id)
      || !["raster", "group", "reference", "tilemap"].includes(layer.kind)) {
      return corrupt("工程的图层标识或类型无效。", "Invalid layer identifier or type.");
    }
    if (typeof layer.name === "string" && hasLoneSurrogate(layer.name)) {
      return { ok: false, error: projectError("INVALID_INPUT",
        "图层名中含有不完整的字符，请检查图层名或缩短参考图文件名。",
        "Incomplete character in a layer name. Check the name or shorten the reference image filename.") };
    }
    layerIds.add(layer.id);
    if (layer.frameOrder !== undefined && (!validFrameOrder(layer.frameOrder, frames.length)
      || (!isOrderSlot(layer) && Object.keys(layer.frameOrder).length > 0))) {
      return corrupt("装备槽位或遮挡帧无效。", "Invalid equipment slot or draw-order frame.");
    }
  }
  const attachments = manifest.metadata?.socketAttachments;
  if (attachments != null && (!Array.isArray(attachments) || attachments.some(item =>
    !record(item) || (item.frameOrder !== undefined && !validFrameOrder(item.frameOrder, frames.length))))) {
    return corrupt("挂点附件的遮挡帧无效。", "Invalid attachment draw-order frame.");
  }
  return measureBuffers(manifest, maps);
}

function measureBuffers(manifest: WireManifest, maps: MaterialMapsData, preflight?: { tilemapStore?: TilemapStore }): Result<BufferLayout> {
  const storedGrids = preflight?.tilemapStore;
  const { width, height, layers, frames } = manifest;
  if (MATERIAL_CHANNELS.some(channel => !record(maps?.cels?.[channel]))) {
    return corrupt("材质通道的帧信息无效。", "Invalid material channel frames.");
  }
  const materialRefs = MATERIAL_CHANNELS.flatMap((channel) => Object.entries(maps.cels[channel]));
  const tileLayers = new Set(layers.filter((layer) => layer.kind === "tilemap").map((layer) => layer.id));
  const rasterLayers = new Set(layers.filter((layer) => layer.kind === "raster").map((layer) => layer.id));
  const needsCanvasRgba = !tileLayers.size || rasterLayers.size || materialRefs.length
    || maps.normalEnabled || maps.emissionEnabled || maps.specularEnabled;
  if (needsCanvasRgba && (!validSide(width) || !validSide(height))) return limit("画布宽高须在 1 到 1024 像素之间。", "Raster canvas dimensions must be between 1 and 1024 px.");

  const celSizes = new Map<CelId, Size>();
  const tilemapSizes = new Map<CelId, Size>();
  const tilePixelSizes = new Map<CelId, Size>();
  const tilemapBuffers = new Map<CelId, TilemapBuffer>();
  const tilesets = new Map<string, { size: Size; indices: Set<number> }>();
  if (!Array.isArray(manifest.tilesets ?? [])) return corrupt("瓦片集列表无效。", "Invalid tileset list.");
  for (const set of manifest.tilesets ?? []) {
    if (!set || !Array.isArray(set.tiles)) return corrupt("瓦片集数据缺失。", "Missing tileset data.");
    const { id, tileW, tileH, tiles } = set;
    if (typeof id !== "string" || !id || tilesets.has(id) || !validSide(tileW) || !validSide(tileH)) return corrupt("瓦片集标识或瓦片尺寸无效。", "Invalid tileset reference or tile size.");
    const size = { w: tileW, h: tileH };
    const indices = new Set<number>();
    for (const tile of tiles) {
      if (!tile || !Number.isInteger(tile.index) || tile.index < 1 || tile.index > 65535 || indices.has(tile.index)) {
        return corrupt("瓦片索引无效。", "Invalid tile index.");
      }
      indices.add(tile.index);
      const tilePixels = addBuffer(tilePixelSizes, tile.celId, size);
      if (!tilePixels.ok) return tilePixels;
    }
    tilesets.set(id, { size, indices });
  }

  const tileGrids = new Map<LayerId, { size: Size; indices: Set<number> }>();
  // Layer operations may borrow grids before the tileset is attached. Only a
  // preflight can use their stored length. Commit and IPC require the actual grid.
  const unbound = new Set<CelId>();
  for (const layer of layers) {
    if (layer.kind !== "tilemap") continue;
    const tileset = layer.tilesetId === undefined ? undefined : tilesets.get(layer.tilesetId);
    if (!tileset && storedGrids) continue;
    if (!tileset) return corrupt("瓦片地图图层未关联现有瓦片集。", "The tilemap layer references a missing tileset.");
    const size = { w: Math.ceil(width / tileset.size.w), h: Math.ceil(height / tileset.size.h) };
    if (size.w > MAX_TILEMAP_SIDE || size.h > MAX_TILEMAP_SIDE) return limit("瓦片地图网格宽高最多为 256 格。", "Tilemaps support up to 256 cells per side.");
    tileGrids.set(layer.id, { size, indices: tileset.indices });
  }

  const canvas = { w: width, h: height };
  const frameIds = new Set<string>();
  for (const frame of frames) {
    if (!record(frame?.cels) || (frame.marker !== undefined && typeof frame.marker !== "string")
      || typeof frame.id !== "string" || !frame.id) {
      return corrupt("帧的图层数据或标记无效。", "Invalid layer data or marker in a frame.");
    }
    frameIds.add(frame.id);
    if (frame.marker !== undefined && frame.marker.length > 160) {
      return limit("帧标记备注最多为 160 个字符。", "Frame markers support up to 160 characters.");
    }
    for (const [layer, id] of Object.entries(frame.cels)) {
      const grid = tileGrids.get(layer);
      if (grid) {
        const cells = addBuffer(tilemapSizes, id, grid.size);
        if (!cells.ok) return cells;
        let buffer = tilemapBuffers.get(id);
        if (!buffer) {
          buffer = { size: grid.size, tileIndices: new Set() };
          tilemapBuffers.set(id, buffer);
        }
        buffer.tileIndices.add(grid.indices);
      } else if (rasterLayers.has(layer)) {
        const raster = addBuffer(celSizes, id, canvas);
        if (!raster.ok) return raster;
      } else if (tileLayers.has(layer) && storedGrids?.has(id)) {
        unbound.add(id);
      } else {
        return corrupt("帧的像素数据未关联现有的光栅图层或瓦片地图图层。", "Frame pixels reference a missing raster or tilemap layer.");
      }
    }
  }
  if (!preflight && frameIds.size !== frames.length) {
    return corrupt("工程包含重复的帧标识。", "The project contains duplicate frame identifiers.");
  }
  for (const [frameId, id] of materialRefs) {
    if (!frameIds.has(frameId)) return corrupt("材质数据关联了不存在的帧。", "Material data references a missing frame.");
    const material = addBuffer(celSizes, id, canvas);
    if (!material.ok) return material;
  }
  const brushes = manifest.customBrushes ?? [];
  if (!Array.isArray(brushes)) return corrupt("自定义笔刷列表无效。", "Invalid custom brush list.");
  if (brushes.length > MAX_CUSTOM_BRUSHES) return limit("工程最多包含 16 个自定义笔刷。", "A project can contain up to 16 custom brushes.");
  for (const brush of brushes) {
    if (!brush || !validSide(brush.w) || !validSide(brush.h)) return corrupt("自定义笔刷尺寸无效。", "Invalid stamp dimensions.");
    const { w, h, celId } = brush;
    const stamp = addBuffer(celSizes, celId, { w, h });
    if (!stamp.ok) return stamp;
  }
  let pixels = 0;
  for (const id of unbound) if (!tilemapSizes.has(id)) pixels += storedGrids!.get(id)!.length;
  for (const sizes of [celSizes, tilemapSizes, tilePixelSizes]) {
    for (const { w, h } of sizes.values()) pixels += w * h;
  }
  return { ok: true, value: { celSizes, tilemapSizes, tilePixelSizes, tilemapBuffers, pixels } };
}

/** A prospective edit can borrow grids and frame IDs before allocating final buffers.
 * The count may exceed the pixel limit. Use tryPixelCapacity to check it as well. */
export function tryProjectPixelCount(doc: ProjectManifest & { tilemapStore?: TilemapStore }): Result<number> {
  const maps = projectMaps(doc);
  if (!maps.ok) return maps;
  if (!Number.isSafeInteger(doc.width) || doc.width < 1 || !Number.isSafeInteger(doc.height) || doc.height < 1
    || !Array.isArray(doc.layers) || doc.layers.some(layer => !layer) || !Array.isArray(doc.frames)) {
    return corrupt("工程尺寸、图层或帧信息无效。", "Invalid project dimensions, layers or frames.");
  }
  const layout = measureBuffers(doc, maps.value, { tilemapStore: doc.tilemapStore });
  return layout.ok ? { ok: true, value: layout.value.pixels } : layout;
}

export function projectPixelError(pixels: number): string {
  if (pixels <= MAX_UNIQUE_CEL_PIXELS) return "";
  const count = pixels.toLocaleString(), limit = MAX_UNIQUE_CEL_PIXELS.toLocaleString();
  return getLocale() === "en-US"
    ? `Project needs ${count} pixels including materials, brushes and tiles. Limit ${limit}.`
    : `工程共需 ${count} 像素（含材质、笔刷及瓦片），超过 ${limit} 像素上限。`;
}

const invalidPixelCount = () => ({ ok: false as const, error: projectError("INVALID_INPUT", "像素数量无效。", "Invalid pixel count.") });

export function tryPixelCount(pixels: number): Result<void> {
  if (!Number.isSafeInteger(pixels) || pixels < 0) return invalidPixelCount();
  const error = projectPixelError(pixels);
  return error ? { ok: false, error: new AppError("LIMIT_EXCEEDED", error) } : { ok: true, value: undefined };
}

/** Use a positive increment only for new storage IDs not yet present on the proposed manifest. */
export function tryPixelCapacity(doc: ProjectManifest, additionalPixels = 0): Result<void> {
  const count = tryProjectPixelCount(doc);
  if (!count.ok) return count;
  if (!Number.isSafeInteger(additionalPixels) || additionalPixels < 0) return invalidPixelCount();
  return tryPixelCount(count.value + additionalPixels);
}

export function tryProjectWireManifest(doc: PixelDocument): Result<WireManifest & { materialMaps: MaterialMapsData }> {
  const maps = projectMaps(doc);
  if (!maps.ok) return maps;
  const { celStore, tilemapStore, tilePixelStore, normalMap, ...fields } = doc;
  if (fields.metadata?.boxes?.length) {
    const boxes = propertyWireValue(fields.metadata.boxes);
    if (boxes !== fields.metadata.boxes) fields.metadata = { ...fields.metadata, boxes };
  }
  if (fields.tilesets?.length) fields.tilesets = propertyWireValue(fields.tilesets);
  return { ok: true, value: { ...fields, materialMaps: maps.value } };
}

export function projectWireManifest(doc: PixelDocument) {
  const manifest = tryProjectWireManifest(doc);
  if (!manifest.ok) throw manifest.error;
  return manifest.value;
}

const encoder = new TextEncoder();
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
// Cache immutable items, not the serialized strings or their backing project buffers.
const itemBytes = new WeakMap<object, number>();
function arrayContentBytes(items: readonly object[]) {
  let bytes = Math.max(0, items.length - 1);
  for (const item of items) {
    let size = itemBytes.get(item);
    if (size === undefined) {
      size = jsonBytes(item);
      itemBytes.set(item, size);
    }
    bytes += size;
  }
  return bytes;
}

/** Exact UTF-8 size of the normal save/recovery header, without a second copy of all embedded PNGs. */
export function projectHeaderBytes(doc: PixelDocument, destination?: string, diskVersion?: string): number {
  return headerBytes(projectWireManifest(doc), destination, diskVersion);
}

function headerBytes(manifest: WireManifest, destination?: string, diskVersion?: string) {
  const { layers, frames, tilesets, exportProfiles, paletteVariants, customBrushes, tags } = manifest;
  manifest.layers = [];
  manifest.frames = [];
  if (tilesets) manifest.tilesets = [];
  if (exportProfiles) manifest.exportProfiles = [];
  if (paletteVariants) manifest.paletteVariants = [];
  if (customBrushes) manifest.customBrushes = [];
  if (tags) manifest.tags = [];
  return jsonBytes({ manifest, destination, diskVersion }) + arrayContentBytes(layers) + arrayContentBytes(frames)
    + (tilesets ? arrayContentBytes(tilesets) : 0)
    + (exportProfiles ? arrayContentBytes(exportProfiles) : 0)
    + (paletteVariants ? arrayContentBytes(paletteVariants) : 0)
    + (customBrushes ? arrayContentBytes(customBrushes) : 0)
    + (tags ? arrayContentBytes(tags) : 0);
}

type SaveTarget = { id?: string; path?: string | null; diskVersion?: string; doc?: PixelDocument };

type VerifiedSnapshot = {
  width: number; height: number;
  layersLen: number; framesLen: number;
  celSize: number; tilemapSize: number; tilePixelSize: number;
  headerBytes: number;
};
const verifiedDocs = new WeakMap<PixelDocument, VerifiedSnapshot>();

function canReuseVerifiedBudget(doc: PixelDocument, prev: PixelDocument, target: SaveTarget): boolean {
  const snap = verifiedDocs.get(prev);
  if (!snap || (doc.celStore === prev.celStore && doc.tilemapStore === prev.tilemapStore
    && doc.tilePixelStore === prev.tilePixelStore)) return false;
  // The wire manifest forwards new fields automatically. Compare all immutable
  // header inputs, including normalMap, and check only the three stores separately.
  const keys = Object.keys(doc) as (keyof PixelDocument)[];
  if (keys.length !== Object.keys(prev).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(prev, key)) return false;
    if (key === "celStore" || key === "tilemapStore" || key === "tilePixelStore") continue;
    if (doc[key] !== prev[key]) return false;
  }
  if (doc.width !== snap.width || doc.height !== snap.height
    || doc.layers.length !== snap.layersLen || doc.frames.length !== snap.framesLen) return false;
  const extra = Math.max(envelopeBytes(target.path ?? undefined, target.diskVersion), envelopeBytes(target.id));
  if (snap.headerBytes + extra > MAX_MANIFEST_BYTES) return false;
  const checkStore = <T extends { byteLength: number; length: number }>(
    next: ReadonlyMap<CelId, T> | undefined, previous: ReadonlyMap<CelId, T> | undefined, expectedSize: number,
  ) => {
    if (next === previous) return (next?.size ?? 0) === expectedSize;
    if (!next || !previous || next.size !== expectedSize || previous.size !== expectedSize) return false;
    for (const [id, data] of next) {
      const old = previous.get(id);
      if (data === old) continue;
      if (!old || data.byteLength !== old.byteLength || data.length !== old.length) return false;
    }
    return true;
  };
  return checkStore(doc.celStore, prev.celStore, snap.celSize)
    && checkStore(doc.tilemapStore, prev.tilemapStore, snap.tilemapSize)
    && checkStore(doc.tilePixelStore, prev.tilePixelStore, snap.tilePixelSize);
}

const EMPTY_ENVELOPE_BYTES = jsonBytes({ manifest: null });
function envelopeBytes(destination?: string, diskVersion?: string) {
  return jsonBytes({ manifest: null, destination, diskVersion }) - EMPTY_ENVELOPE_BYTES;
}

export function tryProjectHeaderBudget(doc: PixelDocument, target: SaveTarget = {}): Result<void> {
  const manifest = tryProjectWireManifest(doc);
  if (!manifest.ok) return manifest;
  const bytes = headerBytes(manifest.value);
  const extra = Math.max(envelopeBytes(target.path ?? undefined, target.diskVersion), envelopeBytes(target.id));
  // Keep 4 KiB for Save As, disk version and active frame/layer changes. Near-limit
  // files already on disk may still shrink or edit pixels without growing the header.
  if (bytes + extra <= MAX_MANIFEST_BYTES) {
    if (bytes + 4096 <= MAX_MANIFEST_BYTES) return { ok: true, value: undefined };
    if (target.doc) {
      const previous = tryProjectWireManifest(target.doc);
      if (!previous.ok) return previous;
      if (bytes <= headerBytes(previous.value)) return { ok: true, value: undefined };
    }
  }
  return limit("工程描述接近或超过 16 MiB 上限，未应用更改。请减少内嵌参考图或其他工程数据。",
    "The project header is near or above the 16 MiB limit. Changes were not applied. Reduce embedded references or other project data.");
}

/** Check the entire proposed edit before recording history or publishing preview data. */
export function tryProjectBudget(doc: PixelDocument, target: SaveTarget = {}): Result<void> {
  if (target.doc && canReuseVerifiedBudget(doc, target.doc, target)) {
    verifiedDocs.set(doc, verifiedDocs.get(target.doc)!);
    return { ok: true, value: undefined };
  }
  const maps = projectMaps(doc);
  if (!maps.ok) return maps;
  const measured = tryProjectBufferLayout(doc, maps.value);
  if (!measured.ok) return measured;
  const layout = measured.value;
  const capacity = tryPixelCount(layout.pixels);
  if (!capacity.ok) return capacity;
  for (const [sizes, store, channels] of [
    [layout.celSizes, doc.celStore, 4], [layout.tilemapSizes, doc.tilemapStore, 1], [layout.tilePixelSizes, doc.tilePixelStore, 4],
  ] as const) {
    for (const [id, size] of sizes) {
      const data = store?.get(id);
      if (data?.byteLength !== size.w * size.h * 4 || data.length !== size.w * size.h * channels) {
        return corrupt("工程像素数据缺失或尺寸不符。", "Missing or incorrectly sized project pixel data.");
      }
    }
  }
  const manifest = tryProjectWireManifest(doc);
  if (!manifest.ok) return manifest;
  const bytes = headerBytes(manifest.value);
  const extra = Math.max(envelopeBytes(target.path ?? undefined, target.diskVersion), envelopeBytes(target.id));
  if (bytes + extra <= MAX_MANIFEST_BYTES) {
    if (bytes + 4096 <= MAX_MANIFEST_BYTES) {
      verifiedDocs.set(doc, {
        width: doc.width, height: doc.height,
        layersLen: doc.layers.length, framesLen: doc.frames.length,
        celSize: doc.celStore.size, tilemapSize: doc.tilemapStore?.size ?? 0, tilePixelSize: doc.tilePixelStore?.size ?? 0,
        headerBytes: bytes,
      });
      return { ok: true, value: undefined };
    }
    if (target.doc) {
      const previous = tryProjectWireManifest(target.doc);
      if (!previous.ok) return previous;
      if (bytes <= headerBytes(previous.value)) {
        verifiedDocs.set(doc, {
          width: doc.width, height: doc.height,
          layersLen: doc.layers.length, framesLen: doc.frames.length,
          celSize: doc.celStore.size, tilemapSize: doc.tilemapStore?.size ?? 0, tilePixelSize: doc.tilePixelStore?.size ?? 0,
          headerBytes: bytes,
        });
        return { ok: true, value: undefined };
      }
    }
  }
  return limit("工程描述接近或超过 16 MiB 上限，未应用更改。请减少内嵌参考图或其他工程数据。",
    "The project header is near or above the 16 MiB limit. Changes were not applied. Reduce embedded references or other project data.");
}

/** Compatibility for callers that require the original value or an AppError. */
export function projectBufferLayout(manifest: WireManifest, maps: MaterialMapsData) {
  const result = tryProjectBufferLayout(manifest, maps);
  if (!result.ok) throw result.error;
  return result.value;
}

export function projectPixelCount(doc: ProjectManifest & { tilemapStore?: TilemapStore }): number {
  const result = tryProjectPixelCount(doc);
  if (!result.ok) throw result.error;
  return result.value;
}

export function assertPixelCount(pixels: number) {
  const result = tryPixelCount(pixels);
  if (!result.ok) throw result.error;
}

export function assertPixelCapacity(doc: ProjectManifest, additionalPixels = 0) {
  const result = tryPixelCapacity(doc, additionalPixels);
  if (!result.ok) throw result.error;
}

export function exceedsProjectHeaderBudget(doc: PixelDocument, target: SaveTarget = {}): boolean {
  const result = tryProjectHeaderBudget(doc, target);
  if (!result.ok && result.error.code !== "LIMIT_EXCEEDED") throw result.error;
  return !result.ok;
}

export function assertProjectHeaderBudget(doc: PixelDocument, target: SaveTarget = {}) {
  const result = tryProjectHeaderBudget(doc, target);
  if (!result.ok) throw result.error;
}

export function assertProjectBudget(doc: PixelDocument, target: SaveTarget = {}) {
  const result = tryProjectBudget(doc, target);
  if (!result.ok) throw result.error;
}
