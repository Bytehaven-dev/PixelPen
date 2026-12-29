import { atlasMaterials } from "../atlasMaterials";
import { projectNormalInvertY } from "../normal/direction";
import { compositeFrame, frameViewportReader } from "../compositor";
import { exportFormat } from "../exportProfile";
import { asRangeError, projectError } from "../projectErrors";
import type { Result } from "../errors";
import { newRasterLayer } from "../layers/edit";
import { isLayerEffectivelyVisible } from "../layers/tree";
import { frameOrderKey } from "../layers/frameOrder";
import { defaultMetadata, defaultTileConfig, MAX_FRAMES, MAX_UNIQUE_CEL_PIXELS } from "../types";
import type { ExportTarget, Frame, PixelDocument, Pixels } from "../types";
import { fadeSkinEmission, needsEmissionFade, readMaterialFrame } from "./materialOps";
import { canPreviewLighting, sceneForNormalSource } from "./lightingView";
import { lightingSceneIssue, type PbrScene } from "./multiLight";
import { materialCancelled } from "./task";
import { createPbrPreview } from "./pbrPreview";

export type LightingBake = {
  doc: PixelDocument;
  scene: PbrScene;
  variantId?: string | null;
  frame?: number;
  tagId?: string;
};

export function supportsLightingBake(target: ExportTarget) {
  return target === "png-sheet" || target === "png-sequence" || exportFormat(target).animationTarget;
}

/** Retain frame numbers for sequence names, tag order and durations. Only selected
 * frames need storage, and linked inputs including their materials render once. */
function planBake({ doc, frame, tagId, variantId, scene }: LightingBake):
  Result<{ output: PixelDocument; jobs: { index: number; cel: string }[] }> {
  const { width, height } = doc;
  if (!canPreviewLighting(width, height)) {
    return { ok: false, error: projectError("LIMIT_EXCEEDED", "光照烘焙的画布最大为 1024 × 1024。", "Lighting requires a canvas up to 1024 × 1024.") };
  }
  const tag = tagId === undefined ? undefined : doc.tags.find(item => item.id === tagId);
  const first = tag ? tag.from : frame ?? 0;
  const last = tag ? tag.to : frame ?? doc.frames.length - 1;
  if ((tagId !== undefined && (!tag || frame !== undefined)) || doc.frames.length > MAX_FRAMES
    || !Number.isInteger(first) || !Number.isInteger(last) || first < 0 || first > last || last >= doc.frames.length) {
    return { ok: false, error: projectError("INVALID_INPUT", "请重新选择要烘焙的帧范围或动画标签。", "Choose a valid frame range or animation tag to bake.") };
  }
  if (variantId != null && !doc.paletteVariants.some(item => item.id === variantId)) {
    return { ok: false, error: projectError("INVALID_INPUT", "预览皮肤已不存在，请重新选择。", "The preview skin no longer exists. Select another skin.") };
  }
  const issue = lightingSceneIssue(scene);
  if (issue) return { ok: false, error: issue };
  const layer = newRasterLayer("lit", "Lighting");
  const inputs = doc.layers.filter((item, index) =>
    (item.kind === "raster" || item.kind === "tilemap") && isLayerEffectivelyVisible(doc.layers, index));
  const maps = atlasMaterials(doc);
  const linked = new Map<string, string>();
  const jobs: { index: number; cel: string }[] = [];
  const frames = doc.frames.map(({ id, cels, durationMs }, index): Frame => {
    const result: Frame = { id, durationMs, cels: {}, events: [] };
    if (index < first || index > last) return result;
    const key = JSON.stringify([
      frameOrderKey(doc.layers, index),
      ...inputs.map(input => Object.hasOwn(cels, input.id) ? cels[input.id] : null),
      ...maps.map(map => Object.hasOwn(map.cels, id) ? map.cels[id] : null),
    ]);
    let cel = linked.get(key);
    if (!cel) {
      cel = "lit_" + index;
      linked.set(key, cel);
      jobs.push({ index, cel });
    }
    result.cels[layer.id] = cel;
    return result;
  });
  if (jobs.length * width * height > MAX_UNIQUE_CEL_PIXELS) {
    return { ok: false, error: projectError("LIMIT_EXCEEDED", "烘焙结果超出工程像素上限。请选择当前帧或较短的动画标签。",
      "Baked frames exceed the project pixel limit. Choose the current frame or a shorter animation tag.") };
  }
  // Whitelist only the fields needed for media export. In particular, no material
  // maps, live effects, skins, references or auxiliary cel stores enter the packet.
  const output: PixelDocument = {
    format: doc.format, version: doc.version, name: doc.name, width, height, fps: doc.fps,
    layers: [layer], activeLayer: 0, frames, activeFrame: doc.activeFrame, tags: doc.tags,
    metadata: { ...defaultMetadata(), animationPlays: doc.metadata.animationPlays, tagPlays: doc.metadata.tagPlays },
    palette: [], paletteVariants: [], normalMap: { enabled: false, cels: {} }, tileConfig: defaultTileConfig(),
    exportProfiles: [], celStore: new Map(),
  };
  return { ok: true, value: { output, jobs } };
}

/** One private preview worker per bake. Render sequentially so the preview
 * queue never supersedes a frame or uploads the whole source project. */
export async function tryBakeLighting(request: LightingBake, signal?: AbortSignal): Promise<Result<PixelDocument>> {
  if (signal?.aborted) return materialCancelled(signal);
  const plan = planBake(request);
  if (!plan.ok) return plan;
  const { output, jobs } = plan.value;
  const { doc, variantId } = request;
  // Explicit project metadata wins over a stale preset. Legacy callers can
  // still supply a scene convention for an untagged in-memory image.
  const scene = doc.materialMaps?.normalInvertY === undefined ? request.scene
    : sceneForNormalSource(request.scene, projectNormalInvertY(doc));
  const { width, height } = doc;
  const renderer = createPbrPreview(width, height);
  const options = { forExport: true, variantId };
  const rows = Math.max(16, Math.floor(512 * 1024 / (width * doc.layers.length)));
  let nextYield = performance.now() + 16;
  async function yieldToUI() {
    await new Promise(resolve => setTimeout(resolve, 0));
    nextYield = performance.now() + 16;
  }
  // The viewport reader includes neighbouring pixels required by live layer
  // effects. Lighting, bloom and CRT still run on the full composited frame.
  async function compositeBands(index: number, skin: string | null | undefined): Promise<Result<Pixels>> {
    const read = frameViewportReader(doc, index, { forExport: true, variantId: skin });
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += rows) {
      if (performance.now() >= nextYield) await yieldToUI();
      if (signal?.aborted) return materialCancelled(signal);
      pixels.set(read({ x: 0, y, w: width, h: Math.min(rows, height - y) }), y * width * 4);
    }
    return { ok: true, value: pixels };
  }
  signal?.addEventListener("abort", renderer.dispose, { once: true });
  try {
    for (const { index, cel } of jobs) {
      // A WebView without workers falls back to the same scalar renderer.
      if (performance.now() >= nextYield) await yieldToUI();
      if (signal?.aborted) return materialCancelled(signal);
      const diffuse = height <= rows ? { ok: true, value: compositeFrame(doc, index, options) } as const : await compositeBands(index, variantId);
      if (!diffuse.ok) return diffuse;
      let material = readMaterialFrame(doc, index, diffuse.value);
      if (needsEmissionFade(doc, variantId, material.emission)) {
        const original = height <= rows ? { ok: true, value: compositeFrame(doc, index, { forExport: true }) } as const : await compositeBands(index, null);
        if (!original.ok) return original;
        material = fadeSkinEmission(material, original.value);
      }
      const pixels = await renderer.tryRender(material, scene);
      if (signal?.aborted) return materialCancelled(signal);
      if (!pixels.ok) return pixels;
      output.celStore.set(cel, pixels.value);
    }
    return { ok: true, value: output };
  } finally {
    signal?.removeEventListener("abort", renderer.dispose);
    renderer.dispose();
  }
}

/** Legacy export API preserves the RangeError and AbortError contracts. */
export async function bakeLighting(request: LightingBake, signal?: AbortSignal): Promise<PixelDocument> {
  const result = await tryBakeLighting(request, signal);
  if (result.ok) return result.value;
  if (signal?.aborted) throw signal.reason;
  throw result.error.kind === "validation" ? asRangeError(result.error) : result.error;
}
