import test from "node:test";
import assert from "node:assert/strict";
import { mapViewportBounds, mapViewportTiles, needsMapViewport } from "./mapViewport.ts";
import { decodeProjectPacket, encodeProjectPacket } from "../bridge.ts";

function map() {
  const cells = new Uint32Array(256 * 256);
  cells[cells.length - 1] = 1;
  const pixels = new Uint8ClampedArray(64 * 64 * 4);
  pixels.set([31, 51, 71, 255], pixels.length - 4);
  return { format:"pixel-pen", version:1, name:"Large map", width:16384, height:16384, activeLayer:0, activeFrame:0,
    layers:[{ id:"map", kind:"tilemap", visible:true, parentId:null, opacity:100, blendMode:"normal", tilesetId:"set" }],
    frames:[{ id:"a", cels:{map:"grid"} }, { id:"b", cels:{} }], palette:[], paletteVariants:[],
    normalMap:{enabled:false, cels:{}}, tilesets:[{ id:"set", tileW:64, tileH:64, tiles:[{ index:1, celId:"stone" }] }],
    celStore:new Map(), tilemapStore:new Map([["grid", cells]]), tilePixelStore:new Map([["stone",pixels]]) };
}

test("large maps stay compressed until the requested viewport and correctly render its far edge", () => {
  const packet = encodeProjectPacket(map());
  assert.ok(packet.byteLength < 300 * 1024);
  const { doc } = decodeProjectPacket(packet);
  assert.equal(needsMapViewport({width:4096, height:4096}), false);
  assert.equal(needsMapViewport(doc), true);
  const bounds = mapViewportBounds(doc, 16384 * 2 - 513, 16384 * 2 - 257, 516, 260, 2);
  assert.deepEqual(bounds, {x:16127, y:16255, w:257, h:129});
  const tiles = [...mapViewportTiles(doc, 0, bounds)];
  assert.equal(tiles.length, 6);
  assert.ok(tiles.every(item => item.pixels.length <= 128*128*4));
  assert.equal(tiles.reduce((count, item) => count + item.w * item.h, 0), bounds.w * bounds.h);
  assert.deepEqual([...tiles.at(-1).pixels], [31,51,71,255]);
  assert.ok([...mapViewportTiles(doc, 1, bounds)].every(t => !t.pixels.some(Boolean)));
});

test("negative scroll bounce, zoomed-out edges and a cancelled render stay in bounds", () => {
  const doc = map();
  const area = mapViewportBounds(doc, -2, -7, 200, 160, .5);
  assert.deepEqual(area, {x:0, y:0, w:396, h:306});
  const tasks = mapViewportTiles(doc, 0, area);
  assert.equal(tasks.next().value.pixels.length, 128 * 128 * 4);
  tasks.return();
  assert.equal(tasks.next().done, true);
  assert.equal(mapViewportBounds(doc, 16385, 16384, 200, 160, 1).w, 0);
});

test("oversized effect padding is rejected before allocating a giant intermediate", () => {
  const doc = map();
  doc.layers[0].liveFx = Array.from({length:40}, () => ({kind:"dropShadow", enabled:true, opacity:100, offsetX:16, offsetY:16}));
  const area = {x:4000, y:4000, w:128, h:128};
  assert.throws(() => mapViewportTiles(doc, 0, area).next(), /预览上限/);
});
