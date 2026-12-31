import type { BrushSettings, FreehandTool } from "./brushPresets";
import type { BrushOptions } from "./brushes";
import type { Color, Pixels, Point } from "../types";
import { createBrushPainter } from "./brushInk";
import { brushCenter, createBrushMask, createPaintProjector, paintBrush, visitBrushPixels } from "./brushes";
import { paintDither } from "./dither";
import { paintJumble, paintSpray } from "./spray";
import { extendPixelPerfectStroke, startPixelPerfectStroke } from "./pixelPerfect";
import { PixelEditor, readColor } from "./pixels";
import { strokeBatches } from "./strokeInput";
import type { StrokeSample } from "./strokeInput";

type Ink = {
  brush: BrushSettings; options: BrushOptions; color: Color; background: Color;
  ramp: Color[]; random: () => number;
};

/** Render a complete stroke. Use createPencilStroke for multiple preview frames. */
export function paintFreehand(
  pixels: Pixels, width: number, height: number, tool: Exclude<FreehandTool, "shade">,
  from: StrokeSample, samples: StrokeSample[], ink: Ink,
) {
  const stroke = createPencilStroke(pixels, width, height, tool, ink);
  stroke.append(from, samples);
  return stroke.flush()!;
}

/** Rasterize each input immediately. Only publish immutable buffers at preview/commit boundaries. */
export function createPencilStroke(
  pixels: Pixels, width: number, height: number, tool: Exclude<FreehandTool, "shade"> | "replace", ink: Ink,
) {
  let edit: PixelEditor | undefined;
  const painter = tool === "brush" || tool === "eraser"
    ? createBrushPainter(pixels, width, height, tool, ink.brush, ink.color, ink.options) : undefined;
  const corrected = (tool === "pencil" || painter) && ink.brush.width === 1 && (ink.brush.perfect || ink.brush.cleanup)
    ? correctedTip(width, height, ink, painter) : undefined;
  return {
    append(from: StrokeSample, samples: StrokeSample[]) {
      edit ??= new PixelEditor(pixels, width, height);
      if (corrected) corrected.append(edit, samples);
      else paintSamples(edit, width, height, tool, from, samples, ink, painter);
    },
    flush() {
      if (!edit) return;
      corrected?.preview(edit);
      const result = edit.finish();
      edit = undefined;
      pixels = result.pixels;
      return result;
    },
  };
}

/** A 1px tip can touch the selection and be corrected away before its first preview. */
export function createTipContact(width: number, height: number, options: BrushOptions) {
  const contact = options.selectionContact;
  if (!contact) return;
  const project = createPaintProjector<void>(width, height, options, () => {});
  return (point: Point) => {
    if (contact.hit) return;
    const center = brushCenter(point, width, height, options);
    project(center.x, center.y);
  };
}

/** Only the last projected pixel is provisional. Save its pre-tip color so
 * removing a corner cannot damage earlier ink, including symmetry overlaps. */
function correctedTip(width: number, height: number, ink: Ink, painter?: ReturnType<typeof createBrushPainter>) {
  let stroke = startPixelPerfectStroke();
  const tail = new Map<number, Color>();
  const single = { ...ink.options, brush: undefined };
  const checkTip = createTipContact(width, height, single);
  function dab(edit: PixelEditor, points: Point[]) {
    if (painter) painter(edit, 1, points);
    else paintBrush(edit, width, height, points, ink.color, single);
  }
  return {
    append(edit: PixelEditor, samples: StrokeSample[]) {
      for (const [index, color] of tail) edit.write(index, color);
      tail.clear();
      const fixed: Point[] = [];
      for (const { point } of samples) {
        const step = extendPixelPerfectStroke(stroke, point, ink.brush);
        // A retained tip is already checked by the fixed dabs or the next preview.
        if (checkTip && stroke.pending && stroke.pending !== step.fixed[0] && stroke.pending !== step.stroke.pending) {
          checkTip(stroke.pending);
        }
        stroke = step.stroke;
        fixed.push(...step.fixed);
      }
      if (fixed.length) dab(edit, fixed);
    },
    preview(edit: PixelEditor) {
      if (!stroke.pending) return;
      const tip = [stroke.pending];
      visitBrushPixels(width, height, tip, single, index => tail.set(index, readColor(edit.pixels, index)));
      dab(edit, tip);
    },
  };
}

function paintSamples(
  edit: PixelEditor, width: number, height: number, tool: Exclude<FreehandTool, "shade"> | "replace",
  from: StrokeSample, samples: StrokeSample[], ink: Ink, painter?: ReturnType<typeof createBrushPainter>,
) {
  const { brush, options, color, background, random, ramp } = ink;
  for (const { size, points, coverage } of strokeBatches(from, samples, brush, tool === "spray" || tool === "jumble")) {
    if (painter) {
      painter(edit, size, points);
      continue;
    }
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
