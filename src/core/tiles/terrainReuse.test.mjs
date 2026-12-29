import assert from "node:assert/strict";
import test from "node:test";
import { decodeProjectPacket, encodeProjectPacket } from "../bridge.ts";
import { documentDiff, HistoryStack } from "../history.ts";
import { createAutoTileTemplate } from "./autotile.ts";
import { extractTerrainTilesetFromAtlas } from "./extractTileset.ts";
import { createTerrainBrush } from "./terrainBrush.ts";
import { planTerrainReuse } from "./terrainReuse.ts";
import { packTileCell } from "./tilemap.ts";
import { addTilesetAsset } from "./tilesetOps.ts";

const tile = (index, terrainMask, collision = "none", collisionRect) => ({
  index, terrainMask, collision, collisionRect, celId: "tile" + index, props: { material: "snow" },
});
const set = (id, tiles, autoTileMode = "blob16") => ({ id, name: id, tileW: 8, tileH: 8, autoTileMode, tiles });
const pair = (a, b, mode) => ({
  ...createAutoTileTemplate("blob16", 8).doc, tilesets: [set("grass", a), set("snow", b, mode)],
});
const plan = (doc, options) => planTerrainReuse(doc, "grass", "snow", options);
const half = { x: 0, y: 4, w: 8, h: 4 };

test("terrain reuse · 47 masks survive an 8×6 to 12×4 reskin, one undo/redo and packet roundtrip", () => {
  let { doc, guide } = createAutoTileTemplate("blob47", 8);
  const grass = extractTerrainTilesetFromAtlas(guide.pixels, 64, 48, 8, 8, "blob47");
  const snow = extractTerrainTilesetFromAtlas(new Uint8ClampedArray(96 * 32 * 4).fill(240), 96, 32, 8, 8, "blob47");
  grass.tileset.id = "grass";
  snow.tileset.id = "snow";
  const shapes = ["full", "slopeL", "slopeR", "customRect"];
  for (const [i, entry] of grass.tileset.tiles.entries()) {
    entry.collision = shapes[i % shapes.length];
    if (entry.collision === "customRect") entry.collisionRect = { ...half };
    entry.props = { material: "grass" };
  }
  for (const entry of snow.tileset.tiles) {
    entry.index = 100 - entry.index;
    entry.props = { material: "snow" };
  }
  snow.tileset.tiles.reverse();
  for (const asset of [grass, snow]) doc = addTilesetAsset(doc, asset.tileset, asset.tilePixelStore);
  const { changes, next } = plan(doc);
  assert.equal(changes, 47);
  assert.equal(next.tilesets[0], doc.tilesets[0]);
  for (const key of ["tilePixelStore", "tilemapStore", "frames", "layers", "celStore"]) assert.equal(next[key], doc[key]);
  for (const [i, updated] of next.tilesets[1].tiles.entries()) {
    const from = grass.tileset.tiles.find(entry => entry.terrainMask === updated.terrainMask);
    const original = snow.tileset.tiles[i];
    assert.equal(original.collision, "none");
    assert.equal(updated.index, original.index);
    assert.equal(updated.celId, original.celId);
    assert.equal(updated.props, original.props);
    assert.equal(updated.collision, from.collision);
    if (from.collisionRect) {
      assert.deepEqual(updated.collisionRect, half);
      assert.notEqual(updated.collisionRect, from.collisionRect);
    }
  }
  assert.equal(plan(next).next, next);
  const diff = documentDiff(doc, next);
  assert.deepEqual(Object.keys(diff.after), ["tilesets"]);
  const history = new HistoryStack().record(diff);
  assert.equal(history.undoDepth, 1);
  const undo = history.undo(next);
  assert.equal(undo.doc.tilesets, doc.tilesets);
  assert.equal(undo.history.undoDepth, 0);
  const redo = undo.history.redo(undo.doc);
  assert.equal(redo.doc.tilesets, next.tilesets);
  const reopened = decodeProjectPacket(encodeProjectPacket(redo.doc)).doc;
  assert.deepEqual(reopened.tilesets, next.tilesets);
  assert.equal(createTerrainBrush(reopened.tilesets[1]).indices.size, 47);
});

test("terrain reuse · conflicting source shapes are never guessed and duplicate identical shapes are safe", () => {
  const doc = pair([tile(1, 0, "customRect", half), tile(2, 0, "customRect", { ...half, h: 2 }),
    tile(3, 1, "slopeL"), tile(4, 1, "slopeL"), tile(5, 3, "full"), tile(6, 3, "none")],
    [tile(7, 0), tile(8, 1), tile(9, 1), tile(10, 3), tile(11, 4), tile(12, 16), tile(13)]);
  const p = plan(doc, { replace: new Set([7, 10]) });
  assert.deepEqual(p.rows.map(r => r.status), ["ambiguous", "change", "change", "ambiguous", "missing", "invalidMask", "noMask"]);
  assert.equal(p.rows[0].alternative.index, 2);
  assert.equal(p.changes, 2);
  assert.equal(p.next.tilesets[1].tiles[0], doc.tilesets[1].tiles[0]);
  assert.equal(p.next.tilesets[1].tiles[1].collision, "slopeL");
});

test("terrain reuse · keep existing collision unless explicitly replacing that target, including clearing", () => {
  const doc = pair([tile(1, 0, "full"), tile(2, 2), tile(3, 3, "customRect", half)],
    [tile(2, 2, "slopeL"), tile(1, 0, "customRect", half), tile(3, 3, "customRect", { ...half })]);
  assert.deepEqual(plan(doc).rows.map(r => r.status), ["conflict", "conflict", "same"]);
  assert.equal(plan(doc).next, doc);
  const { next, changes } = plan(doc, { replace: new Set([1]) });
  assert.equal(changes, 1);
  assert.equal(next.tilesets[1].tiles[1].collision, "full");
  assert.equal(Object.hasOwn(next.tilesets[1].tiles[1], "collisionRect"), false);
  assert.equal(next.tilesets[1].tiles[0], doc.tilesets[1].tiles[0]);
  assert.equal(plan(next, { replace: new Set([2]) }).next.tilesets[1].tiles[0].collision, "none");
});

test("terrain reuse · validate width, height, mode, source, target and malformed custom rectangles", () => {
  const doc = pair([tile(1, 1, "customRect", { ...half, w: 0 }), tile(2, 2, "customRect")], [tile(1, 1), tile(2, 2)]);
  const [src, dst] = doc.tilesets;
  for (const [patch, reason] of [[{ tileW: 9 }, "size"], [{ tileH: 9 }, "size"], [{ autoTileMode: "blob47" }, "mode"],
    [{ autoTileMode: "none" }, "noTerrain"], [{ tiles: [] }, "empty"], [{ tiles: [tile(1)] }, "noTerrain"]]) {
    const changed = { ...doc, tilesets: [{ ...src, ...patch }, dst] };
    const p = plan(changed, { fillMissingMasks: true, replace: new Set([1]) });
    assert.equal(p.next, changed);
    assert.equal(p.problem, reason);
  }
  for (const id of ["grass", "unknown"]) assert.equal(planTerrainReuse(doc, "grass", id).problem, "sets");
  assert.deepEqual(plan(doc).rows.map(r => r.status), ["invalidRect", "invalidRect"]);
  assert.equal(plan(doc).next, doc);
});

test("terrain reuse · explicit ID fill handles mask zero and rejects missing IDs and reordered assignments", () => {
  const doc = pair([tile(3, 0, "slopeR"), tile(1, 15, "full")], [tile(1, 15), tile(3)]);
  assert.equal(plan(doc).rows[1].status, "noMask");
  const filled = plan(doc, { fillMissingMasks: true });
  assert.equal(filled.changes, 2);
  assert.equal(filled.next.tilesets[1].tiles[1].terrainMask, 0);
  assert.equal(filled.next.tilesets[1].tiles[1].collision, "slopeR");
  for (const targets of [[tile(1, 15), tile(4)], [tile(1, 0), tile(3)], [tile(3)]]) {
    const p = plan(pair(doc.tilesets[0].tiles, targets), { fillMissingMasks: true });
    assert.equal(p.canFillMasks, false);
    assert.equal(p.rows.at(-1).status, "noMask");
  }
});

test("terrain reuse · excluding one visual variant preserves its metadata even with the same mask", () => {
  const doc = pair([tile(1, 5, "slopeR")], [tile(5, 5), tile(6, 5)]);
  const p = plan(doc, { skip: new Set([6]) });
  assert.deepEqual(p.rows.map(r => r.status), ["change", "skip"]);
  assert.equal(p.changes, 1);
  assert.equal(p.next.tilesets[1].tiles[1], doc.tilesets[1].tiles[1]);
  assert.equal(plan(doc, { skip: new Set([5, 6]) }).next, doc);
});

test("terrain reuse · plain sets require full explicit conversion, and cannot partially convert locked tiles", () => {
  const doc = pair([tile(1, 0), tile(2, 9, "full")], [tile(2), tile(1)], "none");
  assert.equal(plan(doc).next, doc);
  const promoted = plan(doc, { fillMissingMasks: true }).next.tilesets[1];
  assert.equal(promoted.autoTileMode, "blob16");
  assert.deepEqual(promoted.tiles.map(t => t.terrainMask), [9, 0]);
  const locked = {
    ...doc, layers: [{ id: "parent", kind: "group", locked: true, parentId: null },
      { id: "wall", kind: "tilemap", tilesetId: "snow", parentId: "parent" }],
    frames: [{ cels: {} }, { cels: { wall: "map" } }],
    tilemapStore: new Map([["map", Uint32Array.of(packTileCell(1, { flipH: true, rot90: true }))]]),
  };
  const options = { fillMissingMasks: true, replace: new Set([1]) };
  const p = plan(locked, options);
  assert.equal(p.problem, "incomplete");
  assert.equal(p.next, locked);
  const terrain = { ...locked, tilesets: [locked.tilesets[0], { ...locked.tilesets[1], autoTileMode: "blob16" }] };
  const result = plan(terrain, options);
  assert.deepEqual(result.rows.map(r => r.status), ["change", "locked"]);
  assert.equal(result.next.tilesets[1].tiles[1], terrain.tilesets[1].tiles[1]);
  assert.equal(result.next.tilemapStore, locked.tilemapStore);
});
