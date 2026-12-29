import { flipCanvas, rotateCanvas } from "../fx/canvasOps";
import { projectNormalInvertY } from "./direction";
import { normalTransform } from "./encoding";
import { tryPixelCapacity } from "../projectBudget";
import type { Result } from "../errors";
import { getMaterialMaps, referencedCelIds, withMaterialMaps } from "../types";
import type { MaterialChannel, PixelDocument, Pixels } from "../types";

type Orientation = "x" | "y" | 90 | -90 | 180;

/** Undefined means plain RGBA. The 3D painted-normal raster always uses +Y. */
export function targetNormalInvertY(
  doc: PixelDocument, target: { channel?: MaterialChannel; layerId: string | null } | null,
): boolean | undefined {
  if (target?.channel === "normal") return projectNormalInvertY(doc);
  if (target?.layerId && target.layerId === doc.material3d?.layers.normal) return false;
}

/** Prepare the source references and transformed buffers for the canvas operation. */
export function orientCanvasCels(doc: PixelDocument, op: Orientation, invertY = projectNormalInvertY(doc)) {
  const result = tryOrientCanvasCels(doc, op, invertY);
  if (!result.ok) throw result.error;
  return result.value;
}

export function tryOrientCanvasCels(doc: PixelDocument, op: Orientation, invertY = projectNormalInvertY(doc)):
  Result<{ source: PixelDocument; buffers: Map<string, Pixels> }> {
  const { width, height } = doc;
  const maps = getMaterialMaps(doc);
  const normal = new Set(Object.values(maps.cels.normal));
  const paintedLayer = doc.material3d?.layers.normal;
  const painted = new Set<string>();
  const colors = new Set([...Object.values(maps.cels.emission), ...Object.values(maps.cels.specular)]);
  for (const brush of doc.customBrushes ?? []) colors.add(brush.celId);
  const raster = new Set(doc.layers.filter(layer => layer.kind === "raster").map(layer => layer.id));
  for (const frame of doc.frames) {
    for (const [layer, id] of Object.entries(frame.cels)) {
      if (raster.has(layer)) (layer === paintedLayer ? painted : colors).add(id);
    }
  }
  // Keep links between frames, but separate color data and independent normal tracks.
  const split = new Map<string, string>();
  for (const id of normal) if (colors.has(id) || painted.has(id)) split.set(id, "normal_" + crypto.randomUUID());
  const splitPainted = new Map<string, string>();
  for (const id of painted) if (colors.has(id)) splitPainted.set(id, "normal_" + crypto.randomUUID());
  let source = doc;
  if (split.size) {
    const cels = Object.fromEntries(Object.entries(maps.cels.normal).map(([frame, id]) => [frame, split.get(id) ?? id]));
    source = withMaterialMaps(doc, { ...maps, cels: { ...maps.cels, normal: cels } });
  }
  if (paintedLayer && splitPainted.size) {
    source = { ...source, frames: doc.frames.map(frame => {
      const copy = splitPainted.get(frame.cels[paintedLayer]);
      return copy ? { ...frame, cels: { ...frame.cels, [paintedLayer]: copy } } : frame;
    }) };
  }
  if (source !== doc) {
    const budget = tryPixelCapacity(source);
    if (!budget.ok) return budget;
  }
  const sprite = normalTransform(op, invertY);
  const surface = normalTransform(op, false);
  const buffers = new Map<string, Pixels>();
  for (const id of referencedCelIds(doc)) {
    const original = doc.celStore.get(id)!;
    const { pixels } = typeof op === "number" ? rotateCanvas(original, width, height, op / 90)
      : flipCanvas(original, width, height, op === "x" ? "horizontal" : "vertical");
    buffers.set(id, pixels);
    if (normal.has(id)) {
      const copy = split.get(id);
      const vectors = copy ? pixels.slice() : pixels;
      sprite.apply(vectors);
      if (copy) buffers.set(copy, vectors);
    }
    if (painted.has(id)) {
      const copy = splitPainted.get(id);
      const vectors = copy ? pixels.slice() : pixels;
      surface.apply(vectors);
      if (copy) buffers.set(copy, vectors);
    }
  }
  return { ok: true, value: { source, buffers } };
}
