import test from "node:test";
import assert from "node:assert/strict";
import { image } from "./drawing/testSetup.mjs";
import { canvasBrushes, canvasSizeError, frameContentBounds, croppedFrameCount, reframeOffset, TEMPLATE_SIZE } from "./canvasSize.ts";
import { projectPixelCount } from "./projectBudget.ts";
import { gridRemainder, sliceSheetToDocument } from "./sheetSlicer.ts";
import { referencedCelIds } from "./types.ts";
import { createAutoTileTemplate } from "./tiles/autotile.ts";

test("canvas size rejects invalid drafts and distinguishes unique Cel overflow", () => {
  for (const value of [0, -1, 2.5, NaN, Infinity, 1025]) {
    assert.match(canvasSizeError(value, 4), /1024/);
    assert.match(canvasSizeError(4, value), /1024/);
  }
  assert.equal(canvasSizeError(1024, 1024, 64), "");
  assert.match(canvasSizeError(1024, 1024, 65), /65.*Cel/i);
  const { doc } = createAutoTileTemplate("blob47", 16);
  assert.deepEqual(TEMPLATE_SIZE.autotile, [doc.width, doc.height]);
});

test("resizing detaches a shared brush stamp once and preserves the original linked pixels", () => {
  const doc = sliceSheetToDocument("stamp", image(["rg"]), 2, 1, [{ index: 0, x: 0, y: 0, w: 2, h: 1 }]);
  const [celId] = referencedCelIds(doc);
  doc.customBrushes = ["a", "b"].map(id => ({ id, celId, w: 2, h: 1, name: id, spacing: 1, tintMode: "original" }));
  const resized = { ...doc, width: 3 };
  assert.throws(() => projectPixelCount(resized), /尺寸不一致|inconsistent dimensions/);
  const brushes = canvasBrushes(doc);
  assert.notEqual(brushes[0].celId, celId);
  assert.equal(brushes[0].celId, brushes[1].celId);
  assert.equal(projectPixelCount({ ...resized, customBrushes: brushes }), 3 + 2);
  assert.equal(canvasSizeError(3, 1, doc), "");
  assert.deepEqual(doc.customBrushes.map(brush => brush.celId), [celId, celId]);
});

test("count affected frames once each, including hidden linked layers and material pixels, ignoring empty and unreferenced pixels", () => {
  const sheet = image(["r...r..........."]);
  const cells = [0, 4, 8, 12].map((x, index) => ({ index, x, y: 0, w: 4, h: 1, empty: x >= 8 }));
  const doc = sliceSheetToDocument("frames", sheet, 16, 1, cells);
  doc.layers[0].locked = true;
  doc.layers[0].visible = false;
  doc.frames[1].cels = doc.frames[0].cels;
  doc.materialMaps.cels.emission[doc.frames[2].id] = "glow";
  doc.celStore.set("glow", image(["...g"]));
  doc.celStore.set("unused", image(["bbbb"]));
  assert.equal(referencedCelIds(doc).length, 2);
  const bounds = frameContentBounds(doc);
  // A centered odd crop removes the last column, matching truncation toward zero in the write.
  for (const [anchor, width, expected] of [[0, 3, 1], [1, 3, 1], [2, 3, 2], [1, 2, 3], [0, 5, 0]]) {
    const offset = reframeOffset(doc, width, 1, { x: anchor, y: 1 });
    assert.equal(croppedFrameCount(bounds, width, 1, offset), expected);
  }
});

test("incomplete grid cells ignore transparent tails, leading padding and inter-cell spacing on both axes", () => {
  const options = { cellW: 2, cellH: 2, offsetX: 1, offsetY: 1, spacingX: 1, spacingY: 1 };
  const pixels = image(["bbbbb", "brrb.", "brrb.", "bbbbb", "b..b."]);
  assert.deepEqual(gridRemainder(pixels, 5, 5, options), { right: 0, bottom: 0 });
  pixels[(1 * 5 + 4) * 4 + 3] = 1;
  assert.deepEqual(gridRemainder(pixels, 5, 5, options), { right: 1, bottom: 0 });
  pixels[(4 * 5 + 2) * 4 + 3] = 255;
  assert.deepEqual(gridRemainder(pixels, 5, 5, options), { right: 1, bottom: 1 });
  assert.deepEqual(gridRemainder(image(["rrrr"]), 4, 1,
    { ...options, offsetX: 0, offsetY: 0, cellH: 1, spacingX: 2 }), { right: 0, bottom: 0 });
});
