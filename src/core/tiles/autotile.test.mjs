import assert from "node:assert/strict";
import test from "node:test";
import {
  autoTileMaskAt, autoTileMaskFromPeeringBits, createAutoTileGuide, createAutoTileTemplate,
  getAutoTileLayout, getAutoTileSlot, getAutoTileSlotAt, normalizeAutoTileMask, resolveAutoTileLayout,
} from "./autotile.ts";
import { getTileGridLines, getTileWrapCopies } from "./wrap.ts";
import { createSandboxIsland, SANDBOX_SIDE } from "./sandbox.ts";
import { compositeFrame } from "../compositor.ts";

const around = [1, 2, 5, 8, 7, 6, 3, 0];

function rawNeighborhood(mask) {
  const terrain = Array(9).fill(false);
  terrain[4] = true;
  for (const [bit, cell] of around.entries()) terrain[cell] = (mask & (1 << bit)) !== 0;
  return terrain;
}

function expectedBlob47(terrain) {
  const [nw, n, ne, w, , e, sw, s, se] = terrain;
  return Number(n) + 2 * Number(n && e && ne) + 4 * Number(e) + 8 * Number(e && s && se)
    + 16 * Number(s) + 32 * Number(s && w && sw) + 64 * Number(w) + 128 * Number(w && n && nw);
}

test("all 256 neighbor combinations resolve to 47 unique valid slots in both Blob47 layouts", () => {
  const expected = new Set();
  for (let rawMask = 0; rawMask < 256; rawMask++) {
    const terrain = rawNeighborhood(rawMask);
    const mask = expectedBlob47(terrain);
    expected.add(mask);
    assert.equal(autoTileMaskAt("blob47", terrain, 3, 3, 1, 1), mask);
    assert.equal(normalizeAutoTileMask("blob47", rawMask), mask);
  }
  assert.equal(expected.size, 47);

  for (const wide of [false, true]) {
    const layout = getAutoTileLayout("blob47", wide);
    assert.equal(layout.columns * layout.rows, 48);
    const ordered = [...expected].sort((a, b) => a - b);
    assert.deepEqual(layout.slots.map((slot) => slot.mask), ordered);
    for (const [index, mask] of ordered.entries()) {
      const slot = getAutoTileSlot(layout, mask);
      assert.equal(slot.index, index);
      assert.equal(slot.x, index % layout.columns);
      assert.equal(slot.y, Math.floor(index / layout.columns));
      assert.ok(slot.y < layout.rows);
      assert.equal(getAutoTileSlotAt(layout, slot.x, slot.y), slot);
      assert.equal(autoTileMaskFromPeeringBits("blob47", slot.peeringBits), mask);
      assert.equal(slot.wangId.reduce((value, bit, position) => value | (bit << position), 0), mask);
    }
    assert.equal(getAutoTileSlotAt(layout, layout.columns - 1, layout.rows - 1), undefined);
    assert.equal(getAutoTileSlotAt(layout, -1, 0), undefined);
    assert.equal(getAutoTileSlotAt(layout, layout.columns, 0), undefined);
  }
});

test("Godot peering and Tiled Wang IDs preserve clockwise order and the 16-slot side contract", () => {
  const layout = getAutoTileLayout("blob16");
  for (let mask = 0; mask < 16; mask++) {
    const slot = getAutoTileSlot(layout, mask);
    assert.equal(slot.index, mask);
    assert.equal(slot.x, mask % 4);
    assert.equal(slot.y, Math.floor(mask / 4));
    assert.equal(autoTileMaskFromPeeringBits("blob16", slot.peeringBits), mask);
    assert.deepEqual(slot.wangId, [mask & 1, 0, (mask >> 1) & 1, 0, (mask >> 2) & 1, 0, (mask >> 3) & 1, 0]);
  }
  const expected = ["top_side", "top_right_corner", "right_side", "bottom_right_corner",
    "bottom_side", "bottom_left_corner", "left_side", "top_left_corner"];
  assert.deepEqual(getAutoTileSlot(getAutoTileLayout("blob47"), 255).peeringBits, expected);
  assert.equal(autoTileMaskAt("blob16", rawNeighborhood(255), 3, 3, 1, 1), 15);
  assert.equal(autoTileMaskAt("blob47", [true, false], 2, 1, 0, 0), 0);
  assert.equal(autoTileMaskAt("blob47", [true, false], 2, 1, 1, 0), null);
  assert.equal(autoTileMaskAt("blob47", [true, true, true, true], 2, 2, 0, 0), 4 | 8 | 16);
});

test("templates are export-empty PXP documents with independent semi-transparent guides", () => {
  for (const [mode, columns, rows] of [["blob16", 4, 4], ["blob47", 8, 6]]) {
    const { doc, guide } = createAutoTileTemplate(mode, 16);
    assert.equal(doc.version, 1);
    assert.equal(doc.width, columns * 16);
    assert.equal(doc.height, rows * 16);
    assert.equal(doc.tileConfig.autoTileMode, mode);
    assert.equal(doc.tileConfig.gridW, 16);
    assert.deepEqual([guide.width, guide.height], [doc.width, doc.height]);
    assert.ok(guide.pixels.some((byte, i) => i % 4 === 3 && byte > 0 && byte < 255));
    assert.ok(guide.pixels.every((byte, i) => i % 4 !== 3 || byte < 255));
    assert.equal(doc.celStore.size, 0);
    assert.ok(compositeFrame(doc, 0, { forExport: true }).every((byte) => byte === 0));
  }
  const layout = resolveAutoTileLayout("blob47", 96, 64, 8, 16);
  assert.equal(layout.columns, 12);
  assert.equal(resolveAutoTileLayout("blob47", 97, 64, 8, 16), undefined);
  assert.equal(resolveAutoTileLayout("blob47", 64, 0, 8, 0), undefined);
  const guide = createAutoTileGuide(layout, 8, 16);
  assert.equal(guide.pixels.at(-1), 0);
  const missing = getAutoTileSlot(layout, 5);
  const connected = getAutoTileSlot(layout, 7);
  const inTopRightCorner = (slot) => guide.pixels[
    ((slot.y * 16 + 4) * guide.width + slot.x * 8 + 6) * 4
  ];
  assert.equal(inTopRightCorner(missing), 255);
  assert.equal(inTopRightCorner(connected), 205);
  assert.throws(() => createAutoTileTemplate("blob47", 129), RangeError);
  assert.throws(() => createAutoTileTemplate("blob16", 0), RangeError);
});

test("wrap copies follow only the enabled axes and the grid honors its origin and spacing", () => {
  const copies = getTileWrapCopies(8, 16, { wrapX: true, wrapY: true }, 0.4);
  assert.equal(copies.length, 8);
  assert.deepEqual(copies[0], { x: -8, y: -16, opacity: 0.4 });
  assert.deepEqual(getTileWrapCopies(8, 16, { wrapX: false, wrapY: true }, 1), [
    { x: 0, y: -16, opacity: 1 }, { x: 0, y: 16, opacity: 1 },
  ]);
  assert.deepEqual(getTileWrapCopies(8, 16, { wrapX: false, wrapY: false }, 0.4), []);
  assert.deepEqual(getTileGridLines(24, 16, { showGrid: true, gridW: 8, gridH: 8 }, {
    offsetX: -2, offsetY: 0, spacingX: 2, spacingY: 0,
  }), { x: [6, 8, 16, 18], y: [0, 8, 16] });
});

test("random-island presets are reproducible, connected and leave a water border", () => {
  const side = SANDBOX_SIDE;
  assert.notDeepEqual(createSandboxIsland(11), createSandboxIsland(12));
  for (let seed = 0; seed < 30; seed++) {
    const cells = createSandboxIsland(seed);
    assert.deepEqual(cells, createSandboxIsland(seed));
    const occupied = cells.reduce((count, cell) => count + Number(cell), 0);
    assert.ok(occupied >= 14 && occupied <= 25);
    for (let i = 0; i < side; i++) {
      assert.equal(cells[i], false);
      assert.equal(cells[(side - 1) * side + i], false);
      assert.equal(cells[i * side], false);
      assert.equal(cells[(i + 1) * side - 1], false);
    }
    const reached = new Set();
    const next = [cells.indexOf(true)];
    while (next.length) {
      const point = next.pop();
      if (reached.has(point) || !cells[point]) continue;
      reached.add(point);
      next.push(point - 1, point + 1, point - side, point + side);
    }
    assert.equal(reached.size, occupied);
  }
});
