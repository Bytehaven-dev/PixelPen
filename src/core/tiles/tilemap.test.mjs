import assert from "node:assert/strict";
import test from "node:test";
import { decodeProjectPacket, encodeProjectPacket } from "../bridge.ts";
import { compositeFrame } from "../compositor.ts";
import { documentDiff, HistoryStack } from "../history.ts";
import { image, rgba } from "../drawing/testSetup.mjs";
import { defaultMetadata, defaultTileConfig } from "../types.ts";
import { getAutoTileLayout } from "./autotile.ts";
import { convertRasterLayerToTilemap, extractTilesetFromRaster } from "./extractTileset.ts";
import { paintTerrainBrush } from "./terrainBrush.ts";
import { tileEditBounds, tryMergeTileStroke, tryPaintTilePixel } from "./paintStroke.ts";
import {
  editTilePixelInPlace, floodFillTiles, getTilemapContext, locateTilePixel, packTileCell, paintTileStamp,
  pickTileAt, rasterizeTilemap, transformTilePixels, transformTileStamp, unpackTileCell, updateTilemapCel,
} from "./tilemap.ts";
import { deleteTiles, duplicateTile, updateTileMetadata } from "./tilesetOps.ts";

const grid = (width, height, cells = Array(width * height).fill(0)) => ({ width, height, cells: Uint32Array.from(cells) });
const tile = (index, terrainMask) => ({ index, celId: "tile_" + index, collision: "none", props: {}, terrainMask });
const tileset = (id, tiles, mode = "none") => ({ id, name: id, tileW: 2, tileH: 2, autoTileMode: mode, tiles });
const layer = (id, kind, tilesetId) => ({
  id, kind, tilesetId, parentId: null, name: id, visible: true, opacity: 100, locked: false, alphaLock: false,
  blendMode: "normal",
});
const frame = (id, cels) => ({ id, durationMs: 100, cels, events: [] });
const documentWith = (fields) => ({
  format: "pixel-pen", version: 1, name: "test", width: 4, height: 2, fps: 8, activeLayer: 0, activeFrame: 0,
  frames: [frame("f0", {})], layers: [], tags: [], palette: [], paletteVariants: [], exportProfiles: [],
  metadata: defaultMetadata(), tileConfig: defaultTileConfig(), normalMap: { enabled: false, cels: {} },
  celStore: new Map(), ...fields,
});

test("tile cells use an unsigned u32 with the Role 0 boundary bits", () => {
  const flags = { flipH: true, flipV: true, rot90: true };
  assert.equal(packTileCell(0), 0);
  assert.equal(packTileCell(0xffffff, flags), 0xe0ffffff);
  assert.deepEqual(unpackTileCell(0xe0ffffff), { index: 0xffffff, ...flags });
  assert.equal(packTileCell(8, { flipH: true }), 0x20000008);
  assert.equal(packTileCell(8, { flipV: true }), 0x40000008);
  assert.equal(packTileCell(8, { rot90: true }), 0x80000008);
  for (const index of [-1, 1.5, 0x1000000, NaN]) assert.throws(() => packTileCell(index), RangeError);
});

function brickMap(index = 9, mode = "blob47") {
  const brick = { ...tile(index, mode === "none" ? undefined : 0), collision: "customRect",
    collisionRect: { x: 0, y: 0, w: 1, h: 2 }, props: { floor: { material: "stone" } } };
  const cells = new Uint32Array(10).fill(index);
  cells[4] = packTileCell(index, { flipH: true, rot90: true });
  return documentWith({ width: 20, layers: [layer("map", "tilemap", "floor")],
    frames: [frame("f0", { map: "grid" })], tilesets: [tileset("floor", [brick], mode)],
    tilemapStore: new Map([["grid", cells]]), tilePixelStore: new Map([[brick.celId, image(["rg", "bw"])]]) });
}

const localEdit = (doc, x = 8, y = 0, color = [9, 8, 7, 255], base = doc) =>
  tryPaintTilePixel(doc, base, x, y, color, "map", 0, tileEditBounds({ x: 8, y: 0 }, 2, 2));

test("This cell forks one transformed brick out of ten, preserves terrain defaults, and undoes as one stroke", () => {
  for (const mode of ["none", "blob16", "blob47"]) {
    const doc = brickMap(9, mode);
    const before = compositeFrame(doc, 0);
    const original = doc.tilesets[0].tiles[0];
    assert.equal(localEdit(doc, 8, 0, [255, 255, 255, 255]).value, doc);
    const first = localEdit(doc).value;
    const draft = localEdit(first, 9, 0, [5, 4, 3, 255], doc).value;
    assert.equal(localEdit(draft, 10, 0, undefined, doc).value, draft);
    const next = tryMergeTileStroke(doc, doc, draft).value;
    assert.equal(next.tilesets[0].tiles.length, 2);
    const copy = next.tilesets[0].tiles[1];
    assert.deepEqual({ ...copy, index: original.index, celId: original.celId }, original);
    assert.notEqual(copy.props.floor, original.props.floor);
    assert.notEqual(copy.collisionRect, original.collisionRect);
    assert.deepEqual(next.tilePixelStore.get(original.celId), image(["rg", "bw"]));
    assert.equal(getTilemapContext(next).cells[4], packTileCell(copy.index, { flipH: true, rot90: true }));
    const after = compositeFrame(next, 0);
    assert.deepEqual(rgba(after, 8), [9, 8, 7, 255]);
    assert.deepEqual(rgba(after, 9), [5, 4, 3, 255]);
    for (let i = 0; i < 40; i++) if (i !== 8 && i !== 9) assert.deepEqual(rgba(after, i), rgba(before, i));
    if (mode !== "none") assert.equal(paintTerrainBrush(grid(1, 1), next.tilesets[0], 0, 0, true)[0], 9);
    const again = localEdit(next, 8, 1).value;
    assert.equal(again.tilesets, next.tilesets);
    const history = new HistoryStack().record(documentDiff(doc, next));
    const back = history.undo(next);
    assert.deepEqual(back.doc, doc);
    assert.deepEqual(back.history.redo(back.doc).doc, next);
    assert.deepEqual(compositeFrame(decodeProjectPacket(encodeProjectPacket(next)).doc, 0), after);
    assert.equal(tryMergeTileStroke({ ...doc, tilesets: [...doc.tilesets] }, doc, draft).error.code, "REVISION_CONFLICT");
  }
});

test("local edits detach linked frames, respect locked layers, and split a re-used variant again", () => {
  const doc = brickMap();
  doc.layers.push({ ...layer("other", "tilemap", "floor"), locked: true });
  doc.frames[0].cels.other = "grid";
  doc.frames.push(frame("f1", { map: "grid" }));
  const next = localEdit(doc).value;
  assert.notEqual(next.frames[0].cels.map, "grid");
  assert.equal(next.frames[0].cels.other, "grid");
  assert.equal(next.frames[1].cels.map, "grid");
  assert.equal(next.tilemapStore.get("grid"), doc.tilemapStore.get("grid"));
  const variant = next.tilesets[0].tiles[1];
  const shared = updateTilemapCel(next, g => paintTileStamp(g, 0, 0, grid(1, 1, [variant.index])));
  const split = localEdit(shared, 8, 1).value;
  assert.equal(split.tilesets[0].tiles.length, 3);
  assert.equal(getTilemapContext(split).cells[0], variant.index);
  assert.equal(split.tilePixelStore.get(variant.celId), shared.tilePixelStore.get(variant.celId));
  doc.layers[0].locked = true;
  assert.equal(localEdit(doc).value, doc);
});

test("no local variant is allocated for empty, alpha-locked transparent or exhausted terrain cells", () => {
  const doc = brickMap();
  doc.layers[0].alphaLock = true;
  doc.tilePixelStore.set("tile_9", image(["rg", "b."]));
  assert.equal(localEdit(doc).value, doc);
  doc.tilemapStore.get("grid")[4] = 0;
  assert.equal(localEdit(doc).value, doc);
  const full = brickMap(65535);
  assert.equal(localEdit(full).issues[0].messageKey, "tile.variantLimit");
  assert.equal(full.tilesets[0].tiles.length, 1);
});

test("whole-stamp transforms move each cell and compose its existing orientation", () => {
  const stamp = grid(2, 3, [1, 2, 3, 4, 5, 6]);
  const rotated = transformTileStamp(stamp, { flipH: true, rot90: true });
  assert.deepEqual([rotated.width, rotated.height], [3, 2]);
  assert.deepEqual([...rotated.cells].map((raw) => unpackTileCell(raw).index), [6, 4, 2, 5, 3, 1]);
  const original = image(["rg", "bw"]);
  for (let inner = 0; inner < 8; inner++) {
    for (let outer = 0; outer < 8; outer++) {
      const transform = (bits) => ({ flipH: !!(bits & 1), flipV: !!(bits & 2), rot90: !!(bits & 4) });
      const stamp = grid(1, 1, [packTileCell(1, transform(inner))]);
      const combined = unpackTileCell(transformTileStamp(stamp, transform(outer)).cells[0]);
      const first = transformTilePixels(original, 2, 2, transform(inner));
      assert.deepEqual(transformTilePixels(original, 2, 2, combined), transformTilePixels(first, 2, 2, transform(outer)));
    }
  }
  const map = grid(3, 2, [9, 9, 9, 9, 9, 9]);
  assert.deepEqual([...paintTileStamp(map, -1, 1, stamp)], [9, 9, 9, 2, 9, 9]);
  assert.equal(paintTileStamp(map, 4, 0, stamp), map.cells);
});

test("picker and four-connected fill respect orientation, boundaries and empty cells", () => {
  const flip = packTileCell(3, { flipH: true });
  const map = grid(3, 3, [3, 3, flip, 3, 2, 3, 2, 3, 3]);
  assert.equal(pickTileAt(map, 2, 0), flip);
  assert.equal(pickTileAt(map, 3, 0), undefined);
  assert.deepEqual([...floodFillTiles(map, 0, 0, 0)], [0, 0, flip, 0, 2, 3, 2, 3, 3]);
  assert.equal(floodFillTiles(map, 1, 0, 3), map.cells);
});

test("editing flipH + rot90 hits the original pixel and refreshes every shared instance", () => {
  const art = image(["rg", "bw"]);
  const set = tileset("dungeon", [tile(1)]);
  const doc = documentWith({
    layers: [layer("map", "tilemap", set.id)], frames: [frame("f0", { map: "map_0" })], tilesets: [set],
    tilemapStore: new Map([["map_0", Uint32Array.of(1, packTileCell(1, { flipH: true, rot90: true }))]]),
    tilePixelStore: new Map([["tile_1", art]]),
  });
  const context = getTilemapContext(doc);
  const hit = locateTilePixel(context, 4, 2, 2, 0);
  assert.deepEqual([hit.x, hit.y], [1, 1]);
  const paint = [76, 90, 102, 255];
  const edited = editTilePixelInPlace(doc, 2, 0, paint);
  assert.equal(edited.tilemapStore, doc.tilemapStore);
  assert.deepEqual(rgba(edited.tilePixelStore.get("tile_1"), 3), paint);
  assert.deepEqual(rgba(art, 3), [255, 255, 255, 255]);
  const view = rasterizeTilemap(context, 4, 2, set, edited.tilePixelStore);
  assert.deepEqual(rgba(view, 5), paint);
  assert.deepEqual(rgba(view, 2), paint);
});

test("rectangular rotations match the compositor and have an uneditable clipped border", () => {
  const set = { ...tileset("wide", [tile(1)]), tileW: 3 };
  const doc = documentWith({
    width: 3, layers: [layer("map", "tilemap", set.id)], frames: [frame("f0", { map: "map_0" })], tilesets: [set],
    tilemapStore: new Map([["map_0", Uint32Array.of(packTileCell(1, { flipH: true, rot90: true }))]]),
    tilePixelStore: new Map([["tile_1", image(["rgw", "b.r"])]]),
  });
  const context = getTilemapContext(doc);
  assert.equal(locateTilePixel(context, 3, 2, 2, 0), undefined);
  assert.deepEqual(rasterizeTilemap(context, 3, 2, set, doc.tilePixelStore), image(["rw.", ".g."]));
  assert.deepEqual(compositeFrame(doc, 0), image(["rw.", ".g."]));
});

test("raster extraction deduplicates transforms and preserves partial cells and transparent RGB", () => {
  const pixels = image(["rgbr.", "bwwg.", "....x"], { x: [12, 34, 56, 0] });
  const exact = extractTilesetFromRaster(pixels, 5, 3, 2, 2);
  const dedup = extractTilesetFromRaster(pixels, 5, 3, 2, 2, true);
  assert.equal(exact.tileset.tiles.length, 3);
  assert.equal(dedup.tileset.tiles.length, 2);
  assert.equal(dedup.tilemap.cells[1], packTileCell(1, { rot90: true }));
  assert.deepEqual(rasterizeTilemap(dedup.tilemap, 5, 3, dedup.tileset, dedup.tilePixelStore), pixels);
  assert.deepEqual(rasterizeTilemap(dedup.tilemap, 5, 3, dedup.tileset, dedup.tilePixelStore, { x: 3, y: 1, w: 2, h: 2 }),
    image(["g.", ".x"], { x: [12, 34, 56, 0] }));
});

test("raster layer conversion preserves links and survives a PXP1 packet round trip", () => {
  const pixels = image(["rgrg", "bwbw"]);
  const doc = documentWith({
    layers: [layer("floor", "raster")],
    frames: [frame("f0", { floor: "r0" }), frame("f1", { floor: "r0" }), frame("f2", {})],
    celStore: new Map([["r0", pixels]]),
  });
  const next = convertRasterLayerToTilemap(doc, "floor", 2, 2);
  const reopened = decodeProjectPacket(encodeProjectPacket(next)).doc;
  assert.equal(reopened.layers[0].kind, "tilemap");
  assert.equal(reopened.frames[0].cels.floor, reopened.frames[1].cels.floor);
  assert.deepEqual(reopened.frames[2].cels, {});
  assert.equal(next.celStore.has("r0"), false);
  assert.equal(doc.celStore.get("r0"), pixels);
  const context = getTilemapContext(reopened);
  assert.deepEqual(rasterizeTilemap(context, 4, 2, context.tileset, reopened.tilePixelStore), pixels);
});

test("terrain paint reconnects the center and neighbors for both Blob layouts", () => {
  for (const mode of ["blob16", "blob47"]) {
    const set = tileset(mode, getAutoTileLayout(mode).slots.map((slot) => tile(2 * slot.index + 10, slot.mask)), mode);
    let map = grid(4, 3, [0, 0, 0, 1, ...Array(8).fill(0)]);
    for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
      map = { ...map, cells: paintTerrainBrush(map, set, x, y, true) };
    }
    const mask = (cells) => set.tiles.find(({ index }) => index === cells[5]).terrainMask;
    assert.equal(mask(map.cells), mode === "blob16" ? 15 : 255);
    assert.equal(map.cells[3], 1);
    const erased = paintTerrainBrush(map, set, 1, 0, false);
    assert.equal(erased[1], 0);
    assert.equal(mask(erased), mode === "blob16" ? 14 : 124);
    const incomplete = { ...set, tiles: [set.tiles[0]] };
    const two = grid(2, 1, [set.tiles[0].index, 0]);
    assert.throws(() => paintTerrainBrush(two, incomplete, 1, 0, true), /地形集缺少/);
    assert.equal(two.cells[1], 0);
  }
});

test("tile management keeps cross-tileset links valid and copies independent art and metadata", () => {
  const a = tileset("a", [tile(1)]);
  const b = tileset("b", [tile(1)]);
  const doc = documentWith({
    layers: [layer("a", "tilemap", a.id), layer("b", "tilemap", b.id)], tilesets: [a, b],
    frames: [frame("f0", { a: "shared", b: "shared" }), frame("f1", { a: "shared" })],
    tilemapStore: new Map([["shared", Uint32Array.of(1, 1)]]), tilePixelStore: new Map([["tile_1", image(["rr", "rr"])]])
  });
  const cleared = updateTilemapCel(doc, (map) => floodFillTiles(map, 0, 0, 0));
  assert.equal(cleared.frames[0].cels.a, cleared.frames[1].cels.a);
  assert.equal(cleared.frames[0].cels.b, "shared");
  assert.deepEqual([...getTilemapContext(cleared, "b").cells], [1, 1]);
  const metadata = updateTileMetadata(doc, "a", 1, { collision: "customRect", props: { surface: { name: "stone" } } });
  const duplicated = duplicateTile(metadata, "a", 1);
  const [source, copy] = duplicated.tilesets[0].tiles;
  assert.deepEqual(copy.collisionRect, { x: 0, y: 0, w: 2, h: 2 });
  assert.deepEqual(copy.props, source.props);
  assert.notEqual(copy.props.surface, source.props.surface);
  assert.notEqual(duplicated.tilePixelStore.get(copy.celId), duplicated.tilePixelStore.get(source.celId));
  const deleted = deleteTiles(duplicated, "a", [1]);
  assert.deepEqual([...getTilemapContext(deleted, "a", 1).cells], [0, 0]);
  assert.deepEqual([...getTilemapContext(deleted, "b").cells], [1, 1]);
  assert.equal(deleted.tilePixelStore.has("tile_1"), true);
});
