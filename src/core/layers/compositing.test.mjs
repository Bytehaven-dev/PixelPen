import assert from "node:assert/strict";
import { test } from "node:test";
import "../drawing/testSetup.mjs";
import { outline, pixels, project, raster, values } from "./projectFixture.mjs";

const {
  applyLayerLiveFx, compositeFrame, compositeFrameRegion, compositeFrameViewport, prepareStrokeComposite,
} = await import("../compositor.ts");
const { updateLayer } = await import("./index.ts");
const { TILE_FLIP_H, TILE_FLIP_V, TILE_ROT_90 } = await import("../types.ts");

test("clips share the original effective matte across a chain and respect hidden and parent boundaries", () => {
  const layers = [
    raster("orphan", { clippingMask: true }),
    raster("base", { opacity: 50 }),
    raster("red", { clippingMask: true }),
    raster("green", { clippingMask: true }),
    raster("group", { kind: "group" }),
    raster("nestedOrphan", { parentId: "group", clippingMask: true }),
  ];
  const cels = { orphan: "red", base: "base", red: "red", green: "green", nestedOrphan: "red" };
  const doc = project(layers, [cels], {
    base: [40, 100, 150, 128, 0, 0, 0, 0],
    red: [200, 0, 0, 255, 200, 0, 0, 255],
    green: [0, 200, 0, 128, 0, 200, 0, 128],
  }, { width: 2 });
  const expected = [99, 82, 48, 130, 0, 0, 0, 0];
  assert.deepEqual(values(compositeFrame(doc, 0)), expected);
  assert.deepEqual(values(compositeFrame(doc, 0, { rootLayerId: "base" })), expected);
  assert.deepEqual(values(compositeFrame(doc, 0, { rootLayerId: "red" })), Array(8).fill(0));
  assert.deepEqual(values(compositeFrame(updateLayer(doc, "base", { visible: false }), 0)), Array(8).fill(0));

  const partial = updateLayer(doc, "red", { visible: false });
  assert.notDeepEqual(values(compositeFrame(partial, 0)), expected);
  assert.ok(compositeFrame(partial, 0)[3] > 64);
  const withoutBase = { ...doc, frames: [{ ...doc.frames[0], cels: { ...cels, base: undefined } }] };
  delete withoutBase.frames[0].cels.base;
  assert.deepEqual(values(compositeFrame(withoutBase, 0)), Array(8).fill(0));
});

test("tilemap transformation flags are composable and a rectangular rotated tile stays in its cell", () => {
  const trans = [0, TILE_FLIP_H, TILE_FLIP_V, TILE_FLIP_H | TILE_FLIP_V];
  const doc = project([raster("map", { kind: "tilemap", tilesetId: "stone" })], [{ map: "map" }], {}, {
    width: 8, height: 4,
    tilesets: [{ id: "stone", tileW: 2, tileH: 2, tiles: [{ index: 1, celId: "tile" }] }],
    tilemapStore: new Map([["map", Uint32Array.from([...trans, ...trans.map((flag) => flag | TILE_ROT_90)], (flag) => flag | 1)]]),
    tilePixelStore: new Map([["tile", pixels(1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255, 4, 0, 0, 255)]]),
  });
  const reds = (frame) => values(frame).filter((_, index) => index % 4 === 0);
  assert.deepEqual(reds(compositeFrame(doc, 0)), [
    1, 2, 2, 1, 3, 4, 4, 3, 3, 4, 4, 3, 1, 2, 2, 1,
    3, 1, 4, 2, 1, 3, 2, 4, 4, 2, 3, 1, 2, 4, 1, 3,
  ]);
  const rectangle = {
    ...doc, width: 3, height: 2,
    tilesets: [{ ...doc.tilesets[0], tileW: 3 }],
    tilemapStore: new Map([["map", Uint32Array.of(TILE_ROT_90 | 1)]]),
    tilePixelStore: new Map([["tile", pixels(1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255,
      4, 0, 0, 255, 5, 0, 0, 255, 6, 0, 0, 255)]]),
  };
  assert.deepEqual(reds(compositeFrame(rectangle, 0)), [4, 1, 0, 5, 2, 0]);
  assert.deepEqual(reds(compositeFrameViewport(doc, 0, {}, { x: 1, y: 1, w: 4, h: 2 })), [4, 4, 3, 1, 1, 4, 2, 1]);
});

test("a viewport can composite the far edge of a 256 by 256 cell indexed map", () => {
  const cells = new Uint32Array(256 * 256);
  cells[cells.length - 1] = 1;
  const tile = new Uint8ClampedArray(16 * 16 * 4);
  tile.set([21, 43, 65, 255], tile.length - 4);
  const doc = project([raster("map", { kind: "tilemap", tilesetId: "stone" })], [{ map: "big" }], {}, {
    width: 4096, height: 4096,
    tilesets: [{ id: "stone", tileW: 16, tileH: 16, tiles: [{ index: 1, celId: "tile" }] }],
    tilemapStore: new Map([["big", cells]]),
    tilePixelStore: new Map([["tile", tile]]),
  });
  assert.deepEqual(values(compositeFrameViewport(doc, 0, {}, { x: 4094, y: 4095, w: 4, h: 1 })),
    [0, 0, 0, 0, 21, 43, 65, 255]);
});

test("Live FX honor stack order, alpha, neighbor connectivity, and non-destructive editing", () => {
  const input = { width: 3, height: 1, pixels: pixels(160, 80, 40, 128, 0, 0, 0, 0, 40, 160, 80, 255) };
  const adaptive = outline({ mode: "selOut" });
  assert.deepEqual(values(applyLayerLiveFx(input, [adaptive]).pixels.slice(4, 8)), [63, 75, 65, 255]);
  const source = { width: 3, height: 1, pixels: pixels(200, 100, 40, 128, 0, 0, 0, 0, 9, 8, 7, 0) };
  const fx = [
    { id: "shadow", kind: "dropShadow", enabled: true, offsetX: 1, offsetY: 0, color: "#20202080", opacity: 50 },
    { id: "skip", kind: "colorOverlay", enabled: false, color: "#00FF00", opacity: 100 },
    { id: "tint", kind: "colorOverlay", enabled: true, color: "#FFFFFF", opacity: 25 },
  ];
  assert.deepEqual(values(applyLayerLiveFx(source, fx).pixels), [214, 139, 94, 128, 88, 88, 88, 32, 0, 0, 0, 0]);
  assert.deepEqual(values(source.pixels), [200, 100, 40, 128, 0, 0, 0, 0, 9, 8, 7, 0]);
  assert.notDeepEqual(applyLayerLiveFx(source, fx).pixels, applyLayerLiveFx(source, [...fx].reverse()).pixels);

  const point = { width: 5, height: 5, pixels: new Uint8ClampedArray(5 * 5 * 4) };
  point.pixels.set([100, 200, 80, 128], (2 * 5 + 2) * 4);
  assert.equal(applyLayerLiveFx(point, [outline({ thickness: 2, color: "#00000080" })]).pixels[3], 0);
  assert.equal(applyLayerLiveFx(point, [outline({ thickness: 2, connectivity: 8, color: "#00000080" })]).pixels[3], 64);
  const inner = applyLayerLiveFx(point, [outline({ inner: true, color: "#00000080" })]);
  assert.deepEqual(values(inner.pixels.slice(48, 52)), [50, 100, 40, 128]);
});

test("group Live FX see the joined child silhouette", () => {
  const layers = [raster("group", { kind: "group", liveFx: [outline({ inner: true })] }),
    raster("left", { parentId: "group" }), raster("right", { parentId: "group" })];
  // A filled 3 by 3 silhouette, split between the left and right children.
  const shape = project(layers, [{ left: "left", right: "right" }], {
    left: Array(36).fill(0), right: Array(36).fill(0),
  }, { width: 3, height: 3 });
  for (let i = 0; i < 9; i++) {
    shape.celStore.get(i % 3 === 0 ? "left" : "right").set([20, 40, 60, 255], i * 4);
  }
  const frame = compositeFrame(shape, 0);
  assert.deepEqual(values(frame.slice(16, 20)), [20, 40, 60, 255]);
  assert.deepEqual(values(frame.slice(12, 16)), [0, 0, 0, 255]);
});

test("dirty regions and viewports match full compositing with nested FX, clipping, and reference offsets", () => {
  const width = 29;
  const height = 21;
  const blank = new Uint8ClampedArray(width * height * 4);
  const point = (12 * width + 11) * 4;
  const input = blank.slice();
  input.set([20, 80, 140, 192], point);
  input.set([150, 40, 70, 255], point + width * 4);
  const guide = { path: "guide.png", x: 8.4, y: 11.6, scale: 3.25, opacity: 74 };
  const groupFx = [{ id: "s", kind: "dropShadow", enabled: true, offsetX: 3, offsetY: -2, color: "#573813", opacity: 63 }];
  const layers = [
    raster("guide", { kind: "reference", refImage: guide }),
    raster("group", { kind: "group", liveFx: groupFx }),
    raster("base", { parentId: "group", liveFx: [outline({ thickness: 2, connectivity: 8 })] }),
    raster("shine", { parentId: "group", clippingMask: true, blendMode: "colorDodge" }),
  ];
  const doc = project(layers, [{ base: "paint", shine: "paint" }], {}, { width, height, celStore: new Map([["paint", input]]) });
  const referenceImages = new Map([["guide.png", { width: 1, height: 1, pixels: pixels(133, 88, 8, 255) }]]);
  const previous = compositeFrame(doc, 0, { referenceImages });
  const edited = input.slice();
  edited.set([220, 140, 80, 160], point);
  const next = { ...doc, celStore: new Map([["paint", edited]]) };
  const options = { referenceImages };
  const full = compositeFrame(next, 0, options);
  assert.deepEqual(compositeFrameRegion(next, 0, options, { x: 11, y: 12, w: 1, h: 1 }, previous), full);
  assert.notDeepEqual(previous, full);
  const rect = { x: 10, y: 7, w: 6, h: 8 };
  const crop = Buffer.concat(Array.from({ length: rect.h }, (_, row) => {
    const from = ((rect.y + row) * width + rect.x) * 4;
    return Buffer.from(full.slice(from, from + rect.w * 4));
  }));
  assert.deepEqual(Buffer.from(compositeFrameViewport(next, 0, options, rect)), crop);
  assert.strictEqual(compositeFrameRegion(next, 0, options, { x: -4, y: 0, w: 2, h: 2 }, previous), previous);
});

function strokePixels(width, height, at, color = [223, 61, 199, 255], from) {
  const output = from?.slice() ?? new Uint8ClampedArray(width * height * 4);
  for (const [x, y] of at) output.set(color, (y * width + x) * 4);
  return output;
}

test("draw cache keeps the original clip matte and small bands for a long diagonal", () => {
  const width = 144;
  const height = 141;
  const fill = (color) => Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => color[i % 4]);
  const layers = [
    raster("lower", { liveFx: [{ id: "far", kind: "dropShadow", enabled: true, opacity: 80, offsetX: 16, offsetY: 16, color: "#000000" }] }),
    raster("base", { blendMode: "multiply", opacity: 65 }),
    raster("clip_one", { clippingMask: true, opacity: 60 }),
    raster("drawing", { clippingMask: true, blendMode: "color", opacity: 90 }),
    raster("above", { blendMode: "colorDodge", opacity: 70 }),
  ];
  const frameCels = { lower: "lower", base: "base", clip_one: "one", drawing: "target", above: "above" };
  const celStore = new Map([
    ["lower", fill([190, 200, 44, 255])], ["base", fill([51, 91, 31, 148])],
    ["one", fill([44, 76, 31, 150])], ["target", fill([48, 180, 21, 128])], ["above", fill([81, 40, 60, 90])],
  ]);
  const doc = project(layers, [frameCels, frameCels], {}, { width, height, celStore });
  const cache = prepareStrokeComposite(doc, 0, "drawing", { forExport: true });
  const base = cache.base;
  const diagonal = Array.from({ length: 137 }, (_, i) => [i + 3, i + 1]);
  const edit = strokePixels(width, height, diagonal, undefined, base.source);
  const sourceDirty = { x: 3, y: 1, w: 137, h: 137 };
  const preview = cache.render(edit, base, sourceDirty);
  const committed = { ...doc, celStore: new Map(celStore).set("target", edit.slice()) };
  assert.deepEqual(preview.pixels, compositeFrame(committed, 0));
  assert.deepEqual(base.pixels, compositeFrame(doc, 0));
  assert.ok(preview.regions.length > 1);
  assert.ok(preview.regions.reduce((total, rect) => total + rect.w * rect.h, 0) < width * height / 3);
  // An unrelated shadow below the clipping chain never expands the dirty output.
  assert.deepEqual(preview.regions[0], { x: 3, y: 1, w: 32, h: 32 });

  const rebased = cache.rebase(committed, preview);
  assert.ok(rebased);
  assert.strictEqual(rebased.base.pixels, preview.pixels);
  assert.strictEqual(rebased.base.source, committed.celStore.get("target"));
  assert.deepEqual(rebased.base.regions, []);
  const next = strokePixels(width, height, [[139, 0]], [255, 10, 50, 0], edit);
  assert.deepEqual(rebased.render(next).pixels, compositeFrame({ ...committed, celStore: new Map(celStore).set("target", next) }, 0));
  const unrelatedChange = { ...committed, celStore: new Map(committed.celStore).set("base", fill([80, 91, 31, 148])) };
  assert.equal(cache.rebase(unrelatedChange, preview), null);
});

test("draw cache updates linked raster aliases and stacked group FX across band edges", () => {
  const width = 68;
  const height = 67;
  const shadow = { id: "shadow", kind: "dropShadow", enabled: true, opacity: 73, offsetX: 4, offsetY: -3, color: "#22446680" };
  const layers = [
    raster("backdrop"),
    raster("group", { kind: "group", blendMode: "softLight", liveFx: [shadow] }),
    raster("drawing", { parentId: "group", liveFx: [outline({ mode: "selOut", thickness: 2, connectivity: 8 })] }),
    raster("also_drawing", { blendMode: "luminosity", opacity: 26 }),
  ];
  const celStore = new Map([
    ["back", strokePixels(width, height, [[20, 20]], [19, 10, 230, 224])],
    ["linked", strokePixels(width, height, [[8, 31], [14, 34]], [119, 83, 19, 166])],
  ]);
  const doc = project(layers, [{ backdrop: "back", drawing: "linked", also_drawing: "linked" }], {}, { width, height, celStore });
  const paint = prepareStrokeComposite(doc, 0, "drawing");
  const changed = strokePixels(width, height, [[8, 31], [14, 34], [22, 64]], [143, 21, 94, 220], paint.base.source);
  const result = paint.render(changed);
  assert.deepEqual(result.pixels, compositeFrame({ ...doc, celStore: new Map(celStore).set("linked", changed) }, 0));
  const cleared = paint.render(null, result);
  const without = { ...doc, frames: [{ ...doc.frames[0], cels: { backdrop: "back" } }] };
  assert.deepEqual(cleared.pixels, compositeFrame(without, 0));
  const restored = paint.render(paint.base.source, cleared);
  assert.deepEqual(restored.pixels, paint.base.pixels);
});

test("draw cache replays cached upper group effects with the edited backdrop", () => {
  const width = 41;
  const height = 35;
  const groupFx = { id: "s", kind: "dropShadow", enabled: true, offsetX: -5, offsetY: 4, opacity: 85, color: "#2B77D0" };
  const layers = [
    raster("drawing", { opacity: 86 }),
    raster("upper", { kind: "group", blendMode: "colorBurn", opacity: 73, liveFx: [groupFx] }),
    raster("part", { parentId: "upper", liveFx: [outline({ thickness: 2, color: "#FF22AA" })] }),
  ];
  const celStore = new Map([
    ["drawing", strokePixels(width, height, [[10, 18], [13, 20], [23, 19]], [80, 168, 95, 228])],
    ["part", strokePixels(width, height, [[14, 16], [21, 15]], [159, 77, 235, 199])],
  ]);
  const doc = project(layers, [{ drawing: "drawing", part: "part" }], {}, { width, height, celStore });
  const cache = prepareStrokeComposite(doc, 0, "drawing");
  const draft = strokePixels(width, height, [[13, 20], [16, 19]], [140, 30, 50, 180], cache.base.source);
  const result = cache.render(draft);
  assert.deepEqual(result.regions, [{ x: 13, y: 19, w: 4, h: 2 }]);
  const expected = { ...doc, celStore: new Map(celStore).set("drawing", draft) };
  assert.deepEqual(result.pixels, compositeFrame(expected, 0));
});

test("draw cache promotes a new Cel and reveals the backdrop after erasing an opaque layer", () => {
  const width = 2;
  const height = 1;
  const doc = project([raster("under"), raster("opaque"), raster("drawing", { clippingMask: true })], [
    { under: "lower", opaque: "base" },
  ], {
    lower: [25, 100, 24, 255, 5, 65, 23, 255],
    base: [13, 41, 70, 255, 13, 41, 70, 255],
  }, { width, height });
  const cache = prepareStrokeComposite(doc, 0, "drawing");
  const first = cache.render(pixels(225, 124, 0, 255, 0, 0, 0, 0));
  const created = {
    ...doc, frames: [{ ...doc.frames[0], cels: { ...doc.frames[0].cels, drawing: "fresh" } }],
    celStore: new Map(doc.celStore).set("fresh", first.source.slice()),
  };
  assert.deepEqual(first.pixels, compositeFrame(created, 0));
  const rebased = cache.rebase(created, first);
  assert.ok(rebased);
  assert.deepEqual(rebased.render(null).pixels, cache.base.pixels);

  const eraseBase = prepareStrokeComposite(doc, 0, "opaque");
  const erased = eraseBase.render(null);
  assert.deepEqual(values(erased.pixels), [25, 100, 24, 255, 5, 65, 23, 255]);
  const mismatch = { ...created, celStore: new Map(created.celStore).set("fresh", new Uint8ClampedArray(8)) };
  assert.equal(cache.rebase(mismatch, first), null);
});
