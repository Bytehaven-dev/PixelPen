import { parseColor } from "../palette/color";
import { projectError } from "../projectErrors";
import { findPaletteVariant } from "../palette/swap";
import type { PixelDocument, Pixels } from "../types";

// A temporary emission map extracted from a skin already contains that skin's
// alpha. Track its immutable buffer only for the lifetime of the export.
export const extractedSkin = new WeakMap<Pixels, string>();

export function needsEmissionFade(doc: PixelDocument, variantId: string | null | undefined, emission: Pixels | null) {
  if (!emission || variantId == null || extractedSkin.get(emission) === variantId) return false;
  const skin = findPaletteVariant(doc, variantId);
  return !!skin && doc.palette.some((color, index) => {
    const replacement = skin.colors[index];
    return replacement != null && (parseColor(replacement) & 255) < (parseColor(color) & 255);
  });
}

/** Match the palette shaders before lighting and bloom. Originally transparent
 * pixels have independent emission. A more opaque skin never boosts it. */
export function fadeSkinEmission<T extends { diffuse: Pixels; emission: Pixels | null }>(frame: T, originalDiffuse: Pixels): T {
  const { diffuse, emission } = frame;
  if (!emission || originalDiffuse === diffuse) return frame;
  if (originalDiffuse.length !== diffuse.length || emission.length !== diffuse.length) {
    throw projectError("INTERNAL", "换皮光照输入的像素尺寸不一致。", "The skin lighting inputs have mismatched dimensions.");
  }
  let faded: Pixels | undefined;
  for (let i = 3; i < emission.length; i += 4) {
    if (!emission[i] || diffuse[i] >= originalDiffuse[i]) continue;
    const strength = Math.round(emission[i] * diffuse[i] / originalDiffuse[i]);
    if (strength === emission[i]) continue;
    faded ??= emission.slice();
    faded[i] = strength;
  }
  return faded ? { ...frame, emission: faded } : frame;
}

/** Only the export dialog needs to transfer provenance across IPC. */
export function extractedEmissionVariant(doc: PixelDocument, variantId?: string) {
  if (variantId == null || !doc.materialMaps?.emissionEnabled) return;
  const ids = Object.values(doc.materialMaps.cels.emission);
  if (ids.length && ids.every(id => {
    const pixels = doc.celStore.get(id);
    return pixels && extractedSkin.get(pixels) === variantId;
  })) return variantId;
}
