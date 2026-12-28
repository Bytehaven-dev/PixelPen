import assert from "node:assert/strict";
import { test } from "node:test";
import { createSelectionMask } from "../selection/mask.ts";
import { drawBezier, rasterizeBezier } from "./bezier.ts";
import { createBrushMask, stampBrush } from "./brushes.ts";
import { captureCustomBrush, createCustomBrushStroke, sampleCustomBrushStroke, stampCustomBrush } from "./customBrush.ts";
import { changedBounds } from "./pixels.ts";
import { applyGradient } from "./gradient.ts";
import { isoGridLines, isoToPixel, pickIsoCell, pixelToIso, snapIsoLineEndpoint } from "./isoGrid.ts";
import { pixelFonts } from "./pixelFonts.ts";
import { rasterizePixelText } from "./pixelText.ts";
import { mapPressure, pressureToBrushSize, pressureToDitherDensity } from "./pressure.ts";
import { stampJumble, stampSpray } from "./spray.ts";
import { symmetryPoints } from "./symmetry.ts";
import { alphaGrid, blue, green, image, point, rect, red, rgba, transparent, white } from "./testSetup.mjs";

const blank = (w, h) => new Uint8ClampedArray(w * h * 4);
const filled = (pixels) => pixels.filter((value, index) => index % 4 === 3 && value > 0).length;
const colorSet = (pixels) => new Set(Array.from({ length: pixels.length / 4 }, (_, i) => rgba(pixels, i).join()));

test("incremental stamps match a fresh replay at every prefix across corners and randomized transforms", () => {
  const brush = { w: 3, h: 2, pixels: image(["r.b", ".gw"]) };
  const path = [point(2, 1), point(3, 1), point(3, 1), point(6, 4), point(0, 3), point(-3, 7), point(2, 1)];
  const selection = createSelectionMask(rect(0, 0, 8, 8), Uint8Array.from({length:64}, (_, i) => i % 5));
  for (const spacing of [1, 3, { percent: 55 }]) {
    const options = { seed: 904, spacing, randomFlipX: true, randomFlipY: true, randomRotate: true,
      wrapX: true, selection, symmetry: { mode: "both" } };
    const append = createCustomBrushStroke(8, 8, brush, options);
    const source = blank(8, 8);
    let last = source;
    for (const [i, p] of path.entries()) {
      const before = last.slice();
      const result = append(last, [p]);
      assert.deepEqual(result.pixels, stampCustomBrush(source, 8, 8, path.slice(0, i + 1), brush, options).pixels);
      assert.deepEqual(result.dirty, changedBounds(before, result.pixels, 8, 8));
      assert.deepEqual(last, before);
      last = result.pixels;
    }
    assert.ok(filled(last) > 0);
  }
});

test("linear and radial gradients output only whole palette swatches across all Bayer sizes", () => {
  const colors = [red, green, blue];
  const palette = new Set(colors.map((color) => color.join()));
  const w = 33;
  const h = 17;
  const pixels = blank(w, h);
  for (const dither of ["none", "bayer2", "bayer4", "bayer8"]) {
    for (const kind of ["linear", "radial"]) {
      const start = point(0, 8);
      const end = point(32, 8);
      const { pixels: painted, dirty } = applyGradient(pixels, w, h, { start, end, colors, kind, dither });
      assert.deepEqual(colorSet(painted), palette, kind + " / " + dither);
      assert.deepEqual(rgba(painted, 8 * w), red);
      assert.deepEqual(rgba(painted, 8 * w + 16), green);
      assert.deepEqual(rgba(painted, 8 * w + 32), blue);
      assert.deepEqual(dirty, rect(0, 0, w, h));
    }
  }
  assert.equal(filled(pixels), 0);
});

test("gradient midpoint, seam, selection and Alpha Lock use canvas coordinates", () => {
  const shifted = applyGradient(blank(11, 1), 11, 1, {
    kind: "linear", start: point(0, 0), end: point(10, 0), colors: [red, blue], midpoint: 0.2,
  });
  assert.deepEqual(rgba(shifted.pixels, 1), red);
  assert.deepEqual(rgba(shifted.pixels, 2), blue);
  const options = {
    kind: "linear", start: point(6, 0), end: point(9, 0), colors: [blue, green], wrapX: true, wrapY: true,
    alphaLock: true, selection: createSelectionMask(rect(0, 0, 8, 1), Uint8Array.of(1, 1, 0, 0, 0, 0, 1, 0)),
  };
  const source = image(["h.....rr"], { h: [10, 20, 30, 128] });
  const actual = applyGradient(source, 8, 1, options);
  assert.deepEqual(rgba(actual.pixels, 0), [0, 255, 0, 128]);
  assert.deepEqual(rgba(actual.pixels, 1), transparent);
  assert.deepEqual(rgba(actual.pixels, 6), blue);
  assert.deepEqual(rgba(actual.pixels, 7), red);
  assert.deepEqual(actual.dirty, rect(0, 0, 7, 1));
  assert.deepEqual(applyGradient(source, 8, 1, {
    ...options, start: point(-2, 1), end: point(1, 1),
  }), actual);
  assert.deepEqual(rgba(source, 0), [10, 20, 30, 128]);
});

test("Bayer gradients use the requested ordered rank matrix within a color interval", () => {
  for (const [dither, expected] of [
    ["none", "bbbbbbbb"], ["bayer2", "rbrbrbrb"], ["bayer4", "rbrbrbrb"], ["bayer8", "rbrbrbrb"],
  ]) {
    const { pixels } = applyGradient(blank(8, 3), 8, 3, {
      kind: "linear", start: point(0, 0), end: point(0, 2), colors: [red, blue], dither,
    });
    assert.deepEqual(pixels, image(["rrrrrrrr", expected, "bbbbbbbb"]));
  }
  for (const [dither, expected] of [["bayer2", "rrrrrrrr"], ["bayer4", "rrrrrrrr"], ["bayer8", "brrrrrrr"]]) {
    const { pixels } = applyGradient(blank(8, 1), 8, 1, {
      kind: "linear", start: point(0, -1), end: point(0, 39), colors: [red, blue], dither,
    });
    assert.deepEqual(pixels, image([expected]));
  }
});

test("adaptive quadratic and cubic paths stay 8-connected and drop redundant 1px corners", () => {
  const curves = [
    [point(0, 0), point(6, 8), point(12, 0)],
    [point(0, 19), point(80, -15), point(-22, 40), point(40, -5)],
    [point(2, 2), point(2, 2), point(2, 2), point(2, 2)],
    [point(9, 9), point(28, 0), point(0, -24), point(9, 9)],
  ];
  for (const controls of curves) {
    const path = rasterizeBezier(controls);
    assert.deepEqual(path[0], controls[0]);
    assert.deepEqual(path.at(-1), controls.at(-1));
    for (let i = 1; i < path.length; i++) {
      assert.equal(Math.max(Math.abs(path[i].x - path[i - 1].x), Math.abs(path[i].y - path[i - 1].y)), 1);
      if (i < 2) continue;
      const dx = Math.abs(path[i].x - path[i - 2].x);
      const dy = Math.abs(path[i].y - path[i - 2].y);
      assert.ok(dx !== 1 || dy !== 1, "a diagonal can replace the middle point");
    }
  }
  assert.ok(rasterizeBezier(curves[0]).some(({ x, y }) => x === 6 && y === 4));
  const fractional = rasterizeBezier([point(1.3, 2.4), point(3.5, 0.6), point(6.1, 2.6)]);
  assert.deepEqual(fractional[0], point(1, 2));
  assert.deepEqual(fractional.at(-1), point(6, 3));
  const center = point(4, 4);
  assert.equal(filled(drawBezier(blank(9, 9), 9, 9, [center, center, center], green, {
    brush: createBrushMask(3, "circle"),
  }).pixels), 5);
});

test("radial symmetry returns aligned 4/6/8/12-step orbits and folds mirror copies", () => {
  const center = point(4, 4);
  const sample = point(7, 4);
  const four = [point(7, 4), point(4, 7), point(1, 4), point(4, 1)];
  const eight = [point(7, 4), point(6, 6), point(4, 7), point(2, 6),
    point(1, 4), point(2, 2), point(4, 1), point(6, 2)];
  assert.deepEqual(symmetryPoints(sample, 9, 9, { mode: "radial", segments: 4 }), four);
  assert.deepEqual(symmetryPoints(sample, 9, 9, { mode: "radial", segments: 8 }), eight);
  for (const segments of [6, 12]) {
    assert.equal(symmetryPoints(point(26, 14), 41, 41, { mode: "radial", segments }).length, segments);
  }
  const mirror = { mode: "radial", center, segments: 4, kaleidoscope: true };
  assert.equal(symmetryPoints(point(8, 5), 9, 9, mirror).length, 8);
  assert.deepEqual(symmetryPoints(center, 9, 9, mirror), [center]);
  assert.deepEqual(symmetryPoints(point(3, 1), 4, 4, { mode: "radial", segments: 4 }),
    [point(3, 1), point(2, 3), point(0, 2), point(1, 0)]);
  assert.ok(symmetryPoints(sample, 9, 9, { ...mirror, center: point(4.25, 4.75) })
    .every(({ x, y }) => Number.isInteger(x) && Number.isInteger(y)));
  const brush = stampBrush(blank(9, 9), 9, 9, [sample], red, { symmetry: { mode: "radial", segments: 8 } });
  assert.equal(filled(brush.pixels), 8);
  for (const { x, y } of eight) assert.deepEqual(rgba(brush.pixels, y * 9 + x), red);
  const path = drawBezier(blank(9, 9), 9, 9, [sample, sample, sample], red, { symmetry: mirror });
  assert.equal(filled(path.pixels), 4);
});

test("rotating a 1px Bézier into a radial diagonal or axis does not skip pixels", () => {
  const { pixels } = drawBezier(blank(35, 35), 35, 35,
    [point(20, 20), point(23, 23), point(27, 27)], red,
    { symmetry: { mode: "radial", center: point(16, 16), segments: 8 } });
  for (let y = 22; y <= 32; y++) assert.deepEqual(rgba(pixels, y * 35 + 16), red);
});

test("captured brushes crop selection holes, retain alpha when tinted and apply distance spacing", () => {
  const partial = [17, 18, 19, 101];
  const source = image(["....", ".hgr", ".br.", "...."], { h: partial });
  const mask = createSelectionMask(rect(1, 1, 3, 2), Uint8Array.of(1, 0, 0, 1, 1, 0));
  const brush = captureCustomBrush(source, 4, 4, mask);
  assert.deepEqual(brush, { w: 2, h: 2, pixels: image(["h.", "br"], { h: partial }) });
  assert.equal(captureCustomBrush(source, 4, 4, createSelectionMask(rect(0, 0, 1, 1), Uint8Array.of(1))), null);
  assert.deepEqual([...sampleCustomBrushStroke([point(0, 0), point(3, 0), point(6, 0), point(6, 4)], 4)],
    [point(0, 0), point(4, 0), point(6, 2)]);
  const tinted = stampCustomBrush(blank(8, 5), 8, 5, [point(1, 1), point(5, 1)], brush, {
    tintMode: "fgTint", foreground: [255, 255, 255, 3], spacing: { percent: 200 },
  });
  assert.deepEqual(rgba(tinted.pixels, 9), [255, 255, 255, 101]);
  assert.deepEqual(rgba(tinted.pixels, 13), [255, 255, 255, 101]);
  assert.deepEqual(rgba(tinted.pixels, 10), transparent);
  assert.equal(filled(tinted.pixels), 6);
});

test("custom brush orientation and spray are reproducible and spray can paint a whole circular dab", () => {
  const brush = { w: 3, h: 1, pixels: image(["rgb"]) };
  const buffer = blank(7, 7);
  const path = [point(3, 3), point(5, 5)];
  const options = { seed: 812, randomFlipX: true, randomFlipY: true, randomRotate: true };
  assert.deepEqual(stampCustomBrush(buffer, 7, 7, path, brush, options),
    stampCustomBrush(buffer, 7, 7, path, brush, options));
  const clockwise = stampCustomBrush(buffer, 7, 7, [point(3, 3)], brush, {
    randomRotate: true, random: () => 0.25,
  }).pixels;
  assert.deepEqual([rgba(clockwise, 17), rgba(clockwise, 24), rgba(clockwise, 31)], [red, green, blue]);

  const spray = { seed: 812, foreground: white, radius: 2, density: 1, ramp: [red, blue] };
  const whole = stampSpray(buffer, 7, 7, [point(3, 3)], spray);
  assert.deepEqual(colorSet(whole.pixels), new Set([red.join(), blue.join(), transparent.join()]));
  assert.equal(filled(whole.pixels), 13);
  const sparse = { ...spray, density: 0.35 };
  const expected = stampSpray(buffer, 7, 7, path, sparse);
  assert.deepEqual(stampSpray(buffer, 7, 7, path, sparse), expected);
  assert.notDeepEqual(stampSpray(buffer, 7, 7, path, { ...sparse, seed: 813 }).pixels, expected.pixels);
  const clip = createSelectionMask(rect(1, 0, 2, 1), Uint8Array.of(1, 1));
  const locked = stampSpray(image(["..h"], { h: [10, 20, 30, 77] }), 3, 1, [point(-1, 0)], {
    foreground: red, radius: 2, density: 1, alphaLock: true, wrapX: true, selection: clip,
  });
  assert.deepEqual(rgba(locked.pixels, 2), [255, 0, 0, 77]);
  assert.equal(filled(locked.pixels), 1);
});

test("Jumble performs a real neighboring swap and never introduces an RGBA color", () => {
  const source = image(["rgb"]);
  const options = {
    radius: 2, density: 1, random: () => 0,
    selection: createSelectionMask(rect(0, 0, 2, 1), Uint8Array.of(1, 1)),
  };
  const { pixels } = stampJumble(source, 3, 1, [point(1, 0)], options);
  assert.deepEqual(pixels, image(["grb"]));
  assert.deepEqual(colorSet(pixels), colorSet(source));
  const partial = image(["rh."], { h: [0, 255, 0, 128] });
  assert.equal(stampJumble(partial, 3, 1, [point(1, 0)], { ...options, alphaLock: true }).pixels, partial);
  const seam = stampJumble(source, 3, 1, [point(-1, 0)], { radius: 2, density: 1, random: () => 0, wrapX: true,
    selection: createSelectionMask(rect(0, 0, 3, 1), Uint8Array.of(1, 0, 1)),
  });
  assert.deepEqual(seam.pixels, image(["bgr"]));
  assert.deepEqual(source, image(["rgb"]));
});

test("pressure curves retain endpoints and map to integer brush widths and Bayer coverage", () => {
  assert.equal(mapPressure(0.25, "soft"), 0.5);
  assert.equal(mapPressure(0.25, "linear"), 0.25);
  assert.equal(mapPressure(0.25, "firm"), 0.0625);
  assert.equal(pressureToBrushSize(0, 32), 1);
  assert.equal(pressureToBrushSize(1, 32), 32);
  assert.equal(pressureToBrushSize(0.5, 8), 5);
  assert.equal(pressureToDitherDensity(0.5, 0.8, "firm"), 0.2);
});

test("both bitmap fonts cover printable ASCII with distinct glyphs and fall back once per code point", () => {
  for (const font of Object.values(pixelFonts)) {
    for (let code = 32; code <= 126; code++) {
      const rows = font.glyphs[String.fromCharCode(code)];
      assert.equal(rows.length, font.h);
      assert.ok(rows.every((row) => row >= 0 && row < (1 << font.w)));
      assert.equal(rows.some(Boolean), code !== 32);
    }
    assert.notDeepEqual(font.glyphs["0"], font.glyphs.O);
    assert.notDeepEqual(font.glyphs["1"], font.glyphs.I);
  }
  assert.deepEqual(rasterizePixelText("🦊"), rasterizePixelText("?"));
  assert.deepEqual(rasterizePixelText("A").pixels, image([".www.", "w...w", "w...w", "wwwww", "w...w", "w...w", "w...w"]));
  const arcade = rasterizePixelText("A", { font: "arcade8x8" });
  assert.deepEqual([arcade.w, arcade.h], [8, 8]);
  assert.deepEqual(alphaGrid(arcade.pixels, 8).slice(0, 2), ["00011000", "00111100"]);
});

test("bitmap text scales, aligns and preserves hard outline and shadow together", () => {
  const line = (align) => rasterizePixelText("AA\r\nA", { align, letterSpacing: 1, lineSpacing: 2 });
  assert.equal(alphaGrid(line("left").pixels, 11)[9], "01110000000");
  assert.equal(alphaGrid(line("center").pixels, 11)[9], "00001110000");
  assert.equal(alphaGrid(line("right").pixels, 11)[9], "00000001110");
  const scaled = rasterizePixelText("AA", { scale: 2, letterSpacing: 3 });
  assert.equal(scaled.w, 23);
  assert.equal(scaled.h, 14);
  assert.equal(filled(scaled.pixels), 4 * filled(rasterizePixelText("AA").pixels));

  const { pixels, w, h } = rasterizePixelText(".", { color: red, outline: green, shadow: blue });
  assert.deepEqual([w, h], [8, 10]);
  assert.deepEqual(rgba(pixels, 7 * w + 3), red);
  assert.deepEqual(rgba(pixels, 6 * w + 2), green);
  assert.deepEqual(rgba(pixels, 9 * w + 5), blue);
  assert.deepEqual(colorSet(pixels), new Set([transparent.join(), red.join(), green.join(), blue.join()]));
  assert.throws(() => rasterizePixelText("A", { scale: 1.5 }), RangeError);
});

test("2:1 grid round-trips negative coordinates, picks cells and clips unique diagonals", () => {
  const options = { tileWidth: 24, origin: point(5, -3) };
  const vertex = isoToPixel(-2, 1, options);
  assert.deepEqual(vertex, point(-31, -9));
  assert.deepEqual(pixelToIso(vertex.x, vertex.y, options), { col: -2, row: 1 });
  const center = isoToPixel(-1.5, 1.5, options);
  assert.deepEqual(pickIsoCell(center.x, center.y, options), { col: -2, row: 1 });
  const bounds = rect(-35, -20, 70, 41);
  const lines = isoGridLines(bounds, options);
  assert.ok(lines.length > 4);
  assert.equal(new Set(lines.map(({ start, end }) => [start.x, start.y, end.x, end.y].join())).size, lines.length);
  for (const { start, end } of lines) {
    assert.equal(Math.abs(end.y - start.y) * 2, end.x - start.x);
    for (const { x, y } of [start, end]) assert.ok(x >= -35 && x <= 35 && y >= -20 && y <= 21);
  }
  assert.deepEqual(snapIsoLineEndpoint(point(1, 1), point(10, -5)), point(11, -4));
});
