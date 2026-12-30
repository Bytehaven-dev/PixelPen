import test from "node:test";
import assert from "node:assert/strict";
import { runStylePipeline } from "./bridge.ts";
import { retryStyleBatch } from "./stylePipeline.ts";

test("progress is scoped to the running batch and retries retain settings, order and successful files", async t => {
  const old = globalThis.window;
  t.after(() => { if (old === undefined) delete globalThis.window; else globalThis.window = old; });
  const options = { inputPath: "in", outputDir: "out", targetSide: 16, palette: ["#123456"],
    cleanupMaxIsland: 2, snapAlpha: false, outlineMode: "solid", exportPng: false };
  const original = structuredClone(options);
  const plan = ["a", "b", "c"].map(id => ({ input: "in/" + id + ".png", outputPxp: "out/" + id + ".pxp" }));
  const progress = [];
  const events = [];
  const calls = [];
  let conflict = false;
  globalThis.window = { __TAURI_INTERNALS__: {
    transformCallback(handler) { return events.push(handler) - 1; },
    async invoke(command, args) {
      assert.equal(command, "run_style_pipeline");
      assert.deepEqual(args.options, original);
      calls.push(args);
      if (conflict) throw new Error("output exists");
      const work = args.retry ?? args.approved;
      events[args.onProgress.id]({ index: 0, message: { completed: 0, total: work.length, file: work[0].input } });
      assert.equal(progress.at(-1).total, work.length);
      return { processed: work.length, succeeded: 1, failed: work.length - 1, retry: work.slice(1),
        entries: work.map(({ input }, i) => ({ input, success: i === 0, attempt: calls.length })) };
    },
  }};
  const notify = value => progress.push(value);
  const first = await runStylePipeline(options, plan, undefined, notify);
  events[0]({ index: 1, message: { completed: 1, total: 3, file: "old" } });
  assert.equal(progress.length, 1);
  conflict = true;
  await assert.rejects(retryStyleBatch({ options, report: first }, notify), /output exists/);
  assert.deepEqual(first.retry, plan.slice(1));
  conflict = false;
  const second = await retryStyleBatch({ options, report: first }, notify);
  const last = await retryStyleBatch({ options, report: second }, notify);
  assert.deepEqual(calls.map(call => call.retry), [undefined, plan.slice(1), plan.slice(1), plan.slice(2)]);
  assert.deepEqual(progress.map(row => row.total), [3, 2, 1]);
  assert.deepEqual(last.entries.map(entry => entry.attempt), [1, 3, 4]);
  assert.equal(last.entries[0], first.entries[0]);
  assert.deepEqual([last.processed, last.succeeded, last.failed], [3, 3, 0]);
  assert.equal(await retryStyleBatch({ options, report: last }, notify), last);
  assert.equal(calls.length, 4);
});
