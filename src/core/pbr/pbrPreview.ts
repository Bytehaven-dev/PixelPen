import { checkSize } from "../drawing/pixels";
import { recordDiagnostic } from "../diagnostics";
import { AppError, toAppError, type Result } from "../errors";
import { projectError } from "../projectErrors";
import { onWorkerMessageError } from "../workerEvents";
import type { Pixels } from "../types";
import type { PbrFrame } from "./materialOps";
import { lightingSceneIssue, renderMultiLight } from "./multiLight";
import { MATERIAL_WORKER_TIMEOUT_MS, materialCancelled, materialTimeout } from "./task";
import type { PbrScene } from "./multiLight";
import type { PbrWorkerReply, PbrWorkerRequest } from "./pbr.worker";

type Job = {
  id: number; frame: PbrFrame; scene: PbrScene;
  resolve: (result: Result<Pixels>) => void;
};

export type PbrPreview = {
  /** Reuses unchanged immutable input buffers. A newer waiting request can supersede this one. */
  tryRender(frame: PbrFrame, scene: PbrScene): Promise<Result<Pixels>>;
  /** Compatibility for external callers that expect AbortError on supersession. */
  render(frame: PbrFrame, scene: PbrScene): Promise<Pixels>;
  dispose(): void;
};

/** Keep one in-flight and at most one waiting render so light drags cannot build up lag. */
export function createPbrPreview(width: number, height: number): PbrPreview {
  checkSize(width, height);
  let worker: Worker | undefined;
  let uploaded: PbrFrame | undefined;
  let active: Job | undefined;
  let waiting: Job | undefined;
  let nextId = 0;
  let disposed = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function scalar(job: Job) {
    try { job.resolve({ ok: true, value: renderMultiLight(job.frame, width, height, job.scene) }); }
    catch (error) { job.resolve({ ok: false, error: toAppError(error, "INTERNAL") }); }
  }

  // Failed worker transport can retry locally. Timeout and disposal are terminal
  // for both outstanding requests and must not start another render.
  function stopWorker(failure?: Result<never>) {
    clearTimeout(timeout);
    worker?.terminate();
    worker = undefined;
    uploaded = undefined;
    const pending = [active, waiting];
    active = waiting = undefined;
    for (const job of pending) {
      if (!job) continue;
      if (failure) job.resolve(failure);
      else scalar(job);
    }
  }

  function launch(job: Job) {
    if (!worker) { scalar(job); return; }
    active = job;
    const transfer: ArrayBuffer[] = [];
    function copy(pixels: Pixels): Pixels {
      const result = pixels.slice();
      transfer.push(result.buffer);
      return result;
    }
    try {
      const { frame, id, scene } = job;
      const changed: Partial<PbrFrame> = {};
      if (uploaded?.diffuse !== frame.diffuse) changed.diffuse = copy(frame.diffuse);
      for (const key of ["normal", "emission", "specular"] as const) {
        if (uploaded?.[key] !== frame[key]) changed[key] = frame[key] && copy(frame[key]);
      }
      const request: PbrWorkerRequest = { id, width, height, scene, frame: changed };
      uploaded = frame;
      timeout = setTimeout(() => {
        if (active === job) stopWorker(materialTimeout());
      }, MATERIAL_WORKER_TIMEOUT_MS);
      worker.postMessage(request, transfer);
    } catch (error) {
      recordDiagnostic("lighting.worker.send", error);
      stopWorker();
    }
  }

  if (typeof Worker !== "undefined") {
    try {
      worker = new Worker(new URL("./pbr.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<PbrWorkerReply>) => {
        if (!active || data?.id !== active.id) return;
        clearTimeout(timeout);
        if (data.kind === "pixels" && data.pixels instanceof Uint8ClampedArray && data.pixels.length === width * height * 4) {
          active.resolve({ ok: true, value: data.pixels });
        } else {
          uploaded = undefined;
          const error = data.kind === "error" ? toAppError(data, "INTERNAL")
            : new AppError("INVALID_RESPONSE", "Invalid lighting preview pixels.");
          active.resolve({ ok: false, error });
        }
        const next = waiting;
        active = waiting = undefined;
        if (next) launch(next);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        if (!worker) return;
        recordDiagnostic("lighting.worker.run", event.error);
        stopWorker();
      };
      onWorkerMessageError(worker, () => {
        if (!worker) return;
        recordDiagnostic("lighting.worker.receive", new Error());
        stopWorker();
      });
    } catch (error) {
      recordDiagnostic("lighting.worker.start", error);
      stopWorker();
    }
  }

  async function enqueue(frame: PbrFrame, scene: PbrScene): Promise<Result<Pixels>> {
    if (disposed) return materialCancelled();
    const size = width * height * 4;
    if (frame.diffuse?.length !== size || (frame.normal && frame.normal.length !== size)
      || (frame.emission && frame.emission.length !== size) || (frame.specular && frame.specular.length !== size)) {
      return { ok: false, error: projectError("INTERNAL", "光照预览尺寸与画布不符。", "Lighting preview dimensions do not match the canvas.") };
    }
    const result = await new Promise<Result<Pixels>>(resolve => {
      const job = { id: ++nextId, frame, scene, resolve };
      if (!active) launch(job);
      else {
        waiting?.resolve(materialCancelled());
        waiting = job;
      }
    });
    return disposed ? materialCancelled() : result;
  }

  return {
    async tryRender(frame, scene) {
      if (disposed) return materialCancelled();
      const issue = lightingSceneIssue(scene);
      return issue ? { ok: false, error: issue } : enqueue(frame, scene);
    },
    async render(frame, scene) {
      const result = await enqueue(frame, scene);
      if (result.ok) return result.value;
      if (result.error.kind === "cancelled") {
        throw new DOMException(disposed ? "光照预览已关闭。" : "已有更新的光照预览请求。", "AbortError");
      }
      throw result.error;
    },
    dispose() {
      disposed = true;
      stopWorker(materialCancelled());
    },
  };
}
