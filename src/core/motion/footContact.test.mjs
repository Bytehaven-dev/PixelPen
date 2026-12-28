import test from "node:test";
import assert from "node:assert/strict";
import { emptyFootCheck, measureContacts } from "./footContact.ts";

const frames = [100, 200, 150, 100, 50].map((durationMs, i) => ({ id: "f" + i, durationMs }));
const fixed = { x: 12, y: 24, angle: 0 };
function project(keyframes, framePivots = {}) {
  return { width: 32, height: 32, frames,
    metadata: { pivot: { x: 0.5, y: 1, normalized: true }, framePivots,
      sockets: [{ id: "sole", keyframes }] } };
}
const planted = { socketId: "sole", frames: frames.map(f => f.id) };

test("stationary contact ignores silhouette, and flags only the displaced frame", () => {
  const doc = project({ 0: fixed, 2: { ...fixed, x: 14 }, 3: fixed });
  const { samples } = measureContacts(doc, planted, 0, 1);
  assert.deepEqual(samples.filter(p => p.exceeds).map(p => [p.index, p.dx]), [[2, 2]]);
  assert.equal(measureContacts(doc, planted, 0, 2).samples.some(p => p.exceeds), false);
  assert.deepEqual(measureContacts(doc, emptyFootCheck().left, 0, 0).samples, []);
});

test("root movement integrates uneven frame times, signed speed and each frame's pivot", () => {
  const doc = project({ 0: fixed, 1: { ...fixed, x: 11 }, 2: { x: 10, y: 22, angle: 0 } },
    { 2: { x: 17, y: 30, normalized: false } });
  const track = { ...planted, frames: ["f0","f1","f2"] };
  assert.deepEqual(measureContacts(doc, track, 10, 0).samples.map(p => p.distance), [0,0,0]);
  assert.equal(measureContacts(doc, track, -10, 1).samples[1].dx, -2);
});

test("missing poses are reported, airborne frames and separate footfalls reset contact", () => {
  const track = { ...planted, frames: ["f0", "f1", "f3", "f4"] };
  const doc = project({ 1: fixed, 2: { ...fixed, x: 100 }, 3: { ...fixed, x: 26 }, 4: { ...fixed, x: 26, y: 26 } });
  const { samples, missing } = measureContacts(doc, track, 0, 0);
  assert.deepEqual(missing, [0]);
  assert.deepEqual(samples.map(p => [p.index, p.start, p.distance]), [[1,1,0],[3,3,0],[4,3,2]]);
  assert.deepEqual(measureContacts(doc, { ...track, socketId: "deleted" }, 0, 1).missing, [0,1,3,4]);
});
