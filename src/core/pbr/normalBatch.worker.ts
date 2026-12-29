import { makeNormalMap, tryMaterialFrameBatches } from "./materialOps";
import { normalGenerationIssue } from "../normal/generator";
import type { NormalReply, NormalTask } from "./normalBatch";
import type { FrameId, Pixels } from "../types";
import { toAppError } from "../errors";

const worker = self as unknown as {
  onmessage: (event: MessageEvent<NormalTask>) => void;
  postMessage: (reply: NormalReply, transfer?: ArrayBuffer[]) => void;
};
worker.onmessage = ({ data: { doc, options, indices, preview } }) => {
  try {
    const issue = normalGenerationIssue(options);
    if (issue) {
      worker.postMessage({ error: issue.message, code: issue.code });
      return;
    }
    const updates = new Map<FrameId, Pixels | null>();
    const buffers = new Set<ArrayBuffer>();
    let nextProgress = performance.now() + 50;
    for (const entry of tryMaterialFrameBatches(doc, "normal",
      (diffuse, index) => makeNormalMap(doc, index, options, diffuse), indices, preview)) {
      if (!entry.ok) {
        worker.postMessage({ error: entry.error.message, code: entry.error.code });
        return;
      }
      const [id, pixels] = entry.value;
      updates.set(id, pixels);
      if (pixels) buffers.add(pixels.buffer);
      if (performance.now() >= nextProgress) {
        worker.postMessage({ done: updates.size });
        nextProgress = performance.now() + 50;
      }
    }
    worker.postMessage({ updates }, [...buffers]);
  } catch (error) {
    const { code, message } = toAppError(error, "INTERNAL");
    worker.postMessage({ error: message, code });
  }
};
