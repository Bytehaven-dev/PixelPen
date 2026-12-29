import type { BmfontGlyph } from "./bmfont";
import type { Slice9 } from "./types";

export type ButtonGlyph = Pick<BmfontGlyph, "x" | "y" | "width" | "height" | "xoffset" | "yoffset" | "xadvance">;
export type ButtonFont = {
  lineHeight: number;
  glyphs: ReadonlyMap<string, ButtonGlyph>;
  kerning?: ReadonlyMap<string, number>;
};

function missing(glyph: ButtonGlyph | undefined, ch: string) {
  return !glyph || ((!glyph.width || !glyph.height) && ch.trim() !== "");
}

/** A blank non-space frame is mapped in the descriptor but still has no printable glyph. */
export function missingSampleGlyphs(glyphs: readonly BmfontGlyph[], text: string) {
  const mapped = new Map(glyphs.map(g => [g.char, g]));
  return Array.from(new Set(text)).filter(ch => ch !== "\n" && ch !== "\r" && missing(mapped.get(ch), ch));
}

export function describeMissing(chars: readonly string[]) {
  return chars.map(ch => {
    const code = "U+" + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return ch.trim() ? `${ch} ${code}` : code;
  }).join(" · ");
}

export type ButtonLine = {
  text: string;
  missing: string[];
  width: number;
  height: number;
  placements: { x: number; y: number; glyph?: ButtonGlyph; advance: number }[];
};

/** Measure before clipping. Negative bearings, overhang and trailing advances all need space. */
export function measureButtonLine(font: ButtonFont, text: string): ButtonLine {
  const absent = new Set<string>();
  const placements: ButtonLine["placements"] = [];
  let cursor = 0, left = 0, right = 0, top = 0, bottom = font.lineHeight;
  let previous = "";
  for (const ch of text) {
    const glyph = font.glyphs.get(ch);
    if (previous) cursor += font.kerning?.get(previous + ch) ?? 0;
    const advance = glyph?.xadvance ?? Math.max(4, Math.floor(font.lineHeight / 2));
    if (missing(glyph, ch)) {
      // The placeholder is for positioning only. Never report it as a reliable fit.
      absent.add(ch);
      placements.push({ x: cursor, y: 0, advance });
    } else if (glyph?.width && glyph.height) {
      const x = cursor + glyph.xoffset, y = glyph.yoffset;
      placements.push({ x, y, advance, glyph });
      left = Math.min(left, x);
      right = Math.max(right, x + glyph.width);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + glyph.height);
    }
    cursor += advance;
    right = Math.max(right, cursor);
    previous = ch;
  }
  for (const item of placements) {
    item.x -= left;
    item.y -= top;
  }
  return { text, missing: [...absent], width: right - left, height: bottom - top, placements };
}

/** Content padding is independent of the cuts used to stretch the background texture. */
export function checkButtonFit(line: ButtonLine, padding: Slice9, width: number, height: number) {
  const minWidth = line.width + padding.l + padding.r;
  const minHeight = line.height + padding.t + padding.b;
  return {
    x: padding.l + Math.floor((width - minWidth) / 2),
    y: padding.t + Math.floor((height - minHeight) / 2),
    size: line.missing.length ? null : {
      minWidth, minHeight,
      overflowX: Math.max(0, minWidth - width),
      overflowY: Math.max(0, minHeight - height),
    },
  };
}
