import { lintDocument } from "./lint";
import type { LintReply, LintRequest } from "./lintRunner";

self.onmessage = ({ data }: MessageEvent<LintRequest>) => {
  const { doc, rules, path, synced } = data;
  try {
    self.postMessage({ result: lintDocument(doc, rules, path, synced) } satisfies LintReply);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies LintReply);
  }
};
