import test from "node:test";
import assert from "node:assert/strict";
import { newRasterLayer } from "./edit.ts";
import { layerListView } from "./layerList.ts";

const group = (id, parent = null) => ({ ...newRasterLayer(id, id, parent), kind: "group", collapsed: true });
const layers = Object.freeze([
  group("body"), group("head", "body"), newRasterLayer("a", "Ink", "head"), newRasterLayer("b", "Band", "head"),
  group("sky"), newRasterLayer("c", "INK", "sky"), newRasterLayer("base", "Base"),
].map(Object.freeze));

test("hits use visual order and exclude unmatched ancestors and the retained rename field", () => {
  const view = layerListView(layers, " iNk ", new Map(), ["base"], "b");
  assert.deepEqual(view.order, ["sky", "c", "body", "head", "b", "a"]);
  assert.deepEqual(view.matches, ["c", "a"]);
  assert.deepEqual(layerListView(layers, "body", new Map(), []).order, ["body"]);
  assert.deepEqual(layerListView(layers, "unknown", new Map(), ["a"]).order, []);
});

test("locating selected layers only reveals their ancestors until selection changes", () => {
  const folds = new Map([["head", true]]);
  assert.deepEqual(layerListView(layers, "", folds, ["a", "c"]).order, ["base", "sky", "c", "body", "head", "b", "a"]);
  assert.deepEqual(layerListView(layers, "  ", folds, ["head"]).order, ["base", "sky", "body", "head"]);
  assert.deepEqual(layerListView(layers, "", folds, ["base"]).order, ["base", "sky", "body"]);
  assert.deepEqual([...folds], [["head", true]]);
  folds.set("sky", false);
  assert.deepEqual(layerListView(layers, "", folds, ["base"]).order, ["base", "sky", "c", "body"]);
});
