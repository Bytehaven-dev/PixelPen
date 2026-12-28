import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alphaGrid, image, maskGrid, point, rect, red, rgba, transparent,
} from "../drawing/testSetup.mjs";
import {
  combineSelections, createSelectionMask, ellipseSelection, emptySelection, invertSelection, isSelected,
  polygonSelection, rectangleSelection,
} from "./mask.ts";
import { lassoSelection, simplifyLasso } from "./lasso.ts";
import { createOutlinePath, marchingAnts } from "./marchingAnts.ts";
import { rotateNearest, rotateRotSprite, scale2x } from "./rotsprite.ts";
import {
  commitFloating, createFloatingSelection, extractFloating, flipFloating, rotateFloating,
  rotateFloatingQuarter, scaleFloating, translateFloating,
} from "./transform.ts";
import { wandSelection } from "./wand.ts";

test("mask normalization keeps tight bounds, local indices and an explicit empty selection", () => {
  const active = createSelectionMask(rect(-2, 4, 4, 3), Uint8Array.of(0, 0, 0, 0, 0, 9, 0, 2, 0, 0, 0, 0));
  assert.deepEqual(active.bounds, rect(-1, 5, 3, 1));
  assert.deepEqual([...active.mask], [1, 0, 1]);
  assert.equal(isSelected(active, -1, 5), true);
  assert.equal(isSelected(active, 0, 5), false);
  assert.equal(isSelected(active, 1, 4), false);
  assert.equal(isSelected(emptySelection(), 0, 0), false);
  assert.equal(isSelected(null, 0, 0), true);
  assert.throws(() => createSelectionMask(rect(0, 0, 2, 2), Uint8Array.of(1)), RangeError);
});

test("selection replace, union, difference and intersection work with offset bounds", () => {
  const a = rectangleSelection(rect(1, 1, 3, 2), 5, 4);
  const b = rectangleSelection(rect(3, 0, 2, 3), 5, 4);
  assert.strictEqual(combineSelections(a, b, "replace"), b);
  const union = combineSelections(a, b, "add");
  assert.deepEqual(union.bounds, rect(1, 0, 4, 3));
  assert.deepEqual(maskGrid(union.mask, 4), ["0011", "1111", "1111"]);
  assert.deepEqual(combineSelections(a, b, "subtract"), rectangleSelection(rect(1, 1, 2, 2), 5, 4));
  assert.deepEqual(combineSelections(a, b, "intersect"), rectangleSelection(rect(3, 1, 1, 2), 5, 4));
  assert.deepEqual(combineSelections(a, a, "subtract"), emptySelection());
  assert.deepEqual(combineSelections(null, b, "intersect"), emptySelection());
});

test("inversion is relative to the canvas and rectangle selection clips to it", () => {
  const center = rectangleSelection(rect(1, 1, 2, 1), 4, 3);
  const inverted = invertSelection(center, 4, 3);
  assert.deepEqual(inverted.bounds, rect(0, 0, 4, 3));
  assert.deepEqual(maskGrid(inverted.mask, 4), ["1111", "1001", "1111"]);
  const full = invertSelection(null, 4, 3);
  assert.deepEqual(invertSelection(full, 4, 3), emptySelection());
  assert.deepEqual(rectangleSelection(rect(-2, -1, 4, 3), 4, 3).bounds, rect(0, 0, 2, 2));
});

test("elliptical selection has symmetric edges and trims clipped margins", () => {
  const ellipse = ellipseSelection(rect(0, 0, 5, 5), 5, 5);
  assert.deepEqual(maskGrid(ellipse.mask, 5), ["01110", "11111", "11111", "11111", "01110"]);
  const clip = ellipseSelection(rect(-2, -1, 5, 5), 3, 4);
  assert.deepEqual(clip.bounds, rect(0, 0, 3, 4));
  assert.deepEqual(maskGrid(clip.mask, 3), ["111", "111", "111", "110"]);
});

test("polygon uses even-odd crossings at pixel centers for a self-intersection", () => {
  const bow = polygonSelection([point(0, 0), point(4, 0), point(0, 4), point(4, 4)], 4, 4);
  assert.deepEqual(bow.bounds, rect(0, 0, 3, 4));
  assert.deepEqual(maskGrid(bow.mask, 3), ["111", "010", "010", "111"]);
  const offscreen = polygonSelection([point(-3, -1), point(2, -1), point(2, 3), point(-3, 3)], 4, 4);
  assert.deepEqual(offscreen.bounds, rect(0, 0, 2, 3));
  assert.deepEqual(maskGrid(offscreen.mask, 2), ["11", "11", "11"]);
});

test("freehand lasso removes jitter and redundant samples while retaining corners", () => {
  const samples = [point(1, 1), point(2, 1.03), point(3, 1), point(3, 1), point(3, 3),
    point(2, 3), point(1, 3), point(1, 1)];
  assert.deepEqual(simplifyLasso(samples),
    [point(1, 1), point(3, 1), point(3, 3), point(1, 3), point(1, 1)]);
  assert.deepEqual(lassoSelection(samples, 5, 5), rectangleSelection(rect(1, 1, 2, 2), 5, 5));
  assert.deepEqual(lassoSelection([point(0, 0), point(4, 4)], 5, 5), emptySelection());
});

test("magic wand finds just the connected region or every matching RGBA sample", () => {
  const pixels = image(["rgr", "rgg"]);
  assert.deepEqual(wandSelection(pixels, 3, 2, point(0, 0)), rectangleSelection(rect(0, 0, 1, 2), 3, 2));
  const global = wandSelection(pixels, 3, 2, point(0, 0), { contiguous: false });
  assert.deepEqual(maskGrid(global.mask, 3), ["101", "100"]);
  const merged = image(["sgs", "rgg"], { s: [255, 8, 0, 255] });
  const sample = wandSelection(pixels, 3, 2, point(0, 0), { sampleMerged: true, mergedPixels: merged, tolerance: 2 });
  assert.deepEqual(sample.bounds, rect(0, 0, 1, 2));
});

test("marching ants yields coalesced outer and hole segments with correct winding", () => {
  const ring = createSelectionMask(rect(5, 4, 3, 3), Uint8Array.of(1, 1, 1, 1, 0, 1, 1, 1, 1));
  const edges = marchingAnts(ring);
  assert.equal(edges.length, 8);
  assert.ok(edges.some(({ from, to }) => from.x === 5 && from.y === 4 && to.x === 8 && to.y === 4));
  assert.ok(edges.some(({ from, to }) => from.x === 7 && from.y === 5 && to.x === 6 && to.y === 5));
  assert.equal(edges.reduce((sum, { from, to }) => sum + Math.abs(to.x - from.x) + Math.abs(to.y - from.y), 0), 16);
  assert.equal(edges.reduce((sum, { from, to }) => sum + (from.x * to.y - to.x * from.y) / 2, 0), 8);
  assert.deepEqual(marchingAnts(null), []);
});

test("marquee paths retain winding, local coordinates and segment limits at different zooms", () => {
  const solid = rectangleSelection(rect(7, 9, 4, 2), 16, 16);
  assert.deepEqual(marchingAnts(solid, 3), []);
  assert.deepEqual(marchingAnts(solid, 4), [
    { from: point(7, 9), to: point(11, 9) }, { from: point(11, 11), to: point(7, 11) },
    { from: point(7, 11), to: point(7, 9) }, { from: point(11, 9), to: point(11, 11) },
  ]);
  const path = createOutlinePath(solid);
  assert.equal(path(0.5), "M0 0L2 0M2 1L0 1M0 1L0 0M2 0L2 1");
  assert.equal(path(2), "M0 0L8 0M8 4L0 4M0 4L0 0M8 0L8 4");
  assert.equal(createOutlinePath(emptySelection())(1), "");
  const ring = createSelectionMask(rect(7, 9, 3, 3), Uint8Array.of(1, 1, 1, 1, 0, 1, 1, 1, 1));
  assert.equal(createOutlinePath(ring)(2).split("M").length - 1, 8);
  const mask = Uint8Array.from({ length: 10000 }, (_, i) => (i + Math.floor(i / 100)) % 2);
  assert.equal(createOutlinePath({ bounds: rect(0, 0, 100, 100), mask })(1), "");
});

test("EPX applies each corner rule and keeps selection coverage attached to the same samples", () => {
  const pixels = image([".r.", "rgb", ".b."]);
  const raster = { pixels, width: 3, height: 3 };
  const result = scale2x(raster);
  assert.deepEqual([result.width, result.height], [6, 6]);
  assert.deepEqual([14, 15, 20, 21].map((i) => rgba(result.pixels, i)), [red, [0, 255, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]]);
  const masked = scale2x({ ...raster, mask: Uint8Array.of(1, 0, 1, 1, 1, 0, 1, 0, 1) });
  assert.deepEqual(rgba(masked.pixels, 14), [0, 255, 0, 255]);
  assert.deepEqual(rgba(masked.pixels, 21), [0, 0, 255, 255]);
  assert.equal(masked.mask[14], 1);
  assert.equal(masked.mask[21], 0);
});

test("RotSprite makes exact lossless quarter turns, including unaligned source views", () => {
  const storage = new Uint8ClampedArray(25);
  storage.set(image(["rgb", "w.r"]), 1);
  const raster = { pixels: storage.subarray(1), width: 3, height: 2, mask: Uint8Array.of(1, 0, 1, 0, 1, 1) };
  const cw = rotateRotSprite(raster, 90);
  assert.deepEqual([cw.width, cw.height, cw.offset], [2, 3, point(0, -1)]);
  assert.deepEqual(cw.pixels, image(["wr", ".g", "rb"]));
  assert.deepEqual(maskGrid(cw.mask, 2), ["01", "10", "11"]);
  assert.deepEqual(rotateRotSprite(cw, -90).pixels, raster.pixels);
  assert.deepEqual(rotateNearest(raster, 450).pixels, cw.pixels);
});

test("45° RotSprite has transparent corners and retains all four tips of a solid diamond", () => {
  const result = rotateRotSprite({ pixels: image(["rrr", "rrr", "rrr"]), width: 3, height: 3 }, 45);
  assert.deepEqual([result.width, result.height, result.offset], [5, 5, point(-1, -1)]);
  for (const i of [0, 4, 20, 24]) assert.deepEqual(rgba(result.pixels, i), transparent);
  for (const i of [2, 10, 12, 14, 22]) assert.deepEqual(rgba(result.pixels, i), red);
  assert.deepEqual(rotateRotSprite({ pixels: image(["r"]), width: 1, height: 1 }, -45).pixels, image(["r"]));
});

test("virtual third EPX pass matches a materialized forward 8× lattice rotation", () => {
  const raster = { pixels: image(["r.g", ".rw"]), width: 3, height: 2, mask: Uint8Array.of(1, 0, 1, 1, 1, 1) };
  const wide = scale2x(scale2x(scale2x(raster)));
  const round = (n) => Math.sign(n) * Math.round(Math.abs(n));
  const key = (x, y) => x + "," + y;
  const sample = (n, span) => {
    const d = 8 * (n + 0.5 - span / 2);
    return d + (d > 0 ? -0.5 : 0.5);
  };
  for (const degrees of [23, 45, -33, 120, 225]) {
    const turns = Math.round(degrees / 90);
    const residual = (degrees - turns * 90) * Math.PI / 180;
    const quarter = (turns + 4) % 4;
    const lattice = new Map();
    for (let y = 0; y < wide.height; y++) {
      for (let x = 0; x < wide.width; x++) {
        let dx = x + 0.5 - wide.width / 2;
        let dy = y + 0.5 - wide.height / 2;
        for (let i = 0; i < quarter; i++) [dx, dy] = [-dy, dx];
        dx += round(-Math.tan(residual / 2) * dy);
        dy += round(Math.sin(residual) * dx);
        dx += round(-Math.tan(residual / 2) * dy);
        assert.equal(lattice.has(key(dx, dy)), false);
        lattice.set(key(dx, dy), y * wide.width + x);
      }
    }
    const result = rotateRotSprite(raster, degrees);
    for (let y = 0; y < result.height; y++) {
      for (let x = 0; x < result.width; x++) {
        const from = lattice.get(key(sample(x, result.width), sample(y, result.height)));
        const to = y * result.width + x;
        assert.deepEqual(rgba(result.pixels, to), from === undefined ? transparent : rgba(wide.pixels, from));
        assert.equal(result.mask[to], from === undefined ? 0 : wide.mask[from]);
      }
    }
  }
});

test("floating extraction carries mask holes through flips and nearest-neighbor scale", () => {
  const source = image(["rgb", "wrr"]);
  const selection = createSelectionMask(rect(0, 0, 3, 2), Uint8Array.of(1, 0, 1, 1, 1, 0));
  const floating = extractFloating(source, 3, 2, selection);
  assert.deepEqual(floating.pixels, image(["r.b", "wr."]));
  const flip = flipFloating(floating, "horizontal");
  assert.deepEqual(flip.pixels, image(["b.r", ".rw"]));
  assert.deepEqual(maskGrid(flip.mask, 3), ["101", "011"]);
  const scaled = scaleFloating(floating, rect(-2, 2, 6, 4));
  assert.deepEqual(scaled.bounds, rect(-2, 2, 6, 4));
  assert.deepEqual(maskGrid(scaled.mask, 6), ["110011", "110011", "111100", "111100"]);
  assert.deepEqual(scaled.pivot, point(1, 4));
  for (const method of ["nearest", "rotsprite"]) {
    const rotated = rotateFloating(floating, 30, method);
    assert.equal(rotated.mask.length, rotated.bounds.w * rotated.bounds.h);
    assert.ok(rotated.mask.some(Boolean));
    assert.deepEqual(rotated.pivot, floating.pivot);
  }
});

test("four quarter turns restore floating pixels, coverage and the original placement", () => {
  const original = createFloatingSelection(image(["rg", "bw", "r."]), 2, 3, point(1, 2));
  let result = original;
  for (let i = 0; i < 4; i++) result = rotateFloatingQuarter(result, 1);
  assert.deepEqual(result, original);
});

test("floating moves use immutable sources for overlaps and retain off-canvas data until commit", () => {
  const source = image(["rg.b", "...."]);
  const cut = rectangleSelection(rect(0, 0, 2, 1), 4, 2);
  const floating = extractFloating(source, 4, 2, cut);
  const outside = translateFloating(floating, -9, 0);
  assert.strictEqual(outside.pixels, floating.pixels);
  assert.deepEqual(outside.bounds, rect(-9, 0, 2, 1));
  assert.deepEqual(source, image(["rg.b", "...."]));
  const overlap = translateFloating(outside, 10, 0);
  const moved = commitFloating(source, 4, 2, overlap, { cut });
  assert.deepEqual(moved.pixels, image([".rgb", "...."]));
  assert.deepEqual(moved.dirty, rect(0, 0, 3, 1));
  assert.deepEqual(moved.selection, rectangleSelection(rect(1, 0, 2, 1), 4, 2));

  const cropped = commitFloating(source, 4, 2, outside, { cut });
  assert.deepEqual(cropped.pixels, image(["...b", "...."]));
  assert.deepEqual(cropped.selection, emptySelection());
});

test("pasting clips output, composites straight alpha and preserves a byte-exact identity move", () => {
  const source = image(["gsg"], { s: [50, 70, 90, 0] });
  const paste = createFloatingSelection(image(["rbp"], { p: [255, 0, 0, 128] }), 3, 1, point(-1, 0));
  const merged = commitFloating(source, 3, 1, paste);
  assert.deepEqual(merged.pixels, image(["bpg"], { p: [255, 0, 0, 128] }));
  const over = commitFloating(source, 3, 1, createFloatingSelection(image(["p"], { p: [255, 0, 0, 128] }), 1, 1, point(0, 0)));
  assert.deepEqual(rgba(over.pixels, 0), [128, 127, 0, 255]);
  const cut = rectangleSelection(rect(0, 0, 3, 1), 3, 1);
  const same = commitFloating(source, 3, 1, extractFloating(source, 3, 1, cut), { cut });
  assert.equal(same.dirty, null);
  assert.strictEqual(same.pixels, source);
});

test("nearest rotation uses the same centered raster bounds as RotSprite at a free angle", () => {
  const raster = { pixels: image(["rgr", "bbb"]), width: 3, height: 2 };
  const one = rotateNearest(raster, 37);
  const two = rotateRotSprite(raster, 37);
  assert.deepEqual([one.width, one.height, one.offset], [two.width, two.height, two.offset]);
  assert.ok(alphaGrid(one.pixels, one.width).join("").includes("1"));
  assert.ok(alphaGrid(two.pixels, two.width).join("").includes("1"));
});
