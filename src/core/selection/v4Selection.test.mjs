import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeProjectPacket, encodeProjectPacket } from "../bridge.ts";
import { captureCustomBrush, stampCustomBrush } from "../drawing/customBrush.ts";
import { blue, green, image, maskGrid, point, rect, red, rgba, transparent } from "../drawing/testSetup.mjs";
import { removeIsolatedPixels } from "../fx/cleanup.ts";
import { HistoryStack } from "../history.ts";
import { defaultMetadata, defaultTileConfig } from "../types.ts";
import { batchTransformCels } from "./batchTransform.ts";
import { createSelectionMask, emptySelection, rectangleSelection } from "./mask.ts";
import { borderSelection, contractSelection, expandSelection, strokeSelection } from "./modify.ts";
import { commitFloating, createFloatingSelection, extractFloating, skewFloating } from "./transform.ts";

const area = (selection) => selection.mask.reduce((size, value) => size + Number(Boolean(value)), 0);
const blank = (w, h) => new Uint8ClampedArray(w * h * 4);

test("selection expansion kernels, erosion and inner borders have exact mask areas", () => {
  const pixel = rectangleSelection(rect(0, 0, 1, 1), 7, 7);
  assert.equal(area(expandSelection(pixel, 3, "square")), 49);
  assert.equal(area(expandSelection(pixel, 3, "circle")), 29);
  assert.equal(area(expandSelection(pixel, 3, "diamond")), 25);
  assert.deepEqual(expandSelection(pixel, 2, "circle").bounds, rect(-2, -2, 5, 5));
  assert.deepEqual(maskGrid(expandSelection(pixel, 2, "circle").mask, 5), ["00100", "01110", "11111", "01110", "00100"]);

  const square = rectangleSelection(rect(1, 2, 5, 5), 8, 8);
  const inner = contractSelection(square, 1);
  assert.deepEqual(inner.bounds, rect(2, 3, 3, 3));
  assert.equal(area(inner), 9);
  assert.equal(area(borderSelection(square, 1)), 16);
  assert.equal(area(borderSelection(square, 2)), 24);
  assert.deepEqual(contractSelection(square, 3), emptySelection());
  assert.equal(expandSelection(null, 3), null);
  assert.deepEqual(borderSelection(emptySelection(), 1), emptySelection());

  const bytes = new Uint8Array(25).fill(1);
  bytes[12] = 0;
  const withHole = createSelectionMask(rect(1, 2, 5, 5), bytes);
  assert.equal(area(expandSelection(withHole, 1)), 49);
  assert.equal(area(contractSelection(withHole, 1)), 0);
  assert.equal(area(borderSelection(withHole, 1)), 24);
});

test("inside, centered and outside selection strokes respect thickness and clip canvas edges", () => {
  const width = 7;
  const source = blank(width, width);
  const selection = rectangleSelection(rect(2, 2, 3, 3), width, width);
  const stroke = (placement, thickness) => strokeSelection(source, width, width, selection, red, thickness, placement);
  const count = ({ pixels }) => pixels.filter((v, i) => i % 4 === 3 && v).length;
  assert.equal(count(stroke("inside", 1)), 8);
  assert.equal(count(stroke("outside", 1)), 16);
  assert.equal(count(stroke("center", 2)), 24);
  assert.deepEqual(stroke("center", 1), stroke("inside", 1));
  assert.deepEqual(stroke("outside", 1).dirty, rect(1, 1, 5, 5));
  const corner = rectangleSelection(rect(0, 0, 2, 2), width, width);
  const result = strokeSelection(source, width, width, corner, green, 1, "outside");
  assert.equal(count(result), 5);
  assert.deepEqual(result.dirty, rect(0, 0, 3, 3));
  assert.equal(strokeSelection(source, width, width, null, red, 1, "outside").pixels, source);
});

test("nearest horizontal and vertical shear preserve the RGBA and coverage planes about the pivot", () => {
  const pixels = image(["rrr", "ggg", "bbb"]);
  const source = createFloatingSelection(pixels, 3, 3, point(0, 0));
  const horizontal = skewFloating(source, 1, 0, "nearest");
  assert.deepEqual(horizontal.bounds, rect(-1, 0, 5, 3));
  assert.deepEqual(horizontal.pivot, source.pivot);
  assert.deepEqual(horizontal.pixels, image(["rrr..", ".ggg.", "..bbb"]));
  assert.deepEqual(maskGrid(horizontal.mask, 5), ["11100", "01110", "00111"]);
  const restored = skewFloating(horizontal, -1, 0, "nearest");
  assert.deepEqual(commitFloating(blank(3, 3), 3, 3, restored).pixels, pixels);

  const vertical = skewFloating(source, 0, -1, "nearest");
  assert.deepEqual(vertical.bounds, rect(0, -1, 3, 5));
  assert.deepEqual(vertical.pixels, image(["..r", ".rg", "rgb", "gb.", "b.."]));
  assert.deepEqual(skewFloating(source, 0, 0, "rotsprite"), source);
  assert.throws(() => skewFloating(source, Infinity, 0), RangeError);
});

test("RotSprite shear uses the palette and mask safely even when committed partly off canvas", () => {
  const pixels = image(["rrg", "r.b", "gbb"]);
  const mask = createSelectionMask(rect(0, 0, 3, 3), Uint8Array.from([1, 1, 1, 1, 0, 1, 1, 1, 1]));
  const layer = extractFloating(pixels, 3, 3, mask);
  const source = { ...layer, bounds: { ...layer.bounds, x: -2, y: -1 }, pivot: point(-0.5, 0.5) };
  const palette = new Set([red, green, blue, transparent].map((color) => color.join()));
  for (const method of ["nearest", "rotsprite"]) {
    const sheared = skewFloating(source, 1.25, -0.85, method);
    assert.deepEqual(sheared.pivot, source.pivot);
    assert.equal(sheared.pixels.length, sheared.bounds.w * sheared.bounds.h * 4);
    assert.equal(sheared.mask.length * 4, sheared.pixels.length);
    assert.ok(sheared.mask.some(Boolean));
    for (let index = 0; index < sheared.mask.length; index++) {
      const color = rgba(sheared.pixels, index);
      assert.ok(sheared.mask[index] ? palette.has(color.join()) : color[3] === 0);
    }
    const commit = commitFloating(blank(3, 3), 3, 3, sheared);
    assert.equal(commit.pixels.length, 36);
    assert.ok(!commit.dirty || (commit.dirty.x >= 0 && commit.dirty.y >= 0 &&
      commit.dirty.x + commit.dirty.w <= 3 && commit.dirty.y + commit.dirty.h <= 3));
  }
});

function layer(id, options = {}) {
  return { id, name: id, kind: "raster", visible: true, blendMode: "normal", opacity: 100,
    parentId: null, locked: false, alphaLock: false, ...options };
}

function document(width, height, frames, layers, celStore) {
  return {
    format: "pixel-pen", version: 1, name: "Batch test", width, height, fps: 8,
    activeFrame: 0, activeLayer: 0, palette: [], paletteVariants: [], exportProfiles: [], tags: [],
    metadata: defaultMetadata(), tileConfig: defaultTileConfig(), normalMap: { enabled: false, cels: {} },
    layers, frames: frames.map((cels, i) => ({ id: "f" + i, cels, durationMs: 125, events: [] })),
    celStore: new Map(celStore), tilemapStore: new Map(), tilePixelStore: new Map(),
  };
}

test("batch transforms three linked frames once, preserves CelIds and can use one history step", () => {
  const source = image(["r..."]);
  const doc = document(4, 1, [{ ink: "linked" }, { ink: "linked" }, { ink: "linked" }], [layer("ink")],
    [["linked", source]]);
  const selection = { kind: "selection", frameIds: ["f0", "f1", "f2"], layerIds: ["ink"] };
  const { doc: moved, changedCelIds } = batchTransformCels(doc, selection, { kind: "translate", dx: 1, dy: 0 });
  assert.deepEqual(changedCelIds, ["linked"]);
  assert.deepEqual(moved.celStore.get("linked"), image([".r.."]));
  assert.equal(moved.frames, doc.frames);
  assert.deepEqual(moved.frames.map(({ cels }) => cels.ink), ["linked", "linked", "linked"]);
  assert.equal(doc.celStore.get("linked"), source);
  assert.deepEqual(source, image(["r..."]));

  const pick = (value) => new Map(changedCelIds.map((id) => [id, value.celStore.get(id)]));
  const changed = new HistoryStack().execute(doc, { kind: "docPatch",
    before: { celStore: pick(doc) }, after: { celStore: pick(moved) },
  });
  assert.equal(changed.history.undoDepth, 1);
  assert.deepEqual(changed.doc, moved);
  assert.deepEqual(changed.history.undo(changed.doc).doc, doc);
  assert.deepEqual(batchTransformCels(doc, selection, { kind: "translate", dx: 0, dy: 0 }), {
    doc, changedCelIds: [],
  });
});

test("batch selection chooses raster addresses and visible editable layers, with in-place rotation or wrapping", () => {
  const doc = document(3, 2, [
    { ink: "ink1", hidden: "hid1", locked: "lck1", tile: "tm1", child: "ch1" },
    { hidden: "hid2", ink: "ink2" },
  ], [layer("ink"), layer("hidden", { visible: false }), layer("locked", { locked: true }),
    layer("tile", { kind: "tilemap" }), layer("group", { kind: "group", visible: false }),
    layer("child", { parentId: "group" })], [
    ["ink1", image(["rgb", "..."])], ["ink2", image(["r..", "..."])],
    ["hid1", image(["g..", "..."])], ["hid2", image(["..b", "..."])],
    ["lck1", image(["g..", "..."])], ["ch1", image(["r..", "..."])],
  ]);
  const flipped = batchTransformCels(doc, { kind: "visibleLayers" }, { kind: "flip", axis: "horizontal" });
  assert.deepEqual(flipped.changedCelIds, ["ink1", "ink2"]);
  assert.deepEqual(flipped.doc.celStore.get("ink1"), image(["bgr", "..."]));
  assert.equal(flipped.doc.celStore.get("hid1"), doc.celStore.get("hid1"));
  const cells = { kind: "cells", cells: [
    { frameId: "f0", layerId: "ink" }, { frameId: "f0", layerId: "ink" }, { frameId: "f0", layerId: "tile" },
  ] };
  const rotated = batchTransformCels(doc, cells, { kind: "rotate", turns: 1 });
  assert.deepEqual(rotated.changedCelIds, ["ink1"]);
  assert.deepEqual(rotated.doc.celStore.get("ink1"), image([".g.", ".b."]));
  const wrapped = batchTransformCels(doc, cells, { kind: "translate", dx: -1, dy: -1, wrapX: true, wrapY: true });
  assert.deepEqual(wrapped.doc.celStore.get("ink1"), image(["...", "gbr"]));
  const noWrapY = batchTransformCels(doc, cells, { kind: "translate", dx: -1, dy: -1, wrapX: true });
  assert.deepEqual(noWrapY.doc.celStore.get("ink1"), blank(3, 2));
  const active = batchTransformCels(doc, { kind: "activeLayer" }, { kind: "fx", apply: removeIsolatedPixels });
  assert.deepEqual(active.changedCelIds, ["ink2"]);
  assert.deepEqual(active.doc.celStore.get("ink2"), blank(3, 2));
});

test("a captured custom brush survives PXP1 with its own dimensions and stays independent of a batch cel transform", () => {
  const source = image([".rg."]);
  const doc = document(4, 1, [{ ink: "raster" }], [layer("ink")], [["raster", source]]);
  const captured = captureCustomBrush(source, 4, 1, null);
  const slot = { id: "brush1", name: "Brush", w: captured.w, h: captured.h, celId: "brush",
    tintMode: "original", spacing: 2 };
  doc.customBrushes = [slot];
  doc.celStore.set(slot.celId, captured.pixels);
  const { doc: loaded } = decodeProjectPacket(encodeProjectPacket(doc));
  const { doc: changed, changedCelIds } = batchTransformCels(loaded, { kind: "activeLayer" }, { kind: "translate", dx: 1, dy: 0 });
  assert.deepEqual(changedCelIds, ["raster"]);
  assert.deepEqual(changed.customBrushes, [slot]);
  const brush = { ...slot, pixels: changed.celStore.get(slot.celId) };
  assert.equal(brush.pixels, loaded.celStore.get(slot.celId));
  assert.deepEqual(stampCustomBrush(blank(4, 1), 4, 1, [point(0, 0), point(2, 0)], brush, slot).pixels,
    image(["rgrg"]));
});
