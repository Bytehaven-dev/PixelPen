import { recordDiagnostic } from "../diagnostics";
import { formatColor, parseColor, tryParseColor } from "./color";
import { defaultPicker } from "./eyedropper";
import type { PickerOptions } from "./eyedropper";

export type ColorPreferences = { recent: string[]; favorites: string[]; picker: PickerOptions };

function readColors(raw: unknown, limit = Infinity) {
  const colors = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const value = tryParseColor(item);
      if (value === undefined) continue;
      colors.add(formatColor(value));
      if (colors.size === limit) break;
    }
  }
  return Array.from(colors);
}

export function readColorPreferences(raw: string | null): ColorPreferences {
  const defaults = { recent: [], favorites: [], picker: defaultPicker };
  if (!raw) return defaults;
  let data;
  try { data = JSON.parse(raw); } catch (error) { recordDiagnostic("color.preferencesParse", error, null); return defaults; }
  if (!data || typeof data !== "object") return defaults;
  return { recent: readColors(data.recent, 12), favorites: readColors(data.favorites), picker: {
    source: data.picker?.source === "layer" ? "layer" : "visible",
    ...(data.picker?.skin === "display" ? { skin: "display" } : {}),
    loupe: data.picker?.loupe !== false, keepAlpha: data.picker?.keepAlpha === true,
  } };
}

export function toggleFavorite(colors: string[], value: string) {
  const hex = formatColor(parseColor(value));
  return colors.includes(hex) ? colors.filter((item) => item !== hex) : [hex, ...colors];
}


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
