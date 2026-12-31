import { idAllocator } from "../layers/edit";
import { tryMakeHeightNormal, tryMakeMaterial3DMaps, tryReadMaterial3DCel } from "../material3d/maps";
import { recordDiagnostic } from "../diagnostics";
import type { AppError, Result } from "../errors";
import type { MaterialDisplay } from "../materialControls";
import { readMaterialFrame } from "../pbr/materialOps";
import type { PbrFrame } from "../pbr/materialOps";
import { lightingFrameLimit } from "../pbr/playbackLighting";
import { splitMaterialSelection } from "../selection/rasterTargets";
import { MAX_SIDE } from "../types";
import type { PixelDocument, Pixels } from "../types";

/** Display only. Keep picking and edits on the original channel bytes. */
export function normalCanvasPixels(display: MaterialDisplay, base: Pixels, normal: Pixels | null): Pixels {
  if (display === "base" || display === "lit") return base;
  if (normal?.length !== base.length) normal = null;
  if (display === "channel") return normal ?? new Uint8ClampedArray(base.length);

  // Blend by coverage so a solid flat normal still leaves the artwork visible,
  // and hidden RGB on either side cannot tint the other side.
  const out = base.slice();
  for (let i = 0; i < out.length; i += 4) {
    const guide = base[i + 3] * 2;
    if (!normal || !normal[i + 3]) {
      out[i + 3] = guide / 5;
      continue;
    }
    const ink = normal[i + 3] * 3;
    const weight = ink / (guide + ink);
    out[i] += (normal[i] - base[i]) * weight;
    out[i + 1] += (normal[i + 1] - base[i + 1]) * weight;
    out[i + 2] += (normal[i + 2] - base[i + 2]) * weight;
    out[i + 3] = (guide + ink) / 5;
  }
  return out;
}

function withDraft(doc: PixelDocument, layerId: string, draft: Pixels): Result<PixelDocument> {
  if (draft.length !== doc.width * doc.height * 4 ||
      !doc.layers.some(layer => layer.id === layerId && layer.kind === "raster")) return { ok: true, value: doc };
  const read = tryReadMaterial3DCel(doc, layerId);
  if (!read.ok) return read;
  const cel = read.value;
  if (cel) {
    // Honour linked artwork without leaking normal vectors into a shared base cel.
    const split = splitMaterialSelection(doc, layerId, cel.id);
    return { ok: true, value: { ...doc, frames: split?.frames ?? doc.frames, celStore: new Map(doc.celStore).set(split?.celId ?? cel.id, draft) } };
  }
  const id = idAllocator("draft", doc.celStore.keys())();
  const frames = doc.frames.slice(), frame = frames[doc.activeFrame];
  frames[doc.activeFrame] = { ...frame, cels: { ...frame.cels, [layerId]: id } };
  return { ok: true, value: { ...doc, frames, celStore: new Map(doc.celStore).set(id, draft) } };
}

// During a relief stroke the document is immutable. Only the normal input to
// the lighting worker changes, so it can also reuse the uploaded color maps.
const surfaceColors = new WeakMap<PixelDocument, {
  frame: number; variant: string | null; diffuse: Pixels; emission: Pixels | null;
}>();

/** Match the map sampler's fractional coverage. Round only the final bytes. */
function paintedDraft(pixels: Pixels, opacity: number): Pixels {
  const scale = opacity / 100;
  let resolved: Pixels | undefined;
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] * scale;
    if (alpha === 255 || (pixels[i + 3] === 255 && pixels[i] === 128 && pixels[i + 1] === 128 && pixels[i + 2] === 255)) continue;
    resolved ??= pixels.slice();
    const flat = 255 - alpha;
    resolved[i] = Math.round((pixels[i] * alpha + 128 * flat) / 255);
    resolved[i + 1] = Math.round((pixels[i + 1] * alpha + 128 * flat) / 255);
    resolved[i + 2] = Math.round((pixels[i + 2] * alpha + 255 * flat) / 255);
    resolved[i + 3] = 255;
  }
  return resolved ?? pixels;
}

// The material panel reports the channel failure. Never composite a visible data layer
// into the fallback, or allocate a full canvas for an invalid/oversized document.
const reportedFallbacks = new WeakSet<PixelDocument>();
function baseOnly(doc: PixelDocument, error: AppError): PbrFrame {
  if (![doc.width, doc.height].every(n => Number.isInteger(n) && n > 0 && n <= MAX_SIDE)) throw error;
  if (!reportedFallbacks.has(doc)) {
    reportedFallbacks.add(doc);
    recordDiagnostic("material.preview", error);
  }
  const id = doc.material3d?.layers?.base;
  const cels = doc.frames[doc.activeFrame]?.cels;
  const base = id && cels && Object.hasOwn(cels, id) ? doc.celStore.get(cels[id]) : undefined;
  const size = doc.width * doc.height * 4;
  const diffuse = base?.length === size ? base.slice() : new Uint8ClampedArray(size);
  return { diffuse, normal: null, emission: null, specular: null };
}

/** The canvas previews relief edits even while the model and export use the other source. */
export function materialPreviewFrame(doc: PixelDocument, layerId?: string, draft?: Pixels, variant: string | null = null): PbrFrame {
  const settings = doc.material3d;
  if (!settings) return readMaterialFrame(doc);
  const active = layerId ?? doc.layers[doc.activeLayer]?.id;
  const normalSource = active === settings.layers?.normal ? "paint"
    : active === settings.layers?.height ? "height" : settings.normalSource;
  const cached = surfaceColors.get(doc);
  const reuse = cached?.frame === doc.activeFrame && cached.variant === variant;
  let view = doc;
  if (draft && layerId !== undefined && draft.length === doc.width * doc.height * 4) {
    // An isolated normal draft needs neither a store copy nor a linked-cell split.
    if (reuse && layerId === settings.layers.normal) {
      const layer = doc.layers.find(layer => layer.id === layerId && layer.kind === "raster");
      if (layer) return { diffuse: cached.diffuse, normal: paintedDraft(draft, layer.opacity), emission: cached.emission, specular: null };
    }
    const result = withDraft(doc, layerId, draft);
    if (!result.ok) return baseOnly(doc, result.error);
    view = result.value;
    if (reuse && layerId === settings.layers.height && view !== doc) {
      const height = tryMakeHeightNormal(view, settings);
      if (!height.ok) return baseOnly(doc, height.error);
      return { diffuse: cached.diffuse, normal: height.value, emission: cached.emission, specular: null };
    }
  }
  const maps = tryMakeMaterial3DMaps(view, { ...settings, normalSource }, variant);
  if (!maps.ok) return baseOnly(doc, maps.error);
  const { base, normal, emission } = maps.value;
  // 3D emission RGB already includes strength. Copy before masking alpha so
  // cached 3D material maps remain immutable across variants and frames.
  let emissive = false;
  for (let i = 0; i < emission.length; i += 4) {
    if (base[i + 3] && (emission[i] || emission[i + 1] || emission[i + 2])) {
      emissive = true;
      break;
    }
  }
  let maskedEmission: Pixels | null = null;
  if (emissive) {
    maskedEmission = emission.slice();
    for (let i = 3; i < maskedEmission.length; i += 4) maskedEmission[i] = base[i];
  }
  const frame = { diffuse: base, normal, emission: maskedEmission, specular: null };
  if (active === settings.layers.normal || active === settings.layers.height) {
    surfaceColors.set(doc, { frame: doc.activeFrame, variant, diffuse: base, emission: frame.emission });
  }
  return frame;
}

/** Share immutable diffuse, normal and optional emission between the visible
 * canvas, playback prefetch and pause. Draft buffers never enter this cache. */
export function createMaterialPreviewReader(doc: PixelDocument, activeLayer: number, variant: string | null) {
  const limit = lightingFrameLimit(doc);
  const entries = new Map<number, { view: PixelDocument; frame: PbrFrame }>();
  return (index: number, layerId?: string, draft?: Pixels): PbrFrame => {
    let entry = entries.get(index);
    if (entry) entries.delete(index);
    else {
      const view = { ...doc, activeFrame: index, activeLayer };
      entry = { view, frame: materialPreviewFrame(view, undefined, undefined, variant) };
    }
    entries.set(index, entry);
    if (entries.size > limit) entries.delete(entries.keys().next().value!);
    return draft && layerId !== undefined ? materialPreviewFrame(entry.view, layerId, draft, variant) : entry.frame;
  };
}
