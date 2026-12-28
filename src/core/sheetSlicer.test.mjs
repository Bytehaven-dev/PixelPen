import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { compositeFrame } from "./compositor.ts";
import { setLocale } from "./i18n.ts";
import { MAX_FRAMES, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS } from "./types.ts";
import { checkSheetSize, detectSheetGridRects, detectSmartSheetRects, sliceFramePixels, sliceSheetToDocument } from "./sheetSlicer.ts";

const fixture = new URL("../../tests/fixtures/smart-slice.json", import.meta.url);
const fixtures = statSync(fixture, { throwIfNoEntry: false })?.isFile()
  ? JSON.parse(readFileSync(fixture, "utf8")) : undefined;
const colors = fixtures?.colors ?? { ".": [0, 0, 0, 0], g: [0, 255, 0, 255], b: [0, 0, 255, 255] };
const pixels = (rows) => new Uint8ClampedArray(rows.flatMap((row) => [...row].flatMap((c) => colors[c])));
const grid = { cellW: 1, cellH: 1, offsetX: 0, offsetY: 0, spacingX: 0, spacingY: 0, skipEmpty: true };

if (!fixtures) test.skip("visual and native smart slicing · local fixtures");
for (const { name, sheet, frames } of fixtures?.cases ?? []) {
  test(`visual and native smart slicing · ${name}`, () => {
    const input = pixels(sheet);
    const w = sheet[0].length, h = sheet.length;
    const rects = detectSmartSheetRects(input, w, h);
    const doc = sliceSheetToDocument(name, input, w, h, rects, 24);
    assert.equal(doc.layers[0].opacity, 100);
    assert.equal(doc.fps, fixtures.fps);
    assert.equal(doc.frames.length, frames.length);
    for (const [i, expected] of frames.entries()) {
      assert.equal(rects[i].index, i);
      assert.equal(doc.width, expected[0].length);
      assert.equal(doc.height, expected.length);
      assert.equal(doc.frames[i].durationMs, fixtures.durationMs);
      assert.deepEqual(sliceFramePixels(input, w, rects[i], doc.width, doc.height), pixels(expected));
      assert.deepEqual(doc.celStore.get(doc.frames[i].cels[doc.layers[0].id]), pixels(expected));
      assert.deepEqual(compositeFrame(doc, i), pixels(expected));
    }
    assert.deepEqual(input, pixels(sheet));
  });
}

test("grid keeps nested pixels, offset, spacing, optional empty cells and custom frame rate", { skip: !fixtures }, () => {
  const { sheet } = fixtures.cases[0];
  const nested = pixels(sheet);
  const rects = detectSheetGridRects(nested, 9, 7, { ...grid, cellW: 7, cellH: 7 });
  const doc = sliceSheetToDocument("grid", nested, 9, 7, rects, 12);
  assert.equal(doc.frames.length, 1);
  assert.equal(doc.fps, 12);
  assert.equal(doc.frames[0].durationMs, 83);
  assert.deepEqual(compositeFrame(doc, 0), pixels(sheet.map((row) => row.slice(0, 7))));
  const spaced = pixels(["....", ".r..", "....", "...b"]);
  const options = { ...grid, offsetX: 1, offsetY: 1, spacingX: 1, spacingY: 1 };
  assert.deepEqual(detectSheetGridRects(spaced, 4, 4, options).map(({ x, y }) => [x, y]), [[1, 1], [3, 3]]);
  const all = detectSheetGridRects(spaced, 4, 4, { ...options, skipEmpty: false });
  assert.deepEqual(all.map((rect) => rect.empty), [false, true, true, false]);
});

test("512 frames fit, a 513th frame rejects both previews and direct imports without truncation", () => {
  assert.equal(MAX_FRAMES, fixtures?.frameLimit ?? 512);
  const dots = pixels(["g.".repeat(MAX_FRAMES) + "g"]);
  const atLimit = dots.subarray(0, -8);
  const width = MAX_FRAMES * 2 - 1;
  const rects = detectSmartSheetRects(atLimit, width, 1);
  const doc = sliceSheetToDocument("limit", atLimit, width, 1, rects);
  assert.equal(doc.frames.length, MAX_FRAMES);
  assert.equal(detectSheetGridRects(atLimit, width, 1, grid).length, MAX_FRAMES);
  assert.throws(() => detectSmartSheetRects(dots, width + 2, 1), /513.*512/);
  assert.throws(() => detectSheetGridRects(dots, width + 2, 1, grid), /513.*512/);
  assert.throws(() => sliceSheetToDocument("overflow", atLimit, width, 1, [...rects, rects[0]]), /513.*512/);
  try {
    setLocale("en-US");
    assert.throws(() => detectSmartSheetRects(dots, width + 2, 1), /at least 513 frames.*512/);
  } finally { setLocale("zh-CN"); }
});

test("transparent, over-wide, oversized input and over-budget aligned frames cannot create clipped projects", () => {
  const empty = pixels(["."]);
  assert.deepEqual(detectSmartSheetRects(empty, 1, 1), []);
  assert.throws(() => sliceSheetToDocument("empty", empty, 1, 1, []), /没有/);
  const wide = pixels(["b".repeat(MAX_SIDE + 1)]);
  assert.throws(() => detectSmartSheetRects(wide, MAX_SIDE + 1, 1), /1024/);
  assert.throws(() => checkSheetSize(MAX_UNIQUE_CEL_PIXELS + 1, 1), /像素/);
  // A full-width row and a full-height column make every aligned frame 1024×1024.
  const w = MAX_SIDE + 2, h = MAX_SIDE;
  const sparse = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < MAX_SIDE; i++) {
    sparse[4 * i + 3] = 255;
    sparse[4 * (i * w + w - 1) + 3] = 255;
  }
  for (let i = 0; i < 63; i++) sparse[4 * (w * 2 + i * 2) + 3] = 255;
  assert.throws(() => detectSmartSheetRects(sparse, w, h), /对齐/);
});
