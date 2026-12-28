export { translateRaster, visibleBounds } from "../drawing/pixels";
import type { PixelEdit } from "../drawing/pixels";
import { addLayer } from "../layers/edit";
import { isLayerEffectivelyLocked, layerAncestors } from "../layers/tree";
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
export function generateMotionCels(
  doc: PixelDocument, sourceId: LayerId, range: FrameRange, output: MotionOutput,
  render: (frameIndex: number) => PixelEdit | null,
): PixelDocument {
  const index = doc.layers.findIndex(({ id }) => id === sourceId);
  if (doc.layers[index]?.kind !== "raster" || (output === "replace" && isLayerEffectivelyLocked(doc.layers, index))) return doc;
  const { from, to } = range;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to >= doc.frames.length || from > to) return doc;
  const generated: { frameIndex: number; pixels: Pixels | null }[] = [];
  let area = 0;
  for (let frameIndex = from; frameIndex <= to; frameIndex++) {
    const result = render(frameIndex);
    if (!result) continue;
    if (!result.dirty) {
      if (output === "replace" && rasterCelPixels(doc, sourceId, frameIndex)) generated.push({ frameIndex, pixels: null });
      continue;
    }
    area += doc.width * doc.height;
    if (area > MAX_UNIQUE_CEL_PIXELS) throw new RangeError("生成的 Cel 超出工程像素预算。");
    generated.push({ frameIndex, pixels: result.pixels });
  }
  if (!generated.length) return doc;
  let base = doc;
  let layerId = sourceId;
  if (output !== "replace") {
    const root = layerAncestors(doc.layers, index).at(-1);
    const roots = doc.layers.filter(({ parentId }) => parentId === null);
    const rootIndex = root && roots.indexOf(root);
    base = addLayer(doc, output.layerName, {
      parentId: null, index: rootIndex === undefined ? undefined : rootIndex + Number(!output.belowSource),
    });
    layerId = base.layers[base.activeLayer].id;
  }
  const edits: RasterCelWrite[] = generated.map((cel) => ({ ...cel, layerId }));
  const next = writeRasterCels(base, edits);
  if (next === base) throw new RangeError("生成的 Cel 超出工程像素预算。");
  return next;
}
