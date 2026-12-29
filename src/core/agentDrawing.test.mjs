import test from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_READONLY_ERROR, AGENT_TAB_LOCKED_ERROR, agentDisplay, agentStreamUsesBaseRequest, agentWriteRejection,
  canReuseStagedAgentDraft, canSaveAgentProject, decodeStrokes, drawingDuration, needsAgentWriteConfirmation,
  resolveAgentTarget, startDrawing, streamDrawing, validateStream,
} from "./agentDrawing.ts";
import { encodeAgentStreamBaseRequest } from "./bridge.ts";
import { gunzipSync } from "node:zlib";
import { packAgentSnapshot, readAgentDelta } from "./agentDelta.ts";
import { pathKey } from "./projectAssets.ts";
import { decodeProjectPacket, encodeProjectPacket } from "./bridge.ts";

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
  const display = agentDisplay({ strokes: ink, kind: "playback" }, before);
  assert.equal(display.frame(0), 1);
  assert.equal(display.frameVersion(0), 1);
  assert.equal(display.celVersion("new"), 0);
  assert.deepEqual(display.target, { frameIndex: 0, frameId: "first", layerId: "layer", celId: "fork" });
  assert.deepEqual([...ink.preview.celStore.get("fork")], [...green, ...red]);
  assert.deepEqual(ink.tip(1), { cel: "fork", x: 1, y: 0 });
  assert.equal(ink.tip(0), null);
  ink.advance(2);
  assert.deepEqual([...ink.preview.celStore.get("new")], [...red, ...blank]);
  assert.equal(ink.tip(1), null);
  ink.advance(3);
  assert.equal(agentDisplay({ strokes: ink }, before).frameVersion(0), 3);
  assert.deepEqual(ink.preview.celStore, after.celStore);
  assert.deepEqual([...original], [...green, ...green]);
  assert.notEqual(ink.preview.celStore.get("fork"), after.celStore.get("fork"));
});

test("agent snapshot transport leaves small packets alone and preserves every byte of a large draft", async () => {
  const small = new TextEncoder().encode("PXP1").buffer;
  assert.equal(await packAgentSnapshot(small), small);
  const draft = new Uint8Array(1024 * 1024);
  draft.set(new Uint8Array(small));
  draft[draft.length - 1] = 199;
  const packed = await packAgentSnapshot(draft.buffer);
  assert.ok(packed.byteLength < draft.length);
  assert.deepEqual(gunzipSync(new Uint8Array(packed)), Buffer.from(draft));
});

function packet(updates, bindings = [], rgba = []) {
  const header = Buffer.from(JSON.stringify({ updates, bindings, tip: null }));
  const start = Math.ceil((8 + header.length) / 4) * 4;
  const bytes = new Uint8Array(start + rgba.length);
  bytes.set(Buffer.from("PXD1"));
  new DataView(bytes.buffer).setUint32(4, header.length, true);
  bytes.set(header, 8);
  bytes.set(rgba, start);
  return bytes.buffer;
}

test("stream delta keeps untouched layers and marks every updated frame, including a new linked fork", () => {
  const blank = () => new Uint8ClampedArray(8);
  const base = { width: 2, height: 1, layers: [{ id: "l", kind: "raster" }, { id: "b", kind: "raster" }],
    frames: [{ id: "a", cels: { l: "shared", b: "one" } }, { id: "b", cels: { l: "shared" } }, { id: "c", cels: {} }],
    celStore: new Map([["shared", blank()], ["one", blank()]]) };
  const { candidate } = readAgentDelta(base, packet([["one",1,1],["fork",0,2]], [[1,"l","fork"]],
    [10,20,30,255, 1,2,3,4, 20,30,40,50]));
  assert.equal(candidate.frames[0], base.frames[0]);
  assert.equal(candidate.frames[1].cels.l, "fork");
  assert.equal(base.frames[1].cels.l, "shared");
  assert.equal(candidate.celStore.get("shared"), base.celStore.get("shared"));
  assert.deepEqual([...base.celStore.get("one")], [...blank()]);
  assert.deepEqual([...candidate.celStore.get("one")], [0,0,0,0,10,20,30,255]);
  const target = { id: "test", revision: 0, activeFrame: 0, activeLayer: 0 };
  const a = streamDrawing(target, "test", undefined, candidate, 2, { cel: "fork", x: 0, y: 0 }, () => {}, base);
  const view = agentDisplay(a, base);
  assert.deepEqual([0,1,2].map(view.frameVersion), [2,2,0]);
  assert.equal(view.target.frameIndex, 1);
  assert.equal(view.celVersion("shared"), 0);
  assert.equal(agentDisplay(a, { ...base, width: 20 }), null);
  const erase = readAgentDelta(candidate, packet([["one",1,1]], [], [0,0,0,0])).candidate;
  const b = streamDrawing(target, "test", a, erase, 1, null, () => {});
  assert.deepEqual([0,1,2].map(agentDisplay(b, base).frameVersion), [3,2,0]);
  assert.equal(view.frameVersion(0), 2);
  assert.equal(readAgentDelta(erase, packet([])).candidate, erase);
});

test("invalid stream deltas cannot mutate the source or introduce unbound pixel stores", () => {
  const doc = { width: 1, height: 1, layers: [{ id: "l", kind: "raster" }],
    frames: [{ id: "a", cels: {} }], celStore: new Map() };
  assert.equal(readAgentDelta(doc, new TextEncoder().encode("PXP1....").buffer), null);
  const bytes = [0,0,0,255];
  for (const malformed of [
    packet([["c",0,1]], [[0,"l","c"]], []), packet([["c",0,1]], [], bytes),
    packet([["c",1,1]], [[0,"l","c"]], bytes), packet([["c",0,1]], [[1,"l","c"]], bytes),
    packet([["c",0,1]], [[0,"z","c"]], bytes), packet([], [], bytes),
  ]) assert.throws(() => readAgentDelta(doc, malformed));
  assert.equal(doc.celStore.size, 0);
  assert.deepEqual(doc.frames[0].cels, {});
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
  const skipped = streamDrawing(target, "Demo", step, draft, 1, null, () => {});
  assert.equal(skipped.info.opCount, 4);
  assert.deepEqual(skipped.strokes.tip(0), tip);
  const beat = streamDrawing(target, "Demo", step, draft, 0, null, () => {});
  assert.equal(beat.nextSeq, step.nextSeq);
  assert.equal(beat.info.opCount, 3);
  assert.equal(beat.streamId, step.streamId);
  assert.equal(validateStream(beat, beat.streamId, target, step.nextSeq).value, beat);
});

test("navigation keeps the stream target while identity, revision and sequence are enforced", () => {
  const closed = [];
  const target = { id: "tab", activeFrame: 0, activeLayer: 1, revision: 2 };
  const draft = { frames: [] };
  const stream = streamDrawing(target, "Demo", undefined, draft, 1, null, reason => closed.push(reason));
  const id = stream.streamId;
  assert.equal(validateStream(stream, id, target, 1).value, stream);
  assert.equal(validateStream(stream, "wrong", target).error.code, "CANCELLED");
  assert.equal(validateStream(stream, id, { ...target, id: "other" }).error.code, "CANCELLED");
  const outOfOrder = validateStream(stream, id, target, 2);
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.error.code, "OUT_OF_ORDER");
  assert.deepEqual(outOfOrder.error.details, { expected: 1, actual: 2 });
  assert.deepEqual(closed, []);
  for (const field of ["activeLayer", "activeFrame"]) {
    assert.equal(validateStream(stream, id, { ...target, [field]: 3 }, 1).value, stream);
  }
  assert.deepEqual(stream.target, { id: "tab", activeFrame: 0, activeLayer: 1, revision: 2 });
  assert.deepEqual(closed, []);
  const conflict = validateStream(stream, id, { ...target, revision: 3 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "REVISION_CONFLICT");
  assert.deepEqual(conflict.error.details, { expected: 2, actual: 3 });
  assert.deepEqual(closed, ["interrupt"]);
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

test("write confirmation covers every non-read-only request except stream heartbeats", () => {
  const step = (action) => ({ action, count: 1 });
  for (const action of ["begin", "append", "finish", "cancel", "interrupt"]) {
    assert.equal(needsAgentWriteConfirmation({ readOnly: false, step: step(action) }), true, action);
    assert.equal(needsAgentWriteConfirmation({ readOnly: true, step: step(action) }), false, action);
  }
  assert.equal(needsAgentWriteConfirmation({ readOnly: false }), true);
  assert.equal(needsAgentWriteConfirmation({ readOnly: false, step: null }), true);
  assert.equal(needsAgentWriteConfirmation({ readOnly: true }), false);
  assert.equal(needsAgentWriteConfirmation({ readOnly: false, step: step("heartbeat") }), false);
  assert.equal(needsAgentWriteConfirmation({ readOnly: true, step: step("heartbeat") }), false);
  assert.equal(needsAgentWriteConfirmation({ readOnly: true, compare: true }), false);
  assert.equal(needsAgentWriteConfirmation({ readOnly: true, open: true }), false);
});

test("a per-tab lock rejects writes with READ_ONLY while the session-wide rule wins first", () => {
  const locked = new Set(["tab-b"]);
  assert.equal(agentWriteRejection("tab-a", false, locked), null);
  assert.equal(agentWriteRejection("tab-b", false, new Set()), null);
  assert.equal(agentWriteRejection("tab-b", false, locked), AGENT_TAB_LOCKED_ERROR);
  assert.equal(AGENT_TAB_LOCKED_ERROR, "READ_ONLY: This tab is locked for Agent edits.");
  assert.equal(AGENT_READONLY_ERROR, "READ_ONLY: Live editing is disabled in the Agent hub.");
  assert.equal(agentWriteRejection("tab-a", true, locked), AGENT_READONLY_ERROR);
  assert.equal(agentWriteRejection("tab-b", true, new Set()), AGENT_READONLY_ERROR);
  assert.equal(agentWriteRejection("tab-a", true, new Set()), AGENT_READONLY_ERROR);
});

test("only stream appends use the compact request with a cached confirmed base", () => {
  const streamId = "stream-1";
  assert.equal(agentStreamUsesBaseRequest({ streamId, step: { action: "append", count: 2 } }), true);
  assert.equal(agentStreamUsesBaseRequest({ streamId, step: { action: "append", count: 0 } }), true);
  for (const action of ["begin", "finish", "cancel", "interrupt", "heartbeat"]) {
    assert.equal(agentStreamUsesBaseRequest({ streamId, step: { action, count: 0 } }), false, action);
  }
  assert.equal(agentStreamUsesBaseRequest({ step: { action: "append", count: 1 } }), false);
  assert.equal(agentStreamUsesBaseRequest({ streamId: null, step: { action: "append", count: 1 } }), false);
  assert.equal(agentStreamUsesBaseRequest({ streamId, step: null }), false);
  assert.equal(agentStreamUsesBaseRequest({ streamId }), false);
  assert.equal(agentStreamUsesBaseRequest({}), false);
});

test("compact stream base requests carry only the confirmed coordinates as UTF-8 JSON", () => {
  const header = { requestId: "req-1", tabId: "tab-1", path: "E:/art/hero.pxp", revision: 7, animate: true, streamDelta: true };
  const buffer = encodeAgentStreamBaseRequest(header, "stream-9");
  assert.ok(buffer instanceof ArrayBuffer);
  const text = new TextDecoder().decode(new Uint8Array(buffer));
  assert.equal(text, '{"format":"pixelpen-stream-base-v1","requestId":"req-1","tabId":"tab-1","path":"E:/art/hero.pxp","revision":7,"animate":true,"streamDelta":true,"streamId":"stream-9"}');
  assert.deepEqual(JSON.parse(text), {
    format: "pixelpen-stream-base-v1", requestId: "req-1", tabId: "tab-1", path: "E:/art/hero.pxp",
    revision: 7, animate: true, streamDelta: true, streamId: "stream-9",
  });
  assert.equal(buffer.byteLength, new TextEncoder().encode(text).byteLength);
  const unsaved = JSON.parse(new TextDecoder().decode(new Uint8Array(encodeAgentStreamBaseRequest(
    { ...header, path: null, animate: false, streamDelta: false, requestId: "请求-2", tabId: "标签-2" }, "stream-10",
  ))));
  assert.equal(unsaved.requestId, "请求-2");
  assert.equal(unsaved.tabId, "标签-2");
  assert.equal(unsaved.path, null);
  assert.equal(unsaved.animate, false);
  assert.equal(unsaved.streamDelta, true);
  assert.equal(unsaved.streamId, "stream-10");
  assert.notEqual(encodeAgentStreamBaseRequest(header, "stream-9"), encodeAgentStreamBaseRequest(header, "stream-9"));
});

test("a Rust-staged draft candidate is reused only when attachment rebasing kept the same document", () => {
  const candidate = { name: "hero", width: 32 };
  assert.equal(canReuseStagedAgentDraft("req-1", candidate, candidate), true);
  assert.equal(canReuseStagedAgentDraft("req-1", candidate, { ...candidate }), false);
  assert.equal(canReuseStagedAgentDraft(undefined, candidate, candidate), false);
  assert.equal(canReuseStagedAgentDraft("", candidate, candidate), false);
  assert.equal(canReuseStagedAgentDraft(null, candidate, candidate), false);
});

test("large canvas stream encode, decode and delta application stay bounded", () => {
  const width = 256, height = 256, area = width * height * 4;
  const ids = ["a", "b", "c", "d"];
  const celStore = new Map(ids.map((id, index) => {
    const pixels = new Uint8ClampedArray(area);
    for (let offset = 0; offset < area; offset += 4) {
      const pixel = offset / 4;
      pixels[offset] = (pixel + index * 13) & 255;
      pixels[offset + 1] = (pixel * 3) & 255;
      pixels[offset + 2] = index * 60;
      pixels[offset + 3] = 255;
    }
    return [id, pixels];
  }));
  const doc = {
    format: "pixel-pen", version: 1, width, height, name: "Perf", activeFrame: 0, activeLayer: 0,
    layers: [{ id: "ink", kind: "raster", liveFx: [] }],
    frames: ids.map((id, index) => ({ id: "f" + index, durationMs: 100, events: [], cels: { ink: id } })),
    tilesets: [], normalMap: { enabled: false, cels: {} }, metadata: { framePivots: {}, boxes: [] },
    palette: [], paletteVariants: [], tags: [], exportProfiles: [], celStore,
  };
  const encodeStart = performance.now();
  const full = encodeProjectPacket(doc);
  const encodeMs = performance.now() - encodeStart;
  const decodeStart = performance.now();
  const decoded = decodeProjectPacket(full).doc;
  const decodeMs = performance.now() - decodeStart;
  const delta = packet([["a", 1, 1]],[], [7, 8, 9, 255]);
  const applyStart = performance.now();
  const stepped = readAgentDelta(decoded, delta).candidate;
  const applyMs = performance.now() - applyStart;
  assert.ok(full.byteLength > 1024 * 1024);
  assert.equal(delta.byteLength < 1024, true);
  assert.deepEqual([...stepped.celStore.get("a").subarray(4, 8)], [7, 8, 9, 255]);
  assert.deepEqual([...decoded.celStore.get("a").subarray(4, 8)], [...celStore.get("a").subarray(4, 8)]);
  console.log(`[agent-perf] 256x256 x 4 cels: JS PXP1 encode ${encodeMs.toFixed(2)}ms (${full.byteLength} bytes), decode ${decodeMs.toFixed(2)}ms, PXD1 apply ${applyMs.toFixed(2)}ms (${delta.byteLength} bytes)`);
});
