import { compositeFrame } from "./compositor";
import type { PixelDocument, Pixels } from "./types";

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
  atlasWidth: number;
  atlasHeight: number;
  atlasPixels: Pixels;
  fntText: string;
  glyphs: BmfontGlyph[];
  lineHeight: number;
  base: number;
};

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
  const chars = Array.from(options.charset);
  const pad = Math.max(0, Math.min(8, Math.round(options.padding)));
  const spacing = Math.max(-4, Math.min(32, Math.round(options.letterSpacing)));
  const spaceAdv = Math.max(1, Math.min(doc.width * 2, Math.round(options.spaceAdvance)));
  const count = Math.min(chars.length, doc.frames.length);

  type RawGlyph = {
    char: string;
    codePoint: number;
    frameIndex: number;
    framePixels: Pixels;
    srcX: number;
    srcY: number;
    w: number;
    h: number;
    xoffset: number;
    yoffset: number;
    xadvance: number;
  };

  const items: RawGlyph[] = [];
  for (let i = 0; i < count; i++) {
    const ch = chars[i];
    const codePoint = ch.codePointAt(0) ?? 32;
    const framePixels = compositeFrame(doc, i, { forExport: true });
    const bounds = findOpaqueBounds(framePixels, doc.width, doc.height);
    if (!bounds) {
      items.push({
        char: ch,
        codePoint,
        frameIndex: i,
        framePixels,
        srcX: 0,
        srcY: 0,
        w: 0,
        h: 0,
        xoffset: 0,
        yoffset: 0,
        xadvance: ch === " " ? spaceAdv : Math.max(1, (options.autoAdvance ? spaceAdv : doc.width) + spacing),
      });
    } else if (options.autoAdvance) {
      items.push({
        char: ch,
        codePoint,
        frameIndex: i,
        framePixels,
        srcX: bounds.x,
        srcY: bounds.y,
        w: bounds.w,
        h: bounds.h,
        xoffset: 0,
        yoffset: bounds.y,
        xadvance: Math.max(1, bounds.w + spacing),
      });
    } else {
      items.push({
        char: ch,
        codePoint,
        frameIndex: i,
        framePixels,
        srcX: 0,
        srcY: 0,
        w: doc.width,
        h: doc.height,
        xoffset: 0,
        yoffset: 0,
        xadvance: Math.max(1, doc.width + spacing),
      });
    }
  }

  const cols = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, items.length))));
  const cellW = doc.width + pad * 2;
  const cellH = doc.height + pad * 2;
  const rows = Math.max(1, Math.ceil(items.length / cols));
  const atlasWidth = Math.max(1, cols * cellW);
  const atlasHeight = Math.max(1, rows * cellH);
  const atlasPixels = new Uint8ClampedArray(atlasWidth * atlasHeight * 4);

  const glyphs: BmfontGlyph[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const dstX = col * cellW + pad;
    const dstY = row * cellH + pad;
    for (let y = 0; y < item.h; y++) {
      for (let x = 0; x < item.w; x++) {
        const s = ((item.srcY + y) * doc.width + (item.srcX + x)) * 4;
        const d = ((dstY + y) * atlasWidth + (dstX + x)) * 4;
        atlasPixels[d] = item.framePixels[s];
        atlasPixels[d + 1] = item.framePixels[s + 1];
        atlasPixels[d + 2] = item.framePixels[s + 2];
        atlasPixels[d + 3] = item.framePixels[s + 3];
      }
    }
    glyphs.push({
      char: item.char,
      codePoint: item.codePoint,
      frameIndex: item.frameIndex,
      x: dstX,
      y: dstY,
      width: item.w,
      height: item.h,
      xoffset: item.xoffset,
      yoffset: item.yoffset,
      xadvance: item.xadvance,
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
    fntText: lines.join("\n") + "\n",
    glyphs,
    lineHeight,
    base,
  };
}

/** Renders a live sample string using a built BMFont atlas for instant dialog preview. */
export function renderBmfontSample(
  built: BmfontBuildResult,
  text: string,
): { width: number; height: number; pixels: Pixels } {
  const byChar = new Map(built.glyphs.map((g) => [g.char, g]));
  const lines = text.split(/\r?\n/);
  const lineWidths = lines.map((line) =>
    Array.from(line).reduce((sum, ch) => sum + (byChar.get(ch)?.xadvance ?? Math.max(4, Math.floor(built.lineHeight / 2))), 0),
  );
  const width = Math.max(1, Math.min(1024, ...lineWidths));
  const height = Math.max(1, Math.min(512, lines.length * built.lineHeight));
  const pixels = new Uint8ClampedArray(width * height * 4);

  for (let row = 0; row < lines.length; row++) {
    let cursorX = 0;
    const baseY = row * built.lineHeight;
    for (const ch of Array.from(lines[row])) {
      const g = byChar.get(ch);
      if (!g) {
        cursorX += Math.max(4, Math.floor(built.lineHeight / 2));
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
