import test from "node:test";
import assert from "node:assert/strict";
import { reuseMacroResult } from "./macroResult.ts";
import { encodeProjectPacket, decodeProjectPacket } from "./bridge.ts";

function input() {
  const frames = ["a", "a", "b", "c"].map((id, idx) =>
    ({ id: "f" + idx, durationMs: 100, events: [], cels: { ink: id } }));
  return { format:"pixel-pen", version:1, width:8, height:8, name:"Demo", activeFrame:0, activeLayer:0,
    layers:[{ id:"ink", kind:"raster", liveFx:[] }], frames, tilesets:[], normalMap:{ enabled:false, cels:{} },
    metadata:{ framePivots:{}, boxes:[] }, palette:[], paletteVariants:[], tags:[], exportProfiles:[],
    celStore:new Map(["a", "b", "c"].map(id => [id, new Uint8ClampedArray(256).fill(255)])) };
}
const roundTrip = doc => decodeProjectPacket(encodeProjectPacket(doc)).doc;

test("an unchanged macro returns its exact input including optional omitted collections", () => {
  const before = input(), result = roundTrip(before);
  delete result.tilesets;
  delete result.layers[0].liveFx;
  delete result.metadata.framePivots;
  assert.equal(reuseMacroResult(before, result), before);
  assert.equal(reuseMacroResult(before, roundTrip(before)), before);
});

test("a single modified cel does not replace its linked neighbors or retain a whole IPC packet", () => {
  const before = input(), result = roundTrip(before);
  result.celStore.get("b")[4] = 1;
  const after = reuseMacroResult(before, result);
  assert.notEqual(after, before);
  assert.equal(after.frames, before.frames);
  assert.equal(after.layers, before.layers);
  assert.equal(after.celStore.get("a"), before.celStore.get("a"));
  assert.equal(after.celStore.get("c"), before.celStore.get("c"));
  assert.equal(after.celStore.get("b").buffer.byteLength, 256);
  assert.equal(after.celStore.get("b")[4], 1);
  assert.equal(before.celStore.get("b")[4], 255);
});

test("macro reductions, remapped links, material or metadata changes survive", () => {
  const before = input(), reduced = roundTrip(before);
  reduced.frames[2].cels.ink = "a";
  reduced.celStore.delete("b");
  const after = reuseMacroResult(before, reduced);
  assert.equal(after.frames[2].cels.ink, "a");
  assert.ok(!after.celStore.has("b"));
  assert.equal(after.celStore.get("c"), before.celStore.get("c"));
  const material = roundTrip(before);
  material.materialMaps.normalEnabled = true;
  material.normalMap.enabled = true;
  assert.ok(reuseMacroResult(before, material).normalMap.enabled);
  const note = roundTrip(before);
  note.frames[1].marker = "";
  assert.equal(reuseMacroResult(before, note).frames[1].marker, "");
});

test("typed tile stores compare by content while different indices are preserved", () => {
  const before = { ...input(), tilemapStore: new Map([["grid", Uint32Array.of(1, 2)]]),
    tilePixelStore: new Map([["tile", Uint8ClampedArray.of(1, 2, 3, 4)]]) };
  const result = structuredClone(before);
  assert.equal(reuseMacroResult(before, result), before);
  result.tilemapStore.get("grid")[0] = 2;
  const after = reuseMacroResult(before, result);
  assert.equal(after.tilemapStore.get("grid")[0], 2);
  assert.equal(after.tilePixelStore, before.tilePixelStore);
});
