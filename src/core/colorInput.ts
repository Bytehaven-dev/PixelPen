import { formatColor, tryParseColor } from "./palette/color";

/** Keep partial text in the field until it describes a complete RGB or RGBA color. */
export function tryNormalizeColor(text: string): string | null {
  const value = tryParseColor(text);
  return value === undefined ? null : formatColor(value);
}
