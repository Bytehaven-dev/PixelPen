import { isErrorCode, type ErrorCode } from "./errorCodes";
import { editorErrorMessage } from "./editorErrorMessages";
import { toAppError, type AppError } from "./errors";
import { getLocale, isTranslationKey, t, type TranslationKey } from "./i18n";
import { validationMessage } from "./validation";
import { validationMessages } from "./validationMessages";

// A protocol code is a fallback. More specific messages can share a code and carry
// the limits, row numbers or fields that the user needs to correct the problem.
const defaults = {
  REVISION_CONFLICT: "error.revisionChanged",
  OUT_OF_ORDER: "error.outOfOrder",
  CANCELLED: "error.cancelled",
  DRAFT_SAVE_FAILED: "error.draftSave",
  DRAFT_CLEAR_FAILED: "error.draftClear",
  READ_ONLY: "error.readOnly",
  WRITE_SCOPE: "error.writeScope",
  BUSY: "error.busy",
  EXPIRED: "error.expired",
  TARGET_MISMATCH: "error.targetChanged",
  TAB_NOT_FOUND: "error.tabMissing",
  EDIT_REJECTED: "error.rejected",
  NO_BASELINE: "error.noBaseline",
  NOT_FOUND: "error.notFound",
  PAYLOAD_TOO_LARGE: "error.limit",
  DESKTOP_UNAVAILABLE: "error.desktop",
  INVALID_ARGS: "error.input",
  TIMEOUT: "error.timeout",
  ERROR: "error.generic",
  UNKNOWN: "error.unknown",
  PENDING: "error.pending",
  OPERATION_CONFLICT: "error.operationConflict",
  HISTORY_FULL: "error.historyFull",
  UNAUTHORIZED: "error.authorization",
  FORBIDDEN: "error.authorization",
  STREAM_CACHE_MISS: "error.targetChanged",
  INVALID_RESPONSE: "error.response",
  INTERNAL: "error.internal",
  IO: "error.io",
  PERMISSION_DENIED: "error.permission",
  LOCKED: "error.locked",
  CONFLICT: "error.conflict",
  FILE_CHANGED: "error.fileChanged",
  FILE_MISSING: "error.fileMissing",
  RECOVERY_CHANGED: "error.recoveryChanged",
  RECOVERY_IN_USE: "error.recoveryInUse",
  INPUT_CORRUPT: "error.corruptInput",
  UNSUPPORTED_FORMAT: "error.unsupported",
  CORRUPT_PROJECT: "error.corruptProject",
  LIMIT_EXCEEDED: "error.limit",
  INVALID_INPUT: "error.input",
  EXPORT_FAILED: "error.export",
  BATCH_FAILED: "error.batch",
  MCP_VERSION_MISMATCH: "error.mcpVersionMismatch",
} as const satisfies Record<ErrorCode, TranslationKey>;

// Unlike a remote request, an expired filter batch cannot still commit pixels.
export function filterTimeoutMessage() {
  return getLocale() === "en-US"
    ? "Filter timed out. No changes were applied. Retry or reduce the scope."
    : "滤镜处理超时，未写入结果。请重试或缩小处理范围。";
}

function translated(error: AppError) {
  const { messageKey, params } = error;
  if (!messageKey) return;
  if (error.code === "TIMEOUT" && messageKey === "filter.timeout") return filterTimeoutMessage();
  if (isTranslationKey(messageKey) && (messageKey.startsWith("error.") || messageKey.startsWith("layer."))) {
    return t(messageKey, params);
  }
  if (Object.hasOwn(validationMessages, messageKey) && isErrorCode(error.code)) {
    const details = error.details;
    const row = details && typeof details === "object" && "row" in details ? details.row : undefined;
    return validationMessage({
      code: error.code, field: "", messageKey: messageKey as keyof typeof validationMessages,
      params: params ?? {}, row: typeof row === "number" ? row : undefined,
    });
  }
}

// The CLI reports both languages. Batch rows can also have a profile name
// before the notice and unrelated errors on other lines. Preserve them verbatim.
export function localizeSyncConflicts(message: string) {
  return message.replace(/(^| · )(SpriteFrames 已更改[^/·\r\n]*) \/ (SpriteFrames changed[^·\r\n]*)(?= · )/gm,
    (_, prefix, zh, en) => prefix + (getLocale() === "en-US" ? en : zh));
}

// Older native export reports combine both languages in one field. Translate the
// fixed caption alone, keeping the conflicting path and profile names intact.
function outputConflict(message: string) {
  const localized = localizeSyncConflicts(message);
  if (localized !== message) return localized;
  const duplicate = /^(?:输出路径冲突 \/ Output conflict: |输出路径冲突 · |Output conflict \(Duplicate\)(?:: | · ))(.+)$/.exec(message);
  if (duplicate) return t("error.outputDuplicate", { target: duplicate[1] });
  const output = /^(?:输出冲突 \/ )?Output conflict(?: \((\w+)\))?(?:: | · )(.+)$/.exec(message);
  if (output) return t(output[1] === "ReadOnly" ? "error.outputReadOnly" : "error.outputConflict", { target: output[2] });
}

// Legacy validators may still supply ready-to-display text. Never show a raw
// exception, internal vocabulary, transport payload or an unfilled placeholder.
const technical = /\b(?:IPC|cels?|JSON\.(?:stringify|parse)|PIXELPEN_\w+|undefined|null)\b|\{\w+\}|^\s*[{[]|\n\s*at\s/i;
const exception = /^(?:[A-Z_0-9]{2,}|\w*Error):|^\[object \w+\]$|^Cannot read properties of /;

/** Resolve the message at display time so changing languages does not change the error itself. */
export function toUserMessage(input: unknown): string {
  const error = toAppError(input);
  const code = isErrorCode(error.code) ? error.code : "ERROR";
  const message = error.message.trim();
  let text: string | undefined;
  try {
    text = translated(error);
  } catch {
    // Malformed metadata, e.g. a throwing row getter, cannot block the fallback.
    return t(defaults[code]);
  }
  if (!text && (code === "CONFLICT" || code === "ERROR")) text = outputConflict(message);
  if (text && !technical.test(text)) return text;
  if (code === "ERROR" || code === "INVALID_INPUT" || code === "LIMIT_EXCEEDED" || code === "CONFLICT"
    || code === "EDIT_REJECTED" || code === "BUSY" || code === "REVISION_CONFLICT") {
    const localized = editorErrorMessage(error.messageKey, message);
    if (localized) return localized;
    const matchesLocale = getLocale() === "en-US" ? !/\p{Script=Han}/u.test(message.split(" · ", 1)[0])
      : code === "ERROR" || /\p{Script=Han}/u.test(message);
    if (message && matchesLocale && !technical.test(message) && !exception.test(message) && !isErrorCode(message)) return message;
  }
  return t(defaults[code]);
}
