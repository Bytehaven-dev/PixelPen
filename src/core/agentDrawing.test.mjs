import test from "node:test";
import assert from "node:assert/strict";
import { canSaveAgentProject, decodeStrokes, drawingDuration, resolveAgentTarget, startDrawing, streamDrawing, validateStream } from "./agentDrawing.ts";
import { pathKey } from "./projectAssets.ts";

test("an explicit agent target beats a pinned tab, which beats focus, never fall back after a mismatch", () => {
  const a = { id: "id-a", path: "E:/a.pxp" };
  const b = { id: "id-b", path: "E:/b.pxp" };
  const find = (input, assigned = a.id, active = b.id) =>
    resolveAgentTarget([a, b], active, assigned, input, pathKey);
  assert.equal(find({}), a);
  assert.equal(find({}, null), b);
  assert.equal(find({}, null, null), undefined);
  assert.equal(find({}, "gone"), undefined);
  assert.equal(find({ tabId: b.id }), b);
  assert.equal(find({ path: "E:/B.pxp" }), b);
  assert.equal(find({ tabId: a.id, path: "E:/b.pxp" }), undefined);
  assert.equal(find({ tabId: "gone" }), undefined);
});

test("ordered ink updates handle changed cel IDs, independent frames, overwrites and transparent pixels", () => {
  const green = [0, 255, 0, 255], red = [255, 0, 0, 255], blank = [0, 0, 0, 0];
  const original = new Uint8ClampedArray([...green, ...green]);
  const before = { width: 2, height: 1, frames: [{ id: "first", cels: { layer: "original" } }],
    celStore: new Map([["original", original]]) };
  const after = { width: 2, height: 1,
    frames: [{ id: "other", cels: { layer: "new" } }, { id: "first", cels: { layer: "fork" } }],
    celStore: new Map([["fork", new Uint8ClampedArray([...green, ...blank])], ["new", new Uint8ClampedArray([...red, ...blank])]]) };
  const data = Buffer.from([1,0,0,0, ...red, 0,0,16,0, ...red, 1,0,0,0, ...blank]).toString("base64");
  const ink = decodeStrokes(JSON.stringify({ cels: ["fork","new"], data }), before, after);
  assert.equal(ink.frameIndex("first"), 1);
  assert.equal(ink.length, 3);
  ink.advance(1);
  assert.deepEqual([...ink.preview.celStore.get("fork")], [...green, ...red]);
  assert.deepEqual(ink.tip(1), { cel: "fork", x: 1, y: 0 });
  assert.equal(ink.tip(0), null);
  ink.advance(2);
  assert.deepEqual([...ink.preview.celStore.get("new")], [...red, ...blank]);
  assert.equal(ink.tip(1), null);
  ink.advance(3);
  assert.deepEqual(ink.preview.celStore, after.celStore);
  assert.deepEqual([...original], [...green, ...green]);
  assert.notEqual(ink.preview.celStore.get("fork"), after.celStore.get("fork"));
});

test("desktop speed, explicit durations and instant opt-out work together", () => {
  const normal = drawingDuration(200, "normal");
  assert.equal(drawingDuration(200, "slow"), normal * 2);
  assert.equal(drawingDuration(200, "fast"), Math.round(normal / 2));
  assert.equal(drawingDuration(200, "fast", 1800), 1800);
  assert.equal(drawingDuration(200, "instant", 1800), 0);
  assert.equal(drawingDuration(200, "normal", 0), 0);
  assert.equal(drawingDuration(0, "slow"), 0);
  assert.equal(drawingDuration(524288, "slow"), 12000);
});

test("cancellation and skipping belong to distinct jobs without any mounted canvas", async () => {
  const strokes = { length: 15, advance() {} };
  const a = startDrawing(strokes, 5000, "A");
  const b = startDrawing(strokes, 5000, "B");
  const c = startDrawing(strokes, 15, "C");
  a.cancel();
  b.skip();
  assert.deepEqual(await Promise.all([a.finished, b.finished, c.finished]), ["cancelled", "skipped", "completed"]);
});

test("stream steps expose the new frame immediately and retain no simulated progress", () => {
  const target = { id: "tab", activeFrame: 0, activeLayer: 1, revision: 2 };
  const draft = { frames: [{ id: "frame", cels: { layer: "paint" } }] };
  const tip = { cel: "paint", x: 2, y: 4 };
  const start = streamDrawing(target, "Demo", undefined, draft, 0, null, () => {});
  const step = streamDrawing(target, "Demo", start, draft, 3, tip, () => {});
  assert.equal(step.streamId, start.streamId);
  assert.match(start.recoveryId, /^agent-/);
  assert.equal(step.recoveryId, start.recoveryId);
  assert.notEqual(step.recoveryId, streamDrawing(target, "Demo", undefined, draft, 0, null, () => {}).recoveryId);
  assert.equal(start.info.savedOpCount, 0);
  assert.equal(step.info.savedOpCount, 3);
  assert.equal(step.nextSeq, 2);
  assert.equal(step.info.opCount, 3);
  assert.equal(step.info.durationMs, undefined);
  assert.equal(step.strokes.preview, draft);
  assert.equal(start.strokes.tip(0), null);
  assert.deepEqual(step.strokes.tip(step.strokes.frameIndex("frame")), tip);
  assert.equal(step.strokes.frameIndex("other"), -1);
});

test("only the matching stream, sequence, frame, layer and revision may advance the draft", () => {
  const closed = [];
  const target = { id: "tab", activeFrame: 0, activeLayer: 1, revision: 2 };
  const draft = { frames: [] };
  const stream = streamDrawing(target, "Demo", undefined, draft, 1, null, reason => closed.push(reason));
  const id = stream.streamId;
  assert.equal(validateStream(stream, id, target, 1), stream);
  assert.throws(() => validateStream(stream, "wrong", target), /CANCELLED/);
  assert.throws(() => validateStream(stream, id, { ...target, id: "other" }), /CANCELLED/);
  assert.throws(() => validateStream(stream, id, target, 2), /OUT_OF_ORDER/);
  assert.deepEqual(closed, []);
  for (const field of ["activeLayer", "activeFrame", "revision"]) {
    assert.throws(() => validateStream(stream, id, { ...target, [field]: 3 }), /REVISION_CONFLICT/);
  }
  assert.deepEqual(closed, ["interrupt", "interrupt", "interrupt"]);
});

test("only an explicitly finished stream on a clean versioned project may write the source", () => {
  const point = Symbol();
  const tab = { path: "hero.pxp", diskVersion: "123-45", revision: 4, savedRevision: 4, history: { point }, savedPoint: point };
  assert.equal(canSaveAgentProject(tab, false), true);
  assert.equal(canSaveAgentProject(tab, true), false);
  for (const change of [{ path: null }, { diskVersion: undefined }, { diskConflict: true }, { revision: 5, savedPoint: null }]) {
    assert.equal(canSaveAgentProject({ ...tab, ...change }, false), false);
  }
});
