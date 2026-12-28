import test from "node:test";
import assert from "node:assert/strict";
import { applySyncOutcomes, clearIssues, fileStatus, frameDiffMode, orderedIssues, reportIssue, visibleNotice } from "./statusBar.ts";

const project = { path: "A.pxp" };
const profiles = [{ id: "atlas", name: "角色图集", outputDir: "occupied/screens" }, { id: "icon", name: "图标", outputDir: "icons" }];
const result = (i, success) => ({ profileId: profiles[i].id, profileName: profiles[i].name, success, error: success ? null : "Cannot create folder" });
const failed = applySyncOutcomes([], "a", profiles, [result(0, false), result(1, false)]);

test("a disk conflict remains actionable even when local content is clean, protected or saving", () => {
  for (const dirty of [true, false]) for (const backup of [true, false]) for (const saving of [true, false]) {
    assert.equal(fileStatus({ ...project, diskConflict: true }, dirty, backup, saving), "review");
  }
  assert.equal(fileStatus(project, false, false, true), "saving");
  assert.equal(fileStatus(project, false, true, false), "backup");
  assert.equal(fileStatus(project, true, false, false), "dirty");
  assert.equal(fileStatus(project, false, false, false), "saved");
  assert.equal(fileStatus({ path: null }, false, false, false), "draft");
  assert.equal(fileStatus(undefined, false, false, false), "ready");
});

test("frame diff only identifies an overlay visible in the painting viewport", () => {
  assert.equal(frameDiffMode(false, 2, false, false, false), "off");
  assert.equal(frameDiffMode(true, 1, false, false, false), "off");
  assert.equal(frameDiffMode(true, 2, true, false, false), "playing");
  assert.equal(frameDiffMode(true, 2, false, true, false), "lighting");
  assert.equal(frameDiffMode(true, 2, false, false, true), "material");
  assert.equal(frameDiffMode(true, 2, false, false, false), "visible");
});

test("an unrelated tab and pending interaction never inherit an ordinary copy notice", () => {
  const copy = { tabId: "a", text: "Copied" };
  assert.equal(visibleNotice(copy, "b", false), undefined);
  assert.equal(visibleNotice(copy, "a", true), undefined);
  assert.equal(visibleNotice(copy, "a", false), "Copied");
  assert.equal(visibleNotice(undefined, null, false), undefined);
});

test("success in one channel or tab does not acknowledge other failures", () => {
  const disk = { tabId: "b", source: "reload", text: "bad file" };
  const errors = reportIssue(failed, disk);
  assert.equal(orderedIssues(errors, "a")[0].profileName, "角色图集");
  assert.equal(orderedIssues(errors, "b")[0], disk);
  assert.equal(orderedIssues(errors, "c")[0].tabId, "b");
  assert.deepEqual(clearIssues(errors, "a", "save", "recovery"), errors);
  assert.deepEqual(clearIssues(errors, "b", "reload"), failed);
  assert.deepEqual(clearIssues(errors, "a"), [disk]);
  assert.deepEqual(reportIssue(errors, disk), errors);
});

test("auto-sync and retry only retire the profiles that actually succeeded for this document", () => {
  const both = applySyncOutcomes(failed, "b", profiles, [result(0, false)]);
  const partial = applySyncOutcomes(both, "a", profiles, [result(1, true)]);
  assert.deepEqual(partial.map(item => [item.tabId, item.profileId]), [["b", "atlas"], ["a", "atlas"]]);
  const repeated = applySyncOutcomes(partial, "a", profiles, [result(0, false)]);
  assert.equal(repeated.length, 2);
  assert.equal(repeated[0].outputDir, "occupied/screens");
  const resolved = applySyncOutcomes(repeated, "a", profiles, [result(0, true)]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].tabId, "b");
  assert.deepEqual(applySyncOutcomes(resolved, "b", [], [result(0, false)]), []);
});
