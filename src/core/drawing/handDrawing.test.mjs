import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { captureCelPatch, HistoryStack } from "../history.ts";
import { pickPaintLayer } from "../layers/move.ts";
import { project, raster } from "../layers/projectFixture.mjs";
import { createSelectionMask, emptySelection } from "../selection/mask.ts";
import { changeToolBrush, initialBrush, readBrushLibrary, validateBrushSettings } from "./brushPresets.ts";
import { createPencilStroke } from "./freehand.ts";
import { blue, green, image, point, rect, red } from "./testSetup.mjs";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(context.parentURL?.endsWith("/src/shortcuts.ts") && specifier === "./core/i18n"
      ? specifier + ".ts" : specifier, context);
  },
});
const { installShortcuts, mergeShortcuts, planShortcut, shortcutLabel } = await import("../../shortcuts.ts");
hooks.deregister();

test("layer picking follows key ownership, ignores repeats and text inputs, and ends on keyup or blur", t => {
  const original = globalThis.Element;
  globalThis.Element = class { closest(selector) { return selector.includes("input,") ? this : null; } };
  t.after(() => { if (original === undefined) delete globalThis.Element; else globalThis.Element = original; });
  const events = new Map(), calls = [];
  const win = {
    document: { querySelector: () => null },
    addEventListener: (key, handler) => events.set(key, handler),
    removeEventListener: key => events.delete(key),
  };
  let bindings = mergeShortcuts();
  assert.equal(shortcutLabel(bindings, "holdLayerPick"), "C");
  const uninstall = installShortcuts(() => ({
    blocked: () => false, floating: () => false, moving: () => true, tool: "move",
    selectTool: assert.fail, nudge: assert.fail, holdLayerPick: value => calls.push(value),
    copy: () => calls.push("copy"),
  }), win, () => bindings);
  const press = (key, code, fields) => events.get("keydown")({
    key, code, getModifierState: () => false, preventDefault() {}, ...fields,
  });
  const up = (key, code) => events.get("keyup")({ key, code });
  press("c", "KeyC", { target: new Element() });
  press("c", "KeyC", { isComposing: true });
  press("c", "KeyC", { ctrlKey: true });
  press("c", "KeyC");
  press("c", "KeyC", { repeat: true });
  press("ArrowRight", "ArrowRight");
  up("x", "KeyX");
  assert.deepEqual(calls, ["copy", true]);
  up("C", "KeyC");
  const custom = planShortcut({}, "holdLayerPick", "Shift+P");
  bindings = mergeShortcuts(custom.next);
  press("c", "KeyC");
  press("P", "KeyP", { shiftKey: true });
  up("Shift", "ShiftLeft");
  up("p", "KeyP");
  press("P", "KeyP", { shiftKey: true });
  events.get("blur")();
  up("P", "KeyP");
  assert.deepEqual(calls, ["copy", true, false, true, false, true, false]);
  const transfer = planShortcut(custom.next, "copy", "Shift+P");
  assert.deepEqual(transfer.conflicts, [{ key: "shift+p", owner: "holdLayerPick" }]);
  bindings = mergeShortcuts(transfer.next);
  press("P", "KeyP", { shiftKey: true });
  assert.equal(calls.at(-1), "copy");
  assert.equal(shortcutLabel(mergeShortcuts({ holdLayerPick: "" }), "holdLayerPick"), "");
  uninstall();
  assert.equal(events.size, 0);
});

test("brush layer hit testing skips hidden, locked, linked, clipped and transparent pixels without editing", () => {
  const doc = project([raster("base"), raster("ink"), raster("clip", { clippingMask: true }),
    raster("lock", { locked: true }), raster("alpha", { alphaLock: true }), raster("hidden", { visible: false })],
    [{ base: "p", ink: "q", clip: "r", lock: "s", alpha: "t", hidden: "u" }, { lock: "r" }],
    { p: image(["rrr."]), q: image(["gg.."]), r: image(["bbb."]), s: image(["rrrr"]),
      t: image(["gggg"]), u: image(["bbbb"]) }, { width: 4 });
  const before = structuredClone(doc);
  assert.equal(pickPaintLayer(doc, point(0, 0)).id, "ink"); // The clip is linked to a locked layer in frame 2.
  assert.equal(pickPaintLayer(doc, point(2, 0)).id, "base");
  assert.equal(pickPaintLayer(doc, point(3, 0)), undefined);
  assert.equal(pickPaintLayer(doc, point(-1, 0)), undefined);
  assert.deepEqual(doc, before);
  delete doc.frames[1].cels.lock;
  assert.equal(pickPaintLayer(doc, point(0, 0)).id, "clip");
  assert.equal(pickPaintLayer(doc, point(2, 0)).id, "base"); // No ink under the clip.
});

const sample = (x, y, pressure) => ({ point: point(x, y), pressure });
function replacement(pixels, width, options, brush, color = red, background = blue) {
  return createPencilStroke(pixels, width, pixels.length / 4 / width, "replace", {
    brush: { ...initialBrush, shadeMode: "replace", ...brush }, options, color, background, random: assert.fail, ramp: [],
  });
}

test("replacement compares exact RGB inside a sparse mask and preserves source alpha across preview and undo", () => {
  const colors = { h: [255, 0, 0, 47], j: [0, 0, 255, 47], x: [255, 0, 0, 0], n: [254, 0, 0, 255] };
  const original = image(["rrhrnxgrr"], colors);
  const selection = createSelectionMask(rect(1, 0, 7, 1), Uint8Array.of(1, 1, 0, 1, 1, 1, 1));
  const stroke = replacement(original, 9, { selection, alphaLock: true }, { width: 3 },
    [255, 0, 0, 11], [0, 0, 255, 0]);
  stroke.append(sample(0, 0), [sample(0, 0), sample(3, 0)]);
  const first = stroke.flush();
  assert.deepEqual(first.pixels, image(["rbjrnxgrr"], colors));
  stroke.append(sample(3, 0), [sample(8, 0), sample(1, 0)]);
  const last = stroke.flush();
  assert.deepEqual(last.pixels, image(["rbjrnxgbr"], colors));
  assert.deepEqual(first.pixels, image(["rbjrnxgrr"], colors));
  assert.deepEqual(original, image(["rrhrnxgrr"], colors));
  const doc = project([raster("layer")], [{ layer: "p" }], { p: original }, { width: 9 });
  const patch = captureCelPatch(doc, "p", rect(1, 0, 7, 1), original, last.pixels);
  const applied = new HistoryStack().execute(doc, patch);
  const undone = applied.history.undo(applied.doc);
  assert.deepEqual(undone.doc.celStore.get("p"), original);
  assert.equal(undone.history.undoDepth, 0);
  assert.deepEqual(undone.history.redo(undone.doc).doc.celStore.get("p"), last.pixels);
});

test("replacement uses the pressure footprint and honors empty masks, identical colors and persistent mode", () => {
  const library = changeToolBrush(readBrushLibrary(null), "shade", { shadeMode: "replace", shadeDirection: "darken",
    width: 3, pressure: "size", ramp: "#123456,#789abc" });
  const brush = readBrushLibrary(JSON.stringify(library)).tools.shade;
  assert.deepEqual(brush, library.tools.shade);
  assert.equal(validateBrushSettings("shade", brush).ok, true);
  const original = image(["rrrrr", "rrrrr", "rrrrr"]);
  const stroke = replacement(original, 5, {}, brush, red, green);
  const light = sample(1, 1, 0), firm = sample(3, 1, 1);
  stroke.append(light, [light]);
  assert.deepEqual(stroke.flush().pixels, image(["rrrrr", "rgrrr", "rrrrr"]));
  stroke.append(firm, [firm]);
  assert.deepEqual(stroke.flush().pixels, image(["rrggg", "rgggg", "rrggg"]));
  for (const inert of [replacement(original, 5, { selection: emptySelection() }, brush),
    replacement(original, 5, {}, brush, red, red)]) {
    inert.append(firm, [firm]);
    const result = inert.flush();
    assert.equal(result.dirty, null);
    assert.equal(result.pixels, original);
  }
});
