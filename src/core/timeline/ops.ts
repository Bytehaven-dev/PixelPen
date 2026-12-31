
import { getMaterialMaps, MATERIAL_CHANNELS, MAX_FRAMES, MAX_UNIQUE_CEL_PIXELS, withMaterialMaps } from "../types";
import { recordDiagnostic } from "../diagnostics";
import type { AnimationTag, CelId, Frame, FrameId, FrameOrder, Layer, LayerId, MetadataBox, PixelDocument, Pixels, Rect, SocketKeyframe, TilemapStore } from "../types";
import { withFrameOrder } from "../layers/frameOrder";
import { BoundsAccumulator } from "../drawing/geometry";
import { checkPixels, samePixelBuffer, translateRaster, visibleBounds } from "../drawing/pixels";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible, isLayerProtected } from "../layers/tree";
import { getEffectivePivot, getPivotInPixels } from "../metadata/index";
import { projectPixelCount } from "../projectBudget";
import { materialRasterChannel } from "../selection/rasterTargets";
import { MAX_DEFAULT_FPS, MIN_FRAME_MS, normalizeDurationMs } from "./playback";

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
  let tilemapStore = next.tilemapStore;
  if (tilemapStore || newTilemaps?.size) {
    const tileLayers = next.layers.filter(({ kind }) => kind === "tilemap");
    const tilemaps: TilemapStore = new Map();
    for (const frame of next.frames) {
      for (const layer of tileLayers) {
        const id = getCelId(frame, layer.id);
        if (!id || tilemaps.has(id)) continue;
        const cells = tilemapStore?.get(id) ?? newTilemaps?.get(id);
        if (cells) tilemaps.set(id, cells);
      }
    }
    if (newTilemaps?.size || tilemaps.size !== tilemapStore?.size) tilemapStore = tilemaps;
  }
  if (projectPixelCount({ ...next, tilemapStore }) > MAX_UNIQUE_CEL_PIXELS) {
    recordDiagnostic("timeline.budget", "Frame edit exceeded MAX_UNIQUE_CEL_PIXELS.");
    return doc;
  }
  if (tilemapStore && tilemapStore !== next.tilemapStore) {
    // The plan borrows source grids until every referenced buffer fits the project budget.
    if (newTilemaps) {
      for (const [id, source] of newTilemaps) {
        if (tilemapStore.has(id)) tilemapStore.set(id, source.slice());
      }
    }
    next = { ...next, tilemapStore };
  }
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
  const metadata = retainTagPlays(doc.metadata, tags);
  const boxId = idAllocator([...metadata.boxes, ...metadata.sockets].map(({ id }) => id), "box_timeline");
  const boxes = metadata.boxes.flatMap((box) => mappedRanges(origins, box.fromFrame, box.toFrame)
    .map(([fromFrame, toFrame], index): MetadataBox => {
      if (index === 0 && fromFrame === box.fromFrame && toFrame === box.toFrame) return box;
      return { ...box, fromFrame, toFrame, id: index === 0 ? box.id : boxId() };
    }));
  const hasCopies = frames.length > doc.frames.length
    && origins.some((origin, i) => origin !== null && doc.frames[origin].id !== frames[i].id);
  const sockets = metadata.sockets.map((socket) => {
    let keyframes = remapFrameKeys(socket.keyframes, origins);
    if (hasCopies) {
      // An unkeyed duplicate can follow a different pose, especially in a sparse selection.
      let held: SocketKeyframe | undefined;
      const poses = doc.frames.map((_, i) => held = socket.keyframes[i] ?? held);
      let previous: SocketKeyframe | undefined;
      for (const [i, origin] of origins.entries()) {
        if (keyframes[i]) { previous = keyframes[i]; continue; }
        if (origin === null || doc.frames[origin].id === frames[i].id) continue;
        const pose = poses[origin];
        if (!pose || (pose.x === previous?.x && pose.y === previous.y && pose.angle === previous.angle)) continue;
        if (keyframes === socket.keyframes) keyframes = { ...keyframes };
        keyframes[i] = { ...pose };
        previous = pose;
      }
    }
    return keyframes === socket.keyframes ? socket : { ...socket, keyframes };
  });
  const framePivots = metadata.framePivots && remapFrameKeys(metadata.framePivots, origins);
  function remapOrders<T extends { frameOrder?: FrameOrder }>(items: T[]): T[] {
    let result = items;
    for (const [index, item] of items.entries()) {
      if (!item.frameOrder) continue;
      const next = withFrameOrder(item, remapFrameKeys(item.frameOrder, origins));
      if (next === item) continue;
      if (result === items) result = items.slice();
      result[index] = next;
    }
    return result;
  }
  const socketAttachments = metadata.socketAttachments && remapOrders(metadata.socketAttachments);

  const sameItems = <T,>(left: readonly T[], right: readonly T[]) =>
    left.length === right.length && left.every((item, index) => right[index] === item);
  return commitFrames(doc, {
    ...doc, ...materials, layers: remapOrders(doc.layers), frames, activeFrame, tags: sameItems(doc.tags, tags) ? doc.tags : tags,
    metadata: sameItems(metadata.boxes, boxes) && sameItems(metadata.sockets, sockets) && framePivots === metadata.framePivots
      && socketAttachments === metadata.socketAttachments
      ? metadata : { ...metadata, boxes, sockets, ...(framePivots && { framePivots }), ...(socketAttachments && { socketAttachments }) },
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
    tilemaps.set(clone, doc.tilemapStore!.get(sourceId)!);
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

export function planFrameSplit(doc: PixelDocument, index: number): readonly [number, number] | "full" | "short" | "turn" {
  if (doc.frames.length >= MAX_FRAMES) return "full";
  const ms = doc.frames[index]?.durationMs;
  if (!Number.isInteger(ms) || ms < 2 * MIN_FRAME_MS) return "short";
  // Splitting a turnaround would play one half again on the return leg. A
  // one-shot already repeats the start, and a one-frame loop has no return leg.
  for (const tag of doc.tags) {
    if (tag.direction !== "pingpong") continue;
    const loop = tag.loop && doc.metadata.tagPlays?.[tag.id] !== 1;
    if (loop && tag.from === tag.to) continue;
    if (index === tag.to || (loop && index === tag.from)) return "turn";
  }
  return [Math.ceil(ms / 2), Math.floor(ms / 2)];
}

/** Keep the original cel links, marker and events at the start of the exposure.
 * The second half inherits the pose but has independent editable buffers. */
export function splitFrame(doc: PixelDocument, frameIndex = doc.activeFrame): PixelDocument {
  if (!validFrame(doc, frameIndex)) return doc;
  const source = doc.frames[frameIndex];
  const durations = planFrameSplit(doc, frameIndex);
  if (typeof durations === "string") return doc;
  const next = duplicateFrame(doc, frameIndex);
  if (next === doc) return doc;
  const frames = next.frames.slice();
  const { id, cels } = frames[frameIndex + 1];
  frames[frameIndex] = { ...source, durationMs: durations[0] };
  frames[frameIndex + 1] = { id, cels, durationMs: durations[1], events: [] };
  return { ...next, frames };
}

/** A protected layer blocks deleting only the frames where it owns a cel. */
export function createFrameLockCheck({ layers, frames }: Pick<PixelDocument, "layers" | "frames">) {
  const protectedLayers = layers.filter((_, i) => isLayerProtected(layers, i));
  return (index: number) => !!frames[index] && protectedLayers.some(layer => getCelId(frames[index], layer.id) !== null);
}

export function deleteFrame(doc: PixelDocument, frameIndex = doc.activeFrame): PixelDocument {
  return deleteFrames(doc, [frameIndex]);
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
  const frameHasLock = createFrameLockCheck(doc);
  for (const index of remove) if (frameHasLock(index)) return doc;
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
      tilemaps.set(clone, doc.tilemapStore!.get(sourceId)!);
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

/** Changing the default alone preserves any authored timing. Apply an explicit
 * frame list in this same edit, even if the requested FPS already matches. */
export function setTimelineFps(doc: PixelDocument, fps: number, indices?: readonly number[]): PixelDocument {
  if (!Number.isInteger(fps) || fps < 1 || fps > MAX_DEFAULT_FPS) return doc;
  const next = fps === doc.fps ? doc : { ...doc, fps };
  return indices?.length ? setFrameDurations(next, indices, 1000 / fps) : next;
}

export type TagDraft = Omit<AnimationTag, "id"> & { id?: string };

function retainTagPlays(metadata: PixelDocument["metadata"], tags: AnimationTag[]) {
  if (!metadata.tagPlays) return metadata;
  const active = new Set(tags.filter(tag => tag.loop).map(tag => tag.id));
  const entries = Object.entries(metadata.tagPlays);
  const kept = entries.filter(([id]) => active.has(id));
  if (kept.length === entries.length) return metadata;
  return { ...metadata, tagPlays: kept.length ? Object.fromEntries(kept) : undefined };
}

export function saveTag(doc: PixelDocument, draft: TagDraft): PixelDocument {
  const name = draft.name.trim();
  if (!name || !validFrame(doc, draft.from) || !validFrame(doc, draft.to) || draft.from > draft.to) return doc;
  if (draft.id !== undefined) {
    if (!doc.tags.some(({ id }) => id === draft.id)) return doc;
    const tags = doc.tags.map((tag) => tag.id === draft.id ? { ...tag, ...draft, id: tag.id, name } : tag);
    return { ...doc, tags, metadata: retainTagPlays(doc.metadata, tags) };
  }
  const id = idAllocator(doc.tags.map((tag) => tag.id), "tag_timeline")();
  return { ...doc, tags: [...doc.tags, { ...draft, id, name }] };
}

export function removeTag(doc: PixelDocument, id: string): PixelDocument {
  const tags = doc.tags.filter((tag) => tag.id !== id);
  return tags.length === doc.tags.length ? doc : { ...doc, tags, metadata: retainTagPlays(doc.metadata, tags) };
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
      || isLayerProtected(doc.layers, index)) return doc;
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

/** Unlink preserves every pixel. Replacing or removing a cel can change its alpha. */
export function writableCelLayers(layers: PixelDocument["layers"], operation: "shape" | "unlink" = "shape"): ReadonlySet<LayerId> {
  return new Set(layers.filter((layer, index) => layer.kind === "raster"
    && !(operation === "unlink" ? isLayerEffectivelyLocked(layers, index) : isLayerProtected(layers, index)))
    .map(layer => layer.id));
}

function rasterSelection(doc: PixelDocument, cells: readonly CelAddress[], operation: "read" | "shape" | "unlink"): CelAddress[] {
  const allowed = operation === "read" ? new Set(doc.layers.filter(layer => layer.kind === "raster").map(layer => layer.id))
    : writableCelLayers(doc.layers, operation);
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
  for (const cell of rasterSelection(doc, cells, "shape")) {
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
  for (const cell of rasterSelection(doc, cells, "unlink")) {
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
  return applyCelEdits(doc, rasterSelection(doc, cells, "shape").map((cell) => ({ ...cell, celId: null })));
}

export function copyCels(doc: PixelDocument, cells: readonly CelAddress[]): CelClipboard | null {
  const selection = rasterSelection(doc, cells, "read");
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
  const writable = writableCelLayers(doc.layers);
  const edits: CelEdit[] = [];
  for (const cell of clipboard.cells) {
    const layer = doc.layers[firstLayer + cell.layerOffset];
    const frameIndex = target.frameIndex + cell.frameOffset;
    if (!layer || !writable.has(layer.id) || !validFrame(doc, frameIndex)) return null;
    edits.push({ layerId: layer.id, frameIndex, celId: cell.celId });
  }
  return edits;
}

export function canPasteCels(doc: PixelDocument, clipboard: CelClipboard, target: CelAddress): boolean {
  return placeCels(doc, clipboard, target) !== null;
}

/** Timeline checks frame and layer identity first. Undo can restore identical pixels in a new buffer. */
export function cutPixelsUnchanged(doc: PixelDocument, clipboard: CelClipboard): boolean {
  if (doc.width !== clipboard.width || doc.height !== clipboard.height) return false;
  for (const [id, pixels] of clipboard.pixels) {
    const current = doc.celStore.get(id);
    if (!current || !pixels || !samePixelBuffer(current, pixels)) return false;
  }
  return true;
}

/** Each source cel can stay linked across frames within one destination channel.
 * Moving within a channel also keeps links to frames outside the selection. */
function transferCels(doc: PixelDocument, clipboard: CelClipboard, destination: CelEdit[], source?: CelAddress[]) {
  const edits: CelEdit[] = source?.map(cell => ({ ...cell, celId: null })) ?? [];
  const allocate = idAllocator(doc.celStore.keys(), "cel_timeline");
  const copied = new Map<string, Map<CelId, CelId>>();
  const additions = new Map<CelId, Pixels>();
  for (const [index, edit] of destination.entries()) {
    const channel = materialRasterChannel(doc, edit.layerId);
    const original = edit.celId;
    if (!original || (source && materialRasterChannel(doc, source[index].layerId) === channel)) {
      edits.push(edit);
      continue;
    }
    const links = copied.get(channel) ?? new Map<CelId, CelId>();
    let id = links.get(original);
    if (!id) {
      id = allocate();
      links.set(original, id);
      copied.set(channel, links);
      additions.set(id, clipboard.pixels.get(original)!);
    }
    edits.push({ ...edit, celId: id });
  }
  return applyCelEdits(doc, edits, additions);
}

export function pasteCels(doc: PixelDocument, clipboard: CelClipboard, target: CelAddress): PixelDocument {
  const destination = placeCels(doc, clipboard, target);
  return destination ? transferCels(doc, clipboard, destination) : doc;
}

export function moveCels(doc: PixelDocument, cells: readonly CelAddress[], target: CelAddress): PixelDocument {
  const source = rasterSelection(doc, cells, "shape");
  if (source.length !== rasterSelection(doc, cells, "read").length) return doc;
  const clipboard = copyCels(doc, source);
  const destination = clipboard && placeCels(doc, clipboard, target);
  return destination ? transferCels(doc, clipboard, destination, source) : doc;
}

export type TweenEasing = "linear" | "easeInOut";
export type GroundAlignMode = "bottom" | "pivot" | "pivotCenter" | "framePivotCenter";
type Move = CelAddress & { pixels: Pixels; x: number; y: number };

/** Shape edits move alpha as well as color. A hidden ancestor or inactive slot hides its children. */
export function positionLayerAccess(layers: PixelDocument["layers"], index: number) {
  const layer = layers[index];
  if (layer?.kind !== "raster" || isLayerProtected(layers, index)) return "locked";
  return isLayerEffectivelyVisible(layers, index) ? "visible" : "hidden";
}

/** Describe the exact writes without allocating a new image for each target frame. */
function positionPlan(doc: PixelDocument, includeHidden = false) {
  const { width, height } = doc;
  let remaining: Map<CelId, number> | undefined;
  let pixelsAfter = 0;
  const moves: Move[] = [];
  const clippedFrames = new Set<number>();
  const bounds = new Map<Pixels, Rect | null>();
  const plan = {
    doc, moves, includeHidden, clippedFrames, clippedPixels: 0, overwritten: 0, overBudget: false,
    movedLayers: new Set<string>(), hidden: [] as string[], protectedLayers: [] as string[],
  };
  function read(frameIndex: number, layerId: LayerId) {
    const id = getCelId(doc.frames[frameIndex], layerId);
    const pixels = id && doc.celStore.get(id);
    if (!pixels) return;
    if (!bounds.has(pixels)) bounds.set(pixels, visibleBounds(pixels, width, height));
    const rect = bounds.get(pixels);
    if (rect) return { pixels, rect };
  }
  function move(frameIndex: number, layer: Layer, source: { pixels: Pixels; rect: Rect }, x: number, y: number) {
    const original = getCelId(doc.frames[frameIndex], layer.id);
    // A zero-offset tween can already point at the exact source. writeRasterCels skips it.
    if (!x && !y && original && doc.celStore.get(original) === source.pixels) return;
    if (!remaining) {
      remaining = countCelReferences(doc);
      pixelsAfter = projectPixelCount(doc);
    }
    // Each destination gets its own new cel. Only the last replaced reference
    // releases the old one, even when a brush or another frame still uses it.
    const references = original ? remaining.get(original) ?? 0 : 0;
    if (original) remaining.set(original, references - 1);
    if (references !== 1) pixelsAfter += width * height;
    if (pixelsAfter > MAX_UNIQUE_CEL_PIXELS) {
      plan.overBudget = true;
      return;
    }
    const { pixels, rect } = source;
    moves.push({ frameIndex, layerId: layer.id, pixels, x, y });
    plan.movedLayers.add(layer.id);
    const right = rect.x + rect.w, bottom = rect.y + rect.h;
    if (rect.x + x >= 0 && rect.y + y >= 0 && right + x <= width && bottom + y <= height) return;
    const previous = plan.clippedPixels;
    // Scan only the strips that fall outside the canvas. Corners belong to the vertical crop.
    const leftEnd = Math.min(right, -x);
    const rightStart = Math.max(rect.x, width - x);
    for (let row = rect.y; row < bottom; row++) {
      const outside = row + y < 0 || row + y >= height;
      const start = outside || x < 0 ? rect.x : rightStart;
      const end = outside || x >= 0 ? right : leftEnd;
      for (let col = start; col < end; col++) if (pixels[(row * width + col) * 4 + 3]) plan.clippedPixels++;
    }
    if (plan.clippedPixels !== previous) clippedFrames.add(frameIndex);
  }
  return { plan, read, move };
}

export type PositionPlan = ReturnType<typeof positionPlan>["plan"];

/** Track movement uses the same visibility, clipping and allocation rules as alignment. */
export function planLayerShift(
  doc: PixelDocument, layers: readonly Layer[], frameIndex: number, dx: number, dy: number, includeHidden = false,
): PositionPlan {
  const { plan, read, move } = positionPlan(doc, includeHidden);
  if (!validFrame(doc, frameIndex) || !Number.isSafeInteger(dx) || !Number.isSafeInteger(dy) || (!dx && !dy)) return plan;
  for (const layer of layers) {
    const access = positionLayerAccess(doc.layers, doc.layers.indexOf(layer));
    if (access === "locked") continue;
    const source = read(frameIndex, layer.id);
    if (!source) continue;
    if (access === "hidden") {
      plan.hidden.push(layer.name);
      if (!includeHidden) continue;
    }
    move(frameIndex, layer, source, dx, dy);
    if (plan.overBudget) break;
  }
  return plan;
}

/** Only apply the reviewed moves to their original immutable buffers. Shared cels outside the range stay intact. */
export function applyPositionPlan(doc: PixelDocument, plan: PositionPlan, allowClipping = false): PixelDocument {
  const base = plan.doc;
  if (plan.overBudget || (!allowClipping && plan.clippedPixels) || !plan.moves.length
    || base.frames !== doc.frames || base.layers !== doc.layers || base.metadata !== doc.metadata
    || base.normalMap !== doc.normalMap || base.materialMaps !== doc.materialMaps || base.customBrushes !== doc.customBrushes
    || base.tilesets !== doc.tilesets || base.tilemapStore !== doc.tilemapStore || base.tilePixelStore !== doc.tilePixelStore
    || base.celStore !== doc.celStore || base.width !== doc.width || base.height !== doc.height) return doc;
  for (const id of plan.movedLayers) {
    const access = positionLayerAccess(doc.layers, doc.layers.findIndex(layer => layer.id === id));
    if (access === "locked" || (access === "hidden" && !plan.includeHidden)) return doc;
  }
  return writeRasterCels(doc, plan.moves.map(move => ({
    frameIndex: move.frameIndex, layerId: move.layerId, pixels: translateRaster(move.pixels, doc.width, doc.height, move),
  })));
}

export function planLayerTween(
  doc: PixelDocument, layerId: LayerId, from: number, to: number, dx: number, dy: number, ease: TweenEasing,
): PositionPlan {
  const { plan, read, move } = positionPlan(doc);
  const index = doc.layers.findIndex(layer => layer.id === layerId);
  if (!validFrame(doc, from) || !validFrame(doc, to) || from >= to || !Number.isFinite(dx) || !Number.isFinite(dy)
    || positionLayerAccess(doc.layers, index) !== "visible") return plan;
  const source = read(from, layerId);
  if (!source) return plan;
  for (let i = from + 1; i <= to; i++) {
    const u = (i - from) / (to - from);
    const t = ease === "easeInOut" ? u * u * (3 - 2 * u) : u;
    const previous = plan.moves.length;
    move(i, doc.layers[index], source, Math.round(dx * t), Math.round(dy * t));
    if (plan.overBudget) break;
    if (plan.moves.length !== previous && read(i, layerId)) plan.overwritten++;
  }
  return plan;
}

export function tweenLayerPosition(
  doc: PixelDocument, layerId: LayerId, from: number, to: number, dx: number, dy: number, ease: TweenEasing = "linear",
): PixelDocument {
  return applyPositionPlan(doc, planLayerTween(doc, layerId, from, to, dx, dy, ease));
}

/** Measure editable visible artwork. Hidden drafts can follow that movement only by explicit choice. */
export function planFrameAlignment(
  doc: PixelDocument, indices: readonly number[], mode: GroundAlignMode, includeHidden = false,
): PositionPlan {
  const { plan, read, move } = positionPlan(doc, includeHidden);
  const visible: Layer[] = [], hidden: Layer[] = [];
  doc.layers.forEach((layer, index) => {
    if (layer.kind !== "raster") return;
    switch (positionLayerAccess(doc.layers, index)) {
      case "locked": plan.protectedLayers.push(layer.name); break;
      case "hidden": hidden.push(layer); plan.hidden.push(layer.name); break;
      case "visible": visible.push(layer); break;
    }
  });
  const targets = includeHidden ? [...visible, ...hidden] : visible;
  const measure = visible.length ? visible : targets;
  const frames = new Map<number, Rect>();
  let bottom = 0;
  for (const index of new Set(indices)) {
    if (!validFrame(doc, index)) continue;
    const bounds = new BoundsAccumulator();
    for (const layer of measure) {
      const rect = read(index, layer.id)?.rect;
      if (!rect) continue;
      bounds.add(rect.x, rect.y);
      bounds.add(rect.x + rect.w - 1, rect.y + rect.h - 1);
    }
    const rect = bounds.rect;
    if (!rect) continue;
    frames.set(index, rect);
    bottom = Math.max(bottom, rect.y + rect.h);
  }
  const { width, height, metadata } = doc;
  for (const [index, rect] of frames) {
    const pivot = getPivotInPixels(mode === "framePivotCenter" ? getEffectivePivot(metadata, index) : metadata.pivot, width, height);
    const target = mode === "bottom" ? bottom : Math.max(1, Math.min(height, Math.round(pivot.y)));
    const y = target - (rect.y + rect.h);
    const x = mode === "pivotCenter" || mode === "framePivotCenter"
      ? Math.round(pivot.x) - Math.round(rect.x + (rect.w - 1) / 2) : 0;
    if (!x && !y) continue;
    for (const layer of targets) {
      const source = read(index, layer.id);
      if (source) move(index, layer, source, x, y);
      if (plan.overBudget) return plan;
    }
  }
  return plan;
}

export function alignFramesToGround(
  doc: PixelDocument, indices: readonly number[], mode: GroundAlignMode = "bottom",
): PixelDocument {
  return applyPositionPlan(doc, planFrameAlignment(doc, indices, mode));
}
