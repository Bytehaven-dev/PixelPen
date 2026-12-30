import assert from "node:assert/strict";
import test from "node:test";
import "../drawing/testSetup.mjs";

const { defaultMetadata, defaultTileConfig, MAX_FRAMES, withMaterialMaps } = await import("../types.ts");
const { documentDiff, HistoryStack } = await import("../history.ts");
const { createPlaybackPlan, getPlaybackPosition, resolvePreviewLoop, retainPreviewLoop, startPlayback } = await import("./playback.ts");
const { DEFAULT_ONION_SETTINGS, getOnionFrames, onionArt } = await import("./onion.ts");
const {
  canPasteCels, clearCels, copyCels, deleteFrame, duplicateFrame, getCelId, insertFrame, linkCels,
  moveCels, pasteCels, planFrameSplit, reorderFrames, reverseFrames, setFrameDurations, splitFrame, unlinkCel,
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

test("splitting preserves the attack timing, events, original links and all pose metadata in one edit", () => {
  const doc = linkCels(fixture(), "art", [2, 5]);
  doc.frames[2] = { ...doc.frames[2], marker: "plant" };
  doc.frames[3] = { ...doc.frames[3], events: [{ name: "hit" }] };
  doc.tags = [{ ...tag, to: 2 }, { ...tag, id: "next", from: 3, to: 5 }];
  doc.metadata.tagPlays = { tag: 3 };
  doc.metadata.boxes = [{ ...box, fromFrame: 2, toFrame: 2 }];
  doc.metadata.framePivots = { 2: { x: 0, y: 1, normalized: false } };
  doc.metadata.socketAttachments = [{ socketId: "hand", frameOrder: { 2: "back", 4: "front" } }];
  doc.layers.push({ ...raster, id: "slot", kind: "group", groupMode: "slot", frameOrder: { 2: "front", 3: "back" } });
  const before = structuredClone(doc);
  const next = splitFrame(doc);
  assert.deepEqual(structuredClone(doc), before);
  assert.equal(next.activeFrame, 3);
  const [first, second] = next.frames.slice(2, 4);
  assert.deepEqual(first, { ...doc.frames[2], durationMs: 63 });
  assert.equal(second.durationMs, 62);
  assert.equal(second.marker, undefined);
  assert.deepEqual(next.frames.flatMap(f => f.events), doc.frames.flatMap(f => f.events));
  assert.deepEqual(second.events, []);
  assert.equal(next.frames[4], doc.frames[3]);
  assert.equal(createPlaybackPlan(next.frames).steps[3].endMs, createPlaybackPlan(doc.frames).steps[2].endMs);
  assert.equal(createPlaybackPlan(next.frames).totalMs, createPlaybackPlan(doc.frames).totalMs);
  assert.deepEqual(next.tags, [{ ...doc.tags[0], to: 3 }, { ...doc.tags[1], from: 4, to: 6 }]);
  assert.deepEqual(next.metadata.tagPlays, { tag: 3 });
  assert.deepEqual(next.metadata.boxes, [{ ...box, fromFrame: 2, toFrame: 3 }]);
  assert.deepEqual(next.metadata.framePivots, { 2: doc.metadata.framePivots[2], 3: doc.metadata.framePivots[2] });
  assert.deepEqual(next.metadata.sockets[0].keyframes, { 1: pose(1), 4: pose(3) });
  assert.deepEqual(getSocketAtFrame(next.metadata.sockets[0], 3), pose(1));
  assert.deepEqual(next.layers[1].frameOrder, { 2: "front", 3: "front", 4: "back" });
  assert.deepEqual(next.metadata.socketAttachments[0].frameOrder, { 2: "back", 3: "back", 5: "front" });
  assert.equal(first.cels.art, next.frames[6].cels.art);
  assert.notEqual(first.cels.art, second.cels.art);
  assert.deepEqual(next.celStore.get(first.cels.art), next.celStore.get(second.cels.art));
  assert.notEqual(next.celStore.get(first.cels.art), next.celStore.get(second.cels.art));
  const history = new HistoryStack().record(documentDiff(doc, next));
  assert.equal(history.undoDepth, 1);
  const restored = history.undo(next);
  assert.deepEqual(restored.doc, doc);
  assert.deepEqual(restored.history.redo(restored.doc).doc, next);
});

test("a split copies explicit socket keys, hidden pixels, material channels and tile grids independently", () => {
  const doc = withMaterialMaps(fixture(), {
    normalEnabled: true, emissionEnabled: true, specularEnabled: true,
    cels: { normal: { f2: "n2" }, emission: { f3: "glow" }, specular: { f3: "shine" } },
  });
  doc.layers.push({ ...raster, id: "hidden", visible: false }, { ...raster, id: "map", kind: "tilemap", tilesetId: "set" });
  doc.tilesets = [{ id: "set", tileW: 1, tileH: 1, tiles: [{ index: 1, celId: "tile" }] }];
  doc.tilemapStore = new Map([["grid", Uint32Array.of(1)]]);
  doc.frames[3].cels = { ...doc.frames[3].cels, hidden: "cloak", map: "grid" };
  for (const id of ["glow", "shine", "cloak"]) doc.celStore.set(id, Uint8ClampedArray.of(20, 40, 80, 255));
  const next = splitFrame(doc, 3);
  const copy = next.frames[4];
  assert.deepEqual(next.metadata.sockets[0].keyframes, { 1: pose(1), 3: pose(3), 4: pose(3) });
  for (const [store, source, clone] of [
    [next.tilemapStore, "grid", copy.cels.map], [next.celStore, "cloak", copy.cels.hidden],
    [next.celStore, "glow", next.materialMaps.cels.emission[copy.id]],
    [next.celStore, "shine", next.materialMaps.cels.specular[copy.id]],
  ]) {
    assert.deepEqual(store.get(clone), store.get(source));
    assert.notEqual(store.get(clone), store.get(source));
  }
  const normal = splitFrame(doc, 2);
  const id = normal.normalMap.cels[normal.frames[3].id];
  assert.notEqual(id, "n2");
  assert.deepEqual(normal.celStore.get(id), doc.celStore.get("n2"));
});

test("splits reject sub-minimum halves, invalid targets and full projects without shortening the source", () => {
  const doc = fixture();
  const tooShort = setFrameDurations(doc, [2], 19);
  assert.equal(splitFrame(tooShort), tooShort);
  assert.equal(splitFrame(doc, -1), doc);
  assert.equal(splitFrame(doc, doc.frames.length), doc);
  const minimum = splitFrame(setFrameDurations(doc, [5], 20), 5);
  assert.deepEqual(minimum.frames.slice(-2).map(f => f.durationMs), [10, 10]);
  const full = { ...doc, frames: Array.from({ length: MAX_FRAMES }, (_, i) => ({ ...doc.frames[0], id: "f" + i })) };
  assert.equal(splitFrame(full), full);
  const atBudget = { ...doc, width: 1024, height: 1024, normalMap: { enabled: false, cels: {} },
    frames: Array.from({ length: 64 }, (_, i) => ({ ...doc.frames[0], id: "f" + i, cels: { art: "c" + i } })) };
  assert.equal(splitFrame(atBudget), atBudget);
});

test("the temporary preview loop includes both halves at its end, also after undo and redo", () => {
  const doc = fixture(), loop = ["f1", "f3"];
  const next = splitFrame(doc, 3);
  const extended = retainPreviewLoop(doc.frames, next.frames, loop);
  assert.deepEqual(extended, ["f1", next.frames[4].id]);
  const ms = (d, range) => createPlaybackPlan(d.frames, resolvePreviewLoop(d.frames, range)).totalMs;
  assert.equal(ms(doc, loop), ms(next, extended));
  const undo = new HistoryStack().record(documentDiff(doc, next)).undo(next);
  assert.deepEqual(retainPreviewLoop(next.frames, undo.doc.frames, extended), loop);
  const redo = undo.history.redo(undo.doc);
  assert.deepEqual(retainPreviewLoop(undo.doc.frames, redo.doc.frames, loop), extended);
  assert.equal(retainPreviewLoop(doc.frames, duplicateFrame(doc, 3).frames, loop), loop);
  assert.equal(retainPreviewLoop(doc.frames, splitFrame(doc, 1).frames, loop), loop);
  assert.equal(retainPreviewLoop(next.frames, deleteFrame(next, 4).frames, extended), undefined);
});

test("only ping-pong turns that would change the tag's playback time block a split", () => {
  for (const loop of [true, false]) for (const plays of [1, 3, undefined]) {
    for (const to of [1, 3]) for (const i of [1, 2, 3]) {
      const doc = fixture();
      doc.tags = [{ ...tag, to, direction: "pingpong", loop }];
      doc.metadata.tagPlays = { tag: plays };
      const ms = d => createPlaybackPlan(d.frames, d.tags[0], plays).totalMs;
      const expected = setFrameDurations(setFrameDurations(duplicateFrame(doc, i), [i], 63), [i + 1], 62);
      const next = splitFrame(doc, i);
      assert.equal(planFrameSplit(doc, i) === "turn", ms(expected) !== ms(doc));
      assert.equal(next !== doc, ms(expected) === ms(doc));
      assert.equal(ms(next), ms(doc));
    }
  }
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

test("wrapped onions stay inside the live range at either seam and use the right cached artwork", () => {
  const doc = fixture();
  const settings = { ...DEFAULT_ONION_SETTINGS, after: 1, wrap: true, range: tag };
  const indices = (i, extra = {}) => getOnionFrames(doc, i, { ...settings, ...extra }).map(f => f.frameIndex);
  assert.deepEqual(indices(1), [3, 2]);
  assert.deepEqual(indices(3), [2, 1]);
  assert.deepEqual(indices(1, { wrap: false }), [0, 2]);
  assert.deepEqual(indices(4), [3, 5]);
  assert.deepEqual(indices(0, { range: undefined }), [5, 1]);
  const loop = resolvePreviewLoop(doc.frames, ["f2", "f5"]);
  const reads = [];
  const ghosts = onionArt(doc, 2, { ...settings, range: loop }, {}, {
    pixels(index) { reads.push(index); return doc.celStore.get(doc.frames[index].cels.art); },
  });
  assert.deepEqual(reads, [5, 3]);
  assert.deepEqual(ghosts.map(f => [f.side, f.pixels[0]]), [["before", 5], ["after", 3]]);
});

test("short wrapped onions visit each frame at most once and keep the nearest side's tint", () => {
  const doc = fixture();
  const settings = { ...DEFAULT_ONION_SETTINGS, before: 3, after: 3, wrap: true };
  const ghosts = to => getOnionFrames(doc, 1, { ...settings, range: { from: 1, to } });
  assert.deepEqual(ghosts(1), []);
  assert.deepEqual(ghosts(2).map(f => f.frameIndex), [2]);
  assert.deepEqual(ghosts(3).map(f => [f.frameIndex, f.side, f.distance]), [[3, "before", 1], [2, "after", 1]]);
  assert.deepEqual(ghosts(4).map(f => f.frameIndex), [3, 4, 2]);
  assert.deepEqual(ghosts(5).map(f => f.frameIndex), [4, 3, 5, 2]);
  const trail = getOnionFrames(doc, 1, { ...settings, after: 0, range: tag });
  assert.deepEqual(trail.map(f => f.frameIndex), [2, 3]);
  assert.ok(trail[0].opacity < trail[1].opacity);
});

test("wrapped hold skipping compares across the seam and terminates on empty and linked cycles", () => {
  const doc = fixture();
  const settings = { ...DEFAULT_ONION_SETTINGS, before: 3, after: 3, wrap: true, skipLinked: true, range: { from: 1, to: 5 } };
  doc.frames[5].cels.art = "c1";
  doc.frames[4].cels = {};
  doc.celStore.set("c3", doc.celStore.get("c2").slice());
  const ghosts = getOnionFrames(doc, 1, settings);
  assert.deepEqual(ghosts.map(f => [f.frameIndex, f.side, f.distance]), [[3, "before", 1]]);
  doc.frames[2].cels.art = doc.frames[3].cels.art = "c1";
  assert.deepEqual(getOnionFrames(doc, 1, settings), []);
});

test("wrapped onions skip identical composites reached from opposite sides of a short loop", () => {
  const doc = fixture();
  doc.layers.push({ ...raster, id: "cover" });
  doc.frames[1].cels.cover = doc.frames[3].cels.cover = "c4";
  const settings = { ...DEFAULT_ONION_SETTINGS, after: 1, wrap: true, skipLinked: true, range: tag };
  assert.deepEqual(getOnionFrames(doc, 2, settings).map(f => f.frameIndex), [1]);
  doc.layers[1].opacity = 50;
  assert.deepEqual(getOnionFrames(doc, 2, settings).map(f => f.frameIndex), [1, 3]);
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
