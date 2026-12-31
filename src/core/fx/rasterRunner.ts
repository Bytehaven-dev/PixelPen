import { recordDiagnostic } from "../diagnostics";
import { AppError, type Result } from "../errors";
import { filterTimeoutMessage } from "../errorMessages";
import type { Pixels } from "../types";
import { applyRasterFilter, validateRasterBatch } from "./rasterJob";
import type { RasterJob } from "./rasterJob";
import { getLocale } from "../i18n";
import { onWorkerMessageError } from "../workerEvents";

export type FilterBatch = { job: RasterJob; images: Pixels[] };
export type FilterReply = { images: Pixels[] } | { error: string; code?: "INVALID_INPUT" | "LIMIT_EXCEEDED" | "INTERNAL" };

// Bound silence per transfer, not the total time for a large multi-frame job.
export const FILTER_BATCH_TIMEOUT_MS = 15_000;

/** A bounded transfer avoids cloning the whole project behind a Cel subarray. */
export async function tryRunRasterJob(job: RasterJob, images: Pixels[], signal?: AbortSignal): Promise<Result<Pixels[]>> {
  const cancelled = () => ({ ok: false, error: new AppError("CANCELLED",
    getLocale() === "en-US" ? "Filter cancelled." : "滤镜已取消。", { cause: signal?.reason }) } as const);
  if (signal?.aborted) return cancelled();
  const checked = validateRasterBatch(job, images);
  if (!checked.ok) return checked;
  const area = job.width * job.height;
  const result: Pixels[] = [];
  // Only retry unfinished images. A task boundary lets cancel and tab changes
  // run even when worker construction or a later transfer fails.
  async function finishLocally(): Promise<Result<Pixels[]>> {
    const chunk = Math.max(1, Math.floor(65_536 / area));
    const yieldToUI = () => new Promise<void>(resolve => setTimeout(resolve, 0));
    const large = images.length * area > 65_536;
    if (large) await yieldToUI();
    while (result.length < images.length) {
      if (signal?.aborted) return cancelled();
      const end = Math.min(result.length + chunk, images.length);
      while (result.length < end) result.push(applyRasterFilter(job, images[result.length]));
      if (large) await yieldToUI();
    }
    if (signal?.aborted) return cancelled();
    return { ok: true, value: result };
  }
  if (!images.length || typeof Worker === "undefined" || images.length * area < 65_536) return finishLocally();
  let worker: Worker;
  try { worker = new Worker(new URL("./raster.worker.ts", import.meta.url), { type: "module" }); }
  catch (error) { recordDiagnostic("filter.workerSpawn", error, null); return finishLocally(); }
  const batchSize = Math.max(1, Math.floor(4 * 1024 * 1024 / images[0].byteLength));
  try {
    for (let i = 0; i < images.length; i += batchSize) {
      if (signal?.aborted) return cancelled();
      const batch = images.slice(i, i + batchSize).map(image => image.slice());
      let abort: () => void;
      let stopListening: (() => void) | undefined;
      let timeout: ReturnType<typeof setTimeout>;
      const reply = await new Promise<FilterReply | AppError | null>(resolve => {
        abort = () => resolve(cancelled().error);
        signal?.addEventListener("abort", abort, { once: true });
        timeout = setTimeout(() => resolve(new AppError("TIMEOUT", filterTimeoutMessage(),
          { messageKey: "filter.timeout", retryable: true })), FILTER_BATCH_TIMEOUT_MS);
        worker.onmessage = ({ data }: MessageEvent<FilterReply>) => resolve(data);
        worker.onerror = event => { event.preventDefault(); resolve(null); };
        stopListening = onWorkerMessageError(worker, () => resolve(null));
        try { worker.postMessage({ job, images: batch } satisfies FilterBatch, batch.map(image => image.buffer)); }
        catch (error) { recordDiagnostic("filter.workerPost", error, null); resolve(null); }
      }).finally(() => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        stopListening?.();
      });
      if (signal?.aborted) return cancelled();
      if (!reply || typeof reply !== "object") return finishLocally();
      if (reply instanceof AppError) return { ok: false, error: reply };
      if ("error" in reply) return { ok: false, error: new AppError(reply.code ?? "EDIT_REJECTED", reply.error) };
      const outputBytes = job.kind === "pixelate" ? job.w * job.h * 4 : area * 4;
      if (!Array.isArray(reply.images) || reply.images.length !== batch.length ||
        reply.images.some(image => !(image instanceof Uint8ClampedArray) || image.byteLength !== outputBytes)) {
        return finishLocally();
      }
      result.push(...reply.images);
    }
    return { ok: true, value: result };
  } finally { worker.terminate(); }
}

/** Legacy promise contract for direct consumers. The editor handles Result instead. */
export async function runRasterJob(job: RasterJob, images: Pixels[], signal?: AbortSignal): Promise<Pixels[]> {
  const result = await tryRunRasterJob(job, images, signal);
  if (result.ok) return result.value;
  if (result.error.kind === "cancelled") signal?.throwIfAborted();
  if (result.error.code === "TIMEOUT") throw new DOMException(result.error.message, "TimeoutError");
  throw result.error;
}
