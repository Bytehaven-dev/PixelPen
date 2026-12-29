import type { ErrorCode } from "./errorCodes";
import { AppError, type Result } from "./errors";
import { getLocale, t, type TranslationKey } from "./i18n";
import type { Locale } from "./settings";
import { validationMessages } from "./validationMessages";

type MessageKey = keyof typeof validationMessages | Extract<TranslationKey, `layer.${string}`>;
type Params = Readonly<Record<string, string | number>>;

/** Row numbers in files, sequences and lists are one-based. Never include raw input lines. */
export type ValidationIssue = {
  code: ErrorCode;
  field: string;
  row?: number;
  messageKey: MessageKey;
  params: Params;
};

export type ValidationFailure = Extract<Result<never>, { ok: false }> & {
  issues: readonly [ValidationIssue, ...ValidationIssue[]];
};
export type ValidationResult<T> = { ok: true; value: T } | ValidationFailure;

export function valid<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function validationMessage(issue: ValidationIssue, locale: Locale = getLocale()): string {
  const { messageKey, params, row } = issue;
  if (!Object.hasOwn(validationMessages, messageKey)) return t(messageKey as TranslationKey, params);
  const template = validationMessages[messageKey as keyof typeof validationMessages][locale === "en-US" ? 1 : 0];
  const message = template.replace(/\{(\w+)\}/g, (placeholder, key: string) =>
    key === "row" && row !== undefined ? String(row) : Object.hasOwn(params, key) ? String(params[key]) : placeholder);
  if (params.action !== undefined) {
    return (locale === "en-US" ? `Action ${params.action}` : `第 ${params.action} 个动作`) + " · " + message;
  }
  return message;
}

export function invalid(code: ErrorCode, messageKey: MessageKey, field: string, params: Params = {},
  row?: number, options: { cause?: unknown; locale?: Locale } = {}): ValidationFailure {
  const issue = { code, messageKey, field, params, ...(row !== undefined && { row }) };
  return {
    ok: false, issues: [issue],
    error: new AppError(code, validationMessage(issue, options.locale), {
      messageKey, params, details: issue, cause: options.cause,
    }),
  };
}

/** Only legacy callers use this adapter. Preserve RangeError checks and structured metadata. */
export function assertValid<T>(result: ValidationResult<T>): T {
  if (result.ok) return result.value;
  const { error } = result;
  if (error.kind === "internal" || error.kind === "io" || error.kind === "cancelled") throw error;
  throw Object.assign(new RangeError(error.message, { cause: error.cause }), {
    code: error.code, details: error.details, messageKey: error.messageKey, params: error.params,
  });
}

export function asserting<A extends unknown[], T>(operation: (...args: A) => ValidationResult<T>) {
  return (...args: A): T => assertValid(operation(...args));
}
