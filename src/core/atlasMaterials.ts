import { getMaterialMaps, MATERIAL_CHANNELS } from "./types";
import type { EngineOptions, ExportTarget, MaterialChannel, PixelDocument, Pixels, Rect } from "./types";
import { outputNormalInvertY, projectNormalInvertY } from "./normal/direction";
import { exportBranches } from "./pbr/exportBranches";

type Crop = Rect & { pixels: Pixels; empty: boolean; fadedEmission?: Pixels };

export function atlasMaterials(
  doc: PixelDocument, source?: { rootLayerId?: string; itemId?: string }, variantId?: string | null,
) {
  if (!doc.normalMap && !doc.materialMaps) return [];
  const maps = getMaterialMaps(doc);
  const branches = source && exportBranches.get(doc);
  const skin = variantId != null && branches?.some(item => item.variantId !== undefined) ? variantId : undefined;
  const branch = source && branches?.find(item => item.variantId === skin &&
    item.rootLayerId === source.rootLayerId && item.itemId === source.itemId);
  return MATERIAL_CHANNELS.filter(channel => maps[`${channel}Enabled`])
    .map(channel => {
      const generated = branch?.cels[channel];
      return { channel, cels: generated ?? maps.cels[channel], temporary: !!generated };
    });
}

/** Mirror the native target conversion on the completed preview plane only. */
export function adaptPreviewPlane(
  doc: PixelDocument, pixels: Pixels, channel: MaterialChannel, target: ExportTarget, engine?: EngineOptions,
) {
  const inverted = projectNormalInvertY(doc);
  if (channel === "normal" && outputNormalInvertY(target, inverted) !== inverted) {
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] && pixels[i + 1] !== 128) pixels[i + 1] = 255 - pixels[i + 1];
    }
  } else if (channel === "specular" && engine?.godotCanvasSpecular &&
    (target === "godot-spriteframes" || target === "godot-tileset")) {
    for (let i = 0; i < pixels.length; i += 4) {
      if (!pixels[i + 3]) continue;
      pixels[i + 3] = pixels[i + 1];
      pixels[i + 1] = pixels[i + 2] = pixels[i];
    }
  }
}

// Match the native exporter's resolved pixels, including the neutral fill on
// missing normal and specular cels. Raw cel IDs alone miss valid duplicates.
export function materialWeight(materialAlpha: number, diffuseAlpha: number) {
  // Generated maps and resolved atlas texels already carry diffuse coverage.
  if (!diffuseAlpha || !materialAlpha) return 0;
  return materialAlpha >= diffuseAlpha ? 255 : Math.floor(materialAlpha * 255 / diffuseAlpha);
}

export function mixMaterialByte(base: number, color: number, weight: number) {
  return weight === 255 ? color : Math.floor((base * (255 - weight) + color * weight + 127) / 255);
}

function materialPixel(channel: MaterialChannel, rgba: Pixels | undefined, i: number, alpha: number, splitLayer: boolean) {
  if (channel === "emission") {
    // Authored maps have already resolved skin fade before trim and dedup.
    // Only split layers and slot items mask light against the selected branch.
    if (!rgba) return 0;
    const strength = splitLayer ? Math.min(rgba[i + 3], alpha) : rgba[i + 3];
    if (splitLayer && !strength) return 0;
    return rgba[i] | rgba[i + 1] << 8 | rgba[i + 2] << 16 | strength << 24;
  }
  if (!alpha) return 0;
  const rg = channel === "normal" ? 128 : 64;
  const b = channel === "normal" ? 255 : 64;
  if (!rgba || !rgba[i + 3]) return rg | rg << 8 | b << 16 | alpha << 24;
  const weight = materialWeight(rgba[i + 3], alpha);
  return mixMaterialByte(rg, rgba[i], weight) | mixMaterialByte(rg, rgba[i + 1], weight) << 8 |
    mixMaterialByte(b, rgba[i + 2], weight) << 16 | alpha << 24;
}

/** Resolve only the selected preview channel, after packing on all channels. */
export function materialPlane(channel: MaterialChannel, width: number, crop: Crop, rgba: Pixels | undefined, splitLayer: boolean) {
  const plane = new Uint32Array(crop.w * crop.h);
  if (crop.empty) return plane;
  if (channel === "emission") rgba = crop.fadedEmission ?? rgba;
  for (let y = 0, index = 0; y < crop.h; y++) {
    const row = ((crop.y + y) * width + crop.x) * 4;
    for (let x = 0; x < crop.w * 4; x += 4, index++) {
      plane[index] = materialPixel(channel, rgba, row + x, crop.pixels[index * 4 + 3], splitLayer);
    }
  }
  return plane;
}

/** Hash or verify one channel without allocating a full material plane per frame. */
export function materialHash(
  channel: MaterialChannel, width: number, crop: Crop, rgba: Pixels | undefined, splitLayer: boolean,
  match?: { crop: Crop; rgba?: Pixels },
) {
  let hash = 0x811c9dc5;
  if (channel === "emission") rgba = crop.fadedEmission ?? rgba;
  const otherRgba = channel === "emission" ? match?.crop.fadedEmission ?? match?.rgba : match?.rgba;
  for (let y = 0, alphaIndex = 3; y < crop.h; y++) {
    const row = ((crop.y + y) * width + crop.x) * 4;
    const other = match ? ((match.crop.y + y) * width + match.crop.x) * 4 : 0;
    for (let x = 0; x < crop.w * 4; x += 4, alphaIndex += 4) {
      const alpha = crop.pixels[alphaIndex];
      // A fully trimmed frame has a 1 × 1 zero-filled placeholder on every plane.
      const pixel = crop.empty ? 0 : materialPixel(channel, rgba, row + x, alpha, splitLayer);
      if (match && pixel !== (match.crop.empty ? 0 : materialPixel(channel, otherRgba, other + x, alpha, splitLayer))) return;
      hash = Math.imul(hash ^ pixel, 0x01000193);
    }
  }
  return hash;
}
