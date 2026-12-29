import { AppError, type Result } from "./errors";
import { BMFONT_MAX_SIDE } from "./bmfont";
import type { ButtonFont, ButtonGlyph } from "./buttonFit";
import { pixelFonts } from "./drawing/pixelFonts";
import type { PixelFontId } from "./drawing/pixelFonts";
import { rasterizePixelText } from "./drawing/pixelText";
import { getLocale } from "./i18n";

/** Build one strip from the same bitmaps used by Pixel Text. Each cell has a fixed advance. */
export function builtinButtonFont(id: PixelFontId) {
  const { w, h, glyphs } = pixelFonts[id];
  const chars = Object.keys(glyphs);
  const image = rasterizePixelText(chars.join(""), { font: id, letterSpacing: 0 });
  const font: ButtonFont = {
    lineHeight: h,
    glyphs: new Map(chars.map((ch, i) => [ch, {
      x: i * w, y: 0, width: w, height: h, xoffset: 0, yoffset: 0, xadvance: w,
    }])),
  };
  return { image, font };
}

function failure(zh: string, en: string, code: "INVALID_INPUT" | "LIMIT_EXCEEDED" | "IO" | "CANCELLED" = "INVALID_INPUT",
  cause?: unknown): Result<never> {
  return { ok: false, error: new AppError(code, getLocale() === "en-US" ? en : zh, { cause }) };
}

function invalid() {
  return failure("需要有效的单页文本 BMFont（未打包的 RGBA 图集）。", "Expected a single-page text BMFont with an unpacked RGBA atlas.");
}

const MAX_DESCRIPTOR = 4 * 1024 * 1024;

/** Read AngelCode text descriptors only. The page name is compared, never opened as a path. */
export function tryParseButtonFont(source: string, pngName: string, width: number, height: number): Result<ButtonFont> {
  if (source.length > MAX_DESCRIPTOR || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1 || width > BMFONT_MAX_SIDE || height > BMFONT_MAX_SIDE) return invalid();
  const glyphs = new Map<string, ButtonGlyph>(), kerning = new Map<string, number>();
  let lineHeight = 0, page = "", count = -1, pairCount = -1;
  for (const row of source.split(/\r\n?|\n/)) {
    const kind = row.trimStart().match(/^\w+/)?.[0];
    if (!kind) continue;
    const fields = new Map<string, string>();
    for (const match of row.matchAll(/\s(\w+)=\s*(?:"([^"]*)"|([^\s"]+))/g)) {
      fields.set(match[1], match[2] ?? match[3]);
    }
    function int(key: string, min = 0, max = BMFONT_MAX_SIDE) {
      const raw = fields.get(key);
      if (!raw || !/^-?\d+$/.test(raw)) return undefined;
      const value = Number(raw);
      return value >= min && value <= max ? value : undefined;
    }
    function character(key: string) {
      const id = int(key, 0, 0x10ffff);
      return id === undefined || (id >= 0xd800 && id <= 0xdfff) ? undefined : String.fromCodePoint(id);
    }
    if (kind === "common") {
      const size = int("lineHeight", 1);
      if (lineHeight || !size || int("pages") !== 1 || (fields.has("packed") && int("packed") !== 0)) return invalid();
      if (int("scaleW", 1) !== width || int("scaleH", 1) !== height) {
        return failure("PNG 尺寸与 .fnt 中的图集尺寸不符。", "PNG dimensions do not match the .fnt atlas size.");
      }
      lineHeight = size;
    } else if (kind === "page") {
      const name = fields.get("file")?.split(/[\\/]/).at(-1);
      if (page || int("id") !== 0 || !name) return invalid();
      page = name;
    } else if (kind === "chars") {
      const total = int("count", 1, 0x110000);
      if (total === undefined) return invalid();
      count = total;
    } else if (kind === "char") {
      const ch = character("id");
      const x = int("x"), y = int("y"), w = int("width"), h = int("height");
      const xoffset = int("xoffset", -BMFONT_MAX_SIDE), yoffset = int("yoffset", -BMFONT_MAX_SIDE);
      const xadvance = int("xadvance", 0, 32767);
      if (ch === undefined || glyphs.has(ch) || int("page") !== 0 || x === undefined || y === undefined
        || w === undefined || h === undefined || xoffset === undefined || yoffset === undefined || xadvance === undefined
        || x + w > width || y + h > height) return invalid();
      glyphs.set(ch, { x, y, width: w, height: h, xoffset, yoffset, xadvance });
    } else if (kind === "kernings") {
      const total = int("count", 0, 0x110000);
      if (total === undefined) return invalid();
      pairCount = total;
    } else if (kind === "kerning") {
      const first = character("first"), second = character("second"), amount = int("amount", -BMFONT_MAX_SIDE);
      if (first === undefined || second === undefined || amount === undefined) return invalid();
      kerning.set(first + second, amount);
    }
  }
  if (!lineHeight || !page || glyphs.size !== count || (pairCount >= 0 && kerning.size !== pairCount)) return invalid();
  if (page.normalize() !== pngName.normalize()) {
    return failure("图集名称不符，请选择 " + page, "Atlas name mismatch. Select " + page);
  }
  return { ok: true, value: { glyphs, lineHeight, kerning } };
}

type FontFiles = { font: ButtonFont; name: string; png: File; width: number; height: number };

/** Validate dimensions before asking the browser to allocate the decoded image. */
export async function tryReadButtonFont(files: readonly File[]): Promise<Result<FontFiles>> {
  const descriptor = files.find(file => /\.fnt$/i.test(file.name));
  const png = files.find(file => /\.png$/i.test(file.name));
  if (!descriptor || !png || files.length !== 2) {
    return failure("请同时选择一个 .fnt 和对应的 PNG 图集。", "Select one .fnt and its PNG atlas together.");
  }
  if (descriptor.size > MAX_DESCRIPTOR || png.size > 96 * 1024 * 1024) {
    return failure("文件过大，.fnt 上限 4 MiB，PNG 上限 96 MiB。", "File too large. Limits are 4 MiB for .fnt and 96 MiB for PNG.", "LIMIT_EXCEEDED");
  }
  let header: DataView, source: string;
  try {
    header = new DataView(await png.slice(0, 24).arrayBuffer());
    if (header.byteLength < 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a
      || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) {
      return failure("所选图集不是有效的 PNG。", "The atlas is not a valid PNG.");
    }
    source = await descriptor.text();
  } catch (cause) {
    if (cause instanceof Error && cause.name === "AbortError") return failure("已取消读取字体。", "Font loading cancelled.", "CANCELLED", cause);
    return failure("无法读取字体文件，请重新选择。", "Could not read the font files. Select them again.", "IO", cause);
  }
  const width = header.getUint32(16), height = header.getUint32(20);
  const parsed = tryParseButtonFont(source, png.name, width, height);
  if (!parsed.ok) return parsed;
  return { ok: true, value: { font: parsed.value, name: descriptor.name, png, width, height } };
}

// Preserve the original direct-return APIs for external callers.
export function parseButtonFont(...args: Parameters<typeof tryParseButtonFont>): ButtonFont {
  const result = tryParseButtonFont(...args);
  if (!result.ok) throw result.error;
  return result.value;
}

export async function readButtonFont(files: readonly File[]) {
  const result = await tryReadButtonFont(files);
  if (!result.ok) throw result.error;
  return result.value;
}
