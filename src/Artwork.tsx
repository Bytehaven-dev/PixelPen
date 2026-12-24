import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { compositeFrame, compositeFrameViewport } from "./core/compositor";
import type { CompositeFrameOptions } from "./core/compositor";
import { pixelWords } from "./core/drawing/pixels";
import type { FrameCache } from "./core/frameCache";
import { getOnionFrames } from "./core/timeline/onion";
import type { OnionSettings } from "./core/timeline/onion";
import type { PixelDocument, Pixels, Rect } from "./core/types";

const surfaces = new WeakMap<Pixels, HTMLCanvasElement>();
export { compositeFrameRegion } from "./core/compositor";

export type ArtworkPatch = { previous: Pixels; regions: readonly Rect[] };

function surface(pixels: Pixels, width: number, height: number) {
  let canvas = surfaces.get(pixels);
  if (!canvas || canvas.width !== width || canvas.height !== height) {
    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")!.putImageData(new ImageData(pixels, width, height), 0, 0);
    surfaces.set(pixels, canvas);
  }
  return canvas;
}

type ArtworkProps = {
  width: number; height: number; pixels: Pixels | null; maxSide?: number;
  className?: string; label?: string; style?: CSSProperties; tint?: string; patch?: ArtworkPatch;
};

function displaySize(width: number, height: number, maxSide?: number) {
  const scale = maxSide ? Math.min(1, maxSide / Math.max(width, height)) : 1;
  return { w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)) };
}

const scaledArt = new WeakMap<Pixels, { key: string; pixels: Pixels }>();

function scaledPixels(pixels: Pixels, width: number, height: number, w: number, h: number): Pixels {
  if (w === width && h === height) return pixels;
  const key = `${width},${height},${w},${h}`;
  const cached = scaledArt.get(pixels);
  if (cached?.key === key) return cached.pixels;
  const output = new Uint8ClampedArray(w * h * 4);
  const source = pixelWords(pixels);
  const target = new Uint32Array(output.buffer);
  for (let y = 0; y < h; y++) {
    const row = Math.floor((y + .5) * height / h) * width;
    for (let x = 0; x < w; x++) target[y * w + x] = source[row + Math.floor((x + .5) * width / w)];
  }
  scaledArt.set(pixels, { key, pixels: output });
  return output;
}

function writePatch(context: CanvasRenderingContext2D, image: ImageData, regions: readonly Rect[]) {
  const first = regions[0];
  if (!first) return;
  let { x, y } = first;
  let right = x + first.w, bottom = y + first.h;
  for (const rect of regions) {
    x = Math.min(x, rect.x);
    y = Math.min(y, rect.y);
    right = Math.max(right, rect.x + rect.w);
    bottom = Math.max(bottom, rect.y + rect.h);
  }
  context.putImageData(image, 0, 0, x, y, right - x, bottom - y);
}

export const Artwork = memo(function Artwork({ width, height, pixels, maxSide, className, label, style, tint, patch }: ArtworkProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const written = useRef<{ pixels: Pixels | null; w: number; h: number; tint?: string }>(null);
  const { w, h } = displaySize(width, height, maxSide);
  useLayoutEffect(() => {
    function paint() {
      const context = ref.current?.getContext("2d");
      if (!context) return;
      const previous = written.current;
      written.current = { pixels, w, h, tint };
      const currentSize = previous?.w === w && previous.h === h;
      if (currentSize && previous.pixels === pixels && previous.tint === tint) return;
      if (!tint && pixels) {
        const image = new ImageData(scaledPixels(pixels, width, height, w, h), w, h);
        if (w === width && h === height && currentSize && !previous.tint && patch?.previous === previous.pixels) {
          writePatch(context, image, patch.regions);
        } else {
          context.putImageData(image, 0, 0);
        }
        return;
      }
      context.clearRect(0, 0, w, h);
      if (!pixels) return;
      context.imageSmoothingEnabled = false;
      context.drawImage(surface(scaledPixels(pixels, width, height, w, h), w, h), 0, 0);
      if (tint) {
        context.globalCompositeOperation = "source-in";
        context.fillStyle = tint;
        context.fillRect(0, 0, w, h);
        context.globalCompositeOperation = "source-over";
      }
    }
    if (written.current) paint();
    else if (pixels) {
      const frame = requestAnimationFrame(paint);
      return () => cancelAnimationFrame(frame);
    }
  }, [width, height, w, h, pixels, tint, patch]);
  return <canvas ref={ref} width={w} height={h} className={className} style={style} role={label ? "img" : undefined}
    aria-label={label} aria-hidden={label ? undefined : true} />;
});

type FrameArtProps = { doc: PixelDocument; index: number; variantId?: string | null; maxSide?: number; source?: FrameThumbnailSource };
type FrameThumbnailSource = { key: string; pixels: Pixels };

let thumbnailObserver: IntersectionObserver | undefined;
const thumbnailCallbacks = new WeakMap<Element, (visible: boolean) => void>();
const frameCache = new Map<string, Pixels>();
const thumbnailJobs = new Map<string, { listeners: Set<(pixels: Pixels) => void>; cancel: () => void }>();
const sourceIds = new WeakMap<object, number>();
let lastSourceId = 0;

function sourceId(source: object | undefined) {
  if (!source) return 0;
  let id = sourceIds.get(source);
  if (id === undefined) sourceIds.set(source, id = ++lastSourceId);
  return id;
}

function frameKey(doc: PixelDocument, index: number, variantId?: string | null) {
  const cels = doc.frames[index].cels;
  if (!Object.keys(cels).length) return "";
  return JSON.stringify([doc.width, doc.height, sourceId(doc.layers), sourceId(doc.palette), sourceId(doc.paletteVariants),
    variantId, sourceId(doc.tilesets), sourceId(doc.tilePixelStore), ...doc.layers.map((layer) => {
      if (!Object.hasOwn(cels, layer.id)) return 0;
      const id = cels[layer.id];
      return layer.kind === "tilemap" ? sourceId(doc.tilemapStore?.get(id)) : sourceId(doc.celStore.get(id));
    })]);
}

export function frameThumbnailSource(doc: PixelDocument, index: number, variantId: string | null, pixels: Pixels): FrameThumbnailSource {
  return { key: frameKey(doc, index, variantId), pixels };
}

function scheduleThumbnail(doc: PixelDocument, index: number, variantId: string | null | undefined,
  w: number, h: number, done: (pixels: Pixels) => void) {
  const { width, height } = doc;
  const edge = 32;
  const output = new Uint8ClampedArray(w * h * 4);
  const words = new Uint32Array(output.buffer);
  let x = 0, y = 0;
  let token = 0;
  function chunk(timeRemaining: () => number) {
    while (y < height && timeRemaining() > 3) {
      const right = Math.min(x + edge, width), bottom = Math.min(y + edge, height);
      const startX = Math.max(0, Math.ceil(x * w / width - .5)), endX = Math.ceil(right * w / width - .5);
      const startY = Math.max(0, Math.ceil(y * h / height - .5)), endY = Math.ceil(bottom * h / height - .5);
      if (startX < endX && startY < endY) {
        const tile = compositeFrameViewport(doc, index, { variantId, forExport: true }, { x, y, w: right - x, h: bottom - y });
        const input = pixelWords(tile);
        for (let ty = startY; ty < endY; ty++) {
          const row = (Math.floor((ty + .5) * height / h) - y) * (right - x);
          for (let tx = startX; tx < endX; tx++) words[ty * w + tx] = input[row + Math.floor((tx + .5) * width / w) - x];
        }
      }
      if (right === width) { x = 0; y = bottom; }
      else x = right;
    }
    if (y === height) done(output);
    else schedule();
  }
  function schedule() {
    if (typeof requestIdleCallback === "function") token = requestIdleCallback((deadline) => chunk(() => deadline.timeRemaining()));
    else token = window.setTimeout(() => {
      const start = performance.now();
      chunk(() => 5 - (performance.now() - start));
    }, 40);
  }
  schedule();
  return () => typeof cancelIdleCallback === "function" ? cancelIdleCallback(token) : clearTimeout(token);
}

export const FrameThumbnail = memo(function FrameThumbnail({ doc, index, variantId, maxSide = 56, source }: FrameArtProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [deferred, setDeferred] = useState<{ key: string; pixels: Pixels }>();
  const key = useMemo(() => visible ? frameKey(doc, index, variantId) : "", [doc, index, variantId, visible]);
  const { w, h } = displaySize(doc.width, doc.height, maxSide);
  const cacheKey = key && `${key}:${w},${h}`;
  const shared = key && key === source?.key ? source.pixels : undefined;
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    thumbnailObserver ??= new IntersectionObserver((entries) => {
      for (const entry of entries) thumbnailCallbacks.get(entry.target)?.(entry.isIntersecting);
    });
    thumbnailCallbacks.set(element, setVisible);
    thumbnailObserver.observe(element);
    return () => {
      thumbnailObserver?.unobserve(element);
      thumbnailCallbacks.delete(element);
    };
  }, []);
  useEffect(() => {
    if (!cacheKey || shared || frameCache.has(cacheKey)) return;
    // The key identifies the composition inputs, so unrelated document edits preserve in-flight thumbnails.
    let job = thumbnailJobs.get(cacheKey);
    if (!job) {
      const listeners = new Set<(pixels: Pixels) => void>();
      const cancel = scheduleThumbnail(doc, index, variantId, w, h, (pixels) => {
        thumbnailJobs.delete(cacheKey);
        if (frameCache.size >= 48) frameCache.delete(frameCache.keys().next().value!);
        frameCache.set(cacheKey, pixels);
        for (const notify of listeners) notify(pixels);
      });
      job = { listeners, cancel };
      thumbnailJobs.set(cacheKey, job);
    }
    const pending = job;
    const show = (pixels: Pixels) => setDeferred({ key: cacheKey, pixels });
    pending.listeners.add(show);
    return () => {
      pending.listeners.delete(show);
      if (pending.listeners.size === 0 && thumbnailJobs.get(cacheKey) === pending) {
        pending.cancel();
        thumbnailJobs.delete(cacheKey);
      }
    };
  }, [cacheKey, Boolean(shared)]);
  const art = shared ? scaledPixels(shared, doc.width, doc.height, w, h)
    : deferred?.key === cacheKey ? deferred.pixels : frameCache.get(cacheKey) ?? null;
  return <span ref={ref} className="frame-thumbnail">
    {visible && <Artwork width={w} height={h} pixels={art} />}
  </span>;
});

export function onionArt(doc: PixelDocument, index: number, settings: OnionSettings, options: CompositeFrameOptions, cache?: FrameCache | null) {
  return getOnionFrames(doc, index, settings).map((frame) => {
    const filter = settings.layers !== "visible";
    if (cache) return { ...frame, pixels: cache.pixels(frame.frameIndex, filter ? frame.layerIds : undefined) };
    const allowed = new Set(frame.layerIds);
    const layers = doc.layers.map((layer) => filter && (layer.kind === "raster" || layer.kind === "tilemap") && !allowed.has(layer.id)
      ? { ...layer, visible: false } : layer);
    return { ...frame, pixels: compositeFrame({ ...doc, layers }, frame.frameIndex, { ...options, forExport: true }) };
  });
}

export async function decodeLocalImage(file: Blob, maxSide?: number) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = maxSide ? Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height)) : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return { canvas, scale, width: canvas.width, height: canvas.height,
      pixels: canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data };
  } finally {
    bitmap.close();
  }
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadPng(pixels: Pixels, width: number, height: number, filename: string) {
  surface(pixels, width, height).toBlob((blob) => { if (blob) downloadBlob(blob, filename); }, "image/png");
}
