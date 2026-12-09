import { defaultMetadata, defaultTileConfig, materialMapsFromNormalMap, MAX_FRAMES, MAX_SIDE, PROJECT_FORMAT, PROJECT_VERSION } from "./types";
import type { PixelDocument, Pixels } from "./types";
import { PALETTE_PRESETS } from "./palette/presets";

export type SliceRect = {
  x: number;
  y: number;
  w: number;
  h: number;
  empty: boolean;
  index: number;
};

export type GridSliceOptions = {
  cellW: number;
  cellH: number;
  offsetX: number;
  offsetY: number;
  spacingX: number;
  spacingY: number;
  skipEmpty: boolean;
};

function regionHasOpaque(pixels: Pixels, imgW: number, x: number, y: number, w: number, h: number): boolean {
  for (let py = y; py < y + h; py++) {
    for (let px = x; px < x + w; px++) {
      if (pixels[(py * imgW + px) * 4 + 3] > 0) return true;
    }
  }
  return false;
}

/** Computes grid cell rectangles across an image, flagging empty cells and honoring offset/spacing. */
export function detectSheetGridRects(
  pixels: Pixels,
  imgW: number,
  imgH: number,
  options: GridSliceOptions,
): SliceRect[] {
  const cellW = Math.max(1, Math.min(MAX_SIDE, Math.round(options.cellW || 1)));
  const cellH = Math.max(1, Math.min(MAX_SIDE, Math.round(options.cellH || 1)));
  const offsetX = Math.max(0, Math.round(options.offsetX || 0));
  const offsetY = Math.max(0, Math.round(options.offsetY || 0));
  const spacingX = Math.max(0, Math.round(options.spacingX || 0));
  const spacingY = Math.max(0, Math.round(options.spacingY || 0));
  const stepX = cellW + spacingX;
  const stepY = cellH + spacingY;
  const rects: SliceRect[] = [];
  let index = 0;

  for (let y = offsetY; y + cellH <= imgH; y += stepY) {
    for (let x = offsetX; x + cellW <= imgW; x += stepX) {
      const empty = !regionHasOpaque(pixels, imgW, x, y, cellW, cellH);
      if (empty && options.skipEmpty) continue;
      rects.push({ x, y, w: cellW, h: cellH, empty, index: index++ });
      if (rects.length >= MAX_FRAMES) return rects;
    }
  }
  return rects;
}

/** Detects 8-connected opaque sprite islands and orders them top-to-bottom in visual rows. */
export function detectSmartSheetRects(pixels: Pixels, imgW: number, imgH: number): SliceRect[] {
  const total = imgW * imgH;
  const visited = new Uint8Array(total);
  const raw: Array<{ x: number; y: number; w: number; h: number }> = [];
  const queue = new Int32Array(total);

  for (let sy = 0; sy < imgH; sy++) {
    for (let sx = 0; sx < imgW; sx++) {
      const start = sy * imgW + sx;
      if (visited[start] || pixels[start * 4 + 3] === 0) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      let minX = sx, maxX = sx, minY = sy, maxY = sy;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % imgW;
        const cy = (cur - cx) / imgW;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= imgH) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= imgW) continue;
            const ni = ny * imgW + nx;
            if (!visited[ni] && pixels[ni * 4 + 3] > 0) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }
      }

      raw.push({ x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 });
      if (raw.length >= MAX_FRAMES) break;
    }
    if (raw.length >= MAX_FRAMES) break;
  }

  // Group into horizontal rows when vertical intervals overlap, then sort left-to-right.
  raw.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: Array<{ bottom: number; items: typeof raw }> = [];
  for (const box of raw) {
    const row = rows.find((r) => box.y < r.bottom);
    if (row) {
      row.items.push(box);
      row.bottom = Math.max(row.bottom, box.y + box.h);
    } else {
      rows.push({ bottom: box.y + box.h, items: [box] });
    }
  }
  const ordered: SliceRect[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    for (const box of row.items) {
      ordered.push({ ...box, empty: false, index: ordered.length });
    }
  }
  return ordered;
}

/** Slices the chosen rects into a multi-frame PixelDocument centered on a uniform canvas. */
export function sliceSheetToDocument(
  name: string,
  pixels: Pixels,
  imgW: number,
  imgH: number,
  rects: readonly SliceRect[],
  fps = 8,
): PixelDocument {
  const chosen = rects.slice(0, MAX_FRAMES);
  if (!chosen.length) throw new Error("没有可导入的切片区域。");
  const frameW = Math.min(MAX_SIDE, Math.max(1, ...chosen.map((r) => r.w)));
  const frameH = Math.min(MAX_SIDE, Math.max(1, ...chosen.map((r) => r.h)));
  const layerId = "lyr_0";
  const durationMs = Math.max(10, Math.round(1000 / Math.max(1, fps)));
  const celStore = new Map<string, Pixels>();
  const normalMap = { enabled: false, cels: {} };
  const frames = chosen.map((rect, idx) => {
    const buf = new Uint8ClampedArray(frameW * frameH * 4);
    const ox = Math.floor((frameW - rect.w) / 2);
    const oy = Math.floor((frameH - rect.h) / 2);
    let hasPixel = false;
    for (let y = 0; y < rect.h; y++) {
      const sy = rect.y + y;
      if (sy < 0 || sy >= imgH) continue;
      const dy = oy + y;
      if (dy < 0 || dy >= frameH) continue;
      for (let x = 0; x < rect.w; x++) {
        const sx = rect.x + x;
        if (sx < 0 || sx >= imgW) continue;
        const dx = ox + x;
        if (dx < 0 || dx >= frameW) continue;
        const si = (sy * imgW + sx) * 4;
        const di = (dy * frameW + dx) * 4;
        const a = pixels[si + 3];
        if (a > 0) hasPixel = true;
        buf[di] = pixels[si];
        buf[di + 1] = pixels[si + 1];
        buf[di + 2] = pixels[si + 2];
        buf[di + 3] = a;
      }
    }
    const cels: Record<string, string> = {};
    if (hasPixel) {
      const celId = `cel_slice_${idx + 1}`;
      celStore.set(celId, buf);
      cels[layerId] = celId;
    }
    return { id: `frm_slice_${idx + 1}`, durationMs, cels, events: [] };
  });
  return {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    name: name || "SpriteSheet",
    width: frameW,
    height: frameH,
    fps,
    activeFrame: 0,
    activeLayer: 0,
    layers: [{
      id: layerId, name: "Layer 1", kind: "raster", parentId: null,
      visible: true, locked: false, opacity: 1, blendMode: "normal", alphaLock: false, clippingMask: false,
    }],
    frames,
    celStore,
    tilemapStore: new Map(),
    tilePixelStore: new Map(),
    palette: [...PALETTE_PRESETS[0].colors],
    paletteVariants: [],
    tags: [],
    tilesets: [],
    metadata: defaultMetadata(),
    tileConfig: defaultTileConfig(),
    normalMap,
    materialMaps: materialMapsFromNormalMap(normalMap),
    exportProfiles: [],
  };
}
