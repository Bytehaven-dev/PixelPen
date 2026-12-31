import { compositeFrame } from "./compositor";
import { formatColor, parseColor, readColor } from "./palette/color";
import { buildPaletteSwap } from "./palette/swap";
import type { PixelDocument } from "./types";

export type FoxPalette = Pick<PixelDocument, "palette" | "paletteVariants">;
export type FoxSwatch = { id: string; name: string; color: string };

// Keep only the swatch results for this document revision, never frame buffers.
export function createFoxPracticeGuide(sample: FoxPalette, doc: PixelDocument) {
  const scarf = sample.palette.filter((base, i) => sample.paletteVariants.some(skin => skin.colors[i] !== base)).map(parseColor);
  const frames = new Map<number, ReturnType<typeof foxPracticeSwatches>>();
  return (frame: number) => {
    let result = frames.get(frame);
    if (!result) {
      result = foxPracticeSwatches(scarf, doc, frame);
      frames.set(frame, result);
    }
    return result;
  };
}

/** The sample skins differ only on the scarf. Follow those source colors through
 * palette edits, using the same first-match mapping as the canvas. */
function foxPracticeSwatches(scarf: number[], doc: PixelDocument, frame: number) {
  const pixels = compositeFrame(doc, frame, { forExport: true });
  const visible = new Set<number>();
  for (let i = 0; i < pixels.length && visible.size < scarf.length; i += 4) {
    const source = readColor(pixels, i);
    if (scarf.includes(source)) visible.add(source);
  }
  const swatches: FoxSwatch[] = [];
  for (const skin of doc.paletteVariants) {
    const swap = buildPaletteSwap(doc.palette, skin);
    const changed = scarf.flatMap(source => {
      const color = swap.get(source);
      return visible.has(source) && color !== undefined && color !== source ? [color] : [];
    });
    if (changed.length) {
      swatches.push({ id: skin.id, name: skin.name, color: formatColor(changed[Math.floor(changed.length / 2)]) });
    }
  }
  return { swatches, canRestore: visible.size > 0 && !swatches.length };
}
