import test from "node:test";
import assert from "node:assert/strict";
import { HEART_ROWS, HEART_SIDE, heartProgress } from "./heartPractice.ts";
import { floodFill } from "./drawing/floodFill.ts";
import { blue, image, point, red, transparent } from "./drawing/testSetup.mjs";
import { buildAtlasPreview } from "./atlasPreview.ts";
import { resolveExportPacking } from "./exportProfile.ts";

const side = HEART_SIDE;
const outline = image(HEART_ROWS, { "#": red, "+": transparent });

test("the heart reference is drawable and its interior fills in one contiguous bucket click", () => {
  assert.ok(HEART_ROWS.every(row => row.length === side));
  const blank = new Uint8ClampedArray(outline.length);
  assert.equal(heartProgress(blank, side, side).state, "blank");
  const gap = outline.slice();
  gap.fill(0, (side + 3) * 4, (side + 4) * 4);
  assert.equal(heartProgress(gap, side, side).state, "open");
  const closed = heartProgress(outline, side, side);
  assert.equal(closed.state, "closed");
  const filled = floodFill(outline, side, side, point(5, 5), blue);
  assert.deepEqual(filled.pixels, image(HEART_ROWS, { "#": red, "+": blue }));
  assert.equal(heartProgress(filled.pixels, side, side, closed.inside).state, "filled");
  const spill = floodFill(outline, side, side, point(0, 0), blue);
  assert.equal(heartProgress(spill.pixels, side, side, closed.inside).state, "spill");
  // Undo re-evaluates the unchanged outline, not the last tool or a latched completion flag.
  assert.deepEqual(heartProgress(outline, side, side, closed.inside), closed);
  assert.equal(heartProgress(blank, 8, 8).state, "custom");
});

test("a different closed drawing can reach the fill step without copying the guide", () => {
  const pixels = new Uint8ClampedArray(side * side * 4);
  for (const i of [1, side, side + 2, 2 * side + 1]) pixels.set(red, i * 4);
  assert.deepEqual(heartProgress(pixels, side, side), { state: "closed", inside: side + 1 });
});

test("quick PNG output uses the selected frame and keeps every transparent edge at 1×, 4× and 8×", () => {
  const pixels = image([".r.", ".b."]);
  const doc = { width: 3, height: 2, palette: [], paletteVariants: [], tags: [],
    frames: [{ id: "blank", cels: {} }, { id: "drawing", cels: { layer: "ink" } }],
    layers: [{ id: "layer", kind: "raster", parentId: null, visible: true, opacity: 100, blendMode: "normal" }],
    celStore: new Map([["ink", pixels]]) };
  for (const scale of [1, 4, 8]) {
    const draft = { layout: "packed", layerSplit: "merged", trim: true, dedup: true, padding: 1, extrude: 0, scale };
    const { output } = resolveExportPacking("png-sheet", draft, true);
    const preview = buildAtlasPreview(doc, output, { frame: 1, target: "png-sheet" });
    assert.deepEqual([preview.width, preview.height], [3 * scale, 2 * scale]);
    const enlarged = [".r.", ".b."].flatMap(row => Array(scale).fill([...row].map(c => c.repeat(scale)).join("")));
    assert.deepEqual(preview.pixels, image(enlarged));
    assert.equal(draft.padding, 1);
    assert.equal(draft.trim, true);
  }
});
