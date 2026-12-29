import test from "node:test";
import assert from "node:assert/strict";
import { decodeProjectPacket, encodeProjectPacket } from "../bridge.ts";
import { image, rgba } from "../drawing/testSetup.mjs";
import { newRasterLayer } from "../layers/edit.ts";
import { defaultMetadata, defaultTileConfig, getMaterialMaps, withMaterialMaps } from "../types.ts";
import { materialSources, noChannels, prepareExportMaps, selectExportMaps } from "./exportMaterials.ts";
import { generateFrameNormal, readMaterialFrame, SPECULAR_PRESETS } from "./materialOps.ts";

const maps = { normal: true, emission: true, specular: true, preset: "cloth", colors: ["#FF0000"] };
function fixture() {
  return {
    format: "pixel-pen", version: 1, name: "No maps", width: 4, height: 3, activeFrame: 0, activeLayer: 0, fps: 8,
    layers: [newRasterLayer("ink", "Ink")], palette: ["#FF0000"], paletteVariants: [],
    frames: ["a", "a", "b"].map((id, i) => ({ id: "f" + i, cels: { ink: id }, durationMs: 125, events: [] })),
    exportProfiles: [], tags: [], metadata: defaultMetadata(), tileConfig: defaultTileConfig(),
    normalMap: { enabled: false, cels: {} },
    celStore: new Map([["a", image(["....", ".rx.", "...."], { x: [255, 0, 0, 64] })],
      ["b", image(["....", ".bb.", "...."])]]),
  };
}

test("quick PBR derives real channels in a disposable packet and shares linked inputs", async () => {
  const doc = fixture(), before = structuredClone(doc);
  const produced = await prepareExportMaps({ doc, maps });
  const { doc: decoded } = decodeProjectPacket(encodeProjectPacket(produced));
  const first = readMaterialFrame(decoded, 0);
  assert.deepEqual(first.normal, readMaterialFrame(generateFrameNormal(doc), 0).normal);
  assert.notDeepEqual(rgba(first.normal, 5), [128, 128, 255, 255]);
  assert.deepEqual(rgba(first.specular, 5), SPECULAR_PRESETS.cloth);
  assert.deepEqual(rgba(first.specular, 6), [28, 40, 64, 64]);
  assert.deepEqual(rgba(first.emission, 6), [255, 0, 0, 64]);
  assert.equal(readMaterialFrame(decoded, 2).emission, null);
  for (const track of Object.values(decoded.materialMaps.cels)) assert.equal(track.f0, track.f1);
  assert.deepEqual(doc, before);
});

test("stored but disabled maps are reused, gaps survive, and base-only output drops all map references", async () => {
  const raw = fixture();
  raw.celStore.set("light", image(["r...", "....", "...."]));
  const doc = withMaterialMaps(raw, {
    normalEnabled: false, specularEnabled: false, emissionEnabled: false,
    cels: { normal: {}, emission: { f0: "light" }, specular: {} },
  });
  const before = structuredClone(doc);
  assert.deepEqual(materialSources(doc), { enabled: noChannels, stored: { ...noChannels, emission: true } });
  const out = await prepareExportMaps({ doc, maps });
  assert.equal(getMaterialMaps(out).cels.emission.f0, "light");
  assert.equal(readMaterialFrame(out, 1).emission, null);
  assert.equal(readMaterialFrame(out, 0).emission, raw.celStore.get("light"));
  const plain = decodeProjectPacket(encodeProjectPacket(selectExportMaps(out, noChannels))).doc;
  assert.deepEqual(materialSources(plain), { enabled: noChannels, stored: noChannels });
  assert.deepEqual([...plain.celStore.keys()], ["a", "b"]);
  assert.deepEqual(doc, before);
});

test("current-frame generation is scoped, supports skins, and rejects empty emission and cancellation", async () => {
  const doc = fixture();
  doc.paletteVariants.push({ id: "green", name: "Green", colors: ["#00FF00"] });
  const output = await prepareExportMaps({ doc, frame: 1, variantId: "green", maps: { ...maps, colors: ["#00FF00"] } });
  assert.deepEqual(rgba(readMaterialFrame(output, 1).emission, 5), [0, 255, 0, 255]);
  for (const track of Object.values(output.materialMaps.cels)) assert.deepEqual(Object.keys(track), ["f1"]);
  await assert.rejects(prepareExportMaps({ doc, frame: 2, maps }), RangeError);
  await assert.rejects(prepareExportMaps({ doc, maps: { ...maps, colors: [] } }), RangeError);
  await assert.rejects(prepareExportMaps({ doc, maps }, AbortSignal.abort()), { name: "AbortError" });
});

test("temporary maps only read and populate the selected animation tag", async () => {
  const raw = fixture();
  raw.tags.push({ id: "range", name: "Range", from: 1, to: 2, direction: "reverse", loop: true });
  raw.celStore.set("outside", image(["r...", "....", "...."]));
  const doc = withMaterialMaps(raw, {
    normalEnabled: false, specularEnabled: false, emissionEnabled: false,
    cels: { normal: {}, emission: { f0: "outside" }, specular: {} },
  });
  assert.equal(materialSources(doc, undefined, "range").stored.emission, false);
  const output = await prepareExportMaps({ doc, tagId: "range", maps });
  assert.deepEqual(Object.keys(output.materialMaps.cels.normal), ["f1", "f2"]);
  assert.deepEqual(Object.keys(output.materialMaps.cels.emission), ["f1"]);
  assert.deepEqual(rgba(readMaterialFrame(output, 1).emission, 5), [255, 0, 0, 255]);
  assert.equal(doc.materialMaps.cels.emission.f0, "outside");
});
