import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCommand } from "./history.ts";
import { recolorStats, liveRecolor } from "./palette/ops.ts";
import { applyRasterFilter } from "./fx/rasterJob.ts";
import { createSelectionMask, isSelected } from "./selection/mask.ts";
import { changeToolBrush, readBrushLibrary, parseBrushRamp } from "./drawing/brushPresets.ts";

const layer = (id, patch) => ({ id, kind: "raster", visible: true, parentId: null, locked: false, ...patch });
const frame = (id, cels) => ({ id, cels });
const paint = (alpha = 255) => new Uint8ClampedArray([255, 0, 0, alpha]);
const scope = { kind: "frame", frameIndex: 0 };

test("live recolor respects group and alias locks, counts linked hits only, and restores the palette and cels", () => {
  const doc = {
    width: 1, height: 1,
    layers: [layer("g", { kind: "group", locked: true }), layer("locked", { parentId: "g" }),
      layer("alpha", { alphaLock: true }), layer("ink"), layer("other")],
    frames: [frame("a", { ink: "shared", locked: "locked", alpha: "alpha", other: "alias" }),
      frame("b", { ink: "shared" }), frame("c", { locked: "alias", ink: "unrelated" })],
    celStore: new Map(["shared", "locked", "alpha", "alias", "unrelated"].map(id => [id, paint()])),
    palette: ["#FF0000"],
  };
  assert.deepEqual(recolorStats(doc, 0, scope), { count: 2, skipped: 2, preserved: 1, linkedFrames: [2] });
  const patch = liveRecolor(doc, 0, "#00FF0000", scope);
  const changed = applyCommand(doc, patch, "after");
  for (const id of ["locked", "alias", "unrelated"]) assert.equal(changed.celStore.get(id), doc.celStore.get(id));
  assert.deepEqual([...changed.celStore.get("alpha")], [0, 255, 0, 255]);
  assert.deepEqual([...changed.celStore.get("shared")], [0, 255, 0, 0]);
  assert.deepEqual(applyCommand(changed, patch, "before").celStore, doc.celStore);
  assert.deepEqual(applyCommand(changed, patch, "before").palette, doc.palette);
  assert.deepEqual(recolorStats(doc, 0, { kind: "project" }), { count: 3, skipped: 2, preserved: 1, linkedFrames: [] });
  doc.celStore.set("shared", new Uint8ClampedArray(4));
  assert.deepEqual(recolorStats(doc, 0, scope).linkedFrames, []);
});

test("alpha lock protects hidden RGB and partially transparent coverage during exact replacement", () => {
  for (const alpha of [0, 127]) {
    const doc = { width: 1, height: 1, palette: [alpha ? "#FF00007F" : "#FF000000"], layers: [layer("ink",{ alphaLock: true })],
      frames: [frame("a",{ ink: "s" })], celStore: new Map([["s", paint(alpha)]]) };
    const patch = liveRecolor(doc, 0, "#00FF00", scope);
    const next = applyCommand(doc, patch, "after");
    assert.deepEqual([...next.celStore.get("s")], alpha ? [0,255,0,127] : [255,0,0,0]);
    assert.equal(recolorStats(doc, 0, scope).skipped, alpha ? 0 : 1);
  }
});

test("shear respects holes and disconnected pixels for both source sampling and destination writes", () => {
  const width = 6, height = 4;
  const pixels = Uint8ClampedArray.from(Array.from({ length: 24 }, (_, i) => [i + 1, 0, 0, 255]).flat());
  const mask = createSelectionMask({x:1,y:1,w:4,h:3}, Uint8Array.from([1,0,1,1, 0,1,0,0, 1,1,1,1]));
  const job = { kind:"shear", width, height, palette:[], mask, values:{a:1,b:0,mode:"bottom"} };
  const result = applyRasterFilter(job, pixels);
  for (let i = 0; i < 24; i++) if (!isSelected(mask, i%width, Math.floor(i/width))) {
    assert.deepEqual(result.slice(i*4,i*4+4), pixels.slice(i*4,i*4+4));
  }
  assert.equal(result[(width+3)*4+3], 0);
  assert.equal(result[(width+4)*4], pixels[(width+3)*4]);
  assert.equal(pixels[(width+3)*4+3], 255);
});

test("HEX ramps share separators and validation, custom dither survives switching presets and reload", () => {
  assert.deepEqual(parseBrushRamp("fffAAA, #ABABAB80  010203").colors, ["#FFFAAA","#ABABAB80","#010203"]);
  assert.equal(parseBrushRamp("#FF0000 #ZZZZZZ").invalid, "#ZZZZZZ");
  assert.equal(parseBrushRamp(" , ").invalid, ",");
  assert.deepEqual(parseBrushRamp("  "), { colors:[], invalid:null });
  const pattern = {kind:"custom", matrix:Array.from({length:4}, () => [false, true, true, false])};
  const custom = changeToolBrush(readBrushLibrary(null), "dither", {pattern});
  const switched = changeToolBrush(custom, "dither", {pattern:{kind:"checker"}});
  const loaded = readBrushLibrary(JSON.stringify(switched));
  assert.deepEqual(loaded.customDither, pattern);
  assert.equal(loaded.tools.dither.pattern.kind, "checker");
});
