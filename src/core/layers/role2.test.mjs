import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "../drawing/testSetup.mjs";
import { flags, pixels, project, raster, selected, values } from "./projectFixture.mjs";

const { blendPixel, blendPixels, compositeFrame } = await import("../compositor.ts");
const { flattenAll, isLayerEffectivelyVisible, mergeVisible, toggleSolo } = await import("./index.ts");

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

const fixtureDoc = () => ({
  ...structuredClone(fixtures.scene.manifest),
  celStore: new Map(Object.entries(fixtures.scene.celStore).map(([id, bytes]) => [id, pixels(...bytes)])),
});
const v4Doc = () => ({
  ...structuredClone(v4.scene.manifest),
  celStore: new Map(Object.entries(v4.scene.celStore).map(([id, bytes]) => [id, pixels(...bytes)])),
  tilemapStore: new Map(Object.entries(v4.scene.tilemapStore).map(([id, cells]) => [id, Uint32Array.from(cells)])),
  tilePixelStore: new Map(Object.entries(v4.scene.tilePixelStore).map(([id, bytes]) => [id, pixels(...bytes)])),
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
  function rustMatrix() {
    const dir = process.env.PIXELPEN_BLEND_FIXTURES;
    if (dir) return readFileSync(join(dir, "blend-v4.rgba"));
    const testArgs = ["blend::tests::v4_matrix", "--exact", "--nocapture"];
    const rust = spawnSync("cargo", [
      "test", "--locked", "--manifest-path", fileURLToPath(new URL("../../../src-tauri/Cargo.toml", import.meta.url)),
      "--bin", "pixelpen", "--", ...testArgs,
    ], {
      cwd: fileURLToPath(new URL("../../..", import.meta.url)),
      env: { ...process.env, PIXELPEN_PRINT_ROLE2_RGBA: "1" }, encoding: "utf8", timeout: 180000,
    });
    if (rust.error) throw rust.error;
    assert.equal(rust.status, 0, rust.stdout + rust.stderr);
    const match = rust.stdout.match(/^PIXELPEN_ROLE2_RGBA=([\da-f]+)$/m);
    assert.ok(match, "Rust test did not emit RGBA bytes");
    return Buffer.from(match[1], "hex");
  }

  v4Test("TS and Rust match all v4 matrix and rendered bytes", () => {
    const bytes = v4OutputBytes();
    assert.deepEqual(rustMatrix(), bytes);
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
