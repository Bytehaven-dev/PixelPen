import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";

/** Only time spent waiting for a worker counts. Normal batches reset on progress. */
export const MATERIAL_WORKER_TIMEOUT_MS = 15_000;

export function materialTimeout(): Result<never> {
  return { ok: false, error: new AppError("TIMEOUT", getLocale() === "en-US"
    ? "Material processing timed out. Retry or reduce the frame range."
    : "材质处理超时，请重试或缩小帧范围。", { retryable: true }) };
}

export function materialCancelled(signal?: AbortSignal): Result<never> {
  return { ok: false, error: new AppError("CANCELLED", getLocale() === "en-US"
    ? "Material processing cancelled." : "已取消材质处理。", { cause: signal?.reason }) };
}
