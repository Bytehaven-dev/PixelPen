import assert from "node:assert/strict";
import test from "node:test";
import { buildAtlasPreview } from "../atlasPreview.ts";
import { decodeProjectPacket, encodeProjectPacket, previewExportProfile, publishExportProfile } from "../bridge.ts";
import { compositeFrame } from "../compositor.ts";
import { image, rgba } from "../drawing/testSetup.mjs";
import { resolveExportPacking } from "../exportProfile.ts";
import { newRasterLayer } from "../layers/edit.ts";
import { createPlaybackPlan } from "../timeline/playback.ts";
import { defaultMetadata, defaultTileConfig, getMaterialMaps, MAX_SIDE, withMaterialMaps } from "../types.ts";
import { bakeLighting, supportsLightingBake } from "./bakeLighting.ts";
import { readMaterialFrame, setMaterialChannelEnabled } from "./materialOps.ts";
import { createPbrScene, renderMultiLight } from "./multiLight.ts";

const packing = { layout: "stripH", scale: 1, trim: true, dedup: true, padding: 0, extrude: 0, pot: false, layerSplit: "merged" };
const scene = {
  ...createPbrScene("cyberNeon", 4, 2), invertY: true, crt: { grille: 0.3, scanline: 0.5 },
  bloom: { radius: 1, intensity: 1.25 },
};
function fixture() {
  const ink = newRasterLayer("ink", "Ink");
  const hidden = { ...newRasterLayer("guide", "Guide"), visible: false };
  const overlay = { ...newRasterLayer("shade", "Shade"), opacity: 40, blendMode: "multiply" };
  return withMaterialMaps({
    format: "pixel-pen", version: 1, name: "Glow", width: 4, height: 2, fps: 10, activeFrame: 2, activeLayer: 1,
    layers: [ink, overlay, hidden], tileConfig: defaultTileConfig(),
    frames: [0, 1, 2, 3, 4].map(i => ({
      id: "f" + i, durationMs: 40 + i * 23, events: [], cels: { ink: "base", shade: "overlay", guide: i ? "base" : "glow" },
    })),
    tags: [{ id: "spin", name: "Spin", from: 1, to: 3, direction: "pingpong", loop: true, color: "#FFFFFF" }],
    metadata: { ...defaultMetadata(), animationPlays: 7, tagPlays: { spin: 1 } },
    palette: ["#FF0000"], paletteVariants: [{ id: "mint", name: "Mint", colors: ["#29D890"] }],
    customBrushes: [{ id: "stamp", name: "Stamp", celId: "stamp", w: 1, h: 1, tintMode: "original", spacing: 1 }],
    exportProfiles: [{ id: "saved", name: "Saved", target: "png-sheet", outputDir: ".", baseName: "glow",
      autoSyncOnSave: true, engineOptions: {}, packingOptions: packing }],
    celStore: new Map([
      ["base", image([".rr.", ".rw."])], ["overlay", image([".b..", "...."])], ["stamp", image(["b"])],
      ["bump", image([".xx.", ".xx."], { x: [128, 240, 190, 255] })],
      ["glow", image(["...e", "...."], { e: [255, 128, 4, 137] })],
      ["glass", image([".xx.", ".xx."], { x: [245, 110, 64, 255] })],
    ]),
  }, { normalEnabled: true, emissionEnabled: true, specularEnabled: true,
    cels: { normal: { f1: "bump" }, emission: { f2: "glow" }, specular: { f3: "glass" } } });
}

test("lighting bake matches the preview across skins, material-only changes, transparent glow, Bloom and CRT", async () => {
  const doc = fixture();
  const original = structuredClone(doc);
  const baked = await bakeLighting({ doc, scene, variantId: "mint" });
  assert.deepEqual(doc, original);
  assert.equal(baked.layers.length, 1);
  assert.equal(baked.activeLayer, 0);
  assert.equal(baked.celStore.size, 4);
  assert.deepEqual(baked.frames[0].cels, baked.frames[4].cels);
  assert.deepEqual(baked.paletteVariants, []);
  assert.deepEqual(baked.exportProfiles, []);
  assert.equal(baked.customBrushes, undefined);
  assert.deepEqual(getMaterialMaps(baked), { normalEnabled: false, emissionEnabled: false, specularEnabled: false,
    cels: { normal: {}, emission: {}, specular: {} } });
  for (const index of doc.frames.keys()) {
    const diffuse = compositeFrame(doc, index, { forExport: true, variantId: "mint" });
    const preview = renderMultiLight(readMaterialFrame(doc, index, diffuse), doc.width, doc.height, scene);
    assert.deepEqual(compositeFrame(baked, index), preview);
  }
  assert.notDeepEqual(compositeFrame(baked, 0), renderMultiLight(readMaterialFrame(doc, 0), 4, 2, scene));
  assert.equal(rgba(compositeFrame(baked, 2), 3)[3], 137);
  assert.ok(rgba(compositeFrame(baked, 2), 7)[3] > 0);
  const atlas = buildAtlasPreview(baked, packing);
  assert.equal(atlas.rects[2].w, 3);
  assert.equal(atlas.rects[4].duplicateOf, 0);
  assert.equal(atlas.vramBytes, atlas.width * atlas.height * 4);
  const off = await bakeLighting({ doc: setMaterialChannelEnabled(doc, "emission", false), scene, variantId: null });
  assert.deepEqual(off.frames[2].cels, off.frames[0].cels);
  assert.equal(rgba(compositeFrame(off, 2), 3)[3], 0);
});

test("current frame and tag only render their requested range and preserve native indices, timing and playback", async () => {
  const doc = fixture();
  doc.frames[0].cels.ink = "unavailable";
  const request = { doc, scene, variantId: null };
  const current = await bakeLighting({ ...request, frame: 2 });
  assert.equal(current.celStore.size, 1);
  assert.equal(current.activeFrame, 2);
  assert.deepEqual(current.frames.map(f => Object.keys(f.cels).length), [0, 0, 1, 0, 0]);
  const tag = await bakeLighting({ ...request, tagId: "spin" });
  assert.deepEqual(tag.frames.map(f => Object.keys(f.cels).length), [0, 1, 1, 1, 0]);
  assert.deepEqual(compositeFrame(tag, 2), compositeFrame(current, 2));
  assert.deepEqual(tag.frames.map(f => f.durationMs), doc.frames.map(f => f.durationMs));
  assert.equal(tag.metadata.animationPlays, 7);
  const clip = createPlaybackPlan(tag.frames, tag.tags[0], tag.metadata.tagPlays.spin);
  assert.deepEqual(clip.steps.map(step => step.frameIndex), [1, 2, 3, 2, 1]);
  assert.equal(clip.loop, false);
  for (const invalid of [{ frame: -1 }, { frame: 5 }, { frame: 1.5 }, { tagId: "missing" }, { tagId: "spin", frame: 2 },
    { variantId: "missing" }, { doc: { ...doc, width: MAX_SIDE + 1 } }]) {
    await assert.rejects(bakeLighting({ ...request, ...invalid }), RangeError);
  }
});

test("large composites keep shadow, glow, skin and CRT pixels identical across render bands", async () => {
  const size = 256;
  const ink = new Uint8ClampedArray(size * size * 4), glow = ink.slice();
  const at = 127 * size + 127;
  ink.set([255, 0, 0, 255], at * 4);
  glow.set([80, 200, 30, 200], at * 4);
  const layers = Array.from({ length: 16 }, (_, i) => newRasterLayer("layer" + i, "Layer " + i));
  layers[0].liveFx = [{ id: "offset", kind: "dropShadow", enabled: true, color: "#6699AA", opacity: 50, offsetX: 0, offsetY: 2 }];
  const doc = withMaterialMaps({ ...fixture(), layers, width: size, height: size, activeFrame: 0, tags: [],
    metadata: defaultMetadata(), frames: [{ id: "f", durationMs: 55, events: [], cels: { layer0: "ink" } }],
    customBrushes: [], celStore: new Map([["ink", ink], ["glow", glow]]) },
  { normalEnabled: false, emissionEnabled: true, specularEnabled: false, cels: { normal: {}, emission: { f: "glow" }, specular: {} } });
  const diffuse = compositeFrame(doc, 0, { forExport: true, variantId: "mint" });
  assert.ok(rgba(diffuse, at + size * 2)[3] > 0);
  const preview = renderMultiLight(readMaterialFrame(doc, 0, diffuse), size, size, scene);
  assert.ok(rgba(preview, at + size)[3] > 0);
  const baked = await bakeLighting({ doc, scene, variantId: "mint" });
  assert.deepEqual(compositeFrame(baked, 0), preview);
});

test("bake preflights expanded linked frames before reading pixels and cancels in-flight worker renders", async t => {
  const doc = fixture();
  const large = { ...doc, width: MAX_SIDE, height: MAX_SIDE, frames: Array.from({ length: 65 }, (_, i) => ({
    id: "b" + i, durationMs: 100, events: [], cels: { ink: "i" + i % 9, shade: "s" + Math.floor(i / 9) },
  })) };
  large.celStore = { get() { assert.fail("over-budget output must not be rendered"); } };
  await assert.rejects(bakeLighting({ doc: large, scene, variantId: null }), /像素上限|pixel limit/);
  const previous = globalThis.Worker;
  t.after(() => { if (previous) globalThis.Worker = previous; else delete globalThis.Worker; });
  let sent = 0, stopped = 0;
  globalThis.Worker = class {
    postMessage() { sent++; }
    terminate() { stopped++; }
  };
  const controller = new AbortController();
  const pending = bakeLighting({ doc, scene, variantId: null }, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(sent, 1);
  assert.equal(stopped, 1);
});

test("all six baked media paths use identical reviewed and published PXP1 data, leaving ordinary exports intact", async t => {
  const doc = fixture();
  const before = encodeProjectPacket(doc);
  const calls = [], approved = [{ path: "out", version: "v1", conflict: null, size: null, firstFrame: 0, lastFrame: 4 }];
  const originalWindow = globalThis.window;
  t.after(() => { if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow; });
  globalThis.window = { __TAURI_INTERNALS__: { invoke(command, bytes) {
    const { doc, destination } = decodeProjectPacket(bytes);
    calls.push({ command, doc, payload: JSON.parse(destination) });
    return Promise.resolve(command === "preview_export_profile" ? approved : { success: true });
  } } };
  for (const [target, range] of [["png-sheet", { frame: 2 }], ["png-sheet", {}], ["png-sequence", {}],
    ["gif", { tagId: "spin" }], ["apng", {}], ["webp", { frame: 2 }]]) {
    assert.equal(supportsLightingBake(target), true);
    const baked = await bakeLighting({ doc, scene, variantId: "mint", ...range });
    const profile = { ...doc.exportProfiles[0], target, autoSyncOnSave: false,
      packingOptions: resolveExportPacking(target, packing, range.frame !== undefined).output };
    const options = { paletteMode: "diffuse", ...range };
    const files = await previewExportProfile(baked, "A.pxp", profile, options);
    await publishExportProfile(baked, "A.pxp", profile, options, files);
    const [preview, published] = calls.splice(0);
    assert.deepEqual([preview.command, published.command], ["preview_export_profile", "publish_export_profile"]);
    assert.deepEqual(preview.doc, published.doc);
    assert.deepEqual(published.payload, { ...preview.payload, approved });
    assert.deepEqual(published.payload.options, options);
    assert.deepEqual(getMaterialMaps(published.doc), getMaterialMaps(baked));
    assert.deepEqual(compositeFrame(published.doc, 2), compositeFrame(baked, 2));
  }
  for (const target of ["godot-spriteframes", "unity-2d", "tiled-tmx", "aseprite-json"]) {
    assert.equal(supportsLightingBake(target), false);
  }
  assert.deepEqual(encodeProjectPacket(doc), before);
  await previewExportProfile(doc, "A.pxp", doc.exportProfiles[0], { paletteMode: "lut" });
  assert.equal(getMaterialMaps(calls[0].doc).emissionEnabled, true);
  assert.equal(calls[0].payload.options.paletteMode, "lut");
  assert.equal(calls[0].doc.exportProfiles[0].autoSyncOnSave, true);
});
