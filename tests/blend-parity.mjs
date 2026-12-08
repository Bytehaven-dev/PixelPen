import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import "../src/core/drawing/testSetup.mjs";

const { blendPixel, blendPixels, compositeFrame } = await import("../src/core/compositor.ts");
const grid = JSON.parse(readFileSync(new URL("./fixtures/blend-grid.json", import.meta.url), "utf8"));

assert.deepEqual(grid.alphas, [0, 64, 128, 200, 255]);
assert.deepEqual(grid.opacities, [0, 35, 75, 100]);
assert.deepEqual(grid.modes.map(({ mode }) => mode), [
  "normal", "multiply", "screen", "overlay", "add", "darken", "lighten", "softLight",
  "colorDodge", "colorBurn", "color", "luminosity",
]);

const results = [];
for (const { mode, rows } of grid.modes) {
  let rowIndex = 0;
  for (const pair of grid.colors) {
    for (const dstAlpha of grid.alphas) {
      for (const srcAlpha of grid.alphas) {
        const row = rows[rowIndex++].split(" ");
        assert.equal(row.length, grid.opacities.length);
        const dst = [...pair.dst, dstAlpha];
        const src = [...pair.src, srcAlpha];
        for (const [index, opacity] of grid.opacities.entries()) {
          assert.match(row[index], /^[0-9a-f]{8}$/);
          const expected = [...Buffer.from(row[index], "hex")];
          const actual = blendPixel(dst, src, opacity, mode);
          const buffer = Uint8ClampedArray.from(dst);
          blendPixels(buffer, src, opacity, mode);
          const context = [mode, dst, src, opacity].join(" / ");
          assert.deepEqual(actual, expected, context);
          assert.deepEqual([...buffer], expected, "buffer " + context);
          results.push(actual);
        }
      }
    }
  }
  assert.equal(rowIndex, rows.length, mode);
}

const blendCount = results.length;
assert.equal(blendCount, 3600);
assert.ok(grid.scenes.length > 0, "missing layer composition goldens");
for (const { name, width, height, layers, expected } of grid.scenes) {
  const celStore = new Map();
  const cels = {};
  const manifestLayers = layers.map(({ rgba, ...layer }) => {
    if (rgba !== undefined) {
      assert.match(rgba, /^[0-9a-f]+$/);
      const pixels = Uint8ClampedArray.from(Buffer.from(rgba, "hex"));
      assert.equal(pixels.length, width * height * 4, layer.id);
      cels[layer.id] = layer.id;
      celStore.set(layer.id, pixels);
    }
    return layer;
  });
  const doc = {
    width, height, layers: manifestLayers, frames: [{ id: "sample", cels }],
    celStore, tilemapStore: new Map(), tilePixelStore: new Map(), paletteVariants: [],
  };
  const actual = compositeFrame(doc, 0);
  assert.match(expected, /^[0-9a-f]+$/);
  const golden = Buffer.from(expected, "hex");
  assert.equal(actual.length, golden.length, name);
  for (let offset = 0; offset < actual.length; offset += 4) {
    const rgba = [...actual.subarray(offset, offset + 4)];
    assert.deepEqual(rgba, [...golden.subarray(offset, offset + 4)], name + " pixel " + offset / 4);
    results.push(rgba);
  }
}

const manifest = fileURLToPath(new URL("../src-tauri/Cargo.toml", import.meta.url));
const rust = spawnSync("cargo", [
  "test", "--manifest-path", manifest, "--test", "cli_e2e",
  "blend_grid_matches_golden_bytes", "--", "--exact", "--nocapture",
], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  env: { ...process.env, PIXELPEN_PRINT_BLEND_RGBA: "1" },
  encoding: "utf8",
  timeout: 180000,
});

if (rust.error) throw rust.error;
assert.equal(rust.status, 0, rust.stdout + rust.stderr);
const payload = rust.stdout.match(/^PIXELPEN_BLEND_RGBA=(.+)$/m);
assert.ok(payload, "Rust test did not emit RGBA results");
const rustResults = JSON.parse(payload[1]);
assert.equal(rustResults.length, results.length);
let maxDelta = 0;
for (const [index, rgba] of results.entries()) {
  assert.equal(rustResults[index].length, rgba.length, "Rust channel count at vector " + index);
  for (const [channel, value] of rgba.entries()) {
    maxDelta = Math.max(maxDelta, Math.abs(value - rustResults[index][channel]));
  }
}
assert.equal(maxDelta, 0, "TS vs Rust maximum channel delta");

console.log(`12 modes, ${blendCount} blend vectors, ${grid.scenes.length} layer scenes. ${results.length * 4} RGBA bytes matched. Max channel delta: ${maxDelta}.`);
