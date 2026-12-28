import test from "node:test";
import assert from "node:assert/strict";
import { createLivePreviewPlan, previewStepForFrame } from "./livePreview.ts";
import { observePlayback, startPlayback } from "./playback.ts";

const frames = [100, 150, 50].map(durationMs => ({ durationMs }));
const a = { from: 0, to: 1, direction: "forward", loop: true };
const b = { from: 2, to: 2, direction: "forward", loop: true };

function play(plan, startStep = 0) {
  const seen = [], skipped = [];
  let tick, finished = false;
  const stop = startPlayback(plan, {
    startStep,
    onFrame(index, step) { seen.push([index, plan.steps[step].slot]); },
    onDrop(n) { skipped.push(n); },
    onFinish() { finished = true; },
  }, { now: () => 0, request(fn) { tick = fn; return 1; }, cancel() { tick = undefined; } });
  return { seen, skipped, stop, finished: () => finished, advance: ms => tick(ms) };
}

test("queued repeats have separate steps even at adjacent identical frames and loop boundaries", () => {
  const plan = createLivePreviewPlan(frames, [b, b, a, b]);
  assert.equal(plan.totalMs, 400);
  const clock = play(plan);
  for (const ms of [50, 100, 200, 350, 400, 450]) clock.advance(ms);
  assert.deepEqual(clock.seen, [[2, 0], [2, 1], [0, 2], [1, 2], [2, 3], [2, 0], [2, 1]]);
  assert.deepEqual(clock.skipped, []);
  clock.stop();
});

test("resume preserves the ping-pong return leg and the exact queue occurrence", () => {
  const ping = { ...a, to: 2, direction: "pingpong" };
  const plan = createLivePreviewPlan(frames, [ping, ping]);
  const step = previewStepForFrame(plan, 1, 8);
  assert.equal(step, 8);
  const clock = play(plan, step);
  for (const ms of [149, 150, 250]) clock.advance(ms);
  assert.deepEqual(clock.seen, [[1, 1], [0, 1], [0, 0]]);
  assert.deepEqual(clock.skipped, []);
  clock.stop();
  assert.equal(previewStepForFrame(plan, 2, 1), 2);
  assert.equal(previewStepForFrame(plan, -1, 1), -1);
});

test("single reverse playback finishes once and leaves the editor audio transport alone", () => {
  const sessions = [];
  const off = observePlayback(frames, session => sessions.push(session));
  const plan = createLivePreviewPlan(frames, [{ ...a, direction: "reverse", loop: false }]);
  const clock = play(plan, 99);
  clock.advance(150);
  clock.advance(249);
  assert.equal(clock.finished(), false);
  clock.advance(250);
  assert.equal(clock.finished(), true);
  assert.deepEqual(clock.seen, [[1, 0], [0, 0]]);
  assert.deepEqual(sessions, [null]);
  off();
  assert.equal(createLivePreviewPlan(frames, []).totalMs, 300);
});
