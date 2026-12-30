import test from "node:test";
import assert from "node:assert/strict";
import { buildTilePreview, tileSources } from "./atlasPreview.ts";
import { buildBmfontAtlas, renderBmfontSample } from "./bmfont.ts";
import { failedSyncScope, matchesFolderPlan, planFolderMacro, planSync } from "./projectAssets.ts";
import { localizeSyncConflicts, toUserMessage } from "./errorMessages.ts";
import { getLocale, setLocale } from "./i18n.ts";

test("SpriteFrames sync conflicts retain the profile, path and recovery action in both locales", () => {
  const previous = getLocale();
  const zh = "SpriteFrames 已更改或缺少生成记录，本预设未写入。请在导出预设中核对后确认覆盖";
  const en = "SpriteFrames changed or unverified. Review the export profile to overwrite";
  const path = "E:/Assets/角色 · walk.tres";
  const message = zh + " / " + en + " · " + path;
  try {
    for (const [locale, expected] of [["en-US", en], ["zh-CN", zh]]) {
      setLocale(locale);
      assert.equal(toUserMessage({ code: "CONFLICT", error: message }), expected + " · " + path);
      assert.equal(toUserMessage(message), expected + " · " + path);
      assert.equal(localizeSyncConflicts("Walk · " + message + "\nOther · locked"),
        "Walk · " + expected + " · " + path + "\nOther · locked");
    }
  } finally { setLocale(previous); }
});

function fixture(width = 48, height = 48, cell = 16) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length / 4; i++) pixels.set([i % width, Math.floor(i / width), 0, 255], i * 4);
  return { width, height, palette: [], paletteVariants: [],
    frames: Array.from({ length: 6 }, (_, i) => ({ id: "f" + i, cels: { main: "ink" } })),
    layers: [{ id: "main", name: "Body", kind: "raster", parentId: null, opacity: 100, blendMode: "normal", visible: true }],
    celStore: new Map([["ink", pixels]]), tileConfig: { gridW: cell, gridH: cell, autoTileMode: "none" },
    tags: [{ name: "Idle", from: 0, to: 1 }, { name: "Run", from: 2, to: 4 }] };
}
const options = { layout: "stripV", columns: 1, trim: true, dedup: true, padding: 1, extrude: 1, scale: 1 };

test("Godot TileSet and TSX take one authored grid, preserving native padding, edges and scale", () => {
  const doc = fixture();
  for (const tsx of [false, true]) {
    const result = buildTilePreview(doc, options, { frame: 3 }, undefined, tsx);
    assert.deepEqual(result.tiles, { columns: 3, rows: 3, frame: 3, w: 16, h: 16 });
    assert.deepEqual([result.width, result.height, result.rects.length], [56, 56, 9]);
    const rgba = (x, y) => Array.from(result.pixels.subarray((y * 56 + x) * 4, (y * 56 + x + 1) * 4));
    assert.deepEqual(rgba(17, 17), [15, 15, 0, 255]);
    assert.deepEqual(rgba(18, 17), [0, 0, 0, 0]);
    assert.deepEqual(rgba(19, 19), [16, 16, 0, 255]);
    assert.deepEqual(rgba(55, 55), [47, 47, 0, 255]);
    const doubled = buildTilePreview(doc, { ...options, scale: 2 }, { frame: 0 }, undefined, tsx);
    assert.equal(doubled.width, 104);
    assert.equal(doubled.rects[8].x, 71);
    assert.equal(buildTilePreview(doc, { ...options, pot: true }, { frame: 0 }, undefined, tsx).width, 64);
  }
});

test("tile tags, layer splits, invalid grids, Blob47 spare cell and TSX extra rows", () => {
  const doc = fixture();
  assert.deepEqual(tileSources(doc, "byTag", 3, false).map(t => t.frame), [0, 3]);
  assert.deepEqual(tileSources(doc, "byTag", 3, true), [{ name: "Run", frame: 3 }]);
  assert.deepEqual(tileSources(doc, "byTag", 5, true), [{ frame: 5 }]);
  assert.equal(tileSources(doc, "byTopLevelLayer", 1, false)[0].rootLayerId, "main");
  doc.tileConfig.gridH = 10;
  assert.equal(buildTilePreview(doc, options, { frame: 0 }).tileError, "grid");
  const blob = fixture(16, 12, 2);
  blob.tileConfig.autoTileMode = "blob47";
  const result = buildTilePreview(blob, { ...options, extrude: 0, padding: 0 }, { frame: 0 });
  assert.equal(result.uniqueSlots, 47);
  assert.equal(result.pixels.at(-1), 0);
  assert.equal(buildTilePreview(blob, { ...options, square: true }, { frame: 0 }, undefined, true).tileError, "tsx");
  blob.tileConfig.autoTileMode = "blob16";
  assert.equal(buildTilePreview(blob, options, { frame: 0 }).tileError, "blob16");
});

test("duplicate BMFont code points never yield an ambiguous descriptor or sample", () => {
  const doc = fixture(2, 2, 1);
  const build = charset => buildBmfontAtlas(doc, { fontName: "Test", pngFileName: "Test.png", charset,
    autoAdvance: true, padding: 1, spaceAdvance: 1, letterSpacing: 0 });
  const invalid = build("𠮷A𠮷");
  assert.deepEqual(invalid.duplicate, { char: "𠮷", first: 0, second: 2 });
  assert.equal(invalid.fntText, "");
  assert.ok(renderBmfontSample(invalid, "𠮷").pixels.every(v => v === 0));
  const valid = build("A𠮷BCDEA");
  assert.equal(valid.duplicate, undefined);
  assert.equal(valid.glyphs.length, 6);
  assert.equal(valid.glyphs[1].codePoint, 0x20bb7);
});

test("folder plans compare canonical keys across projects, reject stale approvals and never include blocked inputs", () => {
  const project = path => ({ path, diskVersion: "v1", outputs: [
    { profile: "main", path: path + "/hero.png", key: path + "/hero.png" },
    { profile: "main", path: path + "/hero_n.png", key: "canonical/hero_n.png" },
  ] });
  const rows = [project("a"), project("b"), project("c"), { ...project("d"), error: "Unsaved" }];
  assert.equal(planFolderMacro(rows).conflicts.size, 3);
  const plan = planFolderMacro(rows, new Set(["b", "c"]));
  assert.equal(plan.duplicate, undefined);
  assert.deepEqual(plan.selected, [rows[0]]);
  assert.equal(matchesFolderPlan(plan.selected, [project("a")]), true);
  assert.equal(matchesFolderPlan(plan.selected, [{ ...project("a"), diskVersion: "v2" }]), false);
  assert.equal(matchesFolderPlan([], []), false);
  assert.equal(matchesFolderPlan(rows, rows), false);
  const redirected = project("a");
  redirected.outputs[1].key = "different";
  assert.equal(matchesFolderPlan(plan.selected, [redirected]), false);
});

test("forced retry binds only failed profile IDs, keeping successful outputs reserved even on rescan", () => {
  const asset = { path: "A", kind: "pxp", modifiedAtMs: 12, profiles: ["ok", "bad", "old", "excluded", "new"]
    .map(id => ({ id, outputDir: "/out", firstFile: id + ".png", fresh: true, autoSyncOnSave: id !== "bad", fileCount: 1 })) };
  const submitted = [{ path: "A", profileIds: ["ok", "bad"], checkOnlyIds: ["old"] }];
  const scope = failedSyncScope({ entries: [{ path: "A", status: "failed", failedProfileIds: ["bad", "excluded"] }] }, submitted);
  const plan = planSync([asset], new Set(), false, true, new Set(), scope);
  assert.deepEqual(plan.choices, [{ path: "A", modifiedAtMs: 12, profileIds: ["bad"], checkOnlyIds: ["ok", "old"] }]);
  assert.equal(plan.jobs[0].profiles.length, 1);
  assert.equal(planSync([asset], new Set(), false, false, new Set(), scope).count, 0);
  asset.profiles[1].firstFile = "ok.png";
  assert.equal(planSync([asset], new Set(), false, true, new Set(), scope).duplicate, "/out/ok.png");
});
