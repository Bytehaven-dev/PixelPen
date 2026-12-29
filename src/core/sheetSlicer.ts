import { defaultMetadata, defaultTileConfig, materialMapsFromNormalMap, MAX_FRAMES, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, PROJECT_FORMAT, PROJECT_VERSION } from "./types";
import type { PixelDocument, Pixels } from "./types";
import { pixelWords } from "./drawing/pixels";
import { asserting, assertValid, invalid, valid, type ValidationFailure, type ValidationResult } from "./validation";
import { MAX_DEFAULT_FPS } from "./timeline/playback";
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

function sheetSizeIssue(width: number, height: number, pixels?: Pixels, limit = MAX_UNIQUE_CEL_PIXELS) {
  if (width * height > limit) {
    return invalid("LIMIT_EXCEEDED", "sheet.size", "dimensions", { width, height, limit });
  }
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
    || (pixels && pixels.length !== width * height * 4)) {
    return invalid("INPUT_CORRUPT", "sheet.image", "pixels", { width, height });
  }
}

export function tryCheckSheetSize(width: number, height: number): ValidationResult<void> {
  return sheetSizeIssue(width, height) ?? valid(undefined);
}

export const checkSheetSize = asserting(tryCheckSheetSize);

type DecodedSheet = { width: number; height: number; pixels: Pixels; animated: boolean };

/** Canvas round-trips premultiply alpha and lose RGB at low opacity. Copy native PNG/WebP channels when available. */
async function decodeChannels(file: File,
  checkSource: (width: number, height: number) => ValidationFailure | void = sheetSizeIssue,
): Promise<ValidationResult<DecodedSheet | null>> {
  // File associations can supply a mismatched MIME type. APNG also uses the PNG decoder.
  const header = new DataView(await file.slice(0, 30).arrayBuffer());
  const type = sheetImageType(header);
  let issue: ValidationFailure | void = undefined;
  if (type === "image/png") {
    issue = checkSource(header.getUint32(16), header.getUint32(20));
  } else if (type === "image/gif" && header.byteLength >= 10) {
    // The bitmap fallback allocates the logical screen even for a small first frame.
    issue = checkSource(header.getUint16(6, true), header.getUint16(8, true));
  } else if (type === "image/webp") {
    // Check the full WebP canvas before decoding, including animated files with small subframes.
    const chunk = header.getUint32(12);
    if (chunk === 0x5650384c && header.getUint8(20) === 0x2f) { // VP8L
      const size = header.getUint32(21, true);
      issue = checkSource((size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1);
    } else if (chunk === 0x56503858 && header.byteLength >= 30) { // VP8X
      const side = (offset: number) => 1 + header.getUint16(offset, true) + header.getUint8(offset + 2) * 65536;
      issue = checkSource(side(24), side(27));
    } else if (chunk === 0x56503820 && header.byteLength >= 30) { // VP8
      issue = checkSource(header.getUint16(26, true) & 0x3fff, header.getUint16(28, true) & 0x3fff);
    }
  } else return valid(null);
  if (issue) return issue;
  if (type === "image/gif" || typeof ImageDecoder === "undefined" || !await ImageDecoder.isTypeSupported(type)) return valid(null);
  const decoder = new ImageDecoder({ data: file.stream(), type, colorSpaceConversion: "none" });
  try {
    // Observe stream errors even if decode/copy fails first or we close an unsupported layout.
    const completed = Promise.resolve(decoder.completed).then(() => undefined, sheetReadFailure);
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      // copyTo reads unrotated rows. EXIF can swap the display dimensions without
      // changing that layout. Keep the same source coordinates as native PNG import.
      const { format, visibleRect } = image;
      const width = visibleRect?.width ?? image.codedWidth;
      const height = visibleRect?.height ?? image.codedHeight;
      if (!format || !["RGBA", "RGBX", "BGRA", "BGRX"].includes(format)) return valid(null);
      issue = checkSource(width, height);
      if (issue) return issue;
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
      const failure = await completed;
      if (failure) return failure;
      return valid({ width, height, pixels, animated: (decoder.tracks.selectedTrack?.frameCount ?? 0) > 1 });
    } finally { image.close(); }
  } finally { decoder.close(); }
}

function sheetReadFailure(cause: unknown): ValidationFailure {
  const name = cause instanceof Error || cause instanceof DOMException ? cause.name : "";
  if (name === "AbortError") return invalid("CANCELLED", "import.cancelled", "file", {}, undefined, { cause });
  const code = name === "NotReadableError" || name === "NotFoundError" || name === "SecurityError" ? "IO"
    : cause instanceof DOMException || cause instanceof RangeError || cause instanceof TypeError ? "INPUT_CORRUPT" : "INTERNAL";
  return invalid(code, code === "IO" ? "sheet.read" : "sheet.image", "file", {}, undefined, { cause });
}

export async function tryDecodeSheetImage(file: File,
  checkSource: (width: number, height: number) => ValidationFailure | void = sheetSizeIssue,
): Promise<ValidationResult<DecodedSheet | null>> {
  try {
    return await decodeChannels(file, checkSource);
  } catch (cause) {
    return sheetReadFailure(cause);
  }
}

export async function decodeSheetImage(file: File, checkSource: (width: number, height: number) => void = checkSheetSize) {
  return assertValid(await decodeChannels(file, (width, height) => { checkSource(width, height); }));
}

/** Validate before allocating the fallback canvas, including formats without a readable header. */
async function readSheetImage(file: File, limit: number) {
  const check = (width: number, height: number) => sheetSizeIssue(width, height, undefined, limit);
  const decoded = await decodeChannels(file, check);
  if (!decoded.ok) return decoded;
  if (decoded.value) {
    const { width, height, pixels, animated } = decoded.value;
    return valid({ width, height, pixels, animation: animated ? "animated" as const : undefined });
  }
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = bitmap;
    const issue = check(width, height);
    if (issue) return issue;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return invalid("INTERNAL", "sheet.canvas", "canvas");
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, width, height).data;
    return valid({ width, height, pixels, animation: await sheetAnimation(file) });
  } finally {
    bitmap.close();
  }
}

export async function tryReadSheetImage(file: File, maxPixels = MAX_UNIQUE_CEL_PIXELS) {
  if (!Number.isSafeInteger(maxPixels) || maxPixels < 1) return invalid("INVALID_INPUT", "sheet.size", "maxPixels");
  try {
    return await readSheetImage(file, Math.min(MAX_UNIQUE_CEL_PIXELS, maxPixels));
  } catch (cause) {
    return sheetReadFailure(cause);
  }
}

function sheetImageType(header: DataView) {
  if (header.byteLength >= 24 && header.getUint32(0) === 0x89504e47) return "image/png";
  if (header.byteLength >= 25 && header.getUint32(0) === 0x52494646 && header.getUint32(8) === 0x57454250) return "image/webp";
  if (header.byteLength >= 6 && header.getUint32(0) === 0x47494638
    && (header.getUint16(4) === 0x3761 || header.getUint16(4) === 0x3961)) return "image/gif"; // GIF87a / GIF89a
}

/** Bitmap fallback without WebCodecs. Skip payloads and bound the number of metadata reads. */
async function hasMultipleFrames(file: File, webp: boolean) {
  let offset = webp ? 12 : 8, frames = 0;
  for (let i = 0; i < 256 && offset + 8 <= file.size; i++) {
    const chunk = new DataView(await file.slice(offset, offset + 12).arrayBuffer());
    const tag = chunk.getUint32(webp ? 0 : 4);
    const size = chunk.getUint32(webp ? 4 : 0, webp);
    // RIFF pads odd payloads to an even size. PNG appends a four-byte CRC.
    offset += 8 + size + (webp ? size % 2 : 4);
    if (offset > file.size) return false;
    if (webp) {
      if (tag === 0x414e4d46 && ++frames > 1) return true; // ANMF
    } else {
      if (tag === 0x6163544c) return size === 8 && chunk.getUint32(8) > 1; // acTL
      if (tag === 0x49444154 || tag === 0x49454e44) return false; // IDAT or IEND
    }
  }
  return false;
}

/** Inspect the track without drawing additional frames to the sheet canvas. */
export async function sheetAnimation(file: File): Promise<"animated" | "gif" | undefined> {
  let gif = false;
  try {
    const header = new DataView(await file.slice(0, 30).arrayBuffer());
    const type = sheetImageType(header);
    if (!type) return;
    gif = type === "image/gif";
    if (typeof ImageDecoder !== "undefined" && await ImageDecoder.isTypeSupported(type)) {
      const reader = new ImageDecoder({ data: file.stream(), type });
      try {
        await Promise.all([reader.tracks.ready, reader.completed]);
        const track = reader.tracks.selectedTrack;
        // Chromium may mark even a one-frame GIF as animated. Wait for the final frame count.
        if (track) return track.frameCount > 1 ? (gif ? "gif" : "animated") : undefined;
      } finally {
        reader.close();
      }
    }
    if (type === "image/png" || (type === "image/webp"
      && header.getUint32(12) === 0x56503858 && (header.getUint8(20) & 2))) {
      if (await hasMultipleFrames(file, type === "image/webp")) return "animated";
    }
  } catch { /* Unsupported metadata should not block an otherwise readable image. */ }
  return gif ? "gif" : undefined;
}

function frameCountIssue(count: number) {
  if (count > MAX_FRAMES) {
    return invalid("LIMIT_EXCEEDED", "sheet.count", "frames", { count, limit: MAX_FRAMES });
  }
}

function canvasIssue(width: number, height: number, count: number) {
  if (width > MAX_SIDE || height > MAX_SIDE) {
    return invalid("LIMIT_EXCEEDED", "sheet.side", "frameSize", { width, height, limit: MAX_SIDE });
  }
  if (count * width * height > MAX_UNIQUE_CEL_PIXELS) {
    return invalid("LIMIT_EXCEEDED", "sheet.pixels", "pixels", { count, width, height, limit: MAX_UNIQUE_CEL_PIXELS });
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
export function tryDetectSheetGridRects(
  pixels: Pixels,
  imgW: number,
  imgH: number,
  options: GridSliceOptions,
): ValidationResult<SliceRect[]> {
  const image = sheetSizeIssue(imgW, imgH, pixels);
  if (image) return image;
  const { cellW, cellH, offsetX = 0, offsetY = 0, spacingX = 0, spacingY = 0 } = options;
  if (![cellW, cellH, offsetX, offsetY, spacingX, spacingY].every(Number.isSafeInteger)
    || cellW < 1 || cellH < 1 || Math.min(offsetX, offsetY, spacingX, spacingY) < 0) {
    return invalid("INVALID_INPUT", "sheet.image", "grid");
  }
  const size = canvasIssue(cellW, cellH, 1);
  if (size) return size;
  const stepX = cellW + spacingX;
  const stepY = cellH + spacingY;
  const rects: SliceRect[] = [];

  for (let y = offsetY; y + cellH <= imgH; y += stepY) {
    for (let x = offsetX; x + cellW <= imgW; x += stepX) {
      const empty = !regionHasOpaque(pixels, imgW, x, y, cellW, cellH);
      if (empty && options.skipEmpty) continue;
      const count = frameCountIssue(rects.length + 1);
      if (count) return count;
      rects.push({ x, y, w: cellW, h: cellH, empty, index: rects.length });
    }
  }
  return valid(rects);
}

/** Match importers/smart_slice.rs: alpha > 0, eight neighbors, stable order by top then left. */
export function tryDetectSmartSheetRects(pixels: Pixels, imgW: number, imgH: number): ValidationResult<SliceRect[]> {
  const image = sheetSizeIssue(imgW, imgH, pixels);
  if (image) return image;
  const total = imgW * imgH;
  const visited = new Uint8Array(total);
  const rects: SliceRect[] = [];
  const queue = new Uint32Array(Math.min(total, MAX_SIDE * MAX_SIDE));
  let canvasW = 0, canvasH = 0;

  for (let sy = 0; sy < imgH; sy++) {
    for (let sx = 0; sx < imgW; sx++) {
      const start = sy * imgW + sx;
      if (visited[start] || pixels[start * 4 + 3] === 0) continue;
      const count = frameCountIssue(rects.length + 1);
      if (count) return count;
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
              const size = canvasIssue(maxX - minX + 1, maxY - sy + 1, 1);
              if (size) return size;
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }
      }

      const w = maxX - minX + 1, h = maxY - sy + 1;
      canvasW = Math.max(canvasW, w);
      canvasH = Math.max(canvasH, h);
      const canvas = canvasIssue(canvasW, canvasH, rects.length + 1);
      if (canvas) return canvas;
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
  return valid(rects);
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
export function trySliceSheetToDocument(
  name: string,
  pixels: Pixels,
  imgW: number,
  imgH: number,
  rects: readonly SliceRect[],
  gridFps = 8,
): ValidationResult<PixelDocument> {
  const image = sheetSizeIssue(imgW, imgH, pixels);
  if (image) return image;
  if (!rects.length) return invalid("INVALID_INPUT", "sheet.empty", "rects");
  const count = frameCountIssue(rects.length);
  if (count) return count;
  const frameW = Math.max(...rects.map((r) => r.w));
  const frameH = Math.max(...rects.map((r) => r.h));
  const canvas = canvasIssue(frameW, frameH, rects.length);
  if (canvas) return canvas;
  for (const [i, rect] of rects.entries()) {
    if (![rect.x, rect.y, rect.w, rect.h].every(Number.isSafeInteger) || rect.x < 0 || rect.y < 0
      || rect.w < 1 || rect.h < 1 || rect.x + rect.w > imgW || rect.y + rect.h > imgH
      || (rect.mask && rect.mask.length !== rect.w * rect.h)) {
      return invalid("INVALID_INPUT", "sheet.bounds", "rects", {}, i + 1);
    }
  }
  const fps = rects[0].mask ? 1000 / SMART_FRAME_MS : gridFps;
  if (!Number.isInteger(fps) || fps < 1 || fps > MAX_DEFAULT_FPS) {
    return invalid("INVALID_INPUT", "png.fps", "fps", { limit: MAX_DEFAULT_FPS });
  }
  const layerId = "lyr_0";
  const durationMs = Math.max(10, Math.round(1000 / Math.max(1, fps)));
  const celStore = new Map<string, Pixels>();
  const normalMap = { enabled: false, cels: {} };
  const frames = rects.map((rect, idx) => {
    const buf = sliceFramePixels(pixels, imgW, rect, frameW, frameH);
    const cels: Record<string, string> = {};
    if (!rect.empty || buf.some(Boolean)) {
      const celId = `cel_slice_${idx + 1}`;
      celStore.set(celId, buf);
      cels[layerId] = celId;
    }
    return { id: `frm_slice_${idx + 1}`, durationMs, cels, events: [] };
  });
  return valid<PixelDocument>({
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
  });
}

export const detectSheetGridRects = asserting(tryDetectSheetGridRects);
export const detectSmartSheetRects = asserting(tryDetectSmartSheetRects);
export const sliceSheetToDocument = asserting(trySliceSheetToDocument);
