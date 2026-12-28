import assert from "node:assert/strict";
import test from "node:test";
import { alphaGrid, image, rgba } from "../drawing/testSetup.mjs";
import { HistoryStack } from "../history.ts";
import { getEffectivePivot, getPivotInPixels, removeSocket, setFramePivot, transformMetadata } from "../metadata/index.ts";
import { projectRelativeAssetPath, resolveProjectAssetPath } from "../metadata/assetPaths.ts";
import { getSocketAttachmentPlacements, placeSocketAttachment } from "../metadata/attachments.ts";
import { deleteFrame, duplicateFrame, insertFrame, reorderFrames } from "../timeline/ops.ts";
import { createPlaybackPlan, observePlayback, startPlayback } from "../timeline/playback.ts";
import { defaultMetadata, defaultTileConfig, getMaterialMaps, withMaterialMaps } from "../types.ts";
import { getFrameStartTimes, planAudioSpans, playAudioScrub, playSyncedAudio, sampleWaveformPeaks } from "./audioSync.ts";
import { createMotionPathReader, getMotionPath, getPixelCentroid, moveMotionNode, toggleMotionTracking, validateMotionTracking } from "./motionPath.ts";
import { generateSecondaryMotion, hitShake, squashStretch, windWave } from "./secondaryMotion.ts";
import { afterimage, generateAfterimageLayer, generateSmearLayer, pixelSmear } from "./smear.ts";

const pixelPivot = (x, y) => ({ x, y, normalized: false });
const raster = {
  id: "paint", name: "Paint", kind: "raster", parentId: null, visible: true,
  locked: false, alphaLock: false, opacity: 100, blendMode: "normal",
};

function document() {
  return {
    format: "pixel-pen", version: 1, name: "Motion", width: 8, height: 6, fps: 10,
    activeFrame: 0, activeLayer: 0, frames: [
      { id: "f0", cels: { paint: "shared" }, durationMs: 80, events: [] },
      { id: "f1", cels: { paint: "shared" }, durationMs: 120, events: [] },
      { id: "f2", cels: { paint: "right" }, durationMs: 40, events: [] },
    ],
    layers: [raster], tags: [], palette: [], paletteVariants: [],
    metadata: {
      ...defaultMetadata(),
      sockets: [{ id: "hand", name: "Hand", keyframes: { 0: { x: 2, y: 2, angle: 20 }, 2: { x: 6, y: 3, angle: 90 } } }],
    },
    tileConfig: defaultTileConfig(), normalMap: { enabled: false, cels: {} }, exportProfiles: [],
    celStore: new Map([
      ["shared", image(["........", "........", "..r.....", "........", "........", "........"])],
      ["right", image(["........", "........", ".....g..", ".......r", "........", "........"])],
    ]),
  };
}

test("frame Pivot overrides follow original frames through blank inserts, duplicates, deletes and reorders", () => {
  const doc = document();
  const normalized = { x: 0.5, y: 0.5, normalized: true };
  const marked = { ...doc, metadata: setFramePivot(setFramePivot(doc.metadata, 0, pixelPivot(3, 5)), 1, normalized) };
  const inserted = insertFrame(marked, 1);
  assert.deepEqual(inserted.metadata.framePivots, { 0: pixelPivot(3, 5), 2: normalized });
  assert.equal(getEffectivePivot(inserted.metadata, 1), marked.metadata.pivot);
  const duplicated = duplicateFrame(inserted, 2);
  assert.deepEqual(duplicated.metadata.framePivots, { 0: pixelPivot(3, 5), 2: normalized, 3: normalized });
  const deleted = deleteFrame(duplicated, 2);
  assert.deepEqual(deleted.metadata.framePivots, { 0: pixelPivot(3, 5), 2: normalized });
  const reordered = reorderFrames(deleted, [2, 3, 0, 1]);
  assert.deepEqual(reordered.metadata.framePivots, { 0: normalized, 2: pixelPivot(3, 5) });
  assert.deepEqual(setFramePivot(marked.metadata, 0, null).framePivots, { 1: normalized });
});

test("canvas crop, resize, rotate, mirror and reframe transform both forms of Pivot", () => {
  const doc = document();
  const override = setFramePivot(setFramePivot(doc.metadata, 0, pixelPivot(7, 4)), 1, { x: 0.5, y: 0.5, normalized: true });
  const crop = transformMetadata(override, { kind: "crop", width: 8, height: 6, rect: { x: 2, y: 1, w: 4, h: 4 } });
  assert.deepEqual(crop.framePivots, { 0: pixelPivot(5, 3), 1: { x: 0.5, y: 0.5, normalized: true } });
  assert.deepEqual(getPivotInPixels(crop.pivot, 4, 4), { x: 2, y: 5 });
  const resized = transformMetadata(crop, { kind: "resize", width: 4, height: 4, newWidth: 8, newHeight: 12 });
  assert.deepEqual(resized.framePivots[0], pixelPivot(10, 9));
  const rotated = transformMetadata(override, { kind: "rotate", width: 8, height: 6, degrees: 90 });
  assert.deepEqual(rotated.framePivots[0], pixelPivot(2, 7));
  const flipped = transformMetadata(rotated, { kind: "flip", width: 6, height: 8, axis: "y" });
  assert.deepEqual(flipped.framePivots[0], pixelPivot(2, 1));
  const extended = transformMetadata(crop, { kind: "reframe", width: 4, height: 4, newWidth: 8, newHeight: 4, offset: { x: 2, y: 0 } });
  assert.deepEqual(extended.framePivots[0], pixelPivot(7, 3));
});

test("frame duplication and removal keep V3 tiles, brush pixels and the three material stores consistent", () => {
  const doc = document();
  const brush = { id: "brush", celId: "brush-cel", w: 1, h: 1, name: "Dot", spacing: 1, tintMode: "original" };
  const tilemap = { ...raster, id: "tiles", kind: "tilemap", tilesetId: "set" };
  const buffers = new Map(doc.celStore);
  buffers.set("brush-cel", image(["g"]));
  for (const id of ["normal", "emission", "specular"]) buffers.set(id, doc.celStore.get("shared").slice());
  const base = withMaterialMaps({
    ...doc, customBrushes: [brush], layers: [...doc.layers, tilemap],
    frames: [{ ...doc.frames[0], cels: { ...doc.frames[0].cels, tiles: "map" } }, ...doc.frames.slice(1)],
    celStore: buffers, tilemapStore: new Map([["map", Uint32Array.from([1, 0, 2, 1])]]),
  }, {
    ...getMaterialMaps(doc), cels: { normal: { f0: "normal" }, emission: { f0: "emission" }, specular: { f0: "specular" } },
  });
  const duplicate = duplicateFrame(base, 0);
  const copy = duplicate.frames[1];
  const copyTile = duplicate.tilemapStore.get(copy.cels.tiles);
  assert.notEqual(copy.cels.tiles, "map");
  assert.deepEqual(copyTile, base.tilemapStore.get("map"));
  for (const channel of ["normal", "emission", "specular"]) {
    const cloneId = getMaterialMaps(duplicate).cels[channel][copy.id];
    assert.notEqual(cloneId, channel);
    assert.deepEqual(duplicate.celStore.get(cloneId), buffers.get(channel));
  }
  const deleted = deleteFrame(duplicate, 0);
  assert.equal(deleted.tilemapStore.has("map"), false);
  assert.equal(deleted.celStore.get("brush-cel"), buffers.get("brush-cel"));
  assert.equal(deleted.celStore.has("emission"), false);
  assert.equal(deleted.normalMap.cels[copy.id], getMaterialMaps(deleted).cels.normal[copy.id]);
});

test("toggling a path keeps its manual layer or socket and radius until that target is deleted", () => {
  const doc = document();
  doc.layers.push({ ...raster, id: "scarf" });
  const layer = { target: { kind: "layer", id: "scarf" }, visible: true, radius: 9 };
  const hidden = toggleMotionTracking(doc, layer, "hand");
  assert.deepEqual(hidden, { ...layer, visible: false });
  assert.deepEqual(toggleMotionTracking(doc, hidden, "hand"), layer);
  doc.layers.pop();
  const stopped = { target: null, radius: 9, visible: false };
  assert.deepEqual(validateMotionTracking(doc, layer), stopped);
  assert.deepEqual(validateMotionTracking(doc, hidden), stopped);
  const socket = toggleMotionTracking(doc, hidden, null);
  assert.deepEqual(socket, { target: { kind: "socket", id: "hand" }, radius: 9, visible: true });
  doc.metadata.sockets.push({ id: "other" });
  assert.deepEqual(toggleMotionTracking(doc, toggleMotionTracking(doc, socket, "other"), "other"), socket);
  doc.metadata.sockets = [];
  assert.deepEqual(validateMotionTracking(doc, socket), stopped);
  assert.deepEqual(toggleMotionTracking(doc, stopped, null).target, { kind: "layer", id: "paint" });
  doc.layers[0] = { ...raster, kind: "reference" };
  assert.deepEqual(toggleMotionTracking(doc, stopped, null), stopped);
});

test("motion paths use unweighted pixel centers and a drag isolates the requested linked Cel", () => {
  const doc = document(), layer = { kind: "layer", id: "paint" };
  assert.deepEqual(getPixelCentroid(image(["r..g"], { g: [9, 10, 11, 1] }), 4, 1), { x: 2, y: 0.5 });
  assert.deepEqual(getMotionPath(doc, layer, 1, 4, { from: 1, to: 2 }), [
    { frameIndex: 1, x: 2.5, y: 2.5 }, { frameIndex: 2, x: 6.5, y: 3 },
  ]);
  const moved = moveMotionNode(doc, layer, { frameIndex: 1, x: 6.5, y: 2.5 });
  const locked = { ...doc, layers: [{ ...raster, alphaLock: true }] };
  assert.equal(moveMotionNode(locked, layer, { frameIndex: 1, x: 6.5, y: 2.5 }), locked);
  assert.equal(moved.frames[0].cels.paint, "shared");
  assert.notEqual(moved.frames[1].cels.paint, "shared");
  assert.equal(moved.celStore.get("shared"), doc.celStore.get("shared"));
  assert.deepEqual(getMotionPath(moved, layer, 1, 0), [{ frameIndex: 1, x: 6.5, y: 2.5 }]);
  const socket = { kind: "socket", id: "hand" };
  assert.deepEqual(getMotionPath(doc, socket, 1, 1).map(({ x }) => x), [2, 2, 6]);
  const keyed = moveMotionNode(doc, socket, { frameIndex: 1, x: 3, y: 5 });
  assert.deepEqual(keyed.metadata.sockets[0].keyframes[1], { x: 3, y: 5, angle: 20 });
  assert.deepEqual(keyed.metadata.sockets[0].keyframes[0], { x: 2, y: 2, angle: 20 });
});

test("tracking reuses just the last group window, including blanks, across forward, reverse and tag changes", () => {
  const doc = document();
  doc.layers = [{...raster, id:"group", kind:"group"}, {...raster, parentId:"group"}];
  doc.frames = Array.from({ length: 16 }, (_, i) => ({
    ...doc.frames[i % 3], id: "f" + i, cels: { paint: i === 7 ? "blank" : i % 2 ? "shared" : "right" },
  }));
  doc.celStore.set("blank", new Uint8ClampedArray(doc.width * doc.height * 4));
  const target = {kind:"layer", id:"group"};
  let reads = 0;
  const store = new Map(doc.celStore);
  store.get = id => { reads++; return doc.celStore.get(id); };
  const track = createMotionPathReader({ ...doc, celStore: store }, target);
  for (const [index, count, range] of [[6, 13], [7, 1], [6, 1], [6, 0, {from:6, to:8}], [6, 10], [15, 3]]) {
    reads = 0;
    const window = track(index, 6, range);
    assert.deepEqual(window, getMotionPath(doc, target, index, 6, range));
    assert.equal(reads, count);
    assert.ok(window.every(node => node.frameIndex !== 7));
  }
  const changed = {...doc, celStore: new Map(doc.celStore).set("blank", doc.celStore.get("right"))};
  assert.deepEqual(createMotionPathReader(changed, target)(7, 0), [{frameIndex:7, x:6.5, y:3}]);
  assert.deepEqual(track(7, 0), []);
  assert.deepEqual(createMotionPathReader(doc, {kind:"socket", id:"hand"})(1, 0), [{frameIndex:1, x:2, y:2}]);
});

test("socket attachments use the source pivot, local offsets, rotation and a fixed or timed source frame", () => {
  const doc = document();
  const attachment = { socketId: "hand", sourcePath: "sword.png", offsetX: 2, offsetY: 0, angleOffset: 0, zOrder: "back", visible: true };
  const frame = { pixels: image(["rg", "r.", "r."]), width: 2, height: 3, pivot: { x: 1, y: 2 } };
  const placed = placeSocketAttachment(attachment, { x: 6, y: 3, angle: 90 }, frame);
  assert.deepEqual([placed.x, placed.y, placed.raster.width, placed.raster.height], [5, 4, 3, 2]);
  const used = [];
  const assets = new Map([["sword.png", {
    frameCount: 3, frameIndexAt: (time) => time > 50 ? 2 : 0, frameAt: (index) => { used.push(index); return frame; },
  }]]);
  const meta = { ...doc.metadata, socketAttachments: [attachment] };
  getSocketAttachmentPlacements(meta, 0, assets, { elapsedMs: 100 });
  getSocketAttachmentPlacements({ ...meta, socketAttachments: [{ ...attachment, frame: 1 }] }, 2, assets);
  assert.deepEqual(used, [2, 1]);
  assert.deepEqual(getSocketAttachmentPlacements(meta, 0, assets, { hiddenIds: new Set(["hand"]) }), []);
  assert.equal(removeSocket(meta, "hand").socketAttachments, undefined);
  assert.equal(projectRelativeAssetPath("E:\\Art\\hero.pxp", "e:\\Assets\\sound\\hit.wav"), "../Assets/sound/hit.wav");
  assert.equal(resolveProjectAssetPath("../Assets/sound/hit.wav", "E:\\Art\\hero.pxp"), "E:/Assets/sound/hit.wav");
  assert.equal(projectRelativeAssetPath("E:\\Art\\hero.pxp", "D:\\sound\\hit.wav"), undefined);
});

test("afterimages preserve the chosen palette colors and integer coverage inside the canvas", () => {
  const poses = [image(["r...", "...."]), image(["...g", "...."]), image(["....", "...."])];
  const result = afterimage(poses, 4, 2, 2, { steps: 4, decay: 0.5, colors: [[8, 220, 90, 255], [4, 53, 110, 255]] });
  assert.deepEqual(result.dirty, { x: 0, y: 0, w: 4, h: 1 });
  assert.deepEqual(rgba(result.pixels, 0), [4, 53, 110, 64]);
  assert.deepEqual(rgba(result.pixels, 3), [8, 220, 90, 128]);
  assert.equal(afterimage(poses, 4, 2, 0).dirty, null);
  assert.ok(afterimage(poses, 4, 2, 0, { loop: true }).dirty);
});

test("smear sweeps adjacent poses, clips off-canvas motion and keeps Bayer edges in the source palette", () => {
  const source = image([".r...", ".....", "....."]);
  const destination = image(["....g", ".....", "....."]);
  const sweep = pixelSmear(source, 5, 3, { destination });
  assert.deepEqual(alphaGrid(sweep.pixels, 5), ["01111", "00000", "00000"]);
  assert.deepEqual(rgba(sweep.pixels, 4), [0, 255, 0, 255]);
  for (const dither of ["bayer2", "bayer4"]) {
    const clipped = pixelSmear(source, 5, 3, { displacement: { x: 7, y: 0 }, dither });
    assert.equal(clipped.pixels.length, source.length);
    assert.ok(clipped.dirty && clipped.dirty.x + clipped.dirty.w <= 5);
    for (let pixel = 0; pixel < 15; pixel++) {
      const [r, g, b, a] = rgba(clipped.pixels, pixel);
      if (a) assert.deepEqual([r, g, b, a], [255, 0, 0, 255]);
    }
  }
  assert.ok(pixelSmear(source, 5, 3, { rotation: { center: { x: 2.5, y: 1.5 }, degrees: 90 } }).dirty);
});

test("wind keeps each selected pin edge at zero displacement and repeats its full cycle exactly", () => {
  const source = image(["........", "...r....", "..ggg...", "..ggg...", "..gbg...", "........"]);
  const p = (pixels, x, y) => rgba(pixels, y * 8 + x);
  for (const pinEdge of ["top", "bottom", "left", "right"]) {
    const options = { pinEdge, wavelength: 6, amplitude: 3, periodFrames: 9 };
    for (let index = 0; index < 9; index++) {
      const frame = windWave(source, 8, 6, index, options);
      assert.deepEqual(frame.pixels, windWave(source, 8, 6, index + 9, options).pixels);
      if (pinEdge === "top" || pinEdge === "bottom") {
        for (let x = 0; x < 8; x++) assert.deepEqual(p(frame.pixels, x, pinEdge === "top" ? 1 : 4), p(source, x, pinEdge === "top" ? 1 : 4));
      } else {
        for (let y = 0; y < 6; y++) assert.deepEqual(p(frame.pixels, pinEdge === "left" ? 2 : 4, y), p(source, pinEdge === "left" ? 2 : 4, y));
      }
    }
    assert.deepEqual(windWave(source, 8, 6, -1, options).pixels, windWave(source, 8, 6, 8, options).pixels);
    assert.notDeepEqual(windWave(source, 8, 6, 0, options).pixels, windWave(source, 8, 6, 3, options).pixels);
  }
});

test("squash keeps the feet at the Pivot and shake uses a white flash with a decaying integer offset", () => {
  const source = image([".......", "...r...", "...g...", "...g...", "...r...", "......."]);
  for (const scaleY of [0.5, 0.75, 1.25, 1.5]) {
    const squash = squashStretch(source, 7, 6, { pivot: { x: 3.5, y: 5 }, scaleY });
    assert.equal(squash.dirty.y + squash.dirty.h, 5);
    assert.deepEqual(rgba(squash.pixels, 4 * 7 + 3), [255, 0, 0, 255]);
  }
  const offsets = [2, -2, 1, 0];
  for (let i = 0; i < offsets.length; i++) {
    const result = hitShake(source, 7, 6, i, { amplitude: 2, flashFrames: 1 });
    assert.equal(result.dirty.x, 3 + offsets[i]);
    assert.deepEqual(rgba(result.pixels, 7 + result.dirty.x), i ? [255, 0, 0, 255] : [255, 255, 255, 255]);
  }
});

test("generated layers do not modify existing art, and a range replacement can be undone in one step", () => {
  const doc = document();
  const trails = generateAfterimageLayer(doc, "paint");
  const trace = trails.layers[trails.activeLayer].id;
  assert.notEqual(trace, "paint");
  assert.equal(trails.frames[0].cels[trace], undefined);
  assert.ok(trails.frames[1].cels[trace] && trails.frames[2].cels[trace]);
  assert.equal(trails.celStore.get("shared"), doc.celStore.get("shared"));
  const smears = generateSmearLayer(doc, "paint", { from: 2, to: 2 });
  assert.ok(smears.frames[2].cels[smears.layers[smears.activeLayer].id]);
  const next = generateSecondaryMotion(doc, { layerId: "paint", range: { from: 1, to: 1 }, output: "replace",
    effect: { kind: "hitShake", amplitude: 2, flashFrames: 1 } });
  assert.equal(next.frames[0], doc.frames[0]);
  assert.equal(next.frames[2], doc.frames[2]);
  const added = next.frames[1].cels.paint;
  const command = { kind: "docPatch", before: { frames: doc.frames, celStore: new Map([[added, undefined]]) },
    after: { frames: next.frames, celStore: new Map([[added, next.celStore.get(added)]]) } };
  const history = new HistoryStack().record(command);
  const undone = history.undo(next);
  assert.deepEqual(undone.doc, doc);
  assert.deepEqual(undone.history.redo(undone.doc).doc, next);
});

test("waveform columns sample exact individual durations and honor the offset sign", () => {
  const frames = [{ durationMs: 20 }, { durationMs: 40 }];
  const data = new Float32Array(100);
  data[9] = 0.5; data[30] = 1;
  const audio = { length: data.length, sampleRate: 1000, numberOfChannels: 2,
    getChannelData: (channel) => channel ? data : new Float32Array(data.length) };
  assert.deepEqual(getFrameStartTimes(frames), [0, 20, 60]);
  assert.deepEqual(sampleWaveformPeaks(audio, frames, 0, 2).map(({ peaks }) => [...peaks]), [[128, 0], [255, 0]]);
  assert.deepEqual(sampleWaveformPeaks(audio, frames, 10, 2).map(({ peaks }) => [...peaks]), [[0, 0], [255, 0]]);
  assert.deepEqual(sampleWaveformPeaks(audio, frames, -10, 2).map(({ peaks }) => [...peaks]), [[0, 128], [0, 255]]);
  const reverse = createPlaybackPlan(frames, { from: 0, to: 1, direction: "reverse", loop: false });
  assert.deepEqual(planAudioSpans(reverse, [0, 20, 60], -5, 100), [
    { startMs: 0, sourceMs: 15, lengthMs: 40 }, { startMs: 45, sourceMs: 0, lengthMs: 15 },
  ]);
});

test("audio transport joins the active clock and scrub schedules a bounded 40ms sample", () => {
  const frames = [{ durationMs: 100 }, { durationMs: 130 }];
  const plan = createPlaybackPlan(frames);
  const sessions = [];
  let now = 10;
  const dispose = observePlayback(frames, (value) => sessions.push(value));
  const stopTransport = startPlayback(plan, { onFrame: () => {} }, { now: () => now, request: () => 1, cancel: () => {} });
  now = 45;
  assert.equal(sessions[1].elapsedMs(), 35);
  const starts = [], stopped = [];
  const context = {
    state: "running", currentTime: 5, createGain: () => ({ gain: {}, connect() {}, disconnect() {} }),
    createBufferSource() {
      return { connect() {}, disconnect() {}, start(...args) { starts.push([this.loop, this.loopStart, this.loopEnd, ...args]); },
        stop() { stopped.push(this); } };
    },
  };
  const stopSound = playSyncedAudio(context, { duration: 1 }, frames, sessions[1], { offsetMs: 50, volume: 0.5, muted: false });
  assert.deepEqual(starts[0].slice(0, 4), [true, 0.05, 0.28, 5]);
  assert.ok(Math.abs(starts[0][4] - 0.085) < 1e-9);
  stopTransport(); stopSound(); dispose();
  assert.equal(sessions.at(-1), null);
  assert.equal(stopped.length, 1);
  const stopScrub = playAudioScrub(context, { duration: 1 }, 0, { offsetMs: -15, volume: 1, muted: false });
  assert.deepEqual(starts[1].slice(3), [5.015, 0, 0.025]);
  stopScrub();
});
