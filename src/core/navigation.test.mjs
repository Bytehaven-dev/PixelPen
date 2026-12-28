import test from "node:test";
import assert from "node:assert/strict";
import { navigationItems, filterPalette, paletteWindow, RESULT_HEIGHT } from "./navigation.ts";

const group = { id: "g", kind: "group", name: "Hero", parentId: null, visible: false, collapsed: true };
const ink = { id: "a", name: "Ink", kind: "raster", parentId: "g", locked: true, visible: true };
const doc = {
  layers: [group, ink, { ...ink, id: "b", parentId: null }],
  tags: [{ id: "walk", name: "Walk", from: 3, to: 15, color: "#cc99ff" }],
  activeFrame: 0, activeLayer: 2,
  frames: Array.from({ length: 512 }, (_, i) => ({
    id: "f" + i, durationMs: 100, events: i === 127 ? [{ name: "Footfall" }] : [],
    marker: i === 11 ? "" : i === 127 ? "踏地" : undefined,
  })),
};
const entries = navigationItems(doc, "walk", "zh-CN");
const find = (text, scope = "all") => filterPalette(entries, scope, text, "navigate");

test("navigation exposes the full path of duplicate and collapsed layers without changing group state", () => {
  const result = find("Hero Ink", "layer");
  assert.equal(result.length, 1);
  assert.equal(result[0].layerId, "a");
  assert.equal(result[0].path, "Hero");
  assert.match(result[0].state, /隐藏.*锁定/);
  assert.equal(find("Ink", "layer").length, 2);
  assert.equal(group.collapsed, true);
});

test("jump uses one-based exact numbers and never clamps out-of-range entries", () => {
  for (const [text, index] of [["  #128 ", 127], ["512", 511], ["1", 0], ["#002", 1]]) {
    assert.deepEqual(find(text).map((entry) => entry.index), [index]);
  }
  for (const text of ["0", "513", "#0", "#1000"]) assert.deepEqual(find(text), []);
  assert.equal(find("", "frame").length, 512);
  assert.equal(find("Walk")[0].index, 3);
  assert.equal(find("Walk")[0].checked, true);
});

test("events, marker text and empty flags are searchable without duplicate frame results", () => {
  assert.deepEqual(find("", "marked").map((entry) => entry.frameNumber), [12, 128]);
  assert.equal(find("踏地 Footfall", "marked")[0].frameNumber, 128);
  assert.equal(find("#11", "marked").length, 0);
  const english = navigationItems(doc, null, "en-US");
  assert.equal(filterPalette(english, "frame", "footfall", "navigate")[0].title, "Frame 128");
});

test("command filters keep number-named macros and suppress disabled items", () => {
  const actions = [{ kind: "macro", title: "128", category: "Icons" }, { kind: "command", title: "128", category: "Tools", disabled: true }];
  assert.deepEqual(filterPalette(actions, "macro", "128", "commands"), [actions[0]]);
  assert.deepEqual(filterPalette(actions, "command", "", "commands"), []);
});

test("unavailable bindings and exact matches outside a scope never activate unrelated results", () => {
  const menu = { kind: "command", title: "Grayscale value check", shortcut: "V", category: "View" };
  const tool = { kind: "tool", title: "Move layers", shortcut: "N", category: "Tools" };
  const entries = [menu, tool, { kind: "tool", title: "Grayscale value checker", category: "Tools" }];
  assert.deepEqual(filterPalette(entries, "tool", "v", "commands"), []);
  assert.deepEqual(filterPalette(entries, "tool", menu.title, "commands"), []);
  assert.deepEqual(filterPalette(entries, "all", "r", "commands", { boundShortcut: "R" }), []);
  assert.deepEqual(filterPalette(entries, "tool", "n", "commands"), [tool]);
  assert.equal(find("w", "tag")[0].title, "Walk");
});

test("a 512-frame list windows its visible entries, including first, last and empty results", () => {
  const height = RESULT_HEIGHT * 8;
  for (const i of [0, 10, 120, 504]) {
    const { first, last } = paletteWindow(512, i * RESULT_HEIGHT + 1, height);
    assert.ok(first >= 0 && first <= i && last <= 512 && last >= i + 8 && last - first <= 15);
  }
  assert.deepEqual(paletteWindow(0, 1200, height), { first: 0, last: 0 });
});
