import type { Pixels } from "../types";
import { toAppError } from "../errors";
import { projectError } from "../projectErrors";
import type { PbrFrame } from "./materialOps";
import { lightingSceneIssue, renderMultiLight } from "./multiLight";
import type { PbrScene } from "./multiLight";

export type PbrWorkerRequest = { id: number; width: number; height: number; scene: PbrScene; frame: Partial<PbrFrame> };
export type PbrWorkerReply =
  | { id: number; kind: "pixels"; pixels: Pixels }
  | { id: number; kind: "error"; code: string; message: string };

const worker = self as unknown as {
  onmessage: ((event: MessageEvent<PbrWorkerRequest>) => void) | null;
  postMessage(reply: PbrWorkerReply, transfer?: Transferable[]): void;
};
let uploaded: PbrFrame | undefined;

worker.onmessage = ({ data }) => {
  try {
    const { id, frame, width, height, scene } = data;
    const diffuse = frame.diffuse ?? uploaded?.diffuse;
    if (!diffuse) throw projectError("INTERNAL", "光照预览缺少底色像素。", "Base color pixels are missing from the lighting preview.");
    const issue = lightingSceneIssue(scene);
    if (issue) {
      worker.postMessage({ id, kind: "error", code: issue.code, message: issue.message });
      return;
    }
    uploaded = {
      diffuse, normal: frame.normal === undefined ? uploaded?.normal ?? null : frame.normal,
      emission: frame.emission === undefined ? uploaded?.emission ?? null : frame.emission,
      specular: frame.specular === undefined ? uploaded?.specular ?? null : frame.specular,
    };
    const pixels = renderMultiLight(uploaded, width, height, scene);
    worker.postMessage({ id, kind: "pixels", pixels }, [pixels.buffer]);
  } catch (error) {
    const { code, message } = toAppError(error, "INTERNAL");
    worker.postMessage({ id: data.id, kind: "error", code, message });
  }
};
