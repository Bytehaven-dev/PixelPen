import test from "node:test";
import assert from "node:assert/strict";
import { inspectPixels, checkPreview, scanFrameIssues, nextIssueFrame, inspectionPalette } from "./artCheck.ts";
import { scanArtwork } from "./artScan.ts";
import { compositeFrame } from "./compositor.ts";
import { findIsolatedPixels, isolatedPixelPreview, removeIsolatedPixels } from "./fx/cleanup.ts";
import { rectangleSelection } from "./selection/mask.ts";
import { image, red } from "./drawing/testSetup.mjs";
import { parseColor } from "./palette/color.ts";
import { firstReviewFrame, pairFrames, reviewPixels } from "./agentCompare.ts";
import { addRecentFile, changeRecentFile, defaultSettings, normalizeRecentFiles } from "./settings.ts";

function inspectionDoc() {
  const layer = { id: "ink", kind: "raster", parentId: null, visible: true, opacity: 100, blendMode: "normal" };
  return {
    width: 2, height: 2, layers: [layer, { ...layer, id: "hidden", visible: false }],
    palette: ["#ff0000"], paletteVariants: [{ id: "green", colors: ["#00ff00"] }], tileConfig: {},
    frames: Array.from({ length: 120 }, (_, i) => ({ id: String(i), cels: {
      ink: i === 7 || i === 96 ? "faint" : i === 32 ? "diagonal" : "clean", hidden: "faint",
    }})),
    celStore: new Map([["clean", image(["rr", ".."])], ["diagonal", image(["r.", ".b"])],
      ["faint", image(["..", ".a"], { a: [255, 0, 0, 1] })]]),
    normalMap: { enabled: false, cels: {} },
  };
}

test("on-demand inspection finds sparse frames, wraps, and agrees with the active palette variant", () => {
  const doc = inspectionDoc();
  const original = structuredClone(doc);
  const rows = scanFrameIssues(doc, "green");
  const hits = rows.flatMap((row, i) => row.translucent ? [i] : []);
  assert.deepEqual(hits, [7, 96]);
  assert.equal(nextIssueFrame(hits, 0), 7);
  assert.equal(nextIssueFrame(hits, 7), 96);
  assert.equal(nextIssueFrame(hits, 96), 7);
  assert.equal(nextIssueFrame([7], 7), undefined);
  assert.equal(nextIssueFrame([], 0), undefined);
  assert.equal(rows[0].outside, 0);
  assert.equal(rows[32].suspect, 2);
  assert.equal(rows[32].isolated, 0);
  assert.equal(rows[32].outside, 1);
  assert.equal(rows[7].isolated, 1);
  for (const frame of [0, 7, 32, 96]) {
    const pixels = compositeFrame(doc, frame, { forExport: true, variantId: "green" });
    assert.deepEqual(rows[frame], inspectPixels(pixels, 2, 2, inspectionPalette(doc, "green")).totals);
  }
  assert.deepEqual(doc, original);
});

test("linked frames respect per-frame draw order when counting off-palette pixels", () => {
  const doc = inspectionDoc();
  const ink = doc.layers[0];
  doc.layers = [ink, { ...ink, id: "slot", kind: "group", groupMode: "slot", frameOrder: { 1: "back" } },
    { ...ink, id: "piece", parentId: "slot" }];
  doc.celStore.set("blue", image(["bb", ".."]));
  doc.frames = ["a", "b", "c"].map(id => ({ id, cels: { ink: "clean", piece: "blue" } }));
  const rows = scanFrameIssues(doc, null);
  assert.deepEqual(rows.map(row => row.outside), [2, 0, 2]);
  assert.equal(rows[0], rows[2]);
});

test("cancelling a scan terminates its worker, keeps editor storage and ignores a late reply", async t => {
  const doc = inspectionDoc();
  const artwork = structuredClone(doc.celStore);
  doc.normalMap = { enabled: true, cels: { 0: "normal", 1: "clean" } };
  doc.celStore.set("normal", image(["bb", "bb"]));
  const original = structuredClone(doc);
  const old = globalThis.Worker;
  t.after(() => { if (old === undefined) delete globalThis.Worker; else globalThis.Worker = old; });
  const progress = [];
  let active, stopped = 0;
  globalThis.Worker = class {
    constructor() { active = this; }
    postMessage(payload, transfer) {
      const copy = structuredClone(payload, { transfer });
      assert.deepEqual(copy.doc.celStore, artwork);
      this.onmessage({ data: { completed: 3 } });
    }
    terminate() { stopped++; }
  };
  const controller = new AbortController();
  const result = scanArtwork(doc, null, controller.signal, count => { progress.push(count); controller.abort(); });
  assert.equal(await result, undefined);
  assert.equal(stopped, 1);
  active.onmessage({ data: { completed: 4 } });
  assert.deepEqual(progress, [3]);
  assert.deepEqual(doc, original);
  assert.equal(await scanArtwork(doc, null, controller.signal, assert.fail), undefined);
  assert.equal(stopped, 1);
});

test("inspection ignores hidden RGB, distinguishes alpha, and checks four neighbors without row wrap", () => {
  const pixels = image(["..r", "a..", "xrr"], { x: [12, 24, 36, 0], a: [255, 0, 0, 128] });
  const report = inspectPixels(pixels, 3, 3, ["#FF0000", "#fffFFF", "#ff0000ff"]);
  assert.deepEqual(report.totals, { visible: 4, suspect: 2, isolated: 1, translucent: 1, outside: 1 });
  assert.deepEqual(report.colors, [parseColor("ff0000"), parseColor("ff000080")]);
  assert.deepEqual(report.unused, [parseColor("ffffff")]);
  assert.deepEqual([...checkPreview(report, "color", "suspect", false).matches], [2, 3]);
  assert.deepEqual([...checkPreview(report, "color", "isolated", false).matches], [2]);
  assert.deepEqual([...checkPreview(report, "color", "outside", true).matches], [3]);
  assert.deepEqual([...checkPreview(report, "color", "translucent", true).matches], [3]);
  assert.deepEqual([...checkPreview(report, "color", parseColor("ff0000"), true).matches], [2, 7, 8]);
});

test("diagonal suspects can be located but never selected or removed, even across a selection edge", () => {
  const clip = rectangleSelection({ x: 0, y: 0, w: 2, h: 1 }, 2, 2);
  for (const rows of [["r.", ".b"], [".b", "r."]]) {
    const pixels = image(rows);
    const report = inspectPixels(pixels, 2, 2, []);
    assert.equal(report.totals.suspect, 2);
    assert.equal(report.totals.isolated, 0);
    assert.deepEqual([...checkPreview(report, "gray", "suspect", false).matches],
      rows[0][0] === "r" ? [0, 3] : [1, 2]);
    for (const selection of [null, clip]) {
      assert.equal(findIsolatedPixels(pixels, 2, 2, selection).mask.length, 0);
      assert.equal(removeIsolatedPixels(pixels, 2, 2, selection).dirty, null);
    }
  }
});

test("cleanup previews the active raster and selection, with shared locks and actual removed pixels", () => {
  const pixels = image(["r.r.r"]);
  const doc = { width: 5, height: 1, activeFrame: 0, activeLayer: 0,
    layers: [{ id: "ink", kind: "raster", parentId: null }, { id: "line", kind: "raster", locked: true, parentId: null }],
    frames: [{ cels: { ink: "a" } }, { cels: { line: "a" } }], celStore: new Map([["a", pixels]]) };
  const clip = rectangleSelection({ x: 1, y: 0, w: 3, h: 1 }, 5, 1);
  const preview = isolatedPixelPreview(doc, clip);
  assert.equal(preview.links, 2);
  assert.equal(preview.locked, true);
  assert.equal(preview.count, 1);
  assert.deepEqual(preview.hits.bounds, { x: 2, y: 0, w: 1, h: 1 });
  assert.deepEqual(preview.pixels, image(["r.r.r"]));
  assert.deepEqual(removeIsolatedPixels(pixels, 5, 1, clip).pixels, image(["r...r"]));
  assert.equal(inspectPixels(pixels, 5, 1, []).totals.isolated, 3);
  doc.layers[1].locked = false;
  assert.equal(isolatedPixelPreview(doc, null).locked, false);
});

test("read-only silhouette and grayscale match native preview and preserve alpha", () => {
  const original = image(["ar"], { a: [255, 0, 0, 128] });
  const pixels = original.slice();
  const report = inspectPixels(pixels, 2, 1, []);
  assert.equal(report.totals.outside, 0);
  assert.deepEqual([...checkPreview(report, "gray", null, false).image.slice(0,4)], [54,54,54,128]);
  assert.deepEqual([...checkPreview(report, "silhouette", null, false).image.slice(0,4)], [0,0,0,128]);
  assert.deepEqual([...checkPreview(report, "silhouette", null, true).image.slice(0,4)], [255,255,255,128]);
  checkPreview(report, "gray", "translucent", true);
  assert.deepEqual(pixels, original);
  const blank = inspectPixels(image([".."]),2,1,["#abcdef"]);
  assert.equal(blank.colors.length, 0);
  assert.deepEqual(blank.unused, [parseColor("#abcdef")]);
  assert.equal(checkPreview(blank, "color", "outside", true).matches.length, 0);
});

test("Agent comparisons pair frame IDs across insertions, reordering and deletions", () => {
  const make = ids => ({ frames: ids.map(id => ({ id })) });
  assert.deepEqual(pairFrames(make(["a","b","c"]), make(["c","d","a"])), [
    { id: "c", before: 2, after: 0 }, { id: "d", before: -1, after: 1 },
    { id: "a", before: 0, after: 2 }, { id: "b", before: 1, after: -1 },
  ]);
  const doc = { width: 1, height: 2, layers: [{ id: "l", parentId: null, kind: "raster", visible: true, opacity: 100, blendMode: "normal" }],
    frames: [{ id: "f", cels: { l: "p" } }], celStore: new Map([["p", new Uint8ClampedArray([...red, ...red])]]),
    palette: [], paletteVariants: [], tileConfig: {} };
  assert.deepEqual(reviewPixels(doc, 0, 3, 3, null), image(["r..","r..","..."]));
  assert.deepEqual(reviewPixels(doc, -1, 3, 3, null), image(["...","...","..."]));
});

test("Agent comparison opens the edited frame even if the Agent drew off the active frame", () => {
  const make = (a, b) => ({
    frames: ["a", "b"].map(id => ({ id, cels: { ink: id } })),
    celStore: new Map([["a", image([a])], ["b", image([b])]]),
  });
  const before = make("r", "g"), after = make("r", "b");
  const pairs = pairFrames(before, after);
  assert.equal(firstReviewFrame({ before, after, initialId: "a" }, pairs), 1);
  assert.equal(firstReviewFrame({ before, after: make("g","r"), initialId: "b" }, pairs), 1);
  assert.equal(firstReviewFrame({ before, after: make("r","g"), initialId: "b" }, pairs), 1);
});

test("recent files merge Windows spellings, retain pins and preserve case on POSIX", () => {
  const earlier = [{ path: "C:/art/Fox.pxp", openedAtMs: 1, pinned: true }, { path: "/Art.pxp", openedAtMs: 5 },
    { path: "c:\\art\\fox.pxp", openedAtMs: 9 }, { path: "/art.pxp", openedAtMs: 10 }];
  const files = normalizeRecentFiles(earlier);
  assert.equal(files.length, 3);
  assert.equal(files[0].path, earlier[2].path);
  assert.ok(files[0].pinned);
  const settings = { ...defaultSettings(), recentFiles: files };
  const moved = changeRecentFile(settings, earlier[0].path, { relocatedTo: "/art.pxp" });
  assert.equal(moved.recentFiles.length, 2);
  assert.ok(moved.recentFiles[0].pinned);
  assert.equal(changeRecentFile(moved, "/art.pxp", "remove").recentFiles[0].path, "/Art.pxp");
  assert.equal(changeRecentFile(moved, "/art.pxp", "pin").recentFiles[0].pinned, false);
  assert.equal(earlier.length, 4);
  let many = settings;
  for (let i = 0; i < 20; i++) many = addRecentFile(many, "/new/" + i, i + 100);
  assert.equal(many.recentFiles.length, 15);
  assert.ok(many.recentFiles[0].pinned);
  assert.equal(many.recentFiles[1].path, "/new/19");
});
