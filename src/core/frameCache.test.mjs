import test from "node:test";
import assert from "node:assert/strict";
import { createFrameCache } from "./frameCache.ts";
import { compositeFrame, prepareStrokeComposite, prepareStrokeData } from "./compositor.ts";
import { applyRasterFilter } from "./fx/rasterJob.ts";
import { runRasterJob } from "./fx/rasterRunner.ts";

function project(size = 8) {
  const layer = id => ({ id, kind: "raster", visible: true, locked: false, opacity: 100, blendMode: "normal", parentId: null });
  const buffer = (r, a) => {
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([r, 20, 45, a], i);
    return pixels;
  };
  const cels = [
    { back: "x", mask: "y", ink: "z" },
    { ink: "z", mask: "y", back: "x" },
    { back: "x", mask: "y", ink: "w" },
    { back: "x", mask: "y" },
    { back: "x", mask: "y", ink: "x" },
    { back: "z", mask: "y", ink: "w" },
  ];
  return { width: size, height: size, layers: [layer("back"), layer("mask"), { ...layer("ink"), clippingMask: true }],
    frames: cels.map((cels, i) => ({ id: "f" + i, cels })), palette: [], paletteVariants: [],
    celStore: new Map([["x",buffer(10,255)], ["y",buffer(200,150)], ["z",buffer(140,200)], ["w",buffer(70,120)]]) };
}

test("shared, edited, blank and cross-layer linked Cels match full rendering and subsequent brush commits", () => {
  const doc = project();
  const cache = createFrameCache({ doc, layer: "ink", variant: null });
  assert.equal(cache.get(0), cache.get(1));
  for (const i of [0, 1, 2, 3, 4, 5, 0, 2]) {
    const prepared = cache.get(i);
    assert.deepEqual(prepared.pixels, compositeFrame(doc, i));
    const brush = prepareStrokeComposite(doc, i, "ink", { forExport: true }, structuredClone(prepared));
    const id = doc.frames[i].cels.ink;
    if (!id) continue;
    const edited = doc.celStore.get(id).slice();
    edited.set([223, 13, 76, 255], 4);
    const next = { ...doc, celStore: new Map(doc.celStore).set(id, edited) };
    const patch = brush.render(edited);
    assert.deepEqual(patch.pixels, compositeFrame(next, i));
    assert.deepEqual(brush.rebase(next, patch).base.pixels, patch.pixels);
    assert.deepEqual(cache.get(i).pixels, compositeFrame(doc, i));
  }
});

test("frame cache respects the byte budget, including clip and backdrop buffers", () => {
  const doc = project();
  const input = { doc, layer: "ink", variant: null };
  const tiny = createFrameCache(input, 1);
  assert.deepEqual(tiny.get(0).pixels, compositeFrame(doc, 0));
  assert.equal(tiny.bytes, 0);
  const limited = createFrameCache(input, 1024);
  const first = limited.get(0);
  for (const index of [2,3,4,5]) {
    assert.deepEqual(limited.get(index).pixels, compositeFrame(doc, index));
    assert.ok(limited.bytes <= 1024);
  }
  assert.notEqual(first, limited.get(0));
});

test("prefetch uses a single worker queue, ignores disposed replies and falls back on failure", t => {
  const doc = project(320);
  const cache = createFrameCache({ doc, layer: "ink", variant: null });
  const previous = globalThis.Worker;
  t.after(() => { if (previous) globalThis.Worker = previous; else delete globalThis.Worker; });
  const requests = [];
  let worker;
  globalThis.Worker = class {
    constructor() { worker = this; }
    postMessage(msg) { requests.push(msg); }
    terminate() { this.stopped = true; }
  };
  cache.get(0);
  cache.prefetch(0);
  cache.prefetch(0);
  assert.equal(requests.length, 1);
  const frame = requests[0].frame;
  const data = prepareStrokeData(doc, frame, "ink");
  worker.onmessage({ data: { frame, data } });
  assert.equal(cache.get(frame), data);
  cache.dispose();
  assert.ok(worker.stopped);
  const bytes = cache.bytes;
  worker.onmessage({ data: { frame: 2, data } });
  assert.equal(cache.bytes, bytes);
  const second = createFrameCache({ doc, layer: "ink", variant: null });
  second.get(0);
  second.prefetch(0);
  worker.onerror({ preventDefault() {} });
  assert.ok(worker.stopped);
  assert.deepEqual(second.get(frame).pixels, compositeFrame(doc, frame));
});

test("raster jobs preserve source buffers, selections and cancellation on the synchronous fallback", async () => {
  const image = Uint8ClampedArray.of(1, 2, 3, 255, 7, 8, 9, 255);
  const mask = { bounds: { x: 0, y: 0, w: 1, h: 1 }, mask: Uint8Array.of(1) };
  const job = { kind: "invert", width: 2, height: 1, mask, palette: [] };
  const [next] = await runRasterJob(job, [image]);
  assert.deepEqual(next, applyRasterFilter(job, image));
  assert.deepEqual([...next], [254,253,252,255,7,8,9,255]);
  assert.equal(image[0], 1);
  await assert.rejects(runRasterJob(job, [image], AbortSignal.abort()), { name: "AbortError" });
});
