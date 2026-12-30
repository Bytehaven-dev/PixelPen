import assert from "node:assert/strict";
import test from "node:test";
import { decodeProjectPacket, encodeProjectPacket } from "../bridge.ts";
import { stampBrush } from "../drawing/brushes.ts";
import { rgba } from "../drawing/testSetup.mjs";
import { captureCelPatch, documentDiff, HistoryStack } from "../history.ts";
import { getLocale, setLocale } from "../i18n.ts";
import { newRasterLayer } from "../layers/edit.ts";
import { createMaterial3D, makeMaterial3DMaps, selectMaterial3DChannel } from "./maps.ts";
import { material3DChannels } from "./types.ts";
import { generateNormalMap } from "../normal/generator.ts";
import { prepareExportMaps } from "../pbr/exportMaterials.ts";
import { generateAllFramesNormal, generateFrameNormal, readMaterialFrame } from "../pbr/materialOps.ts";
import { assertProjectBudget } from "../projectBudget.ts";
import { createSelectionMask, emptySelection, rectangleSelection } from "../selection/mask.ts";
import { writeRasterCels } from "../timeline/ops.ts";
import { tryCopyHeightToPaintedNormal, tryHasPaintedNormal } from "./workspace.ts";

const flat = [128, 128, 255, 255];
const neutral = [255, 192, 0, 255];
const gray = value => [value, value, value, 255];
const plane = (w, h, color) => {
  const p = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.set(color(x, y), 4 * (y * w + x));
  return p;
};
const crop = (pixels, width, x, y, w, h) => plane(w, h, (u, v) => rgba(pixels, (y + v) * width + x + u));
const maps = doc => makeMaterial3DMaps(doc, doc.material3d);
const write = (doc, sources) => writeRasterCels(doc, Object.entries(sources).map(([key, pixels]) => ({
  layerId: doc.material3d.layers[key] ?? key, frameIndex: 0, pixels,
})));

test("seven independent raster channels survive selection, a wrapped brush stroke, history and a PXP1 round trip", () => {
  const { doc, settings } = createMaterial3D("Wall", 5, 3);
  assertProjectBudget(doc);
  assert.equal(doc.material3d, settings);
  assert.equal(doc.frames.length, 1);
  assert.equal(doc.layers.length, 7);
  assert.equal(new Set(doc.celStore.values()).size, 7);
  assert.ok(doc.tileConfig.wrapX && doc.tileConfig.wrapY && !settings.atlas);
  const snapshot = structuredClone(doc);
  for (const key of material3DChannels) {
    const selected = selectMaterial3DChannel(doc, settings, key);
    const layer = selected.layers[selected.activeLayer];
    assert.equal(layer.id, settings.layers[key]);
    assert.equal(layer.kind, "raster");
    assert.ok(!layer.locked && !layer.alphaLock);
    assert.deepEqual(selected.layers.filter(l => l.visible), [layer]);
    assert.equal(selectMaterial3DChannel(selected, settings, key), selected);
    assert.equal(selected.celStore, doc.celStore);
  }
  const active = selectMaterial3DChannel(doc, settings, "roughness");
  const history = new HistoryStack().record(documentDiff(doc, active));
  const cel = active.frames[0].cels[settings.layers.roughness], before = active.celStore.get(cel);
  const stroke = stampBrush(before, 5, 3, [{ x: -1, y: 3 }], gray(28), active.tileConfig);
  const patch = captureCelPatch(active, cel, stroke.dirty, before, stroke.pixels);
  const painted = history.execute(active, patch);
  assert.deepEqual(rgba(maps(painted.doc).orm, 4), [255, 28, 0, 255]);
  const back = painted.history.undo(painted.doc);
  assert.deepEqual(back.doc, active);
  assert.deepEqual(back.history.undo(back.doc).doc, doc);
  const redo = back.history.redo(back.doc).doc;
  const decoded = decodeProjectPacket(encodeProjectPacket(redo)).doc;
  assert.deepEqual(decoded.material3d, settings);
  assert.deepEqual(maps(decoded), maps(painted.doc));
  assert.deepEqual(doc, snapshot);
});

test("visible extra layers contribute to base only and hidden user paint stays hidden after switching channels", () => {
  const { doc, settings } = createMaterial3D("Stone", 2, 1);
  const extra = newRasterLayer("extra", "Veins"), hidden = { ...newRasterLayer("hidden", "Guide"), visible: false };
  const actual = write({ ...doc, layers: [...doc.layers, extra, hidden] }, {
    base: plane(2, 1, () => [15, 30, 61, 255]),
    extra: plane(2, 1, x => [91, 77, 53, x ? 255 : 0]),
    hidden: plane(2, 1, () => gray(255)),
  });
  const selected = selectMaterial3DChannel(actual, settings, "height");
  const out = maps(selected);
  assert.deepEqual([...out.base], [15, 30, 61, 255, 91, 77, 53, 255]);
  assert.deepEqual(out.normal, plane(2, 1, () => flat));
  assert.deepEqual(out, maps(actual));
  const restored = selectMaterial3DChannel(decodeProjectPacket(encodeProjectPacket(selected)).doc, settings, "base");
  assert.deepEqual(restored.layers.slice(-2), [extra, hidden]);
  assert.deepEqual(maps(restored), out);
});

test("opaque scalar bytes, partial coverage, erased samples, missing cels and painted +Y normals", () => {
  const { doc, settings } = createMaterial3D("Channels", 3, 1);
  const strip = color => plane(3, 1, x => [...color.slice(0, 3), [255, 128, 0][x]]);
  const edited = write(doc, {
    base: strip([10, 20, 30]), normal: strip([100, 200, 230]), emission: strip([255, 100, 0]),
    ao: strip(gray(51)), roughness: strip(gray(36)), metallic: strip(gray(241)),
  });
  const out = makeMaterial3DMaps(edited, { ...settings, normalSource: "paint" });
  assert.deepEqual(rgba(out.base, 1), [10, 20, 30, 128]);
  assert.deepEqual(rgba(out.orm, 0), [51, 36, 241, 255]);
  assert.deepEqual(rgba(out.orm, 1), [153, 114, 121, 255]);
  assert.deepEqual(rgba(out.orm, 2), neutral);
  assert.deepEqual(rgba(out.normal, 0), [100, 200, 230, 255]);
  assert.deepEqual(rgba(out.normal, 2), flat);
  assert.deepEqual(rgba(out.emission, 1), [128, 50, 0, 255]);
  assert.deepEqual(rgba(out.emission, 2), gray(0));
  assert.deepEqual(maps(edited).normal, plane(3, 1, () => flat));
  const empty = write(edited, Object.fromEntries(material3DChannels.map(c => [c, null])));
  assert.deepEqual(maps(empty), maps(doc));
  assert.deepEqual(makeMaterial3DMaps(empty, { ...settings, normalSource: "paint" }), maps(doc));
});

test("height is independent of albedo, uses +Y, and samples all four edges of a nonsquare surface", () => {
  const { doc, settings } = createMaterial3D("Edge", 5, 3);
  const color = plane(5, 3, (x, y) => gray(31 * x + 40 * y));
  assert.deepEqual(maps(write(doc, { base: color })).normal, plane(5, 3, () => flat));
  const edge = write(doc, { height: plane(5, 3, (x, y) => gray(!x && !y ? 255 : 0)) });
  const actual = maps(edge).normal;
  assert.deepEqual(rgba(actual, 4), [37, 128, 218, 255]);
  assert.deepEqual(rgba(actual, 1), [218, 128, 218, 255]);
  assert.deepEqual(rgba(actual, 10), [128, 218, 218, 255]);
  assert.deepEqual(rgba(actual, 5), [128, 37, 218, 255]);
  assert.deepEqual(actual, maps(write(edge, { base: color })).normal);
  assert.deepEqual(makeMaterial3DMaps(edge, { ...settings, strength: 0 }).normal, plane(5, 3, () => flat));
});

test("each atlas tile wraps independently, including one-pixel tiles and sharp differences between neighbours", () => {
  const { doc, settings } = createMaterial3D("Atlas", 12, 8, 4);
  assert.ok(settings.atlas && doc.tileConfig.showGrid && !doc.tileConfig.wrapX && !doc.tileConfig.wrapY);
  const sample = plane(12, 8, (x, y) => gray((x * 93 + y * 42 + x * y) % 256));
  const actual = maps(write(doc, { height: sample })).normal;
  for (let y = 0; y < 8; y += 4) for (let x = 0; x < 12; x += 4) {
    const local = createMaterial3D("Tile", 4, 4).doc;
    const expected = maps(write(local, { height: crop(sample, 12, x, y, 4, 4) })).normal;
    assert.deepEqual(crop(actual, 12, x, y, 4, 4), expected);
  }
  const tiny = createMaterial3D("Pins", 12, 8, 1).doc;
  assert.deepEqual(maps(write(tiny, { height: sample })).normal, plane(12, 8, () => flat));
});

test("height refresh samples the full surface or tile but writes just the selected texels in one undo", () => {
  for (const tile of [0, 4]) for (const source of ["paint", "height"]) {
    const w = 8, h = 4;
    const { doc } = createMaterial3D("Brick", w, h, tile);
    const { normal, height } = doc.material3d.layers;
    doc.material3d.normalSource = source;
    const painted = plane(w, h, (x, y) => [101 + x, 111 + y, 235, x === 2 ? 0 : 119]);
    doc.celStore.get(doc.frames[0].cels[normal]).set(painted);
    doc.celStore.get(doc.frames[0].cels[height]).set(plane(w, h, (x, y) => gray(20 * x + y * 25)));
    doc.frames.push({ ...doc.frames[0], id: "linked", cels: { ...doc.frames[0].cels } });
    doc.activeFrame = 1;
    // Both horizontal edges of the first tile. Include a hole, disjoint
    // islands, a non-zero mask origin and unselected transparent RGB bytes.
    const clip = createSelectionMask({ x: 0, y: 1, w: 4, h: 3 },
      Uint8Array.of(1,1,1,1, 1,0,0,1, 1,1,1,1));
    const snapshot = structuredClone(doc);
    const reference = makeMaterial3DMaps(doc, { ...doc.material3d, normalSource: "height" }).normal;
    const expected = painted.slice(), exported = maps(doc).normal;
    for (const i of [8,9,10,11,16,19,24,25,26,27]) {
      expected.set(rgba(reference, i), 4*i);
      exported.set(rgba(reference, i), 4*i);
    }
    assert.equal(tryHasPaintedNormal(doc, clip).value, true);
    const result = tryCopyHeightToPaintedNormal(doc, clip);
    assert.equal(result.ok, true);
    const next = result.value;
    assert.deepEqual(doc, snapshot);
    assert.equal(next.material3d, doc.material3d);
    assert.equal(next.layers[next.activeLayer].id, normal);
    assert.equal(next.frames[0], doc.frames[0]);
    assert.equal(next.frames[1].cels[height], doc.frames[1].cels[height]);
    const oldId = doc.frames[0].cels[normal], newId = next.frames[1].cels[normal];
    assert.notEqual(newId, oldId);
    assert.equal(next.celStore.get(oldId), doc.celStore.get(oldId));
    assert.deepEqual(next.celStore.get(newId), expected);
    assert.deepEqual(maps(next).normal, exported);
    assert.deepEqual(maps({ ...next, activeFrame: 0 }), maps({ ...doc, activeFrame: 0 }));
    const history = new HistoryStack().record(documentDiff(doc, next));
    assert.equal(history.undoDepth, 1);
    const undo = history.undo(next);
    assert.deepEqual(undo.doc, doc);
    assert.deepEqual(undo.history.redo(undo.doc).doc, next);
  }
});

test("local normal overwrite checks the mask, protects locks and never treats an empty selection as the whole frame", () => {
  const { doc, settings } = createMaterial3D("Wall", 5, 3);
  const layer = doc.layers.find(l => l.id === settings.layers.normal);
  const clip = createSelectionMask({ x: 1, y: 1, w: 3, h: 1 }, Uint8Array.of(1,0,1));
  const frame = doc.frames[0], id = frame.cels[layer.id], pixels = doc.celStore.get(id);
  pixels.set([1,2,3,1], 0);
  pixels.set([1,2,3,1], 7*4); // hole
  assert.equal(tryHasPaintedNormal(doc, clip).value, false);
  pixels.set([1,2,3,1], 8*4);
  assert.equal(tryHasPaintedNormal(doc, clip).value, true);
  const snapshot = structuredClone(doc);
  for (const mask of [null, emptySelection(), { ...clip, mask: new Uint8Array(3) },
    rectangleSelection({ x: 6, y: 1, w: 1, h: 1 }, 8, 3)]) {
    assert.equal(tryCopyHeightToPaintedNormal(doc, mask).ok, false);
  }
  for (const change of [{ locked: true }, { alphaLock: true }, { opacity: 50 }]) {
    const locked = { ...doc, layers: doc.layers.map(l => l === layer ? { ...l, ...change } : l) };
    assert.equal(tryCopyHeightToPaintedNormal(locked, clip).ok, false);
  }
  assert.deepEqual(doc, snapshot);
  delete frame.cels[layer.id];
  doc.celStore.delete(id);
  const { value: next } = tryCopyHeightToPaintedNormal(doc, clip);
  const created = next.celStore.get(next.frames[0].cels[layer.id]);
  const expected = new Uint8ClampedArray(5*3*4);
  expected.set(flat, 6*4); expected.set(flat, 8*4);
  assert.deepEqual(created, expected);
});

test("localized layer labels and rejection of malformed material sizes, sources and strengths", () => {
  const previous = getLocale();
  try {
    setLocale("en-US");
    const { doc, settings } = createMaterial3D("Square", 4, 4);
    assert.equal(doc.layers[0].name, "Base color");
    assert.throws(() => createMaterial3D("Huge", 1025, 1), RangeError);
    assert.throws(() => createMaterial3D("Partial", 7, 4, 4), RangeError);
    assert.throws(() => makeMaterial3DMaps(doc, { ...settings, atlas: true }), RangeError);
    assert.throws(() => makeMaterial3DMaps(doc, { ...settings, strength: NaN }), RangeError);
    assert.throws(() => makeMaterial3DMaps(doc, { ...settings, strength: 65 }), RangeError);
    const broken = { ...doc, layers: doc.layers.slice(1) };
    assert.throws(() => selectMaterial3DChannel(broken, settings, "base"), RangeError);
    assert.throws(() => maps(broken), RangeError);
    setLocale("zh-CN");
    assert.equal(createMaterial3D("墙", 32, 32).doc.layers[0].name, "底色");
  } finally {
    setLocale(previous);
  }
});

test("2D wrapped silhouettes and height offsets match a repeated source for each axis, tiny tiles and every profile", () => {
  for (const [w, h] of [[1, 1], [1, 5], [7, 1], [9, 6]]) {
    const pixel = (x, y) => [70, 85, 50, x === w - 1 && y === h - 1 && w * h > 1 ? 0 : x % 3 ? 255 : 128];
    const offsets = (width, height) => Float32Array.from({ length: width * height },
      (_, i) => ((i % width) % w - (Math.floor(i / width) % h)) * 0.7);
    for (const [wrapX, wrapY] of [[false, true], [true, false], [true, true]]) {
      // The central copy must be farther from any artificial border than the largest bevel.
      const dx = wrapX ? Math.ceil(18 / w) * w : 0, dy = wrapY ? Math.ceil(18 / h) * h : 0;
      const W = w + 2 * dx, H = h + 2 * dy;
      const large = plane(W, H, (x, y) => pixel(x % w, y % h));
      for (const profile of ["smooth", "bevel", "pillow"]) {
        const options = { profile, bevelWidth: 16, strength: 1.2, invertY: profile === "bevel" };
        const expected = generateNormalMap(large, W, H, options, offsets(W, H));
        const actual = generateNormalMap(plane(w, h, pixel), w, h, { ...options, wrapX, wrapY }, offsets(w, h));
        assert.deepEqual(actual, crop(expected, W, dx, dy, w, h));
      }
    }
  }
});

test("32px running bond matches a 3x3 reference for 3D height, 2D layer bias, all frames and missing-map export", async () => {
  const brick = (x, y) => {
    const u = (x + 5 + 8 * (Math.floor((y + 3) / 8) % 2)) % 16, v = (y + 3) % 8;
    return u && v ? [185, 80, 62, 255] : [0, 0, 0, 0];
  };
  const wall = n => {
    const { doc } = createMaterial3D("Wall", n, n);
    delete doc.material3d;
    doc.layers = [newRasterLayer("mortar", "Mortar"), { ...newRasterLayer("raised", "Brick"), heightBias: 2 }];
    doc.frames[0].cels = { mortar: "mortar", raised: "raised" };
    doc.celStore = new Map([["mortar", plane(n, n, () => gray(100))], ["raised", plane(n, n, brick)]]);
    doc.tileConfig.wrapX = doc.tileConfig.wrapY = n === 32;
    return doc;
  };
  const doc = wall(32), before = structuredClone(doc);
  const baked = d => readMaterialFrame(generateFrameNormal(d)).normal;
  const expected = crop(baked(wall(96)), 96, 32, 32, 32, 32);
  assert.notDeepEqual(expected, plane(32, 32, () => flat));
  assert.deepEqual(baked(doc), expected);
  assert.deepEqual(readMaterialFrame(generateAllFramesNormal(doc)).normal, expected);
  const temporary = await prepareExportMaps({ doc, maps: {
    normal: true, emission: false, specular: false, preset: "metal", colors: [],
  } });
  assert.deepEqual(readMaterialFrame(temporary).normal, expected);
  assert.deepEqual(doc, before);
  const material = write(createMaterial3D("Wall", 32, 32).doc, {
    height: plane(32, 32, (x, y) => gray(brick(x, y)[3])),
  });
  assert.deepEqual(maps(material).normal, expected);
  const solid = { ...doc, layers: [doc.layers[0], { ...doc.layers[1], visible: false }] };
  assert.deepEqual(baked(solid), plane(32, 32, () => flat));
  const isolated = baked({ ...solid, tileConfig: { ...doc.tileConfig, wrapX: false, wrapY: false } });
  assert.deepEqual(rgba(isolated, 16 * 32), [51, 128, 230, 255]);
  assert.deepEqual(rgba(isolated, 16 * 32 + 31), [204, 128, 230, 255]);
});
