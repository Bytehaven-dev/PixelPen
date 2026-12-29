import { tryApplyRasterBatch } from "./rasterJob";
import type { FilterBatch, FilterReply } from "./rasterRunner";

self.onmessage = ({ data }: MessageEvent<FilterBatch>) => {
  try {
    const result = tryApplyRasterBatch(data.job, data.images);
    if (!result.ok) {
      const code = result.error.code === "LIMIT_EXCEEDED" ? "LIMIT_EXCEEDED" : "INVALID_INPUT";
      self.postMessage({ code, error: result.error.message } satisfies FilterReply);
      return;
    }
    const images = result.value;
    self.postMessage({ images } satisfies FilterReply, { transfer: images.map(image => image.buffer) });
  } catch (error) {
    self.postMessage({ code: "INTERNAL", error: String(error) } satisfies FilterReply);
  }
};
