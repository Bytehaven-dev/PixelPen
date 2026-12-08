import { checkPixels, checkSize } from "../drawing/pixels";
import type { Pixels } from "../types";
import { renderPointLight } from "./lighting";
import type { PointLightOptions } from "./lighting";
import type { LightingWorkerReply, LightingWorkerRequest } from "./lighting.worker";

export type PointLightPreview = {
  /** Keep the frame buffers immutable. A move of the light alone reuses the uploaded pixels. */
  render(diffuse: Pixels, normal: Pixels | null, light: PointLightOptions): Promise<Pixels>;
  dispose(): void;
};

type Slice = { worker: Worker; rowOffset: number; height: number };
type Render = {
  diffuse: Pixels;
  normal: Pixels | null;
  light: PointLightOptions;
  output: Pixels;
  remaining: number;
  resolve: (pixels: Pixels) => void;
  reject: (error: unknown) => void;
};

const scalarPixelLimit = 256 * 256;

/** Own one renderer per canvas size and dispose it when the preview is closed or replaced. */
export function createPointLightPreview(width: number, height: number): PointLightPreview {
  checkSize(width, height);
  const pending = new Map<number, Render>();
  const slices: Slice[] = [];
  let previousDiffuse: Pixels | undefined;
  let previousNormal: Pixels | null = null;
  let requestId = 0;
  let disposed = false;

  function stopWorkers() {
    for (const { worker } of slices) worker.terminate();
    slices.length = 0;
    previousDiffuse = undefined;
    previousNormal = null;
  }

  function fallBack() {
    stopWorkers();
    for (const { diffuse, normal, light, resolve, reject } of pending.values()) {
      try {
        resolve(renderPointLight(diffuse, normal, width, height, light));
      } catch (error) {
        reject(error);
      }
    }
    pending.clear();
  }

  function receive(rowOffset: number, reply: LightingWorkerReply) {
    const render = pending.get(reply.id);
    if (!render) return;
    if (reply.kind === "error") {
      pending.delete(reply.id);
      render.reject(new Error(reply.message));
      return;
    }
    render.output.set(reply.pixels, rowOffset * width * 4);
    if (--render.remaining === 0) {
      pending.delete(reply.id);
      render.resolve(render.output);
    }
  }

  if (typeof Worker !== "undefined" && width * height > scalarPixelLimit) {
    const cores = typeof navigator === "undefined" ? 4 : navigator.hardwareConcurrency || 4;
    const count = Math.min(4, cores, height);
    if (count >= 2) {
      try {
        for (let index = 0; index < count; index++) {
          const rowOffset = Math.floor(index * height / count);
          const rows = Math.floor((index + 1) * height / count) - rowOffset;
          const worker = new Worker(new URL("./lighting.worker.ts", import.meta.url), { type: "module" });
          slices.push({ worker, rowOffset, height: rows });
          worker.onmessage = (event: MessageEvent<LightingWorkerReply>) => receive(rowOffset, event.data);
          worker.onerror = (event) => { event.preventDefault(); fallBack(); };
          worker.onmessageerror = fallBack;
        }
      } catch {
        stopWorkers();
      }
    }
  }

  return {
    async render(diffuse, normal, light) {
      if (disposed) throw new DOMException("The lighting preview is closed.", "AbortError");
      if (!slices.length) return renderPointLight(diffuse, normal, width, height, light);
      checkPixels(diffuse, width, height);
      if (normal) checkPixels(normal, width, height);
      const settings: PointLightOptions = { ...light, color: light.color && [...light.color] };

      return new Promise<Pixels>((resolve, reject) => {
        const id = ++requestId;
        const output = new Uint8ClampedArray(diffuse.length);
        pending.set(id, { diffuse, normal, light: settings, output, remaining: slices.length, resolve, reject });
        try {
          const diffuseChanged = previousDiffuse !== diffuse;
          const normalChanged = previousNormal !== normal;
          for (const { worker, rowOffset, height: rows } of slices) {
            const render: LightingWorkerRequest = { id, light: settings };
            const transfer: ArrayBuffer[] = [];
            if (diffuseChanged || normalChanged) {
              const from = rowOffset * width * 4;
              const to = from + rows * width * 4;
              const region = diffuseChanged ? diffuse.slice(from, to) : undefined;
              const normals = normalChanged ? normal && normal.slice(from, to) : undefined;
              if (region) transfer.push(region.buffer);
              if (normals) transfer.push(normals.buffer);
              render.frame = { diffuse: region, normal: normals, width, height: rows, rowOffset };
            }
            worker.postMessage(render, transfer);
          }
          previousDiffuse = diffuse;
          previousNormal = normal;
        } catch {
          fallBack();
        }
      });
    },
    dispose() {
      disposed = true;
      stopWorkers();
      for (const { reject } of pending.values()) {
        reject(new DOMException("The lighting preview was closed.", "AbortError"));
      }
      pending.clear();
    },
  };
}
