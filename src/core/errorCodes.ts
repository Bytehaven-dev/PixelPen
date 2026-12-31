// Generated from src-tauri/src/agent_errors.rs by node scripts/error-codes.mjs --write.
export const ERROR_CODES = [
  "REVISION_CONFLICT",
  "OUT_OF_ORDER",
  "CANCELLED",
  "DRAFT_SAVE_FAILED",
  "DRAFT_CLEAR_FAILED",
  "READ_ONLY",
  "WRITE_SCOPE",
  "BUSY",
  "EXPIRED",
  "TARGET_MISMATCH",
  "TAB_NOT_FOUND",
  "EDIT_REJECTED",
  "NO_BASELINE",
  "NOT_FOUND",
  "PAYLOAD_TOO_LARGE",
  "DESKTOP_UNAVAILABLE",
  "INVALID_ARGS",
  "TIMEOUT",
  "ERROR",
  "UNKNOWN",
  "PENDING",
  "OPERATION_CONFLICT",
  "HISTORY_FULL",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "STREAM_CACHE_MISS",
  "INVALID_RESPONSE",
  "INTERNAL",
  "IO",
  "PERMISSION_DENIED",
  "LOCKED",
  "CONFLICT",
  "FILE_CHANGED",
  "FILE_MISSING",
  "RECOVERY_CHANGED",
  "RECOVERY_IN_USE",
  "INPUT_CORRUPT",
  "UNSUPPORTED_FORMAT",
  "CORRUPT_PROJECT",
  "LIMIT_EXCEEDED",
  "INVALID_INPUT",
  "EXPORT_FAILED",
  "BATCH_FAILED",
  "MCP_VERSION_MISMATCH",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const knownCodes: ReadonlySet<string> = new Set(ERROR_CODES);

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && knownCodes.has(value);
}
