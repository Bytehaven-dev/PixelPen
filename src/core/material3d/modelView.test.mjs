import { test } from "node:test";
import assert from "node:assert/strict";
import { ClampToEdgeWrapping, Mesh, NearestFilter, Raycaster, RepeatWrapping, SRGBColorSpace, Vector3 } from "three";
import { modelPrimitive, setModelUV, editModelFace, applyModelEdit, modelRepeats, gridCell } from "./modelGeometry.ts";
import { geometryGLB, loadModelGLB } from "./modelGlb.ts";
import { modelPicker, modelPixel, modelPixelFaces, modelStroke } from "./modelPaint.ts";
import { atlasMipmaps, modelMaterial, modelPreview } from "./modelRenderer.ts";

const grid = { width: 64, height: 64, tileSize: 32, atlas: true };
const box = () => {
  const model = modelPrimitive("box");
  setModelUV(model, grid, 0, { x: 1, y: 1 });
  return model;
};

function fixture(change = () => {}) {
  const data = new Float32Array([0,0,0, 1,0,0, 0,1,0, 0,0, 1,0, 0,1]);
  const json = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [3,0,0] }],
    buffers: [{ byteLength: data.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0,0,0], max: [1,1,0] },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 } }] }],
  };
  change(json);
  const text = new TextEncoder().encode(JSON.stringify(json));
  const length = (text.length+3)&~3;
  const out = new Uint8Array(28 + length + data.byteLength);
  new Uint32Array(out.buffer, 0, 5).set([0x46546c67, 2, out.length, length, 0x4e4f534a]);
  out.fill(32,20,20+length); out.set(text, 20);
  new Uint32Array(out.buffer,20+length,2).set([data.byteLength,0x004e4942]);
  out.set(new Uint8Array(data.buffer), 28+length);
  return out.buffer;
}

test("surface: 2 m × 64 px/m gives four 32 px tiles; the unit UVs stay recoverable", () => {
  const model = modelPrimitive("plane");
  const repeats = modelRepeats(2,64,32,32);
  assert.deepEqual(repeats, { x: 4, y: 4 });
  setModelUV(model, { ...grid, atlas: false }, 0, repeats);
  assert.equal(Math.max(...model.geometry.attributes.uv.array), 4);
  assert.equal(Math.max(...model.sourceUV), 1);
  assert.equal(model.faces.length, 1);
  assert.equal(modelPrimitive("corner").faces.length, 2);
  assert.equal(modelPrimitive("sphere").geometry.attributes.uv.count > 100, true);
});

test("pick: nearest visible triangle matches Three and reads UV edits without rebuilding the spatial tree", () => {
  const cube = box(), hit = modelPicker(cube);
  const ray = new Raycaster(new Vector3(0.1,0.25,3),new Vector3(0,0,-1));
  const front = hit(ray.ray);
  assert.ok(front.u < 0.5 && front.v < 0.5);
  applyModelEdit(cube,editModelFace(cube,front.face,grid,3,"assign"));
  assert.ok(hit(ray.ray).u > 0.5 && hit(ray.ray).v > 0.5);
  assert.equal(hit(ray.ray,2.1),null);
  const sphere = modelPrimitive("sphere"), mesh = new Mesh(sphere.geometry), pick = modelPicker(sphere);
  for (let i = 0; i < 90; i++) {
    ray.ray.origin.set((i-44)*0.023, Math.sin(i)*0.45, 3);
    const actual = pick(ray.ray), expected = ray.intersectObject(mesh,false)[0];
    if (!expected) assert.equal(actual,null);
    else {
      assert.ok(Math.abs(expected.uv.x-actual.u) < 1e-5);
      assert.ok(Math.abs(expected.uv.y-actual.v) < 1e-5);
    }
  }
});

test("atlas: row-major cells, isolated coplanar edits, rotation, reflection and exact undo", () => {
  const model = box();
  assert.equal(model.faces.length, 6);
  assert.deepEqual(model.faces.map(f => f.length), [2,2,2,2,2,2]);
  assert.deepEqual(gridCell(grid,2), { x:0, y:32, size:32 });
  assert.equal(gridCell(grid,4), null);
  const uv = model.geometry.attributes.uv.array, original = uv.slice(), xyz = model.geometry.attributes.position.array.slice();
  const history = [];
  function apply(kind) {
    const edit = editModelFace(model, 2, grid, 3, kind);
    applyModelEdit(model, edit);
    history.push(edit);
  }
  apply("assign");
  for (let i = 0; i < uv.length; i++) assert.equal(uv[i], original[i] + (model.faceOf[Math.floor(i/6)] === 2 ? 0.5 : 0));
  const mapped = uv.slice();
  for (let i=0; i<uv.length; i+=2) {
    const { x,y } = modelPixel({ u: uv[i], v: uv[i+1] },grid);
    assert.equal(x >= 32 && y >= 32, model.faceOf[i/6|0] === 2);
  }
  for (let i = 0; i < 4; i++) apply("rotate");
  assert.deepEqual(uv, mapped);
  apply("mirrorX"); assert.notDeepEqual(uv, mapped);
  apply("mirrorX"); assert.deepEqual(uv, mapped);
  apply("mirrorY"); apply("mirrorY"); assert.deepEqual(uv, mapped);
  for (const edit of history.reverse()) applyModelEdit(model, edit, true);
  assert.deepEqual(uv, original);
  assert.deepEqual(model.geometry.attributes.position.array, xyz);
});

test("paint: an isolated face writes only visible pixels, the last shared pixel blocks the entire stroke", () => {
  const model = box();
  applyModelEdit(model, editModelFace(model, 3, grid, 1, "assign"));
  const find = modelPixelFaces(model, grid);
  assert.deepEqual([...find({ x: 32, y: 5 })], [3]);
  assert.equal(find({ x: 31, y: 5 }).size, 5);
  const stroke = modelStroke(grid, find, false);
  stroke.sample({ face: 3, u: 0.55, v: 0.1 });
  stroke.sample({ face: 3, u: 0.75, v: 0.1 });
  assert.deepEqual(stroke.finish(), Array.from({ length: 14 }, (_, i) => ({ x: 35+i, y: 6 })));
  stroke.sample({ face: 0, u: 0.1, v: 0.1 });
  assert.equal(stroke.shared.size, 4);
  assert.deepEqual(stroke.finish(), []);
  const approved = modelStroke(grid, find, true);
  approved.sample({ face: 0, u: 0.1, v: 0.1 });
  assert.deepEqual(approved.finish(), [{ x: 6, y: 6 }]);
});

test("paint: no interpolation across UV islands or hidden gaps; wrap only across a repeated border", () => {
  const model = box();
  applyModelEdit(model, editModelFace(model, 0, grid, 1, "assign"));
  applyModelEdit(model, editModelFace(model, 1, grid, 2, "assign"));
  const stroke = modelStroke(grid, modelPixelFaces(model, grid), false);
  stroke.sample({ face: 0, u: 0.99, v: 0.01 });
  stroke.sample({ face: 1, u: 0.01, v: 0.99 });
  stroke.sample(null);
  stroke.sample({ face: 1, u: 0.45, v: 0.6 });
  assert.deepEqual(stroke.finish(), [{ x:63, y:0 }, { x:0,y:63 }, { x:28,y:38 }]);
  const surface = { ...grid, atlas: false };
  const paint = modelStroke(surface, modelPixelFaces(modelPrimitive("plane"), surface), false);
  paint.sample({ face:0, u:0.98, v:0 });
  paint.sample({ face:0, u:1.02, v:0 });
  assert.deepEqual(paint.finish().map(p => p.x), [62,63,0,1]);
  assert.equal(modelPixel({ u:-0.01,v:1 }, surface).x,63);
});

test("GLB: validates static scene and UV0 before loading; no external or embedded URI resolution", async () => {
  const loaded = await loadModelGLB(fixture(), "valid.glb");
  assert.equal(loaded.faces.length, 1);
  assert.deepEqual([...loaded.geometry.attributes.position.array], [3,0,0, 4,0,0, 3,1,0]);
  assert.deepEqual([...loaded.sourceUV], [0,0,1,0,0,1]);
  const mirrored = await loadModelGLB(fixture(json => { json.nodes[0].scale = [-1,1,1]; }), "mirror.glb");
  assert.equal(mirrored.geometry.attributes.normal.getZ(0), 1);
  assert.throws(() => geometryGLB(fixture(j => { delete j.meshes[0].primitives[0].attributes.TEXCOORD_0; })), /UV0/);
  assert.throws(() => geometryGLB(fixture(j => { j.images = [{ uri: "https:\u002f\u002fexample.invalid/tex.png" }]; })), /External/);
  assert.throws(() => geometryGLB(fixture(j => { j.buffers[0].uri = "file:other.bin"; })), /External/);
  assert.throws(() => geometryGLB(fixture(j => { j.images = [{ uri: "data:image/png;base64," }]; })), /External/);
  assert.throws(() => geometryGLB(fixture(j => { j.animations = [{}]; })), /static/);
  assert.throws(() => geometryGLB(fixture(j => { j.nodes[0].children = [0]; })), /Invalid/);
  assert.throws(() => geometryGLB(fixture(j => { j.accessors[0].count = 500000000; })), /100,000/);
  assert.throws(() => geometryGLB(fixture().slice(0,-4)), /Invalid/);
});

test("GLB: instanced mirrored portions sharing one UV highlight both faces, including subtexel edges", async () => {
  const loaded = await loadModelGLB(fixture(json => {
    json.nodes.push({ mesh: 0, scale: [-1,1,1] }); json.scenes[0].nodes.push(1);
  }), "doors.glb");
  assert.equal(loaded.faces.length, 2);
  const find = modelPixelFaces(loaded, grid);
  assert.equal(find({x:0, y:63}).size, 2);
  assert.equal(find({x:1, y:63}).size, 0);
  assert.equal(find({x:10, y:10}).size, 2);
});

test("inspection reuses raw data, isolates lit overrides and never changes the original export maps", () => {
  const plane = rgba => new Uint8ClampedArray(Array(8).fill(rgba).flat());
  const maps = { width: 4, height: 2, base: plane([23,32,41,123]), normal: plane([133,105,253,255]),
    orm: plane([15,27,81,255]), emission: plane([66,80,92,255]) };
  const original = structuredClone(maps);
  const view = modelPreview(maps, 2, "mipmap");
  const lit = view.inspect("lit"), normal = lit.normalMap, orm = lit.roughnessMap;
  const raw = view.inspect("normal");
  assert.equal(raw.isShaderMaterial, true);
  assert.equal(raw.uniforms.channelMap.value, normal);
  assert.equal(raw.uniforms.component.value, -1);
  assert.equal(normal.mipmaps.length, 2);
  for (const [index, key] of ["ao", "roughness", "metallic"].entries()) {
    assert.equal(view.inspect(key), raw);
    assert.equal(raw.uniforms.channelMap.value, orm);
    assert.equal(raw.uniforms.component.value, index);
  }
  assert.equal(view.inspect("noNormal").normalMap, null);
  assert.equal(lit.roughnessMap, orm);
  assert.equal(view.inspect("fixedRoughness").normalMap, normal);
  assert.equal(lit.roughnessMap, null);
  assert.equal(lit.roughness, 0.5);
  assert.equal(lit.metalnessMap, orm);
  assert.equal(lit.aoMap, orm);
  const output = modelMaterial(maps, 2, "mipmap");
  assert.equal(output.material.roughness, 1);
  assert.equal(output.material.transparent, true);
  assert.deepEqual([...output.material.roughnessMap.image.data], [...original.orm]);
  assert.deepEqual([...output.material.normalMap.image.data], [...original.normal]);
  assert.equal(view.inspect("lit").roughnessMap, orm);
  assert.equal(lit.roughness, 1);
  assert.equal(lit.normalMap, normal);
  assert.deepEqual(maps, original);
  view.dispose(); output.dispose();
});

test("render: cell-safe mipmaps stop at one texel per cell, PBR maps preserve channel and colour-space contracts", () => {
  const data = new Uint8Array(8*4*4);
  for (let i = 0; i < 32; i++) data.set(i%8 < 4 ? [255,0,0,255] : [0,0,255,255], i*4);
  const levels = atlasMipmaps(data, 8, 4, 4, true);
  assert.deepEqual(levels.map(l => [l.width,l.height]), [[8,4],[4,2],[2,1]]);
  assert.deepEqual([...levels[2].data], [255,0,0,255,0,0,255,255]);
  const pixels = new Uint8ClampedArray(data.buffer);
  const maps = { width:8,height:4,base:pixels,orm:pixels,emission:pixels,normal:pixels };
  const atlas = modelMaterial(maps,4,"mipmap"), surface = modelMaterial(maps,0,"mipmap");
  assert.equal(atlas.material.map.wrapS, ClampToEdgeWrapping);
  assert.equal(atlas.material.map.minFilter, NearestFilter);
  assert.equal(surface.material.map.wrapS, RepeatWrapping);
  assert.equal(surface.material.map.generateMipmaps, true);
  assert.equal(surface.material.map.colorSpace, SRGBColorSpace);
  assert.equal(surface.material.emissiveMap.colorSpace, SRGBColorSpace);
  assert.equal(surface.material.normalScale.y, -1);
  assert.equal(surface.material.aoMap, surface.material.roughnessMap);
  assert.equal(surface.material.metalnessMap, surface.material.roughnessMap);
  assert.notEqual(surface.material.normalMap.colorSpace, SRGBColorSpace);
  atlas.dispose(); surface.dispose();
});
