import test from "node:test";
import assert from "node:assert/strict";
import { filterAssets, initialFilter, parentDirectory, pathKey, planSync, profileKey, readStars, summarizeSync } from "./projectAssets.ts";

const png = { id: "a", name: "像素图集", target: "png-sheet", outputDir: "C:/Build", firstFile: "hero.png",
  fresh: false, fileCount: 1, autoSyncOnSave: true };
const godot = { ...png, id: "b", target: "godot-spriteframes", name: "行走动画", outputDir: "C:/Game", fileCount: 3, autoSyncOnSave: false };
const project = { path: "C:\\Art\\NPC\\hero2.pxp", relativePath: "NPC\\hero2.pxp", name: "hero2.pxp", kind: "pxp",
  modifiedAtMs: 301, syncStatus: "stale", frameCount: 5, profiles: [png, godot] };
const other = { ...project, path: "C:\\Art\\NPC\\hero10.pxp", relativePath: "NPC\\hero10.pxp", modifiedAtMs: 120, frameCount: 8, profiles: [png] };
const image = { ...project, path: "C:/Art/hero.png", relativePath: "hero.png", kind: "png", profiles: [], syncStatus: "unconfigured" };
const assets = [other, image, project];
const find = (query, filters = {}, stars = new Set(), dirty = new Set()) =>
  filterAssets(assets, query, { ...initialFilter, ...filters }, stars, dirty, "zh-CN");

test("native project folder and path keys preserve root folders and platform case rules", () => {
  assert.equal(parentDirectory(project.path), "C:\\Art\\NPC");
  assert.equal(parentDirectory("E:\\hero.pxp"), "E:\\");
  assert.equal(parentDirectory("/hero.pxp"), "/");
  assert.equal(parentDirectory("hero.pxp"), null);
  assert.equal(pathKey("c:/art/NPC/HERO2.pxp"), pathKey(project.path));
  assert.notEqual(pathKey("/Hero.pxp"), pathKey("/hero.pxp"));
});

test("asset search combines relative path, preset and engine terms", () => {
  assert.deepEqual(find(" npc/Hero  Godot   行走"), [project]);
  assert.deepEqual(find("hero", { kind: "png" }), [image]);
  assert.deepEqual(find("", { status: "unconfigured" }), []);
  const dirty = new Set([pathKey(other.path)]);
  assert.deepEqual(find("", { status: "dirty" }, new Set(), dirty), [other]);
  assert.deepEqual(find("", { status: "stale" }, new Set(), dirty), [project]);
});

test("natural paths, frame count and modification times sort without mutating the scan", () => {
  assert.deepEqual(find("NPC"), [project, other]);
  assert.deepEqual(find("NPC", { order: "frames" }), [other, project]);
  assert.deepEqual(find("NPC", { order: "modified" }), [project, other]);
  assert.equal(assets[0], other);
});

test("saved favorites tolerate invalid or duplicate entries", () => {
  assert.equal(readStars("broken").size, 0);
  const stars = readStars(JSON.stringify(["C:/Art/NPC/Hero2.pxp", project.path, 0, null]));
  assert.equal(stars.size, 1);
  assert.deepEqual(find("", { starred: true }, stars), [project]);
});

test("sync choices bind the reviewed timestamp and exact preset ids to each project", () => {
  const plan = planSync([project], new Set(), true, false);
  assert.equal(plan.manual, 1);
  assert.deepEqual(plan.choices, [{ path: project.path, modifiedAtMs: 301, profileIds: ["a"] }]);
  const manual = planSync([project], new Set(), true, true, new Set([profileKey(project.path, "a")]));
  assert.deepEqual(manual.choices[0].profileIds, ["b"]);
  assert.equal(manual.files, 3);
  assert.equal(planSync([other], new Set(), false, true, new Set([profileKey(other.path, "a")])).choices.length, 0);
});

test("fresh, dirty, invalid and unconfigured assets do not accidentally enter a batch", () => {
  const fresh = { ...project, profiles: [{ ...png, fresh: true }] };
  const plan = planSync([fresh, other, image, { ...project, error: "invalid" }, { ...project, profiles: [] }],
    new Set([pathKey(other.path)]), true, true);
  assert.equal(plan.fresh, 1);
  assert.equal(plan.unsaved, 1);
  assert.deepEqual(plan.choices, []);
  assert.equal(planSync([fresh], new Set(), false, false).count, 1);
});

test("matching leading output paths are flagged for review", () => {
  assert.equal(planSync([project, other], new Set(), true, false).duplicate, pathKey("C:/Build/hero.png"));
  assert.equal(planSync([project], new Set(), true, true).duplicate, null);
});

test("a partial result counts written files and targets only failed projects for retry", () => {
  const summary = summarizeSync({ entries: [
    { path: "a", status: "synced", files: ["a.png"] },
    { path: "b", status: "failed", files: ["b.png"], error: "locked" },
    { path: "c", status: "skipped", files: [] },
  ] });
  assert.deepEqual(summary, { synced: 1, skipped: 1, files: 2, failed: new Set(["b"]) });
});

test("incremental sync reserves fresh companions until the profile is deselected", () => {
  const fresh = { ...project, profiles: [{ ...godot, autoSyncOnSave: true, fresh: true,
    outputDir: "c:/BUILD/", outputFiles: ["hero.png", "hero_n.png", "hero.tres"] }] };
  const next = { ...other, profiles: [{ ...png, firstFile: "Hero_N.PNG" }] };
  for (const changedOnly of [false, true]) {
    const plan = planSync([fresh, next], new Set(), changedOnly, false);
    assert.equal(plan.duplicate, pathKey("C:/build/hero_n.png"));
    assert.equal(plan.conflicts.size, 2);
    if (changedOnly) {
      assert.equal(plan.count, 1);
      assert.deepEqual(plan.checks, [{ path: fresh.path, modifiedAtMs: 301, profileIds: [], checkOnlyIds: ["b"] }]);
    }
    const resolved = planSync([fresh, next], new Set(), changedOnly, false, new Set([profileKey(fresh.path, "b")]));
    assert.equal(resolved.duplicate, null);
    assert.equal(resolved.choices.length, 1);
    assert.equal(resolved.checks.length, 0);
  }
});

test("fresh and stale profiles in a single project keep separate write permissions", () => {
  const mixed = { ...project, profiles: [png, { ...godot, fresh: true }] };
  const plan = planSync([mixed], new Set(), true, true);
  assert.deepEqual(plan.choices, [{ path: project.path, modifiedAtMs: 301, profileIds: ["a"], checkOnlyIds: ["b"] }]);
  assert.equal(plan.fresh, 1);
  assert.equal(plan.count, 1);
});
