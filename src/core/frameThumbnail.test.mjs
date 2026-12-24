import test from "node:test";
import assert from "node:assert/strict";
import { compositeFrame } from "./compositor.ts";
import { thumbnailSlices, nearestThumbnail } from "./frameThumbnail.ts";
import { createFrameCache } from "./frameCache.ts";

function scene(width, height) {
  const layer = (id, extra) => ({ id, name: id, kind: "raster", visible: true, opacity: 100,
    parentId: null, blendMode: "normal", ...extra });
  const colors = ["#203040", "#a23275"];
  const layers = [layer("back"), layer("g", { kind: "group", opacity: 81 }),
    layer("ink", { parentId: "g" }), layer("lit", { parentId: "g", clippingMask: true, opacity: 63, blendMode: "screen" })];
  const pixels = (shift) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      data.set((i + shift) % 5 ? [i % 256, (i * 53) % 256, shift, i % 3 ? 117 : 0] : [32, 48, 64, 255], i * 4);
    }
    return data;
  };
  return { width, height, layers, palette: colors, paletteVariants: [{ id: "v", name: "swap", colors: [...colors].reverse() }],
    frames: [{ id: "f", cels: { back: "s", ink: "b", lit: "s" } }, { id: "next", cels: {} }],
    celStore: new Map([["s", pixels(45)], ["b", pixels(211)]]) };
}

function compare(doc, w, h) {
  const full = compositeFrame(doc, 0, { forExport: true, variantId: "v" });
  const expected = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const row = Math.floor((y + .5) * doc.height / h);
    const start = (row * doc.width + Math.floor((x + .5) * doc.width / w)) * 4;
    expected.set(full.subarray(start, start + 4), (y * w + x) * 4);
  }
  const task = thumbnailSlices(doc, 0, "v", w, h);
  let steps = 1, result = task.next();
  while (!result.done) { steps++; result = task.next(); }
  assert.deepEqual(result.value, expected);
  assert.deepEqual(nearestThumbnail(full, doc.width, doc.height, w, h), expected);
  return steps;
}

test("sampling before compositing matches grouped, clipped, linked and variant pixels", () => {
  const doc = scene(259, 213);
  assert.equal(compare(doc, 53, 41), 1);
  assert.ok(compare(doc, 192, 165) > 1);
  compare(doc, 1, 1);
  compare(scene(1, 128), 1, 17);
  compare(scene(24, 24), 24, 24);
});

test("effect halos stay correct across tile boundaries and sparse sample positions", () => {
  const doc = scene(133, 91);
  doc.layers[1].liveFx = [{ id: "outline", kind: "outline", mode: "solid", enabled: true, thickness: 2,
    connectivity: 8, inner: false, color: "#26232f" }];
  doc.layers[2].liveFx = [{ id: "cast", kind: "dropShadow", enabled: true, offsetX: -4, offsetY: 3, opacity: 70, color: "#342345" }];
  assert.ok(compare(doc, 48, 36) > 1);
  compare(doc, 2, 1);
});

test("tile maps render at original coordinates and scale exactly once", () => {
  const doc = scene(70, 41);
  doc.layers.push({ ...doc.layers[0], id: "map", kind: "tilemap", tilesetId: "tiles" });
  doc.frames[0].cels.map = "grid";
  doc.tilesets = [{ id: "tiles", tileW: 1, tileH: 1, tiles: [{ index: 1, celId: "tile" }] }];
  doc.tilemapStore = new Map([["grid", Uint32Array.from({ length: 70 * 41 }, (_, i) => i % 2)]]);
  doc.tilePixelStore = new Map([["tile", Uint8ClampedArray.of(255, 10, 10, 255)]]);
  compare(doc, 29, 15);
});

test("thumbnail reads never allocate a full frame on a playback cache miss", () => {
  const doc = scene(80, 50);
  const cache = createFrameCache({ doc, layer: "ink", variant: null });
  assert.equal(cache.peek(0), undefined);
  assert.equal(cache.bytes, 0);
  const ready = cache.get(0);
  assert.equal(cache.peek(0), ready.pixels);
  const used = cache.bytes;
  assert.equal(cache.peek(1), undefined);
  assert.equal(cache.bytes, used);
  cache.dispose();
});
