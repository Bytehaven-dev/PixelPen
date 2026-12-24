import type { Point } from "../types";
import type { BrushSettings, Stabilizer } from "./brushPresets";
import { pressureToBrushSize, pressureToDitherDensity } from "./pressure";
import { rasterLine } from "./geometry";

export type StrokeSample = { point: Point; pressure?: number };
const smoothing = {
  low: { gain: 0.62, lag: 0.85 },
  medium: { gain: 0.39, lag: 1.6 },
  high: { gain: 0.24, lag: 2.6 },
};
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;

/** Work in canvas pixels, ignoring duplicate motion events within one pixel. */
export class StrokeInput {
  raw: Point;
  private filtered: Point;
  private direction: Point = { x: 0, y: 0 };
  private run = 0;
  private level: Stabilizer;
  private last: StrokeSample;

  constructor(first: StrokeSample, level: Stabilizer) {
    this.raw = this.filtered = first.point;
    this.last = first;
    this.level = level;
  }

  append(out: StrokeSample[], point: Point, pressure?: number, finish = false) {
    const old = this.last.pressure;
    if (finish || pressure === undefined || !Number.isFinite(pressure)) pressure = old;
    else if (old !== undefined) {
      // Smooth small pressure fluctuations without losing a deliberate full-pressure dab.
      const p = Math.max(0, Math.min(1, pressure));
      pressure = p === 0 || p === 1 ? p : old + (p - old) * 0.65;
    }
    if (this.level === "off") {
      this.filtered = point;
    } else if (!same(point, this.raw)) {
      const dx = point.x - this.raw.x, dy = point.y - this.raw.y;
      const dir = { x: Math.sign(dx), y: Math.sign(dy) };
      // Short, alternating diagonals often come from wobble along an axis.
      const minRun = this.direction.x && this.direction.y ? 4 : 2;
      if (this.run >= minRun && dx * this.direction.x + dy * this.direction.y <= 0) {
        // Hit the turning point before filtering a new direction.
        this.emit(out, this.raw, old);
        this.filtered = this.raw;
      }
      this.run = (same(dir, this.direction) ? this.run : 0) + Math.max(Math.abs(dx), Math.abs(dy));
      this.direction = dir;
      const { gain, lag } = smoothing[this.level];
      const vx = point.x - this.filtered.x, vy = point.y - this.filtered.y;
      const k = Math.max(gain, 1 - lag / Math.max(1, Math.hypot(vx, vy)));
      this.filtered = { x: this.filtered.x + k * vx, y: this.filtered.y + k * vy };
    }
    if (finish) this.filtered = point;
    this.raw = point;
    this.emit(out, { x: Math.round(this.filtered.x), y: Math.round(this.filtered.y) }, pressure);
  }

  private emit(out: StrokeSample[], point: Point, pressure?: number) {
    if (same(point, this.last.point) && pressure === this.last.pressure) return;
    this.last = { point, pressure };
    out.push(this.last);
  }
}

export function effectiveSize(brush: BrushSettings, scatter: boolean, pressure?: number) {
  const max = scatter ? brush.sprayRadius : brush.width;
  return pressure !== undefined && brush.pressure === "size"
    ? Math.max(scatter ? 2 : 1, pressureToBrushSize(pressure, max, brush.pressureCurve)) : max;
}

type StrokeBatch = { size: number; coverage?: number; points: Point[] };

/** Break a path into runs with the same footprint. Include each segment join only once. */
export function* strokeBatches(
  from: StrokeSample, samples: StrokeSample[], brush: BrushSettings, scatter: boolean,
): IterableIterator<StrokeBatch> {
  let batch: StrokeBatch | undefined;
  for (const to of samples) {
    const steps = Math.max(Math.abs(to.point.x - from.point.x), Math.abs(to.point.y - from.point.y));
    let i = -1;
    for (const pixel of rasterLine(from.point, to.point)) {
      if (++i === 0 && steps) continue;
      const pressure = steps && from.pressure !== undefined && to.pressure !== undefined
        ? from.pressure + (to.pressure - from.pressure) * i / steps : to.pressure;
      const size = effectiveSize(brush, scatter, pressure);
      const coverage = pressure !== undefined && brush.pressure === "density"
        ? Math.round(pressureToDitherDensity(pressure, 1, brush.pressureCurve) * 64) / 64 : undefined;
      if (!batch || batch.size !== size || batch.coverage !== coverage) {
        if (batch) yield batch;
        batch = { size, coverage, points: [] };
      }
      batch.points.push(pixel);
    }
    from = to;
  }
  if (batch) yield batch;
}
