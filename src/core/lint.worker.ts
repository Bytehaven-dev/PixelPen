import { toAppError } from "./errors";
import { lintDocument } from "./lint";
import type { LintReply, LintRequest } from "./lintRunner";

self.onmessage = ({ data }: MessageEvent<LintRequest>) => {
  const { doc, rules, path, synced } = data;
  try {
    self.postMessage({ result: lintDocument(doc, rules, path, synced) } satisfies LintReply);
  } catch (error) {
    const failure = toAppError(error, "INTERNAL");
    self.postMessage({ error: failure.message, code: failure.code } satisfies LintReply);
  }
};
