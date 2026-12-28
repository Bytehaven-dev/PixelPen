import test from "node:test";
import assert from "node:assert/strict";
import { alignFramesToGround, applyPositionPlan, planFrameAlignment, planLayerTween, tweenLayerPosition } from "./ops.ts";
import { previousFrameIndex } from "./frameDiff.ts";
import { defaultMetadata } from "../types.ts";

const layer = (id, props) => ({ id, name: id, kind: "raster", visible: true, parentId: null, ...props });
function image(x, y, alpha = 255) {
  const out = new Uint8ClampedArray(6 * 6 * 4);
  out.set([99, 55, 33, alpha], (y * 6 + x) * 4);
  return out;
}
function fixture(props) {
  return {
    width: 6, height: 6, layers: [layer("art", props)], activeLayer: 0, activeFrame: 0,
    metadata: { ...defaultMetadata(), pivot: { x: 3, y: 6, normalized: false } },
    frames: ["a", "b", "b"].map((art, n) => ({ id: "f" + n, cels: { art } })),
    celStore: new Map([["a", image(1, 1)], ["b", image(2, 2, 79)]]),
    normalMap: { enabled: false, cels: {} },
  };
}
const at = (doc, frame, key = "art") => doc.celStore.get(doc.frames[frame].cels[key]);

test("tween and alignment respect alpha, ancestor lock, hidden layers and inactive slots", () => {
  for (const props of [{ alphaLock: true }, { locked: true }, { visible: false },
    { parentId: "locked" }, { parentId: "hidden" }, { parentId: "slot" }]) {
    const doc = fixture(props);
    doc.layers.push(layer("locked", { kind: "group", locked: true }), layer("hidden", { kind: "group", visible: false }),
      layer("slot", { kind: "group", groupMode: "slot" }), layer("other", { parentId: "slot" }));
    assert.equal(tweenLayerPosition(doc, "art", 0, 2, 1, 0), doc);
    assert.equal(alignFramesToGround(doc, [0, 1], "pivotCenter"), doc);
  }
});

test("hidden cels follow visible alignment only by choice, exact crop counts require consent", () => {
  const doc = fixture();
  doc.layers.push(layer("shadow", { visible: false }), layer("ink", { alphaLock: true }));
  doc.celStore.set("s", image(1, 5, 1));
  for (const frame of doc.frames) Object.assign(frame.cels, { shadow: "s", ink: "a" });
  const normal = planFrameAlignment(doc, [0, 1], "pivotCenter");
  assert.deepEqual(normal.hidden, ["shadow"]);
  assert.deepEqual(normal.protectedLayers, ["ink"]);
  assert.equal(normal.clippedPixels, 0);
  assert.equal(at(applyPositionPlan(doc, normal), 0, "shadow"), at(doc, 0, "shadow"));
  const opted = planFrameAlignment(doc, [0, 1, 1], "pivotCenter", true);
  assert.equal(opted.clippedPixels, 2);
  assert.deepEqual([...opted.clippedFrames], [0, 1]);
  assert.equal(applyPositionPlan(doc, opted), doc);
  const next = applyPositionPlan(doc, opted, true);
  assert.deepEqual(at(next, 0, "shadow"), new Uint8ClampedArray(144));
  assert.equal(at(next, 2, "shadow"), at(doc, 2, "shadow"));
  assert.equal(at(next, 0, "ink"), at(doc, 0, "ink"));
  assert.deepEqual(at(next, 1), image(3, 5, 79));
  assert.deepEqual(at(next, 2), image(2, 2, 79));
});

test("frame pivots use document fallback and share the same coordinate convention", () => {
  const doc = fixture();
  doc.metadata.framePivots = { 1: { x: 2 / 6, y: 4 / 6, normalized: true } };
  const defaults = alignFramesToGround(doc, [0, 1], "pivotCenter");
  const effective = alignFramesToGround(doc, [0, 1], "framePivotCenter");
  assert.deepEqual(at(defaults, 1), image(3, 5, 79));
  assert.deepEqual(at(effective, 0), image(3, 5));
  assert.deepEqual(at(effective, 1), image(2, 3, 79));
});

test("a tween counts nonempty destinations and clipped corners once, rejects stale and empty sources", () => {
  const doc = fixture();
  const plan = planLayerTween(doc, "art", 0, 2, -2, -2, "linear");
  assert.equal(plan.overwritten, 2);
  assert.deepEqual([...plan.clippedFrames], [2]);
  assert.equal(plan.clippedPixels, 1);
  assert.equal(applyPositionPlan(doc, plan), doc);
  const after = applyPositionPlan(doc, plan, true);
  assert.deepEqual(at(after, 1), image(0, 0));
  assert.deepEqual(at(after, 2), new Uint8ClampedArray(144));
  const changed = { ...doc, layers: [layer("art", { alphaLock: true })] };
  assert.equal(applyPositionPlan(changed, plan, true), changed);
  doc.celStore.set("a", image(0, 0, 0));
  assert.equal(tweenLayerPosition(doc, "art", 0, 2, 0, 0), doc);
});

test("previous-frame review wraps to the last frame only on multi-frame documents", () => {
  assert.equal(previousFrameIndex(0, 1), -1);
  assert.equal(previousFrameIndex(0, 6), 5);
  assert.equal(previousFrameIndex(3, 6), 2);
});
