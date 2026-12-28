import assert from "node:assert/strict";
import { test } from "node:test";
import { initialBrush } from "./brushPresets.ts";
import { toolContext } from "./toolContext.ts";

const stamp = { tilesetId: "one", mode: "stamp", stamp: { width: 1, height: 1, cells: Uint32Array.of(1) } };
const pixel = { ...stamp, mode: "pixel" };
const terrain = { ...stamp, mode: "terrain" };

test("a size command always addresses the visible dimension, never a hidden width", () => {
  const sizes = { pencil: "width", shade: "width", eraser: "width", dither: "width", bezier: "width",
    rect: "width", ellipse: "width", line: "width", spray: "sprayRadius", jumble: "sprayRadius" };
  for (const [tool, key] of Object.entries(sizes)) {
    assert.equal(toolContext(tool, initialBrush, false, null, "bg").size, key);
    assert.equal(toolContext(tool, initialBrush, true, null, "bg").size, null);
    for (const map of [stamp, pixel, terrain]) {
      assert.equal(toolContext(tool, initialBrush, false, map, "bg").size, null);
    }
  }
  for (const tool of ["fill", "picker", "stamp", "gradient", "move", "text", "metadata", "hand", "select", "lasso", "wand"]) {
    assert.equal(toolContext(tool, initialBrush, false, null, "eraser").size, null);
  }
  for (const tool of ["rect", "ellipse"]) {
    const brush = { ...initialBrush, width: 7, shapeMode: "fill" };
    assert.equal(toolContext(tool, brush, false, null, "bg").size, null);
    assert.equal(toolContext(tool, { ...brush, shapeMode: "strokeAndFill" }, false, null, "bg").size, "width");
    assert.equal(brush.width, 7);
  }
});

test("tile tools use the active stamp, pixel or terrain mode without taking over selections", () => {
  for (const map of [stamp, pixel, terrain]) {
    for (const tool of ["pencil", "fill", "eraser", "gradient", "shade"]) {
      assert.equal(toolContext(tool, initialBrush, false, map, "bg").tiles, map);
    }
    for (const tool of ["wand", "select", "lasso", "metadata", "move", "hand"]) {
      assert.equal(toolContext(tool, initialBrush, false, map, "bg").tiles, null);
    }
    assert.equal(toolContext("picker", initialBrush, false, map, "bg").tiles, map === pixel ? null : map);
    assert.equal(toolContext("fill", initialBrush, true, map, "bg").tiles, null);
  }
});

test("right-click respects quick picking and only uses the eraser where it can erase", () => {
  const right = (tool, map, pref) => toolContext(tool, initialBrush, false, map, pref).right;
  for (const pref of ["bg", "eraser", "picker"]) {
    assert.equal(right("shade", null, pref), pref);
    assert.equal(right("fill", null, pref), pref === "picker" ? "picker" : "bg");
    assert.equal(right("eraser", null, pref), pref === "picker" ? "picker" : "eraser");
    for (const map of [stamp, terrain]) assert.equal(right("fill", map, pref), pref === "picker" ? "picker" : "eraser");
    assert.equal(right("pencil", pixel, pref), pref === "picker" ? "picker" : "bg");
    assert.equal(right("eraser", pixel, pref), pref === "picker" ? "picker" : "eraser");
  }
});
