import { decodeBundledSample } from "./sampleArchive";
import { AppError, toAppError, type Result } from "./errors";
import type { DecodedPixelDocument } from "./types";
import type { SampleKind } from "./bridge";
import fox from "../../src-tauri/assets/fox.pxp?url";
import harbor from "../../src-tauri/assets/harbor.pxp?url";
import potion from "../../src-tauri/assets/potion.pxp?url";

// Only the bundled examples. User files go through the native PXP validator.
export async function readSample(kind: SampleKind): Promise<DecodedPixelDocument> {
  const result = await tryReadSample(kind);
  if (!result.ok) throw result.error;
  return result.value;
}

export async function tryReadSample(kind: SampleKind, signal?: AbortSignal): Promise<Result<DecodedPixelDocument>> {
  const cancelled = () => ({ ok: false as const, error: new AppError("CANCELLED", "Sample loading cancelled.") });
  if (signal?.aborted) return cancelled();
  const resources = { fox, harbor, potion };
  if (!Object.hasOwn(resources, kind)) return { ok: false, error: new AppError("INVALID_ARGS", "Unknown sample.") };
  let data: ArrayBuffer;
  try {
    const response = await fetch(resources[kind], { signal });
    if (signal?.aborted) return cancelled();
    if (!response.ok) return { ok: false, error: new AppError("IO", "Sample unavailable", { details: { status: response.status } }) };
    data = await response.arrayBuffer();
  } catch (error) {
    return signal?.aborted ? cancelled() : { ok: false, error: toAppError(error, "IO") };
  }
  if (signal?.aborted) return cancelled();
  try {
    return { ok: true, value: decodeBundledSample(new Uint8Array(data)) };
  } catch (cause) {
    return { ok: false, error: new AppError("CORRUPT_PROJECT", "Invalid sample archive.", { cause }) };
  }
}
