import type { BrushSettings, FreehandTool } from "./brushPresets";
import type { BrushOptions } from "./brushes";
import type { Color, Pixels } from "../types";
import { createBrushMask, paintBrush, visitBrushPixels } from "./brushes";
import { paintDither } from "./dither";
import { paintJumble, paintSpray } from "./spray";
import { PixelEditor } from "./pixels";
import { strokeBatches } from "./strokeInput";
import type { StrokeSample } from "./strokeInput";

type Ink = {
  brush: BrushSettings; options: BrushOptions; color: Color; background: Color;
  ramp: Color[]; random: () => number;
};

/** All coalesced samples and pressure changes for one input event share one working copy. */
export function paintFreehand(
  pixels: Pixels, width: number, height: number, tool: Exclude<FreehandTool, "shade">,
  from: StrokeSample, samples: StrokeSample[], ink: Ink,
) {
  const edit = new PixelEditor(pixels, width, height);
  paintSamples(edit, width, height, tool, from, samples, ink);
  return edit.finish();
}

/** Rasterize each input immediately. Only publish immutable buffers at preview/commit boundaries. */
export function createPencilStroke(pixels: Pixels, width: number, height: number, tool: "pencil" | "eraser" | "replace", ink: Ink) {
  let edit: PixelEditor | undefined;
  return {
    append(from: StrokeSample, samples: StrokeSample[]) {
      edit ??= new PixelEditor(pixels, width, height);
      paintSamples(edit, width, height, tool, from, samples, ink);
    },
    flush() {
      if (!edit) return;
      const result = edit.finish();
      edit = undefined;
      pixels = result.pixels;
      return result;
    },
  };
}

function paintSamples(
  edit: PixelEditor, width: number, height: number, tool: Exclude<FreehandTool, "shade"> | "replace",
  from: StrokeSample, samples: StrokeSample[], ink: Ink,
) {
  const { brush, options, color, background, random, ramp } = ink;
  for (const { size, points, coverage } of strokeBatches(from, samples, brush, tool === "spray" || tool === "jumble")) {
    if (tool === "spray" || tool === "jumble") {
      const density = (coverage ?? 1) * brush.sprayDensity / 100;
      const scatter = { ...options, random, radius: size, density };
      if (tool === "jumble") paintJumble(edit, width, height, points, scatter);
      else paintSpray(edit, width, height, points, { ...scatter, foreground: color, density: Math.max(0.05, density), ramp });
      continue;
    }
    const mask = size === options.brush?.size ? options.brush : createBrushMask(size, brush.shape);
    if (tool === "replace") {
      // Match the source RGB only. An alpha-locked write preserves partial coverage and skips transparent ink.
      visitBrushPixels(width, height, points, { ...options, brush: mask }, index => {
        const offset = index * 4, pixels = edit.pixels;
        if (pixels[offset] === color[0] && pixels[offset + 1] === color[1] && pixels[offset + 2] === color[2]) {
          edit.write(index, background, true);
        }
      });
    } else if (tool === "dither") {
      const mode = brush.dual ? { mode: "dual", background } as const : { mode: "single" } as const;
      const { kind } = brush.pattern;
      const pattern = coverage !== undefined && (kind === "bayer2" || kind === "bayer4" || kind === "bayer8")
        ? { kind, coverage } : brush.pattern;
      paintDither(edit, width, height, points, { ...options, brush: mask, ...mode, pattern, foreground: color });
    } else {
      paintBrush(edit, width, height, points, color, { ...options, brush: mask });
    }
  }
}
