import test from "node:test";
import assert from "node:assert/strict";
import { compositeFrame, prepareStrokeComposite } from "../compositor.ts";
import { newRasterLayer, updateLayer } from "./edit.ts";
import { applyLayerAction, dropLayers, layerOrder, pickLayers } from "./multi.ts";
import { createLayerMovePreview, hitLayers, moveDelta, moveGeometry, movePixels } from "./move.ts";

const ids = list => list.map(row => row.id);
function sample() {
  const dots = x => {
    const pixels = new Uint8ClampedArray(8 * 6 * 4);
    pixels.set([70 + x, 18, 34, 255], (x + 16) * 4);
    return pixels;
  };
  return {
    width: 8, height: 6, activeLayer: 2, activeFrame: 0,
    layers: ["a", "b", "c", "d"].map(id => newRasterLayer(id, id)),
    frames: ["f0", "f1", "f2"].map(id => ({ id, durationMs: 100, events: [], cels: { a: "p", b: "q", c: "r", d: "s" } })),
    normalMap: { enabled: false, cels: {} }, tileConfig: { wrapX: false, wrapY: false },
    celStore: new Map([["p", dots(1)], ["q", dots(2)], ["r", dots(3)], ["s", dots(1)]]),
    palette: [], paletteVariants: [], tags: [],
  };
}

test("a mixed batch move does not split links or preview a translation for alpha-locked layers", () => {
  const doc = updateLayer(sample(), "c", { alphaLock: true });
  assert.equal(moveGeometry(doc, ["c"], false), null);
  assert.deepEqual(hitLayers(doc, { x: 3, y: 2 }), []);
  const moved = movePixels(doc, ["a", "c"], ["f0"], { x: 1, y: 0 });
  assert.notEqual(moved.frames[0].cels.a, "p");
  assert.equal(moved.frames[0].cels.c, "r");
  assert.equal(moved.celStore.get("r"), doc.celStore.get("r"));
});

test("range selection follows visible tree order and keeps a stable anchor", () => {
  const order = ids(layerOrder(sample().layers));
  const initial = { ids: ["d"], anchor: "d" };
  const toggle = pickLayers(order, initial, "a", true, false);
  assert.deepEqual(toggle.ids, ["d", "a"]);
  const range = pickLayers(order, toggle, "c", false, true);
  assert.deepEqual(range.ids, ["c", "b", "a"]);
  assert.equal(range.anchor, "a");
  assert.deepEqual(pickLayers(order, initial, "d", true, false).ids, ["d"]);
  assert.deepEqual(pickLayers(order, initial, "b", false, false).ids, ["b"]);
});

test("group, duplicate, ungroup and drop preserve sibling order, cel links and descendants", () => {
  const doc = sample();
  const { doc: grouped, ids: [folder] } = applyLayerAction(doc, ["c", "b"], "group");
  assert.deepEqual(ids(layerOrder(grouped.layers)), ["d", folder, "c", "b", "a"]);
  assert.equal(grouped.layers[grouped.activeLayer].id, folder);
  assert.deepEqual(compositeFrame(grouped, 0), compositeFrame(doc, 0));
  const hidden = updateLayer(grouped, folder, { collapsed: true });
  assert.deepEqual(ids(layerOrder(hidden.layers)), ["d", folder, "a"]);
  const duplicated = applyLayerAction(grouped, [folder, "b"], "duplicate");
  assert.equal(duplicated.doc.layers.length, 8);
  const copy = duplicated.doc.layers.find(node => node.parentId === duplicated.ids[0]);
  const keys = duplicated.doc.frames.map(f => f.cels[copy.id]);
  assert.equal(new Set(keys).size, 1);
  assert.notEqual(keys[0], "q");
  const ungrouped = applyLayerAction(grouped, [folder], "ungroup");
  assert.deepEqual(ungrouped.ids, ["b", "c"]);
  assert.deepEqual(ungrouped.doc.layers, doc.layers);
  const moved = dropLayers(doc, ["b", "c"], "d", 0.1);
  assert.deepEqual(ids(layerOrder(moved.layers)), ["c", "b", "d", "a"]);
  assert.deepEqual(ids(layerOrder(dropLayers(moved, ["c", "b"], "a", .9).layers)), ["d", "a", "c", "b"]);
});

test("batch operations retain at least one layer and never cross a clipping boundary or slot", () => {
  const doc = sample();
  const clipped = updateLayer(doc, "b", { clippingMask: true });
  assert.throws(() => applyLayerAction(clipped, ["b"], "group"), /剪贴/);
  const copied = applyLayerAction(clipped, ["b", "a"], "duplicate");
  assert.deepEqual(ids(copied.doc.layers), ["a", "b", ...copied.ids, "c", "d"]);
  const { doc: grouped, ids: [folder] } = applyLayerAction(clipped, ["b", "a"], "group");
  assert.throws(() => applyLayerAction(grouped, ["d", "b"], "group"), /同一/);
  const nested = applyLayerAction(grouped, [folder], "group");
  assert.throws(() => applyLayerAction(nested.doc, nested.ids, "group"), /嵌套/);
  assert.throws(() => applyLayerAction(updateLayer(grouped, folder, { groupMode: "slot" }), [folder], "ungroup"), /装备槽/);
  assert.throws(() => applyLayerAction(grouped, [folder, "d", "c"], "delete"), /至少/);
  const removed = applyLayerAction(grouped, [folder, "b"], "delete").doc;
  assert.deepEqual(ids(removed.layers), ["c", "d"]);
  assert.deepEqual([...removed.celStore.keys()], ["r", "s"]);
  assert.deepEqual(removed.frames[0].cels, { c: "r", d: "s" });
  const hidden = applyLayerAction(doc, ["b", "c"], "visible").doc;
  assert.deepEqual(hidden.layers.map(row => row.visible), [true, false, false, true]);
  assert.deepEqual(applyLayerAction(hidden, ["b", "c"], "locked").doc.layers.map(row => row.locked), [false, true, true, false]);
});

test("hit testing respects stacking, clips, hidden parents, transparency and parent locks", () => {
  const doc = sample();
  const p = { x: 1, y: 2 };
  assert.deepEqual(ids(hitLayers(doc, p)), ["d", "a"]);
  for (const patch of [{ visible: false }, { opacity: 0 }, { locked: true }, { clippingMask: true }]) {
    assert.deepEqual(ids(hitLayers(updateLayer(doc, "d", patch), p)), ["a"]);
  }
  const { doc: grouped, ids: [folder] } = applyLayerAction(doc, ["c", "d"], "group");
  assert.deepEqual(ids(hitLayers(updateLayer(grouped, folder, { visible: false }), p)), ["a"]);
  const locked = updateLayer(grouped, folder, { locked: true });
  assert.deepEqual(ids(hitLayers(locked, p)), ["a"]);
  assert.equal(movePixels(locked, [folder, "d"], ["f0"], { x: 2, y: 0 }), locked);
});

test("one drag detaches outside links but preserves selected frame and layer links", () => {
  const doc = sample();
  doc.frames[0].cels.d = "q";
  const changed = movePixels(doc, ["a", "b"], ["f0", "f1"], { x: 2, y: 1 });
  const [a, b, c] = changed.frames;
  assert.equal(a.cels.b, b.cels.b);
  assert.notEqual(a.cels.b, c.cels.b);
  assert.equal(a.cels.d, "q");
  assert.equal(changed.celStore.get(a.cels.b)[4 * (3 * 8 + 4) + 3], 255);
  assert.equal(changed.celStore.get(a.cels.a)[4 * (3 * 8 + 3) + 3], 255);
  assert.equal(changed.celStore.get("q"), doc.celStore.get("q"));
  assert.deepEqual(compositeFrame(doc, 2), compositeFrame(changed, 2));
  assert.equal(movePixels(doc, ["a"], ["f0"], { x: 0, y: 0 }), doc);
  const all = movePixels(doc, ["a"], ids(doc.frames), { x: 1, y: 0 });
  assert.equal(all.frames, doc.frames);
  assert.equal(all.celStore.size, doc.celStore.size);
  doc.normalMap.cels.f0 = "p";
  const protectedMap = movePixels(doc, ["a"], ids(doc.frames), { x: 1, y: 0 });
  assert.equal(protectedMap.celStore.get("p"), doc.celStore.get("p"));
  assert.notEqual(protectedMap.frames[0].cels.a, "p");
});

test("local layer drag clears old pixels, handles clipping and matches a full composite after skipped previews", () => {
  const doc = sample();
  doc.frames = doc.frames.slice(0, 1);
  doc.layers[2].opacity = 74;
  doc.layers[2].liveFx = [{ id: "shadow", kind: "dropShadow", enabled: true,
    color: "#332244FF", opacity: 50, offsetX: 1, offsetY: 1 }];
  doc.celStore.get("r").set([1, 2, 3, 0], 0);
  const original = doc.celStore.get("r").slice();
  const preview = createLayerMovePreview(doc, ["c"], moveGeometry(doc, ["c"], false).bounds);
  const compositor = prepareStrokeComposite(doc, 0, "c", {forExport: true});
  let prior = compositor.base;
  for (const [x, y, skip] of [[1, 1], [2, -1], [-20, 0], [3, 0], [0, 0], [-2, 2, true], [4, 1], [0, 0]]) {
    const patch = preview({x, y});
    const full = movePixels(doc, ["c"], ["f0"], {x, y});
    assert.deepEqual(patch.pixels, full.celStore.get("r"));
    if (skip) continue;
    prior = compositor.render(patch.pixels, prior, patch.previous === prior.source ? patch.dirty : undefined);
    assert.deepEqual(prior.pixels, compositeFrame(full, 0, {forExport: true}));
  }
  assert.deepEqual(doc.celStore.get("r"), original);
});

test("linked, wrapped, locked, non-active, reference and multi-layer drags keep full preview semantics", () => {
  const doc = sample();
  const bounds = moveGeometry(doc, ["c"], false).bounds;
  const single = { ...doc, frames: [doc.frames[0]] };
  assert.equal(createLayerMovePreview(doc, ["c"], bounds), null);
  assert.equal(createLayerMovePreview(single, ["a"], bounds), null);
  assert.equal(createLayerMovePreview(single, ["c", "a"], bounds), null);
  for (const change of [
    { tileConfig: { wrapX: true } }, { tileConfig: { wrapY: true } },
    { normalMap: { enabled: true, cels: { f0: "r" } } },
    { frames: [{ ...doc.frames[0], cels: { a: "r", c: "r" } }] },
    { layers: [...doc.layers, { ...doc.layers[0], id: "ref", kind: "reference" }] },
    { layers: updateLayer(single, "c", { locked: true }).layers },
    { layers: updateLayer(single, "c", { alphaLock: true }).layers },
  ]) assert.equal(createLayerMovePreview({ ...single, ...change }, ["c"], bounds), null);
});

test("snap uses opaque bounds, nearby edges and guides, Shift constrains the axis", () => {
  const geometry = moveGeometry(sample(), ["b", "c"], true,
    { visible: true, snap: true, items: [{ axis: "x", pos: 6 }] });
  assert.deepEqual(geometry.bounds, { x: 2, y: 2, w: 2, h: 1 });
  assert.equal(moveDelta(geometry, { x: 4, y: 1 }, 1, true).y, 0);
  const snap = moveDelta({ ...geometry, x: [6] }, { x: 1, y: 0 }, 1, false);
  assert.equal(snap.x, 2);
  assert.equal(snap.guideX, 6);
  assert.equal(moveDelta(geometry, { x: -1, y: 1 }, 0, false).x, -1);
});

test("tile layers in a duplicated folder keep independent tile cells", () => {
  const doc = sample();
  doc.layers[0].kind = "tilemap";
  doc.tilemapStore = new Map([["p", Uint32Array.of(1, 2)]]);
  const { doc: next, ids: [copy] } = applyLayerAction(doc, ["a"], "duplicate");
  const key = next.frames[0].cels[copy];
  assert.notEqual(key, "p");
  assert.equal(key, next.frames[1].cels[copy]);
  assert.notEqual(doc.tilemapStore.get("p"), next.tilemapStore.get(key));
  assert.deepEqual(doc.tilemapStore.get("p"), next.tilemapStore.get(key));
});
