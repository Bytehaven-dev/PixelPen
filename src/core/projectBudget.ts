import { getLocale } from "./i18n";
import {
  getMaterialMaps, MATERIAL_CHANNELS, MAX_CUSTOM_BRUSHES, MAX_FRAMES, MAX_LAYERS, MAX_SIDE, MAX_TILEMAP_SIDE,
  MAX_UNIQUE_CEL_PIXELS, PROJECT_FORMAT, PROJECT_VERSION,
} from "./types";
import type { CelId, LayerId, MaterialMapsData, PixelDocument, ProjectManifest, TilemapStore } from "./types";

export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
export type WireManifest = Omit<ProjectManifest, "normalMap">;
export type Size = { w: number; h: number };
export type TilemapBuffer = { size: Size; tileIndices: Set<Set<number>> };
const validSide = (size: number) => Number.isInteger(size) && size >= 1 && size <= MAX_SIDE;

function issue(zh: string, en: string) {
  return new RangeError(getLocale() === "en-US" ? en : zh);
}

function addBuffer(buffers: Map<CelId, Size>, id: CelId, size: Size) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw issue("IPC 工程的 Cel ID 无效。", "Invalid project cel ID.");
  const previous = buffers.get(id);
  if (previous && (previous.w !== size.w || previous.h !== size.h)) throw issue("IPC 共享 Cel 的尺寸不一致。", "Linked cels must have the same dimensions.");
  buffers.set(id, size);
}

/** The same storage IDs and dimensions drive editor preflight and the PXP1 encoder.
 * Indexed maps, tile images and RGBA cels have separate namespaces. No pixel data is copied. */
export function projectBufferLayout(manifest: WireManifest, maps: MaterialMapsData) {
  const { width, height, layers, frames } = manifest;
  if (manifest.format !== PROJECT_FORMAT || manifest.version !== PROJECT_VERSION
    || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1
    || !Array.isArray(layers) || layers.length < 1 || layers.length > MAX_LAYERS
    || !Array.isArray(frames) || frames.length < 1 || frames.length > MAX_FRAMES) {
    throw issue("IPC 工程版本或尺寸无效。", "Invalid project version, dimensions, layer count or frame count.");
  }
  return measureBuffers(manifest, maps);
}

function measureBuffers(manifest: WireManifest, maps: MaterialMapsData, storedGrids?: TilemapStore) {
  const { width, height, layers, frames } = manifest;
  const materialRefs = MATERIAL_CHANNELS.flatMap((channel) => Object.entries(maps.cels[channel]));
  const tileLayers = new Set(layers.filter((layer) => layer.kind === "tilemap").map((layer) => layer.id));
  const rasterLayers = new Set(layers.filter((layer) => layer.kind === "raster").map((layer) => layer.id));
  const needsCanvasRgba = !tileLayers.size || rasterLayers.size || materialRefs.length
    || maps.normalEnabled || maps.emissionEnabled || maps.specularEnabled;
  if (needsCanvasRgba && (!validSide(width) || !validSide(height))) throw issue("画布宽高须在 1 到 1024 像素之间。", "Raster canvas dimensions must be between 1 and 1024 px.");

  const celSizes = new Map<CelId, Size>();
  const tilemapSizes = new Map<CelId, Size>();
  const tilePixelSizes = new Map<CelId, Size>();
  const tilemapBuffers = new Map<CelId, TilemapBuffer>();
  const tilesets = new Map<string, { size: Size; indices: Set<number> }>();
  for (const { id, tileW, tileH, tiles } of manifest.tilesets ?? []) {
    if (!id || tilesets.has(id) || !validSide(tileW) || !validSide(tileH)) throw issue("IPC 瓦片集 ID 或瓦片尺寸无效。", "Invalid tileset ID or tile size.");
    const size = { w: tileW, h: tileH };
    const indices = new Set<number>();
    for (const tile of tiles) {
      if (!Number.isInteger(tile.index) || tile.index < 1 || tile.index > 65535 || indices.has(tile.index)) {
        throw issue("IPC 瓦片索引无效。", "Invalid tile index.");
      }
      indices.add(tile.index);
      addBuffer(tilePixelSizes, tile.celId, size);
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
    if (!tileset) throw issue("IPC 瓦片地图图层必须关联现有瓦片集。", "Tilemap layers must reference an existing tileset.");
    const size = { w: Math.ceil(width / tileset.size.w), h: Math.ceil(height / tileset.size.h) };
    if (size.w > MAX_TILEMAP_SIDE || size.h > MAX_TILEMAP_SIDE) throw issue("瓦片地图网格宽高最多为 256 格。", "Tilemaps support up to 256 cells per side.");
    tileGrids.set(layer.id, { size, indices: tileset.indices });
  }

  const canvas = { w: width, h: height };
  for (const frame of frames) {
    if (frame.marker !== undefined && (typeof frame.marker !== "string" || frame.marker.length > 160)) {
      throw issue("帧标记备注最多为 160 个字符。", "Frame markers support up to 160 characters.");
    }
    for (const [layer, id] of Object.entries(frame.cels)) {
      const grid = tileGrids.get(layer);
      if (grid) {
        addBuffer(tilemapSizes, id, grid.size);
        let buffer = tilemapBuffers.get(id);
        if (!buffer) {
          buffer = { size: grid.size, tileIndices: new Set() };
          tilemapBuffers.set(id, buffer);
        }
        buffer.tileIndices.add(grid.indices);
      } else if (rasterLayers.has(layer)) {
        addBuffer(celSizes, id, canvas);
      } else if (tileLayers.has(layer) && storedGrids?.has(id)) {
        unbound.add(id);
      } else {
        throw issue("IPC Cel 必须关联现有的光栅图层或瓦片地图图层。", "Cels must reference an existing raster or tilemap layer.");
      }
    }
  }
  const frameIds = new Set(frames.map((frame) => frame.id));
  for (const [frameId, id] of materialRefs) {
    if (!frameIds.has(frameId)) throw issue("IPC 材质 Cel 关联了不存在的帧。", "Material cel references a missing frame.");
    addBuffer(celSizes, id, canvas);
  }
  const brushes = manifest.customBrushes ?? [];
  if (brushes.length > MAX_CUSTOM_BRUSHES) throw issue("工程最多包含 16 个自定义笔刷。", "A project can contain up to 16 custom brushes.");
  for (const { w, h, celId } of brushes) {
    if (!validSide(w) || !validSide(h)) throw issue("IPC 自定义笔刷尺寸无效。", "Stamp dimensions must be between 1 and 1024 px.");
    addBuffer(celSizes, celId, { w, h });
  }
  let pixels = 0;
  for (const id of unbound) if (!tilemapSizes.has(id)) pixels += storedGrids!.get(id)!.length;
  for (const sizes of [celSizes, tilemapSizes, tilePixelSizes]) {
    for (const { w, h } of sizes.values()) pixels += w * h;
  }
  return { celSizes, tilemapSizes, tilePixelSizes, tilemapBuffers, pixels };
}

/** Accepts a prospective manifest, including before allocating any new buffers. */
export function projectPixelCount(doc: ProjectManifest & { tilemapStore?: TilemapStore }): number {
  return measureBuffers(doc, getMaterialMaps(doc), doc.tilemapStore).pixels;
}

export function projectPixelError(pixels: number): string {
  if (pixels <= MAX_UNIQUE_CEL_PIXELS) return "";
  const count = pixels.toLocaleString(), limit = MAX_UNIQUE_CEL_PIXELS.toLocaleString();
  return getLocale() === "en-US"
    ? `Project needs ${count} pixels including materials, brushes and tiles. Limit ${limit}.`
    : `工程共需 ${count} 像素（含材质、笔刷及瓦片），超过 ${limit} 像素上限。`;
}

export function assertPixelCount(pixels: number) {
  const error = projectPixelError(pixels);
  if (error) throw new RangeError(error);
}

/** Use a positive increment only for new storage IDs not yet present on the proposed manifest. */
export function assertPixelCapacity(doc: ProjectManifest, additionalPixels = 0) {
  assertPixelCount(projectPixelCount(doc) + additionalPixels);
}

export function projectWireManifest(doc: PixelDocument) {
  const { celStore, tilemapStore, tilePixelStore, normalMap, ...fields } = doc;
  return { ...fields, materialMaps: getMaterialMaps(doc) };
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
  const manifest = projectWireManifest(doc);
  const { layers, frames, tilesets } = manifest;
  manifest.layers = [];
  manifest.frames = [];
  if (tilesets) manifest.tilesets = [];
  return jsonBytes({ manifest, destination, diskVersion }) + arrayContentBytes(layers) + arrayContentBytes(frames)
    + (tilesets ? arrayContentBytes(tilesets) : 0);
}

type SaveTarget = { id?: string; path?: string | null; diskVersion?: string; doc?: PixelDocument };

const EMPTY_ENVELOPE_BYTES = jsonBytes({ manifest: null });
function envelopeBytes(destination?: string, diskVersion?: string) {
  return jsonBytes({ manifest: null, destination, diskVersion }) - EMPTY_ENVELOPE_BYTES;
}

export function assertProjectHeaderBudget(doc: PixelDocument, target: SaveTarget = {}) {
  const bytes = projectHeaderBytes(doc);
  const extra = Math.max(envelopeBytes(target.path ?? undefined, target.diskVersion), envelopeBytes(target.id));
  // Keep 4 KiB for Save As, disk version and active frame/layer changes. Near-limit
  // files already on disk may still shrink or edit pixels without growing the header.
  if (bytes + extra > MAX_MANIFEST_BYTES
    || (bytes + 4096 > MAX_MANIFEST_BYTES && (!target.doc || bytes > projectHeaderBytes(target.doc)))) {
    throw issue("工程描述接近或超过 16 MiB 上限，未应用更改。请减少内嵌参考图或其他工程数据。",
      "The project header is near or above the 16 MiB limit. Changes were not applied. Reduce embedded references or other project data.");
  }
}

/** Check the entire proposed edit before recording history or publishing preview data. */
export function assertProjectBudget(doc: PixelDocument, target: SaveTarget = {}) {
  const layout = projectBufferLayout(doc, getMaterialMaps(doc));
  assertPixelCount(layout.pixels);
  for (const [sizes, store] of [
    [layout.celSizes, doc.celStore], [layout.tilemapSizes, doc.tilemapStore], [layout.tilePixelSizes, doc.tilePixelStore],
  ] as const) {
    for (const [id, size] of sizes) {
      if (store?.get(id)?.byteLength !== size.w * size.h * 4) {
        throw issue("工程像素数据缺失或尺寸不符。", "Missing or incorrectly sized project pixel data.");
      }
    }
  }
  assertProjectHeaderBudget(doc, target);
}
