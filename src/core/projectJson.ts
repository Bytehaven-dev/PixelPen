// Rust stores property integers as i64/u64. Keep those tokens intact through
// JSON.stringify (packet encoding, budget checks and the JSON property editor).
const rawJSON = (JSON as typeof JSON & { rawJSON?: (source: string) => unknown }).rawJSON;
const largeToken = /(?:^|:|,|\[)\s*-?\d{16,}\s*(?:[,}\]]|$)/;

function reviveNumber(_key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== "number") return value;
  if (!Number.isFinite(value)) throw new RangeError("数值必须有限。 / Expected a finite number.");
  if (!Number.isInteger(value) || Number.isSafeInteger(value)) return value;
  const token = context?.source;
  if (token && !/^-?\d+$/.test(token)) return value;
  if (!token || !rawJSON) {
    throw new RangeError("当前运行环境无法无损读取大整数，请升级运行环境。 / Update the runtime to read large integers without precision loss.");
  }
  const integer = token.length <= 20 ? BigInt(token) : undefined;
  if (integer === undefined || integer < -(1n << 63n) || integer >= (1n << 64n)) {
    throw new RangeError("整数超出 64 位范围。 / Integer outside the 64-bit range.");
  }
  return rawJSON(token);
}

export function parseProjectJson<T>(text: string, packet = false): T {
  // Ordinary packets can contain many thousands of entries. Skip the full
  // reviver walk unless one of their numeric tokens may require it.
  return JSON.parse(text, packet && !largeToken.test(text) ? undefined : reviveNumber) as T;
}
