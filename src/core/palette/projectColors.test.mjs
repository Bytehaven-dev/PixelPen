import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { inspectPixels } from "../artCheck.ts";
import { compositeFrame } from "../compositor.ts";
import { image } from "../drawing/testSetup.mjs";
import { lintDocument } from "../lint.ts";
import { packTileCell } from "../tiles/tilemap.ts";
import { applyExtractedPalette, extractPalette, removeUnusedColors } from "./ops.ts";

const rules = { enforcePaletteOnly: true, requiredTags: [] };
function harbor() {
  const files = unzipSync(readFileSync(new URL("../../../src-tauri/assets/harbor.pxp", import.meta.url)));
  const doc = JSON.parse(strFromU8(files["project.json"]));
  doc.celStore = new Map();
  doc.tilemapStore = new Map();
  doc.tilePixelStore = new Map();
  for (const [path, data] of Object.entries(files)) {
    const [kind, file] = path.split("/");
    if (!file) continue;
    const id = file.split(".")[0];
    if (kind === "cels") doc.celStore.set(id, new Uint8ClampedArray(data));
    if (kind === "tilesets") doc.tilePixelStore.set(id, new Uint8ClampedArray(data));
    if (kind === "tilemaps") {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      doc.tilemapStore.set(id, Uint32Array.from({ length: data.length / 4 }, (_, i) => view.getUint32(i * 4, true)));
    }
  }
  return doc;
}

test("Tidewatch keeps the tile-only swatch and all eight composites after cleanup and extraction", () => {
  const original = harbor();
  const clean = removeUnusedColors(original);
  assert.equal(original.palette.length, 31);
  assert.equal(clean.palette.length, 28);
  assert.ok(clean.palette.includes("#21405a"));
  assert.equal(removeUnusedColors(clean), clean);
  const extracted = applyExtractedPalette(original, { source: "project" });
  assert.deepEqual(new Set(extracted.palette), new Set(clean.palette));
  for (const doc of [clean, extracted]) {
    assert.deepEqual(lintDocument(doc, rules, "harbor.pxp").violations, []);
    for (let f = 0; f < 8; f++) {
      const pixels = compositeFrame(doc, f, { forExport: true });
      assert.deepEqual(pixels, compositeFrame(original, f, { forExport: true }));
      assert.equal(inspectPixels(pixels, doc.width, doc.height, doc.palette).totals.outside, 0);
    }
  }
});

test("Tidewatch reproduces the former 1,244 composite pixels and reports tile locations up to the editor cap", () => {
  const doc = harbor();
  doc.palette = doc.palette.filter(hex => hex !== "#21405a");
  const pixels = compositeFrame(doc, 0, { forExport: true });
  assert.equal(inspectPixels(pixels, doc.width, doc.height, doc.palette).totals.outside, 1244);
  const report = lintDocument(doc, rules, "harbor.pxp");
  assert.equal(report.paletteScope, "allFrameSources");
  assert.equal(report.truncated, true);
  assert.equal(report.violations.length, 256);
  const first = report.violations[0];
  assert.equal(first.layer, "潮汐瓦片");
  assert.equal(first.tilesetId, "ocean");
  assert.equal(first.color, "#21405aff");
  assert.equal(first.fixBlocked, "tileSource");
  assert.equal(first.frame, 0);
  const last = report.violations.at(-1);
  assert.deepEqual([first.x, first.y, first.tileIndex, last.x, last.y, last.tileIndex], [0, 80, 3, 17, 81, 4]);
});

function sources() {
  const raster = { kind: "raster", id: "hidden", name: "Ink", parentId: null, visible: false, opacity: 100, blendMode: "normal" };
  return {
    width: 3, height: 2, activeFrame: 0, activeLayer: 0, tags: [],
    palette: ["#336699", "#0000FF", "#00FF00", "#FF0000", "#FFFFFF", "#101010"],
    paletteVariants: [{ id: "night", name: "Night", colors: ["#0000FF", "#000044", "#004400", "#440000", "#444444"] }],
    layers: [raster, { ...raster, kind: "tilemap", id: "map", name: "Map", visible: true, tilesetId: "set" }],
    frames: [{ id: "first", cels: { map: "grid" } }, { id: "second", cels: { hidden: "ink" } }],
    celStore: new Map([["ink", image(["..b", "..."])]]),
    tilesets: [{ id: "set", tileW: 2, tileH: 2, tiles: [{ index: 1, celId: "a" }, { index: 2, celId: "unused" }] }],
    tilePixelStore: new Map([["a", image(["rg", ".."])], ["unused", image(["w.", ".."])]]),
    tilemapStore: new Map([["grid", Uint32Array.of(packTileCell(1, { rot90: true }), packTileCell(1, { flipH: true }))]]),
  };
}

test("project sources include hidden frames and unplaced tiles and preserve corresponding skin slots", () => {
  const doc = sources();
  const clean = removeUnusedColors(doc);
  assert.deepEqual(clean.palette, doc.palette.slice(0, -1));
  assert.deepEqual(clean.paletteVariants[0].colors, doc.paletteVariants[0].colors);
  assert.deepEqual(extractPalette(doc), ["#FF0000", "#00FF00"]);
  assert.deepEqual(extractPalette(doc, { variantId: "night" }), ["#440000", "#004400"]);
  const frame = applyExtractedPalette(doc, { variantId: "night" });
  assert.deepEqual(frame.palette, ["#FF0000", "#00FF00"]);
  assert.deepEqual(frame.paletteVariants[0].colors, ["#440000", "#004400"]);
  assert.deepEqual(compositeFrame(frame, 0, { variantId: "night" }), compositeFrame(doc, 0, { variantId: "night" }));
  const next = applyExtractedPalette(doc, { source: "project" });
  assert.deepEqual(next.palette, ["#0000FF", "#FF0000", "#00FF00", "#FFFFFF"]);
  assert.deepEqual(next.paletteVariants[0].colors, ["#000044", "#440000", "#004400", "#444444"]);
  assert.deepEqual(compositeFrame(next, 0, { variantId: "night" }), compositeFrame(doc, 0, { variantId: "night" }));
  doc.tilePixelStore.delete("unused");
  assert.throws(() => removeUnusedColors(doc), /瓦片/);
});

test("two base swatches sharing a visible skin color keep both source mappings", () => {
  const doc = sources();
  doc.paletteVariants[0].colors[2] = "#440000";
  const frame = applyExtractedPalette(doc, { variantId: "night" });
  assert.deepEqual(extractPalette(frame, { variantId: "night" }), ["#440000"]);
  assert.deepEqual(new Set(frame.palette), new Set(["#FF0000", "#00FF00"]));
  assert.deepEqual(frame.paletteVariants[0].colors, ["#440000", "#440000"]);
});

test("source lint visits rotated, flipped, clipped tile instances and hidden frame pixels in native order", () => {
  const doc = sources();
  doc.palette = ["#FF0000"];
  doc.paletteVariants[0].colors = ["#0000FF"];
  const report = lintDocument(doc, rules, "project");
  assert.deepEqual(report.violations.map(v => [v.frame, v.layerId, v.x, v.y, v.color, v.tileIndex]), [
    [0, "map", 1, 1, "#00ff00ff", 1], [0, "map", 2, 0, "#00ff00ff", 1], [1, "hidden", 2, 0, "#0000ffff", undefined],
  ]);
  assert.equal(report.truncated, false);
  assert.deepEqual(lintDocument(doc, { ...rules, enforcePaletteOnly: false }, "project").violations, []);
});
