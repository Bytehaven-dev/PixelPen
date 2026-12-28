import { getMaterialMaps, MATERIAL_CHANNELS } from "./types";
import type { MaterialChannel, PixelDocument, Pixels, Rect } from "./types";

type Crop = Rect & { pixels: Pixels };

export function atlasMaterials(doc: PixelDocument) {
  if (!doc.normalMap && !doc.materialMaps) return [];
  const maps = getMaterialMaps(doc);
  return MATERIAL_CHANNELS.filter(channel => maps[`${channel}Enabled`])
    .map(channel => ({ channel, cels: maps.cels[channel] }));
}

// atlas.rs resolves materials against the selected branch's diffuse alpha before
// trimming. Comparing raw cel IDs or unmasked bytes would miss valid duplicates.
function mix(base: number, color: number, weight: number) {
  return Math.floor((base * (255 - weight) + color * weight + 127) / 255);
}

function materialPixel(channel: MaterialChannel, rgba: Pixels | undefined, i: number, alpha: number) {
  if (!alpha) return 0;
  if (channel === "emission") {
    if (!rgba || !rgba[i + 3]) return 0;
    return rgba[i] | rgba[i + 1] << 8 | rgba[i + 2] << 16 | Math.min(rgba[i + 3], alpha) << 24;
  }
  const rg = channel === "normal" ? 128 : 64;
  const b = channel === "normal" ? 255 : 64;
  if (!rgba || !rgba[i + 3]) return rg | rg << 8 | b << 16 | alpha << 24;
  const weight = Math.min(255, Math.floor(rgba[i + 3] * 255 / alpha));
  return mix(rg, rgba[i], weight) | mix(rg, rgba[i + 1], weight) << 8 |
    mix(b, rgba[i + 2], weight) << 16 | alpha << 24;
}

/** Hash or verify one channel without allocating a full material plane per frame. */
export function materialHash(
  channel: MaterialChannel, width: number, crop: Crop, rgba?: Pixels,
  match?: { crop: Crop; rgba?: Pixels },
) {
  let hash = 0x811c9dc5;
  for (let y = 0, alphaIndex = 3; y < crop.h; y++) {
    const row = ((crop.y + y) * width + crop.x) * 4;
    const other = match ? ((match.crop.y + y) * width + match.crop.x) * 4 : 0;
    for (let x = 0; x < crop.w * 4; x += 4, alphaIndex += 4) {
      const alpha = crop.pixels[alphaIndex];
      const pixel = materialPixel(channel, rgba, row + x, alpha);
      if (match && pixel !== materialPixel(channel, match.rgba, other + x, alpha)) return;
      hash = Math.imul(hash ^ pixel, 0x01000193);
    }
  }
  return hash;
}
