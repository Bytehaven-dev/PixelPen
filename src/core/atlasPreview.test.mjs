import test from "node:test";
import assert from "node:assert/strict";
import { buildAtlasPreview } from "./atlasPreview.ts";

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
