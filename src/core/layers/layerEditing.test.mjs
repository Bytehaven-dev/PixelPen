import assert from "node:assert/strict";
import { test } from "node:test";
import "../drawing/testSetup.mjs";
import { flags, outline, pixels, project, raster, selected, values } from "./projectFixture.mjs";

const { compositeFrame } = await import("../compositor.ts");
const {
  addGroup, addLayer, addReferenceLayer, countHiddenArtLayers, duplicateLayer, flattenAll, groupLayersByParent, isLayerEffectivelyLocked,
  isLayerEffectivelyVisible, mergeDown, mergeVisible, placeReferenceLayer, removeLayer,
  reorderLayer, updateLayer, updateReferenceLayer, applyOutfitPreset, captureOutfitPreset,
  randomizeOutfit, removeOutfitPreset, selectSlotItem, setGroupMode, toggleClippingMask,
} = await import("./index.ts");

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
