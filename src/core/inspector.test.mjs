import test from "node:test";
import assert from "node:assert/strict";
import { defaultLayout, inspectorPage, readWorkspace, selectLayout } from "./inspector.ts";

test("temporary annotations take precedence over maps and preserve the chosen page", () => {
  const view = Object.freeze({ inspector: "light", inspectMap: true });
  assert.equal(inspectorPage(view, true, true, true), "engine");
  assert.equal(inspectorPage(view, true, false, true), "tile");
  assert.equal(inspectorPage(view, true, false, false), "light");
  assert.equal(inspectorPage(view, false, true, true), "light");
  assert.equal(inspectorPage({ inspector: "paint", inspectMap: false }, true, false, true), "paint");
});

test("legacy flat layouts retain intrinsic sizes and valid adjustments", () => {
  const state = readWorkspace({ width: 0, timeline: 240, hidePicker: true, layers: 260, preview: 0, pinned: false }, 720);
  assert.equal(state.preset, "standard");
  assert.equal(state.followInspector, true);
  assert.deepEqual(state.layout, { ...defaultLayout(720), timeline: 240, hidePicker: true, layers: 260, pinned: false });
});

test("invalid layout values never escape panel limits or select inherited presets", () => {
  const state = readWorkspace({ preset: "__proto__", width: 9999, timeline: 2, layers: -1,
    hidePreview: "false", saved: { drawing: { width: 1, preview: 999, layers: Infinity } } }, 720);
  assert.deepEqual(state.layout, { ...defaultLayout(720), width: 520, timeline: 132 });
  assert.deepEqual(state.saved.drawing, { ...defaultLayout(720, "drawing"), width: 216, preview: 440 });
  assert.deepEqual(readWorkspace(null, 625).layout, defaultLayout(625));
});

test("each preset remembers its dimensions and visibility across a reload while follow is global", () => {
  const state = readWorkspace({ width: 262, followInspector: false }, 830);
  const drawing = selectLayout(state, "drawing", 830);
  const custom = { ...drawing.layout, width: 338, hidePreview: false, preview: 127 };
  const animation = selectLayout({ ...drawing, layout: custom }, "animation", 830);
  assert.equal(animation.layout.timeline, 248);
  assert.equal(animation.layout.hidePicker, true);
  assert.equal(animation.followInspector, false);
  const { layout, ...other } = selectLayout(animation, "scene", 830);
  const restored = readWorkspace(JSON.parse(JSON.stringify({ ...layout, ...other })), 830);
  assert.equal(restored.preset, "scene");
  assert.equal(restored.followInspector, false);
  assert.deepEqual(selectLayout(restored, "drawing", 830).layout, custom);
  assert.deepEqual(selectLayout(restored, "standard", 830).layout, state.layout);
  assert.equal(selectLayout(restored, "scene", 830), restored);
});
