import { compositeFrame } from "./compositor";
import type { PackingOptions, PixelDocument, Pixels } from "./types";

export type AtlasPreviewRect = {
  frameIndex: number;
  slot: number;
  x: number;
  y: number;
  w: number;
  h: number;
  duplicateOf?: number;
  empty: boolean;
};

export type AtlasPreviewResult = {
  width: number;
  height: number;
  pixels: Pixels;
  rects: AtlasPreviewRect[];
  totalFrames: number;
  uniqueSlots: number;
  deduplicatedCount: number;
  occupancyPct: number;
  vramBytes: number;
};

function nextPow2(value: number): number {
  let n = 1;
  while (n < value && n < 4096) n <<= 1;
  return n;
}

function hashRgba(pixels: Pixels, w: number, h: number): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < pixels.length; i++) {
    const b = pixels[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (Math.imul(h2, 33) ^ b) >>> 0;
  }
  return `${w}x${h}:${h1.toString(16)}:${h2.toString(16)}`;
}

function trimRgba(src: Pixels, w: number, h: number): { pixels: Pixels; w: number; h: number; empty: boolean } {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (src[(y * w + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { pixels: new Uint8ClampedArray(4), w: 1, h: 1, empty: true };
  }
  const tw = maxX - minX + 1;
  const th = maxY - minY + 1;
  const out = new Uint8ClampedArray(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const srcStart = ((minY + y) * w + minX) * 4;
    out.set(src.subarray(srcStart, srcStart + tw * 4), y * tw * 4);
  }
  return { pixels: out, w: tw, h: th, empty: false };
}

function scaleNearest(src: Pixels, w: number, h: number, scale: number): { pixels: Pixels; w: number; h: number } {
  if (scale <= 1) return { pixels: src, w, h };
  const sw = w * scale;
  const sh = h * scale;
  const out = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const sy = Math.floor(y / scale);
    for (let x = 0; x < sw; x++) {
      const sx = Math.floor(x / scale);
      const si = (sy * w + sx) * 4;
      const di = (y * sw + x) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = src[si + 3];
    }
  }
  return { pixels: out, w: sw, h: sh };
}

function blitWithExtrude(
  dest: Uint8ClampedArray,
  atlasW: number,
  atlasH: number,
  src: Pixels,
  srcW: number,
  srcH: number,
  dx: number,
  dy: number,
  extrude: number,
) {
  const minY = -extrude;
  const maxY = srcH + extrude;
  const minX = -extrude;
  const maxX = srcW + extrude;
  for (let oy = minY; oy < maxY; oy++) {
    const ty = dy + oy;
    if (ty < 0 || ty >= atlasH) continue;
    const sy = Math.max(0, Math.min(srcH - 1, oy));
    for (let ox = minX; ox < maxX; ox++) {
      const tx = dx + ox;
      if (tx < 0 || tx >= atlasW) continue;
      const sx = Math.max(0, Math.min(srcW - 1, ox));
      const si = (sy * srcW + sx) * 4;
      const di = (ty * atlasW + tx) * 4;
      dest[di] = src[si];
      dest[di + 1] = src[si + 1];
      dest[di + 2] = src[si + 2];
      dest[di + 3] = src[si + 3];
    }
  }
}

/**
 * Pure TypeScript real-time atlas packer preview matching PixelPen's PackingOptions
 * (layout, trim, dedup, padding, extrude, integer scale, POT & square constraints).
 */
export function buildAtlasPreview(
  doc: PixelDocument,
  options: PackingOptions,
  extra: { frame?: number; variantId?: string | null } = {},
): AtlasPreviewResult {
  const scale = Math.max(1, Math.min(8, Math.round(options.scale || 1)));
  const padding = Math.max(0, Math.min(8, Math.round(options.padding || 0)));
  const extrude = Math.max(0, Math.min(2, Math.round(options.extrude || 0)));
  const frameIndices = extra.frame !== undefined && extra.frame >= 0 && extra.frame < doc.frames.length
    ? [extra.frame]
    : doc.frames.map((_, idx) => idx);

  type SlotEntry = {
    slot: number;
    firstFrame: number;
    pixels: Pixels;
    w: number;
    h: number;
    empty: boolean;
    x: number;
    y: number;
  };

  const slots: SlotEntry[] = [];
  const hashToSlot = new Map<string, number>();
  const frameMapping: Array<{ frameIndex: number; slot: number; duplicateOf?: number; empty: boolean }> = [];

  for (const frameIndex of frameIndices) {
    const raw = compositeFrame(doc, frameIndex, { forExport: true, variantId: extra.variantId ?? null });
    const base = options.trim
      ? trimRgba(raw, doc.width, doc.height)
      : { pixels: raw, w: doc.width, h: doc.height, empty: false };
    const scaled = scaleNearest(base.pixels, base.w, base.h, scale);
    const key = options.dedup ? hashRgba(scaled.pixels, scaled.w, scaled.h) : "";
    const existingSlot = options.dedup ? hashToSlot.get(key) : undefined;
    if (existingSlot !== undefined) {
      frameMapping.push({
        frameIndex,
        slot: existingSlot,
        duplicateOf: slots[existingSlot].firstFrame,
        empty: base.empty,
      });
      continue;
    }
    const slot = slots.length;
    slots.push({
      slot,
      firstFrame: frameIndex,
      pixels: scaled.pixels,
      w: scaled.w,
      h: scaled.h,
      empty: base.empty,
      x: 0,
      y: 0,
    });
    if (options.dedup) hashToSlot.set(key, slot);
    frameMapping.push({ frameIndex, slot, empty: base.empty });
  }

  const border = extrude * 2;
  let atlasW = 1;
  let atlasH = 1;

  if (slots.length > 0) {
    if (options.layout === "stripH") {
      let cx = padding;
      let maxH = 0;
      for (const s of slots) {
        s.x = cx + extrude;
        s.y = padding + extrude;
        cx += s.w + border + padding;
        if (s.h + border > maxH) maxH = s.h + border;
      }
      atlasW = Math.max(1, cx);
      atlasH = Math.max(1, maxH + padding * 2);
    } else if (options.layout === "stripV") {
      let cy = padding;
      let maxW = 0;
      for (const s of slots) {
        s.x = padding + extrude;
        s.y = cy + extrude;
        cy += s.h + border + padding;
        if (s.w + border > maxW) maxW = s.w + border;
      }
      atlasW = Math.max(1, maxW + padding * 2);
      atlasH = Math.max(1, cy);
    } else if (options.layout === "grid") {
      const cols = Math.max(1, Math.min(slots.length, options.columns ?? Math.ceil(Math.sqrt(slots.length))));
      const rows = Math.ceil(slots.length / cols);
      const cellW = Math.max(...slots.map((s) => s.w)) + border;
      const cellH = Math.max(...slots.map((s) => s.h)) + border;
      for (let i = 0; i < slots.length; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        slots[i].x = padding + col * (cellW + padding) + extrude;
        slots[i].y = padding + row * (cellH + padding) + extrude;
      }
      atlasW = Math.max(1, padding + cols * (cellW + padding));
      atlasH = Math.max(1, padding + rows * (cellH + padding));
    } else {
      // Packed shelf algorithm (sorted by descending height for tight occupancy)
      const ordered = [...slots].sort((a, b) => (b.h - a.h) || (b.w - a.w) || (a.slot - b.slot));
      const totalArea = ordered.reduce((sum, s) => sum + (s.w + border + padding) * (s.h + border + padding), 0);
      const maxSlotW = Math.max(...ordered.map((s) => s.w + border + padding * 2));
      const targetW = Math.max(maxSlotW, Math.ceil(Math.sqrt(totalArea) * 1.15));
      let cx = padding;
      let cy = padding;
      let rowH = 0;
      let usedW = 0;
      for (const s of ordered) {
        const boxW = s.w + border;
        const boxH = s.h + border;
        if (cx > padding && cx + boxW + padding > targetW) {
          cx = padding;
          cy += rowH + padding;
          rowH = 0;
        }
        s.x = cx + extrude;
        s.y = cy + extrude;
        cx += boxW + padding;
        if (cx > usedW) usedW = cx;
        if (boxH > rowH) rowH = boxH;
      }
      atlasW = Math.max(1, usedW);
      atlasH = Math.max(1, cy + rowH + padding);
    }
  }

  if (options.pot) {
    atlasW = nextPow2(atlasW);
    atlasH = nextPow2(atlasH);
  }
  if (options.square) {
    const side = Math.max(atlasW, atlasH);
    atlasW = options.pot ? nextPow2(side) : side;
    atlasH = atlasW;
  }

  // Cap preview canvas memory safely
  const safeW = Math.min(4096, Math.max(1, atlasW));
  const safeH = Math.min(4096, Math.max(1, atlasH));
  const pixels = new Uint8ClampedArray(safeW * safeH * 4);
  for (const s of slots) {
    blitWithExtrude(pixels, safeW, safeH, s.pixels, s.w, s.h, s.x, s.y, extrude);
  }

  const usedArea = slots.reduce((sum, s) => sum + (s.w + border) * (s.h + border), 0);
  const totalArea = safeW * safeH;
  const occupancyPct = totalArea > 0 ? Math.min(100, Number(((usedArea / totalArea) * 100).toFixed(1))) : 0;
  const rects: AtlasPreviewRect[] = frameMapping.map((item) => {
    const s = slots[item.slot];
    return {
      frameIndex: item.frameIndex,
      slot: item.slot,
      x: s.x,
      y: s.y,
      w: s.w,
      h: s.h,
      duplicateOf: item.duplicateOf,
      empty: item.empty,
    };
  });

  return {
    width: safeW,
    height: safeH,
    pixels,
    rects,
    totalFrames: frameIndices.length,
    uniqueSlots: slots.length,
    deduplicatedCount: frameIndices.length - slots.length,
    occupancyPct,
    vramBytes: safeW * safeH * 4,
  };
}
