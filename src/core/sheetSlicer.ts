import { defaultMetadata, defaultTileConfig, materialMapsFromNormalMap, MAX_FRAMES, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, PROJECT_FORMAT, PROJECT_VERSION } from "./types";
import type { PixelDocument, Pixels } from "./types";
import { checkPixels, pixelWords } from "./drawing/pixels";
import { getLocale } from "./i18n";
import { PALETTE_PRESETS } from "./palette/presets";

/** Same duration as IMAGE_DURATION_MS in the native image importer. */
export const SMART_FRAME_MS = 125;

export type SliceRect = {
  x: number;
  y: number;
  w: number;
  h: number;
  empty: boolean;
  index: number;
  /** Local membership of this 8-connected component. Grid cells copy the full rectangle. */
  mask?: Uint8Array;
};

function issue(zh: string, en: string) {
  return new RangeError(getLocale() === "en-US" ? en : zh);
}

export function checkSheetSize(width: number, height: number) {
  if (width * height > MAX_UNIQUE_CEL_PIXELS) {
    throw issue("精灵表的总像素数超出上限。", "The sprite sheet exceeds the image pixel limit.");
  }
}

/** Canvas round-trips premultiply alpha and lose RGB at low opacity. Copy native PNG/WebP channels when available. */
export async function decodeSheetImage(file: File, checkSource = checkSheetSize) {
  // File associations can supply a mismatched MIME type. APNG also uses the PNG decoder.
  const header = new DataView(await file.slice(0, 30).arrayBuffer());
  const type = sheetImageType(header);
  if (type === "image/png") {
    checkSource(header.getUint32(16), header.getUint32(20));
  } else if (type === "image/webp") {
    // Check the full WebP canvas before decoding, including animated files with small subframes.
    const chunk = header.getUint32(12);
    if (chunk === 0x5650384c && header.getUint8(20) === 0x2f) { // VP8L
      const size = header.getUint32(21, true);
      checkSource((size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1);
    } else if (chunk === 0x56503858 && header.byteLength >= 30) { // VP8X
      const side = (offset: number) => 1 + header.getUint16(offset, true) + header.getUint8(offset + 2) * 65536;
      checkSource(side(24), side(27));
    } else if (chunk === 0x56503820 && header.byteLength >= 30) { // VP8
      checkSource(header.getUint16(26, true) & 0x3fff, header.getUint16(28, true) & 0x3fff);
    }
  } else return null;
  if (typeof ImageDecoder === "undefined" || !await ImageDecoder.isTypeSupported(type)) return null;
  const decoder = new ImageDecoder({ data: file.stream(), type, colorSpaceConversion: "none" });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      // copyTo reads unrotated rows. EXIF can swap the display dimensions without
      // changing that layout. Keep the same source coordinates as native PNG import.
      const { format, visibleRect } = image;
      const width = visibleRect?.width ?? image.codedWidth;
      const height = visibleRect?.height ?? image.codedHeight;
      if (!format || !["RGBA", "RGBX", "BGRA", "BGRX"].includes(format)) return null;
      checkSource(width, height);
      const pixels = new Uint8ClampedArray(width * height * 4);
      // Asking copyTo to convert BGRA to RGBA would also premultiply and round the colors.
      await image.copyTo(pixels);
      if (format.startsWith("B")) {
        for (let i = 0; i < pixels.length; i += 4) {
          const blue = pixels[i];
          pixels[i] = pixels[i + 2];
          pixels[i + 2] = blue;
        }
      }
      if (format.endsWith("X")) for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
      await decoder.completed;
      return { width, height, pixels, animated: (decoder.tracks.selectedTrack?.frameCount ?? 0) > 1 };
    } finally { image.close(); }
  } finally { decoder.close(); }
}

function sheetImageType(header: DataView) {
  if (header.byteLength >= 24 && header.getUint32(0) === 0x89504e47) return "image/png";
  if (header.byteLength >= 25 && header.getUint32(0) === 0x52494646 && header.getUint32(8) === 0x57454250) return "image/webp";
  if (header.byteLength >= 6 && header.getUint32(0) === 0x47494638
    && (header.getUint16(4) === 0x3761 || header.getUint16(4) === 0x3961)) return "image/gif"; // GIF87a / GIF89a
}

/** Inspect the track without drawing additional frames to the sheet canvas. */
export async function sheetAnimation(file: File) {
  let gif = false;
  try {
    const type = sheetImageType(new DataView(await file.slice(0, 30).arrayBuffer()));
    if (!type) return;
    gif = type === "image/gif";
    if (typeof ImageDecoder !== "undefined" && await ImageDecoder.isTypeSupported(type)) {
      const reader = new ImageDecoder({ data: file.stream(), type });
      try {
        await reader.tracks.ready;
        await reader.completed;
        const track = reader.tracks.selectedTrack;
        // Chromium may mark even a one-frame GIF as animated. Wait for the final frame count.
        if (track) return track.frameCount > 1 ? (gif ? "gif" : "animated") : undefined;
      } finally {
        reader.close();
      }
    }
  } catch { /* Unsupported metadata should not block an otherwise readable image. */ }
  return gif ? "gif" : undefined;
}

function checkFrameCount(count: number) {
  if (count > MAX_FRAMES) {
    throw issue(`检测到至少 ${count} 帧，超过工程上限 ${MAX_FRAMES} 帧。请分批导入。`,
      `Detected at least ${count} frames. The project limit is ${MAX_FRAMES}. Split the sheet before importing.`);
  }
}

function checkCanvas(width: number, height: number, count: number) {
  if (width > MAX_SIDE || height > MAX_SIDE) {
    throw issue(`单帧宽高不能超过 ${MAX_SIDE} 像素。`, `Each frame must fit within ${MAX_SIDE} × ${MAX_SIDE} pixels.`);
  }
  if (count * width * height > MAX_UNIQUE_CEL_PIXELS) {
    throw issue("对齐后的精灵图集总像素数超出工程上限。", "The centered frames exceed the project pixel limit.");
  }
}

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

/** Only warn for ink within partial cells. Ignore padding, spacing and transparent tails. */
export function gridRemainder(pixels: Pixels, width: number, height: number, grid: GridSliceOptions) {
  const { cellW, cellH, offsetX, offsetY, spacingX, spacingY } = grid;
  if (!(cellW >= 1 && cellH >= 1 && spacingX >= 0 && spacingY >= 0)
    || offsetX < 0 || offsetY < 0 || offsetX >= width || offsetY >= height) return { right: 0, bottom: 0 };
  const stepX = cellW + spacingX, stepY = cellH + spacingY;
  const tailX = offsetX + Math.floor((width - offsetX + spacingX) / stepX) * stepX;
  const tailY = offsetY + Math.floor((height - offsetY + spacingY) / stepY) * stepY;
  let right = 0, bottom = 0;
  if (tailX < width) {
    for (let y = offsetY; y < height; y += stepY) {
      if (regionHasOpaque(pixels, width, tailX, y, width - tailX, Math.min(cellH, height - y))) {
        right = width - tailX;
        break;
      }
    }
  }
  if (tailY < height) {
    for (let x = offsetX; x < width; x += stepX) {
      if (regionHasOpaque(pixels, width, x, tailY, Math.min(cellW, width - x), height - tailY)) {
        bottom = height - tailY;
        break;
      }
    }
  }
  return { right, bottom };
}

/** Computes grid cell rectangles across an image, flagging empty cells and honoring offset/spacing. */
export function detectSheetGridRects(
  pixels: Pixels,
  imgW: number,
  imgH: number,
  options: GridSliceOptions,
): SliceRect[] {
  checkSheetSize(imgW, imgH);
  checkPixels(pixels, imgW, imgH);
  const cellW = Math.max(1, Math.round(options.cellW || 1));
  const cellH = Math.max(1, Math.round(options.cellH || 1));
  checkCanvas(cellW, cellH, 1);
  const offsetX = Math.max(0, Math.round(options.offsetX || 0));
  const offsetY = Math.max(0, Math.round(options.offsetY || 0));
  const spacingX = Math.max(0, Math.round(options.spacingX || 0));
  const spacingY = Math.max(0, Math.round(options.spacingY || 0));
  const stepX = cellW + spacingX;
  const stepY = cellH + spacingY;
  const rects: SliceRect[] = [];

  for (let y = offsetY; y + cellH <= imgH; y += stepY) {
    for (let x = offsetX; x + cellW <= imgW; x += stepX) {
      const empty = !regionHasOpaque(pixels, imgW, x, y, cellW, cellH);
      if (empty && options.skipEmpty) continue;
      checkFrameCount(rects.length + 1);
      rects.push({ x, y, w: cellW, h: cellH, empty, index: rects.length });
    }
  }
  return rects;
}

/** Match importers/smart_slice.rs: alpha > 0, eight neighbors, stable order by top then left. */
export function detectSmartSheetRects(pixels: Pixels, imgW: number, imgH: number): SliceRect[] {
  checkSheetSize(imgW, imgH);
  checkPixels(pixels, imgW, imgH);
  const total = imgW * imgH;
  const visited = new Uint8Array(total);
  const rects: SliceRect[] = [];
  const queue = new Uint32Array(Math.min(total, MAX_SIDE * MAX_SIDE));
  let canvasW = 0, canvasH = 0;

  for (let sy = 0; sy < imgH; sy++) {
    for (let sx = 0; sx < imgW; sx++) {
      const start = sy * imgW + sx;
      if (visited[start] || pixels[start * 4 + 3] === 0) continue;
      checkFrameCount(rects.length + 1);
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      let minX = sx, maxX = sx, maxY = sy;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % imgW;
        const cy = (cur - cx) / imgW;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= imgH) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= imgW) continue;
            const ni = ny * imgW + nx;
            if (!visited[ni] && pixels[ni * 4 + 3] > 0) {
              minX = Math.min(minX, nx);
              maxX = Math.max(maxX, nx);
              maxY = Math.max(maxY, ny);
              // Check before enqueueing so the queue never needs more than one canvas.
              checkCanvas(maxX - minX + 1, maxY - sy + 1, 1);
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }
      }

      const w = maxX - minX + 1, h = maxY - sy + 1;
      canvasW = Math.max(canvasW, w);
      canvasH = Math.max(canvasH, h);
      checkCanvas(canvasW, canvasH, rects.length + 1);
      const mask = new Uint8Array(w * h);
      for (let i = 0; i < tail; i++) {
        const index = queue[i];
        mask[(Math.floor(index / imgW) - sy) * w + index % imgW - minX] = 1;
      }
      rects.push({ x: minX, y: sy, w, h, empty: false, index: rects.length, mask });
    }
  }

  rects.sort((a, b) => a.y - b.y || a.x - b.x);
  rects.forEach((rect, index) => { rect.index = index; });
  return rects;
}

/** The selected frame in the dialog and the imported Cel use the same membership mask and centering. */
export function sliceFramePixels(pixels: Pixels, imgW: number, rect: SliceRect, frameW: number, frameH: number): Pixels {
  const source = pixelWords(pixels);
  const buf = new Uint8ClampedArray(frameW * frameH * 4);
  const target = pixelWords(buf);
  const ox = Math.floor((frameW - rect.w) / 2);
  const oy = Math.floor((frameH - rect.h) / 2);
  for (let y = 0; y < rect.h; y++) {
    const start = (rect.y + y) * imgW + rect.x;
    const dest = (oy + y) * frameW + ox;
    if (!rect.mask) {
      target.set(source.subarray(start, start + rect.w), dest);
    } else {
      for (let x = 0; x < rect.w; x++) {
        if (rect.mask[y * rect.w + x]) target[dest + x] = source[start + x];
      }
    }
  }
  return buf;
}

/** Slices the chosen rects into a multi-frame PixelDocument centered on a uniform canvas. */
export function sliceSheetToDocument(
  name: string,
  pixels: Pixels,
  imgW: number,
  imgH: number,
  rects: readonly SliceRect[],
  gridFps = 8,
): PixelDocument {
  checkSheetSize(imgW, imgH);
  checkPixels(pixels, imgW, imgH);
  if (!rects.length) throw issue("没有可导入的切片区域。", "No slices to import.");
  checkFrameCount(rects.length);
  const frameW = Math.max(...rects.map((r) => r.w));
  const frameH = Math.max(...rects.map((r) => r.h));
  checkCanvas(frameW, frameH, rects.length);
  const fps = rects[0].mask ? 1000 / SMART_FRAME_MS : gridFps;
  const layerId = "lyr_0";
  const durationMs = Math.max(10, Math.round(1000 / Math.max(1, fps)));
  const celStore = new Map<string, Pixels>();
  const normalMap = { enabled: false, cels: {} };
  const frames = rects.map((rect, idx) => {
    if (rect.x < 0 || rect.y < 0 || rect.w < 1 || rect.h < 1 || rect.x + rect.w > imgW || rect.y + rect.h > imgH) {
      throw issue("切片区域超出精灵表。", "A slice extends outside the sheet.");
    }
    const buf = sliceFramePixels(pixels, imgW, rect, frameW, frameH);
    const cels: Record<string, string> = {};
    if (!rect.empty || buf.some(Boolean)) {
      const celId = `cel_slice_${idx + 1}`;
      celStore.set(celId, buf);
      cels[layerId] = celId;
    }
    return { id: `frm_slice_${idx + 1}`, durationMs, cels, events: [] };
  });
  return {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    name: Array.from(name || "SpriteSheet").slice(0, 128).join(""),
    width: frameW,
    height: frameH,
    fps,
    activeFrame: 0,
    activeLayer: 0,
    layers: [{
      id: layerId, name: "Layer 1", kind: "raster", parentId: null,
      visible: true, locked: false, opacity: 100, blendMode: "normal", alphaLock: false, clippingMask: false,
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
