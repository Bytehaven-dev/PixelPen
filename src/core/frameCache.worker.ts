import { prepareStrokeData } from "./compositor";
import type { FrameReply, FrameRequest, FrameSource } from "./frameCache";

let source: FrameSource | undefined;
self.onmessage = ({ data: request }: MessageEvent<FrameRequest>) => {
  if (request.source) source = request.source;
  const frame = request.frame;
  if (!source) {
    self.postMessage({ frame, error: { code: "INTERNAL", message: "Missing frame source" } } satisfies FrameReply);
    return;
  }
  const { doc, layer, variant } = source;
  const data = prepareStrokeData(doc, frame, layer, { variantId: variant, forExport: true });
  const buffers = new Set<ArrayBuffer>([data.pixels.buffer]);
  if (data.plan.rootPrefix) buffers.add(data.plan.rootPrefix.buffer);
  for (const image of data.plan.staticSources.values()) buffers.add(image.buffer);
  for (const { prefix, matte } of data.plan.clipPrefixes.values()) {
    buffers.add(prefix.buffer);
    buffers.add(matte.buffer as ArrayBuffer);
  }
  self.postMessage({ frame, data } satisfies FrameReply, { transfer: [...buffers] });
};
