import test from "node:test";
import assert from "node:assert/strict";
import { adjacentTab, canBatchSave, cleanNeighbors, createWorkspace, isTabDirty, markDirty, markSaved, openTab } from "./workspace.ts";
import { encodeProjectPacket, decodeProjectPacket } from "./bridge.ts";

const doc = { format: "pixel-pen", version: 1, name: "Gem", width: 1, height: 1,
  activeFrame: 0, activeLayer: 0, frames: [{ id: "f", cels: { ink: "px" }, events: [], durationMs: 125 }],
  layers: [{ id: "ink", kind: "raster", parentId: null }], normalMap: { enabled: false, cels: {} },
  palette: [], paletteVariants: [], exportProfiles: [], tags: [], metadata: {},
  celStore: new Map([["px", Uint8ClampedArray.of(1, 2, 3, 255)]]) };

function workspace() {
  let state = createWorkspace();
  for (const id of ["a", "b", "c", "draft", "waiting", "external", "edited"]) {
    state = openTab(state, { id, doc, path: id === "draft" ? null : id + ".pxp", diskVersion: "10-1", dirty: id === "edited" });
  }
  return { ...state, tabs: state.tabs.map((tab) => tab.id === "external" ? { ...tab, diskConflict: true } : tab) };
}

test("PXP1 passes the disk stamp separately without putting it into the document", () => {
  const version = "1811902365623427890-128";
  const decoded = decodeProjectPacket(encodeProjectPacket(doc, "Gem.pxp", undefined, version));
  assert.equal(decoded.diskVersion, version);
  assert.equal(decoded.destination, "Gem.pxp");
  assert.equal("diskVersion" in decoded.doc, false);
  assert.equal(decodeProjectPacket(encodeProjectPacket(doc)).diskVersion, undefined);
  assert.deepEqual(decoded.doc.celStore.get("px"), doc.celStore.get("px"));
});

test("changing tabs wraps at both ends and accepts a single tab", () => {
  const { tabs } = workspace();
  assert.equal(adjacentTab(tabs, "a", -1), "edited");
  assert.equal(adjacentTab(tabs, "edited", 1), "a");
  assert.equal(adjacentTab(tabs.slice(0, 1), "a", 1), undefined);
  assert.equal(adjacentTab(tabs, "removed", -1), undefined);
});

test("bulk closing skips drafts, conflicts, dirty tabs, active file jobs and the anchor", () => {
  const { tabs } = workspace();
  const queue = new Map([["waiting", Promise.resolve()]]);
  const targets = (anchor, right) => cleanNeighbors(tabs, anchor, right, queue).map((item) => item.id);
  assert.deepEqual(targets("b", false), ["a", "c"]);
  assert.deepEqual(targets("b", true), ["c"]);
  assert.deepEqual(targets("absent", false), []);
});

test("batch saving excludes disk conflicts and clean files but permits modified drafts", () => {
  const state = markDirty(markDirty(workspace(), "draft"), "external");
  assert.deepEqual(state.tabs.filter(canBatchSave).map((item) => item.id), ["draft", "edited"]);
  const other = state.tabs.find((item) => item.id === "external");
  assert.ok(other.diskConflict && isTabDirty(other));
  const saved = markSaved(state, other.id, { path: "other.pxp", revision: other.revision, diskVersion: "20-50" });
  const result = saved.tabs.find((item) => item.id === other.id);
  assert.equal(result.diskVersion, "20-50");
  assert.equal(result.diskConflict, false);
  assert.equal(isTabDirty(result), false);
  assert.deepEqual(saved.tabs.filter(canBatchSave).map((item) => item.id), ["draft", "edited"]);
});

test("a new edit while writing retains the new disk stamp and remains unsaved", () => {
  const state = markSaved(markDirty(workspace(), "edited"), "edited", { revision: 0, diskVersion: "25-50" });
  const tab = state.tabs.find((item) => item.id === "edited");
  assert.ok(isTabDirty(tab));
  assert.equal(tab.diskVersion, "25-50");
});
