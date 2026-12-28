import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBrushPreset, builtins, changeToolBrush, initialBrush, readBrushLibrary, removePreset } from "./brushPresets.ts";
import { createBrushMask, stampBrush } from "./brushes.ts";
import { createPencilStroke, paintFreehand } from "./freehand.ts";
import { changedBounds } from "./pixels.ts";
import { pixelPerfectPoints } from "./pixelPerfect.ts";
import { StrokeInput, effectiveSize, strokeBatches } from "./strokeInput.ts";
import { createSeededRandom } from "./random.ts";
import { point, blue, image, green, red, rgba, transparent } from "./testSetup.mjs";

const sample = (x, y, pressure) => ({ point: point(x, y), pressure });
const line = (path, options) => [...pixelPerfectPoints(path.map(([x, y]) => point(x, y)), options)].map(({ x, y }) => [x, y]);

test("independent tool widths, preset snapshots, favorites and recent order survive a restart", () => {
  let library = changeToolBrush(readBrushLibrary(null), "eraser", { width: 11, pressure: "size", pressureCurve: "firm" });
  library = changeToolBrush(library, "pencil", { stabilizer: "medium", width: 3, shape: "circle" });
  const saved = { id: "custom", name: "勾线", tool: "pencil", brush: library.tools.pencil };
  library = { ...library, saved: [saved], favorites: [saved.id] };
  library = applyBrushPreset(applyBrushPreset(library, builtins[0]), builtins[0]);
  assert.equal(library.tools.pencil.width, 1);
  assert.equal(saved.brush.width, 3);
  const restored = readBrushLibrary(JSON.stringify(applyBrushPreset(library, saved)));
  assert.deepEqual(restored.tools.pencil, saved.brush);
  assert.equal(restored.tools.eraser.width, 11);
  assert.equal(restored.tools.eraser.pressureCurve, "firm");
  assert.deepEqual(restored.recent, ["custom", "fine"]);
  assert.deepEqual(restored.favorites, ["custom"]);
  assert.deepEqual(removePreset(restored, "custom"), { ...restored, recent: ["fine"], favorites: [], saved: [] });
});

test("the brush library drops broken preferences and keeps valid custom dither patterns", () => {
  assert.deepEqual(readBrushLibrary("{"), readBrushLibrary(null));
  const matrix = Array.from({ length: 4 }, () => [true, false, false, true]);
  const raw = { tools: { pencil: { width: 99, pressureCurve: "bad", cleanup: true },
    dither: { width: 4, pattern: { kind: "custom", matrix } }, spray: { sprayRadius: 0 } },
    saved: [{ id: "fine", name: "shadow", tool: "pencil", brush: {} }, null,
      { id: "good", name: "ok", tool: "dither", brush: { pattern: { kind: "custom", matrix: [[]] } } }],
    favorites: ["gone", "good", "good"], recent: ["unknown", "texture"] };
  const { tools, saved, favorites, recent } = readBrushLibrary(JSON.stringify(raw));
  assert.deepEqual(tools.pencil, { ...initialBrush, cleanup: true });
  assert.deepEqual(tools.dither.pattern.matrix, matrix);
  assert.equal(tools.spray.sprayRadius, initialBrush.sprayRadius);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].brush.pattern, initialBrush.pattern);
  assert.deepEqual(favorites, ["good"]);
  assert.deepEqual(recent, ["texture"]);
});

test("pixel perfect retains long perpendiculars while shortening staircase corners in both directions", () => {
  for (const sign of [1, -1]) {
    assert.deepEqual(line([[0, 0], [2, 0], [2, 2 * sign]]), [[0, 0], [1, 0], [2, 0], [2, sign], [2, 2 * sign]]);
    assert.deepEqual(line([[0, 0], [1, 0], [1, sign], [2, sign], [2, 2 * sign]]), [[0, 0], [1, sign], [2, 2 * sign]]);
  }
  assert.deepEqual(line([[4, 4], [4, 2], [1, 2]]), [[4, 4], [4, 3], [4, 2], [3, 2], [2, 2], [1, 2]]);
});

test("spike cleanup works separately from pixel perfect and keeps the previous artwork intact", () => {
  const options = { cleanup: true, perfect: false };
  const path = [[0, 1], [1, 1], [2, 0], [3, 1], [4, 1]];
  assert.deepEqual(line(path), path);
  assert.deepEqual(line(path, options), [[0, 1], [1, 1], [2, 1], [3, 1], [4, 1]]);
  assert.deepEqual(line([[0, 0], [1, 0], [0, 0], [0, 1]], options), [[0, 0], [0, 1]]);
  assert.deepEqual(line([[0, 0], [1, 0], [1, 1]], options), [[0, 0], [1, 0], [1, 1]]);
  const base = image(["..g..", "rrrrr"]);
  const erased = stampBrush(base, 5, 2, pixelPerfectPoints(path.map(([x,y]) => point(x,y)), options), transparent);
  assert.equal(rgba(erased.pixels, 2)[1], green[1]);
  assert.deepEqual(erased.pixels, image(["..g..", "....."]));
  assert.deepEqual(base, image(["..g..", "rrrrr"]));
});

function smooth(level, path) {
  const input = new StrokeInput(path[0], level);
  const samples = [path[0]];
  for (const { point, pressure } of path.slice(1)) input.append(samples, point, pressure);
  input.append(samples, input.raw, 0, true);
  return samples;
}

test("all stabilizers preserve taps, corners and exact endpoints and ignore duplicate pointer motion", () => {
  for (const level of ["off", "low", "medium", "high"]) {
    const tap = sample(3, 2);
    assert.deepEqual(smooth(level, [tap, tap]), [tap]);
    const path = [tap, sample(9, 2), sample(9, 8), sample(9, 9)];
    const samples = smooth(level, path);
    assert.deepEqual(samples.at(-1), path.at(-1));
    assert.ok(samples.some(({ point }) => point.x === 9 && point.y === 2));
    assert.deepEqual(smooth(level, path.flatMap((p) => [p, p, p])), samples);
  }
});

test("stabilizing a wobbly line reduces lateral deviations with no holes in the centerline", () => {
  const path = Array.from({ length: 19 }, (_, x) => sample(x, 5 + (x % 2 ? 0 : x % 4 === 2 ? -1 : 1)));
  const high = smooth("high", path);
  assert.deepEqual(smooth("off", path), path);
  const points = [...strokeBatches(high[0], high, initialBrush, false)].flatMap((batch) => batch.points);
  assert.equal(new Set(points.map((p) => p.x)).size, 19);
  assert.ok(points.filter((p) => p.y !== 5).length < path.filter((p) => p.point.y !== 5).length);
});

test("tablet input interpolates width and filters pressure without tapering the lift to zero", () => {
  const samples = smooth("off", [sample(0, 0, 0.1), sample(3, 0, 0.6), sample(8, 0, 1)]);
  assert.ok(samples[1].pressure > 0.1 && samples[1].pressure < 0.6);
  assert.deepEqual(samples.at(-1), sample(8, 0, 1));
  const brush = { ...initialBrush, width: 5, pressure: "size" };
  const runs = [...strokeBatches(sample(0, 0, 0), [sample(0, 0, 0), sample(8, 0, 1)], brush, false)];
  assert.deepEqual(runs.map((run) => run.size), [1, 2, 3, 4, 5]);
  assert.equal(runs.flatMap((run) => run.points).length, 9);
  assert.equal(effectiveSize(brush, true, 0), 2);
  assert.equal(effectiveSize(brush, false), 5);
});

test("coalescing samples preserves dabs, pen density, paint and the spray random sequence", () => {
  const inputs = [sample(3, 3, 0.2), sample(7, 3, 0.4), sample(7, 7, 0.8), sample(10, 10, 1)];
  const source = new Uint8ClampedArray(16 * 16 * 4);
  for (const tool of ["pencil", "dither", "spray"]) {
    const brush = { ...initialBrush, width: 4, pressure: tool === "pencil" ? "size" : "density" };
    const ink = { brush, options: { brush: createBrushMask(4, "square") }, color: red, background: blue,
      random: createSeededRandom(8), ramp: [] };
    const single = paintFreehand(source, 16, 16, tool, inputs[0], inputs, ink);
    assert.ok(single.dirty);
    ink.random = createSeededRandom(8);
    let pixels = source;
    for (const [i, to] of inputs.entries()) {
      pixels = paintFreehand(pixels, 16, 16, tool, inputs[i - 1] ?? to, [to], ink).pixels;
    }
    assert.deepEqual(single.pixels, pixels);
    assert.ok(source.every((v) => v === 0));
  }
});

test("pencil shares one working copy across events and never mutates a published preview", () => {
  let copies = 0;
  class CountedPixels extends Uint8ClampedArray {
    slice(...args) { copies++; return super.slice(...args); }
  }
  const initial = new CountedPixels(16 * 16 * 4);
  const ink = { brush: initialBrush, options: {}, color: red, background: blue, random: () => 0, ramp: [] };
  const live = createPencilStroke(initial, 16, 16, "pencil", ink);
  for (let x = 1; x <= 4; x++) live.append(sample(x - 1, 3), [sample(x, 3)]);
  assert.equal(copies, 1);
  assert.ok(initial.every(v => v === 0));
  const first = live.flush();
  assert.deepEqual(first.dirty, { x: 1, y: 3, w: 4, h: 1 });
  assert.equal(live.flush(), undefined);
  live.append(sample(4, 3), [sample(4, 3)]);
  assert.equal(live.flush().pixels, first.pixels);
  assert.equal(copies, 1);
  live.append(sample(4, 3), [sample(5, 3)]);
  assert.deepEqual(rgba(first.pixels, 53), transparent);
  assert.deepEqual(rgba(live.flush().pixels, 53), red);
  assert.equal(copies, 2);
});

test("pencil and eraser preview boundaries preserve pressure, turns, alpha locks and the last sample", () => {
  const samples = [sample(1, 1, 0.1), sample(7, 1, 0.5), sample(7, 1, 1), sample(2, 5, 0.3), sample(15, 15, 1)];
  for (const tool of ["pencil", "eraser"]) {
    const color = tool === "pencil" ? red : transparent;
    const source = image(Array.from({length:16}, () => "gg.ggggggggggggg"));
    source[7] = 80;
    const ink = { brush: { ...initialBrush, pressure: "size", width: 5, shape: "circle" }, color,
      options: { alphaLock: tool === "pencil", symmetry: { mode: "horizontal" }, wrapY: true },
      background: blue, random: () => 0, ramp: [] };
    const live = createPencilStroke(source, 16, 16, tool, ink);
    let expected = source, previous = source;
    for (const [i, to] of samples.entries()) {
      const from = samples[i - 1] ?? to;
      live.append(from, [to]);
      expected = paintFreehand(expected, 16, 16, tool, from, [to], ink).pixels;
      if (i === 2 || i === samples.length - 1) {
        const result = live.flush();
        assert.deepEqual(result.pixels, expected);
        assert.deepEqual(result.dirty, changedBounds(previous, expected, 16, 16));
        previous = result.pixels;
      }
    }
  }
});
