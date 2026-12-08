import assert from "node:assert/strict";
import { test } from "node:test";
import { alphaGrid, blue, green, image, maskGrid, rect, red, rgba, transparent } from "../drawing/testSetup.mjs";
import { createSelectionMask, rectangleSelection } from "../selection/mask.ts";
import {
  autoTrim, cropCanvas, cropToSelection, flipCanvas, offsetCanvas, rotateCanvas, scaleCanvas2x, scaleCanvasNearest,
} from "./canvasOps.ts";
import { findIsolatedPixels, removeIsolatedPixels } from "./cleanup.ts";
import { adjustBrightnessContrast, adjustHsv, grayscale, invertColors, replaceColor } from "./colorAdjust.ts";
import { applyOutline } from "./outline.ts";

test("outer outline adds exactly four or eight pixels from the original source", () => {
  const source = image([".....", ".....", "..r..", ".....", "....."]);
  const expected = [
    [4, ["00000", "00100", "01110", "00100", "00000"]],
    [8, ["00000", "01110", "01110", "01110", "00000"]],
  ];
  for (const [neighbors, grid] of expected) {
    const result = applyOutline(source, 5, 5, { mode: "solid", color: blue, neighbors });
    assert.deepEqual(alphaGrid(result.pixels, 5), grid);
    assert.deepEqual(rgba(result.pixels, 12), red);
    assert.equal(result.pixels.filter((v, i) => i % 4 === 2 && v === 255).length, neighbors);
    assert.deepEqual(result.dirty, rect(1, 1, 3, 3));
  }
  assert.deepEqual(source, image([".....", ".....", "..r..", ".....", "....."]));
});

test("inner outline handles canvas edges and preserves source alpha", () => {
  const source = image(["sss", "sss", "sss"], { s: [200, 120, 100, 150] });
  const outlined = applyOutline(source, 3, 3, { mode: "solid", color: blue, neighbors: 4, placement: "inner" });
  assert.deepEqual(rgba(outlined.pixels, 4), [200, 120, 100, 150]);
  assert.equal(outlined.pixels.filter((value, index) => index % 4 === 2 && value === 255).length, 8);
  for (let i = 0; i < 9; i++) assert.equal(rgba(outlined.pixels, i)[3], 150);
});

test("diagonal holes are inner edges with eight-neighbor detection", () => {
  const pixels = image(["rrrrr", "rrrrr", "rr.rr", "rrrrr", "rrrrr"]);
  const options = { mode: "solid", color: blue, placement: "inner" };
  const four = applyOutline(pixels, 5, 5, { ...options, neighbors: 4 });
  const eight = applyOutline(pixels, 5, 5, { ...options, neighbors: 8 });
  assert.deepEqual(rgba(four.pixels, 6), red);
  assert.deepEqual(rgba(eight.pixels, 6), blue);
});

test("selective outlines use the strongest adjacent alpha and give it a cooler darker hue", () => {
  const source = image(["l.h"], { l: [255, 40, 0, 30], h: [200, 100, 50, 160] });
  const options = { mode: "selective", valueStep: 0.2, hueStep: 35 };
  const outer = applyOutline(source, 3, 1, options);
  const [r, g, b, a] = rgba(outer.pixels, 1);
  assert.equal(a, 160);
  assert.equal(Math.max(r, g, b), 149);
  assert.ok(g < r && b > g);
  assert.deepEqual(outer.dirty, rect(1, 0, 1, 1));
  const onlyLeft = rectangleSelection(rect(0, 0, 1, 1), 3, 1);
  assert.equal(applyOutline(source, 3, 1, { ...options, selection: onlyLeft }).dirty, null);
  const inner = applyOutline(source, 3, 1, { ...options, placement: "inner" });
  assert.deepEqual(rgba(inner.pixels, 2), [r, g, b, a]);
});

test("HSV, brightness/contrast, grayscale and invert retain alpha and hidden RGB", () => {
  const source = image(["sh"], { s: [255, 0, 0, 120], h: [29, 31, 33, 0] });
  assert.deepEqual(rgba(adjustHsv(source, 2, 1, { hue: 120 }).pixels, 0), [0, 255, 0, 120]);
  assert.deepEqual(rgba(adjustBrightnessContrast(source, 2, 1, { brightness: 2, contrast: -1 }).pixels, 0),
    [130, 130, 130, 120]);
  const gray = grayscale(source, 2, 1);
  assert.deepEqual(rgba(gray.pixels, 0), [54, 54, 54, 120]);
  assert.deepEqual(rgba(gray.pixels, 1), [29, 31, 33, 0]);
  assert.deepEqual(rgba(invertColors(source, 2, 1).pixels, 0), [0, 255, 255, 120]);
  assert.deepEqual(gray.dirty, rect(0, 0, 1, 1));
  const toSkip = rectangleSelection(rect(1, 0, 1, 1), 2, 1);
  assert.strictEqual(invertColors(source, 2, 1, toSkip).pixels, source);
});

test("color replacement observes RGBA tolerance and a nonrectangular selection", () => {
  const source = image(["rqr", "rqg"], { q: [255, 0, 8, 251] });
  const selection = createSelectionMask(rect(0, 0, 3, 2), Uint8Array.of(1, 1, 1, 1, 0, 1));
  const exact = replaceColor(source, 3, 2, red, blue, 2, selection);
  assert.deepEqual(exact.pixels, image(["bqb", "bqg"], { q: [255, 0, 8, 251] }));
  const near = replaceColor(source, 3, 2, red, transparent, 3, selection);
  assert.deepEqual(near.pixels, image(["...", ".qg"], { q: [255, 0, 8, 251] }));
});

test("isolated pixel detection retains diagonal pairs and detects half-transparent strays", () => {
  const source = image(["s....", ".....", "..r..", "...g.", "....."], { s: [7, 6, 5, 1] });
  const isolated = findIsolatedPixels(source, 5, 5);
  assert.deepEqual(isolated.bounds, rect(0, 0, 1, 1));
  assert.deepEqual([...isolated.mask], [1]);
  const result = removeIsolatedPixels(source, 5, 5);
  assert.deepEqual(result.pixels, image([".....", ".....", "..r..", "...g.", "....."]));
  assert.deepEqual(result.dirty, isolated.bounds);
  assert.deepEqual(rgba(source, 0), [7, 6, 5, 1]);
  const skip = rectangleSelection(rect(2, 2, 1, 1), 5, 5);
  assert.equal(removeIsolatedPixels(source, 5, 5, skip).dirty, null);
});

test("auto-trim uses the union over multiple Cels and returns metadata translations", () => {
  const a = image([".....", ".....", "..r..", ".....", "....."]);
  const b = image([".....", ".....", "...g.", "...b.", "....."]);
  const trimmed = autoTrim([a, b, a], 5, 5);
  assert.deepEqual([trimmed.width, trimmed.height, trimmed.dx, trimmed.dy], [2, 2, -2, -2]);
  assert.deepEqual(trimmed.cels[0], image(["r.", ".."]));
  assert.deepEqual(trimmed.cels[1], image([".g", ".b"]));
  assert.strictEqual(trimmed.cels[2], trimmed.cels[0]);
  const padded = autoTrim([a, b], 5, 5, 1);
  assert.deepEqual([padded.width, padded.height, padded.dx, padded.dy], [4, 4, -1, -1]);
  const blank = image(["h.", ".."], { h: [90, 80, 70, 0] });
  const preserved = autoTrim([blank], 2, 2);
  assert.deepEqual([preserved.width, preserved.height, preserved.dx, preserved.dy], [2, 2, 0, 0]);
  assert.strictEqual(preserved.cels[0], blank);
});

test("crop to selection applies its tight box to each Cel, with lossless interior bytes", () => {
  const source = image(["rgbr", "gwbg", "brrw"]);
  const selection = createSelectionMask(rect(1, 0, 2, 3), Uint8Array.of(0, 1, 1, 0, 0, 1));
  const result = cropToSelection([source], 4, 3, selection);
  assert.deepEqual([result.width, result.height, result.dx, result.dy], [2, 3, -1, 0]);
  assert.deepEqual(result.cels[0], image(["gb", "wb", "rr"]));
  assert.deepEqual(cropCanvas([source], 4, 3, rect(-1, 1, 3, 3)).cels[0], image(["gw", "br"]));
  assert.strictEqual(cropToSelection([source], 4, 3, null).cels[0], source);
});

test("90°, 180° and canvas flips are exact raw RGBA permutations", () => {
  const source = image(["rgb", "wrg"]);
  const cw = rotateCanvas(source, 3, 2, 1);
  assert.deepEqual([cw.width, cw.height], [2, 3]);
  assert.deepEqual(cw.pixels, image(["wr", "rg", "gb"]));
  assert.deepEqual(rotateCanvas(source, 3, 2, -1).pixels, image(["bg", "gr", "rw"]));
  assert.deepEqual(rotateCanvas(source, 3, 2, 2).pixels, image(["grw", "bgr"]));
  assert.deepEqual(flipCanvas(source, 3, 2, "horizontal").pixels, image(["bgr", "grw"]));
  assert.deepEqual(flipCanvas(source, 3, 2, "vertical").pixels, image(["wrg", "rgb"]));
});

test("canvas offset wraps both axes, preserves hidden bytes, and returns tight dirty bounds", () => {
  const source = image(["r..", "..h"], { h: [11, 22, 33, 0] });
  const wrapped = offsetCanvas(source, 3, 2, -1, 3);
  assert.deepEqual(wrapped.pixels, image([".h.", "..r"], { h: [11, 22, 33, 0] }));
  assert.deepEqual(wrapped.dirty, rect(0, 0, 3, 2));
  assert.strictEqual(offsetCanvas(source, 3, 2, 6, -4).pixels, source);
  const uniform = image(["gg", "gg"]);
  assert.strictEqual(offsetCanvas(uniform, 2, 2, 1, 1).pixels, uniform);
});

test("whole-image scaling supports exact nearest-neighbor dimensions and EPX", () => {
  const source = image(["r.g"]);
  const nearest = scaleCanvasNearest(source, 3, 1, 6, 2);
  assert.deepEqual([nearest.width, nearest.height], [6, 2]);
  assert.deepEqual(nearest.pixels, image(["rr..gg", "rr..gg"]));
  const epx = scaleCanvas2x(source, 3, 1);
  assert.deepEqual(epx.pixels, nearest.pixels);
  assert.deepEqual(rgba(scaleCanvasNearest(source, 3, 1, 1, 1).pixels, 0), transparent);
  assert.deepEqual(rgba(source, 2), green);
});
