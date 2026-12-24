import { prepareStrokeData } from "./compositor";
import type { FrameReply, FrameRequest, FrameSource } from "./frameCache";

let source: FrameSource | undefined;
self.onmessage = ({ data: request }: MessageEvent<FrameRequest>) => {
  if (request.source) source = request.source;
  if (!source) throw new Error("Missing frame source");
  const { doc, layer, variant } = source;
  const frame = request.frame;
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
