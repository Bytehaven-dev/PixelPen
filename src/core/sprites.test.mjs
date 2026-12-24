import assert from "node:assert/strict";
import test from "node:test";
import { image, rect } from "./drawing/testSetup.mjs";
import { newRasterLayer } from "./layers/edit.ts";
import { createSelectionMask, emptySelection } from "./selection/mask.ts";
import { captureSprite, centered, checkPlacement, frameIndexes, insertSprite, origin, renderSprite, spriteProject, spriteSequence } from "./sprites.ts";
import { spriteInfo } from "./spriteLibrary.ts";

function scene() {
  const frame = (id, durationMs, cels) => ({ id, cels, durationMs, events: [] });
  return {
    width: 5, height: 3, activeLayer: 0, activeFrame: 0, fps: 8,
    normalMap: { enabled: false, cels: {} }, palette: ["#ff0000"], paletteVariants: [],
    frames: [frame("a", 80, { ink: "cel_1" }), frame("b", 200, {}), frame("c", 145, { ink: "cel_2" })],
    layers: [newRasterLayer("ink", "Ink")],
    celStore: new Map([["cel_1", image([".....", ".rg..", "....."])], ["cel_2", image([".....", ".....", "...b."])]])
  };
}

test("capture trims the union, retaining offsets, empty frames, timing and the source pixels", async () => {
  const doc = scene();
  const sprite = await captureSprite(doc, [0, 1, 2], null, null, true);
  assert.deepEqual([sprite.x, sprite.y, sprite.w, sprite.h], [1, 1, 3, 2]);
  assert.deepEqual(renderSprite(sprite, 0), image(["rg.", "..."]));
  assert.equal(renderSprite(sprite, 1), null);
  assert.deepEqual(renderSprite(sprite, 2), image(["...", "..b"]));
  const info = spriteInfo(sprite, "Run", "Player");
  assert.deepEqual([info.bytes, info.count, info.thumbnail.pixels.length], [12, 3, 24]);
  const project = spriteProject({ ...scene(), celStore: new Map() }, sprite, "Run");
  assert.equal(project.layers.length, 1);
  assert.deepEqual(project.frames.map(frame => frame.durationMs), [80, 200, 145]);
  assert.deepEqual(project.frames[1].cels, {});
  assert.deepEqual([...project.celStore.values()], [image(["rg.", "..."]), image(["...", "..b"])]);
  assert.deepEqual(doc, scene());
});

test("an irregular mask cuts holes in the composite, untrimmed margins remain and empty selections fail safely", async () => {
  const doc = scene();
  const mask = createSelectionMask(rect(1, 1, 3, 2), Uint8Array.of(1, 0, 1, 0, 1, 0));
  const sprite = await captureSprite(doc, [0, 2], mask, null, false);
  assert.deepEqual(renderSprite(sprite, 0), image(["r..", "..."]));
  assert.equal(renderSprite(sprite, 1), null);
  assert.deepEqual(doc, scene());
  await assert.rejects(captureSprite(doc, [0], emptySelection(), null, true), RangeError);
  await assert.rejects(captureSprite(doc, [1], null, null, true), RangeError);
  await assert.rejects(captureSprite(doc, [0], null, null, true, null, AbortSignal.abort()), { name: "AbortError" });
});

test("selected group honors hidden children and variants while excluding unrelated layers", async () => {
  const doc = scene();
  doc.layers = [newRasterLayer("base", "Other"), { ...newRasterLayer("g", "Folder"), kind: "group" },
    newRasterLayer("ink", "Ink", "g"), { ...newRasterLayer("off", "Hidden", "g"), visible: false }];
  doc.frames[0].cels = { ink: "cel_1", base: "cel_2", off: "cel_2" };
  doc.paletteVariants = [{ id: "v", name: "Winter", colors: ["#ffffff"] }];
  const sprite = await captureSprite(doc, [0], null, ["g"], true, "v");
  assert.deepEqual(renderSprite(sprite, 0), image(["wg"]));
  const merged = await captureSprite(doc, [0], null, null, true);
  assert.deepEqual(renderSprite(merged, 0), image(["rg.", "..b"]));
  doc.layers[1].visible = false;
  await assert.rejects(captureSprite(doc, [0], null, ["ink"], true), RangeError);
});

test("sequence extends the timeline once, preserving existing cels, metadata and durations", async () => {
  const doc = scene();
  doc.activeFrame = 2;
  doc.frames[2].events.push({ name: "land" });
  const sprite = await captureSprite(doc, [0, 1, 2], null, null, true);
  const placed = insertSprite(doc, sprite, "Run", spriteSequence(doc, sprite, "once", []), centered(sprite, rect(0, 0, 5, 3)));
  const layer = placed.layers[placed.activeLayer].id;
  assert.deepEqual(placed.frames.map(f => f.durationMs), [80, 200, 145, 200, 145]);
  assert.deepEqual(placed.frames[2].events, [{ name: "land" }]);
  assert.deepEqual(placed.frames[3].events, []);
  assert.equal(placed.frames[2].cels.ink, "cel_2");
  assert.equal(placed.celStore.get("cel_2"), doc.celStore.get("cel_2"));
  assert.deepEqual(placed.celStore.get(placed.frames[4].cels[layer]), image([".....", "...b.", "....."]));
  assert.equal(placed.activeFrame, 2);
  assert.equal(new Set(placed.frames.map(f => f.id)).size, 5);
  assert.equal(doc.frames.length, 3);
  assert.equal(doc.layers.length, 1);
});

test("non-contiguous selections stay in timeline order and looped copies are independently editable", async () => {
  const doc = scene(), ids = ["c", "a", "c", "absent"];
  const sprite = await captureSprite(doc, [0], null, null, true);
  assert.deepEqual(frameIndexes(doc, "selected", ids), [0, 2]);
  const sequence = spriteSequence(doc, sprite, "selected", ids);
  assert.deepEqual(sequence, [{ target: 0, source: 0 }, { target: 2, source: 0 }]);
  const placed = insertSprite(doc, sprite, "Ink", sequence, origin);
  const layer = placed.layers[placed.activeLayer].id;
  const idsAfter = placed.frames.map(f => f.cels[layer]);
  assert.equal(idsAfter[1], undefined);
  assert.notEqual(idsAfter[0], idsAfter[2]);
  assert.notEqual(placed.celStore.get(idsAfter[0]), placed.celStore.get(idsAfter[2]));
  assert.equal(placed.frames[1], doc.frames[1]);
  assert.equal(spriteSequence(doc, sprite, "all", []).length, 3);
});

test("mirror around the shared bounds, crop partial hits and reject placements without visible pixels", async () => {
  const doc = scene();
  const sprite = await captureSprite(doc, [0, 2], null, null, true);
  const flip = { x: 0, y: 0, flipX: true, flipY: true };
  assert.deepEqual(renderSprite(sprite, 0, 3, 2, flip), image(["...", ".gr"]));
  assert.deepEqual(renderSprite(sprite, 1, 3, 2, flip), image(["b..", "..."]));
  assert.deepEqual(renderSprite(sprite, 0, 1, 1, { ...origin, x: -1 }), image(["g"]));
  const seq = spriteSequence(doc, sprite, "still", [], 1);
  assert.deepEqual(seq, [{ target: 0, source: 1 }]);
  assert.throws(() => insertSprite(doc, sprite, "Out", seq, { ...origin, x: 4 }), RangeError);
  assert.deepEqual(doc, scene());
});

test("layer, frame and pixel limits are checked before allocating destination cels", async () => {
  const doc = scene();
  const sprite = await captureSprite(doc, [0, 2], null, null, true);
  const seq = spriteSequence(doc, sprite, "once", []);
  assert.throws(() => checkPlacement({ ...doc, layers: Array(64).fill(doc.layers[0]) }, sprite, seq), RangeError);
  assert.throws(() => checkPlacement(doc, sprite, [{ source: 1, target: 512 }]), RangeError);
  assert.throws(() => checkPlacement({ ...doc, width: 1024, height: 1024 }, sprite,
    Array.from({ length: 63 }, (_, target) => ({ target, source: 0 }))), RangeError);
});
