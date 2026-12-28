import test from "node:test";
import assert from "node:assert/strict";
import { agentDisplay, decodeStrokes, streamDrawing } from "../../core/agentDrawing.ts";
import { thumbnailSlices } from "../../core/frameThumbnail.ts";
import { countCelReferences } from "../../core/timeline/ops.ts";
import { celHasInk, createAgentThumbnails, createCelProjection, revealOffset } from "./agentPreview.ts";

const red = [255, 0, 0, 255], blue = [0, 0, 255, 255], clear = [0, 0, 0, 0];
const frame = (id, cels = {}) => ({ id, cels, durationMs: 125, events: [] });
function project() {
  return {
    width: 1, height: 1, palette: [], paletteVariants: [], normalMap: { enabled: false, cels: {} },
    layers: ["ink", "glow"].map(id => ({ id, kind: "raster", visible: true, opacity: 100, parentId: null, blendMode: "normal" })),
    frames: [frame("a", { ink: "shared" }), frame("b"), frame("c", { ink: "shared" })],
    celStore: new Map([["shared", Uint8ClampedArray.from(red)]]),
  };
}

test("coverage follows alpha including partial opacity and playback erasure in the same buffer", () => {
  const pixels = Uint8ClampedArray.from([...clear, 255, 255, 255, 0]);
  assert.equal(celHasInk(undefined), false);
  assert.equal(celHasInk(pixels), false);
  pixels[7] = 1;
  assert.equal(celHasInk(pixels, 1), true);
  pixels[7] = 0;
  assert.equal(celHasInk(pixels, 2), false);
});

test("playback detaches only reached cels and keeps links in committed frame order through insertions", () => {
  const before = project();
  const after = { ...before,
    frames: [frame("new"), frame("a", { ink: "shared" }), frame("b"), frame("c", { ink: "fork", glow: "spark" })],
    celStore: new Map([...before.celStore, ["fork", Uint8ClampedArray.from(clear)], ["spark", Uint8ClampedArray.from(red)]]),
  };
  const data = Buffer.from([0, 0, 0, 0, ...red, 0, 0, 16, 0, ...blue, 0, 0, 16, 0, ...clear]).toString("base64");
  const strokes = decodeStrokes(JSON.stringify({ cels: ["spark", "fork"], data }), before, after);
  const display = () => agentDisplay({ strokes }, before);
  const projectFrames = createCelProjection(before.frames, display());
  assert.equal(projectFrames(display()), before.frames);
  strokes.advance(1);
  const first = projectFrames(display());
  assert.equal(first.length, 3);
  assert.equal(first[0], before.frames[0]);
  assert.deepEqual(first[2].cels, { ink: "shared", glow: "spark" });
  assert.equal(countCelReferences({ ...before, frames: first }).get("shared"), 2);
  strokes.advance(2);
  const detached = projectFrames(display());
  assert.deepEqual(detached[2].cels, { ink: "fork", glow: "spark" });
  assert.equal(countCelReferences({ ...before, frames: detached }).get("shared"), 1);
  const pixels = display().doc.celStore.get("fork");
  assert.ok(celHasInk(pixels, display().celVersion("fork")));
  strokes.advance(3);
  assert.equal(projectFrames(display()), detached);
  assert.equal(celHasInk(pixels, display().celVersion("fork")), false);
  assert.equal(projectFrames(null), before.frames);
  assert.deepEqual(before.frames[2].cels, { ink: "shared" });
  assert.deepEqual([...before.celStore.get("shared")], red);
});

test("a single accepted stream step can change several frames away from the active frame", () => {
  const before = project();
  const draft = { ...before,
    frames: [before.frames[0], frame("b", { ink: "new" }), frame("c", { ink: "fork" })],
    celStore: new Map([...before.celStore, ["fork", Uint8ClampedArray.from(clear)], ["new", Uint8ClampedArray.from(blue)]]),
  };
  const target = { id: "tab", revision: 3, activeFrame: 0, activeLayer: 0 };
  const job = streamDrawing(target, "ink", undefined, draft, 2, { cel: "fork", x: 0, y: 0 }, () => {}, before);
  const display = agentDisplay(job, before);
  const frames = createCelProjection(before.frames, display)(display);
  assert.deepEqual(frames.map(frame => frame.cels.ink), ["shared", "new", "fork"]);
  assert.deepEqual(frames.map((_, i) => display.frameVersion(i)), [0, 2, 2]);
  assert.equal(display.target.frameIndex, 2);
  assert.equal(job.target.activeFrame, 0);
  assert.equal(celHasInk(draft.celStore.get(frames[2].cels.ink), display.celVersion("fork")), false);
});

test("card and drag ghost share a bounded, cancellable thumbnail queue across frame versions", t => {
  const raf = globalThis.requestAnimationFrame, cancel = globalThis.cancelAnimationFrame;
  const queue = new Map();
  let seq = 0;
  globalThis.requestAnimationFrame = callback => { queue.set(++seq, callback); return seq; };
  globalThis.cancelAnimationFrame = id => queue.delete(id);
  t.after(() => {
    if (raf) globalThis.requestAnimationFrame = raf; else delete globalThis.requestAnimationFrame;
    if (cancel) globalThis.cancelAnimationFrame = cancel; else delete globalThis.cancelAnimationFrame;
  });
  function flush() {
    while (queue.size) {
      const [id, callback] = queue.entries().next().value;
      queue.delete(id);
      callback();
    }
  }
  const request = createAgentThumbnails(), doc = project(), seen = [];
  const slices = () => thumbnailSlices(doc, 0, null, 1, 1);
  const receive = pixels => seen.push(pixels);
  const release = request("a/1", slices(), receive);
  request("a/1", slices(), pixels => seen.push(pixels));
  assert.equal(queue.size, 1);
  flush();
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  assert.deepEqual([...seen[0]], red);
  release();
  request("a/1", slices(), receive);
  assert.equal(seen[2], seen[0]);
  doc.celStore.get("shared").set(blue);
  request("a/2", slices(), receive);
  flush();
  assert.deepEqual([...seen[3]], blue);
  assert.deepEqual([...seen[0]], red);
  const stop = request("a/3", slices(), receive);
  stop();
  assert.equal(queue.size, 0);
  assert.equal(seen.length, 4);
  for (let i = 3; i <= 33; i++) request("a/" + i, slices(), receive);
  flush();
  request("a/33", slices(), receive);
  assert.equal(queue.size, 0);
  const evicted = request("a/1", slices(), receive);
  assert.equal(queue.size, 1);
  evicted();
});

test("reveal only scrolls far enough to show the target beyond sticky headers", () => {
  assert.equal(revealOffset(120, 500 - 105, 200, 54), 120);
  assert.equal(revealOffset(120, 500 - 105, 40, 54), 40);
  assert.equal(revealOffset(0, 500 - 105, 511 * 54, 54), 512 * 54 - 395);
  assert.equal(revealOffset(0, 180 - 20, 24 + 32 + 63 * 25, 25), 24 + 32 + 64 * 25 - 160);
  assert.equal(revealOffset(0, 46, 120, 83), 120);
});
