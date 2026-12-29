import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compositeFrame } from "./compositor.ts";
import { readMaterialFrame } from "./pbr/materialOps.ts";
import { decodeBundledSample } from "./sampleArchive.ts";

function sample(name) {
  return decodeBundledSample(readFileSync(new URL(`../../src-tauri/assets/${name}.pxp`, import.meta.url)));
}

test("Starlight Potion loads three material channels and its 17-pixel star", () => {
  const doc = sample("potion");
  assert.deepEqual([doc.width, doc.height, doc.frames.length], [32, 32, 1]);
  const { normal, specular, emission } = readMaterialFrame(doc);
  for (const pixels of [normal, specular, emission]) assert.equal(pixels.length, 32 * 32 * 4);
  assert.equal(emission.filter((value, i) => i % 4 === 3 && value !== 0).length, 17);
});

test("Forest Courier recolors the scarf in every frame without changing the fox or bag", () => {
  const doc = sample("fox");
  assert.equal(doc.frames.length, 6);
  assert.deepEqual(doc.paletteVariants.map(v => v.name), ["晚樱", "鸢尾", "琥珀"]);
  const scarf = new Set(["235057", "337878", "52a298", "80c4af"]);
  for (let index = 0; index < doc.frames.length; index++) {
    const base = compositeFrame(doc, index, { forExport: true });
    for (const { id } of doc.paletteVariants) {
      const variant = compositeFrame(doc, index, { forExport: true, variantId: id });
      const changed = new Set();
      for (let i = 0; i < base.length; i += 4) {
        if (!base.subarray(i, i + 4).every((v, offset) => v === variant[i + offset])) {
          changed.add(Buffer.from(base.subarray(i, i + 3)).toString("hex"));
        }
      }
      assert.deepEqual(changed, scarf);
    }
  }
});

test("Tidewatch keeps the animated beam optional in all eight night frames", () => {
  const doc = sample("harbor");
  const beam = doc.layers.find(layer => layer.name === "航标灯束");
  assert.equal(beam.visible, false);
  assert.equal(doc.frames.length, 8);
  assert.equal(new Set(doc.frames.map(f => f.cels[beam.id])).size, 8);
  const night = doc.paletteVariants.find(v => v.name === "月下归航");
  const morning = doc.paletteVariants.find(v => v.name === "清晨薄雾");
  const lit = { ...doc, layers: doc.layers.map(l => l === beam ? { ...l, visible: true } : l) };
  for (let i = 0; i < doc.frames.length; i++) {
    const options = { forExport: true, variantId: night.id };
    const dark = compositeFrame(doc, i, options);
    assert.notDeepEqual(dark, compositeFrame(lit, i, options));
    assert.notDeepEqual(dark, compositeFrame(doc, i, { ...options, variantId: morning.id }));
  }
});
