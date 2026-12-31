import test from "node:test";
import assert from "node:assert/strict";
import { HEART_ROWS, HEART_SIDE, HEART_TRACE, heartProgress, heartReferenceImage, nextHeartCell } from "./heartPractice.ts";
import { floodFill } from "./drawing/floodFill.ts";
import { blue, image, point, red, transparent } from "./drawing/testSetup.mjs";
import { buildAtlasPreview } from "./atlasPreview.ts";
import { resolveExportPacking } from "./exportProfile.ts";

const side = HEART_SIDE;
const outline = image(HEART_ROWS, { "#": red, "+": transparent });

test("welcome trace and reference cues lead around one continuous outline without drawing for the user", () => {
  const pixels = new Uint8ClampedArray(outline.length);
  let [prevX, prevY] = HEART_TRACE.at(-1);
  for (const [x, y] of HEART_TRACE) {
    const before = pixels.slice();
    assert.deepEqual(nextHeartCell(pixels), { x, y });
    assert.deepEqual(pixels, before);
    assert.equal(Math.max(Math.abs(x - prevX), Math.abs(y - prevY)), 1);
    pixels.set(red, (y * side + x) * 4);
    [prevX, prevY] = [x, y];
  }
  assert.deepEqual(pixels, outline);
  assert.equal(nextHeartCell(pixels), undefined);
  const gap = (2 * side + 1) * 4;
  pixels.fill(0, gap, gap + 4);
  assert.deepEqual(nextHeartCell(pixels), { x: 1, y: 2 });
  pixels.set(red, 0);
  assert.equal(nextHeartCell(pixels), undefined);
  assert.equal(nextHeartCell(new Uint8ClampedArray(4)), undefined);
});

test("the heart cue stays on an unpainted canvas cell when the reference is flipped mid-stroke", () => {
  for (let flipAt = 0; flipAt <= HEART_TRACE.length; flipAt++) {
    const pixels = new Uint8ClampedArray(outline.length);
    for (let step = 0; step < HEART_TRACE.length; step++) {
      const mirrored = step >= flipAt;
      const cue = nextHeartCell(pixels, mirrored);
      assert.ok(cue);
      const column = mirrored ? side - 1 - cue.x : cue.x;
      const offset = 4 * (cue.y * side + column);
      assert.equal(pixels[offset + 3], 0);
      pixels.set(red, offset);
    }
    assert.deepEqual(pixels, outline);
    assert.equal(nextHeartCell(pixels, true), undefined);
  }
});

test("the heart reference is drawable and its interior fills in one contiguous bucket click", () => {
  assert.ok(HEART_ROWS.every(row => row.length === side));
  const blank = new Uint8ClampedArray(outline.length);
  assert.equal(heartProgress(blank, side, side).state, "blank");
  const gap = outline.slice();
  gap.fill(0, (side + 3) * 4, (side + 4) * 4);
  assert.equal(heartProgress(gap, side, side).state, "open");
  const closed = heartProgress(outline, side, side);
  assert.equal(closed.state, "closed");
  const coverage = pixels => Array.from({ length: side * side }, (_, i) => i)
    .filter(i => !outline[i * 4 + 3] && pixels[i * 4 + 3]);
  const filled = floodFill(outline, side, side, point(5, 5), blue);
  assert.deepEqual(filled.pixels, image(HEART_ROWS, { "#": red, "+": blue }));
  const inside = coverage(filled.pixels);
  assert.ok(inside.includes(closed.inside));
  assert.equal(heartProgress(filled.pixels, side, side, inside).state, "filled");
  assert.equal(heartProgress(floodFill(outline, side, side, point(5, 5), red).pixels, side, side, inside).state, "filled");
  const spill = floodFill(outline, side, side, point(0, 0), blue);
  assert.equal(heartProgress(spill.pixels, side, side, coverage(spill.pixels)).state, "spill");
  // Undo re-evaluates the unchanged outline, not the last tool or a latched completion flag.
  assert.deepEqual(heartProgress(outline, side, side, inside), closed);
  const newFrame = blank.slice();
  newFrame.set(blue, closed.inside * 4);
  assert.equal(heartProgress(newFrame, side, side, inside).state, "open");
  assert.equal(heartProgress(blank, 8, 8).state, "custom");
});

test("a closed outline along the canvas rim can still be filled", () => {
  const border = new Uint8ClampedArray(outline.length);
  const inside = [];
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const i = y * side + x;
    if (!x || !y || x === side - 1 || y === side - 1) border.set(red, i * 4);
    else inside.push(i);
  }
  assert.equal(heartProgress(border, side, side).state, "closed");
  const filled = floodFill(border, side, side, point(5, 5), blue);
  assert.equal(heartProgress(filled.pixels, side, side, inside).state, "filled");
});

test("a different closed drawing can reach the fill step without copying the guide", () => {
  const pixels = new Uint8ClampedArray(side * side * 4);
  for (const i of [1, side, side + 2, 2 * side + 1]) pixels.set(red, i * 4);
  assert.deepEqual(heartProgress(pixels, side, side), { state: "closed", inside: side + 1 });
});

test("heartReferenceImage renders crisp outline and filled bitmaps for ReferenceBoard", () => {
  const outlineRef = heartReferenceImage(false, "Heart");
  const filledRef = heartReferenceImage(true, "Heart");
  assert.equal(outlineRef.id, "heart-outline");
  assert.equal(filledRef.id, "heart-filled");
  assert.equal(outlineRef.width, HEART_SIDE * 16);
  assert.equal(outlineRef.height, HEART_SIDE * 16);
  assert.equal(outlineRef.pixels.length, outlineRef.width * outlineRef.height * 4);
  // Center of an outline cell (2, 1) -> exact HEART_INK.pencil #712443
  const outlineCell = ((1 * 16 + 8) * outlineRef.width + (2 * 16 + 8)) * 4;
  assert.deepEqual([...outlineRef.pixels.slice(outlineCell, outlineCell + 4)], [0x71, 0x24, 0x43, 255]);
  // Center of interior cell (5, 5) -> paper before fill, exact HEART_INK.fill #F25372 after fill
  const interior = ((5 * 16 + 8) * filledRef.width + (5 * 16 + 8)) * 4;
  assert.deepEqual([...outlineRef.pixels.slice(interior, interior + 4)], [255, 245, 240, 255]);
  assert.deepEqual([...filledRef.pixels.slice(interior, interior + 4)], [0xf2, 0x53, 0x72, 255]);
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
