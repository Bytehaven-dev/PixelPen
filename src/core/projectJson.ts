import { AppError, type Result } from "./errors";
import { getLocale } from "./i18n";
import { asRangeError, projectError } from "./projectErrors";

// Rust stores property integers as i64/u64. Keep those tokens intact through
// JSON.stringify (packet encoding, budget checks and the JSON property editor).
const rawJSON = (JSON as typeof JSON & { rawJSON?: (source: string) => unknown }).rawJSON;
// A UTF-8 packet can contain lone surrogates only through JSON escapes.
// Also inspect exponents that could overflow a finite double, e.g. 1e999.
const needsReviver = /\\u[dD][89a-fA-F]|(?:^|:|,|\[)\s*-?(?:\d{16,}|\d{1,15}(?:\.\d+)?[eE]\+?\d{3,})/;
// With the Unicode flag a valid pair is a single code point outside this range.
export const hasLoneSurrogate = (text: string) => /[\ud800-\udfff]/u.test(text);

// A JS number outside the safe integer range came from a decimal/exponent
// token. JSON.stringify emits bare digits below 1e21, which can change it
// into an integer or overflow i64/u64. Keep the exponent on the wire only.
// Cache immutable metadata branches so budgeting and encoding share the work.
const wireValues = new WeakMap<object, object>();
export function propertyWireValue<T>(value: T): T {
  if (!rawJSON) return value;
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value) && Math.abs(value) < 1e21) {
    return rawJSON(value.toExponential()) as T;
  }
  if (!value || typeof value !== "object") return value;
  const cached = wireValues.get(value);
  if (cached) return cached as T;
  let next = value;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const child = propertyWireValue(value[key]);
    if (child === value[key]) continue;
    if (next === value) next = (Array.isArray(value) ? value.slice() : { ...value }) as typeof value;
    next[key] = child;
  }
  wireValues.set(value, next);
  return next;
}

// schema.rs read_property counts the value itself. At level 128 a container
// can only be empty. Check before the reviver walks user input recursively.
const MAX_PROPERTY_DEPTH = 128;
function propertyTooDeep(text: string): boolean {
  if (text.length <= MAX_PROPERTY_DEPTH * 2 || !/^\s*[\[{]/.test(text)) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const token = text[i];
    if (token === "]" || token === "}") {
      depth--;
    } else if (depth === MAX_PROPERTY_DEPTH && !/\s/.test(token)) {
      return true;
    } else if (token === "[" || token === "{") {
      depth++;
    } else if (token === '"') {
      while (++i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
      }
    }
  }
  return false;
}

/** Editor inputs hold one property value. A packet includes additional enclosing objects. */
export function tryParseProjectJson<T>(text: string, packet = false): Result<T> {
  if (!packet && propertyTooDeep(text)) {
    return { ok: false, error: projectError("LIMIT_EXCEEDED",
      `请减少属性嵌套。含最内层的值在内，最多支持 ${MAX_PROPERTY_DEPTH} 层。`,
      `Reduce the nesting to ${MAX_PROPERTY_DEPTH} levels or fewer, counting the innermost value.`) };
  }
  return readJson<T>(text, packet);
}

function readJson<T>(text: string, packet: boolean): Result<T> {
  // A JSON reviver must return a value for every key. Keep the first failure
  // local to this parse and discard the entire tree if any value was unsafe.
  let failure: AppError | undefined;
  function revive(key: string, value: unknown, context?: { source?: string }) {
    if (failure) return value;
    // JSON.parse accepts incomplete UTF-16 pairs that serde_json rejects on
    // both save and recovery. Check decoded keys and values to allow literal escapes.
    if (hasLoneSurrogate(key) || (typeof value === "string" && hasLoneSurrogate(value))) {
      failure = projectError(packet ? "CORRUPT_PROJECT" : "INVALID_INPUT",
        "属性中含有不完整的字符，请检查文字或 Unicode 转义。", "Incomplete character in a property. Check the text or Unicode escapes.");
      return value;
    }
    if (typeof value !== "number") return value;
    if (!Number.isFinite(value)) {
      failure = projectError(packet ? "CORRUPT_PROJECT" : "INVALID_INPUT", "数值必须有限。", "Expected a finite number.");
      return value;
    }
    if (!Number.isInteger(value) || Number.isSafeInteger(value)) return value;
    const token = context?.source;
    if (token && !/^-?\d+$/.test(token)) return value;
    if (!token || !rawJSON) {
      failure = projectError("UNSUPPORTED_FORMAT", "当前运行环境无法无损读取大整数，请升级运行环境。",
        "Update the runtime to read large integers without precision loss.");
      return value;
    }
    const integer = token.length <= 20 ? BigInt(token) : undefined;
    if (integer === undefined || integer < -(1n << 63n) || integer >= (1n << 64n)) {
      failure = projectError(packet ? "CORRUPT_PROJECT" : "LIMIT_EXCEEDED",
        "整数超出 64 位范围。", "Integer outside the 64-bit range.");
      return value;
    }
    return rawJSON(token);
  }

  try {
    // Ordinary packets can contain many thousands of entries. Skip the full
    // reviver walk unless a number or Unicode escape may require it.
    const value = JSON.parse(text, packet && !needsReviver.test(text) ? undefined : revive) as T;
    return failure ? { ok: false, error: failure } : { ok: true, value };
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    const message = getLocale() === "en-US"
      ? packet ? "The project header contains invalid JSON." : "Enter valid JSON. Enclose text in double quotes."
      : packet ? "工程描述中的 JSON 无效。" : "请输入有效的 JSON，文本需用双引号括起。";
    return { ok: false, error: new AppError(packet ? "CORRUPT_PROJECT" : "INVALID_INPUT", message, { cause }) };
  }
}

/** Preserve the original native syntax exception and numeric RangeError for legacy callers. */
export function parseProjectJson<T>(text: string, packet = false): T {
  // Legacy callers may read an entire property dictionary, not one input field.
  const parsed = readJson<T>(text, packet);
  if (parsed.ok) return parsed.value;
  if (parsed.error.cause instanceof SyntaxError) throw parsed.error.cause;
  throw asRangeError(parsed.error);
}
