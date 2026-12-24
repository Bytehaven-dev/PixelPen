import type { Pixels } from "../types";
import { applyRasterFilter } from "./rasterJob";
import type { RasterJob } from "./rasterJob";

export type FilterBatch = { job: RasterJob; images: Pixels[] };
export type FilterReply = { images: Pixels[] } | { error: string };

/** A bounded transfer avoids cloning the whole project behind a Cel subarray. */
export async function runRasterJob(job: RasterJob, images: Pixels[], signal?: AbortSignal): Promise<Pixels[]> {
  signal?.throwIfAborted();
  const sync = () => images.map(image => applyRasterFilter(job, image));
  if (!images.length || typeof Worker === "undefined" || images.length * job.width * job.height < 65_536) return sync();
  let worker: Worker;
  try { worker = new Worker(new URL("./raster.worker.ts", import.meta.url), { type: "module" }); }
  catch { return sync(); }
  const batchSize = Math.max(1, Math.floor(4 * 1024 * 1024 / images[0].byteLength));
  const result: Pixels[] = [];
  try {
    for (let i = 0; i < images.length; i += batchSize) {
      signal?.throwIfAborted();
      const batch = images.slice(i, i + batchSize).map(image => image.slice());
      let abort: () => void;
      const reply = await new Promise<FilterReply | null>((resolve, reject) => {
        abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        worker.onmessage = ({ data }: MessageEvent<FilterReply>) => resolve(data);
        worker.onerror = event => { event.preventDefault(); resolve(null); };
        worker.onmessageerror = () => resolve(null);
        worker.postMessage({ job, images: batch } satisfies FilterBatch, batch.map(image => image.buffer));
      }).finally(() => signal?.removeEventListener("abort", abort));
      if (!reply) return sync();
      if ("error" in reply) throw new Error(reply.error);
      result.push(...reply.images);
    }
    return result;
  } finally { worker.terminate(); }
}
