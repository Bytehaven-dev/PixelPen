import type { Pixels } from "../types";
import { renderPointLight } from "./lighting";
import type { PointLightOptions } from "./lighting";

type Frame = {
  diffuse: Pixels;
  normal: Pixels | null;
  width: number;
  height: number;
  rowOffset: number;
};

export type LightingWorkerRequest = {
  id: number;
  light: PointLightOptions;
  frame?: Pick<Frame, "width" | "height" | "rowOffset"> & Partial<Pick<Frame, "diffuse" | "normal">>;
};
export type LightingWorkerReply = { kind: "pixels"; id: number; pixels: Pixels }
  | { kind: "error"; id: number; message: string };

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<LightingWorkerRequest>) => void) | null;
  postMessage(message: LightingWorkerReply, transfer?: Transferable[]): void;
};

let frame: Frame | undefined;
worker.onmessage = ({ data }) => {
  try {
    if (data.frame) {
      const update = data.frame;
      const diffuse = update.diffuse ?? frame?.diffuse;
      if (!diffuse) throw new Error("The lighting worker has no diffuse frame.");
      const normal = update.normal === undefined ? frame?.normal ?? null : update.normal;
      frame = { ...update, diffuse, normal };
    }
    if (!frame) throw new Error("The lighting worker has no frame.");
    const { diffuse, normal, width, height, rowOffset } = frame;
    const pixels = renderPointLight(diffuse, normal, width, height, data.light, rowOffset);
    worker.postMessage({ kind: "pixels", id: data.id, pixels }, [pixels.buffer]);
  } catch (error) {
    worker.postMessage({ kind: "error", id: data.id, message: error instanceof Error ? error.message : String(error) });
  }
};
