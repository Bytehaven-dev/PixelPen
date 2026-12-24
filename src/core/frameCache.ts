import { prepareStrokeComposite, prepareStrokeData } from "./compositor";
import type { StrokePreparation } from "./compositor";
import type { LayerId, PixelDocument } from "./types";

export const FRAME_CACHE_BYTES = 32 * 1024 * 1024;
const WORKER_INPUT_LIMIT = 48 * 1024 * 1024;

export type FrameSource = { doc: PixelDocument; layer: LayerId; variant: string | null };
export type FrameRequest = { frame: number; source?: FrameSource };
export type FrameReply = { frame: number; data: StrokePreparation };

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

/** One immutable document revision, target layer and palette variant per cache.
 * Never key by frame number across edits. Material and reference overlays stay outside. */
export function createFrameCache(source: FrameSource, budget = FRAME_CACHE_BYTES) {
  const { doc, layer, variant } = source;
  const options = { variantId: variant, forExport: true };
  const keys = new Map<number, { exact: string; background?: string }>();
  const entries = new Map<string, { data: StrokePreparation; frame: number; bytes: number }>();
  let bytes = 0;

  function key(frame: number) {
    let value = keys.get(frame);
    if (value) return value;
    const cels = doc.frames[frame].cels;
    const ids = doc.layers.map(l => Object.hasOwn(cels, l.id) ? cels[l.id] : null);
    const exact = JSON.stringify(ids);
    const target = doc.layers.findIndex(l => l.id === layer);
    const id = ids[target];
    // If a Cel is shared across layers, replacing it also changes the clip / backdrop.
    const linked = id != null && ids.some((other, i) => i !== target && other === id);
    ids[target] = null;
    value = { exact, background: linked ? undefined : JSON.stringify(ids) };
    keys.set(frame, value);
    return value;
  }

  function background(frame: number) {
    const wanted = key(frame).background;
    if (wanted === undefined) return;
    for (const entry of entries.values()) {
      if (key(entry.frame).background === wanted) return entry;
    }
  }

  function put(frame: number, data: StrokePreparation) {
    const { exact } = key(frame);
    const cost = sizeOf(data);
    if (entries.has(exact) || cost > budget) return;
    while (bytes + cost > budget || entries.size >= 24) {
      const oldest = entries.keys().next().value!;
      bytes -= entries.get(oldest)!.bytes;
      entries.delete(oldest);
    }
    entries.set(exact, { data, frame, bytes: cost });
    bytes += cost;
  }

  function get(frame: number) {
    const { exact } = key(frame);
    const entry = entries.get(exact);
    if (entry) {
      entries.delete(exact);
      entries.set(exact, entry);
      return entry.data;
    }
    const prior = background(frame);
    let data: StrokePreparation;
    if (prior) {
      const cels = doc.frames[frame].cels;
      const pixels = Object.hasOwn(cels, layer) ? doc.celStore.get(cels[layer]) : null;
      if (pixels === undefined) throw new RangeError("图层 Cel 像素缺失。");
      const base = prepareStrokeComposite(doc, prior.frame, layer, options, prior.data);
      data = { ...prior.data, pixels: base.render(pixels).pixels };
    } else {
      data = prepareStrokeData(doc, frame, layer, options);
    }
    put(frame, data);
    return data;
  }

  let worker: Worker | undefined;
  let busy = false;
  let disabled = false;
  let wanted: number[] = [];
  function stop() {
    worker?.terminate();
    worker = undefined;
    busy = false;
    wanted = [];
  }

  function dispatch() {
    if (busy || disabled || typeof Worker === "undefined") return;
    const frame = wanted.find(i => !entries.has(key(i).exact) && !background(i));
    if (frame === undefined) return;
    const failed = () => { disabled = true; stop(); };
    try {
      const initial = !worker;
      if (!worker) {
        if (!canPrefetch(doc)) { disabled = true; return; }
        const instance = worker = new Worker(new URL("./frameCache.worker.ts", import.meta.url), { type: "module" });
        instance.onmessage = ({ data: reply }: MessageEvent<FrameReply>) => {
          if (instance !== worker) return;
          busy = false;
          if (wanted.includes(reply.frame)) {
            wanted = wanted.filter(i => i !== reply.frame);
            put(reply.frame, reply.data);
          }
          dispatch();
        };
        instance.onerror = event => { event.preventDefault(); failed(); };
        instance.onmessageerror = failed;
      }
      busy = true;
      worker.postMessage({ frame, source: initial ? source : undefined } satisfies FrameRequest);
    } catch { failed(); } // Always retain the synchronous compositor as a fallback.
  }

  function prefetch(current: number) {
    const count = doc.frames.length;
    if (count < 2 || !entries.size) return;
    const currentSize = entries.get(key(current).exact)?.bytes ?? doc.width * doc.height * 4;
    const capacity = Math.max(0, Math.floor(budget / currentSize) - 1);
    wanted = [1, 2, -1, 3, 4, 5].slice(0, capacity)
      .map(d => (current + d + count) % count)
      .filter(i => i !== current && Object.keys(doc.frames[i].cels).length > 0);
    dispatch();
  }

  return { get, prefetch, dispose: stop, get bytes() { return bytes; }, get started() { return !!worker; } };
}
