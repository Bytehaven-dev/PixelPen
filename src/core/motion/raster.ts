export { translateRaster, visibleBounds } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { AppError, type Result } from "../errors";
import { getLocale } from "../i18n";
import { tryProjectPixelCount } from "../projectBudget";
import { tryAddLayer } from "../layers/edit";
import { isLayerProtected, layerAncestors } from "../layers/tree";
import { getCelId, writeRasterCels } from "../timeline/ops";
import type { RasterCelWrite } from "../timeline/ops";
import { MAX_UNIQUE_CEL_PIXELS } from "../types";
import type { LayerId, PixelDocument, Pixels } from "../types";

export type FrameRange = { from: number; to: number };
export type MotionOutput = "replace" | { layerName: string; belowSource?: boolean };

export function rasterCelPixels(doc: PixelDocument, layerId: LayerId, frameIndex: number): Pixels | null {
  const frame = doc.frames[frameIndex];
  const id = frame && getCelId(frame, layerId);
  return id ? doc.celStore.get(id) ?? null : null;
}

/** Build all affected cels before returning a single immutable document edit. */
export function tryGenerateMotionCels(
  doc: PixelDocument, sourceId: LayerId, range: FrameRange, output: MotionOutput,
  render: (frameIndex: number) => PixelEdit | Result<PixelEdit> | null,
): Result<PixelDocument> {
  const index = doc.layers.findIndex(({ id }) => id === sourceId);
  if (doc.layers[index]?.kind !== "raster" || (output === "replace" && isLayerProtected(doc.layers, index))) {
    return { ok: false, error: new AppError("EDIT_REJECTED", getLocale() === "en-US"
      ? "Select an editable raster layer." : "请选择可编辑的光栅图层。") };
  }
  const { from, to } = range;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to >= doc.frames.length || from > to) {
    return { ok: false, error: new AppError("INVALID_INPUT", getLocale() === "en-US"
      ? "Check the start and end frames." : "请检查起始帧与结束帧。") };
  }
  const budgetFailure = () => ({ ok: false, error: new AppError("LIMIT_EXCEEDED", getLocale() === "en-US"
    ? "The motion exceeds the project pixel limit. Use fewer frames." : "生成动作将超过工程像素上限，请减少帧数。") } as const);
  // A new layer always needs fresh storage. A replacement can release old frame references.
  const used = tryProjectPixelCount(doc);
  if (!used.ok) return used;
  const remaining = MAX_UNIQUE_CEL_PIXELS - (output === "replace" ? 0 : used.value);
  const generated: { frameIndex: number; pixels: Pixels | null }[] = [];
  let area = 0;
  for (let frameIndex = from; frameIndex <= to; frameIndex++) {
    const rendered = render(frameIndex);
    if (!rendered) continue;
    if ("ok" in rendered && !rendered.ok) return rendered;
    const result = "ok" in rendered ? rendered.value : rendered;
    if (!result.dirty) {
      if (output === "replace" && rasterCelPixels(doc, sourceId, frameIndex)) generated.push({ frameIndex, pixels: null });
      continue;
    }
    area += doc.width * doc.height;
    if (area > remaining) return budgetFailure();
    generated.push({ frameIndex, pixels: result.pixels });
  }
  if (!generated.length) return { ok: true, value: doc };
  let base = doc;
  let layerId = sourceId;
  if (output !== "replace") {
    const root = layerAncestors(doc.layers, index).at(-1);
    const roots = doc.layers.filter(({ parentId }) => parentId === null);
    // Splitting a clipping stack redirects its masks even on untouched frames.
    let insertion = root ? roots.indexOf(root) + Number(!output.belowSource) : roots.length;
    if (output.belowSource) {
      while (insertion > 0 && roots[insertion]?.clippingMask) insertion--;
    }
    // Keep bottom orphan clips unattached as well.
    while (roots[insertion]?.clippingMask) insertion++;
    const added = tryAddLayer(doc, output.layerName, { parentId: null, index: insertion });
    if (!added.ok) return added;
    base = added.value;
    layerId = base.layers[base.activeLayer].id;
  }
  const edits: RasterCelWrite[] = generated.map((cel) => ({ ...cel, layerId }));
  const next = writeRasterCels(base, edits);
  if (next === base) return budgetFailure();
  return { ok: true, value: next };
}

/** Older callers used an unchanged document for a missing layer or invalid frame range. */
export function generateMotionCels(...args: Parameters<typeof tryGenerateMotionCels>): PixelDocument {
  const result = tryGenerateMotionCels(...args);
  if (result.ok) return result.value;
  if (result.error.code === "EDIT_REJECTED" || result.error.code === "INVALID_INPUT") return args[0];
  throw new RangeError(result.error.message, { cause: result.error });
}
