import test from "node:test";
import assert from "node:assert/strict";
import { layerPixels, prepareBrushAuthorization } from "./agentAuthorization.ts";
import { reviewedBrushes, reviewBrushSelection } from "./agentBrushReview.ts";
import { scopePixels, stopAgentBrush, validateBrushStep } from "./agentBrushes.ts";
import { selectedAgentScope } from "./agentWriteScope.ts";
import { documentDiff } from "./history.ts";
import { createWorkspace, openTab } from "./workspace.ts";

function fixture() {
  const doc = {
    width: 4, height: 2, activeFrame: 0, activeLayer: 0, normalMap: { enabled: false, cels: {} },
    layers: ["ink", "shade", "locked"].map(id => ({ id, name: id, kind: "raster", visible: true,
      locked: id === "locked", parentId: null })),
    frames: ["f0", "f1"].map(id => ({ id, cels: { ink: "shared" } })),
    celStore: new Map([["shared", Uint8ClampedArray.from({ length: 32 }, (_, i) => i === 3 ? 0 : i + 1)]]),
  };
  return openTab(createWorkspace(), { id: "tab", doc }).tabs[0];
}
const pens = [
  { id: "face", frame: 0, layer: "ink", bounds: { x: 0, y: 0, w: 2, h: 2 } },
  { id: "hair", frame: 0, layer: "ink", bounds: { x: 2, y: 0, w: 2, h: 2 } },
  { id: "next", frame: 1, layer: "ink" },
  { id: "shadow", frame: 0, layer: "shade" },
];
const get = result => { assert.equal(result.ok, true, result.error?.message); return result.value; };
function grant(tab, plan = pens, scope) {
  const brushes = get(validateBrushStep(tab.doc, { action: "begin", brushes: plan, count: 0 }, undefined, 8, scope?.mask));
  return get(prepareBrushAuthorization(tab, "reviewer", brushes, scope, false, false));
}
function ink(doc) {
  const after = structuredClone(doc);
  after.frames[0].cels.ink = "fork";
  after.celStore.set("fork", doc.celStore.get("shared").slice());
  after.celStore.get("fork").set([55, 22, 11, 255], 0);
  after.celStore.get("fork").fill(0, 12, 16);
  return after;
}

test("selection handoff pins actual holes, frame IDs and layer, requiring approval even for equal-size replacements", () => {
  const tab = fixture();
  tab.activeLayer = 1;
  tab.selection = { bounds: { x: 1, y: 0, w: 3, h: 2 }, mask: Uint8Array.of(1, 0, 1, 1, 1, 1) };
  const { scope, replace } = selectedAgentScope(tab, ["f1", "f0", "f1"]);
  assert.equal(replace, false);
  assert.equal(scope.mask.layerId, "shade");
  assert.deepEqual(scope.mask.frameIds, ["f1", "f0"]);
  assert.equal(scope.pixels, 5);
  assert.equal(selectedAgentScope(tab, ["f0", "f1"], scope).scope, scope);
  tab.selection.mask.set([1, 1, 1, 1, 0, 1]);
  const next = selectedAgentScope(tab, ["f1", "f0"], scope);
  assert.equal(next.replace, true);
  assert.equal(scopePixels(scope.mask, tab.doc).contains(2, 0), false);
  assert.equal(scopePixels(next.scope.mask, tab.doc).contains(2, 0), true);
  assert.equal(scopePixels(next.scope.mask, tab.doc).contains(2, 1), false);
  assert.deepEqual(selectedAgentScope(tab, [], scope).scope.mask.frameIds, ["f0"]);
  assert.equal(selectedAgentScope(tab, ["gone"], scope), null);
  assert.equal(selectedAgentScope({ ...tab, activeLayer: 2 }, [], scope), null);
  assert.equal(selectedAgentScope({ ...tab, selection: null }, [], scope), null);
});

test("disjoint same-cell review restores hidden RGB, preserves erasure and stopped ink, and undoes in one step", () => {
  const tab = fixture(), { doc } = tab, original = structuredClone(doc), draft = ink(doc);
  draft.frames[0].cels.shade = "shade";
  draft.celStore.set("shade", new Uint8ClampedArray(32).fill(128));
  const beforeReview = structuredClone(draft);
  const auth = grant(tab);
  const actual = get(reviewBrushSelection(auth, draft, ["face", "shadow"]));
  const expected = doc.celStore.get("shared").slice();
  expected.fill(0, 12, 16);
  assert.deepEqual(layerPixels(actual, 0, "ink"), expected);
  assert.equal(layerPixels(actual, 1, "ink"), doc.celStore.get("shared"));
  assert.equal(actual.frames[0].cels.shade, undefined);
  assert.equal(actual.celStore.has("shade"), false);
  const stopped = stopAgentBrush(auth.group.brushes, "hair");
  const receipt = reviewedBrushes(stopped, actual, ["face", "shadow"]);
  assert.deepEqual(receipt.map(b => b.applied), [false, true, true, false]);
  assert.equal(receipt[1].stopped, true);
  assert.equal(get(reviewBrushSelection(auth, draft, [])), draft);
  assert.deepEqual(doc, original);
  assert.deepEqual(draft, beforeReview);
  const history = tab.history.record(documentDiff(doc, actual));
  assert.equal(history.undoDepth, 1);
  assert.deepEqual(history.undo(actual).doc, doc);
});

test("linked sibling written last keeps its new pixels without leaking them into a rejected frame", () => {
  const tab = fixture(), { doc } = tab, draft = ink(doc), auth = grant(tab);
  draft.celStore.get("shared")[5] = 250;
  const restored = get(reviewBrushSelection(auth, draft, ["face", "hair"]));
  assert.equal(restored.frames[0].cels.ink, "shared");
  assert.equal(layerPixels(restored, 0, "ink"), doc.celStore.get("shared"));
  assert.deepEqual(layerPixels(restored, 1, "ink"), draft.celStore.get("shared"));
  assert.notEqual(restored.frames[1].cels.ink, "shared");
  const reply = reviewedBrushes([{ ...auth.group.brushes[2], tip: { cel: "shared", x: 1, y: 0 } }], restored, []);
  assert.equal(reply[0].tip.cel, restored.frames[1].cels.ink);
  const other = get(reviewBrushSelection(auth, draft, ["next"]));
  assert.equal(layerPixels(other, 1, "ink"), doc.celStore.get("shared"));
  assert.deepEqual(layerPixels(other, 0, "ink"), draft.celStore.get("fork"));
  const noChange = get(reviewBrushSelection(auth, draft, ["face", "hair", "next"]));
  assert.equal(noChange, doc);
  assert.equal(documentDiff(doc, noChange), null);
});

test("unknown or overlapping assignments, changed shared dependencies and writes inside holes fail closed", () => {
  const tab = fixture(), { doc } = tab, draft = ink(doc), auth = grant(tab);
  function blocked(result) { assert.equal(result.error?.code, "WRITE_SCOPE"); }
  blocked(reviewBrushSelection(auth, draft, ["typo"]));
  blocked(reviewBrushSelection(auth, draft, ["face", "face"]));
  const overlap = structuredClone(auth);
  overlap.group.brushes[1].bounds.x = 1;
  blocked(reviewBrushSelection(overlap, draft, ["face"]));
  const shared = structuredClone(doc);
  shared.celStore.get("shared")[0] = 49;
  blocked(reviewBrushSelection(auth, shared, ["face"]));
  const material = structuredClone(draft);
  material.normalMap.cels.f1 = "fork";
  blocked(reviewBrushSelection(auth, material, ["hair"]));
  const stamp = { ...draft, customBrushes: [{ celId: "fork" }] };
  blocked(reviewBrushSelection(auth, stamp, ["face"]));
  const mask = Uint8Array.of(1, 1, 0, 1, 1, 1, 1, 1);
  tab.selection = { bounds: { x: 0, y: 0, w: 4, h: 2 }, mask };
  const scoped = grant(tab, pens.slice(0, 2), selectedAgentScope(tab, []).scope);
  assert.ok(reviewBrushSelection(scoped, draft, ["hair"]).ok);
  draft.celStore.get("fork")[8] = 255;
  blocked(reviewBrushSelection(scoped, draft, ["face"]));
});
