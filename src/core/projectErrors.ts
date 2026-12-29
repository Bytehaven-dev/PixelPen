import { AppError } from "./errors";
import { getLocale } from "./i18n";

type ProjectCode = "INVALID_INPUT" | "LIMIT_EXCEEDED" | "UNSUPPORTED_FORMAT" | "CORRUPT_PROJECT" | "INTERNAL";

/** Standalone editor and worker callers also use the message without a UI adapter. */
export function projectError(code: ProjectCode, zh: string, en: string): AppError {
  const english = getLocale() === "en-US";
  const advice = code !== "CORRUPT_PROJECT" ? "" : english
    ? " Open a recovery copy or the last saved version."
    : "请尝试打开恢复副本或最近的存档。";
  return new AppError(code, (english ? en : zh) + advice);
}

/** Existing public range assertions retain instanceof RangeError and expose the same code to toAppError. */
export function asRangeError(error: AppError) {
  return Object.assign(new RangeError(error.message, { cause: error }), { code: error.code });
}

export function projectRangeError(code: ProjectCode, zh: string, en: string) {
  return asRangeError(projectError(code, zh, en));
}
