import test from "node:test";
import assert from "node:assert/strict";
import { createWorkspace, openTab, markDirty, markSaved, closeTab, isTabDirty, setTabView } from "./workspace.ts";
import { MAX_HISTORY_STEPS } from "./history.ts";
import { readSession, restoreView, sessionTabs } from "./session.ts";

const initial = { name: "sprite", activeFrame: 0, activeLayer: 0, frames: [{}], layers: [{}] };
const start = (dirty = false) => openTab(createWorkspace(), { doc: initial, id: "a", dirty });
const active = state => state.tabs[0];
const dirty = state => isTabDirty(active(state));
function step(state, action = "edit") {
  const { history, doc } = active(state);
  const result = action === "edit" ? history.execute(doc, {
    kind: "docPatch", before: { name: doc.name }, after: { name: doc.name + "!" },
  }) : history[action](doc);
  return markDirty(state, "a", result);
}

test("undo restores the starter, but an imported/unsaved document remains dirty", () => {
  assert.equal(dirty(step(step(start()), "undo")), false);
  assert.equal(dirty(step(step(start(true)), "undo")), true);
  assert.equal(dirty(markDirty(start(), "a")), true);
  assert.deepEqual(closeTab(start(), "a"), createWorkspace());
});

test("saved node survives undo, redo and history jumps, not branches at equal depth", () => {
  const saved = markSaved(step(start()), "a", { revision: 1 });
  const before = step(saved, "undo");
  assert.ok(dirty(before));
  assert.ok(!dirty(step(before, "redo")));
  assert.ok(dirty(step(before)));
  const two = step(saved);
  const jump = active(two).history.jumpToHistory(active(two).doc, 1);
  assert.ok(!dirty(markDirty(two, "a", jump)));
  assert.equal(active(two).revision, 2);
});

test("an in-flight save marks exactly its captured point, even with later edits", () => {
  const state = step(start());
  const saved = markSaved(step(state), "a", { revision: 1, point: active(state).history.point });
  assert.ok(dirty(saved));
  assert.ok(!dirty(step(saved, "undo")));
  assert.equal(active(step(saved, "undo")).revision, 3);
  assert.ok(dirty(markSaved(step(state), "a", { revision: 1 })));
});

test("bounded history moves the base point when old commands are evicted", () => {
  let state = step(start());
  const point = active(state).history.point;
  for (let i = 0; i < MAX_HISTORY_STEPS; i++) state = step(state);
  const oldest = active(state).history.jumpToHistory(active(state).doc, 0);
  assert.equal(oldest.history.point, point);
  assert.ok(dirty(markDirty(state, "a", oldest)));
});

test("session stores navigation only, drops malformed data and clamps stale indices", () => {
  assert.deepEqual(sessionTabs(start()), []);
  const data = sessionTabs(step(start()));
  assert.equal(data[0].active, true);
  assert.equal("doc" in data[0], false);
  assert.deepEqual(readSession("{"), []);
  assert.deepEqual(readSession(JSON.stringify([{},null,...data])), data);
  const tab = restoreView(active(start()), { ...data[0], frame: 12, layer: -1 });
  assert.equal(tab.activeFrame, 0);
  assert.equal(tab.activeLayer, 0);
});

test("session normalizes damaged viewport navigation without losing the tab", () => {
  const saved = sessionTabs(step(start()))[0];
  const normal = { ...saved, viewport: { zoom: 2, pan: { x: 17, y: -23 } } };
  assert.deepEqual(readSession(JSON.stringify([normal]))[0].viewport, normal.viewport);

  const fit = { ...saved, viewport: { zoom: null, pan: { x: 999999, y: -999999 } } };
  assert.deepEqual(readSession(JSON.stringify([fit]))[0].viewport, { zoom: null, pan: { x: 0, y: 0 } });

  const damagedZoom = { ...saved, viewport: { zoom: 257, pan: { x: 10, y: 20 } } };
  assert.deepEqual(readSession(JSON.stringify([damagedZoom]))[0].viewport, { zoom: null, pan: { x: 0, y: 0 } });

  const damagedPan = { ...saved, viewport: { zoom: 2, pan: { x: 1e308, y: -1e308 } } };
  assert.deepEqual(readSession(JSON.stringify([damagedPan]))[0].viewport, { zoom: 2, pan: { x: 0, y: 0 } });

  const tab = { ...active(start()), doc: { ...initial, width: 32, height: 32 } };
  const restored = restoreView(tab, damagedPan);
  assert.deepEqual(restored.viewport, { zoom: 2, pan: { x: 0, y: 0 } });
  const offscreen = restoreView(tab, { ...saved, viewport: { zoom: 2, pan: { x: 5000, y: -5000 } } });
  assert.deepEqual(offscreen.viewport, { zoom: 2, pan: { x: 0, y: 0 } });
});

test("history evicts oversized patch series without losing the retained base point", () => {
  // Distinct patch references make the byte accounting independent of JS heap statistics.
  const pixels = new Uint8ClampedArray(1024 * 1024);
  let history = active(start()).history;
  const points = [history.point];
  for (let i = 0; i < 60; i++) {
    history = history.record({ kind: "celPatch", celId: "a", rect: { x: 0, y: 0, w: 512, h: 512 },
      before: pixels, after: pixels });
    points.push(history.point);
  }
  assert.equal(history.undoDepth, 48);
  const first = history.jumpToHistory({ ...initial, width: 512, height: 512, celStore: new Map([["a", pixels]]) }, 0);
  assert.equal(first.history.point, points[12]);
});

test("merged transactions have distinct save points and a single undo step", () => {
  const history = active(start()).history;
  const edit = { kind: "docPatch", before: { name: "a" }, after: { name: "b" } };
  const one = history.beginTransaction().record(edit);
  const two = one.record({ kind: "docPatch", before: { name: "b" }, after: { name: "c" } });
  assert.notEqual(one.point, two.point);
  assert.equal(two.commitTransaction().point, two.point);
  assert.equal(two.undoDepth, 1);
  assert.equal(two.undo(initial).history.point, history.point);
});

test("pinned comparison and the last saved revision stay independent across pending edits and tabs", () => {
  let workspace = openTab(createWorkspace(), { doc: initial, id: "a", path: "one.pxp" });
  const manualBaseline = { width: 1, height: 1, frameIndex: 0, pixels: new Uint8ClampedArray(4) };
  workspace = setTabView(workspace, "a", { manualBaseline });
  assert.equal(dirty(workspace), false);
  assert.equal(active(workspace).savedDoc, initial);
  const pending = active(step(workspace));
  workspace = step({ ...workspace, tabs: [pending] });
  const saved = markSaved(workspace, "a", { doc: pending.doc, revision: pending.revision });
  assert.equal(active(saved).manualBaseline, manualBaseline);
  assert.equal(active(saved).savedDoc, pending.doc);
  assert.equal(dirty(saved), true);
  const opened = openTab(closeTab(saved, "a"), { doc: initial, id: "b", dirty: true });
  assert.equal(active(opened).manualBaseline, undefined);
  assert.equal(active(opened).savedDoc, undefined);
});
