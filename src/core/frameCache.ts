import { compositeFrame, prepareStrokeComposite, prepareStrokeData, rasterPixels } from "./compositor";
import { recordDiagnostic } from "./diagnostics";
import { AppError } from "./errors";
import type { StrokePreparation } from "./compositor";
import { isLayerEffectivelyVisible } from "./layers/tree";
import { frameOrderKey } from "./layers/frameOrder";
import { onWorkerMessageError } from "./workerEvents";
import type { LayerId, PixelDocument, Pixels } from "./types";

export const FRAME_CACHE_BYTES = 32 * 1024 * 1024;
const WORKER_INPUT_LIMIT = 48 * 1024 * 1024;
const PREFETCH_TIMEOUT_MS = 15_000;

export type FrameSource = { doc: PixelDocument; layer: LayerId; variant: string | null };
export type FrameRequest = { frame: number; source?: FrameSource };
export type FrameReply = { frame: number; data: StrokePreparation }
  | { frame: number; error: { code: "INTERNAL"; message: string } };

function sizeOf({ pixels, plan }: StrokePreparation) {
  let bytes = pixels.byteLength + (plan.rootPrefix?.byteLength ?? 0);
  for (const source of plan.staticSources.values()) bytes += source.byteLength;
  for (const clip of plan.clipPrefixes.values()) bytes += clip.prefix.byteLength + clip.matte.byteLength;
  return bytes;
}

function canPrefetch(doc: PixelDocument) {
  if (doc.width * doc.height * doc.layers.length < 300_000 || doc.layers.some(l => l.refImage)) return false;
  const seen = new Set<ArrayBuffer>();
  let total = 0;
  for (const store of [doc.celStore, doc.tilemapStore, doc.tilePixelStore]) {
    if (!store) continue;
    for (const pixels of store.values()) {
      if (seen.has(pixels.buffer)) continue;
      seen.add(pixels.buffer);
      total += pixels.buffer.byteLength;
      if (total > WORKER_INPUT_LIMIT) return false;
    }
  }
  return true;
}

type Entry = { pixels: Pixels; data?: StrokePreparation; bytes: number; frame: number; background?: string };

/** The pool lives only for the active tab. Identities of immutable pixel buffers
 * survive unrelated edits. The keys themselves never retain old documents. */
export function createFramePool(budget = FRAME_CACHE_BYTES) {
  const ids = new WeakMap<object, number>();
  const entries = new Map<string, Entry>();
  let bytes = 0, sequence = 0;
  function identity(item?: object) {
    if (!item) return 0;
    let id = ids.get(item);
    if (!id) ids.set(item, id = ++sequence);
    return id;
  }
  function lookup(key: string) {
    const hit = entries.get(key);
    if (hit) { entries.delete(key); entries.set(key, hit); }
    return hit;
  }
  function store(key: string, value: Entry) {
    if (entries.has(key) || value.bytes > budget) return;
    while (bytes + value.bytes > budget || entries.size >= 24) {
      const oldest = entries.keys().next().value!;
      bytes -= entries.get(oldest)!.bytes;
      entries.delete(oldest);
    }
    entries.set(key, value);
    bytes += value.bytes;
  }
  return { identity, entries, lookup, store, budget, get bytes() { return bytes; } };
}

export type FrameCache = ReturnType<typeof createFrameCache>;
export function createFrameCache(source: FrameSource, storage: number | ReturnType<typeof createFramePool> = FRAME_CACHE_BYTES) {
  const pool = typeof storage === "number" ? createFramePool(storage) : storage;
  const { entries, identity, budget } = pool;
  const { doc, layer, variant } = source;
  const options = { variantId: variant, forExport: true };
  const keys = new Map<number, { exact: string; background?: string }>();
  const target = doc.layers.findIndex(l => l.id === layer);
  const visible = doc.layers.map((_, index) => isLayerEffectivelyVisible(doc.layers, index));
  const context = [doc.width, doc.height, layer, variant, identity(doc.layers), identity(doc.palette),
    identity(doc.paletteVariants), identity(doc.tilesets), identity(doc.tilePixelStore)];
  function key(frame: number) {
    let value = keys.get(frame);
    if (value) return value;
    const cels = doc.frames[frame].cels;
    const ids = doc.layers.map(l => Object.hasOwn(cels, l.id) ? cels[l.id] : null);
    const id = ids[target];
    // The stroke plan also depends on the target and all of its aliases,
    // including hidden ones. Other invisible inputs cannot affect this composite.
    const sources = ids.map((cel, i) => cel === null || (!visible[i] && cel !== id) ? null : [cel,
      identity(doc.layers[i].kind === "tilemap" ? doc.tilemapStore?.get(cel) : doc.celStore.get(cel))]);
    const order = frameOrderKey(doc.layers, frame);
    const exact = JSON.stringify([context, order, sources]);
    const linked = id != null && ids.some((other, i) => i !== target && other === id);
    sources[target] = null;
    value = { exact, background: linked ? undefined : JSON.stringify([context, order, sources]) };
    keys.set(frame, value);
    return value;
  }

  function background(frame: number) {
    const wanted = key(frame).background;
    if (wanted === undefined) return;
    for (const [exact, entry] of entries) {
      // The stroke compositor binds to the current document. Never compare its
      // source against pixels from a different revision or a reordered frame.
      if (entry.background === wanted && doc.frames[entry.frame] && key(entry.frame).exact === exact) return entry;
    }
  }

  function put(frame: number, data: StrokePreparation) {
    const { exact, background } = key(frame);
    pool.store(exact, { data, pixels: data.pixels, frame, bytes: sizeOf(data), background });
  }

  function get(frame: number) {
    const { exact } = key(frame);
    const entry = pool.lookup(exact);
    if (entry?.data) return entry.data;
    const prior = background(frame);
    let data: StrokePreparation;
    if (prior?.data) {
      const cels = doc.frames[frame].cels;
      const pixels = rasterPixels(doc, cels, layer);
      const base = prepareStrokeComposite(doc, prior.frame, layer, options, prior.data);
      data = { ...prior.data, pixels: base.render(pixels).pixels };
    } else {
      data = prepareStrokeData(doc, frame, layer, options);
    }
    put(frame, data);
    return data;
  }

  function pixels(frame: number, onlyLayers?: readonly LayerId[]) {
    if (!onlyLayers) return get(frame).pixels;
    const allowed = new Set(onlyLayers);
    const filtered = doc.layers.map(l => (l.kind === "raster" || l.kind === "tilemap") && l.visible && !allowed.has(l.id)
      ? { ...l, visible: false } : l);
    if (filtered.every((l, i) => l === doc.layers[i])) return get(frame).pixels;
    const cells = doc.frames[frame].cels;
    const maskKey = JSON.stringify(["onion", context, frameOrderKey(doc.layers, frame), onlyLayers.map(id =>
      [id, Object.hasOwn(cells, id) ? identity(doc.celStore.get(cells[id])) : 0])]);
    const hit = pool.lookup(maskKey);
    if (hit) return hit.pixels;
    const result = compositeFrame({ ...doc, layers: filtered }, frame, options);
    pool.store(maskKey, { frame, pixels: result, bytes: result.byteLength });
    return result;
  }

  let worker: Worker | undefined;
  let pending: { frame: number; timeout: ReturnType<typeof setTimeout> } | undefined;
  let disabled = false;
  let wanted: number[] = [];
  function clearPending() {
    if (pending) clearTimeout(pending.timeout);
    pending = undefined;
  }
  function stop() {
    const previous = worker;
    worker = undefined;
    clearPending();
    wanted = [];
    previous?.terminate();
  }

  function failed(error: unknown) {
    disabled = true;
    stop();
    recordDiagnostic("compositor.prefetch", error);
  }

  function dispatch() {
    if (pending || disabled || typeof Worker === "undefined") return;
    const frame = wanted.find(i => !entries.has(key(i).exact) && !background(i));
    if (frame === undefined) return;
    try {
      const initial = !worker;
      if (!worker) {
        if (!canPrefetch(doc)) { disabled = true; return; }
        const instance = worker = new Worker(new URL("./frameCache.worker.ts", import.meta.url), { type: "module" });
        instance.onmessage = ({ data: reply }: MessageEvent<FrameReply>) => {
          if (instance !== worker || !pending || reply?.frame !== pending.frame) return;
          clearPending();
          if ("error" in reply) return failed(reply.error);
          if (wanted.includes(reply.frame)) {
            const data = reply.data;
            if (!(data?.pixels instanceof Uint8ClampedArray) || data.pixels.length !== doc.width * doc.height * 4
              || !(data.plan?.changedLayers instanceof Set) || !data.plan.changedLayers.has(layer)
              || !(data.plan.children instanceof Map)
              || !(data.plan.staticSources instanceof Map) || !(data.plan.clipPrefixes instanceof Map)) {
              return failed(new AppError("INVALID_RESPONSE", "Invalid frame prefetch data."));
            }
            wanted = wanted.filter(i => i !== reply.frame);
            put(reply.frame, data);
          }
          dispatch();
        };
        instance.onerror = event => {
          event.preventDefault();
          if (instance === worker) failed(event.error);
        };
        onWorkerMessageError(instance, () => {
          if (instance === worker) failed(new AppError("INVALID_RESPONSE", "Unreadable frame prefetch reply."));
        });
      }
      const request = { frame, timeout: setTimeout(() => {
        if (pending === request) failed(new AppError("TIMEOUT", "Frame prefetch timed out."));
      }, PREFETCH_TIMEOUT_MS) };
      pending = request;
      worker.postMessage({ frame, source: initial ? source : undefined } satisfies FrameRequest);
    } catch (error) { failed(error); } // Always retain the synchronous compositor as a fallback.
  }

  function prefetch(current: number, upcoming?: readonly number[]) {
    const count = doc.frames.length;
    if (disabled || count < 2 || !entries.size) return;
    if (!Number.isInteger(current) || !doc.frames[current]) return stop();
    const currentSize = entries.get(key(current).exact)?.bytes ?? doc.width * doc.height * 4;
    const capacity = Math.max(0, Math.floor(budget / currentSize) - 1);
    wanted = (upcoming ?? [1, 2, -1, 3, 4, 5].map(d => (current + d + count) % count))
      .slice(0, capacity)
      .filter(i => i !== current && Number.isInteger(i) && doc.frames[i] && Object.keys(doc.frames[i].cels).length > 0);
    if (!wanted.length && pending) return stop();
    dispatch();
  }

  // A thumbnail may reuse a completed frame without forcing a render or displacing the playback window.
  const peek = (frame: number) => entries.get(key(frame).exact)?.pixels;
  return { get, pixels, peek, prefetch, dispose: stop, get bytes() { return pool.bytes; }, get started() { return !!worker; } };
}
