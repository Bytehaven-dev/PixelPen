import assert from "node:assert/strict";
import test from "node:test";
import { image, rgba } from "../drawing/testSetup.mjs";
import { defaultMetadata, defaultTileConfig, getMaterialMaps } from "../types.ts";
import { addEmissionBloom } from "./bloom.ts";
import {
  extractEmissionByColors, generateAllFramesNormal, getPbrBrushColor, readMaterialFrame,
  setMaterialChannelEnabled, SPECULAR_PRESETS, writeMaterialCel,
} from "./materialOps.ts";
import { applyCrtFilter, createPbrScene, PBR_PRESETS, renderMultiLight } from "./multiLight.ts";
import { createPbrPreview } from "./pbrPreview.ts";

const layer = (id, fields) => ({
  id, name: id, kind: "raster", parentId: null, visible: true, opacity: 100, locked: false,
  alphaLock: false, blendMode: "normal", ...fields,
});
const frame = (id, cels) => ({ id, durationMs: 100, cels, events: [] });
const project = (width, height, fields) => ({
  format: "pixel-pen", version: 1, name: "Material test", width, height, fps: 8, activeFrame: 0, activeLayer: 0,
  layers: [], frames: [], palette: ["#FF0000", "#0000FF"], tags: [], paletteVariants: [], exportProfiles: [],
  tileConfig: defaultTileConfig(), metadata: defaultMetadata(), normalMap: { enabled: false, cels: {} },
  celStore: new Map(), ...fields,
});
const buffers = (diffuse, overrides) => ({ diffuse, normal: null, emission: null, specular: null, ...overrides });
const directional = { azimuth: 0, elevation: 90, intensity: 1, color: [255, 255, 255] };

test("all-frame normals pick up foreground height, share linked bakes and detach on a manual edit", () => {
  const width = 7, height = 5;
  const body = image(Array(height).fill("rrrrrrr"));
  const blade = image([".......", "....g..", "....g..", "....g..", "......."]);
  const doc = project(width, height, {
    layers: [layer("body"), layer("blade", { heightBias: 7 })],
    frames: [frame("plain", { body: "base" }), frame("weapon", { body: "base", blade: "blade" }),
      frame("linked", { body: "base", blade: "blade" }), frame("blank", {})],
    celStore: new Map([["base", body], ["blade", blade]]),
  });
  const baked = generateAllFramesNormal(doc, { bevelWidth: 1, strength: 1, profile: "bevel" });
  assert.equal(baked.normalMap.enabled, true);
  assert.equal(doc.normalMap.enabled, false);
  assert.equal(baked.materialMaps.cels.normal.weapon, baked.materialMaps.cels.normal.linked);
  assert.equal(baked.normalMap.cels, baked.materialMaps.cels.normal);
  assert.equal(readMaterialFrame(baked, 3).normal, null);
  const at = 2 * width + 3;
  const flat = rgba(readMaterialFrame(baked, 0).normal, at);
  const raised = rgba(readMaterialFrame(baked, 1).normal, at);
  assert.deepEqual(flat, [128, 128, 255, 255]);
  assert.ok(raised[0] < 64 && raised[2] < 222);
  const half = generateAllFramesNormal({ ...doc, layers: [doc.layers[0], { ...doc.layers[1], opacity: 50 }] },
    { bevelWidth: 1, strength: 1, profile: "bevel" });
  assert.ok(rgba(readMaterialFrame(half, 1).normal, at)[0] > raised[0]);
  const changed = writeMaterialCel(baked, "normal", "weapon", readMaterialFrame(baked, 0).normal);
  assert.notEqual(changed.normalMap.cels.weapon, changed.normalMap.cels.linked);
  assert.deepEqual(rgba(readMaterialFrame(changed, 2).normal, at), raised);
});

test("emission extraction matches palette RGB, preserves alpha and keeps legacy normals", () => {
  const tinted = [255, 0, 0, 128];
  const doc = project(2, 1, {
    layers: [layer("paint")], frames: [frame("f0", { paint: "art" }), frame("f1", { paint: "other" })],
    celStore: new Map([["art", image(["xb"], { x: tinted })], ["other", image(["br"])],
      ["legacy", image(["ww"])]]),
    normalMap: { enabled: true, cels: { f0: "legacy" } },
  });
  const next = extractEmissionByColors(doc, ["#ff0000"]);
  assert.equal(getMaterialMaps(next).emissionEnabled, true);
  assert.equal(next.normalMap.cels.f0, "legacy");
  assert.deepEqual(readMaterialFrame(next, 0).emission, image(["x."], { x: tinted }));
  assert.deepEqual(readMaterialFrame(next, 1).emission, image([".r"]));
  assert.equal(readMaterialFrame(setMaterialChannelEnabled(next, "emission", false), 1).emission, null);
  assert.deepEqual(Object.values(SPECULAR_PRESETS).map((color) => color.slice(0, 2)), [[235, 210], [110, 120], [28, 40], [250, 245]]);
  assert.deepEqual(getPbrBrushColor({ channel: "emission", emissionColor: "#FF6600", emissionStrength: 0.5 }), [255, 102, 0, 128]);
});

test("the metal preset is brighter than cloth under the same light", () => {
  const frame = buffers(image(["kk"], { k: [0, 0, 0, 255] }), {
    specular: image(["mc"], { m: SPECULAR_PRESETS.metal, c: SPECULAR_PRESETS.cloth }),
  });
  const output = renderMultiLight(frame, 2, 1, { ambient: 0, directional });
  assert.deepEqual(rgba(output, 0), [235, 235, 235, 255]);
  assert.deepEqual(rgba(output, 1), [28, 28, 28, 255]);
  const finish = buffers(frame.diffuse, { specular: image(["ms"], { m: [200, 0, 64, 255], s: [200, 255, 64, 255] }) });
  const glancing = renderMultiLight(finish, 2, 1, { ambient: 0, directional: { ...directional, elevation: 45 } });
  assert.ok(rgba(glancing, 0)[0] > rgba(glancing, 1)[0]);
});

test("emission lights independently in a dark scene and adds a halo across transparent pixels", () => {
  const matteBlack = image([".k."], { k: [0, 0, 0, 255] });
  const frame = buffers(matteBlack, { emission: image([".e."], { e: [200, 100, 20, 128] }) });
  const dark = renderMultiLight(frame, 3, 1, { ambient: 0 });
  assert.deepEqual(rgba(dark, 1), [100, 50, 10, 255]);
  assert.deepEqual(rgba(dark, 0), [0, 0, 0, 0]);
  const bloom = renderMultiLight(frame, 3, 1, { ambient: 0, bloom: { radius: 1, intensity: 1 } });
  assert.ok(rgba(bloom, 1)[0] > 100);
  assert.ok(rgba(bloom, 0)[0] > 0 && rgba(bloom, 0)[3] > 0);
  assert.deepEqual(rgba(bloom, 0), rgba(bloom, 2));
  const emissionOnly = renderMultiLight(buffers(image(["."]), { emission: image(["e"], { e: [200, 100, 20, 128] }) }),
    1, 1, { ambient: 0 });
  assert.deepEqual(rgba(emissionOnly, 0), [200, 100, 20, 128]);
});

test("multiple point lights mix their colors and respect their individual radii", () => {
  const source = buffers(image(["wwwww"]), { specular: image(["sssss"], { s: [0, 0, 0, 255] }) });
  const lights = [
    { lx: 1.5, ly: 0.5, lz: 1, radius: 2, intensity: 0.5, color: [255, 0, 0] },
    { lx: 3.5, ly: 0.5, lz: 1, radius: 2, intensity: 0.5, color: [0, 255, 0] },
  ];
  const output = renderMultiLight(source, 5, 1, { ambient: 0, points: lights });
  assert.deepEqual(rgba(output, 1), [128, 0, 0, 255]);
  assert.deepEqual(rgba(output, 3), [0, 128, 0, 255]);
  assert.ok(rgba(output, 2)[0] > 0 && rgba(output, 2)[0] === rgba(output, 2)[1]);
  assert.throws(() => renderMultiLight(source, 5, 1, { ambient: 0, points: lights.concat(lights) }), /三盏/);
  assert.deepEqual(Object.keys(PBR_PRESETS), ["daylight", "dungeonTorch", "moonlight", "cyberNeon"]);
  assert.equal(createPbrScene("dungeonTorch", 100, 20).points[0].lx, 31);
});

test("radius-eight bloom keeps its full sum, and CRT leaves the input and alpha intact", () => {
  const pixels = image(Array(17).fill("w".repeat(17)));
  const output = new Uint8ClampedArray(pixels.length);
  addEmissionBloom(output, pixels, 17, 17, { radius: 8, intensity: 0.4 });
  assert.deepEqual(rgba(output, 8 * 17 + 8), [255, 255, 255, 102]);
  const bright = image(["www", "www"]);
  const filtered = applyCrtFilter(bright, 3, 2);
  assert.ok(rgba(filtered, 3)[0] < rgba(filtered, 0)[0]);
  assert.deepEqual(rgba(bright, 0), [255, 255, 255, 255]);
  assert.equal(rgba(filtered, 3)[3], 255);
});

test("preview returns scalar-identical pixels without a Worker and rejects after disposal", async () => {
  const material = buffers(image(["w"]));
  const scene = createPbrScene("daylight", 1, 1);
  const preview = createPbrPreview(1, 1);
  assert.deepEqual(await preview.render(material, scene), renderMultiLight(material, 1, 1, scene));
  preview.dispose();
  await assert.rejects(preview.render(material, scene), { name: "AbortError" });
});
