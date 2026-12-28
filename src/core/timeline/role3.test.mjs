
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    return next(specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier, context);
  },
});
const { defaultMetadata, defaultTileConfig } = await import("../types.ts");
const { createPlaybackPlan, getPlaybackPosition, startPlayback } = await import("./playback.ts");
const { DEFAULT_ONION_SETTINGS, getOnionFrames } = await import("./onion.ts");
const {
  canPasteCels, clearCels, copyCels, deleteFrame, duplicateFrame, getCelId, insertFrame, linkCels,
  moveCels, pasteCels, reorderFrames, reverseFrames, setFrameDurations, unlinkCel,
} = await import("./ops.ts");
const {
  addBox, addFrameEvent, addSocket, getBoxesAtFrame, getSocketAtFrame, getSocketsAtFrame, removeBox,
  removeFrameEvent, removeSocket, removeSocketKeyframe, setPivotInPixels, setSocketKeyframe, transformMetadata,
  updateBox, updateFrameEvent, updateSocket,
} = await import("../metadata/index.ts");
const { layoutSlice9 } = await import("../metadata/slice9.ts");

const durationFrames = [100, 210, 50].map((durationMs) => ({ durationMs }));
const pingpong = { from: 0, to: 2, direction: "pingpong", loop: true };
const tag = { id: "tag", name: "walk", from: 1, to: 3, direction: "forward", loop: true, color: "#669966" };
const pose = (x, y = 4, angle = 0) => ({ x, y, angle });
const box = {
  id: "box", kind: "hitbox", name: "sword", fromFrame: 1, toFrame: 3,
  rect: { x: 1, y: 2, w: 3, h: 4 }, props: { damage: 20 },
};
const raster = {
  id: "art", name: "角色", kind: "raster", parentId: null, visible: true,
  opacity: 100, locked: false, alphaLock: false, blendMode: "normal",
};

function fixture() {
  return {
    format: "pixel-pen", version: 1, name: "Test", width: 1, height: 1, fps: 8,
    palette: [], paletteVariants: [], activeFrame: 2, activeLayer: 0, layers: [raster],
    frames: Array.from({ length: 6 }, (_, index) => ({
      id: "f" + index, durationMs: 125, cels: { art: "c" + index }, events: index === 2 ? [{ name: "step", payload: "grass" }] : [],
    })),
    tags: [tag],
    metadata: { ...defaultMetadata(), boxes: [box], sockets: [{ id: "hand", name: "hand", keyframes: { 1: pose(1), 3: pose(3) } }] },
    tileConfig: defaultTileConfig(), normalMap: { enabled: true, cels: { f2: "n2" } }, exportProfiles: [],
    celStore: new Map(Array.from({ length: 6 }, (_, index) => ["c" + index, Uint8ClampedArray.of(index, 0, 0, 255)])
      .concat([["n2", Uint8ClampedArray.of(128, 128, 255, 255)]])),
  };
}

test("ping-pong does not repeat endpoints across loops and respects each frame duration", () => {
  const plan = createPlaybackPlan(durationFrames, pingpong);
  assert.deepEqual(plan.steps, [
    { frameIndex: 0, endMs: 100 }, { frameIndex: 1, endMs: 310 },
    { frameIndex: 2, endMs: 360 }, { frameIndex: 1, endMs: 570 },
  ]);
  for (const [time, frameIndex] of [[0, 0], [99, 0], [100, 1], [309, 1], [310, 2], [360, 1], [570, 0], [670, 1]]) {
    assert.deepEqual(getPlaybackPosition(plan, time), { frameIndex, finished: false });
  }
  assert.deepEqual(createPlaybackPlan(durationFrames, { ...pingpong, from: 1, to: 1 }).steps, [{ frameIndex: 1, endMs: 210 }]);
});

test("one-shot holds the final frame for its own duration and stops after an irregular animation tick", () => {
  let scheduled;
  const clock = {
    now: () => 50,
    request: (callback) => { scheduled = callback; return 1; },
    cancel: () => { scheduled = undefined; },
  };
  const seen = [];
  const plan = createPlaybackPlan(durationFrames, { ...pingpong, loop: false });
  const stop = startPlayback(plan, { onFrame: (index) => seen.push(index), onFinish: () => seen.push("finish") }, clock);
  assert.equal(plan.totalMs, 670);
  for (const time of [60, 149, 151, 359, 361, 412, 620, 718, 726]) {
    const callback = scheduled;
    scheduled = undefined;
    callback(time);
  }
  assert.deepEqual(seen, [0, 1, 2, 1, 0, "finish"]);
  assert.equal(scheduled, undefined);
  stop();
});

test("reverse starts at to, and cancelling a loop cancels its queued callback", () => {
  const plan = createPlaybackPlan(durationFrames, { from: 1, to: 2, direction: "reverse", loop: false });
  assert.deepEqual(plan.steps.map(({ frameIndex }) => frameIndex), [2, 1]);
  assert.deepEqual(getPlaybackPosition(plan, 260), { frameIndex: 1, finished: true });
  let request;
  const seen = [];
  const stop = startPlayback(plan, { onFrame: (index) => seen.push(index) }, {
    now: () => 0,
    request: (callback) => { request = callback; return 9; },
    cancel: (id) => { assert.equal(id, 9); },
  });
  stop();
  request(1000);
  assert.deepEqual(seen, [2]);
});

test("inserts and deletes maintain inclusive Tag and Box spans and anchored socket keys", () => {
  const doc = fixture();
  const inserted = insertFrame(doc, 2);
  assert.deepEqual([inserted.tags[0].from, inserted.tags[0].to], [1, 4]);
  assert.deepEqual([inserted.metadata.boxes[0].fromFrame, inserted.metadata.boxes[0].toFrame], [1, 4]);
  assert.deepEqual(inserted.metadata.sockets[0].keyframes, { 1: pose(1), 4: pose(3) });
  assert.equal(inserted.frames[2].durationMs, 125);
  assert.deepEqual(inserted.frames[2].cels, {});
  const deletedKey = deleteFrame(inserted, 1);
  assert.deepEqual([deletedKey.tags[0].from, deletedKey.tags[0].to], [1, 3]);
  assert.deepEqual([deletedKey.metadata.boxes[0].fromFrame, deletedKey.metadata.boxes[0].toFrame], [1, 3]);
  assert.equal(getSocketAtFrame(deletedKey.metadata.sockets[0], 2), null);
  assert.deepEqual(getSocketAtFrame(deletedKey.metadata.sockets[0], 4), pose(3));
  assert.equal(deletedKey.celStore.has("c1"), false);
  assert.equal(doc.frames.length, 6);

  const beforeStart = insertFrame(doc, 1);
  assert.deepEqual([beforeStart.tags[0].from, beforeStart.tags[0].to], [2, 4]);
  const afterEnd = insertFrame(doc, 4);
  assert.deepEqual([afterEnd.tags[0].from, afterEnd.tags[0].to], [1, 3]);
  const removeSpan = deleteFrame({ ...doc, tags: [{ ...tag, from: 1, to: 1 }], metadata: {
    ...doc.metadata, boxes: [{ ...box, fromFrame: 1, toFrame: 1 }],
  } }, 1);
  assert.deepEqual(removeSpan.tags, []);
  assert.deepEqual(removeSpan.metadata.boxes, []);
});

test("duplication copies duration, events, normal buffers and explicit keys, including at the end of a span", () => {
  const fixtureDoc = fixture();
  const doc = setFrameDurations(fixtureDoc, [2], 87);
  const duplicate = duplicateFrame(doc, 2);
  const frame = duplicate.frames[3];
  assert.equal(frame.durationMs, 87);
  assert.deepEqual(frame.events, [{ name: "step", payload: "grass" }]);
  assert.notEqual(frame.cels.art, "c2");
  assert.deepEqual(duplicate.celStore.get(frame.cels.art), doc.celStore.get("c2"));
  assert.notEqual(duplicate.celStore.get(frame.cels.art), doc.celStore.get("c2"));
  const normalId = duplicate.normalMap.cels[frame.id];
  assert.notEqual(normalId, "n2");
  assert.deepEqual(duplicate.celStore.get(normalId), doc.celStore.get("n2"));
  assert.equal(deleteFrame(duplicate, 3).celStore.has(normalId), false);
  const duplicateKey = duplicateFrame(doc, 3);
  assert.equal(duplicateKey.tags[0].to, 4);
  assert.equal(duplicateKey.metadata.boxes[0].toFrame, 4);
  assert.deepEqual(duplicateKey.metadata.sockets[0].keyframes, { 1: pose(1), 3: pose(3), 4: pose(3) });
});

test("reordered Tags cover their members, Boxes split on gaps, and sockets follow frame identities", () => {
  const doc = fixture();
  const reordered = reorderFrames(doc, [1, 0, 2, 4, 3, 5]);
  assert.deepEqual([reordered.tags[0].from, reordered.tags[0].to], [0, 4]);
  assert.deepEqual(reordered.metadata.boxes.map(({ fromFrame, toFrame }) => [fromFrame, toFrame]), [[0, 0], [2, 2], [4, 4]]);
  assert.equal(reordered.metadata.boxes[0].id, "box");
  assert.equal(new Set(reordered.metadata.boxes.map(({ id }) => id)).size, 3);
  assert.deepEqual(reordered.metadata.sockets[0].keyframes, { 0: pose(1), 4: pose(3) });
  assert.equal(reordered.activeFrame, 2);
  assert.deepEqual(getBoxesAtFrame(reordered.metadata, 1), []);
  const reversed = reverseFrames(doc, 1, 4);
  assert.deepEqual(reversed.frames.map(({ id }) => id), ["f0", "f4", "f3", "f2", "f1", "f5"]);
  assert.deepEqual(reversed.metadata.sockets[0].keyframes, { 2: pose(3), 4: pose(1) });
  assert.deepEqual(reversed.normalMap, doc.normalMap);
  assert.equal(reorderFrames(doc, [0, 0, 2, 3, 4, 5]), doc);
});

test("linked cells share buffers, unlink makes a byte-for-byte copy, and clearing retains needed buffers", () => {
  const doc = fixture();
  const linked = linkCels(doc, "art", [1, 0, 1, -1]);
  assert.equal(getCelId(linked.frames[0], "art"), "c1");
  assert.equal(getCelId(linked.frames[1], "art"), "c1");
  assert.equal(linked.celStore.has("c0"), false);
  const unlinked = unlinkCel(linked, "art", 0);
  const id = unlinked.frames[0].cels.art;
  assert.notEqual(id, "c1");
  assert.deepEqual(unlinked.celStore.get(id), unlinked.celStore.get("c1"));
  assert.notEqual(unlinked.celStore.get(id), unlinked.celStore.get("c1"));
  const cells = [0, 1].map((frameIndex) => ({ layerId: "art", frameIndex }));
  const cleared = clearCels(linked, [cells[0]]);
  assert.equal(cleared.celStore.has("c1"), true);
  const empty = clearCels(linked, cells);
  const sharedBlank = linkCels(empty, "art", [0, 1]);
  assert.equal(sharedBlank.frames[0].cels.art, sharedBlank.frames[1].cels.art);
  assert.deepEqual(sharedBlank.celStore.get(sharedBlank.frames[0].cels.art), Uint8ClampedArray.of(0, 0, 0, 0));
});

test("pasting retains internal links and moving overlapping cells is atomic", () => {
  const cell = (frameIndex) => ({ layerId: "art", frameIndex });
  const doc = linkCels(fixture(), "art", [0, 1]);
  const clipboard = copyCels(doc, [cell(0), cell(1)]);
  const pasted = pasteCels(doc, clipboard, cell(2));
  assert.equal(pasted.frames[2].cels.art, pasted.frames[3].cels.art);
  assert.notEqual(pasted.frames[2].cels.art, "c0");
  assert.deepEqual(pasted.celStore.get(pasted.frames[2].cels.art), doc.celStore.get("c0"));
  const moved = moveCels(doc, [cell(0), cell(1)], cell(1));
  assert.equal(getCelId(moved.frames[0], "art"), null);
  assert.equal(getCelId(moved.frames[1], "art"), "c0");
  assert.equal(getCelId(moved.frames[2], "art"), "c0");
  assert.equal(moveCels(doc, [cell(0), cell(1)], cell(5)), doc);
  assert.equal(pasteCels(doc, clipboard, cell(5)), doc);
});

test("a nested group lock keeps cel references and pixels intact, including both ends of a move", () => {
  const linked = linkCels(fixture(), "art", [0, 1]);
  const doc = { ...linked, layers: [
    { ...raster, id: "free" },
    { ...raster, parentId: "inner" },
    { ...raster, id: "inner", kind: "group", parentId: "outer" },
    { ...raster, id: "outer", kind: "group", locked: true },
  ] };
  const art = frameIndex => ({ layerId: "art", frameIndex });
  const free = frameIndex => ({ layerId: "free", frameIndex });
  const initial = structuredClone(doc);
  const copy = copyCels(doc, [art(0), art(1)]);
  assert.equal(canPasteCels(doc, copy, art(3)), false);
  assert.equal(pasteCels(doc, copy, art(3)), doc);
  assert.equal(clearCels(doc, [art(0), art(2)]), doc);
  assert.equal(unlinkCel(doc, "art", 1), doc);
  assert.equal(linkCels(doc, "art", [1, 2]), doc);
  assert.equal(moveCels(doc, [art(2)], free(0)), doc);
  assert.equal(canPasteCels(doc, copy, free(0)), true);
  const copied = pasteCels(doc, copy, free(0));
  const id = copied.frames[0].cels.free;
  assert.ok(id && id !== "c0");
  assert.equal(copied.frames[1].cels.free, id);
  assert.deepEqual(copied.celStore.get(id), initial.celStore.get("c0"));
  assert.equal(moveCels(copied, [free(0)], art(2)), copied);
  assert.equal(moveCels(copied, [free(0), art(0)], free(2)), copied);
  // The first destination row is writable, the second one is protected.
  const both = copyCels(copied, [free(0), art(2)]);
  assert.equal(canPasteCels(copied, both, free(1)), false);
  assert.equal(pasteCels(copied, both, free(1)), copied);
  assert.equal(copied.frames[0].cels.free, id);
  assert.deepEqual(doc.frames.map(frame => ({ ...frame.cels })), initial.frames.map(frame => frame.cels));
  assert.deepEqual(doc.celStore, initial.celStore);
  const unlocked = { ...copied, layers: copied.layers.map(layer => ({ ...layer, locked: false })) };
  const moved = moveCels(unlocked, [free(0)], art(2));
  assert.equal(getCelId(moved.frames[0], "free"), null);
  assert.equal(moved.frames[2].cels.art, id);
  assert.deepEqual(moved.celStore.get(id), initial.celStore.get("c0"));
});

test("onion frames are bounded, tinted, attenuated and respect group visibility", () => {
  const doc = fixture();
  const group = { ...raster, id: "group", kind: "group", visible: false };
  doc.layers = [raster, { ...raster, id: "hidden", parentId: "group" }, group];
  const ghosts = getOnionFrames(doc, 2, { ...DEFAULT_ONION_SETTINGS, before: 4, after: 2, opacity: 1, falloff: 0.25 });
  assert.deepEqual(ghosts.map(({ frameIndex, opacity, side }) => [frameIndex, opacity, side]), [
    [0, 0.75, "before"], [4, 0.75, "after"], [1, 1, "before"], [3, 1, "after"],
  ]);
  assert.ok(ghosts.every(({ layerIds, placement }) => layerIds.join(",") === "art" && placement === "below"));
  assert.notEqual(ghosts[0].tint, ghosts[1].tint);
  assert.deepEqual(getOnionFrames({ ...doc, activeLayer: 1 }, 2, { ...DEFAULT_ONION_SETTINGS, layers: "active" }), []);
});

test("metadata CRUD and hold queries keep inherited values distinct from explicit keys", () => {
  let metadata = defaultMetadata();
  metadata = addBox(metadata, { ...box, fromFrame: 0, toFrame: 1 });
  const { id } = metadata.boxes[0];
  metadata = updateBox(metadata, id, { name: "sword2", props: { active: true } });
  assert.equal(getBoxesAtFrame(metadata, 1)[0].name, "sword2");
  assert.deepEqual(getBoxesAtFrame(metadata, 2), []);
  metadata = removeBox(metadata, id);
  assert.equal(metadata.boxes.length, 0);
  metadata = addSocket(metadata, { name: "hand", keyframes: { 2: pose(7) } });
  const socketId = metadata.sockets[0].id;
  assert.equal(getSocketAtFrame(metadata.sockets[0], 1), null);
  metadata = setSocketKeyframe(metadata, socketId, 4, pose(9));
  metadata = updateSocket(metadata, socketId, { name: "hand_r" });
  assert.deepEqual(getSocketsAtFrame(metadata, 3)[0].position, pose(7));
  assert.deepEqual(getSocketAtFrame(metadata.sockets[0], 8), pose(9));
  metadata = removeSocketKeyframe(metadata, socketId, 4);
  assert.deepEqual(getSocketAtFrame(metadata.sockets[0], 8), pose(7));
  assert.deepEqual(removeSocket(metadata, socketId).sockets, []);
  assert.deepEqual(setPivotInPixels(metadata, { x: 8, y: 16 }, 32, 32).pivot, { x: 0.25, y: 0.5, normalized: true });
  let events = addFrameEvent([], { name: "step" });
  events = updateFrameEvent(events, 0, { payload: "grass" });
  assert.deepEqual(events, [{ name: "step", payload: "grass" }]);
  assert.deepEqual(removeFrameEvent(events, 0), []);
});

test("Auto-Trim translates geometry, preserves off-canvas boxes and trims nine-slice insets", () => {
  const meta = { ...fixture().metadata, slice9: { l: 6, r: 5, t: 4, b: 6 } };
  const cropped = transformMetadata(meta, { kind: "crop", width: 32, height: 20, rect: { x: 3, y: 2, w: 24, h: 16 } });
  assert.deepEqual(cropped.pivot, { x: 13 / 24, y: 18 / 16, normalized: true });
  assert.deepEqual(cropped.slice9, { l: 3, r: 0, t: 2, b: 4 });
  assert.deepEqual(cropped.boxes[0].rect, { x: -2, y: 0, w: 3, h: 4 });
  assert.deepEqual(cropped.sockets[0].keyframes[1], pose(-2, 2));
});

test("quarter turns, flips and scaling keep pixel-edge positions and directions consistent", () => {
  const meta = {
    ...fixture().metadata, pivot: { x: 5, y: 9, normalized: false }, slice9: { l: 1, r: 2, t: 3, b: 4 },
  };
  const cw = transformMetadata(meta, { kind: "rotate", width: 16, height: 12, degrees: 90 });
  assert.deepEqual(cw.pivot, { x: 3, y: 5, normalized: false });
  assert.deepEqual(cw.slice9, { l: 4, r: 3, t: 1, b: 2 });
  assert.deepEqual(cw.boxes[0].rect, { x: 6, y: 1, w: 4, h: 3 });
  assert.deepEqual(cw.sockets[0].keyframes[1], pose(8, 1, 90));
  assert.deepEqual(transformMetadata(cw, { kind: "rotate", width: 12, height: 16, degrees: -90 }), meta);
  const flipped = transformMetadata(meta, { kind: "flip", width: 16, height: 12, axis: "x" });
  assert.deepEqual(flipped.sockets[0].keyframes[1], pose(15, 4, 180));
  assert.deepEqual(flipped.slice9, { l: 2, r: 1, t: 3, b: 4 });
  const scaled = transformMetadata(meta, { kind: "resize", width: 16, height: 12, newWidth: 32, newHeight: 36 });
  assert.deepEqual(scaled.pivot, { x: 10, y: 27, normalized: false });
  assert.deepEqual(scaled.boxes[0].rect, { x: 2, y: 6, w: 6, h: 12 });
  assert.deepEqual(scaled.slice9, { l: 2, r: 4, t: 9, b: 12 });
});

test("nine-slice preview leaves corner extents unchanged at three stretch sizes", () => {
  for (const [width, height] of [[32, 8], [16, 16], [32, 16]]) {
    const patches = layoutSlice9({ l: 2, r: 3, t: 1, b: 2 }, 16, 8, width, height);
    assert.equal(patches.length, 9);
    assert.deepEqual(patches[0].source, patches[0].target);
    assert.deepEqual(patches[8].target, { x: width - 3, y: height - 2, w: 3, h: 2 });
    assert.deepEqual(patches[4].target, { x: 2, y: 1, w: width - 5, h: height - 3 });
  }
});
