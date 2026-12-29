import test from "node:test";
import assert from "node:assert/strict";
import { buildAtlasPreview, buildTilePreview } from "./atlasPreview.ts";

const options = { layout: "stripH", scale: 8, dedup: false, trim: false, extrude: 0, padding: 0, pot: false };
function linked(size, count) {
  const ink = new Uint8ClampedArray(size * size * 4).fill(255);
  const doc = {
    width: size, height: size, palette: [], paletteVariants: [],
    frames: Array.from({ length: count }, (_, i) => ({ id: "f" + i, cels: { layer: "ink" } })),
    layers: [{ id: "layer", kind: "raster", parentId: null, opacity: 100, blendMode: "normal", visible: true }],
    celStore: new Map([["ink", ink]]),
  };
  return doc;
}

test("an oversized strip reports its real bounds without a cropped buffer or any frame render", () => {
  for (const [side, count, scale, width] of [[16, 34, 8, 4352], [512, 64, 4, 131072]]) {
    const doc = linked(side, count);
    doc.celStore.get = () => assert.fail("an impossible untrimmed strip must not composite");
    const result = buildAtlasPreview(doc, { ...options, scale });
    assert.equal(result.overLimit, true);
    assert.equal(result.width, width);
    assert.equal(result.pixels.length, 0);
    assert.ok(result.rects.every(r => r.x + r.w <= result.width && r.y + r.h <= result.height));
    assert.equal(result.vramBytes, count * (side * scale) ** 2 * 4);
    assert.equal(buildAtlasPreview(doc, { ...options, scale, pot:true }).width, 2 ** Math.ceil(Math.log2(width)));
  }
});

test("linked frames share a single render and independent equal images deduplicate before scaling", () => {
  const doc = linked(16, 34);
  const read = doc.celStore.get.bind(doc.celStore);
  let count = 0;
  doc.celStore.get = key => { count++; return read(key); };
  const preview = buildAtlasPreview(doc, { ...options, trim:true, dedup:true });
  assert.equal(preview.width, 128);
  assert.equal(preview.uniqueSlots, 1);
  assert.equal(preview.deduplicatedCount, 33);
  assert.equal(preview.pixels.length, 128 * 128 * 4);
  assert.ok(preview.pixels.every(v => v === 255));
  assert.equal(count, 1);
  doc.frames[1].cels.layer = "copy";
  doc.celStore.set("copy", read("ink").slice());
  assert.equal(buildAtlasPreview(doc, { ...options, dedup:true }).uniqueSlots, 1);
});

test("direct nearest-neighbor blits preserve trim, edge extrusion and transparent padding", () => {
  const doc = linked(3, 2);
  const ink = doc.celStore.get("ink");
  ink.fill(0);
  ink.set([50, 0, 0, 255, 200, 0, 0, 255], 12);
  const settings = { ...options, scale:2, trim:true, extrude:1, padding:1 };
  const preview = buildAtlasPreview(doc, settings);
  // Match the encoder: extrusion wraps each sprite, padding separates slots.
  assert.deepEqual([preview.width, preview.height], [13, 4]);
  const slot = [50, 50, 50, 200, 200, 200];
  for (let y = 0; y < preview.height; y++) {
    const reds = Array.from({length:13}, (_, x) => preview.pixels[(y*13+x)*4]);
    assert.deepEqual(reds, [...slot, 0, ...slot]);
    assert.equal(preview.pixels[(y*13+6)*4+3], 0);
  }
  const layout = buildAtlasPreview(doc, settings, {layoutOnly:true});
  assert.equal(layout.pixels.length, 0);
  assert.deepEqual(layout.rects, preview.rects);
  assert.equal(layout.vramBytes, preview.vramBytes);
});

test("merged atlas trim and dedup include independent light beyond the silhouette", () => {
  const doc = linked(4, 4);
  const ink = doc.celStore.get("ink");
  ink.fill(0);
  ink.set([90, 70, 40, 64], 4 * 5);
  doc.materialMaps = { normalEnabled: false, specularEnabled: false, emissionEnabled: true,
    cels: { normal: {}, specular: {}, emission: { f0: "e0", f1: "e1", f2: "e2", f3: "e3" } } };
  for (const [key, strength, red] of [["e0", 100, 255], ["e1", 170, 255], ["e2", 100, 210], ["e3", 100, 255]]) {
    const light = new Uint8ClampedArray(4 * 4 * 4);
    light.set([80, 60, 40, strength], 4 * 5);
    light.set([red, 30, 10, 200], 4 * 15);
    doc.celStore.set(key, light);
  }
  const packing = { ...options, scale: 2, trim: true, dedup: true, layerSplit: "merged" };
  const combined = buildAtlasPreview(doc, packing);
  assert.deepEqual(combined.rects.map(r => r.slot), [0, 1, 2, 0]);
  assert.deepEqual([combined.width, combined.height], [18, 6]);
  assert.equal(combined.pixels[4 * (5 * 18 + 5) + 3], 0, "no light baked into base pixels");
  assert.equal(buildAtlasPreview(doc, { ...packing, trim: false }).uniqueSlots, 3);
  assert.deepEqual(buildAtlasPreview(doc, packing, { layoutOnly: true }).rects, combined.rects);
  const lights = buildAtlasPreview(doc, packing, { previewChannel: "emission" });
  assert.deepEqual(lights.rects, combined.rects);
  assert.deepEqual([...lights.pixels.slice(0, 4)], [80, 60, 40, 100]);
  assert.deepEqual([...lights.pixels.slice(4 * (5 * 18 + 5), 4 * (5 * 18 + 6))], [255, 30, 10, 200]);
  const part = buildAtlasPreview(doc, { ...packing, layerSplit: "byTopLevelLayer" }, { previewChannel: "emission" });
  assert.deepEqual([...part.pixels.slice(0, 4)], [80, 60, 40, 64]);
  for (const preview of [buildAtlasPreview(doc, packing, { diffuseOnly: true }),
    buildAtlasPreview(doc, { ...packing, layerSplit: "byTopLevelLayer" })]) {
    assert.deepEqual([preview.width, preview.height, preview.uniqueSlots], [2, 2, 1]);
  }
  ink.fill(0);
  const glow = buildAtlasPreview(doc, packing);
  assert.equal(glow.rects[0].empty, false);
  assert.deepEqual([glow.width, glow.height], [18, 6]);
  for (let i = 0; i < 4; i++) {
    const light = doc.celStore.get("e" + i);
    light.fill(0);
    light[0] = i;
  }
  assert.equal(buildAtlasPreview(doc, packing).uniqueSlots, 1, "empty crops discard hidden RGB");
  assert.equal(buildAtlasPreview(doc, { ...packing, trim: false }).uniqueSlots, 4);
  doc.materialMaps.emissionEnabled = false;
  assert.equal(buildAtlasPreview(doc, packing).rects[0].empty, true);
});

test("atlas and tileset channel previews resolve neutral fill and extrude the same edges", () => {
  const doc = linked(2, 1);
  doc.tileConfig = { gridW: 2, gridH: 2, autoTileMode: "none" };
  doc.materialMaps = { normalEnabled: true, specularEnabled: true, emissionEnabled: false,
    cels: { normal: {}, specular: { f0: "glass" }, emission: {} } };
  const gloss = new Uint8ClampedArray(16);
  gloss.set([250, 245, 64, 255]);
  doc.celStore.set("glass", gloss);
  const packing = { ...options, scale: 2, extrude: 1 };
  for (const previewChannel of ["normal", "specular"]) {
    const atlas = buildAtlasPreview(doc, packing, { previewChannel });
    const tiles = buildTilePreview(doc, packing, { frame: 0 }, undefined, false, false, previewChannel);
    assert.deepEqual(atlas.pixels, tiles.pixels);
    assert.deepEqual([...atlas.pixels.slice(0, 4)], previewChannel === "normal" ? [128,128,255,255] : [250,245,64,255]);
    assert.deepEqual([...atlas.pixels.slice(-4)], previewChannel === "normal" ? [128,128,255,255] : [64,64,64,255]);
  }
});
