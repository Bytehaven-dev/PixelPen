import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import "../../src/core/drawing/testSetup.mjs";

const { compositeFrame, prepareStrokeComposite } = await import("../../src/core/compositor.ts");
const { rasterLine } = await import("../../src/core/drawing/geometry.ts");
const { createFrameCache } = await import("../../src/core/frameCache.ts");

const path = process.argv[2];
if (!path) throw new Error("Usage: node tests/benchmarks/brush-preview-bench.mjs <stroke.pxp>");
const archive = spawnSync("python", ["-c", `
import base64
import json
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as project:
    manifest = json.loads(project.read("project.json"))
    cels = {
        name[5:-5]: base64.b64encode(project.read(name)).decode()
        for name in project.namelist()
        if name.startswith("cels/") and name.endswith(".rgba")
    }
    print(json.dumps([manifest, cels]))
`, resolve(path)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (archive.error) throw archive.error;
assert.equal(archive.status, 0, archive.stderr);
const [manifest, cels] = JSON.parse(archive.stdout);
const doc = {
  ...manifest,
  celStore: new Map(Object.entries(cels).map(([id, raw]) => [id, new Uint8ClampedArray(Buffer.from(raw, "base64"))])),
};
const { width, height, activeFrame, activeLayer } = doc;
assert.equal(width, 512);
assert.equal(height, 512);
assert.equal(doc.layers.length, 32);
assert.equal(doc.frames.length, 64);
assert.equal(doc.celStore.size, 32);
const layer = doc.layers[activeLayer];
assert.equal(layer.kind, "raster");
assert.equal(layer.clippingMask, true);
const celId = doc.frames[activeFrame].cels[layer.id];
const options = { forExport: true };

function draft(source, from, to, color) {
  const pixels = source.slice();
  for (const { x, y } of rasterLine(from, to)) pixels.set(color, (y * width + x) * 4);
  const dirty = {
    x: Math.min(from.x, to.x), y: Math.min(from.y, to.y),
    w: Math.abs(from.x - to.x) + 1, h: Math.abs(from.y - to.y) + 1,
  };
  return { pixels, dirty };
}

function stats(samples) {
  const ordered = [...samples].sort((a, b) => a - b);
  const at = (percentile) => Number(ordered[Math.ceil(ordered.length * percentile) - 1].toFixed(3));
  return { samples: ordered.length, median: at(0.5), p95: at(0.95), max: at(1) };
}

function measure(run, count) {
  return stats(Array.from({ length: count }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  }));
}

const base = prepareStrokeComposite(doc, activeFrame, layer.id, options);
assert.deepEqual(base.base.pixels, compositeFrame(doc, activeFrame, options));
const short = draft(base.base.source, { x: 230, y: 225 }, { x: 263, y: 250 }, [227, 57, 132, 255]);
const from = { x: 46, y: 40 };
const to = { x: 475, y: 467 };
const diagonal = draft(base.base.source, from, to, [227, 57, 132, 255]);
const diagonalDoc = { ...doc, celStore: new Map(doc.celStore).set(celId, diagonal.pixels) };
const diagonalPreview = base.render(diagonal.pixels, base.base, diagonal.dirty);
assert.deepEqual(diagonalPreview.pixels, compositeFrame(diagonalDoc, activeFrame, options));

let cache = base;
let current = doc;
function stroke(index) {
  const paint = draft(cache.base.source, from, to, [((index + 8) * 73) & 255, 31, 217, 255]);
  const started = performance.now();
  const preview = cache.render(paint.pixels, cache.base, paint.dirty);
  const previewMs = performance.now() - started;
  // History commits an equal buffer with a new object identity.
  current = { ...current, celStore: new Map(current.celStore).set(celId, paint.pixels.slice()) };
  const commit = performance.now();
  cache = cache.rebase(current, preview);
  assert.ok(cache);
  return { previewMs, rebaseMs: performance.now() - commit };
}
for (let i = 0; i < 30; i++) stroke(i);
const series = Array.from({ length: 160 }, (_, i) => stroke(i + 30));
assert.deepEqual(cache.base.pixels, compositeFrame(current, activeFrame, options));

const cacheInput = { doc, layer: layer.id, variant: null };
const frameCache = createFrameCache(cacheInput);
assert.deepEqual(frameCache.get(0).pixels, base.base.pixels);
assert.equal(frameCache.get(1), frameCache.get(0));

console.log(JSON.stringify({
  activeLayer: layer.id,
  uncachedPrepareMs: measure(() => createFrameCache(cacheInput).get(0), 20),
  cachedLinkedLookupMs: measure(() => frameCache.get(1), 60),
  diagonalSourceBounds: diagonal.dirty,
  diagonalWriteRegions: diagonalPreview.regions.length,
  diagonalWrittenPixels: diagonalPreview.regions.reduce((area, rect) => area + rect.w * rect.h, 0),
  fullFrameMs: measure(() => compositeFrame(diagonalDoc, activeFrame, options), 20),
  prepareMs: measure(() => prepareStrokeComposite(doc, activeFrame, layer.id, options), 20),
  shortFirstPreviewMs: measure(() => base.render(short.pixels, base.base, short.dirty), 60),
  diagonalFirstPreviewMs: measure(() => base.render(diagonal.pixels, base.base, diagonal.dirty), 60),
  diagonalSequentialPreviewMs: stats(series.map(({ previewMs }) => previewMs)),
  diagonalRebaseMs: stats(series.map(({ rebaseMs }) => rebaseMs)),
}, null, 2));
