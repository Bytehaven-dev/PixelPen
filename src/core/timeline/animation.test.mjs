import test from "node:test";
import assert from "node:assert/strict";
import { createPlaybackPlan, nextPlaybackFrames, resolvePreviewLoop, startPlayback, observePlayback } from "./playback.ts";
import { getOnionFrames, ONION_PRESETS } from "./onion.ts";
import { insertFrame, setFrameDurations, setFrameMarker, setTimelineFps, moveFrame } from "./ops.ts";
import { blendPixels, compositeFrame, compositeFrameViewport } from "../compositor.ts";
import { createFramePool, createFrameCache } from "../frameCache.ts";

function sample() {
  const layers = ["body", "hair"].map(id => ({ id, parentId: null, kind: "raster",
    opacity: 100, visible: true, locked: false, blendMode: "normal" }));
  const pixels = n => Uint8ClampedArray.of(n, 44, 9, 120);
  const celStore = new Map([["a", pixels(8)], ["a2", pixels(8)], ["b", pixels(22)], ["c", pixels(90)]]);
  const frames = ["a", "a", "a2", null, "b", "c"].map((id, i) => ({
    id: String(i), durationMs: 100, events: [], cels: id ? { body: id, hair: i === 1 ? "b" : "c" } : {},
  }));
  return { layers, frames, width: 1, height: 1, activeFrame: 0, activeLayer: 0, tags: [], palette: [],
    paletteVariants: [], celStore, normalMap: { enabled: false, cels: {} }, metadata: { boxes: [], sockets: [] } };
}

test("normal packed RGBA blending agrees with the scalar path across all alpha pairs", () => {
  const src = new Uint8ClampedArray(256 * 256 * 4);
  const dst = new Uint8ClampedArray(src.length);
  for (let i = 0; i < 65536; i++) {
    src.set([i * 7 & 255, i >> 8, 255 - (i & 255), i >> 8], i * 4);
    dst.set([i >> 8, 255 - (i >> 8), (i * 31) & 255, i & 255], i * 4);
  }
  const reference = dst.slice();
  blendPixels(reference, Array.from(src), 100, "normal");
  blendPixels(dst, src, 100, "normal");
  assert.deepEqual(dst, reference);
});

test("repeated flat runs, cropped rows and arbitrary RGB on opaque pixels match scalar rounding", () => {
  const src = new Uint8ClampedArray(4096 * 4), dst = new Uint8ClampedArray(src.length);
  for (let i = 0; i < 4096; i++) {
    const n = i < 1024 ? (i >>> 5) : i;
    src.set([(n * 71) & 255, (n * 13) & 255, (n * 211) & 255, n % 256], i * 4);
    dst.set([(n * 83) & 255, (n * 19) & 255, (n * 29) & 255, 255], i * 4);
  }
  const expected = dst.slice();
  blendPixels(expected, Array.from(src), 100, "normal");
  blendPixels(dst, src, 100, "normal");
  assert.deepEqual(dst, expected);
  const doc = sample();
  const data = { ...doc, width: 64, height: 64, celStore: new Map([["a", dst], ["c", src]]) };
  const crop = compositeFrameViewport(data, 0, { forExport: true }, { x: 4, y: 8, w: 43, h: 24 });
  const full = compositeFrame(data, 0);
  for (let r = 0; r < 24; r++) {
    const start = ((8 + r) * 64 + 4) * 4;
    assert.deepEqual(crop.slice(r * 172, (r + 1) * 172), full.slice(start, start + 172));
  }
});

test("visible, isolated and custom onion layers skip holds and copied pixels independently", () => {
  const doc = sample();
  const custom = { ...ONION_PRESETS.motion, layers: "custom", layerIds: ["body"], after: 2 };
  const get = (i, settings) => getOnionFrames(doc, i, settings).map(f => f.frameIndex);
  assert.deepEqual(get(0, custom), [5, 4]);
  assert.deepEqual(get(0, ONION_PRESETS.motion), [1]);
  assert.deepEqual(get(4, custom), [2, 5]);
  assert.deepEqual(get(0, { ...custom, skipLinked: false }), [2, 1]);
  assert.deepEqual(get(0, { ...custom, layerIds: [] }), []);
  assert.deepEqual(get(5, ONION_PRESETS.trail), [2, 4]);
  const [prior] = getOnionFrames(doc, 4, custom);
  assert.equal(prior.distance, 1);
  assert.equal(prior.opacity, custom.opacity);
});

test("sharing cached data across edits keeps unrelated frames, but never reuses stale linked pixels", () => {
  const doc = sample();
  const pool = createFramePool();
  const cache = (d, layer = "hair") => createFrameCache({ doc: d, variant: null, layer }, pool);
  const a = cache(doc);
  const before = a.pixels(0);
  const hairOnly = a.pixels(0, ["hair"]);
  const unchanged = a.pixels(5);
  assert.equal(before, a.get(0).pixels);
  assert.equal(a.pixels(0, ["body"]), a.pixels(0, ["body"]));
  assert.notDeepEqual(before, a.pixels(0, ["body"]));
  const edited = { ...doc, celStore: new Map(doc.celStore).set("a", Uint8ClampedArray.of(255, 1, 2, 255)) };
  const b = cache(edited);
  assert.equal(b.pixels(0, ["hair"]), hairOnly);
  assert.equal(b.pixels(5), unchanged);
  for (const i of [0, 1, 2, 4, 5]) assert.deepEqual(b.pixels(i), compositeFrame(edited, i));
  assert.notDeepEqual(b.pixels(0), before);
  assert.equal(cache(doc).pixels(0), before);
  assert.notEqual(cache(doc, "body").get(5), a.get(5));
  const sorted = { ...edited, frames: edited.frames.slice().reverse() };
  assert.deepEqual(cache(sorted).pixels(4), compositeFrame(sorted, 4));
  const hidden = { ...doc, layers: doc.layers.map(l => ({ ...l, visible: false })) };
  assert.deepEqual(cache(hidden).pixels(0), new Uint8ClampedArray(4));
});

test("preview loop keeps endpoints by frame identity, supports reverse and ping-pong prefetch", () => {
  const { frames } = sample();
  const range = resolvePreviewLoop(frames, ["1", "4"]);
  assert.deepEqual([range.from, range.to], [1, 4]);
  assert.equal(resolvePreviewLoop(frames.slice(2), ["1", "4"]), undefined);
  const reversed = createPlaybackPlan(frames, { ...range, direction: "reverse" });
  assert.deepEqual(nextPlaybackFrames(reversed, 0), [3, 2, 1]);
  const ping = createPlaybackPlan(frames, { ...range, direction: "pingpong" });
  assert.deepEqual(nextPlaybackFrames(ping, 4), [2, 1, 4]);
  assert.deepEqual(nextPlaybackFrames({ ...ping, loop: false }, 4), [2]);
});

test("default FPS leaves authored durations intact until explicit frame indices are supplied", () => {
  const doc = setFrameDurations({ ...sample(), fps: 10 }, [1, 3], 325);
  const updated = setTimelineFps(doc, 4);
  assert.equal(updated.fps, 4);
  assert.equal(updated.frames, doc.frames);
  assert.equal(createPlaybackPlan(updated.frames).totalMs, 1050);
  assert.equal(insertFrame(updated, 2).frames[2].durationMs, 250);
  const partial = setTimelineFps(updated, 4, [1, 4]);
  assert.deepEqual(partial.frames.map(f => f.durationMs), [100, 250, 100, 325, 250, 100]);
  assert.equal(partial.frames[3], doc.frames[3]);
  assert.equal(setTimelineFps(partial, 4, [1, 4]), partial);
  assert.equal(partial.celStore, doc.celStore);
  const all = setTimelineFps(partial, 24, partial.frames.map((_, i) => i));
  assert.equal(all.fps, 24);
  assert.equal(createPlaybackPlan(all.frames).totalMs, 42 * all.frames.length);
});

test("FPS validation respects the 10 ms minimum and does not rewrite legacy projects on invalid input", () => {
  const doc = { ...sample(), fps: 240 };
  for (const fps of [0, -2, 1.5, 101, 240, Infinity, NaN]) {
    assert.equal(setTimelineFps(doc, fps, [1]), doc);
  }
  assert.equal(insertFrame(doc, 0).frames[0].durationMs, 10);
  assert.equal(setTimelineFps(doc, 100, [1]).frames[1].durationMs, 10);
  assert.equal(setTimelineFps(doc, 1, [1]).frames[1].durationMs, 1000);
  assert.equal(doc.frames[1].durationMs, 100);
});

test("preview rate can change mid-loop and accounts for skipped frames without changing duration", () => {
  const { frames } = sample();
  const plan = createPlaybackPlan(frames, resolvePreviewLoop(frames, ["1", "3"]));
  let time = 0, rate = .5, tick;
  const indices = [], skipped = [], rates = [];
  const unsubscribe = observePlayback(frames, session => { if (session) rates.push(session.rate); });
  const stop = startPlayback(plan, {
    onFrame(i) { indices.push(i); }, onDrop(n) { skipped.push(n); }, rate: () => rate,
  }, { now: () => time, request(fn) { tick = fn; return 1; }, cancel() {} });
  tick(time = 160);
  rate = 2;
  tick(time = 200);
  tick(time = 250);
  tick(time = 400);
  stop();
  unsubscribe();
  assert.deepEqual(indices, [1, 2, 3]);
  assert.deepEqual(rates, [.5, 2]);
  assert.deepEqual(skipped, [2]);
  assert.ok(frames.every(f => f.durationMs === 100));
});

test("frame flags accept empty notes and move with their frame independently of game events", () => {
  const initial = sample();
  const flagged = setFrameMarker(initial, 1, "");
  assert.equal(flagged.frames[1].marker, "");
  const named = setFrameMarker(flagged, 1, "  落地  ");
  const moved = moveFrame(named, 1, 4);
  assert.equal(moved.frames[4].marker, "落地");
  assert.deepEqual(moved.frames[4].events, []);
  assert.equal(setFrameMarker(named, 1, "x".repeat(161)), named);
  assert.deepEqual(setFrameMarker(named, 1), initial);
});
