import { flipCanvas, rotateCanvas } from "../fx/canvasOps";
import { assertPixelCapacity } from "../projectBudget";
import { getMaterialMaps, referencedCelIds, withMaterialMaps } from "../types";
import type { PixelDocument, Pixels } from "../types";

type Orientation = "x" | "y" | 90 | -90 | 180;
const negate = (byte: number) => byte === 128 ? 128 : 255 - byte;

// Tangent space is Y-up by default, while a positive canvas turn is clockwise.
function orientVectors(pixels: Pixels, op: Orientation, invertY: boolean) {
  for (let i = 0; i < pixels.length; i += 4) {
    if (!pixels[i + 3]) continue;
    const x = pixels[i], y = pixels[i + 1];
    if (op === 90 || op === -90) {
      const clockwise = (op === 90) !== invertY;
      pixels[i] = clockwise ? y : negate(y);
      pixels[i + 1] = clockwise ? negate(x) : x;
    } else {
      if (op !== "y") pixels[i] = negate(x);
      if (op !== "x") pixels[i + 1] = negate(y);
    }
  }
}

/** Prepare the source references and transformed buffers for the canvas operation. */
export function orientCanvasCels(doc: PixelDocument, op: Orientation, invertY = false) {
  const { width, height } = doc;
  const maps = getMaterialMaps(doc);
  const normal = new Set(Object.values(maps.cels.normal));
  const colors = new Set([...Object.values(maps.cels.emission), ...Object.values(maps.cels.specular)]);
  const raster = new Set(doc.layers.filter(layer => layer.kind === "raster").map(layer => layer.id));
  for (const frame of doc.frames) {
    for (const [layer, id] of Object.entries(frame.cels)) if (raster.has(layer)) colors.add(id);
  }
  // A normal shared between frames stays linked. Only split references also
  // used for scalar/color data, whose RGB channels must never be re-oriented.
  const split = new Map<string, string>();
  for (const id of normal) if (colors.has(id)) split.set(id, "normal_" + crypto.randomUUID());
  let source = doc;
  if (split.size) {
    const cels = Object.fromEntries(Object.entries(maps.cels.normal).map(([frame, id]) => [frame, split.get(id) ?? id]));
    source = withMaterialMaps(doc, { ...maps, cels: { ...maps.cels, normal: cels } });
    assertPixelCapacity(source);
  }
  const buffers = new Map<string, Pixels>();
  for (const id of referencedCelIds(doc)) {
    const original = doc.celStore.get(id)!;
    const { pixels } = typeof op === "number" ? rotateCanvas(original, width, height, op / 90)
      : flipCanvas(original, width, height, op === "x" ? "horizontal" : "vertical");
    buffers.set(id, pixels);
    if (!normal.has(id)) continue;
    const copy = split.get(id);
    const vectors = copy ? pixels.slice() : pixels;
    orientVectors(vectors, op, invertY);
    if (copy) buffers.set(copy, vectors);
  }
  return { source, buffers };
}
