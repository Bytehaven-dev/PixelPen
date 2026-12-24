
import { getMaterialMaps, MATERIAL_CHANNELS, MAX_FRAMES, MAX_UNIQUE_CEL_PIXELS, withMaterialMaps } from "../types";
import type { AnimationTag, CelId, Frame, FrameId, LayerId, MetadataBox, PixelDocument, Pixels, TilemapStore } from "../types";
import { checkPixels } from "../drawing/pixels";
import { isLayerEffectivelyLocked } from "../layers/tree";
import { normalizeDurationMs } from "./playback";

type IndexRange = [from: number, to: number];
type FrameOrigins = readonly (number | null)[];
type NewCels = ReadonlyMap<CelId, Pixels | null>;
type MaterialFields = Partial<Pick<PixelDocument, "normalMap" | "materialMaps">>;
export type CelAddress = { layerId: LayerId; frameIndex: number };
export type RasterCelWrite = CelAddress & { pixels: Pixels | null };
type CelEdit = CelAddress & { celId: CelId | null };
type RelativeCel = { layerOffset: number; frameOffset: number; celId: CelId | null };
export type CelClipboard = {
  width: number;
  height: number;
  cells: readonly RelativeCel[];
  pixels: ReadonlyMap<CelId, Pixels>;
};

function idAllocator(ids: Iterable<string>, prefix: string): () => string {
  const taken = new Set(ids);
  let index = taken.size + 1;
  return () => {
    let id: string;
    do id = prefix + "_" + index++; while (taken.has(id));
    taken.add(id);
    return id;
  };
}

function validFrame(doc: PixelDocument, index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < doc.frames.length;
}

export function getCelId(frame: Frame, layerId: LayerId): CelId | null {
  return Object.hasOwn(frame.cels, layerId) ? frame.cels[layerId] : null;
}

type ReferenceSource = Pick<PixelDocument, "frames" | "normalMap" | "materialMaps" | "customBrushes">
  & Partial<Pick<PixelDocument, "layers">>;

/** Raster, material and brush IDs share the RGBA store. Indexed tilemaps have their own store. */
export function countCelReferences(doc: ReferenceSource): Map<CelId, number> {
  const counts = new Map<CelId, number>();
  const count = (id: CelId) => counts.set(id, (counts.get(id) ?? 0) + 1);
  const tileLayers = new Set(doc.layers?.filter(({ kind }) => kind === "tilemap").map(({ id }) => id));
  for (const frame of doc.frames) {
    for (const [layer, id] of Object.entries(frame.cels)) if (!tileLayers.has(layer)) count(id);
  }
  const maps = getMaterialMaps(doc);
  for (const channel of MATERIAL_CHANNELS) Object.values(maps.cels[channel]).forEach(count);
  for (const brush of doc.customBrushes ?? []) count(brush.celId);
  return counts;
}

function commitFrames(
  doc: PixelDocument, next: PixelDocument, newCels: NewCels = new Map(), newTilemaps?: TilemapStore,
): PixelDocument {
  const used = countCelReferences(next);
  const brushAreas = new Map(next.customBrushes?.map(({ celId, w, h }) => [celId, w * h]));
  let area = 0;
  for (const id of used.keys()) area += brushAreas.get(id) ?? doc.width * doc.height;
  const tileAreas = new Map<CelId, number>();
  for (const { tileW, tileH, tiles } of next.tilesets ?? []) {
    for (const tile of tiles) tileAreas.set(tile.celId, tileW * tileH);
  }
  for (const size of tileAreas.values()) area += size;

  let tilemapStore = next.tilemapStore;
  if (tilemapStore || newTilemaps) {
    const tileLayers = next.layers.filter(({ kind }) => kind === "tilemap");
    const tilemaps: TilemapStore = new Map();
    for (const frame of next.frames) {
      for (const layer of tileLayers) {
        const id = getCelId(frame, layer.id);
        if (!id || tilemaps.has(id)) continue;
        const cells = tilemapStore?.get(id) ?? newTilemaps?.get(id);
        if (cells) {
          tilemaps.set(id, cells);
          area += cells.length;
        }
      }
    }
    if (newTilemaps?.size || tilemaps.size !== tilemapStore?.size) tilemapStore = tilemaps;
  }
  if (area > MAX_UNIQUE_CEL_PIXELS) return doc;
  if (tilemapStore !== next.tilemapStore) next = { ...next, tilemapStore };
  if (!newCels.size && [...doc.celStore.keys()].every((id) => used.has(id))) return next;
  const celStore = new Map<CelId, Pixels>();
  for (const id of used.keys()) {
    const existing = doc.celStore.get(id);
    if (existing) {
      celStore.set(id, existing);
    } else if (newCels.has(id)) {
      const source = newCels.get(id);
      celStore.set(id, source ? source.slice() : new Uint8ClampedArray(doc.width * doc.height * 4));
    }
  }
  return { ...next, celStore };
}

/** Blank inserts inherit strictly inside a span; duplicates inherit from the source. */
function mappedRanges(order: FrameOrigins, from: number, to: number): IndexRange[] {
  const ranges: IndexRange[] = [];
  order.forEach((origin, nextIndex) => {
    const contained = origin === null ? from < nextIndex && nextIndex <= to : from <= origin && origin <= to;
    if (!contained) return;
    const last = ranges[ranges.length - 1];
    if (last && last[1] === nextIndex - 1) last[1] = nextIndex;
    else ranges.push([nextIndex, nextIndex]);
  });
  return ranges;
}

function remapFrameKeys<T>(entries: Record<number, T>, origins: FrameOrigins): Record<number, T> {
  const moved = Object.fromEntries(origins.flatMap((origin, index) =>
    origin !== null && Object.hasOwn(entries, origin) ? [[index, entries[origin]]] : []));
  return Object.keys(moved).length === Object.keys(entries).length
    && Object.entries(moved).every(([index, value]) => entries[Number(index)] === value) ? entries : moved;
}

function editMaterialCels(
  doc: PixelDocument, edit: (cels: Record<FrameId, CelId>) => Record<FrameId, CelId>,
): MaterialFields {
  const maps = getMaterialMaps(doc);
  const cels = { ...maps.cels };
  for (const channel of MATERIAL_CHANNELS) cels[channel] = edit(cels[channel]);
  if (MATERIAL_CHANNELS.every((channel) => cels[channel] === maps.cels[channel])) return {};
  return doc.materialMaps
    ? withMaterialMaps({}, { ...maps, cels })
    : { normalMap: { ...doc.normalMap, cels: cels.normal } };
}

function replaceFrameOrder(
  doc: PixelDocument, frames: Frame[], origins: FrameOrigins, activeFrame: number,
  materials: MaterialFields = {}, additions?: NewCels, tilemaps?: TilemapStore,
): PixelDocument {
  const tags = doc.tags.flatMap((tag) => {
    const ranges = mappedRanges(origins, tag.from, tag.to);
    if (!ranges.length) return [];
    const from = ranges[0][0];
    const to = ranges[ranges.length - 1][1];
    return [from === tag.from && to === tag.to ? tag : { ...tag, from, to }];
  });
  const { metadata } = doc;
  const boxId = idAllocator([...metadata.boxes, ...metadata.sockets].map(({ id }) => id), "box_timeline");
  const boxes = metadata.boxes.flatMap((box) => mappedRanges(origins, box.fromFrame, box.toFrame)
    .map(([fromFrame, toFrame], index): MetadataBox => {
      if (index === 0 && fromFrame === box.fromFrame && toFrame === box.toFrame) return box;
      return { ...box, fromFrame, toFrame, id: index === 0 ? box.id : boxId() };
    }));
  const sockets = metadata.sockets.map((socket) => {
    const keyframes = remapFrameKeys(socket.keyframes, origins);
    return keyframes === socket.keyframes ? socket : { ...socket, keyframes };
  });
  const framePivots = metadata.framePivots && remapFrameKeys(metadata.framePivots, origins);

  const sameItems = <T,>(left: readonly T[], right: readonly T[]) =>
    left.length === right.length && left.every((item, index) => right[index] === item);
  return commitFrames(doc, {
    ...doc, ...materials, frames, activeFrame, tags: sameItems(doc.tags, tags) ? doc.tags : tags,
    metadata: sameItems(metadata.boxes, boxes) && sameItems(metadata.sockets, sockets) && framePivots === metadata.framePivots
      ? metadata : { ...metadata, boxes, sockets, ...(framePivots && { framePivots }) },
  }, additions, tilemaps);
}

export function insertFrame(doc: PixelDocument, at = doc.activeFrame + 1): PixelDocument {
  if (!Number.isInteger(at) || at < 0 || at > doc.frames.length || doc.frames.length >= MAX_FRAMES) return doc;
  const id = idAllocator(doc.frames.map((frame) => frame.id), "frm_timeline")();
  const frames = doc.frames.slice();
  const origins: (number | null)[] = frames.map((_, index) => index);
  frames.splice(at, 0, { id, durationMs: normalizeDurationMs(1000 / doc.fps), cels: {}, events: [] });
  origins.splice(at, 0, null);
  return replaceFrameOrder(doc, frames, origins, at);
}

/** Duplicates visible and hidden frame content and all material channels. */
export function duplicateFrame(doc: PixelDocument, frameIndex = doc.activeFrame): PixelDocument {
  if (!validFrame(doc, frameIndex) || doc.frames.length >= MAX_FRAMES) return doc;
  const source = doc.frames[frameIndex];
  const id = idAllocator(doc.frames.map((frame) => frame.id), "frm_timeline")();
  const celId = idAllocator(doc.celStore.keys(), "cel_timeline");
  const additions = new Map<CelId, Pixels>();
  const clonedIds = new Map<CelId, CelId>();
  const tileIds = idAllocator(doc.tilemapStore?.keys() ?? [], "tilemap_timeline");
  const tileClones = new Map<CelId, CelId>();
  const tilemaps: TilemapStore = new Map();
  const tileLayers = new Set(doc.layers.filter(({ kind }) => kind === "tilemap").map(({ id }) => id));
  function copyCel(sourceId: CelId): CelId {
    const existing = clonedIds.get(sourceId);
    if (existing) return existing;
    const cloneId = celId();
    additions.set(cloneId, doc.celStore.get(sourceId)!);
    clonedIds.set(sourceId, cloneId);
    return cloneId;
  }
  function copyTilemap(sourceId: CelId): CelId {
    const existing = tileClones.get(sourceId);
    if (existing) return existing;
    const clone = tileIds();
    tileClones.set(sourceId, clone);
    tilemaps.set(clone, doc.tilemapStore!.get(sourceId)!.slice());
    return clone;
  }
  const copy: Frame = {
    ...source, id,
    cels: Object.fromEntries(Object.entries(source.cels).map(([layer, sourceId]) => [
      layer, tileLayers.has(layer) ? copyTilemap(sourceId) : copyCel(sourceId),
    ])),
    events: source.events.map((event) => ({ ...event })),
  };
  const materials = editMaterialCels(doc, (cels) => Object.hasOwn(cels, source.id)
    ? { ...cels, [id]: copyCel(cels[source.id]) } : cels);
  const frames = doc.frames.slice();
  const origins = frames.map((_, index) => index);
  frames.splice(frameIndex + 1, 0, copy);
  origins.splice(frameIndex + 1, 0, frameIndex);
  return replaceFrameOrder(doc, frames, origins, frameIndex + 1, materials, additions, tilemaps);
}

export function deleteFrame(doc: PixelDocument, frameIndex = doc.activeFrame): PixelDocument {
  if (!validFrame(doc, frameIndex) || doc.frames.length < 2) return doc;
  const origins = doc.frames.map((_, index) => index).filter((index) => index !== frameIndex);
  const frames = origins.map((index) => doc.frames[index]);
  const id = doc.frames[frameIndex].id;
  const materials = editMaterialCels(doc, (cels) => {
    if (!Object.hasOwn(cels, id)) return cels;
    const next = { ...cels };
    delete next[id];
    return next;
  });
  const active = origins.indexOf(doc.activeFrame);
  return replaceFrameOrder(doc, frames, origins, active < 0 ? Math.min(frameIndex, frames.length - 1) : active, materials);
}

/** order[newIndex] is the old frame index. */
export function reorderFrames(doc: PixelDocument, order: readonly number[]): PixelDocument {
  if (order.length !== doc.frames.length || new Set(order).size !== order.length
    || !order.every((index) => validFrame(doc, index)) || order.every((index, position) => index === position)) return doc;
  return replaceFrameOrder(doc, order.map((index) => doc.frames[index]), order, order.indexOf(doc.activeFrame));
}

export function moveFrame(doc: PixelDocument, from: number, to: number): PixelDocument {
  if (!validFrame(doc, from) || !validFrame(doc, to) || from === to) return doc;
  const order = doc.frames.map((_, index) => index);
  order.splice(from, 1);
  order.splice(to, 0, from);
  return reorderFrames(doc, order);
}

export function reverseFrames(doc: PixelDocument, from = 0, to = doc.frames.length - 1): PixelDocument {
  if (!validFrame(doc, from) || !validFrame(doc, to) || from >= to) return doc;
  const order = doc.frames.map((_, index) => index < from || index > to ? index : to - (index - from));
  return reorderFrames(doc, order);
}

/** Reverses only the specified frame indices in place, leaving unselected intermediate frames untouched. */
export function reverseFrameSelection(doc: PixelDocument, indices: readonly number[]): PixelDocument {
  const sorted = [...new Set(indices.filter((index) => validFrame(doc, index)))].sort((a, b) => a - b);
  if (sorted.length < 2) return doc;
  const order = doc.frames.map((_, index) => index);
  for (let i = 0; i < sorted.length; i++) {
    order[sorted[i]] = sorted[sorted.length - 1 - i];
  }
  return reorderFrames(doc, order);
}

export function setFrameMarker(doc: PixelDocument, index: number, value?: string): PixelDocument {
  const marker = value?.trim();
  const target = doc.frames[index];
  if (!target || marker === target.marker || (marker && marker.length > 160)) return doc;
  const frames = doc.frames.slice();
  const { marker: _previous, ...frame } = target;
  frames[index] = marker === undefined ? frame : { ...frame, marker };
  return { ...doc, frames };
}

export function setFrameDurations(doc: PixelDocument, indices: readonly number[], durationMs: number): PixelDocument {
  if (!Number.isFinite(durationMs)) return doc;
  const value = normalizeDurationMs(durationMs);
  const selection = new Set(indices);
  const frames = doc.frames.map((frame, index) =>
    selection.has(index) && frame.durationMs !== value ? { ...frame, durationMs: value } : frame);
  return frames.some((frame, index) => frame !== doc.frames[index]) ? { ...doc, frames } : doc;
}

export function scaleFrameDurations(doc: PixelDocument, indices: readonly number[], factor: number): PixelDocument {
  if (!Number.isFinite(factor) || factor <= 0) return doc;
  const selection = new Set(indices);
  const frames = doc.frames.map((frame, index) => {
    if (!selection.has(index)) return frame;
    const next = normalizeDurationMs(frame.durationMs * factor);
    return next !== frame.durationMs ? { ...frame, durationMs: next } : frame;
  });
  return frames.some((frame, index) => frame !== doc.frames[index]) ? { ...doc, frames } : doc;
}

export function deleteFrames(doc: PixelDocument, indices: readonly number[]): PixelDocument {
  const remove = new Set(indices.filter((index) => validFrame(doc, index)));
  if (!remove.size || doc.frames.length - remove.size < 1) return doc;
  const origins = doc.frames.map((_, index) => index).filter((index) => !remove.has(index));
  const frames = origins.map((index) => doc.frames[index]);
  const removedIds = new Set([...remove].map((index) => doc.frames[index].id));
  const materials = editMaterialCels(doc, (cels) => {
    let changed = false;
    const next = { ...cels };
    for (const id of removedIds) {
      if (Object.hasOwn(next, id)) {
        delete next[id];
        changed = true;
      }
    }
    return changed ? next : cels;
  });
  const active = origins.indexOf(doc.activeFrame);
  const firstRemoved = Math.min(...remove);
  return replaceFrameOrder(doc, frames, origins, active < 0 ? Math.min(firstRemoved, frames.length - 1) : active, materials);
}

export function duplicateFrames(doc: PixelDocument, indices: readonly number[]): PixelDocument {
  const sorted = [...new Set(indices.filter((index) => validFrame(doc, index)))].sort((a, b) => a - b);
  if (!sorted.length || doc.frames.length + sorted.length > MAX_FRAMES) return doc;
  const frameId = idAllocator(doc.frames.map((frame) => frame.id), "frm_timeline");
  const celId = idAllocator(doc.celStore.keys(), "cel_timeline");
  const tileIds = idAllocator(doc.tilemapStore?.keys() ?? [], "tilemap_timeline");
  const additions = new Map<CelId, Pixels>();
  const tilemaps: TilemapStore = new Map();
  const tileLayers = new Set(doc.layers.filter(({ kind }) => kind === "tilemap").map(({ id }) => id));
  const materialCopies = new Map<FrameId, FrameId>();
  const copies: Frame[] = [];

  for (const idx of sorted) {
    const source = doc.frames[idx];
    const id = frameId();
    materialCopies.set(source.id, id);
    const clonedIds = new Map<CelId, CelId>();
    const tileClones = new Map<CelId, CelId>();
    const copyCel = (sourceId: CelId): CelId => {
      const existing = clonedIds.get(sourceId);
      if (existing) return existing;
      const cloneId = celId();
      additions.set(cloneId, doc.celStore.get(sourceId)!);
      clonedIds.set(sourceId, cloneId);
      return cloneId;
    };
    const copyTilemap = (sourceId: CelId): CelId => {
      const existing = tileClones.get(sourceId);
      if (existing) return existing;
      const clone = tileIds();
      tileClones.set(sourceId, clone);
      tilemaps.set(clone, doc.tilemapStore!.get(sourceId)!.slice());
      return clone;
    };
    copies.push({
      ...source,
      id,
      cels: Object.fromEntries(Object.entries(source.cels).map(([layer, sourceId]) => [
        layer, tileLayers.has(layer) ? copyTilemap(sourceId) : copyCel(sourceId),
      ])),
      events: source.events.map((event) => ({ ...event })),
    });
  }

  const materials = editMaterialCels(doc, (cels) => {
    let changed = false;
    const next = { ...cels };
    for (const [srcFrameId, dstFrameId] of materialCopies) {
      if (Object.hasOwn(cels, srcFrameId)) {
        const cloneId = celId();
        additions.set(cloneId, doc.celStore.get(cels[srcFrameId])!);
        next[dstFrameId] = cloneId;
        changed = true;
      }
    }
    return changed ? next : cels;
  });

  const insertAt = sorted[sorted.length - 1] + 1;
  const frames = doc.frames.slice();
  const origins = frames.map((_, index) => index);
  frames.splice(insertAt, 0, ...copies);
  origins.splice(insertAt, 0, ...sorted);
  return replaceFrameOrder(doc, frames, origins, insertAt, materials, additions, tilemaps);
}

export type TweenEasing = "linear" | "easeInOut";

/**
 * Generates integer-snapped position tween frames along `[fromFrame, toFrame]` for a raster layer,
 * starting from the pixel buffer on `fromFrame` and smoothly translating by `(dx, dy)` pixels.
 */
export function tweenLayerPosition(
  doc: PixelDocument,
  layerId: LayerId,
  fromFrame: number,
  toFrame: number,
  dx: number,
  dy: number,
  ease: TweenEasing = "linear",
): PixelDocument {
  if (!validFrame(doc, fromFrame) || !validFrame(doc, toFrame) || fromFrame >= toFrame) return doc;
  const layerIndex = doc.layers.findIndex(({ id }) => id === layerId);
  if (layerIndex < 0 || doc.layers[layerIndex].kind !== "raster" || isLayerEffectivelyLocked(doc.layers, layerIndex)) {
    return doc;
  }
  const srcCelId = getCelId(doc.frames[fromFrame], layerId);
  if (!srcCelId) return doc;
  const srcPixels = doc.celStore.get(srcCelId);
  if (!srcPixels) return doc;

  const { width, height } = doc;
  const steps = toFrame - fromFrame;
  const writes: RasterCelWrite[] = [];

  for (let frameIndex = fromFrame + 1; frameIndex <= toFrame; frameIndex++) {
    const u = (frameIndex - fromFrame) / steps;
    const t = ease === "easeInOut" ? u * u * (3 - 2 * u) : u;
    const ox = Math.round(dx * t);
    const oy = Math.round(dy * t);
    const out = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      const sy = y - oy;
      if (sy < 0 || sy >= height) continue;
      for (let x = 0; x < width; x++) {
        const sx = x - ox;
        if (sx < 0 || sx >= width) continue;
        const si = (sy * width + sx) * 4;
        if (srcPixels[si + 3] === 0) continue;
        const di = (y * width + x) * 4;
        out[di] = srcPixels[si];
        out[di + 1] = srcPixels[si + 1];
        out[di + 2] = srcPixels[si + 2];
        out[di + 3] = srcPixels[si + 3];
      }
    }
    writes.push({ layerId, frameIndex, pixels: out });
  }
  return writeRasterCels(doc, writes);
}

export function setTimelineFps(doc: PixelDocument, fps: number): PixelDocument {
  return Number.isInteger(fps) && fps >= 1 && fps <= 0xffff_ffff && fps !== doc.fps ? { ...doc, fps } : doc;
}

export type TagDraft = Omit<AnimationTag, "id"> & { id?: string };

export function saveTag(doc: PixelDocument, draft: TagDraft): PixelDocument {
  const name = draft.name.trim();
  if (!name || !validFrame(doc, draft.from) || !validFrame(doc, draft.to) || draft.from > draft.to) return doc;
  if (draft.id !== undefined) {
    if (!doc.tags.some(({ id }) => id === draft.id)) return doc;
    const tags = doc.tags.map((tag) => tag.id === draft.id ? { ...tag, ...draft, id: tag.id, name } : tag);
    return { ...doc, tags };
  }
  const id = idAllocator(doc.tags.map((tag) => tag.id), "tag_timeline")();
  return { ...doc, tags: [...doc.tags, { ...draft, id, name }] };
}

export function removeTag(doc: PixelDocument, id: string): PixelDocument {
  const tags = doc.tags.filter((tag) => tag.id !== id);
  return tags.length === doc.tags.length ? doc : { ...doc, tags };
}

function applyCelEdits(doc: PixelDocument, edits: readonly CelEdit[], additions?: NewCels): PixelDocument {
  const changed = new Map<number, Frame["cels"]>();
  for (const { layerId, frameIndex, celId } of edits) {
    const frame = doc.frames[frameIndex];
    let cels = changed.get(frameIndex);
    if (!cels) {
      if (getCelId(frame, layerId) === celId) continue;
      cels = Object.assign(Object.create(null) as Frame["cels"], frame.cels);
      changed.set(frameIndex, cels);
    }
    if (celId === null) delete cels[layerId];
    else cels[layerId] = celId;
  }
  if (!changed.size) return doc;
  const frames = doc.frames.map((frame, index) => {
    const cels = changed.get(index);
    if (!cels) return frame;
    const entries = Object.entries(cels);
    return entries.length === Object.keys(frame.cels).length
      && entries.every(([layerId, id]) => getCelId(frame, layerId) === id) ? frame : { ...frame, cels };
  });
  return frames.every((frame, index) => frame === doc.frames[index]) ? doc : commitFrames(doc, { ...doc, frames }, additions);
}

/** Replace addressed raster cels atomically. A shared source Cel remains intact in the other frames. */
export function writeRasterCels(doc: PixelDocument, writes: readonly RasterCelWrite[]): PixelDocument {
  if (!writes.length) return doc;
  const indices = new Map(doc.layers.map(({ id }, index) => [id, index]));
  const allocate = idAllocator(doc.celStore.keys(), "cel_timeline");
  const additions = new Map<CelId, Pixels>();
  const edits: CelEdit[] = [];
  for (const { layerId, frameIndex, pixels } of writes) {
    const index = indices.get(layerId);
    if (index === undefined || doc.layers[index].kind !== "raster" || !validFrame(doc, frameIndex)
      || isLayerEffectivelyLocked(doc.layers, index)) return doc;
    const original = getCelId(doc.frames[frameIndex], layerId);
    if (original ? doc.celStore.get(original) === pixels : pixels === null) continue;
    const celId = pixels === null ? null : allocate();
    if (pixels && celId) {
      checkPixels(pixels, doc.width, doc.height);
      additions.set(celId, pixels);
    }
    edits.push({ layerId, frameIndex, celId });
  }
  return applyCelEdits(doc, edits, additions);
}

function rasterSelection(doc: PixelDocument, cells: readonly CelAddress[], write: boolean): CelAddress[] {
  const allowed = new Set(doc.layers.filter((layer) => layer.kind === "raster" && (!write || !layer.locked))
    .map((layer) => layer.id));
  const seen = new Map<LayerId, Set<number>>();
  return cells.filter(({ layerId, frameIndex }) => {
    if (!allowed.has(layerId) || !validFrame(doc, frameIndex)) return false;
    const indices = seen.get(layerId) ?? new Set<number>();
    if (indices.has(frameIndex)) return false;
    indices.add(frameIndex);
    seen.set(layerId, indices);
    return true;
  });
}

export function linkSelectedCels(doc: PixelDocument, cells: readonly CelAddress[]): PixelDocument {
  const rows = new Map<LayerId, CelAddress[]>();
  for (const cell of rasterSelection(doc, cells, true)) {
    const row = rows.get(cell.layerId) ?? [];
    row.push(cell);
    rows.set(cell.layerId, row);
  }
  const allocate = idAllocator(doc.celStore.keys(), "cel_timeline");
  const additions = new Map<CelId, null>();
  const edits: CelEdit[] = [];
  for (const row of rows.values()) {
    if (row.length < 2) continue;
    let source = row.map(({ frameIndex, layerId }) => getCelId(doc.frames[frameIndex], layerId))
      .find((id) => id !== null);
    if (!source) {
      source = allocate();
      additions.set(source, null);
    }
    for (const cell of row) edits.push({ ...cell, celId: source });
  }
  return applyCelEdits(doc, edits, additions);
}

/** The first occupied cell supplies pixels. Two or more empty cells share a new transparent buffer. */
export function linkCels(doc: PixelDocument, layerId: LayerId, frameIndices: readonly number[]): PixelDocument {
  return linkSelectedCels(doc, frameIndices.map((frameIndex) => ({ layerId, frameIndex })));
}

export function unlinkSelectedCels(doc: PixelDocument, cells: readonly CelAddress[]): PixelDocument {
  const references = countCelReferences(doc);
  const allocate = idAllocator(doc.celStore.keys(), "cel_timeline");
  const additions = new Map<CelId, Pixels>();
  const edits: CelEdit[] = [];
  for (const cell of rasterSelection(doc, cells, true)) {
    const id = getCelId(doc.frames[cell.frameIndex], cell.layerId);
    if (!id || (references.get(id) ?? 0) < 2) continue;
    const clone = allocate();
    additions.set(clone, doc.celStore.get(id)!);
    edits.push({ ...cell, celId: clone });
  }
  return applyCelEdits(doc, edits, additions);
}

export function unlinkCel(doc: PixelDocument, layerId: LayerId, frameIndex: number): PixelDocument {
  return unlinkSelectedCels(doc, [{ layerId, frameIndex }]);
}

export function clearCels(doc: PixelDocument, cells: readonly CelAddress[]): PixelDocument {
  return applyCelEdits(doc, rasterSelection(doc, cells, true).map((cell) => ({ ...cell, celId: null })));
}

export function copyCels(doc: PixelDocument, cells: readonly CelAddress[]): CelClipboard | null {
  const selection = rasterSelection(doc, cells, false);
  if (!selection.length) return null;
  const layerIndices = new Map(doc.layers.map(({ id }, index) => [id, index]));
  const firstLayer = Math.min(...selection.map(({ layerId }) => layerIndices.get(layerId)!));
  const firstFrame = Math.min(...selection.map(({ frameIndex }) => frameIndex));
  const pixels = new Map<CelId, Pixels>();
  const relative = selection.map(({ layerId, frameIndex }): RelativeCel => {
    const celId = getCelId(doc.frames[frameIndex], layerId);
    if (celId) pixels.set(celId, doc.celStore.get(celId)!);
    return { layerOffset: layerIndices.get(layerId)! - firstLayer, frameOffset: frameIndex - firstFrame, celId };
  });
  return { width: doc.width, height: doc.height, cells: relative, pixels };
}

function placeCels(doc: PixelDocument, clipboard: CelClipboard, target: CelAddress): CelEdit[] | null {
  if (clipboard.width !== doc.width || clipboard.height !== doc.height) return null;
  const firstLayer = doc.layers.findIndex(({ id }) => id === target.layerId);
  if (firstLayer < 0 || !validFrame(doc, target.frameIndex)) return null;
  const edits: CelEdit[] = [];
  for (const cell of clipboard.cells) {
    const layer = doc.layers[firstLayer + cell.layerOffset];
    const frameIndex = target.frameIndex + cell.frameOffset;
    if (!layer || layer.kind !== "raster" || layer.locked || !validFrame(doc, frameIndex)) return null;
    edits.push({ layerId: layer.id, frameIndex, celId: cell.celId });
  }
  return edits;
}

export function pasteCels(doc: PixelDocument, clipboard: CelClipboard, target: CelAddress): PixelDocument {
  const edits = placeCels(doc, clipboard, target);
  if (!edits) return doc;
  const allocate = idAllocator(doc.celStore.keys(), "cel_timeline");
  const copied = new Map<CelId, CelId>();
  const additions = new Map<CelId, Pixels>();
  for (const [original, pixels] of clipboard.pixels) {
    const id = allocate();
    copied.set(original, id);
    additions.set(id, pixels);
  }
  return applyCelEdits(doc, edits.map((edit) => ({ ...edit, celId: edit.celId && copied.get(edit.celId)! })), additions);
}

export function moveCels(doc: PixelDocument, cells: readonly CelAddress[], target: CelAddress): PixelDocument {
  const source = rasterSelection(doc, cells, true);
  if (source.length !== rasterSelection(doc, cells, false).length) return doc;
  const clipboard = copyCels(doc, source);
  const destination = clipboard && placeCels(doc, clipboard, target);
  if (!destination) return doc;
  return applyCelEdits(doc, [
    ...source.map((cell) => ({ ...cell, celId: null })), ...destination,
  ]);
}

export type GroundAlignMode = "bottom" | "pivot" | "pivotCenter";

/**
 * Aligns selected frames so every frame's non-transparent sprite silhouette snaps by integer pixels
 * onto a unified ground baseline ("bottom" = lowest bottom pixel across selected frames, "pivot" =
 * document pivot Y baseline, "pivotCenter" = ground Y + horizontal center on pivot X).
 */
export function alignFramesToGround(
  doc: PixelDocument,
  frameIndices: readonly number[],
  mode: GroundAlignMode = "bottom",
): PixelDocument {
  const uniqueFrames = [...new Set(frameIndices)]
    .filter((index) => validFrame(doc, index))
    .sort((a, b) => a - b);
  if (!uniqueFrames.length) return doc;

  const editableLayers = doc.layers.filter(
    (layer, index) => layer.kind === "raster" && !isLayerEffectivelyLocked(doc.layers, index),
  );
  if (!editableLayers.length) return doc;

  const visibleLayerIds = new Set(editableLayers.filter((l) => l.visible).map((l) => l.id));
  const measureLayers = visibleLayerIds.size
    ? editableLayers.filter((l) => visibleLayerIds.has(l.id))
    : editableLayers;

  const { width, height } = doc;
  const frameBounds = new Map<number, { minX: number; maxX: number; maxY: number }>();

  for (const frameIndex of uniqueFrames) {
    const frame = doc.frames[frameIndex];
    let minX = width;
    let maxX = -1;
    let maxY = -1;
    for (const layer of measureLayers) {
      const celId = getCelId(frame, layer.id);
      const buf = celId ? doc.celStore.get(celId) : undefined;
      if (!buf) continue;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (buf[(y * width + x) * 4 + 3] > 0) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
        }
      }
    }
    if (maxY >= 0) frameBounds.set(frameIndex, { minX, maxX, maxY });
  }

  if (!frameBounds.size) return doc;

  const pivot = doc.metadata.pivot;
  const pivotX = Math.round(pivot.normalized ? pivot.x * width : pivot.x);
  const pivotY = Math.max(0, Math.min(height - 1, Math.round((pivot.normalized ? pivot.y * height : pivot.y) - 1)));
  const lowestBottom = Math.max(...[...frameBounds.values()].map((b) => b.maxY));
  const targetBottom = mode === "bottom" ? lowestBottom : pivotY;

  const writes: RasterCelWrite[] = [];
  for (const frameIndex of uniqueFrames) {
    const bounds = frameBounds.get(frameIndex);
    if (!bounds) continue;
    const dy = targetBottom - bounds.maxY;
    const dx = mode === "pivotCenter" ? pivotX - Math.round((bounds.minX + bounds.maxX) / 2) : 0;
    if (dx === 0 && dy === 0) continue;

    const frame = doc.frames[frameIndex];
    for (const layer of editableLayers) {
      const celId = getCelId(frame, layer.id);
      const src = celId ? doc.celStore.get(celId) : undefined;
      if (!src) continue;
      const dst = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let x = 0; x < width; x++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const s = (y * width + x) * 4;
          if (src[s + 3] === 0) continue;
          const d = (ny * width + nx) * 4;
          dst[d] = src[s];
          dst[d + 1] = src[s + 1];
          dst[d + 2] = src[s + 2];
          dst[d + 3] = src[s + 3];
        }
      }
      writes.push({ frameIndex, layerId: layer.id, pixels: dst });
    }
  }

  return writes.length ? writeRasterCels(doc, writes) : doc;
}
