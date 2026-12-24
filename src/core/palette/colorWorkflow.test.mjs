import assert from "node:assert/strict";
import test from "node:test";
import { image, point, rgba, red, green, blue, transparent } from "../drawing/testSetup.mjs";
import { applyGradient } from "../drawing/gradient.ts";
import { defaultPicker, sampleHex, sampleNeighborhood, sampleSource } from "./eyedropper.ts";
import { blendRamp, generateHueShiftedRamp } from "./harmony.ts";
import { generateHueShiftRamp, HUE_SHIFT_PRESETS } from "./hueShift.ts";
import { appendUniqueColors } from "./ops.ts";
import { readColorPreferences, toggleFavorite } from "./recent.ts";

test("pick visible, locked, blank and material pixels without editing the cel", () => {
  const doc = {
    layers: [{ kind: "raster", id: "ink", locked: true, visible: false }, { kind: "group" }],
    frames: [{ cels: { ink: "ref" } }, { cels: {} }],
    celStore: new Map([["ref", image(["r"])]]),
  };
  const layer = { ...defaultPicker, source: "layer" };
  const at = (frame, index, options, material = null) =>
    sampleSource(doc, frame, index, options, image(["g"]), material);
  const hex = (source, alpha) => sampleHex(source, 1, point(0, 0), alpha);
  assert.equal(hex(at(0, 0, defaultPicker)), "#00FF00");
  assert.equal(hex(at(0, 0, layer)), "#FF0000");
  assert.equal(hex(at(0, 0, layer), "#77889966"), "#FF000066");
  assert.equal(hex(at(1, 0, layer)), "#00000000");
  assert.equal(at(0, 1, layer).kind, "visible");
  assert.equal(hex(at(0, 0, layer, image(["b"]))), "#0000FF");
  assert.deepEqual(doc.celStore.get("ref"), image(["r"]));
});

test("7 by 7 loupe clips at the canvas edge and wraps only enabled axes", () => {
  const source = { kind: "visible", pixels: image(["rg", "b."]) };
  const grid = (wrapX, wrapY) => sampleNeighborhood(source,
    { width: 2, height: 2, tileConfig: { wrapX, wrapY } }, point(0, 0));
  const clipped = grid(false, false);
  assert.equal(clipped.length, 49 * 4);
  assert.deepEqual(rgba(clipped, 24), red);
  assert.deepEqual(rgba(clipped, 23), transparent);
  assert.deepEqual(rgba(grid(true, false), 23), green);
  assert.deepEqual(rgba(grid(true, false), 17), transparent);
  assert.deepEqual(rgba(grid(false, true), 17), blue);
});

test("saved colors recover from invalid preferences and retain distinct alpha values", () => {
  assert.deepEqual(readColorPreferences("{"), { recent: [], favorites: [], picker: defaultPicker });
  const prefs = readColorPreferences(JSON.stringify({
    recent: [1, "", "aabbcc", "#AABBCCFF", ...Array.from({ length: 15 }, (_, i) => String(i).padStart(6, "0"))],
    favorites: ["#abcdef", "#ABCDEF80", "#ABCDEFFF", null],
    picker: { source: "layer", loupe: false, keepAlpha: true },
  }));
  assert.equal(prefs.recent.length, 12);
  assert.deepEqual(prefs.recent.slice(0, 2), ["#AABBCC", "#000000"]);
  assert.deepEqual(prefs.picker, { source: "layer", loupe: false, keepAlpha: true });
  assert.deepEqual(prefs.favorites, ["#ABCDEF", "#ABCDEF80"]);
  assert.deepEqual(toggleFavorite(prefs.favorites, "abcdefff"), ["#ABCDEF80"]);
  assert.deepEqual(toggleFavorite([], "abcdefff"), ["#ABCDEF"]);
});

test("quick and custom shade ramps keep the alpha and central swatch", () => {
  const base = "#6AAAC388";
  const custom = generateHueShiftRamp(base, { steps: 7, ...HUE_SHIFT_PRESETS[0].options });
  for (const ramp of [generateHueShiftedRamp(base), custom]) {
    assert.equal(ramp[3], base);
    assert.ok(ramp.every((hex) => hex.endsWith("88")));
  }
});

test("two-color ramps preserve endpoints without darkening transparent fades", () => {
  assert.deepEqual(blendRamp("#00FF0000", "#FF0000", 3), ["#00FF0000", "#FF000080", "#FF0000"]);
  assert.deepEqual(blendRamp("ff0000", "0000ff", 3), ["#FF0000", "#800080", "#0000FF"]);
  assert.throws(() => blendRamp("#000000", "#BBBBBB", 1), RangeError);
});

test("append a whole ramp once without shifting existing palette skins", () => {
  const doc = { palette: ["#FF0000", "#FFFFFF"], paletteVariants: [{ id: "night", colors: ["#BB0000"] }] };
  const next = appendUniqueColors(doc, ["FF0000ff", "ff000080", "#FF000080", "#00FF00"]);
  assert.deepEqual(next.palette, ["#FF0000", "#FFFFFF", "#FF000080", "#00FF00"]);
  assert.deepEqual(next.paletteVariants[0].colors, ["#BB0000", "#FFFFFF", "#FF000080", "#00FF00"]);
  assert.equal(appendUniqueColors(next, ["#FF000080", "#00FF00"]), next);
  assert.deepEqual(doc.paletteVariants[0].colors, ["#BB0000"]);
});

test("gradient accepts both extremes offered by the midpoint control", () => {
  const options = { kind: "linear", start: point(0, 0), end: point(2, 0), colors: [red, blue] };
  const paint = (midpoint) => applyGradient(image(["..."]), 3, 1, { ...options, midpoint }).pixels;
  assert.deepEqual(paint(0.01), image(["rbb"]));
  assert.deepEqual(paint(0.99), image(["rrb"]));
  assert.throws(() => paint(1), RangeError);
});
