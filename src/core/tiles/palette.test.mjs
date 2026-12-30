import assert from "node:assert/strict";
import test from "node:test";
import { selectTileset, tilePaletteForDocument, tileStampPage } from "./palette.ts";
import { packTileCell } from "./tilemap.ts";

const set = (id, ...indices) => ({ id, autoTileMode: "none", tiles: indices.map(index => ({ index })) });
const stamp = (...cells) => ({ width: cells.length, height: 1, cells: Uint32Array.from(cells) });
const floor = set("floor", 2, 7, 8);
const wall = set("wall", 1, 2);
const doc = {
  activeLayer: 0, tilesets: [floor, wall],
  layers: [{ kind: "tilemap", tilesetId: "floor" }, { kind: "tilemap", tilesetId: "wall" }, { kind: "raster" }],
};

test("layer changes recover the matching brush, including orientation and multi-cell holes", () => {
  const first = { ...tilePaletteForDocument(doc), mode: "pixel", onlyCell: true, stamp: stamp(7, 0, packTileCell(8, { rot90: true })) };
  assert.equal(selectTileset(first, floor), first);
  const other = tilePaletteForDocument({ ...doc, activeLayer: 1 }, first);
  assert.equal(other.tilesetId, "wall");
  assert.deepEqual(other.stamp, stamp(1));
  assert.equal(other.mode, "stamp");
  assert.equal(other.onlyCell, undefined);
  assert.equal(tilePaletteForDocument(doc, other, false), other);
  assert.equal(tilePaletteForDocument({ ...doc, activeLayer: 2 }, other), other);
  const back = tilePaletteForDocument(doc, { ...other, stamp: stamp(2) });
  assert.equal(back.mode, "pixel");
  assert.equal(back.onlyCell, true);
  assert.deepEqual(back.stamp, first.stamp);
  assert.deepEqual(selectTileset(back, wall).stamp, stamp(2));
});

test("undo/removal cannot leave a stale stamp or stale terrain mode in a restored set", () => {
  const stale = { tilesetId: "floor", mode: "terrain", stamp: stamp(2, 44) };
  const back = tilePaletteForDocument(doc, selectTileset(stale, wall));
  assert.deepEqual(back.stamp, stamp(2));
  assert.equal(back.mode, "stamp");
  const empty = selectTileset(back, set("floor"));
  assert.equal(empty.stamp, null);
  const removed = tilePaletteForDocument({ ...doc, tilesets: [wall], activeLayer: 1 }, empty);
  assert.equal(removed.saved?.has("floor"), false);
  assert.equal(tilePaletteForDocument({ ...doc, tilesets: [] }, removed).tilesetId, null);
});

test("sparse indices and transformed samples resolve to sorted thumbnail pages", () => {
  const tiles = Array.from({ length: 49 }, (_, i) => ({ index: 100 + 2 * i }));
  assert.equal(tileStampPage(tiles, stamp(170), 36), 0);
  assert.equal(tileStampPage(tiles, stamp(0, packTileCell(172, { flipH: true, rot90: true })), 36), 1);
  assert.equal(tileStampPage(tiles, stamp(196), 24), 2);
  assert.equal(tileStampPage(tiles, stamp(196), 48), 1);
  assert.equal(tileStampPage(tiles, null, 36), 0);
});
