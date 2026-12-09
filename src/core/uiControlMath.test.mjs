import test from "node:test";
import assert from "node:assert/strict";
import { resolveControlBarPosition, resolveThemeMode } from "./settings.ts";
import { uniqueDocumentName, reorderTab } from "./workspace.ts";
import {
  computeAspectPreview,
  computeReorderShift,
  computeReorderSlot,
  computeScrubValue,
  computeThemeTransitionRadius,
  computeTooltipPlacement,
  sliderFillPercent,
  splitTooltipContent,
} from "./uiControlMath.ts";

test("computeAspectPreview simplifies ratios and preserves proportional scaling", () => {
  const square = computeAspectPreview(32, 32, 100, 80);
  assert.equal(square.ratioLabel, "1:1");
  assert.equal(square.boxWidth, square.boxHeight);
  assert.equal(square.totalPixels, 1024);

  const wide = computeAspectPreview(192, 128, 96, 80);
  assert.equal(wide.ratioLabel, "3:2");
  assert.equal(wide.boxWidth, 96);
  assert.equal(wide.boxHeight, 64);
});

test("computeScrubValue applies step granularity and clamps within bounds", () => {
  assert.equal(computeScrubValue(4, 18, 1, 32, 1, 6), 7);
  assert.equal(computeScrubValue(4, -60, 1, 32, 1, 6), 1);
  assert.equal(computeScrubValue(30, 60, 1, 32, 1, 6), 32);
  assert.equal(computeScrubValue(0.5, 12, 0, 1, 0.05, 6), 0.6);
});

test("sliderFillPercent clamps cleanly across standard and negative ranges", () => {
  assert.equal(sliderFillPercent(0, -100, 100), 50);
  assert.equal(sliderFillPercent(-200, -100, 100), 0);
  assert.equal(sliderFillPercent(150, 0, 100), 100);
});

test("splitTooltipContent extracts trailing shortcut chords without breaking plain descriptions", () => {
  assert.deepEqual(splitTooltipContent("像素网格 · K"), { text: "像素网格", keys: "K" });
  assert.deepEqual(splitTooltipContent("保存 · Ctrl+S"), { text: "保存", keys: "Ctrl+S" });
  assert.deepEqual(splitTooltipContent("专注模式 · F4"), { text: "专注模式", keys: "F4" });
  assert.deepEqual(splitTooltipContent("重做 · Ctrl+Y / Ctrl+Shift+Z"), { text: "重做", keys: "Ctrl+Y / Ctrl+Shift+Z" });
  assert.deepEqual(splitTooltipContent("一键同步引擎 · 无引擎预设"), { text: "一键同步引擎 · 无引擎预设" });
});

test("computeTooltipPlacement flips when clipped by viewport edge", () => {
  const flipped = computeTooltipPlacement(
    { left: 100, top: 775, width: 28, height: 24 },
    { width: 90, height: 28 },
    { width: 1280, height: 800 },
    "bottom",
  );
  assert.equal(flipped.side, "top");
  assert.ok(flipped.top < 775);

  const railRight = computeTooltipPlacement(
    { left: 6, top: 120, width: 29, height: 31 },
    { width: 100, height: 26 },
    { width: 1280, height: 800 },
    "right",
  );
  assert.equal(railRight.side, "right");
  assert.ok(railRight.left >= 40);
});

test("resolveThemeMode maps explicit and system preferences accurately", () => {
  assert.equal(resolveThemeMode("dark", true), "dark");
  assert.equal(resolveThemeMode("light", false), "light");
  assert.equal(resolveThemeMode("system", true), "light");
  assert.equal(resolveThemeMode("system", false), "dark");
  assert.equal(resolveThemeMode(undefined, true), "dark");
});

test("resolveControlBarPosition accepts four dock edges and falls back to bottom", () => {
  assert.equal(resolveControlBarPosition("top"), "top");
  assert.equal(resolveControlBarPosition("bottom"), "bottom");
  assert.equal(resolveControlBarPosition("left"), "left");
  assert.equal(resolveControlBarPosition("right"), "right");
  assert.equal(resolveControlBarPosition(undefined), "bottom");
  assert.equal(resolveControlBarPosition("center"), "bottom");
});

test("uniqueDocumentName appends -1, -2... when colliding with existing names", () => {
  assert.equal(uniqueDocumentName("未命名精灵", []), "未命名精灵");
  assert.equal(uniqueDocumentName("未命名精灵", ["未命名精灵"]), "未命名精灵-1");
  assert.equal(uniqueDocumentName("未命名精灵", ["未命名精灵", "未命名精灵-1"]), "未命名精灵-2");
  assert.equal(uniqueDocumentName("未命名精灵", ["未命名精灵", "未命名精灵-2"]), "未命名精灵-1");
  assert.equal(uniqueDocumentName("Hero", ["Hero", "Hero-1", "Hero-2"]), "Hero-3");
});

test("reorderTab moves tabs across insertion slots cleanly and preserves activeTabId", () => {
  const make = (id) => ({ id });
  const initial = { tabs: [make("a"), make("b"), make("c")], activeTabId: "a" };
  const movedRight = reorderTab(initial, 0, 3);
  assert.deepEqual(movedRight.tabs.map((t) => t.id), ["b", "c", "a"]);
  assert.equal(movedRight.activeTabId, "a");
  const movedInactive = reorderTab(initial, 2, 0);
  assert.deepEqual(movedInactive.tabs.map((t) => t.id), ["c", "a", "b"]);
  assert.equal(movedInactive.activeTabId, "a");
  assert.equal(reorderTab(initial, 1, 1), initial);
  assert.equal(reorderTab(initial, 1, 2), initial);
});

test("computeReorderSlot and computeReorderShift behave symmetrically for left and right drags", () => {
  // Variable-width tabs: A [0..100], B [104..184], C [188..288], gap = 4
  const tabs = [
    { left: 0, width: 100 },
    { left: 104, width: 80 },
    { left: 188, width: 100 },
  ];

  // Dragging A right across B's center (144) triggers after just +44px
  assert.equal(computeReorderSlot(tabs, 0, 40), 0);
  assert.equal(computeReorderSlot(tabs, 0, 44), 2);
  // Displacements at slot 2 (targetIndex = 1): B slides left -104, A placeholder slides right +84, C stays 0
  assert.equal(computeReorderShift(tabs, 0, 2, 0, 4), 84);
  assert.equal(computeReorderShift(tabs, 0, 2, 1, 4), -104);
  assert.equal(computeReorderShift(tabs, 0, 2, 2, 4), 0);

  // Dragging A right across C's center (238) -> slot 3 (targetIndex = 2)
  assert.equal(computeReorderSlot(tabs, 0, 140), 3);
  assert.equal(computeReorderShift(tabs, 0, 3, 0, 4), 188);
  assert.equal(computeReorderShift(tabs, 0, 3, 1, 4), -104);
  assert.equal(computeReorderShift(tabs, 0, 3, 2, 4), -104);

  // Dragging C left across B's center (144) triggers after just -44px (188 - 44 = 144)
  assert.equal(computeReorderSlot(tabs, 2, 148), 2);
  assert.equal(computeReorderSlot(tabs, 2, 144), 1);
  // Displacements at slot 1 (targetIndex = 1): B slides right +104, C placeholder slides left -84, A stays 0
  assert.equal(computeReorderShift(tabs, 2, 1, 0, 4), 0);
  assert.equal(computeReorderShift(tabs, 2, 1, 1, 4), 104);
  assert.equal(computeReorderShift(tabs, 2, 1, 2, 4), -84);

  // Dragging C left across A's center (50) -> slot 0 (targetIndex = 0)
  assert.equal(computeReorderSlot(tabs, 2, 50), 0);
  assert.equal(computeReorderShift(tabs, 2, 0, 0, 4), 104);
  assert.equal(computeReorderShift(tabs, 2, 0, 1, 4), 104);
  assert.equal(computeReorderShift(tabs, 2, 0, 2, 4), -188);
});

test("computeThemeTransitionRadius reaches the farthest viewport corner cleanly", () => {
  // From top-left corner of 300x400 viewport -> full diagonal 500px
  assert.equal(computeThemeTransitionRadius(0, 0, 300, 400), 500);
  // From center of 600x800 viewport -> half diagonal 500px
  assert.equal(computeThemeTransitionRadius(300, 400, 600, 800), 500);
  // Out-of-bounds origin clamps to viewport edge before computing diagonal
  assert.equal(computeThemeTransitionRadius(1400, -20, 300, 400), 500);
});
