import { normalGenerationIssue, type NormalGenerationOptions } from "../normal/generator";
import { isLayerEffectivelyVisible } from "../layers/tree";
import { spriteBaseView } from "../material3d/maps";
import { getMaterialMaps, TILE_INDEX_MASK } from "../types";
import type { FrameId, PixelDocument, Pixels } from "../types";
import { onWorkerMessageError } from "../workerEvents";
import { recordDiagnostic } from "../diagnostics";
import { AppError, toAppError, type Result } from "../errors";
import { projectError } from "../projectErrors";
import { coveredMaterialPixels, makeNormalMap, tryMaterialFrameBatches, tryWriteGeneratedNormals } from "./materialOps";
import { canPreviewLighting } from "./lightingView";
import { MATERIAL_WORKER_TIMEOUT_MS, materialCancelled, materialTimeout } from "./task";

export type NormalScope = "current" | "fill" | "missing" | "all";
export type NormalPreview = {
  doc: PixelDocument; frameId: FrameId; options: NormalGenerationOptions; pixels: Pixels | null;
};
type Output = Map<FrameId, Pixels | null>;
export type NormalTask = {
  doc: PixelDocument; options: NormalGenerationOptions; indices: number[]; preview: boolean;
};
export type NormalReply = { done: number } | { updates: Output } | { error: string; code: string };
type Progress = (done: number, total: number) => void;

function normalIssue(doc: PixelDocument, options: NormalGenerationOptions) {
  if (!canPreviewLighting(doc.width, doc.height)) return projectError("LIMIT_EXCEEDED",
    "法线贴图宽高最多为 1024 像素。", "Normal map dimensions cannot exceed 1024 px.");
  if (!Number.isInteger(doc.activeFrame) || !doc.frames[doc.activeFrame]) return projectError("INVALID_INPUT",
    "材质目标帧不存在，请重新选择。", "Select an existing frame for the material.");
  return normalGenerationIssue(options);
}

// PXP1 views can share the entire packet. Transfer only private copies of
// selected inputs, retaining manifest references for frame order and capacity.
async function sourceSnapshot(task: NormalTask, signal: AbortSignal): Promise<Result<{ message: NormalTask; transfer: ArrayBuffer[] }>> {
  // Project before filtering the transfer list. A selected data layer can hide
  // the sprite's base cel in the original document.
  const doc = spriteBaseView(task.doc);
  const { indices } = task;
  const rasterIds = new Set<string>();
  const tileIds = new Set<string>();
  const gridUsers = new Map<string, Set<Set<number>>>();
  const usedBySet = new Map<string | undefined, Set<number>>();
  for (const [index, layer] of doc.layers.entries()) {
    if ((layer.kind !== "raster" && layer.kind !== "tilemap") || !isLayerEffectivelyVisible(doc.layers, index)) continue;
    const used = layer.kind === "tilemap" ? usedBySet.get(layer.tilesetId) ?? new Set<number>() : null;
    if (used) usedBySet.set(layer.tilesetId, used);
    for (const i of indices) {
      const { cels } = doc.frames[i];
      if (!Object.hasOwn(cels, layer.id)) continue;
      const id = cels[layer.id];
      if (!used) rasterIds.add(id);
      else {
        let users = gridUsers.get(id);
        if (!users) gridUsers.set(id, users = new Set());
        users.add(used);
      }
    }
  }
  let resume = performance.now() + 12;
  async function pause() {
    await new Promise(resolve => setTimeout(resolve, 0));
    resume = performance.now() + 12;
  }
  // Read each grid once. Only the indices are shared across tilesets. Resolve
  // the actual tile cels separately, discarding each grid's scratch set promptly.
  for (const [id, users] of gridUsers) {
    const cells = doc.tilemapStore?.get(id);
    if (!cells) continue;
    const used = users.size === 1 ? users.values().next().value! : new Set<number>();
    for (let i = 0; i < cells.length; i++) used.add(cells[i] & TILE_INDEX_MASK);
    if (performance.now() >= resume) await pause();
    if (signal.aborted) return materialCancelled(signal);
    if (users.size > 1) for (const target of users) {
      for (const index of used) target.add(index);
      if (performance.now() >= resume) await pause();
      if (signal.aborted) return materialCancelled(signal);
    }
  }
  for (const [tilesetId, used] of usedBySet) {
    const tileset = doc.tilesets?.find(set => set.id === tilesetId);
    for (const tile of tileset?.tiles ?? []) if (used.has(tile.index)) tileIds.add(tile.celId);
    if (performance.now() >= resume) await pause();
    if (signal.aborted) return materialCancelled(signal);
  }
  const transfer: ArrayBuffer[] = [];
  let pending = 0;
  async function copy<T extends Pixels | Uint32Array<ArrayBuffer>>(store: Map<string, T> | undefined, ids: Iterable<string>): Promise<Result<Map<string, T>>> {
    const selected = new Map<string, T>();
    for (const id of ids) {
      if (signal.aborted) return materialCancelled(signal);
      const source = store?.get(id);
      if (!source) continue;
      const pixels = source.slice() as T;
      selected.set(id, pixels);
      transfer.push(pixels.buffer);
      pending += pixels.byteLength;
      if (pending >= 8 * 1024 * 1024 || performance.now() >= resume) {
        pending = 0;
        await pause();
      }
    }
    return signal.aborted ? materialCancelled(signal) : { ok: true, value: selected };
  }
  const raster = await copy(doc.celStore, rasterIds);
  if (!raster.ok) return raster;
  const grids = await copy(doc.tilemapStore, gridUsers.keys());
  if (!grids.ok) return grids;
  const tiles = await copy(doc.tilePixelStore, tileIds);
  if (!tiles.ok) return tiles;
  const snapshot = { ...doc, materialMaps: getMaterialMaps(doc),
    layers: doc.layers.map(layer => layer.refImage ? { ...layer, refImage: undefined } : layer),
    celStore: raster.value, tilemapStore: grids.value, tilePixelStore: tiles.value };
  return { ok: true, value: { message: { ...task, doc: snapshot }, transfer } };
}

async function local(task: NormalTask, signal: AbortSignal, progress?: Progress): Promise<Result<Output>> {
  const { doc, options, indices, preview } = task;
  const updates: Output = new Map();
  let resume = performance.now() + 12;
  for (const entry of tryMaterialFrameBatches(doc, "normal",
    (diffuse, index, view) => makeNormalMap(view, index, options, diffuse), indices, preview)) {
    if (!entry.ok) return entry;
    const [id, pixels] = entry.value;
    updates.set(id, pixels);
    progress?.(updates.size, indices.length);
    if (performance.now() >= resume && updates.size < indices.length) {
      await new Promise(resolve => setTimeout(resolve, 0));
      resume = performance.now() + 12;
    }
    if (signal.aborted) return materialCancelled(signal);
  }
  return { ok: true, value: updates };
}

async function run(task: NormalTask, signal: AbortSignal, progress?: Progress): Promise<Result<Output>> {
  if (signal.aborted) return materialCancelled(signal);
  const { doc, indices } = task;
  if (!indices.length) return { ok: true, value: new Map() };
  if (typeof Worker === "undefined" || doc.width * doc.height * indices.length * doc.layers.length < 16384) {
    return local(task, signal, progress);
  }
  const snapshot = await sourceSnapshot(task, signal);
  if (!snapshot.ok) return snapshot;
  if (signal.aborted) return materialCancelled(signal);
  let worker: Worker;
  try {
    worker = new Worker(new URL("./normalBatch.worker.ts", import.meta.url), { type: "module" });
  } catch (error) {
    if (signal.aborted) return materialCancelled(signal);
    recordDiagnostic("normal.worker.start", error);
    return local(task, signal, progress);
  }
  let abort: () => void = () => {};
  let output: Result<Output> | null;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  try {
    output = await new Promise<Result<Output> | null>(resolve => {
      const finish = (result: Result<Output> | null) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const restartTimer = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => finish(materialTimeout()), MATERIAL_WORKER_TIMEOUT_MS);
      };
      const invalid = () => finish({ ok: false, error: new AppError("INVALID_RESPONSE", "Invalid normal map worker response.") });
      let completed = 0;
      abort = () => finish(materialCancelled(signal));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<NormalReply>) => {
        if (settled) return;
        if (!data || typeof data !== "object") return invalid();
        if ("updates" in data) {
          const { updates } = data;
          if (!(updates instanceof Map) || updates.size !== indices.length) return invalid();
          for (const index of indices) {
            const plane = updates.get(doc.frames[index].id);
            if (plane !== null && (!(plane instanceof Uint8ClampedArray) || plane.length !== doc.width * doc.height * 4)) return invalid();
          }
          finish({ ok: true, value: updates });
        } else if ("error" in data) finish({ ok: false, error: toAppError(data, "INTERNAL") });
        else {
          if (!Number.isInteger(data.done) || data.done <= completed || data.done > indices.length) return invalid();
          completed = data.done;
          restartTimer();
          try { progress?.(completed, indices.length); }
          catch (cause) { finish({ ok: false, error: toAppError(cause, "INTERNAL") }); }
        }
      };
      // A WebView without a working module worker can still use the same generator.
      const fallback = (context: string, cause: unknown) => {
        if (settled) return;
        recordDiagnostic(context, cause);
        finish(null);
      };
      worker.onerror = event => { event.preventDefault(); fallback("normal.worker.run", event.error); };
      onWorkerMessageError(worker, () => fallback("normal.worker.receive", new Error()));
      restartTimer();
      try { worker.postMessage(snapshot.value.message, snapshot.value.transfer); }
      catch (error) { fallback("normal.worker.send", error); }
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
    signal.removeEventListener("abort", abort);
  }
  if (signal.aborted) return materialCancelled(signal);
  return output ?? local(task, signal, progress);
}

export async function tryPreviewNormal(doc: PixelDocument, options: NormalGenerationOptions, signal: AbortSignal): Promise<Result<Pixels | null>> {
  if (signal.aborted) return materialCancelled(signal);
  const issue = normalIssue(doc, options);
  if (issue) return { ok: false, error: issue };
  const result = await run({ doc, options, indices: [doc.activeFrame], preview: true }, signal);
  if (signal.aborted) return materialCancelled(signal);
  if (!result.ok) return result;
  return { ok: true, value: result.value.get(doc.frames[doc.activeFrame].id) ?? null };
}

export async function previewNormal(doc: PixelDocument, options: NormalGenerationOptions, signal: AbortSignal) {
  const result = await tryPreviewNormal(doc, options, signal);
  if (!result.ok) throw signal.aborted ? signal.reason : result.error;
  return result.value;
}

/** Keep the generated buffers private until every frame succeeds. The caller
 * commits just one history entry after checking the original tab and document. */
export async function tryGenerateNormalBatch(
  doc: PixelDocument, options: NormalGenerationOptions, scope: NormalScope, signal: AbortSignal, progress?: Progress,
  preview?: NormalPreview,
): Promise<Result<PixelDocument>> {
  if (signal.aborted) return materialCancelled(signal);
  const issue = normalIssue(doc, options);
  if (issue) return { ok: false, error: issue };
  const track = getMaterialMaps(doc).cels.normal;
  const single = scope === "current" || scope === "fill";
  let updates: Output;
  // The trial owner checks the tab and revision. The immutable document also
  // carries the source Y direction, tile wrapping and layer height settings.
  if (single && preview?.doc === doc && preview.options === options && preview.frameId === doc.frames[doc.activeFrame].id) {
    const pixels = coveredMaterialPixels(preview.pixels);
    updates = new Map([[preview.frameId, scope === "fill" && pixels ? pixels.slice() : pixels]]);
    progress?.(1, 1);
  } else {
    const indices = single ? [doc.activeFrame] : [...doc.frames.keys()].filter(i =>
      scope === "all" || !Object.hasOwn(track, doc.frames[i].id));
    const result = await run({ doc, options, indices, preview: false }, signal, progress);
    if (!result.ok) return result;
    updates = result.value;
  }
  if (signal.aborted) return materialCancelled(signal);
  if (scope === "fill") {
    const id = doc.frames[doc.activeFrame].id;
    const before = doc.celStore.get(track[id]);
    const next = updates.get(id);
    if (!next) return { ok: true, value: doc };
    if (before) {
      for (let i = 0; i < before.length; i += 4) {
        if (!before[i + 3]) continue;
        next[i] = before[i];
        next[i + 1] = before[i + 1];
        next[i + 2] = before[i + 2];
        next[i + 3] = before[i + 3];
      }
    }
  }
  return tryWriteGeneratedNormals(doc, updates);
}

export async function generateNormalBatch(...args: Parameters<typeof tryGenerateNormalBatch>): Promise<PixelDocument> {
  const result = await tryGenerateNormalBatch(...args);
  const signal = args[3];
  if (!result.ok) throw signal.aborted ? signal.reason : result.error;
  return result.value;
}
