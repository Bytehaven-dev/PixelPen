import type { Pixels } from "../types";
import { applyRasterFilter } from "./rasterJob";
import type { RasterJob } from "./rasterJob";
import { getLocale } from "../i18n";
import { onWorkerMessageError } from "../workerEvents";

export type FilterBatch = { job: RasterJob; images: Pixels[] };
export type FilterReply = { images: Pixels[] } | { error: string };

// Bound silence per transfer, not the total time for a large multi-frame job.
export const FILTER_BATCH_TIMEOUT_MS = 15_000;

/** A bounded transfer avoids cloning the whole project behind a Cel subarray. */
export async function runRasterJob(job: RasterJob, images: Pixels[], signal?: AbortSignal): Promise<Pixels[]> {
  signal?.throwIfAborted();
  const area = job.width * job.height;
  const result: Pixels[] = [];
  // Only retry unfinished images. A task boundary lets cancel and tab changes
  // run even when worker construction or a later transfer fails.
  async function finishLocally() {
    const chunk = Math.max(1, Math.floor(65_536 / area));
    const yieldToUI = () => new Promise<void>(resolve => setTimeout(resolve, 0));
    const large = images.length * area > 65_536;
    if (large) await yieldToUI();
    while (result.length < images.length) {
      signal?.throwIfAborted();
      const end = Math.min(result.length + chunk, images.length);
      while (result.length < end) result.push(applyRasterFilter(job, images[result.length]));
      if (large) await yieldToUI();
    }
    signal?.throwIfAborted();
    return result;
  }
  if (!images.length || typeof Worker === "undefined" || images.length * area < 65_536) return finishLocally();
  let worker: Worker;
  try { worker = new Worker(new URL("./raster.worker.ts", import.meta.url), { type: "module" }); }
  catch { return finishLocally(); }
  const batchSize = Math.max(1, Math.floor(4 * 1024 * 1024 / images[0].byteLength));
  try {
    for (let i = 0; i < images.length; i += batchSize) {
      signal?.throwIfAborted();
      const batch = images.slice(i, i + batchSize).map(image => image.slice());
      let abort: () => void;
      let stopListening: (() => void) | undefined;
      let timeout: ReturnType<typeof setTimeout>;
      const reply = await new Promise<FilterReply | null>((resolve, reject) => {
        abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        timeout = setTimeout(() => reject(new DOMException(getLocale() === "en-US"
          ? "Filter timed out. No changes were applied. Retry or reduce the scope."
          : "滤镜处理超时，未写入结果。请重试或缩小处理范围。", "TimeoutError")), FILTER_BATCH_TIMEOUT_MS);
        worker.onmessage = ({ data }: MessageEvent<FilterReply>) => resolve(data);
        worker.onerror = event => { event.preventDefault(); resolve(null); };
        stopListening = onWorkerMessageError(worker, () => resolve(null));
        try { worker.postMessage({ job, images: batch } satisfies FilterBatch, batch.map(image => image.buffer)); }
        catch { resolve(null); }
      }).finally(() => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        stopListening?.();
      });
      signal?.throwIfAborted();
      if (!reply || typeof reply !== "object") return finishLocally();
      if ("error" in reply) throw new Error(reply.error);
      if (!Array.isArray(reply.images) || reply.images.length !== batch.length ||
        reply.images.some(image => !(image instanceof Uint8ClampedArray) || image.byteLength !== area * 4)) {
        return finishLocally();
      }
      result.push(...reply.images);
    }
    return result;
  } finally { worker.terminate(); }
}
