import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Use Node's built-in TS stripping with the extensionless source imports used by Vite.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromTypeScript = context.parentURL?.endsWith(".ts");
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    return nextResolve(fromTypeScript && relative && !extname(specifier) ? specifier + ".ts" : specifier, context);
  },
});

const {
  applyLayerLiveFx, blendPixel, blendPixels, compositeFrame, compositeFrameRegion, compositeFrameViewport,
  prepareStrokeComposite,
} = await import("../compositor.ts");
const {
  addGroup, addLayer, addReferenceLayer, countHiddenArtLayers, duplicateLayer, flattenAll, groupLayersByParent, isLayerEffectivelyLocked,
  isLayerEffectivelyVisible, mergeDown, mergeVisible, placeReferenceLayer, removeLayer,
  reorderLayer, toggleSolo, updateLayer, updateReferenceLayer, applyOutfitPreset, captureOutfitPreset,
  randomizeOutfit, removeOutfitPreset, selectSlotItem, setGroupMode, toggleClippingMask,
} = await import("./index.ts");
const { TILE_FLIP_H, TILE_FLIP_V, TILE_ROT_90, defaultMetadata, defaultTileConfig } = await import("../types.ts");
const {
  createPaletteStrip, parseGpl, parseHex, parsePal, parsePaletteStrip, serializeGpl, serializeHex, serializePal,
} = await import("../palette/formats.ts");
const {
  addPaletteColor, extractPalette, extractPaletteFromPixels, liveRecolor, removePaletteColor,
  removeUnusedColors, reorderPaletteColor, setPaletteColor, sortPalette,
} = await import("../palette/ops.ts");
const { buildPaletteSwap, generateShaderLut, removePaletteVariant, upsertPaletteVariant } = await import("../palette/swap.ts");
const { PALETTE_PRESETS } = await import("../palette/presets.ts");
const { generateHueShiftedRamp } = await import("../palette/harmony.ts");
const { pushRecentColor } = await import("../palette/recent.ts");
const { HistoryStack } = await import("../history.ts");

const fixtureDir = new URL("../../../tests/fixtures/", import.meta.url);
function readFixture(name) {
  const file = new URL(name, fixtureDir);
  return statSync(file, { throwIfNoEntry: false })?.isFile() ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}
const fixtures = readFixture("blend-fixtures.json");
const v4 = readFixture("blend-v4-fixtures.json");
const fixtureTest = fixtures === undefined ? test.skip : test;
const v4Test = v4 === undefined ? test.skip : test;
const modes = ["normal", "multiply", "screen", "overlay", "add", "darken", "lighten", "softLight"];
const allModes = [...modes, "colorDodge", "colorBurn", "color", "luminosity"];
const pixels = (...bytes) => Uint8ClampedArray.from(bytes);
const values = (buffer) => Array.from(buffer);
const raster = (id, fields = {}) => ({
  id, name: id, kind: "raster", parentId: null, visible: true, opacity: 100,
  locked: false, alphaLock: false, blendMode: "normal", ...fields,
});
const fixtureDoc = () => ({
  ...structuredClone(fixtures.scene.manifest),
  celStore: new Map(Object.entries(fixtures.scene.celStore).map(([id, bytes]) => [id, pixels(...bytes)])),
});
function project(layers, keys, buffers, details = {}) {
  return {
    width: 1, height: 1, layers, activeLayer: 0, activeFrame: 0, fps: 8,
    tags: [], tilesets: [], tilemapStore: new Map(), tilePixelStore: new Map(),
    metadata: defaultMetadata(), tileConfig: defaultTileConfig(),
    normalMap: { enabled: false, cels: {} }, exportProfiles: [],
    frames: keys.map((cels, index) => ({ id: `frame_${index}`, durationMs: 125, cels, events: [] })),
    celStore: new Map(Object.entries(buffers).map(([id, bytes]) => [id, pixels(...bytes)])),
    palette: [], paletteVariants: [], ...details,
  };
}
const selected = (doc) => doc.layers[doc.activeLayer];
const flags = (doc) => doc.layers.map(({ visible }) => visible);
const v4Doc = () => ({
  ...structuredClone(v4.scene.manifest),
  celStore: new Map(Object.entries(v4.scene.celStore).map(([id, bytes]) => [id, pixels(...bytes)])),
  tilemapStore: new Map(Object.entries(v4.scene.tilemapStore).map(([id, cells]) => [id, Uint32Array.from(cells)])),
  tilePixelStore: new Map(Object.entries(v4.scene.tilePixelStore).map(([id, bytes]) => [id, pixels(...bytes)])),
});
const outline = (props = {}) => ({
  id: "outline", kind: "outline", enabled: true, mode: "solid", connectivity: 4, inner: false,
  thickness: 1, color: "#000000", ...props,
});

test("color ramps tint shadows cool and highlights warm while preserving alpha", () => {
  const ramp = generateHueShiftedRamp("#80808080");
  const channels = ramp.map((hex) => [...Buffer.from(hex.slice(1), "hex")]);
  assert.equal(channels.length, 7);
  assert.deepEqual(channels[3], [128, 128, 128, 128]);
  assert.ok(channels.slice(0, 3).every(([r, , b, a]) => b > r && b < 128 && a === 128));
  assert.ok(channels.slice(4).every(([r, , b, a]) => r > b && b > 128 && a === 128));
  assert.deepEqual(generateHueShiftedRamp(" 123456 ", 0), ["#123456"]);
  assert.deepEqual(generateHueShiftedRamp("ffffff", 1).at(-1), "#FFFFFF");
  assert.ok(generateHueShiftedRamp("808080", 2, 0).every((hex) => /^#(..)\1\1$/.test(hex)));
});

test("recent colors deduplicate equivalent RGBA hex and retain most-recent order", () => {
  const original = ["#AA1122FF", "#123456", "123456", "#FFFFFF", "#12345680"];
  assert.deepEqual(pushRecentColor(original, " aa1122 ", 3), ["#AA1122", "#123456", "#FFFFFF"]);
  assert.deepEqual(pushRecentColor(original, "#12345680").slice(0, 3), ["#12345680", "#AA1122", "#123456"]);
  assert.deepEqual(pushRecentColor(original, "#FFFFFF", 0), []);
  assert.equal(original.length, 5);
});

test("shared Rust/TS RGBA vectors exercise all twelve modes and alpha edges", { skip: !fixtures && !v4 }, () => {
  for (const { name, dst, src, opacity, mode, result } of [fixtures, v4].filter(Boolean).flatMap(f => f.vectors)) {
    assert.deepEqual(blendPixel(dst, src, opacity, mode), result, `${name} ${mode}`);
    const buffer = pixels(...dst);
    blendPixels(buffer, pixels(...src), opacity, mode);
    assert.deepEqual(values(buffer), result, `${name} ${mode} buffer`);
  }
  assert.throws(() => blendPixels(pixels(0, 0, 0), pixels(0, 0, 0), 100, "normal"), RangeError);
});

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

test("slot groups switch direct items exclusively and capture and restore presets with variants", () => {
  const layers = [
    raster("gear", { kind: "group" }),
    raster("boots", { parentId: "gear" }),
    raster("helmet", { kind: "group", parentId: "gear", clippingMask: true }),
    raster("detail", { parentId: "helmet" }),
    raster("optional", { kind: "group", groupMode: "slot" }),
    raster("cape", { parentId: "optional", visible: false }),
  ];
  const doc = project(layers, [{ boots: "red", detail: "green" }], {
    red: [255, 0, 0, 255], green: [0, 255, 0, 255],
  }, { paletteVariants: [{ id: "winter", name: "Winter", colors: [] }] });
  const slot = setGroupMode(doc, "gear", "slot");
  assert.deepEqual(flags(slot), [true, false, true, true, true, false]);
  assert.equal(slot.layers[2].clippingMask, false);
  assert.deepEqual(values(compositeFrame(slot, 0)), [0, 255, 0, 255]);
  assert.throws(() => selectSlotItem(slot, "gear", "detail"), /直接子层/);
  assert.throws(() => toggleClippingMask(slot, "helmet"), /剪贴蒙版/);
  const captured = captureOutfitPreset(slot, " Winter ", "winter");
  const preset = captured.outfitPresets[0];
  assert.deepEqual(preset.activeItems, { gear: "helmet", optional: null });
  const boots = updateLayer(captured, "boots", { visible: true });
  assert.deepEqual(values(compositeFrame(boots, 0)), [255, 0, 0, 255]);
  assert.equal(boots.layers[2].visible, false);
  const empty = selectSlotItem(boots, "gear", null);
  assert.deepEqual(values(compositeFrame(empty, 0)), [0, 0, 0, 0]);
  assert.deepEqual(flags(randomizeOutfit(empty, 0)), flags(randomizeOutfit(empty, 0)));
  const worn = applyOutfitPreset(selectSlotItem(empty, "optional", "cape"), preset.id);
  assert.equal(worn.variantId, "winter");
  assert.deepEqual(flags(worn.doc), flags(slot));
  assert.deepEqual(removeOutfitPreset(worn.doc, preset.id).outfitPresets, []);
  assert.deepEqual(flags(doc), [true, true, true, true, true, false]);
});

test("clipping toggles require a valid same-parent base and can clear a stale orphan", () => {
  const doc = project([raster("base"), raster("lower"), raster("upper"), raster("group", { kind: "group" }),
    raster("nested", { parentId: "group" })], [{}], {});
  assert.throws(() => toggleClippingMask(doc, "base"), /基底/);
  assert.throws(() => toggleClippingMask(doc, "nested"), /基底/);
  const lower = toggleClippingMask(doc, "lower");
  const withChain = toggleClippingMask(lower, "upper");
  assert.equal(withChain.layers[1].clippingMask && withChain.layers[2].clippingMask, true);
  const withoutBase = removeLayer(withChain, "base");
  assert.equal(toggleClippingMask(withoutBase, "lower").layers[0].clippingMask, false);
});

test("merging rasterizes indexed artwork once and bakes a raster's live outline once", () => {
  const tile = raster("map", { kind: "tilemap", tilesetId: "stamp" });
  const doc = project([tile, raster("top")], [{ map: "grid", top: "paint" }], {
    paint: [20, 140, 50, 128, 0, 0, 0, 0],
  }, {
    width: 2, tilesets: [{ id: "stamp", tileW: 1, tileH: 1, tiles: [{ index: 1, celId: "stampCel" }] }],
    tilemapStore: new Map([["grid", Uint32Array.of(1, 1)]]),
    tilePixelStore: new Map([["stampCel", pixels(43, 70, 180, 150)]]),
  });
  for (const merge of [mergeVisible, flattenAll]) {
    const merged = merge(doc);
    assert.equal(merged.tilemapStore.size, 0);
    assert.equal(merged.layers.length, 1);
    assert.deepEqual(compositeFrame(merged, 0), compositeFrame(doc, 0));
  }
  const fxDoc = project([raster("bottom", { liveFx: [outline()] }), raster("top")], [{ bottom: "paint" }], {
    paint: [20, 140, 50, 255, 0, 0, 0, 0, 0, 0, 0, 0],
  }, { width: 3 });
  assert.deepEqual(compositeFrame(mergeDown(fxDoc, "top"), 0), compositeFrame(fxDoc, 0));
});

function v4OutputBytes() {
  const bytes = [];
  for (const mode of allModes) {
    for (const [dst, src] of v4.colorPairs) {
      for (const da of v4.alphas) {
        for (const sa of v4.alphas) {
          for (const opacity of v4.opacities) {
            bytes.push(...blendPixel([...dst, da], [...src, sa], opacity, mode));
          }
        }
      }
    }
  }
  const doc = v4Doc();
  for (const { frameIndex, options } of v4.scene.renderCases) {
    bytes.push(...compositeFrame(doc, frameIndex, { ...options, forExport: true }));
  }
  return Buffer.from(bytes);
}

v4Test("the twelve-mode and rendered v4 matrix matches the shared golden checksum", () => {
  const bytes = v4OutputBytes();
  assert.equal(bytes.length, 43500);
  assert.equal(bytes.reduce((digest, byte) => Math.imul(digest ^ byte, 16777619) >>> 0, 2166136261), v4.digest);
});

if (process.env.PIXELPEN_ROLE2_PARITY === "1") {
  v4Test("TS and Rust match all v4 matrix and rendered bytes", () => {
    const bytes = v4OutputBytes();
    const testArgs = ["blend::tests::v4_matrix", "--exact", "--nocapture"];
    const rust = spawnSync("cargo", [
      "test", "--manifest-path", fileURLToPath(new URL("../../../src-tauri/Cargo.toml", import.meta.url)),
      "--test", "cli_e2e", "--", ...testArgs,
    ], {
      cwd: fileURLToPath(new URL("../../..", import.meta.url)),
      env: { ...process.env, PIXELPEN_PRINT_ROLE2_RGBA: "1" }, encoding: "utf8", timeout: 180000,
    });
    if (rust.error) throw rust.error;
    assert.equal(rust.status, 0, rust.stdout + rust.stderr);
    const match = rust.stdout.match(/^PIXELPEN_ROLE2_RGBA=([\da-f]+)$/m);
    assert.ok(match, "Rust test did not emit RGBA bytes");
    assert.deepEqual(Buffer.from(match[1], "hex"), bytes);
    console.log(`TS and Rust matched ${bytes.length} RGBA bytes. Max channel delta: 0.`);
  });
}

fixtureTest("shared exhaustive opaque-channel and seeded semi-transparent sweep", () => {
  let hash = 2166136261;
  function feed(rgba) {
    for (const channel of rgba) hash = Math.imul(hash ^ channel, 16777619) >>> 0;
  }
  for (const mode of modes) {
    for (let d = 0; d < 256; d++) {
      for (let s = 0; s < 256; s++) feed(blendPixel([d, d, d, 255], [s, s, s, 255], 100, mode));
    }
  }
  let seed = 0x2468ace0;
  function nextByte() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  }
  for (const mode of modes) {
    for (let i = 0; i < 2048; i++) {
      const dst = Array.from({ length: 4 }, nextByte);
      const src = Array.from({ length: 4 }, nextByte);
      feed(blendPixel(dst, src, nextByte() % 101, mode));
    }
  }
  assert.equal(hash, fixtures.sweepDigest);
});

fixtureTest("nested groups, linked frames, skin and root export match Rust render fixtures", () => {
  const doc = fixtureDoc();
  for (const { options, pixels } of fixtures.scene.renderCases) {
    for (const frameIndex of [0, 1]) {
      assert.deepEqual(values(compositeFrame(doc, frameIndex, { ...options, forExport: true })), pixels);
    }
  }
  assert.throws(() => compositeFrame(doc, 2), /帧索引/);
  assert.throws(() => compositeFrame(doc, 0, { rootLayerId: "inner" }), /顶层/);
  const passThrough = project([
    raster("base"), raster("group", { kind: "group" }), raster("child", { parentId: "group", blendMode: "multiply" }),
  ], [{ base: "a", child: "b" }], { a: [64, 128, 255, 255], b: [128, 64, 80, 255] });
  assert.deepEqual(values(compositeFrame(passThrough, 0)), [32, 32, 80, 255]);
});

fixtureTest("drafts replace one frame and reference previews are excluded from exports and skins", () => {
  const doc = fixtureDoc();
  const options = { variantId: "ice", rootLayerId: "base" };
  const draft = { layerId: "base", frameIndex: 0, pixels: pixels(230, 75, 140, 199, 4, 3, 2, 255) };
  assert.deepEqual(values(compositeFrame(doc, 0, { ...options, draft })), [20, 80, 238, 199, 4, 3, 2, 255]);
  assert.deepEqual(compositeFrame(doc, 1, { ...options, draft }), compositeFrame(doc, 1, options));
  assert.deepEqual(values(compositeFrame(doc, 0, { ...options, draft: { ...draft, pixels: null } })), Array(8).fill(0));
  assert.deepEqual(values(doc.celStore.get("bg")), fixtures.scene.celStore.bg);

  const referenceImages = new Map([["guide.png", { width: 1, height: 1, pixels: pixels(255, 255, 255, 255) }]]);
  const original = compositeFrame(doc, 0, { variantId: "ice" });
  const preview = compositeFrame(doc, 0, { variantId: "ice", referenceImages });
  assert.deepEqual(values(preview), [...blendPixel(values(original).slice(0, 4), [255, 255, 255, 255], 50, "normal"),
    ...values(original).slice(4)]);
  assert.deepEqual(compositeFrame(doc, 0, { variantId: "ice", referenceImages, forExport: true }), original);
});

test("layer placement tracks tree depth, stack order, selection and group lock", () => {
  const a = project([raster("bottom")], [{ bottom: "a" }], { a: [0, 1, 2, 255] });
  const b = addGroup(a, "outer");
  const outer = selected(b).id;
  const c = addGroup(b, "inner", { parentId: outer });
  const inner = selected(c).id;
  const d = addLayer(c, "art", { parentId: inner });
  const art = selected(d).id;
  assert.throws(() => addGroup(d, "too deep", { parentId: inner }), /两层/);
  assert.throws(() => reorderLayer(d, outer, { parentId: inner }), /子树/);
  const e = updateLayer(d, outer, { visible: false, locked: true, collapsed: true });
  assert.equal(isLayerEffectivelyVisible(e.layers, e.activeLayer), false);
  assert.equal(isLayerEffectivelyLocked(e.layers, e.activeLayer), true);
  const f = reorderLayer(e, art, { parentId: null, index: 0 });
  assert.equal(selected(f).id, art);
  assert.deepEqual(groupLayersByParent(f.layers).get(null).map(({ id }) => id), [art, "bottom", outer]);
  assert.equal(isLayerEffectivelyVisible(f.layers, f.activeLayer), true);
  assert.equal(isLayerEffectivelyLocked(f.layers, f.activeLayer), false);
  assert.equal(f.celStore, a.celStore);
});

test("group duplicate copies each cel once and removal preserves shared normal data", () => {
  const a = project([
    raster("group", { kind: "group" }), raster("art", { parentId: "group" }), raster("outside"),
  ], [{ art: "linked", outside: "outsideCel" }, { art: "linked" }], {
    linked: [10, 20, 30, 40], outsideCel: [50, 60, 70, 80],
  }, { normalMap: { enabled: true, cels: { frame_0: "linked" } } });
  const b = duplicateLayer(a, "group");
  const copy = selected(b);
  const copyArt = b.layers.find(({ parentId }) => parentId === copy.id);
  const copyId = b.frames[0].cels[copyArt.id];
  assert.equal(b.frames[1].cels[copyArt.id], copyId);
  assert.notEqual(copyId, "linked");
  assert.notEqual(b.celStore.get(copyId), a.celStore.get("linked"));
  assert.deepEqual(b.celStore.get(copyId), a.celStore.get("linked"));
  const c = removeLayer(b, "group");
  assert.equal(c.celStore.has("linked"), true);
  assert.equal(c.frames[0].cels.art, undefined);
  assert.equal(c.frames[0].cels.outside, "outsideCel");
  const d = removeLayer(c, copy.id);
  assert.equal(d.celStore.has(copyId), false);
  assert.equal(removeLayer(d, "outside"), d);
});

fixtureTest("solo switches targets and restores an ancestor's hidden and collapsed state", () => {
  const original = fixtureDoc();
  const a = toggleSolo(original, "hidden_art");
  assert.equal(isLayerEffectivelyVisible(a.doc.layers, 6), true);
  assert.equal(isLayerEffectivelyVisible(a.doc.layers, 0), false);
  const b = toggleSolo(a.doc, "outer", a.solo);
  assert.equal(isLayerEffectivelyVisible(b.doc.layers, 0), true);
  assert.equal(isLayerEffectivelyVisible(b.doc.layers, 6), false);
  const c = toggleSolo(b.doc, "outer", b.solo);
  assert.equal(c.solo, null);
  assert.deepEqual(flags(c.doc), flags(original));
  assert.equal(c.doc.layers[2].collapsed, original.layers[2].collapsed);
});

test("reference management positions decoded pixels and keeps them out of cel storage", () => {
  const doc = project([raster("base")], [{}], {}, { width: 3 });
  const a = addReferenceLayer(doc, { path: "ref.jpg", x: 0, y: 0, scale: 1, opacity: 75 });
  const ref = selected(a);
  assert.equal(a.layers[0].id, ref.id);
  const b = updateReferenceLayer(a, ref.id, { x: 1, scale: 2, opacity: 50 });
  const c = placeReferenceLayer(b, ref.id, "top");
  const referenceImages = new Map([["ref.jpg", { width: 1, height: 1, pixels: pixels(10, 20, 30, 255) }]]);
  assert.equal(c.layers.at(-1).id, ref.id);
  assert.deepEqual(values(compositeFrame(c, 0, { referenceImages })), [0, 0, 0, 0, 10, 20, 30, 128, 10, 20, 30, 128]);
  assert.equal(c.celStore.size, 0);
  assert.throws(() => updateReferenceLayer(c, ref.id, { scale: 0 }), RangeError);
});

test("merge down across frames reuses a link only for identical contributing cel tuples", () => {
  const doc = project([raster("lower"), raster("upper", { blendMode: "multiply", opacity: 70 }), raster("hidden", { visible: false })], [
    { lower: "lo", upper: "up1", hidden: "lo" }, { lower: "lo", upper: "up1" },
    { lower: "lo", upper: "up2" }, {},
  ], { lo: [160, 180, 245, 200], up1: [190, 20, 140, 255], up2: [5, 50, 100, 255] });
  const merged = mergeDown(doc, "upper");
  assert.equal(merged.frames[0].cels.lower, merged.frames[1].cels.lower);
  assert.notEqual(merged.frames[0].cels.lower, merged.frames[2].cels.lower);
  assert.deepEqual(merged.frames[3].cels, {});
  assert.equal(merged.frames[0].cels.hidden, "lo");
  assert.equal(merged.celStore.has("lo"), true);
  assert.equal(merged.celStore.has("up1"), false);
  assert.deepEqual(doc.frames.map((_, i) => compositeFrame(merged, i)), doc.frames.map((_, i) => compositeFrame(doc, i)));
});

test("flatten warning counts hidden art once across frames, including groups, slots and tilemaps", () => {
  const layers = [
    raster("outside"),
    raster("hidden", { visible: false }),
    raster("folder", { kind: "group", visible: false }),
    raster("nested", { parentId: "folder" }),
    raster("tiles", { parentId: "folder", kind: "tilemap", visible: false }),
    raster("guide", { parentId: "folder", kind: "reference" }),
    raster("slot", { kind: "group", groupMode: "slot" }),
    raster("inactive", { parentId: "slot" }),
    raster("active", { parentId: "slot" }),
  ];
  const original = project(layers, [{ hidden: "a" }, { hidden: "a" }], { a: [30, 10, 40, 255] });
  assert.equal(countHiddenArtLayers(original), 4);
  assert.equal(countHiddenArtLayers(project([layers[0], raster("ref", { kind: "reference", visible: false })], [{}], {})), 0);
});

fixtureTest("merge visible and flatten bake only visible artwork and keep references", () => {
  const original = fixtureDoc();
  const visible = mergeVisible(original);
  const flat = flattenAll(original);
  for (const result of [visible, flat]) {
    const id = selected(result).id;
    assert.equal(result.frames[0].cels[id], result.frames[1].cels[id]);
    assert.equal(result.layers.some(({ id }) => id === "guide"), true);
    assert.deepEqual(compositeFrame(result, 0, { forExport: true }), compositeFrame(original, 0, { forExport: true }));
  }
  assert.equal(visible.layers.some(({ id }) => id === "hidden_art"), true);
  assert.equal(flat.layers.filter(({ kind }) => kind === "raster").length, 1);
  assert.equal(flat.celStore.has("hidden"), false);
  const referenceOnly = project(Array.from({ length: 64 }, (_, i) => raster(`ref${i}`, { kind: "reference" })), [{}], {});
  assert.equal(flattenAll(referenceOnly), referenceOnly);
});

test("GPL round-trip keeps color order, name and column count", () => {
  const palette = { name: "夜间", columns: 4, colors: ["#017FFF", "#0A141E", "#FFFFFF"] };
  assert.deepEqual(parseGpl(serializeGpl(palette)), palette);
  assert.deepEqual(parseGpl("\uFEFFGIMP Palette\r\n# comment\r\n10 20\t30 a label\r\n"), { colors: ["#0A141E"] });
  assert.throws(() => parseGpl("GIMP Palette\n256 10 20"), /无效/);
  assert.throws(() => serializeGpl({ colors: ["#00112280"] }), /不透明/);
});

test("Lospec HEX round-trip keeps alpha and accepts line endings and a leading hash", () => {
  const colors = ["#000000", "#ABCDEF80", "#12AB3400", "#FFFFFF"];
  assert.deepEqual(parseHex(serializeHex(colors)), colors);
  assert.deepEqual(parseHex("\uFEFF# comment\r\n#abcdef80\r\nffffffFF\r\n"), ["#ABCDEF80", "#FFFFFF"]);
  assert.throws(() => parseHex("ABCDEFGH"), /无效/);
});

test("JASC-PAL round-trip validates color count and version", () => {
  const colors = ["#010203", "#ABCDEF", "#FFFFFF", "#000000"];
  assert.deepEqual(parsePal(serializePal(colors)), colors);
  assert.throws(() => parsePal("JASC-PAL\n0100\n2\n1 2 3\n"), /数量/);
  assert.throws(() => parsePal("JASC-PAL\n0200\n2\n1 2 3\n"), /0100/);
  assert.throws(() => serializePal(["#FFEECC00"]), /不透明/);
});

test("RGBA strip round-trips both orientations and the palette library has seven presets", () => {
  const colors = ["#000001", "#12345680", "#345678", "#01234500"];
  assert.deepEqual(parsePaletteStrip(createPaletteStrip(colors, "row")), colors);
  assert.deepEqual(parsePaletteStrip(createPaletteStrip(colors, "column")), colors);
  assert.throws(() => parsePaletteStrip({ width: 2, height: 2, pixels: new Uint8ClampedArray(16) }), RangeError);
  assert.deepEqual(PALETTE_PRESETS.map(({ colors }) => new Set(colors).size), [24, 32, 16, 16, 32, 4, 64]);
});

test("swatch edit operations rebase skin slots and remove only unused art colors", () => {
  const a = project([raster("r")], [{ r: "a" }], { a: [255, 0, 0, 255] }, {
    palette: ["#0000FF", "#FF0000", "#FFFFFF"],
    paletteVariants: [{ id: "v", name: "V", colors: ["#000033", "#FF3344"] }],
  });
  const b = addPaletteColor(a, "#00ff00", 1);
  const c = reorderPaletteColor(b, 2, 0);
  assert.deepEqual(c.palette, ["#FF0000", "#0000FF", "#00FF00", "#FFFFFF"]);
  assert.deepEqual(c.paletteVariants[0].colors, ["#FF3344", "#000033", "#00FF00", "#FFFFFF"]);
  assert.deepEqual(removePaletteColor(c, 1).palette, ["#FF0000", "#00FF00", "#FFFFFF"]);
  assert.deepEqual(sortPalette(c, "hue").palette, ["#FF0000", "#00FF00", "#0000FF", "#FFFFFF"]);
  assert.deepEqual(sortPalette(c, "luminance").palette, ["#0000FF", "#FF0000", "#00FF00", "#FFFFFF"]);
  const retained = removeUnusedColors(c);
  assert.deepEqual(retained.palette, ["#FF0000"]);
  assert.deepEqual(retained.paletteVariants[0].colors, ["#FF3344"]);
  assert.equal(setPaletteColor(retained, 0, "#531255").palette[0], "#531255");
});

test("palette extraction scans frames or unique project cels and quantizes by weighted median cut", () => {
  const doc = project([raster("show"), raster("hide", { visible: false })], [
    { show: "red", hide: "blue" }, { show: "red" },
  ], { red: [255, 0, 0, 255], blue: [0, 0, 255, 255] });
  assert.deepEqual(extractPalette(doc), ["#FF0000"]);
  assert.deepEqual(extractPalette(doc, { source: "project" }), ["#FF0000", "#0000FF"]);
  assert.deepEqual(extractPalette(doc, { source: "project", maxColors: 1 }), ["#800080"]);
  assert.deepEqual(extractPaletteFromPixels([
    pixels(255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 17, 13, 10, 0),
  ], 1), ["#AA0055"]);
  const noise = new Uint8ClampedArray(65537 * 4);
  for (let i = 0; i < 65537; i++) noise.set([i & 255, (i >> 8) & 255, i >> 16, 255], i * 4);
  assert.equal(extractPaletteFromPixels([noise], 8).length, 8);
});

test("live recolor is one undo step and preserves links across frames", () => {
  const doc = project([raster("foreground"), raster("other")], [
    { foreground: "one", other: "two" }, { foreground: "one" },
  ], { one: [12, 34, 56, 255], two: [12, 34, 56, 255] }, { palette: ["#0C2238"] });
  const patch = liveRecolor(doc, 0, "#44556680", { kind: "cel", layerId: "foreground", frameIndex: 0 });
  assert.ok(patch);
  assert.equal(patch.after.celStore.size, 1);
  const { doc: edited, history } = new HistoryStack().execute(doc, patch);
  assert.deepEqual(edited.palette, ["#44556680"]);
  assert.deepEqual(values(edited.celStore.get("one")), [68, 85, 102, 128]);
  assert.equal(edited.frames[1].cels.foreground, "one");
  assert.equal(edited.celStore.get("two"), doc.celStore.get("two"));
  const undo = history.undo(edited);
  assert.deepEqual(undo.doc, doc);
  assert.deepEqual(undo.history.redo(undo.doc).doc, edited);
});

test("LUT encodes indices, coverage and alpha-changing variants with a zero-based row", () => {
  const palette = ["#FF000080", "#000000", "#FF000080"];
  const skin = { id: "ice", name: "Ice", colors: ["#01020340", "#0000FF", "#00FF00"] };
  const second = { id: "gold", name: "Gold", colors: ["#FEDCBA00"] };
  const doc = project([raster("base")], [{}], {}, { palette });
  const variants = [skin, second];
  const indexImage = { width: 3, height: 1, pixels: pixels(255, 0, 0, 128, 0, 0, 0, 255, 9, 8, 7, 0) };
  const result = generateShaderLut(indexImage, palette, variants);
  assert.deepEqual(result.rows, [null, "ice", "gold"]);
  assert.deepEqual(values(result.indexImage.pixels), [0, 0, 0, 128, 1, 0, 0, 255, 0, 0, 0, 0]);
  assert.deepEqual([result.lutImage.width, result.lutImage.height], [3, 3]);
  assert.deepEqual(values(result.lutImage.pixels.slice(12, 20)), [1, 2, 3, 64, 0, 0, 255, 255]);
  assert.deepEqual(values(result.lutImage.pixels.slice(24, 32)), [254, 220, 186, 0, 0, 0, 0, 255]);
  assert.equal(buildPaletteSwap(palette, skin).get(0xFF000080), 0x01020340);
  assert.equal(values(indexImage.pixels)[8], 9);
  assert.throws(() => generateShaderLut(indexImage, ["#000000"], []), /不在主调色板/);
  const long = Array.from({ length: 256 }, (_, i) => `#${i.toString(16).padStart(2, "0")}0000`);
  const edge = generateShaderLut({ width: 1, height: 1, pixels: pixels(255, 0, 0, 255) }, long);
  assert.deepEqual(values(edge.indexImage.pixels), [255, 0, 0, 255]);
  assert.throws(() => generateShaderLut(indexImage, [...long, "#FFFFFF"]), /256/);
  assert.ok(result.godotShader.includes("canvas_item"));
  assert.ok(result.unityShader.includes("Universal2D"));
  const edited = upsertPaletteVariant(doc, { id: "fresh", name: "New", colors: ["#010203"] });
  assert.equal(edited.paletteVariants.at(-1).colors.length, doc.palette.length);
  assert.deepEqual(removePaletteVariant(edited, "fresh").paletteVariants, doc.paletteVariants);
});
