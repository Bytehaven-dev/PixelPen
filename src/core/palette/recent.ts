import { formatColor, parseColor } from "./color";

/** Normalize RGBA hex and keep the newest occurrence of each color. */
export function pushRecentColor(list: readonly string[], hex: string, max = 12): string[] {
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError("最近颜色的上限必须为非负整数。");
  if (max === 0) return [];

  const color = parseColor(hex);
  const seen = new Set([color]);
  const next = [formatColor(color)];
  for (const entry of list) {
    if (next.length === max) break;
    const existing = parseColor(entry);
    if (seen.has(existing)) continue;
    seen.add(existing);
    next.push(formatColor(existing));
  }
  return next;
}
