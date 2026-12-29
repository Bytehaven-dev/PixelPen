import { exceedsProjectHeaderBudget, MAX_MANIFEST_BYTES, projectPixelCount } from "./projectBudget";
import { MAX_UNIQUE_CEL_PIXELS, type PixelDocument } from "./types";
import { invalid } from "./validation";

export function pixelLimitIssue(doc: PixelDocument, additional = 0) {
  const count = projectPixelCount(doc) + additional;
  if (count > MAX_UNIQUE_CEL_PIXELS) {
    return invalid("LIMIT_EXCEEDED", "project.pixels", "pixels", { count, limit: MAX_UNIQUE_CEL_PIXELS });
  }
}

/** Let the shared budget verifier own the envelope and near-limit shrinking rules. */
export function headerLimitIssue(doc: PixelDocument, previous: PixelDocument) {
  if (exceedsProjectHeaderBudget(doc, { doc: previous })) {
    return invalid("LIMIT_EXCEEDED", "project.header", "header", { limit: MAX_MANIFEST_BYTES });
  }
}
