import type { Pixels } from "../types";
import type { PbrFrame } from "./materialOps";
import { renderMultiLight } from "./multiLight";
import type { PbrScene } from "./multiLight";

export type PbrWorkerRequest = { id: number; width: number; height: number; scene: PbrScene; frame: Partial<PbrFrame> };
export type PbrWorkerReply =
  | { id: number; kind: "pixels"; pixels: Pixels }
  | { id: number; kind: "error"; message: string };

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<PbrWorkerRequest>) => void) | null;
  postMessage(reply: PbrWorkerReply, transfer?: Transferable[]): void;
};
let uploaded: PbrFrame | undefined;

worker.onmessage = ({ data }) => {
  try {
    const { id, frame, width, height, scene } = data;
    const diffuse = frame.diffuse ?? uploaded?.diffuse;
    if (!diffuse) throw new Error("光照 Worker 缺少漫反射像素。");
    uploaded = {
      diffuse, normal: frame.normal === undefined ? uploaded?.normal ?? null : frame.normal,
      emission: frame.emission === undefined ? uploaded?.emission ?? null : frame.emission,
      specular: frame.specular === undefined ? uploaded?.specular ?? null : frame.specular,
    };
    const pixels = renderMultiLight(uploaded, width, height, scene);
    worker.postMessage({ id, kind: "pixels", pixels }, [pixels.buffer]);
  } catch (error) {
    worker.postMessage({ id: data.id, kind: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
