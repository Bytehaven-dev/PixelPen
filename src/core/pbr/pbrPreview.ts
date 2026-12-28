import { checkPixels, checkSize } from "../drawing/pixels";
import { onWorkerMessageError } from "../workerEvents";
import type { Pixels } from "../types";
import type { PbrFrame } from "./materialOps";
import { renderMultiLight } from "./multiLight";
import type { PbrScene } from "./multiLight";
import type { PbrWorkerReply, PbrWorkerRequest } from "./pbr.worker";

type Job = {
  id: number; frame: PbrFrame; scene: PbrScene;
  resolve: (pixels: Pixels) => void; reject: (error: unknown) => void;
};

export type PbrPreview = {
  /** Reuses unchanged immutable input buffers. A newer waiting request can supersede this one. */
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

  function scalar(job: Job) {
    try { job.resolve(renderMultiLight(job.frame, width, height, job.scene)); }
    catch (error) { job.reject(error); }
  }

  function fallBack() {
    worker?.terminate();
    worker = undefined;
    uploaded = undefined;
    const pending = [active, waiting];
    active = waiting = undefined;
    for (const job of pending) if (job) scalar(job);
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
      worker.postMessage(request, transfer);
      uploaded = frame;
    } catch {
      fallBack();
    }
  }

  if (typeof Worker !== "undefined") {
    try {
      worker = new Worker(new URL("./pbr.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<PbrWorkerReply>) => {
        if (!active || data.id !== active.id) return;
        if (data.kind === "pixels") active.resolve(data.pixels);
        else active.reject(new Error(data.message));
        const next = waiting;
        active = waiting = undefined;
        if (next) launch(next);
      };
      worker.onerror = (event) => { event.preventDefault(); fallBack(); };
      onWorkerMessageError(worker, fallBack);
    } catch {
      fallBack();
    }
  }

  return {
    async render(frame, scene) {
      if (disposed) throw new DOMException("光照预览已关闭。", "AbortError");
      checkPixels(frame.diffuse, width, height);
      if (frame.normal) checkPixels(frame.normal, width, height);
      if (frame.emission) checkPixels(frame.emission, width, height);
      if (frame.specular) checkPixels(frame.specular, width, height);
      return new Promise<Pixels>((resolve, reject) => {
        const job = { id: ++nextId, frame, scene, resolve, reject };
        if (!active) launch(job);
        else {
          waiting?.reject(new DOMException("已有更新的光照预览请求。", "AbortError"));
          waiting = job;
        }
      });
    },
    dispose() {
      disposed = true;
      worker?.terminate();
      worker = undefined;
      uploaded = undefined;
      const error = new DOMException("光照预览已关闭。", "AbortError");
      active?.reject(error);
      waiting?.reject(error);
      active = waiting = undefined;
    },
  };
}
