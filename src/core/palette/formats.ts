import { formatColor, packRgba, tryParseColor, readColor, unpackRgba, writeColor } from "./color";
import { asserting, invalid, valid, type ValidationResult } from "../validation";
import type { RgbaImage } from "./color";

export type GimpPalette = { colors: string[]; name?: string; columns?: number };

function getLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/).map((line) => line.trim());
}

function parseRgbLine(line: string, labelAllowed: boolean, row: number): ValidationResult<string> {
  const fields = line.split(/\s+/);
  if (fields.length < 3 || (!labelAllowed && fields.length !== 3)
    || !fields.slice(0, 3).every((value) => /^\d+$/.test(value) && Number(value) <= 255)) {
    return invalid("INVALID_INPUT", "palette.rgb", "colors", { limit: 255 }, row);
  }
  return valid(formatColor(packRgba(Number(fields[0]), Number(fields[1]), Number(fields[2]), 255)));
}

function validColumns(text: string) {
  return /^\d+$/.test(text) && Number(text) <= 255;
}

export function tryParseGpl(text: string): ValidationResult<GimpPalette> {
  const lines = getLines(text);
  if (lines[0] !== "GIMP Palette") return invalid("UNSUPPORTED_FORMAT", "palette.gplHeader", "header", {}, 1);
  const result: GimpPalette = { colors: [] };
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("Name:")) result.name = line.slice("Name:".length).trim();
    else if (line.startsWith("Columns:")) {
      const columns = line.slice("Columns:".length).trim();
      if (!validColumns(columns)) return invalid("INVALID_INPUT", "palette.columns", "columns", { limit: 255 }, i + 1);
      result.columns = Number(columns);
    } else {
      const color = parseRgbLine(line, true, i + 1);
      if (!color.ok) return color;
      result.colors.push(color.value);
    }
  }
  return valid(result);
}

export function tryParseHex(text: string): ValidationResult<string[]> {
  const colors: string[] = [];
  for (const [i, line] of getLines(text).entries()) {
    if (!line || /^(?:;|\/\/|#(?:\s|$))/.test(line)) continue;
    const color = tryParseColor(line);
    if (color === undefined) return invalid("INVALID_INPUT", "palette.hex", "colors", {}, i + 1);
    colors.push(formatColor(color));
  }
  return valid(colors);
}

export function tryParsePal(text: string): ValidationResult<string[]> {
  const lines = getLines(text);
  while (lines.length > 3 && lines[lines.length - 1] === "") lines.pop();
  const [header, version, count, ...rows] = lines;
  if (header !== "JASC-PAL" || version !== "0100") {
    return invalid("UNSUPPORTED_FORMAT", "palette.palHeader", header !== "JASC-PAL" ? "header" : "version", {}, header !== "JASC-PAL" ? 1 : 2);
  }
  if (!/^\d+$/.test(count ?? "") || Number(count) !== rows.length) {
    return invalid("INVALID_INPUT", "palette.count", "count", { count: rows.length }, 3);
  }
  const colors: string[] = [];
  for (const [i, line] of rows.entries()) {
    const parsed = parseRgbLine(line, false, i + 4);
    if (!parsed.ok) return parsed;
    colors.push(parsed.value);
  }
  return valid(colors);
}

/** Keep empty palettes round-trippable, but refuse to replace the editor's palette with one. */
export function tryImportPaletteText(text: string, suffix: string | undefined): ValidationResult<string[]> {
  const result = suffix === "gpl" ? tryParseGpl(text) : suffix === "pal" ? tryParsePal(text) : tryParseHex(text);
  if (!result.ok) return result;
  const colors = Array.isArray(result.value) ? result.value : result.value.colors;
  return colors.length ? valid(colors) : invalid("INVALID_INPUT", "palette.empty", "colors");
}

function serializeColors(colors: readonly string[], rgb: boolean): ValidationResult<string[]> {
  const lines: string[] = [];
  for (const [i, color] of colors.entries()) {
    const parsed = tryParseColor(color);
    if (parsed === undefined) return invalid("INVALID_INPUT", "palette.hex", "colors", {}, i + 1);
    if (rgb) {
      const [r, g, b, a] = unpackRgba(parsed);
      if (a !== 255) return invalid("INVALID_INPUT", "palette.opaque", "colors", {}, i + 1);
      lines.push(`${r} ${g} ${b}`);
    } else lines.push(formatColor(parsed).slice(1) + "\n");
  }
  return valid(lines);
}

export function trySerializeGpl(palette: { colors: readonly string[]; name?: string; columns?: number }): ValidationResult<string> {
  const name = (palette.name ?? "PixelPen").trim();
  if (/[\r\n]/.test(name)) return invalid("INVALID_INPUT", "palette.name", "name");
  const header = ["GIMP Palette", `Name: ${name}`];
  if (palette.columns !== undefined) {
    if (!validColumns(String(palette.columns))) return invalid("INVALID_INPUT", "palette.columns", "columns", { limit: 255 }, 3);
    header.push(`Columns: ${palette.columns}`);
  }
  const rows = serializeColors(palette.colors, true);
  return rows.ok ? valid([...header, "#", ...rows.value].join("\n") + "\n") : rows;
}

export function trySerializeHex(colors: readonly string[]): ValidationResult<string> {
  const rows = serializeColors(colors, false);
  return rows.ok ? valid(rows.value.join("")) : rows;
}

export function trySerializePal(colors: readonly string[]): ValidationResult<string> {
  const rows = serializeColors(colors, true);
  return rows.ok ? valid(["JASC-PAL", "0100", String(colors.length), ...rows.value].join("\r\n") + "\r\n") : rows;
}

/** Read a decoded PNG strip from left to right or top to bottom. */
export function tryParsePaletteStrip(image: RgbaImage): ValidationResult<string[]> {
  const { width, height, pixels } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || (width !== 1 && height !== 1) || pixels.length !== width * height * 4) {
    return invalid("INVALID_INPUT", "palette.strip", "dimensions", { width, height });
  }
  return valid(Array.from({ length: width * height }, (_, i) => formatColor(readColor(pixels, i * 4))));
}

/** Produce raw RGBA for a PNG encoder. */
export function tryCreatePaletteStrip(colors: readonly string[], orientation: "row" | "column" = "row"): ValidationResult<RgbaImage> {
  if (colors.length === 0) return invalid("INVALID_INPUT", "palette.empty", "colors");
  const pixels = new Uint8ClampedArray(colors.length * 4);
  for (const [i, color] of colors.entries()) {
    const parsed = tryParseColor(color);
    if (parsed === undefined) return invalid("INVALID_INPUT", "palette.hex", "colors", {}, i + 1);
    writeColor(pixels, i * 4, parsed);
  }
  return valid({ width: orientation === "row" ? colors.length : 1, height: orientation === "row" ? 1 : colors.length, pixels });
}

export const parseGpl = asserting(tryParseGpl);
export const parsePal = asserting(tryParsePal);
export const parseHex = asserting(tryParseHex);
export const parsePaletteStrip = asserting(tryParsePaletteStrip);
export const serializeGpl = asserting(trySerializeGpl);
export const serializePal = asserting(trySerializePal);
export const serializeHex = asserting(trySerializeHex);
export const createPaletteStrip = asserting(tryCreatePaletteStrip);
