import assert from "node:assert/strict";
import test from "node:test";
import { image, point, rect, maskGrid } from "../drawing/testSetup.mjs";
import { combineSelections, createSelectionMask } from "./mask.ts";
import { alignmentDelta, marquee, moveOutline, resizeBounds, selectionDelta, selectionMode } from "./workflow.ts";
import { commitFloating, extractFloating, flipFloating, previewFloating, scaleFloating, translateFloating } from "./transform.ts";

test("marquees use pixel centers and keyboard modifiers override the chosen selection operation", () => {
  const ellipse = marquee("ellipse", rect(0, 0, 5, 5), 5, 5);
  const row = marquee("rect", rect(0, 2, 5, 1), 5, 5);
  assert.equal(ellipse.mask[0], 0);
  assert.equal(ellipse.mask[12], 1);
  assert.equal(selectionMode("subtract", {}), "subtract");
  assert.equal(selectionMode("replace", { shiftKey: true }), "add");
  assert.equal(selectionMode("add", { altKey: true }), "subtract");
  const mode = selectionMode("replace", { shiftKey: true, altKey: true });
  assert.equal(mode, "intersect");
  assert.deepEqual(combineSelections(ellipse, row, mode), row);
});

test("nudge or drag an irregular selection to a boundary without losing its holes", () => {
  const original = createSelectionMask(rect(1, 1, 3, 2), Uint8Array.of(1, 0, 1, 0, 1, 0));
  const moved = moveOutline(original, point(8, -8), 6, 5);
  assert.deepEqual(moved.bounds, rect(3, 0, 3, 2));
  assert.equal(moved.mask, original.mask);
  assert.equal(moveOutline(moved, point(1, -1), 6, 5), moved);
  assert.deepEqual(original.bounds, rect(1, 1, 3, 2));
});

test("align to either edge or center deterministically on odd sizes", () => {
  const bounds = rect(-3, 8, 5, 4);
  const delta = (align) => alignmentDelta(bounds, align, 10, 11);
  assert.deepEqual(delta("center"), point(5, -5));
  assert.deepEqual(delta("centerX"), point(5, 0));
  assert.deepEqual(delta("centerY"), point(0, -5));
  assert.deepEqual(delta("left"), point(3, 0));
  assert.deepEqual(delta("right"), point(8, 0));
  assert.deepEqual(delta("top"), point(0, -8));
  assert.deepEqual(delta("bottom"), point(0, -1));
});

test("smart guides respect zoom, axis locking, custom guides and the temporary bypass", () => {
  const b = rect(2, 2, 4, 4);
  const delta = (snap, zoom, shift, alt, guides) =>
    selectionDelta(b, point(5, 1), 20, 20, guides, snap, zoom, shift, alt);
  const snapped = delta(true, 4, true, false);
  assert.deepEqual([snapped.x, snapped.y, snapped.guideX, snapped.guideY], [6, 0, 10, undefined]);
  assert.equal(delta(true, 12, false, false).x, 5);
  assert.equal(delta(true, 4, false, true).x, 5);
  assert.equal(delta(false, 4, false, false).x, 5);
  const guides = { items: [{ axis: "x", pos: 12 }], visible: true, snap: true };
  assert.equal(delta(false, 4, false, false, guides).guideX, 12);
  assert.equal(delta(false, 4, false, true, guides).guideX, undefined);
});

test("edge handles scale one axis and hold the opposite edge in place", () => {
  const b = rect(5, 7, 8, 4);
  assert.deepEqual(resizeBounds(b, "e", point(3, 6)), rect(5, 7, 11, 4));
  assert.deepEqual(resizeBounds(b, "w", point(2, 6)), rect(7, 7, 6, 4));
  assert.deepEqual(resizeBounds(b, "n", point(3, -3)), rect(5, 4, 8, 7));
  assert.deepEqual(resizeBounds(b, "s", point(3, -9)), rect(5, 7, 8, 1));
  assert.deepEqual(resizeBounds(b, "nw", point(9, 5)), rect(12, 10, 1, 1));
});

test("proportional resize follows the dominant axis and respects the canvas size limit", () => {
  const b = rect(5, 7, 8, 4);
  assert.deepEqual(resizeBounds(b, "nw", point(-4, 0), 2), rect(1, 5, 12, 6));
  assert.deepEqual(resizeBounds(b, "e", point(4, 10), 2), rect(5, 6, 12, 6));
  assert.deepEqual(resizeBounds(b, "se", point(1, 1000), 2), rect(5, 7, 1024, 512));
});

test("resize previews recover original pixel and mask detail until a new transform", () => {
  const source = image(["rgb", "bwr"]);
  const mask = createSelectionMask(rect(0, 0, 3, 2), Uint8Array.of(1, 0, 1, 1, 1, 1));
  const start = extractFloating(source, 3, 2, mask);
  const small = scaleFloating(start, rect(0, 0, 1, 1));
  const restored = scaleFloating(translateFloating(small, 1, 1), rect(1, 1, 3, 2));
  assert.deepEqual(restored.pixels, start.pixels);
  assert.deepEqual(restored.mask, start.mask);
  const flipped = flipFloating(restored, "horizontal");
  assert.deepEqual(scaleFloating(flipped, rect(0, 0, 6, 2)).pixels, image(["bb..rr", "rrwwbb"]));
});

test("copy and move previews agree with commit for partial alpha, holes and clipping", () => {
  const pixels = image(["gr..", "br..", "...."], { r: [250, 0, 25, 127] });
  const mask = createSelectionMask(rect(0, 0, 2, 2), Uint8Array.of(1, 0, 1, 1));
  const original = pixels.slice();
  const edit = extractFloating(pixels, 4, 3, mask);
  const copy = translateFloating(edit, 2, 0);
  assert.deepEqual(previewFloating(pixels, 4, 3, copy).slice(0, 8), original.slice(0, 8));
  for (const cut of [mask, null]) {
    for (const dx of [-4, -1, 0, 1, 2, 3, 5]) {
      const next = translateFloating(edit, dx, 1);
      const preview = previewFloating(pixels, 4, 3, next, { cut });
      const result = commitFloating(pixels, 4, 3, next, { cut });
      assert.deepEqual(preview, result.pixels);
      if (dx === -1) assert.deepEqual(result.selection.bounds, rect(0, 2, 1, 1));
      if (dx === 2) assert.deepEqual(maskGrid(result.selection.mask, 2), ["10", "11"]);
      if (dx === 5) assert.equal(result.selection.mask.length, 0);
    }
  }
  assert.deepEqual(pixels, original);
});
