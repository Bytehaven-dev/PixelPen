import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, MutableRefObject } from "react";
import { nearestThumbnail, thumbnailSlices } from "./core/frameThumbnail";
import type { FrameCache } from "./core/frameCache";
import { frameOrderKey } from "./core/layers/frameOrder";
import type { PixelDocument, Pixels, Rect } from "./core/types";

let scratchCanvas: HTMLCanvasElement | undefined;
export { compositeFrameRegion } from "./core/compositor";
export { onionArt } from "./core/timeline/onion";

export type ArtworkPatch = { previous: Pixels; regions: readonly Rect[] };

function scratchSurface(pixels: Pixels, width: number, height: number) {
  if (!scratchCanvas) scratchCanvas = document.createElement("canvas");
  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  scratchCanvas.getContext("2d")!.putImageData(new ImageData(pixels, width, height), 0, 0);
  return scratchCanvas;
}

type ArtworkProps = {
  width: number; height: number; pixels: Pixels | null; maxSide?: number; integerUpscale?: boolean;
  suspended?: boolean;
  className?: string; label?: string; style?: CSSProperties; tint?: string; patch?: ArtworkPatch;
  canvasRef?: MutableRefObject<HTMLCanvasElement | null>;
  mirrors?: MutableRefObject<Set<HTMLCanvasElement>>;
};

function displaySize(width: number, height: number, maxSide?: number, integerUpscale = false) {
  const fit = maxSide ? maxSide / Math.max(width, height) : 1;
  const scale = integerUpscale && fit > 1 ? Math.floor(fit) : Math.min(1, fit);
  return { w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)) };
}

const scaledArt = new WeakMap<Pixels, { key: string; pixels: Pixels }>();

function scaledPixels(pixels: Pixels, width: number, height: number, w: number, h: number): Pixels {
  if (w === width && h === height) return pixels;
  const key = `${width},${height},${w},${h}`;
  const cached = scaledArt.get(pixels);
  if (cached?.key === key) return cached.pixels;
  const output = nearestThumbnail(pixels, width, height, w, h);
  scaledArt.set(pixels, { key, pixels: output });
  return output;
}

function writePatch(context: CanvasRenderingContext2D, image: ImageData, regions: readonly Rect[]) {
  for (const rect of regions) {
    if (rect.w > 0 && rect.h > 0) {
      context.putImageData(image, 0, 0, rect.x, rect.y, rect.w, rect.h);
    }
  }
}

function syncMirror(target: HTMLCanvasElement, source: HTMLCanvasElement) {
  if (!source.width || !source.height) return;
  if (target.width !== source.width || target.height !== source.height) {
    target.width = source.width;
    target.height = source.height;
  }
  const ctx = target.getContext("2d");
  if (!ctx) return;
  ctx.globalCompositeOperation = "copy";
  ctx.drawImage(source, 0, 0);
}

export const WrapMirror = memo(function WrapMirror({
  width, height, className, source, mirrors,
}: {
  width: number; height: number; className?: string;
  source: MutableRefObject<HTMLCanvasElement | null>;
  mirrors: MutableRefObject<Set<HTMLCanvasElement>>;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const set = mirrors.current;
    set.add(canvas);
    if (source.current) syncMirror(canvas, source.current);
    return () => { set.delete(canvas); };
  }, [source, mirrors, width, height]);
  return <canvas ref={ref} width={width} height={height} className={className} aria-hidden />;
});

export const Artwork = memo(function Artwork({ width, height, pixels, maxSide, integerUpscale, className, label, style, tint, patch, canvasRef, mirrors, suspended }: ArtworkProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const written = useRef<{ pixels: Pixels | null; w: number; h: number; tint?: string }>(null);
  const { w, h } = displaySize(width, height, maxSide, integerUpscale);
  useLayoutEffect(() => {
    if (canvasRef) canvasRef.current = ref.current;
    return () => { if (canvasRef && canvasRef.current === ref.current) canvasRef.current = null; };
  }, [canvasRef]);
  useLayoutEffect(() => {
    if (suspended) {
      // Keep the last image through collapse. Resizing the canvas clears it.
      if (written.current?.w !== w || written.current.h !== h) written.current = { pixels: null, w, h };
      return;
    }
    function syncMirrors() {
      const src = ref.current;
      if (!src || !mirrors?.current.size) return;
      for (const target of mirrors.current) syncMirror(target, src);
    }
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
        syncMirrors();
        return;
      }
      context.clearRect(0, 0, w, h);
      if (!pixels) {
        syncMirrors();
        return;
      }
      context.imageSmoothingEnabled = false;
      context.drawImage(scratchSurface(scaledPixels(pixels, width, height, w, h), w, h), 0, 0);
      if (tint) {
        context.globalCompositeOperation = "source-in";
        context.fillStyle = tint;
        context.fillRect(0, 0, w, h);
        context.globalCompositeOperation = "source-over";
      }
      syncMirrors();
    }
    if (written.current) paint();
    else if (pixels) {
      const frame = requestAnimationFrame(paint);
      return () => cancelAnimationFrame(frame);
    }
  }, [width, height, w, h, pixels, tint, patch, mirrors, suspended]);
  return <canvas ref={ref} width={w} height={h} className={className} style={style} role={label ? "img" : undefined}
    aria-label={label} aria-hidden={label ? undefined : true} />;
});

type FrameArtProps = { doc: PixelDocument; index: number; variantId?: string | null; maxSide?: number; source?: FrameThumbnailSource; cache?: FrameCache | null };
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
    variantId, frameOrderKey(doc.layers, index), sourceId(doc.tilesets), sourceId(doc.tilePixelStore), ...doc.layers.map((layer) => {
      if (!Object.hasOwn(cels, layer.id)) return 0;
      const id = cels[layer.id];
      return layer.kind === "tilemap" ? sourceId(doc.tilemapStore?.get(id)) : sourceId(doc.celStore.get(id));
    })]);
}

export function frameThumbnailSource(doc: PixelDocument, index: number, variantId: string | null, pixels: Pixels): FrameThumbnailSource {
  return { key: frameKey(doc, index, variantId), pixels };
}

// All previews share a time slice. A timed-out callback still advances one tile during continuous input.
const pendingSlices = new Set<() => boolean>();
let scheduled = false;
function requestSlice() {
  if (scheduled || !pendingSlices.size) return;
  scheduled = true;
  if (typeof requestIdleCallback === "function") requestIdleCallback(drainSlices, { timeout: 120 });
  else window.setTimeout(() => drainSlices(), 16);
}

function drainSlices(deadline?: IdleDeadline) {
  const end = performance.now() + 4;
  try {
    while (pendingSlices.size) {
      const step = pendingSlices.values().next().value!;
      pendingSlices.delete(step);
      if (!step()) pendingSlices.add(step);
      if (performance.now() >= end || (deadline && deadline.timeRemaining() < 1)) break;
    }
  } finally {
    scheduled = false;
    requestSlice();
  }
}

function scheduleThumbnail(doc: PixelDocument, index: number, variantId: string | null | undefined,
  w: number, h: number, cache: FrameCache | null | undefined, done: (pixels: Pixels) => void) {
  const task = thumbnailSlices(doc, index, variantId, w, h);
  let started = false;
  const step = () => {
    const ready = !started && cache?.peek(index);
    if (ready) {
      done(nearestThumbnail(ready, doc.width, doc.height, w, h));
      return true;
    }
    started = true;
    const result = task.next();
    if (result.done) done(result.value);
    return !!result.done;
  };
  pendingSlices.add(step);
  requestSlice();
  return () => { pendingSlices.delete(step); };
}

export const FrameThumbnail = memo(function FrameThumbnail({ doc, index, variantId, maxSide = 56, source, cache }: FrameArtProps) {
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
    if (!cacheKey || shared) return;
    const cached = frameCache.get(cacheKey);
    if (cached) {
      frameCache.delete(cacheKey);
      frameCache.set(cacheKey, cached);
      return;
    }
    // The key identifies the composition inputs, so unrelated document edits preserve in-flight thumbnails.
    let job = thumbnailJobs.get(cacheKey);
    if (!job) {
      const listeners = new Set<(pixels: Pixels) => void>();
      const cancel = scheduleThumbnail(doc, index, variantId, w, h, cache, (pixels) => {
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

export async function decodeLocalImage(file: Blob, maxSide?: number, checkSource?: (width: number, height: number) => void) {
  const bitmap = await createImageBitmap(file);
  try {
    checkSource?.(bitmap.width, bitmap.height);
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
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.putImageData(new ImageData(pixels, width, height), 0, 0);
  canvas.toBlob((blob) => { if (blob) downloadBlob(blob, filename); }, "image/png");
}
