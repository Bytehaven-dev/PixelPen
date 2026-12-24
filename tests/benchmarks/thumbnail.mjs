// Run with node --import ./src/core/drawing/testSetup.mjs tests/benchmarks/thumbnail.mjs
// Compare rendering work only, with no playback cache, browser idle waits or painting.
import assert from "node:assert/strict";
import { compositeFrameViewport } from "../../src/core/compositor.ts";
import { pixelWords } from "../../src/core/drawing/pixels.ts";
import { thumbnailSlices } from "../../src/core/frameThumbnail.ts";

function fixture(side, count) {
  const layers = [], celStore = new Map(), cels = {};
  for (let layer = 0; layer < count; layer++) {
    const id = "l" + layer;
    layers.push({ id, kind: "raster", parentId: null, blendMode: "normal", visible: true, opacity: 100 });
    cels[id] = id;
    const pixels = new Uint8ClampedArray(side * side * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = (i + layer) % 256;
      pixels[i + 1] = (i >> 8) % 256;
      pixels[i + 2] = (i * layer) % 256;
      pixels[i + 3] = (i + layer) % 7 === 0 ? 127 : (i + layer) % 5 === 0 ? 255 : 0;
    }
    celStore.set(id, pixels);
  }
  return { width: side, height: side, layers, frames: [{ id: "f", cels }], palette: [], paletteVariants: [], celStore };
}

// The v1.4.5 timeline sampled 32 × 32 viewport tiles at pixel centers.
function tiled(doc, w, h) {
  const { width, height } = doc;
  const output = new Uint8ClampedArray(w * h * 4);
  const words = pixelWords(output);
  for (let y = 0; y < height; y += 32) for (let x = 0; x < width; x += 32) {
    const right = Math.min(x + 32, width), bottom = Math.min(y + 32, height);
    const firstX = Math.max(0, Math.ceil(x * w / width - .5)), lastX = Math.ceil(right * w / width - .5);
    const firstY = Math.max(0, Math.ceil(y * h / height - .5)), lastY = Math.ceil(bottom * h / height - .5);
    if (firstX >= lastX || firstY >= lastY) continue;
    const tile = compositeFrameViewport(doc, 0, { variantId: null, forExport: true }, { x, y, w: right - x, h: bottom - y });
    const pixels = pixelWords(tile);
    for (let ty = firstY; ty < lastY; ty++) {
      const row = (Math.floor((ty + .5) * height / h) - y) * (right - x);
      for (let tx = firstX; tx < lastX; tx++) words[ty * w + tx] = pixels[row + Math.floor((tx + .5) * width / w) - x];
    }
  }
  return output;
}

function sample(doc, w, h) {
  const task = thumbnailSlices(doc, 0, null, w, h);
  let result = task.next();
  while (!result.done) result = task.next();
  return result.value;
}

function median(render, doc, expected) {
  const times = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    const pixels = render(doc, 56, 56);
    const ms = performance.now() - start;
    assert.deepEqual(pixels, expected);
    times.push(ms);
  }
  return Number(times.sort((a, b) => a - b)[3].toFixed(3));
}

const results = [];
for (const side of [512, 1024]) {
  const doc = fixture(side, 8);
  const expected = tiled(doc, 56, 56);
  assert.deepEqual(sample(doc, 56, 56), expected);
  results.push({ side, layers: 8, outputSide: 56, runs: 7, identical: true,
    tiledMedianMs: median(tiled, doc, expected), sampledMedianMs: median(sample, doc, expected) });
}
console.log(JSON.stringify({ node: process.version, results }, null, 2));
