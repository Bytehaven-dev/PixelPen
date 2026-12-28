import { test } from "node:test";
import assert from "node:assert/strict";
import { projectFolders } from "./projectHistory.ts";
import { clearOpenIssues, reportIssue } from "./statusBar.ts";

test("project menus label only colliding files, using each shortest distinguishing parent suffix", () => {
  const paths = ["X:/red/NPC/hero.pxp", "X:\\blue\\npc\\Hero.pxp", "X:/red/tiles/HERO.PXP", "X:/red/Run.pxp"];
  const folders = projectFolders(paths);
  assert.deepEqual(paths.map(path => folders.get(path)), ["red/NPC", "blue/npc", "tiles", undefined]);
  assert.equal(projectFolders(["C:/Art/Hero.pxp", "c:\\art\\hero.pxp"]).size, 0);
  assert.equal(projectFolders(["/art/Hero.pxp", "/art/hero.pxp"]).size, 0);
  assert.deepEqual([...projectFolders(["C:/A.pxp", "D:\\A.pxp"]).values()], ["C:", "D:"]);
  assert.deepEqual([...projectFolders(["/A.pxp", "/other/A.pxp"]).values()], ["/", "other"]);
  assert.deepEqual([...projectFolders(["\\\\one\\share\\A.pxp", "\\\\two\\share\\A.pxp"]).values()],
    ["one/share", "two/share"]);
});

test("same error message for two different paths stays actionable and unrelated tab failures survive", () => {
  const issue = path => ({ tabId: null, source: "open", open: { path }, text: "Missing" });
  const save = { tabId: "active", source: "save", text: "Missing" };
  const first = issue("C:/first/Hero.pxp"), other = issue("C:/second/Hero.pxp");
  const errors = reportIssue(reportIssue([save], first), other);
  assert.deepEqual(errors, [other, first, save]);
  const retry = issue("C:/moved/StillMissing.pxp");
  retry.open.relocatedFrom = "c:\\first\\hero.pxp";
  assert.deepEqual(reportIssue(errors, retry), [retry, other, save]);
  assert.deepEqual(clearOpenIssues([retry, other, save], first.open.path), [other, save]);
  assert.deepEqual(clearOpenIssues(errors, other.open.path), [first, save]);
});
