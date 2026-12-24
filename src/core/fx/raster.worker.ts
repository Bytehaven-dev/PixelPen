import { applyRasterFilter } from "./rasterJob";
import type { FilterBatch, FilterReply } from "./rasterRunner";

self.onmessage = ({ data }: MessageEvent<FilterBatch>) => {
  try {
    const images = data.images.map(image => applyRasterFilter(data.job, image));
    self.postMessage({ images } satisfies FilterReply, { transfer: images.map(image => image.buffer) });
  } catch (error) {
    self.postMessage({ error: String(error) } satisfies FilterReply);
  }
};
