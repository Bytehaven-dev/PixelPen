import { scanFrameIssues } from "./artCheck";
import type { ArtScanReply, ArtScanRequest } from "./artScan";
import { toAppError } from "./errors";

self.onmessage = ({ data }: MessageEvent<ArtScanRequest>) => {
  try {
    let last = performance.now();
    const frames = scanFrameIssues(data.doc, data.variant, completed => {
      const now = performance.now();
      if (now - last < 60) return;
      last = now;
      self.postMessage({ completed } satisfies ArtScanReply);
    });
    self.postMessage({ frames } satisfies ArtScanReply);
  } catch (error) {
    self.postMessage({ error: toAppError(error, "INTERNAL").code } satisfies ArtScanReply);
  }
};
