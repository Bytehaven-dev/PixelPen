import assert from "node:assert/strict";
import test from "node:test";
import { belongsToTab, filterPoints, pointCopy, recoveryItems, recoveryVersions, sessionWithPending } from "./restorePoints.ts";

const saved = { id: "a", name: "Fox", path: "E:/Art/fox.pxp", active: true };
const draft = { id: "b", name: "Fox", path: null, active: false };
const points = [
  { id: "first", sourcePath: saved.path, label: "描边前", projectName: "Fox", tabId: "a" },
  { id: "second", sourcePath: "E:/other/Fox.pxp", label: "描边后", projectName: "Fox", tabId: "c" },
  { id: "third", sourcePath: null, label: "上色前", projectName: "Fox", tabId: "b" },
];

test("restore point search distinguishes same-named projects by full path and unnamed tabs by ID", () => {
  assert.deepEqual(filterPoints(points, " FOX 描边 "), points.slice(0, 2));
  assert.deepEqual(filterPoints(points, "art 描边"), [points[0]]);
  assert.deepEqual(filterPoints(points, "", { id: "reopened", path: "e:\\art\\Fox.pxp" }), [points[0]]);
  assert.deepEqual(filterPoints(points, "", draft), [points[2]]);
  assert.equal(belongsToTab(points[0], "a", "E:/other/fox.pxp"), false);
  assert.equal(belongsToTab(points[2], "b", saved.path), true);
});

test("restored point retains all data and manual profiles but cannot automatically export to existing assets", () => {
  const original = { name: "Fox", layers: [{ id: "tail" }], frames: [{}, {}], celStore: new Map(),
    exportProfiles: [{ id: "a", autoSyncOnSave: true }, { id: "b", autoSyncOnSave: false }] };
  const copy = pointCopy(original, "-副本");
  assert.equal(copy.name, "Fox-副本");
  assert.equal(copy.frames.length, 2);
  assert.deepEqual(copy.layers, original.layers);
  assert.equal(copy.celStore, original.celStore);
  assert.equal(copy.exportProfiles.length, 2);
  assert.equal(copy.exportProfiles.some((profile) => profile.autoSyncOnSave), false);
  assert.equal(original.exportProfiles[0].autoSyncOnSave, true);
});

test("recovery lists archives ahead of paths for the same ID, preserving detached drafts and session order", () => {
  const snapshots = [{ docId: "orphan", modifiedAtMs: 3 }, { docId: "a", modifiedAtMs: 2, version: 1 }];
  const other = { ...saved, path: "E:/second.pxp", id: "other" };
  const result = recoveryItems(snapshots, [saved, saved, draft, other]);
  assert.deepEqual(result.map((v) => v.docId), ["a", "other", "orphan"]);
  assert.equal(result[0].path, undefined);
  assert.equal(result[0].sourcePath, saved.path);
  assert.equal(result[1].path, other.path);
  assert.equal(result[2].modifiedAtMs, 3);
});

test("version chooser never requests a missing latest archive, including gaps", () => {
  const older = { version: 2, modifiedAtMs: 1 };
  assert.deepEqual(recoveryVersions({ modifiedAtMs: 3, previous: [older] }), [{ version: 0, modifiedAtMs: 3 }, older]);
  assert.deepEqual(recoveryVersions({ modifiedAtMs: 2, version: 1, previous: [older] }), [{ version: 1, modifiedAtMs: 2 }, older]);
  assert.deepEqual(recoveryVersions(older), [older]);
});

test("deferring recovery preserves only unhandled items through a clean quit and does not duplicate reopened tabs", () => {
  const previous = [saved, draft];
  const pending = [{ docId: "a" }];
  const newTab = { ...draft, active: true };
  assert.deepEqual(sessionWithPending([], previous, pending), [saved]);
  assert.deepEqual(sessionWithPending([newTab], previous, pending), [{ ...saved, active: false }, newTab]);
  assert.deepEqual(sessionWithPending([saved], previous, pending), [saved]);
  assert.deepEqual(sessionWithPending([], previous, []), []);
  assert.equal(saved.active, true);
});

test("an ordinary recovered copy keeps its name and settings but cannot sync over the original", () => {
  const original = { name: "draft", exportProfiles: [{ id: "build", outputDir: "C:/game", baseName: "hero", autoSyncOnSave: true }] };
  const draft = pointCopy(original, "");
  assert.equal(draft.name, "draft");
  assert.deepEqual(draft.exportProfiles, [{ ...original.exportProfiles[0], autoSyncOnSave: false }]);
  assert.equal(original.exportProfiles[0].autoSyncOnSave, true);
});
