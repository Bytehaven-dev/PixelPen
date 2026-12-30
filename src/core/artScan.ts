import { issues, type FrameIssues } from "./artCheck";
import { AppError } from "./errors";
import { copyInspectionSnapshot } from "./lintRunner";
import type { PixelDocument } from "./types";
import { onWorkerMessageError } from "./workerEvents";

export type ArtScanRequest = { doc: PixelDocument; variant: string | null };
export type ArtScanReply = { completed: number } | { frames: FrameIssues[] } | { error: string };

/** Scan only on request. Terminating the worker can stop even a large composite mid-frame. */
export async function scanArtwork(doc: PixelDocument, variant: string | null, signal: AbortSignal,
  progress: (completed: number) => void): Promise<FrameIssues[] | undefined> {
  if (signal.aborted) return;
  // The visible composite never reads material-only channels. A cel also used by
  // a raster layer is still included by the snapshot's reference enumeration.
  const copy = await copyInspectionSnapshot({
    ...doc, materialMaps: undefined, normalMap: { enabled: false, cels: {} },
  }, signal);
  if (!copy || signal.aborted) return;
  const worker = new Worker(new URL("./artScan.worker.ts", import.meta.url), { type: "module" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let stopListening: (() => void) | undefined;
  try {
    return await new Promise<FrameIssues[] | undefined>((resolve, reject) => {
      abort = () => resolve(undefined);
      signal.addEventListener("abort", abort, { once: true });
      const watch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new AppError("TIMEOUT", "Artwork scan timed out")), 60_000);
      };
      const failed = (cause: unknown) => reject(new AppError("INTERNAL", "Artwork scan failed", { cause }));
      worker.onerror = event => { event.preventDefault(); failed(event.error); };
      stopListening = onWorkerMessageError(worker, () => failed("messageerror"));
      worker.onmessage = ({ data }: MessageEvent<ArtScanReply>) => {
        if (signal.aborted) return;
        if (!data || typeof data !== "object" || "error" in data) return failed(data);
        if ("completed" in data) {
          if (!Number.isInteger(data.completed) || data.completed < 0 || data.completed > doc.frames.length) return failed(data);
          watch();
          progress(data.completed);
        } else if (Array.isArray(data.frames) && data.frames.length === doc.frames.length
          && data.frames.every(row => row && issues.every(issue => Number.isInteger(row[issue]) && row[issue] >= 0))) resolve(data.frames);
        else failed(data);
      };
      watch();
      worker.postMessage({ doc: copy.snapshot, variant } satisfies ArtScanRequest, copy.transfer);
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    stopListening?.();
    worker.terminate();
  }
}
