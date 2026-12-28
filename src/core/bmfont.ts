import { compositeFrame } from "./compositor";
import type { PixelDocument, Pixels } from "./types";

/** Use the same browser-safe stem for the descriptor and both downloads. */
export function bmfontDownloadStem(name: string): string {
  const stem = name.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "");
  if (!stem) return "PixelFont";
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem) ? "_" + stem : stem;
}

export type BmfontPreset = {
  id: string;
  labelZh: string;
  labelEn: string;
  charset: string;
};

export const BMFONT_PRESET_CHARSETS: readonly BmfontPreset[] = [
  {
    id: "digits",
    labelZh: "伤害数字与符号 (0-9 + - . ! ?)",
    labelEn: "Damage Digits & Symbols",
    charset: "0123456789+-.,:!?",
  },
  {
    id: "upper",
    labelZh: "大写字母 + 数字 (A-Z 0-9)",
    labelEn: "Uppercase + Digits",
    charset: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-.,:!? ",
  },
  {
    id: "ascii",
    labelZh: "完整可见 ASCII (32..126)",
    labelEn: "Full Printable ASCII",
    charset: " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~",
  },
];

export type BmfontOptions = {
  fontName: string;
  /** Ordered characters mapped 1:1 to frames 0..N-1. */
  charset: string;
  /** Trim horizontal empty margins per glyph for proportional spacing (false = monospace). */
  autoAdvance: boolean;
  /** Extra horizontal pixels between glyphs. */
  letterSpacing: number;
  /** Pixel advance for empty/space glyphs. */
  spaceAdvance: number;
  /** Padding around each glyph inside the packed atlas PNG. */
  padding: number;
  /** Filename referenced in the `.fnt` `page id=0 file="..."` header. */
  pngFileName: string;
};

export type BmfontGlyph = {
  char: string;
  codePoint: number;
  frameIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  xoffset: number;
  yoffset: number;
  xadvance: number;
};

export type BmfontBuildResult = {
  duplicate?: { char: string; first: number; second: number };
  overLimit?: boolean;
  atlasWidth: number;
  atlasHeight: number;
  atlasPixels: Pixels;
  fntText: string;
  glyphs: BmfontGlyph[];
  lineHeight: number;
  base: number;
};

// Keep the single-page budget aligned with exporters/bmfont.rs.
export const BMFONT_MAX_SIDE = 4096;
const MAX_WORKING_BYTES = 128 * 1024 * 1024;
const MAX_PREVIEW_SIDE = 1024;

function findOpaqueBounds(pixels: Pixels, width: number, height: number): { x: number; y: number; w: number; h: number } | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX >= minX ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null;
}

/**
 * Packs PixelPen frames 0..N-1 into a crisp AngelCode BMFont (`.fnt` + RGBA atlas)
 * compatible with Godot FontFile, Unity TextMeshPro, Phaser, PixiJS, and Raylib.
 */
export function buildBmfontAtlas(doc: PixelDocument, options: BmfontOptions): BmfontBuildResult {
  const chars: string[] = [];
  for (const ch of options.charset) {
    if (chars.length === doc.frames.length) break;
    chars.push(ch);
  }
  const pad = Math.max(0, Math.min(8, Math.round(options.padding)));
  const spacing = Math.max(-4, Math.min(32, Math.round(options.letterSpacing)));
  const spaceAdv = Math.max(1, Math.min(doc.width * 2, Math.round(options.spaceAdvance)));
  const count = chars.length;
  const mapped = new Map<string, number>();
  let duplicate: BmfontBuildResult["duplicate"];
  for (let i = 0; i < count; i++) {
    const first = mapped.get(chars[i]);
    if (first !== undefined) {
      duplicate = { char: chars[i], first, second: i };
      break;
    }
    mapped.set(chars[i], i);
  }

  const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
  const rows = Math.ceil(count / cols);
  const cellW = doc.width + pad * 2;
  const cellH = doc.height + pad * 2;
  const atlasWidth = count ? cols * cellW : 1;
  const atlasHeight = count ? rows * cellH : 1;
  const workingBytes = (atlasWidth * atlasHeight + (count ? doc.width * doc.height : 0)) * 4;
  if (atlasWidth > BMFONT_MAX_SIDE || atlasHeight > BMFONT_MAX_SIDE
      || !Number.isSafeInteger(workingBytes) || workingBytes > MAX_WORKING_BYTES) {
    return {
      atlasWidth, atlasHeight, atlasPixels: new Uint8ClampedArray(0), overLimit: true,
      duplicate, glyphs: [], fntText: "", lineHeight: doc.height, base: doc.height,
    };
  }

  // Copy each glyph straight to its final cell. Linked and blank frames must
  // never make us retain an array of full-canvas composites.
  const atlasPixels = new Uint8ClampedArray(atlasWidth * atlasHeight * 4);
  const glyphs: BmfontGlyph[] = [];
  for (let i = 0; i < count; i++) {
    const ch = chars[i];
    const frame = compositeFrame(doc, i, { forExport: true });
    const bounds = findOpaqueBounds(frame, doc.width, doc.height);
    const src = bounds && !options.autoAdvance ? { x: 0, y: 0, w: doc.width, h: doc.height }
      : bounds ?? { x: 0, y: 0, w: 0, h: 0 };
    const advance = bounds ? src.w : options.autoAdvance ? spaceAdv : doc.width;
    const x = (i % cols) * cellW + pad;
    const y = Math.floor(i / cols) * cellH + pad;
    for (let row = 0; row < src.h; row++) {
      const start = ((src.y + row) * doc.width + src.x) * 4;
      atlasPixels.set(frame.subarray(start, start + src.w * 4), ((y + row) * atlasWidth + x) * 4);
    }
    glyphs.push({
      char: ch, codePoint: ch.codePointAt(0) ?? 32, frameIndex: i,
      x, y, width: src.w, height: src.h, xoffset: 0, yoffset: src.y,
      xadvance: !bounds && ch === " " ? spaceAdv : Math.max(1, advance + spacing),
    });
  }

  const lineHeight = doc.height;
  const base = doc.height;
  const safeFace = options.fontName.replace(/"/g, "'").trim() || "PixelPenFont";
  const safePng = options.pngFileName.replace(/"/g, "'").trim() || `${safeFace}.png`;

  const lines = [
    `info face="${safeFace}" size=${lineHeight} bold=0 italic=0 charset="" unicode=1 stretchH=100 smooth=0 aa=1 padding=${pad},${pad},${pad},${pad} spacing=${Math.max(0, spacing)},0 outline=0`,
    `common lineHeight=${lineHeight} base=${base} scaleW=${atlasWidth} scaleH=${atlasHeight} pages=1 packed=0 alphaChnl=0 redChnl=4 greenChnl=4 blueChnl=4`,
    `page id=0 file="${safePng}"`,
    `chars count=${glyphs.length}`,
    ...glyphs.map((g) =>
      `char id=${g.codePoint} x=${g.x} y=${g.y} width=${g.width} height=${g.height} xoffset=${g.xoffset} yoffset=${g.yoffset} xadvance=${g.xadvance} page=0 chnl=15`,
    ),
  ];

  return {
    atlasWidth,
    atlasHeight,
    atlasPixels,
    duplicate,
    fntText: duplicate ? "" : lines.join("\n") + "\n",
    glyphs,
    lineHeight,
    base,
  };
}

/** Keep the preview canvas small without resizing the exported page. */
export function bmfontAtlasPreview(built: BmfontBuildResult) {
  if (built.overLimit) return { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  const { atlasWidth: w, atlasHeight: h, atlasPixels } = built;
  const step = Math.ceil(Math.max(w, h) / MAX_PREVIEW_SIDE);
  if (step <= 1) return { width: w, height: h, pixels: atlasPixels };
  const width = Math.ceil(w / step);
  const height = Math.ceil(h / step);
  const pixels = new Uint8ClampedArray(width * height * 4);
  const source = new Uint32Array(atlasPixels.buffer, atlasPixels.byteOffset, w * h);
  const target = new Uint32Array(pixels.buffer);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      target[y * width + x] = source[(y * w + x) * step];
    }
  }
  return { width, height, pixels };
}

/** Renders a live sample string using a built BMFont atlas for instant dialog preview. */
export function renderBmfontSample(
  built: BmfontBuildResult,
  text: string,
): { width: number; height: number; pixels: Pixels } {
  if (built.duplicate || built.overLimit) return { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  const byChar = new Map(built.glyphs.map((g) => [g.char, g]));
  const lines = text.split(/\r?\n/);
  const height = Math.max(1, Math.min(512, lines.length * built.lineHeight));
  const missingAdvance = Math.max(4, Math.floor(built.lineHeight / 2));
  const rows = Math.min(lines.length, Math.ceil(height / built.lineHeight));
  let width = 1;
  for (let row = 0; row < rows && width < 1024; row++) {
    let cursor = 0;
    for (const ch of lines[row]) {
      const glyph = byChar.get(ch);
      // Negative spacing advances the pen inside the last glyph's ink.
      if (glyph) width = Math.max(width, cursor + glyph.xoffset + glyph.width);
      cursor += glyph?.xadvance ?? missingAdvance;
      width = Math.min(1024, Math.max(width, cursor));
      if (width === 1024) break;
    }
  }
  const pixels = new Uint8ClampedArray(width * height * 4);

  for (let row = 0; row < rows; row++) {
    let cursorX = 0;
    const baseY = row * built.lineHeight;
    for (const ch of lines[row]) {
      if (cursorX >= width) break;
      const g = byChar.get(ch);
      if (!g) {
        cursorX += missingAdvance;
        continue;
      }
      for (let y = 0; y < g.height; y++) {
        const dy = baseY + g.yoffset + y;
        if (dy < 0 || dy >= height) continue;
        for (let x = 0; x < g.width; x++) {
          const dx = cursorX + g.xoffset + x;
          if (dx < 0 || dx >= width) continue;
          const s = ((g.y + y) * built.atlasWidth + (g.x + x)) * 4;
          if (built.atlasPixels[s + 3] === 0) continue;
          const d = (dy * width + dx) * 4;
          pixels[d] = built.atlasPixels[s];
          pixels[d + 1] = built.atlasPixels[s + 1];
          pixels[d + 2] = built.atlasPixels[s + 2];
          pixels[d + 3] = built.atlasPixels[s + 3];
        }
      }
      cursorX += g.xadvance;
    }
  }
  return { width, height, pixels };
}
