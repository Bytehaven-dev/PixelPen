import { tryNormalizeColor } from "./core/colorInput";
import { AppError, type Result } from "./core/errors";

export type Pixels = Uint8ClampedArray<ArrayBuffer>;
export type Point = { x: number; y: number };
export type Rect = Point & { w: number; h: number };
export type Color = readonly [number, number, number, number];
export type Layer = { name: string; visible: boolean; opacity: number; locked: boolean };
export type Art = {
  name: string;
  width: number;
  height: number;
  fps: number;
  palette: string[];
  layers: Layer[];
  frames: Pixels[][];
};
export type Scene = { doc: Art; frame: number; layer: number; revision: number };
export type Draft = { pixels: Pixels; scene: Scene };
export type Tool = "pencil" | "eraser" | "fill" | "picker" | "line" | "rect" | "ellipse" | "select" | "hand";
export type Shape = "line" | "rect" | "ellipse";
export const TOOLS: Record<Tool, [string, string]> = {
  pencil: ["铅笔", "B"], eraser: ["橡皮擦", "E"], fill: ["油漆桶", "G"], picker: ["吸管", "I"],
  line: ["直线", "L"], rect: ["矩形", "U"], ellipse: ["椭圆", "O"], select: ["矩形选区", "M"], hand: ["平移", "H"],
};
export const isShape = (tool: Tool): tool is Shape => tool === "line" || tool === "rect" || tool === "ellipse";
export const PALETTE = [
  "#26232F", "#47404C", "#78646A", "#BBA89C", "#E6D8BB", "#FFF0D1",
  "#713D41", "#A74E3D", "#C7653D", "#E88A48", "#F6AA60", "#FFD382",
  "#343D42", "#48605B", "#69856A", "#93AA76", "#B7CB8A", "#D7DC9A",
  "#235057", "#337878", "#52A298", "#80C4AF", "#637D99", "#B0B6CC",
];

/** Dense Art buffers have a different budget from sparse PixelDocument projects. */
export function tryCheckSize(w: number, h: number, layers: number, frames: number): Result<void> {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > 512 || h > 512) {
    return { ok: false, error: new AppError("INVALID_INPUT", "宽高须为 1 到 512 之间的整数。") };
  }
  if (!Number.isInteger(layers) || !Number.isInteger(frames) || layers < 1 || frames < 1) {
    return { ok: false, error: new AppError("INVALID_INPUT", "图层数和帧数须为正整数。") };
  }
  if (layers > 48 || frames > 256) {
    return { ok: false, error: new AppError("LIMIT_EXCEEDED", "每个工程最多支持 48 个图层和 256 帧。") };
  }
  if (w * h * layers * frames > 16 * 1024 * 1024) {
    return { ok: false, error: new AppError("LIMIT_EXCEEDED", "工程总像素数已达上限。") };
  }
  return { ok: true, value: undefined };
}

/** Legacy Art constructors must still abort before allocating invalid buffers. */
export function checkSize(w: number, h: number, layers: number, frames: number) {
  const checked = tryCheckSize(w, h, layers, frames);
  if (!checked.ok) throw checked.error;
}

export const newLayer = (name: string): Layer => ({ name, visible: true, opacity: 100, locked: false });
export const blank = (w: number, h: number): Pixels => new Uint8ClampedArray(w * h * 4);
export const cells = (doc: Art): Pixels[] => doc.layers.map(() => blank(doc.width, doc.height));
export function newArt(name: string, width: number, height: number): Art {
  checkSize(width, height, 1, 1);
  return { name, width, height, fps: 8, palette: [...PALETTE], layers: [newLayer("图层 1")], frames: [[blank(width, height)]] };
}

export const bounds = (doc: Art): Rect => ({ x: 0, y: 0, w: doc.width, h: doc.height });
export const contains = (r: Rect, p: Point) => p.x >= r.x && p.y >= r.y && p.x < r.x + r.w && p.y < r.y + r.h;
export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
export const pixelAt = (p: Point, w: number) => (p.y * w + p.x) * 4;
export const rectFrom = (a: Point, b: Point): Rect => ({
  x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x) + 1, h: Math.abs(a.y - b.y) + 1,
});
export const clampPoint = (p: Point, doc: Art): Point => ({ x: clamp(p.x, 0, doc.width - 1), y: clamp(p.y, 0, doc.height - 1) });

export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
}

export function setCel(scene: Scene, pixels: Pixels, frame = scene.frame, layer = scene.layer): Scene {
  const frames = [...scene.doc.frames];
  frames[frame] = [...frames[frame]];
  frames[frame][layer] = pixels;
  return { ...scene, doc: { ...scene.doc, frames } };
}

export function samePixels(a: Pixels, b: Pixels) {
  const old = new Uint32Array(a.buffer, a.byteOffset, a.length / 4);
  const next = new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  return old.length === next.length && old.every((pixel, i) => pixel === next[i]);
}

export function normalizeColor(input: string) {
  const color = tryNormalizeColor(input);
  if (color === null) throw new AppError("INVALID_INPUT", "请输入 #RRGGBB 或 #RRGGBBAA 色值。");
  return color;
}

export function rgba(color: string): Color {
  return [1, 3, 5, 7].map((i) => i === 7 && color.length === 7 ? 255 : parseInt(color.slice(i, i + 2), 16)) as unknown as Color;
}

export const colorHex = ([r, g, b, a]: Color) =>
  "#" + (a === 255 ? [r, g, b] : [r, g, b, a]).map((value) => value.toString(16).padStart(2, "0")).join("").toUpperCase();

function blend(dst: Pixels, at: number, src: ArrayLike<number>, from: number, opacity = 100) {
  const strength = src[from + 3] * opacity;
  if (strength === 0) return;
  if (strength === 25500 || dst[at + 3] === 0) {
    for (let channel = 0; channel < 3; channel++) dst[at + channel] = src[from + channel];
    dst[at + 3] = Math.round(strength / 100);
    return;
  }
  const alpha = strength * 255;
  const remaining = dst[at + 3] * (25500 - strength);
  const total = alpha + remaining;
  for (let channel = 0; channel < 3; channel++) {
    dst[at + channel] = Math.round((src[from + channel] * alpha + dst[at + channel] * remaining) / total);
  }
  dst[at + 3] = Math.round(total / 25500);
}

export function mergedColor(scene: Scene, at: Point) {
  const offset = pixelAt(at, scene.doc.width);
  const result = blank(1, 1);
  scene.doc.layers.forEach((layer, i) => {
    if (layer.visible) blend(result, 0, scene.doc.frames[scene.frame][i], offset, layer.opacity);
  });
  return colorHex([result[0], result[1], result[2], result[3]]);
}

export function* line(a: Point, b: Point): Iterable<Point> {
  let { x, y } = a;
  const dx = Math.abs(b.x - x), dy = -Math.abs(b.y - y);
  const sx = x < b.x ? 1 : -1, sy = y < b.y ? 1 : -1;
  let error = dx + dy;
  while (true) {
    yield { x, y };
    if (x === b.x && y === b.y) break;
    const twice = error * 2;
    if (twice >= dy) { error += dy; x += sx; }
    if (twice <= dx) { error += dx; y += sy; }
  }
}

export function constrainShape(tool: Shape, a: Point, b: Point): Point {
  const dx = b.x - a.x, dy = b.y - a.y;
  const size = Math.max(Math.abs(dx), Math.abs(dy));
  if (tool === "line" && Math.min(Math.abs(dx), Math.abs(dy)) < size * 0.42) {
    return Math.abs(dx) > Math.abs(dy) ? { x: b.x, y: a.y } : { x: a.x, y: b.y };
  }
  return { x: a.x + (dx < 0 ? -size : size), y: a.y + (dy < 0 ? -size : size) };
}

export function* shape(tool: Shape, a: Point, b: Point): Iterable<Point> {
  if (tool === "line" || a.x === b.x || a.y === b.y) {
    yield* line(a, b);
    return;
  }
  const { x, y, w, h } = rectFrom(a, b);
  const right = x + w - 1, bottom = y + h - 1;
  if (tool === "rect") {
    for (let i = x; i <= right; i++) { yield { x: i, y }; yield { x: i, y: bottom }; }
    for (let j = y + 1; j < bottom; j++) { yield { x, y: j }; yield { x: right, y: j }; }
    return;
  }
  const rx = (w - 1) / 2, ry = (h - 1) / 2;
  const cx = x + rx, cy = y + ry;
  for (let i = x; i <= right; i++) {
    const dy = ry * Math.sqrt(Math.max(0, 1 - ((i - cx) / rx) ** 2));
    yield { x: i, y: Math.round(cy - dy) };
    yield { x: i, y: Math.round(cy + dy) };
  }
  for (let j = y; j <= bottom; j++) {
    const dx = rx * Math.sqrt(Math.max(0, 1 - ((j - cy) / ry) ** 2));
    yield { x: Math.round(cx - dx), y: j };
    yield { x: Math.round(cx + dx), y: j };
  }
}

export function stamp(
  pixels: Pixels, doc: Art, points: Iterable<Point>, size: number, color: Color, mirror: boolean, selection: Rect | null,
) {
  const range = selection ?? bounds(doc);
  const offset = (size - 1) >> 1;
  const paint = (x: number, y: number) => {
    const rect = intersect(range, { x, y, w: size, h: size });
    for (let row = rect.y; row < rect.y + rect.h; row++) {
      for (let col = rect.x; col < rect.x + rect.w; col++) pixels.set(color, (row * doc.width + col) * 4);
    }
  };
  for (const { x, y } of points) {
    const left = x - offset, top = y - offset;
    paint(left, top);
    if (mirror) paint(doc.width - left - size, top);
  }
}

export function flood(pixels: Pixels, doc: Art, point: Point, color: Color, selection: Rect | null) {
  const range = selection ?? bounds(doc);
  if (!contains(range, point)) return;
  const packed = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4);
  const start = point.y * doc.width + point.x, old = packed[start];
  const next = (color[0] | color[1] << 8 | color[2] << 16 | color[3] << 24) >>> 0;
  if (old === next) return;
  const queue = new Uint32Array(range.w * range.h);
  let read = 0, write = 0;
  const add = (index: number) => {
    if (packed[index] === old) {
      packed[index] = next;
      queue[write++] = index;
    }
  };
  add(start);
  while (read < write) {
    const i = queue[read++], x = i % doc.width, y = Math.floor(i / doc.width);
    if (x > range.x) add(i - 1);
    if (x < range.x + range.w - 1) add(i + 1);
    if (y > range.y) add(i - doc.width);
    if (y < range.y + range.h - 1) add(i + doc.width);
  }
}

export function clearRect(pixels: Pixels, width: number, rect: Rect) {
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    const at = (y * width + rect.x) * 4;
    pixels.fill(0, at, at + rect.w * 4);
  }
}

export function subImage(pixels: Pixels, width: number, rect: Rect) {
  const result = blank(rect.w, rect.h);
  for (let y = 0; y < rect.h; y++) {
    const from = ((rect.y + y) * width + rect.x) * 4;
    result.set(pixels.subarray(from, from + rect.w * 4), y * rect.w * 4);
  }
  return result;
}

export function pastePixels(target: Pixels, doc: Art, pixels: Pixels, box: Rect) {
  const clip = intersect(box, bounds(doc));
  for (let y = clip.y; y < clip.y + clip.h; y++) {
    for (let x = clip.x; x < clip.x + clip.w; x++) {
      blend(target, (y * doc.width + x) * 4, pixels, ((y - box.y) * box.w + x - box.x) * 4);
    }
  }
}

export function resizeArt(doc: Art, width: number, height: number, anchor: Point) {
  checkSize(width, height, doc.layers.length, doc.frames.length);
  const x = Math.trunc((width - doc.width) * anchor.x / 2);
  const y = Math.trunc((height - doc.height) * anchor.y / 2);
  const clip = intersect({ x, y, w: doc.width, h: doc.height }, { x: 0, y: 0, w: width, h: height });
  const frames = doc.frames.map((frame) => frame.map((pixels) => {
    const resized = blank(width, height);
    for (let row = clip.y; row < clip.y + clip.h; row++) {
      const offset = ((row - y) * doc.width + clip.x - x) * 4;
      const target = (row * width + clip.x) * 4;
      resized.set(pixels.subarray(offset, offset + clip.w * 4), target);
    }
    return resized;
  }));
  return { ...doc, width, height, frames };
}

export function flipPixels(pixels: Pixels, doc: Art, horizontal: boolean) {
  const next = blank(doc.width, doc.height);
  for (let y = 0; y < doc.height; y++) {
    for (let x = 0; x < doc.width; x++) {
      const from = (y * doc.width + x) * 4;
      const xx = horizontal ? doc.width - 1 - x : x, yy = horizontal ? y : doc.height - 1 - y;
      next.set(pixels.subarray(from, from + 4), (yy * doc.width + xx) * 4);
    }
  }
  return next;
}
