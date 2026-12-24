import test from "node:test";
import assert from "node:assert/strict";
import { alphaGrid, blue, image, maskGrid, point, rect, red, white } from "./testSetup.mjs";
import { findColorRegion } from "./colorRegion.ts";
import { dragTolerance } from "./regionEdges.ts";
import { floodFill } from "./floodFill.ts";
import { changeToolBrush, readBrushLibrary } from "./brushPresets.ts";
import { combineSelections, createSelectionMask } from "../selection/mask.ts";
import { marchingAnts } from "../selection/marchingAnts.ts";
import { selectionTint, wandSelection } from "../selection/wand.ts";

function grid(rows, x, y, options) {
  const w = rows[0].length;
  return maskGrid(findColorRegion(image(rows), w, rows.length, point(x, y), options), w);
}

test("gap size controls virtual horizontal and vertical bridges without painting line art", () => {
  for (const gap of [1, 2, 3]) {
    const top = ".rr" + ".".repeat(gap) + "r".repeat(5 - gap) + ".";
    const rows = [".........", top, ".r.....r.", ".r.....r.", ".rrrrrrr.", "........."];
    const cols = [...top].map((_, x) => rows.map((row) => row[x]).join(""));
    for (const pattern of [rows, cols]) {
      const width = pattern[0].length, height = pattern.length;
      const sample = image(pattern);
      const target = new Uint8ClampedArray(sample.length);
      const options = { sampleMerged: true, mergedPixels: sample, closeGap: gap };
      const edit = floodFill(target, width, height, point(2, 2), blue, options);
      assert.equal(edit.changed, 10);
      assert.equal(edit.pixels[3], 0);
      assert.deepEqual(sample, image(pattern));
      assert.equal(wandSelection(target, width, height, point(2, 2), options).mask.length, 10);
      const leak = floodFill(target, width, height, point(2, 2), blue, { ...options, closeGap: gap - 1 });
      assert.equal(leak.pixels[3], 255);
    }
  }
});

test("parallel lines stay open, and global matching ignores virtual bridges", () => {
  const lines = [".r.r.", ".r.r.", ".r.r.", ".r.r."];
  assert.deepEqual(grid(lines, 2, 1, { closeGap: 2 }), lines.map(() => "00100"));
  assert.deepEqual(grid(["rr.gg"], 2, 0, { closeGap: 1 }), ["00100"]);
  assert.deepEqual(grid(["..r.."], 2, 0, { closeGap: 1 }), ["00100"]);
  assert.deepEqual(grid(["rr.rr"], 2, 0, { closeGap: 1, contiguous: false }), ["00100"]);
  assert.deepEqual(grid([".rr.rr."], 0, 0, { closeGap: 1, wrapX: true }), ["1000001"]);
  assert.deepEqual(grid([".rr.rr."], 0, 0, { closeGap: 2, wrapX: true }), ["0000000"]);
});

test("eight-way span fill agrees with pixel BFS for small masks including wrapped edges and narrow canvases", () => {
  let seed = 281;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 16;
  for (let test = 0; test < 90; test++) {
    const w = 1 + random() % 9, h = 1 + random() % 9;
    const rows = Array.from({ length: h }, () => Array.from({ length: w }, () => random() % 2 ? "r" : ".").join(""));
    const start = random() % (w * h);
    for (const wrapX of [false, true]) for (const wrapY of [false, true]) {
      const pixels = image(rows);
      const seen = new Set([start]);
      for (const at of seen) {
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          let x = at % w + dx, y = Math.floor(at / w) + dy;
          if (wrapX) x = (x + w) % w;
          if (wrapY) y = (y + h) % h;
          const other = y * w + x;
          if (x >= 0 && x < w && y >= 0 && y < h && pixels[other * 4] === pixels[start * 4]) seen.add(other);
        }
      }
      const result = findColorRegion(pixels, w, h, point(start % w, Math.floor(start / w)), { diagonal: true, wrapX, wrapY });
      assert.deepEqual([...result], Array.from(result, (_, i) => Number(seen.has(i))));
    }
  }
});

test("large diagonal checkerboards stay connected across batches and use a bounded outline", () => {
  const rows = Array.from({ length: 160 }, (_, y) => (y % 2 ? ".r" : "r.").repeat(80));
  const pixels = image(rows);
  const selection = wandSelection(pixels, 160, 160, point(0, 0), { diagonal: true });
  assert.equal(selectionTint(selection).count, 12800);
  assert.deepEqual(marchingAnts(selection, 8192), []);
  const edit = floodFill(pixels, 160, 160, point(0, 0), white, { diagonal: true, symmetry: { mode: "horizontal" } });
  assert.equal(edit.changed, 25600);
});

test("grow and shrink use matching neighbours and respect canvas boundaries and wrap", () => {
  const rows = ["...", ".r.", "..."];
  assert.deepEqual(grid(rows, 1, 1, { regionOffset: 1 }), ["010", "111", "010"]);
  assert.deepEqual(grid(rows, 1, 1, { diagonal: true, regionOffset: 1 }), ["111", "111", "111"]);
  assert.deepEqual(grid(["...", "...", "..."], 0, 0, { regionOffset: -1 }), ["000", "010", "000"]);
  assert.deepEqual(grid(["rrr"], 0, 0, { regionOffset: -4, wrapX: true, wrapY: true }), ["111"]);
  assert.deepEqual(grid(["r...."], 0, 0, { regionOffset: 2, wrapX: true }), ["11111"]);
  const empty = floodFill(image(rows), 3, 3, point(1, 1), blue, { regionOffset: -1 });
  assert.equal(empty.changed, 0);
  assert.equal(empty.dirty, null);
  assert.throws(() => grid(rows, 1, 1, { regionOffset: 5 }), RangeError);
  assert.throws(() => grid(rows, 1, 1, { closeGap: -1 }), RangeError);
});

test("expanded fill never crosses masked holes and counts only unique writable changes", () => {
  const selection = createSelectionMask(rect(0, 0, 6, 1), Uint8Array.of(1,1,0,1,1,1));
  const source = image(["r....."]);
  const edit = floodFill(source, 6, 1, point(0, 0), white, { selection, regionOffset: 4 });
  assert.equal(edit.changed, 2);
  assert.deepEqual(alphaGrid(edit.pixels, 6), ["110000"]);
  const locked = floodFill(source, 6, 1, point(0, 0), blue, { alphaLock: true, regionOffset: 2 });
  assert.equal(locked.changed, 1);
  assert.deepEqual(locked.dirty, rect(0, 0, 1, 1));
  const mirror = floodFill(image(["rrbrr"]), 5, 1, point(1, 0), blue, { symmetry: { mode: "horizontal" }, regionOffset: 2 });
  assert.equal(mirror.changed, 4);
  assert.equal(floodFill(source, 6, 1, point(0, 0), red).changed, 0);
});

test("wand preview is the combined selection, localized to its bounds, without touching existing masks", () => {
  const source = image(["r.r", ".r.", "r.r"]);
  const a = wandSelection(source, 3, 3, point(0, 0));
  const b = wandSelection(source, 3, 3, point(0, 0), { diagonal: true });
  assert.equal(selectionTint(a).count, 1);
  assert.equal(selectionTint(b).count, 5);
  const result = selectionTint(combineSelections(b, a, "subtract"));
  assert.equal(result.count, 4);
  assert.deepEqual(alphaGrid(result.pixels, 3), ["001", "010", "101"]);
  assert.deepEqual(marchingAnts(b, 4), []);
  assert.equal(marchingAnts(b).length, 20);
  assert.equal(selectionTint(b).count, 5);
});

test("tolerance drag filters jitter, clamps and is independent of accumulated motion", () => {
  assert.equal(dragTolerance(48, 4), 48);
  assert.equal(dragTolerance(48, -4), 48);
  assert.equal(dragTolerance(48, 24), 58);
  assert.equal(dragTolerance(48, -24), 38);
  assert.equal(dragTolerance(48, -800), 0);
  assert.equal(dragTolerance(48, 800), 255);
  assert.equal(dragTolerance(48, 0), 48);
});

test("fill and wand remember independent validated choices and accept v1.4.8 settings", () => {
  const library = readBrushLibrary(JSON.stringify({ tools: {
    fill: { tolerance: 22, contiguous: true }, wand: { closeGap: 6, regionOffset: -9, diagonal: "yes" },
  } }));
  assert.equal(library.tools.fill.closeGap, 0);
  assert.equal(library.tools.fill.tolerance, 22);
  assert.equal(library.tools.wand.regionOffset, 0);
  assert.equal(library.tools.wand.diagonal, false);
  const next = changeToolBrush(library, "wand", { regionOffset: -2, closeGap: 3, diagonal: true });
  const restored = readBrushLibrary(JSON.stringify(next));
  assert.equal(restored.tools.fill.regionOffset, 0);
  assert.equal(restored.tools.wand.regionOffset, -2);
  assert.equal(restored.tools.wand.diagonal, true);
  assert.equal(restored.tools.wand.closeGap, 3);
});
