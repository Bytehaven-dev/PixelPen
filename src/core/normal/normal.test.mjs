import assert from "node:assert/strict";
import test from "node:test";
import { FLAT_NORMAL_COLOR, normalBallPoint, normalBallRgb, normalRgbToHex } from "./encoding.ts";
import { createFlatNormalMap, generateNormalMap } from "./generator.ts";
import { renderPointLight } from "./lighting.ts";
import { image, rgba } from "../drawing/testSetup.mjs";

const unitNormal = (rgb) => rgb.slice(0, 3).map((value) => (value / 255) * 2 - 1);

const silhouette = [
  ".......",
  ".wwww..",
  ".wwwww.",
  ".waaww.",
  ".ww..w.",
  ".wwwww.",
  ".......",
];

test("all profiles have a flat center, opposite edge directions and unit-length RGB", () => {
  const side = 9;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  pixels[3] = 0;
  pixels[(4 * side + 4) * 4 + 3] = 127;
  const before = pixels.slice();
  for (const profile of ["smooth", "bevel", "pillow"]) {
    const normal = generateNormalMap(pixels, side, side, { profile, bevelWidth: 3, strength: 1.4 });
    assert.deepEqual(rgba(normal, 4 * side + 4), [128, 128, 255, 127]);
    assert.ok(rgba(normal, 4 * side)[0] < 128);
    assert.ok(rgba(normal, 4 * side + 8)[0] > 128);
    assert.ok(rgba(normal, 4)[1] > 128);
    assert.ok(rgba(normal, 8 * side + 4)[1] < 128);
    assert.deepEqual(rgba(normal, 0), [0, 0, 0, 0]);
    for (let i = 1; i < side * side; i++) {
      assert.ok(Math.abs(Math.hypot(...unitNormal(rgba(normal, i))) - 1) <= 0.02);
      assert.equal(normal[i * 4 + 3], pixels[i * 4 + 3]);
    }
  }
  assert.deepEqual(pixels, before);
});

test("the exact distance transform matches brute-force Euclidean distances at holes and canvas edges", () => {
  const height = silhouette.length;
  const width = silhouette[0].length;
  const source = image(silhouette, { a: [240, 220, 200, 23] });
  const bevelWidth = 4;
  const strength = 0.85;
  const actual = generateNormalMap(source, width, height, { profile: "bevel", bevelWidth, strength });

  const sampleHeight = (x, y) => {
    if (x < 0 || x >= width || y < 0 || y >= height || !source[(y * width + x) * 4 + 3]) return 0;
    let distance = Infinity;
    for (let sy = -1; sy <= height; sy++) {
      for (let sx = -1; sx <= width; sx++) {
        if (sx < 0 || sx >= width || sy < 0 || sy >= height || !source[(sy * width + sx) * 4 + 3]) {
          distance = Math.min(distance, Math.hypot(sx - x, sy - y));
        }
      }
    }
    return Math.fround(Math.min(bevelWidth, distance - 0.5) * strength);
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const alpha = source[i * 4 + 3];
      const expected = [0, 0, 0, alpha];
      if (alpha) {
        const vector = [(sampleHeight(x - 1, y) - sampleHeight(x + 1, y)) / 2,
          (sampleHeight(x, y + 1) - sampleHeight(x, y - 1)) / 2, 1];
        const length = Math.hypot(...vector);
        vector.forEach((value, index) => { expected[index] = Math.round((value / length * 0.5 + 0.5) * 255); });
      }
      assert.deepEqual(rgba(actual, i), expected);
    }
  }
});

test("flat maps retain alpha and a baked DirectX map flips only the Y tilt", () => {
  const source = image([".w.", ".a.", "..." ], { a: [90, 53, 2, 33] });
  assert.deepEqual(rgba(createFlatNormalMap(source, 3, 3), 4), [128, 128, 255, 33]);
  const openGl = generateNormalMap(source, 3, 3);
  const directX = generateNormalMap(source, 3, 3, { bevelWidth: 3, strength: 1, profile: "smooth", invertY: true });
  assert.equal(openGl[5] + directX[5], 255);
  assert.ok(openGl[5] > 128 && directX[5] < 128);
  for (let i = 0; i < source.length; i++) if (i % 4 !== 1) assert.equal(directX[i], openGl[i]);
  assert.deepEqual(generateNormalMap(new Uint8ClampedArray(4), 1, 1), new Uint8ClampedArray(4));
  assert.throws(() => generateNormalMap(source, 2, 3), RangeError);
});

test("normal ball output is flat at its center, directional at either rim and remains normalized when dragged beyond it", () => {
  assert.equal(normalRgbToHex(normalBallRgb(0, 0)), FLAT_NORMAL_COLOR);
  assert.equal(normalRgbToHex(normalBallRgb(1, 0)), "#FF8080");
  assert.ok(normalBallRgb(0, -0.8)[1] > 128);
  assert.ok(normalBallRgb(0, -0.8, true)[1] < 128);
  assert.ok(Math.abs(Math.hypot(...unitNormal(normalBallRgb(-2, 3))) - 1) <= 0.02);
  const point = normalBallPoint(normalRgbToHex(normalBallRgb(-0.5, 0.5, true)), true);
  assert.ok(Math.abs(point.x + 0.5) < 0.01 && Math.abs(point.y - 0.5) < 0.01);
});

test("a light centered above a flat normal is brighter than on edge normals facing away", () => {
  const diffuse = image(["aaa"], { a: [100, 100, 100, 173] });
  const normal = new Uint8ClampedArray([0, 128, 128, 255, 128, 128, 255, 255, 255, 128, 128, 255]);
  const light = { lx: 1.5, ly: 0.5, lz: 2, ambient: 0.2, specular: 0.25 };
  const result = renderPointLight(diffuse, normal, 3, 1, light);
  assert.deepEqual(rgba(result, 0), [20, 20, 20, 173]);
  assert.deepEqual(rgba(result, 2), [20, 20, 20, 173]);
  assert.ok(rgba(result, 1)[0] > 100);
  assert.equal(rgba(result, 1)[3], 173);
});

test("lighting preserves alpha, tint, ambient floor and missing normals, including an unaligned buffer", () => {
  const diffuse = new Uint8ClampedArray(9).subarray(1);
  diffuse.set([100, 100, 100, 173, 110, 130, 220, 0]);
  const normal = new Uint8ClampedArray([9, 15, 8, 0, 128, 128, 255, 255]);
  const light = { lx: 0.5, ly: 0.5, lz: 2, color: [255, 0, 128], ambient: 0.2, specular: 0 };
  const result = renderPointLight(diffuse, normal, 2, 1, light);
  assert.deepEqual(rgba(result, 0), [100, 20, 60, 173]);
  assert.deepEqual(rgba(result, 1), [0, 0, 0, 0]);
  assert.deepEqual(result, renderPointLight(diffuse, null, 2, 1, light));
  assert.throws(() => renderPointLight(diffuse, normal, 2, 1, { ...light, lz: -1 }), RangeError);
});

test("OpenGL and flipped DirectX inputs give equivalent lighting for the same canvas-space light", () => {
  const diffuse = image(["aaa", "aaa", "aaa"], { a: [120, 80, 42, 255] });
  const normal = generateNormalMap(diffuse, 3, 3);
  const flipped = generateNormalMap(diffuse, 3, 3, { bevelWidth: 3, strength: 1, profile: "smooth", invertY: true });
  const light = { lx: 1.5, ly: -1, lz: 1.2, ambient: 0.18, specular: 0.3 };
  const original = renderPointLight(diffuse, normal, 3, 3, light);
  assert.deepEqual(original, renderPointLight(diffuse, flipped, 3, 3, { ...light, invertY: true }));
  assert.ok(original[4] > original[7 * 4]);
});
