import { isErrorCode, type ErrorCode } from "./errorCodes";

export type Result<T, E = AppError> = { ok: true; value: T } | { ok: false; error: E };
export type ErrorKind = "cancelled" | "busy" | "conflict" | "rejected" | "validation" | "io" | "internal" | "unknown";
export type ErrorSeverity = "info" | "warning" | "error" | "fatal";
export type AppErrorOptions = ErrorOptions & {
  kind?: ErrorKind;
  severity?: ErrorSeverity;
  retryable?: boolean;
  details?: unknown;
  messageKey?: string;
  params?: Readonly<Record<string, string | number>>;
};

function kindOf(code: ErrorCode): ErrorKind {
  switch (code) {
    case "CANCELLED": case "EXPIRED": return "cancelled";
    case "BUSY": case "PENDING": case "HISTORY_FULL": return "busy";
    case "REVISION_CONFLICT": case "TARGET_MISMATCH": case "OUT_OF_ORDER": case "NO_BASELINE":
    case "OPERATION_CONFLICT": case "FILE_CHANGED": case "RECOVERY_CHANGED": case "RECOVERY_IN_USE":
    case "CONFLICT": case "STREAM_CACHE_MISS": return "conflict";
    case "READ_ONLY": case "WRITE_SCOPE": case "EDIT_REJECTED": case "TAB_NOT_FOUND":
    case "UNAUTHORIZED": case "FORBIDDEN": return "rejected";
    case "INVALID_ARGS": case "INVALID_INPUT": case "LIMIT_EXCEEDED": case "PAYLOAD_TOO_LARGE":
    case "UNSUPPORTED_FORMAT": case "INPUT_CORRUPT": return "validation";
    case "IO": case "FILE_MISSING": case "NOT_FOUND": case "PERMISSION_DENIED": case "TIMEOUT": case "LOCKED":
    case "DRAFT_SAVE_FAILED": case "DRAFT_CLEAR_FAILED": case "DESKTOP_UNAVAILABLE":
    case "EXPORT_FAILED": case "BATCH_FAILED": return "io";
    case "CORRUPT_PROJECT": case "INVALID_RESPONSE": case "INTERNAL": return "internal";
    default: return "unknown";
  }
}

function severityOf(code: ErrorCode, kind: ErrorKind, requested?: ErrorSeverity): ErrorSeverity {
  if (kind === "cancelled" || kind === "busy" || kind === "rejected"
    || code === "REVISION_CONFLICT" || code === "TARGET_MISMATCH" || code === "STREAM_CACHE_MISS") return "info";
  if (kind === "internal" || code === "DRAFT_SAVE_FAILED") return requested === "fatal" ? "fatal" : "error";
  return requested ?? (kind === "unknown" ? "error" : "warning");
}

/** Keep the original message for diagnostics and protocol replies. Localize only at the UI boundary. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly kind: ErrorKind;
  readonly severity: ErrorSeverity;
  readonly retryable: boolean;
  readonly details?: unknown;
  readonly messageKey?: string;
  readonly params?: AppErrorOptions["params"];

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options);
    this.name = "AppError";
    this.code = code;
    this.kind = options.kind ?? kindOf(code);
    this.severity = severityOf(code, this.kind, options.severity);
    this.retryable = options.retryable ?? (code === "BUSY" || code === "IO" || code === "LOCKED"
      || code === "DRAFT_SAVE_FAILED" || code === "DRAFT_CLEAR_FAILED" || code === "DESKTOP_UNAVAILABLE"
      || code === "STREAM_CACHE_MISS" || code === "REVISION_CONFLICT");
    this.details = options.details;
    this.messageKey = options.messageKey;
    this.params = options.params;
  }
}

// Only the adapter recognizes older desktop sentinels and anchored CODE: messages.
// Never infer cancellation or a conflict from a filename or an embedded substring.
function sentinelCode(value: string): ErrorCode | undefined {
  switch (value) {
    case "PIXELPEN_FILE_CHANGED": return "FILE_CHANGED";
    case "PIXELPEN_FILE_MISSING": return "FILE_MISSING";
    case "PIXELPEN_RECOVERY_CHANGED": return "RECOVERY_CHANGED";
    case "PIXELPEN_RECOVERY_IN_USE": return "RECOVERY_IN_USE";
  }
}

function legacyCode(value: string): string | undefined {
  const raw = value.trim().replace(/^(?:Error|RangeError|AppError):\s*/, "");
  const head = raw.split(":", 1)[0].trim();
  if (isErrorCode(head)) return head;
  const token = raw.includes(":") && /^[A-Z0-9_]{2,40}$/.test(head) && /[A-Z]/.test(head);
  return sentinelCode(head) ?? (token ? head : undefined);
}

function isParams(value: unknown): value is NonNullable<AppErrorOptions["params"]> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every(item => typeof item === "string" || typeof item === "number");
}

function normalizeError(input: unknown, fallbackCode?: ErrorCode): AppError {
  if (input instanceof AppError) return input;
  const source = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
  const message = typeof input === "string" ? input : typeof source?.message === "string" ? source.message
    : typeof source?.error === "string" ? source.error : "";
  const rawCode = typeof source?.code === "string" && source.code ? sentinelCode(source.code) ?? source.code : legacyCode(message);
  const code: ErrorCode = rawCode ? (isErrorCode(rawCode) ? rawCode : "ERROR")
    : source?.name === "AbortError" ? "CANCELLED" : fallbackCode ?? (input instanceof RangeError ? "INVALID_INPUT" : "ERROR");
  const severity = source?.severity;
  return new AppError(code, message, {
    cause: input,
    severity: severity === "info" || severity === "warning" || severity === "error" || severity === "fatal" ? severity : undefined,
    retryable: typeof source?.retryable === "boolean" ? source.retryable : undefined,
    details: source?.details ?? source?.detail ?? (rawCode && rawCode !== code ? { rawCode } : undefined),
    messageKey: typeof source?.messageKey === "string" ? source.messageKey : undefined,
    params: isParams(source?.params) ? source.params : undefined,
  });
}

/** Accept a native exception, a desktop rejection or a structured {code, message/error} envelope. */
export function toAppError(input: unknown, fallbackCode?: ErrorCode): AppError {
  try {
    return normalizeError(input, fallbackCode);
  } catch (cause) {
    // A rejected proxy or getter must not cause a second failure while reporting the first.
    return new AppError("INTERNAL", "Could not inspect the rejected value.", { cause });
  }
}

export function errorCode(input: unknown): ErrorCode {
  return toAppError(input).code;
}
