import { formatColor, packRgba, parseColor, readColor, unpackRgba, writeColor } from "./color";
import type { RgbaImage } from "./color";

export type GimpPalette = { colors: string[]; name?: string; columns?: number };

function getLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/).map((line) => line.trim());
}

function parseRgbLine(line: string, labelAllowed: boolean): string {
  const fields = line.split(/\s+/);
  if (fields.length < 3 || (!labelAllowed && fields.length !== 3)
    || !fields.slice(0, 3).every((value) => /^\d+$/.test(value) && Number(value) <= 255)) {
    throw new RangeError(`无效的 RGB 调色板行 ${JSON.stringify(line)}。`);
  }
  return formatColor(packRgba(Number(fields[0]), Number(fields[1]), Number(fields[2]), 255));
}

function serializeRgbLine(color: string): string {
  const [r, g, b, a] = unpackRgba(parseColor(color));
  if (a !== 255) throw new RangeError("GPL 和 JASC-PAL 只支持不透明的 RGB 色值。");
  return `${r} ${g} ${b}`;
}

function parseColumns(text: string): number {
  if (!/^\d+$/.test(text) || Number(text) > 255) throw new RangeError("GPL 列数须为 0 到 255 的整数。");
  return Number(text);
}

export function parseGpl(text: string): GimpPalette {
  const [header, ...body] = getLines(text);
  if (header !== "GIMP Palette") throw new RangeError("文件缺少 GIMP Palette 标头。");
  const result: GimpPalette = { colors: [] };
  for (const line of body) {
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("Name:")) result.name = line.slice("Name:".length).trim();
    else if (line.startsWith("Columns:")) result.columns = parseColumns(line.slice("Columns:".length).trim());
    else result.colors.push(parseRgbLine(line, true));
  }
  return result;
}

export function serializeGpl(palette: { colors: readonly string[]; name?: string; columns?: number }): string {
  const name = (palette.name ?? "PixelPen").trim();
  if (/[\r\n]/.test(name)) throw new RangeError("GPL 调色板名称须为单行文本。");
  const header = ["GIMP Palette", `Name: ${name}`];
  if (palette.columns !== undefined) header.push(`Columns: ${parseColumns(String(palette.columns))}`);
  return [...header, "#", ...palette.colors.map(serializeRgbLine)].join("\n") + "\n";
}

export function parseHex(text: string): string[] {
  return getLines(text).filter((line) => line && !/^(?:;|\/\/|#(?:\s|$))/.test(line))
    .map((line) => formatColor(parseColor(line)));
}

export function serializeHex(colors: readonly string[]): string {
  return colors.map((color) => formatColor(parseColor(color)).slice(1) + "\n").join("");
}

export function parsePal(text: string): string[] {
  const lines = getLines(text);
  while (lines.length > 3 && lines[lines.length - 1] === "") lines.pop();
  const [header, version, count, ...rows] = lines;
  if (header !== "JASC-PAL" || version !== "0100") throw new RangeError("仅支持 JASC-PAL 0100 文本格式。");
  if (!/^\d+$/.test(count ?? "") || Number(count) !== rows.length) {
    throw new RangeError("JASC-PAL 声明的色块数量与文件内容不符。");
  }
  return rows.map((line) => parseRgbLine(line, false));
}

export function serializePal(colors: readonly string[]): string {
  return ["JASC-PAL", "0100", String(colors.length), ...colors.map(serializeRgbLine)].join("\r\n") + "\r\n";
}

/** Read a decoded PNG strip from left to right or top to bottom. */
export function parsePaletteStrip(image: RgbaImage): string[] {
  const { width, height, pixels } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || (width !== 1 && height !== 1) || pixels.length !== width * height * 4) {
    throw new RangeError("调色板图像须为 1×N 或 N×1 的 RGBA 条。");
  }
  return Array.from({ length: width * height }, (_, i) => formatColor(readColor(pixels, i * 4)));
}

/** Produce raw RGBA for a PNG encoder. */
export function createPaletteStrip(colors: readonly string[], orientation: "row" | "column" = "row"): RgbaImage {
  if (colors.length === 0) throw new RangeError("调色板图像至少需要一个色块。");
  const pixels = new Uint8ClampedArray(colors.length * 4);
  colors.forEach((color, index) => writeColor(pixels, index * 4, parseColor(color)));
  return { width: orientation === "row" ? colors.length : 1, height: orientation === "row" ? 1 : colors.length, pixels };
}
