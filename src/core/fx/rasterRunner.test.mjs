import test from "node:test";
import assert from "node:assert/strict";
import { FILTER_BATCH_TIMEOUT_MS, runRasterJob } from "./rasterRunner.ts";

const job = { kind: "invert", width: 256, height: 256, palette: [], mask: null };
const source = new Uint8ClampedArray(256 * 256 * 4);
source.set([200, 20, 10, 255]);

function mockWorkers(t) {
  const previous = globalThis.Worker;
  t.after(() => { if (previous) globalThis.Worker = previous; else delete globalThis.Worker; });
  const workers = [];
  globalThis.Worker = class {
    requests = [];
    constructor() { workers.push(this); }
    postMessage({ images }) { this.requests.push(images); }
    terminate() { this.stopped = true; }
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return workers;
}

test("a silent raster batch times out without committing partial results or preventing retry", async t => {
  const workers = mockWorkers(t);
  const images = Array(17).fill(source); // 16 buffers fit the 4 MiB transfer.
  const pending = runRasterJob(job, images);
  const worker = workers[0];
  t.mock.timers.tick(FILTER_BATCH_TIMEOUT_MS - 1);
  worker.onmessage({ data: { images: worker.requests[0] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(worker.requests.map(batch => batch.length), [16, 1]);
  t.mock.timers.tick(1);
  assert.equal(worker.stopped, undefined);
  const timedOut = assert.rejects(pending, { name: "TimeoutError" });
  t.mock.timers.tick(FILTER_BATCH_TIMEOUT_MS - 1);
  await timedOut;
  assert.ok(worker.stopped);
  worker.onmessage({ data: { images: worker.requests[1] } });
  const retry = runRasterJob(job, [source]);
  const pixels = source.slice();
  pixels[0] = 55;
  workers[1].onmessage({ data: { images: [pixels] } });
  assert.equal((await retry)[0][0], 55);
  assert.equal(source[0], 200);
  assert.ok(workers[1].stopped);
});

test("cancellation terminates an in-flight worker, explicit errors retain synchronous fallback", async t => {
  const workers = mockWorkers(t);
  const controller = new AbortController();
  const pending = runRasterJob(job, [source], controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(workers[0].stopped);
  const fallback = runRasterJob(job, [source]);
  workers[1].onerror({ preventDefault() {} });
  assert.deepEqual([...(await fallback)[0].slice(0, 4)], [55, 235, 245, 255]);
  assert.ok(workers[1].stopped);
  assert.equal(source[0], 200);
});
