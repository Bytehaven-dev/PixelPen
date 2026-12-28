import assert from "node:assert/strict";
import { test } from "node:test";
import { centeredSymmetry, radialSegments, symmetryPoints } from "./symmetry.ts";
import { isoGuideSize, isoToPixel } from "./isoGrid.ts";
import { getTilemapGridSize } from "../tiles/tilemap.ts";
import { getTileGridLines, getTileWrapCopies } from "../tiles/wrap.ts";

test("recentering a resized canvas retains all radial projections, including mirror copies", () => {
  for (const segments of [4, 6, 8, 12]) {
    for (const kaleidoscope of [false, true]) {
      const mode = { mode: "radial", segments, kaleidoscope };
      const moved = { ...mode, center: { x: 8, y: 13 }, axisX: 1, axisY: 2 };
      const restored = centeredSymmetry(moved);
      assert.deepEqual(restored, mode);
      assert.equal(radialSegments(restored), segments);
      const copies = symmetryPoints({ x: 21, y: 37 }, 128, 128, restored);
      assert.equal(copies.length, segments * (kaleidoscope ? 2 : 1));
      assert.deepEqual(centeredSymmetry(restored), restored);
    }
  }
  assert.equal(radialSegments({ mode: "radial" }), 4);
});

test("guide rounding and placement never change rectangular extraction boundaries", () => {
  const guide = isoGuideSize(31);
  assert.deepEqual(guide, { width: 32, height: 16 });
  assert.deepEqual(isoToPixel(1, 1, { tileWidth: guide.width }), { x: 0, y: 16 });
  assert.deepEqual(isoGuideSize(1), { width: 2, height: 1 });
  assert.deepEqual(isoGuideSize(32), guide);
  const lines = getTileGridLines(63, 48, { gridW: 31, gridH: 8, showGrid: true },
    { offsetX: 5, offsetY: 2, spacingX: 3, spacingY: 4 });
  assert.deepEqual(lines.x, [2, 5, 36, 39]);
  assert.deepEqual(getTilemapGridSize(63, 48, 31, 8), { width: 3, height: 6 });
});

test("invisible single-axis copies still indicate both wrapped edges", () => {
  for (const wrapX of [true, false]) {
    const copies = getTileWrapCopies(48, 32, { wrapX, wrapY: !wrapX }, 0);
    assert.equal(copies.length, 2);
    assert.ok(copies.every(c => c.opacity === 0 && (wrapX ? c.y : c.x) === 0));
  }
});
