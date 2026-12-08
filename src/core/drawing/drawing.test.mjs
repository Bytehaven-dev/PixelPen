import assert from "node:assert/strict";
import { test } from "node:test";
import { captureCelPatch, HistoryStack } from "../history.ts";
import { createSelectionMask, rectangleSelection } from "../selection/mask.ts";
import { createBrushMask, stampBrush } from "./brushes.ts";
import { hsvToRgb, rgbToHsv } from "./color.ts";
import { createDitherPattern, stampDither } from "./dither.ts";
import { floodFill } from "./floodFill.ts";
import { extendPixelPerfectStroke, pixelPerfectPoints, startPixelPerfectStroke } from "./pixelPerfect.ts";
import { changedBounds } from "./pixels.ts";
import { stampShading } from "./shading.ts";
import { drawShape, snapLineEndpoint } from "./shapes.ts";
import { symmetryPoints } from "./symmetry.ts";
import { alphaGrid, blue, green, image, maskGrid, point, rect, red, rgba, transparent, white } from "./testSetup.mjs";

test("pixel-perfect switches an L corner from provisional to discarded", () => {
  const first = extendPixelPerfectStroke(startPixelPerfectStroke(), point(0, 0));
  const second = extendPixelPerfectStroke(first.stroke, point(1, 0));
  const third = extendPixelPerfectStroke(second.stroke, point(1, 1));
  assert.deepEqual(first.fixed, []);
  assert.deepEqual(second.fixed, [point(0, 0)]);
  assert.deepEqual(second.stroke.pending, point(1, 0));
  assert.deepEqual(third, { stroke: { previous: point(0, 0), pending: point(1, 1) }, fixed: [] });
  assert.deepEqual([...pixelPerfectPoints([point(0, 0), point(3, 3)])],
    [point(0, 0), point(1, 1), point(2, 2), point(3, 3)]);
});

test("streaming pixel-perfect preview agrees with replay and preserves the original corner", () => {
  const source = image([".g..", "....", "...."]);
  const options = { wrapX: true, symmetry: { mode: "horizontal" } };
  let stroke = startPixelPerfectStroke();
  let stable = source;
  const samples = [point(0, 0), point(1, 0), point(1, 1), point(4, 1), point(4, 1), point(0, 0)];
  for (let i = 0; i < samples.length; i++) {
    const step = extendPixelPerfectStroke(stroke, samples[i]);
    stroke = step.stroke;
    stable = stampBrush(stable, 4, 3, step.fixed, red, options).pixels;
    const preview = stampBrush(stable, 4, 3, [stroke.pending], red, options).pixels;
    const replay = stampBrush(source, 4, 3, pixelPerfectPoints(samples.slice(0, i + 1)), red, options);
    assert.deepEqual(preview, replay.pixels);
    if (i === 2) assert.deepEqual(rgba(preview, 1), green);
  }
  assert.deepEqual(source, image([".g..", "....", "...."]));
});

test("hard circle masks at sizes 1–5 and symmetry through size 32", () => {
  const expected = [
    ["1"], ["11", "11"], ["010", "111", "010"],
    ["0110", "1111", "1111", "0110"],
    ["01110", "11111", "11111", "11111", "01110"],
  ];
  expected.forEach((rows, i) => assert.deepEqual(maskGrid(createBrushMask(i + 1, "circle").mask, i + 1), rows));
  for (let size = 1; size <= 32; size++) {
    const circle = createBrushMask(size, "circle");
    const cols = maskGrid(circle.mask, size);
    for (let y = 0; y < size; y++) {
      assert.equal(cols[y], cols[size - 1 - y]);
      assert.equal(cols[y], [...cols[y]].reverse().join(""));
    }
    assert.equal(createBrushMask(size, "square").mask.reduce((sum, bit) => sum + bit, 0), size ** 2);
  }
  assert.throws(() => createBrushMask(33, "square"), RangeError);
});

test("symmetry projects about integer edges and half-integer pixel centers", () => {
  assert.deepEqual(symmetryPoints(point(0, 1), 6, 5, { mode: "both", axisX: 2, axisY: 2.5 }),
    [point(0, 1), point(3, 1), point(0, 3), point(3, 3)]);
  assert.deepEqual(symmetryPoints(point(2, 2), 5, 5, { mode: "both" }), [point(2, 2)]);
  assert.throws(() => symmetryPoints(point(0, 0), 5, 5, { mode: "horizontal", axisX: 1.25 }), RangeError);
});

test("even stamps mirror their whole mask and wrap negative coordinates independently", () => {
  const source = image([".....", ".....", "....."]);
  const brush = createBrushMask(2, "square");
  assert.deepEqual(brush.anchor, point(0, 0));
  const result = stampBrush(source, 5, 3, [point(-1, 1)], red, {
    brush, wrapX: true, symmetry: { mode: "vertical" },
  });
  assert.deepEqual(alphaGrid(result.pixels, 5), ["10001", "10001", "10001"]);
  assert.deepEqual(result.dirty, rect(0, 0, 5, 3));
  assert.deepEqual(alphaGrid(stampBrush(source, 5, 3, [point(1, -1)], red, { wrapY: true }).pixels, 5),
    ["00000", "00000", "01000"]);
  const horizontal = stampBrush(source, 5, 3, [point(0, 0)], red, { brush, symmetry: { mode: "horizontal" } });
  assert.deepEqual(alphaGrid(horizontal.pixels, 5), ["11011", "11011", "00000"]);
});

test("alpha-locked brush respects mask holes, source alpha, and exact dirty bounds", () => {
  const source = image(["rs.r"], { s: [33, 44, 55, 100] });
  const selection = createSelectionMask(rect(0, 0, 4, 1), Uint8Array.of(0, 1, 1, 1));
  const result = stampBrush(source, 4, 1, [point(0, 0), point(1, 0), point(2, 0), point(3, 0)], red, {
    selection, alphaLock: true,
  });
  assert.deepEqual(rgba(result.pixels, 1), [255, 0, 0, 100]);
  assert.deepEqual(rgba(result.pixels, 2), transparent);
  assert.deepEqual(result.dirty, rect(1, 0, 1, 1));
  assert.deepEqual(rgba(source, 1), [33, 44, 55, 100]);
  const unchanged = stampBrush(source, 4, 1, [point(0, 0)], red);
  assert.strictEqual(unchanged.pixels, source);
  assert.equal(unchanged.dirty, null);
});

test("Bayer levels have the correct counts and built-in binary patterns are periodic", () => {
  for (const [kind, size] of [["bayer2", 2], ["bayer4", 4], ["bayer8", 8]]) {
    const matrix = createDitherPattern({ kind, coverage: 0.25 });
    assert.equal(matrix.length, size);
    assert.equal(matrix.flat().filter(Boolean).length, size ** 2 / 4);
  }
  assert.deepEqual(createDitherPattern({ kind: "checker" }), [[true, false], [false, true]]);
  assert.deepEqual(createDitherPattern({ kind: "vertical" }), [[true, false]]);
  assert.deepEqual(createDitherPattern({ kind: "diagonal" })[1], [false, true, true, false]);
  assert.throws(() => createDitherPattern({ kind: "custom", matrix: [[true], []] }), RangeError);
});

test("single and dual dither inspect the destination's canvas phase, including after wrap", () => {
  const source = image(["ggg", "ggg"]);
  const points = [point(0, 0), point(1, 0), point(-1, 0), point(0, 1)];
  const pattern = { kind: "custom", matrix: [[true, false, true], [false, true, false]] };
  const single = stampDither(source, 3, 2, points, { pattern, foreground: red, wrapX: true });
  assert.deepEqual(single.pixels, image(["rgr", "ggg"]));
  const dual = stampDither(source, 3, 2, points, { pattern, foreground: red, mode: "dual", background: blue, wrapX: true });
  assert.deepEqual(dual.pixels, image(["rbr", "bgg"]));
});

test("RGB and HSV conversions preserve known primaries and mixed byte values", () => {
  assert.deepEqual(rgbToHsv([255, 0, 0]), { h: 0, s: 1, v: 1 });
  assert.deepEqual(hsvToRgb({ h: -120, s: 1, v: 1 }), [0, 0, 255]);
  assert.deepEqual(hsvToRgb(rgbToHsv([43, 182, 21])), [43, 182, 21]);
  assert.deepEqual(hsvToRgb(rgbToHsv([120, 120, 120])), [120, 120, 120]);
});

test("ramp shading advances once per stroke across repeat visits, and preserves alpha", () => {
  const source = image(["s."], { s: [17, 17, 17, 80] });
  const options = { mode: "ramp", ramp: ["#111111", "#223344ff", "778899"], direction: "lighten", wrapX: true };
  const first = stampShading(source, 2, 1, [point(0, 0), point(2, 0), point(1, 0)], options);
  assert.deepEqual(rgba(first.pixels, 0), [34, 51, 68, 80]);
  assert.deepEqual([...first.visited], [1, 0]);
  const sameStroke = stampShading(first.pixels, 2, 1, [point(0, 0)], { ...options, visited: first.visited });
  assert.strictEqual(sameStroke.visited, first.visited);
  assert.equal(sameStroke.dirty, null);
  const nextStroke = stampShading(first.pixels, 2, 1, [point(0, 0)], options);
  assert.deepEqual(rgba(nextStroke.pixels, 0), [119, 136, 153, 80]);
  const darker = stampShading(nextStroke.pixels, 2, 1, [point(0, 0)], { ...options, direction: "darken" });
  assert.deepEqual(darker.pixels, first.pixels);
});

test("auto shading steps toward warm highlights and cool shadows", () => {
  const source = new Uint8ClampedArray([140, 20, 140, 67]);
  for (const [direction, expectedHue, valueSign] of [["lighten", 315, 1], ["darken", 285, -1]]) {
    const shade = stampShading(source, 1, 1, [point(0, 0)], { mode: "auto", direction, valueStep: 0.1, hueStep: 15 });
    const [r, g, b, a] = shade.pixels;
    const hsv = rgbToHsv([r, g, b]);
    assert.ok(Math.abs(hsv.h - expectedHue) < 1);
    assert.ok(Math.abs(hsv.v - (140 / 255 + valueSign * 0.1)) < 0.003);
    assert.equal(a, 67);
  }
});

test("line snap chooses all five pixel slopes and keeps quadrants", () => {
  const origin = point(2, 2);
  const vectors = [[8, 1, 8, 0], [8, 3, 8, 4], [7, 6, 7, 7], [-3, 8, -4, 8], [1, -8, 0, -8]];
  for (const [x, y, dx, dy] of vectors) {
    assert.deepEqual(snapLineEndpoint(origin, point(2 + x, 2 + y)), point(2 + dx, 2 + dy));
  }
  const line = drawShape(new Uint8ClampedArray(35 * 4), 7, 5, "line", point(0, 0), point(6, 2),
    { foreground: red, snap: true });
  assert.deepEqual(line.dirty, rect(0, 0, 7, 4));
});

test("rectangles and ellipses paint distinct edge and interior colors", () => {
  const blank = new Uint8ClampedArray(25 * 4);
  const draw = (kind, options) => drawShape(blank, 5, 5, kind, point(0, 0), point(4, 4), options);
  assert.deepEqual(alphaGrid(draw("rect", { foreground: red }).pixels, 5),
    ["11111", "10001", "10001", "10001", "11111"]);
  assert.deepEqual(alphaGrid(draw("rect", { foreground: red, mode: "fill" }).pixels, 5),
    ["11111", "11111", "11111", "11111", "11111"]);
  const ellipse = draw("ellipse", { foreground: red, mode: "strokeAndFill", background: blue });
  assert.deepEqual(ellipse.pixels, image([".rrr.", "rbbbr", "rbbbr", "rbbbr", ".rrr."]));
  const stroke = draw("ellipse", { foreground: red });
  assert.deepEqual(alphaGrid(stroke.pixels, 5), ["01110", "10001", "10001", "10001", "01110"]);
  const narrow = drawShape(blank, 5, 5, "ellipse", point(1, 0), point(1, 4), { foreground: red });
  assert.deepEqual(narrow.dirty, rect(1, 0, 1, 5));
});

test("wrap connects both edges with four-neighbor connectivity", () => {
  const source = image(["rgr", "ggg", "rgr"]);
  const none = floodFill(source, 3, 3, point(0, 0), blue);
  assert.deepEqual(none.pixels, image(["bgr", "ggg", "rgr"]));
  const x = floodFill(source, 3, 3, point(0, 0), blue, { wrapX: true });
  assert.deepEqual(x.pixels, image(["bgb", "ggg", "rgr"]));
  const both = floodFill(source, 3, 3, point(-3, 3), blue, { wrapX: true, wrapY: true });
  assert.deepEqual(both.pixels, image(["bgb", "ggg", "bgb"]));
});

test("fill tolerance includes alpha, and global fill finds disconnected matches", () => {
  const source = image(["rsgr"], { s: [255, 0, 0, 215] });
  const exact = floodFill(source, 4, 1, point(0, 0), blue, { contiguous: false, tolerance: 9 });
  assert.deepEqual(exact.pixels, image(["bsgb"], { s: [255, 0, 0, 215] }));
  const tolerant = floodFill(source, 4, 1, point(0, 0), blue, { contiguous: false, tolerance: 10 });
  assert.deepEqual(tolerant.pixels, image(["bbgb"]));
});

test("merged fill clips to mask, locks alpha and seeds symmetry from the original samples", () => {
  const source = image(["s.rsr"], { s: [40, 60, 80, 120] });
  const merged = image(["rrggg"]);
  const selection = createSelectionMask(rect(0, 0, 5, 1), Uint8Array.of(1, 1, 0, 1, 1));
  const result = floodFill(source, 5, 1, point(0, 0), blue, {
    sampleMerged: true, mergedPixels: merged, symmetry: { mode: "horizontal" }, selection, alphaLock: true,
  });
  assert.deepEqual(result.pixels, image(["k.rkb"], { k: [0, 0, 255, 120] }));
  assert.deepEqual(result.dirty, rect(0, 0, 5, 1));
  assert.deepEqual(source, image(["s.rsr"], { s: [40, 60, 80, 120] }));
  assert.throws(() => floodFill(source, 5, 1, point(0, 0), blue, { sampleMerged: true }), TypeError);
  assert.equal(floodFill(source, 5, 1, point(2, 0), blue, { selection }).dirty, null);
});

test("wrapped scanline fill agrees with a small reference point BFS", () => {
  let state = 1709;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  for (let trial = 0; trial < 32; trial++) {
    const width = 1 + (random() >>> 16) % 8;
    const height = 1 + (random() >>> 16) % 7;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) pixels.set((random() >>> 30) === 0 ? green : red, i * 4);
    const seed = (random() >>> 16) % (width * height);
    for (const wrapX of [false, true]) {
      for (const wrapY of [false, true]) {
        const queue = [seed];
        const visited = new Set(queue);
        for (let i = 0; i < queue.length; i++) {
          const x = queue[i] % width;
          const y = Math.floor(queue[i] / width);
          for (let [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
            if (wrapX) nx = (nx + width) % width;
            if (wrapY) ny = (ny + height) % height;
            const at = ny * width + nx;
            if (nx >= 0 && nx < width && ny >= 0 && ny < height && !visited.has(at) &&
              pixels[at * 4] === pixels[seed * 4]) {
              queue.push(at);
              visited.add(at);
            }
          }
        }
        const actual = floodFill(pixels, width, height, point(seed % width, Math.floor(seed / width)), white, { wrapX, wrapY });
        const expected = pixels.slice();
        for (const i of visited) expected.set(white, i * 4);
        assert.deepEqual(actual.pixels, expected);
      }
    }
  }
});

test("the exact dirty rectangle round-trips through the frozen CelPatch command", () => {
  const before = image(["....", "..r.", "...."]);
  const selection = rectangleSelection(rect(1, 0, 3, 3), 4, 3);
  const edit = stampBrush(before, 4, 3, [point(0, 0), point(2, 1), point(3, 2)], blue, { selection });
  const doc = { width: 4, height: 3, celStore: new Map([["cel", before]]) };
  assert.deepEqual(edit.dirty, rect(2, 1, 2, 2));
  assert.deepEqual(changedBounds(before, edit.pixels, 4, 3), edit.dirty);
  const command = captureCelPatch(doc, "cel", edit.dirty, before, edit.pixels);
  assert.equal(command.before.length, 16);
  const applied = new HistoryStack().execute(doc, command);
  assert.deepEqual(applied.doc.celStore.get("cel"), edit.pixels);
  const undone = applied.history.undo(applied.doc);
  assert.deepEqual(undone.doc.celStore.get("cel"), before);
  assert.deepEqual(undone.history.redo(undone.doc).doc.celStore.get("cel"), edit.pixels);
});
