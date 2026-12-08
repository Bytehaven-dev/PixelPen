import assert from "node:assert/strict";
import { test } from "node:test";
import { blue, image, red, rgba, transparent, white } from "../drawing/testSetup.mjs";
import { pixelate } from "./pixelate.ts";

test("Pixelate distinguishes center and area-dominant sampling without interpolating colors", () => {
  const source = image(["rrbrr"]);
  const palette = [red, blue];
  assert.deepEqual(pixelate(source, 5, 1, 1, 1, { palette, sampling: "center" }), image(["b"]));
  assert.deepEqual(pixelate(source, 5, 1, 1, 1, { palette, sampling: "dominant" }), image(["r"]));
  assert.deepEqual(pixelate(image(["rbb"]), 3, 1, 2, 1, { palette }), image(["rb"]));
  assert.deepEqual(pixelate(image(["rb"]), 2, 1, 1, 1, { palette }), image(["b"]));
  assert.deepEqual(pixelate(image(["rb"]), 2, 1, 4, 1, { palette }), image(["rrbb"]));
  assert.deepEqual(source, image(["rrbrr"]));
});

test("automatic palette extraction runs weighted median cut with exact requested target dimensions", () => {
  const source = image(["abcdabcd", "abcdabcd"], {
    a: [0, 0, 0, 255], b: [10, 10, 10, 255], c: [240, 240, 240, 255], d: [250, 250, 250, 255],
  });
  const expected = image(["llhhllhh", "llhhllhh"], { l: [5, 5, 5, 255], h: [245, 245, 245, 255] });
  assert.deepEqual(pixelate(source, 8, 2, 8, 2, { palette: [], colorCount: 2 }), expected);
  assert.deepEqual(pixelate(source, 8, 2, 8, 2, { colorCount: 2 }), expected);
  assert.equal(pixelate(source, 8, 2, 3, 1, { colorCount: 1 }).length, 12);
});

test("Bayer quantization mixes only target RGBA entries and leaves exact colors unchanged", () => {
  const black = [0, 0, 0, 255];
  const source = image(["mmmm", "mmmm", "mmmm", "mmmm"], { m: [128, 128, 128, 255] });
  const palette = ["#000000", white];
  const solid = pixelate(source, 4, 4, 4, 4, { palette });
  const mixed = pixelate(source, 4, 4, 4, 4, { palette, dither: "bayer4", ditherStrength: 1 });
  for (let i = 0; i < 16; i++) assert.deepEqual(rgba(solid, i), white);
  assert.equal(mixed.filter((channel, index) => index % 4 === 0 && channel === 0).length, 8);
  for (let i = 0; i < 16; i++) assert.deepEqual(rgba(mixed, i), mixed[i * 4] ? white : black);
  const exact = image(["kwkw", "wkwk"], { k: black });
  assert.deepEqual(pixelate(exact, 4, 2, 4, 2, { palette, dither: "bayer8", ditherStrength: 1 }), exact);
});

test("Pixelate keeps transparent coverage and quantizes semitransparency to exact RGBA swatches", () => {
  const source = image(["tsp"], { t: [15, 150, 10, 0], s: [250, 10, 10, 130], p: [10, 2, 250, 215] });
  const halfRed = [255, 0, 0, 128];
  const result = pixelate(source, 3, 1, 3, 1, { palette: [halfRed, blue] });
  assert.deepEqual(rgba(result, 0), transparent);
  assert.deepEqual(rgba(result, 1), halfRed);
  assert.deepEqual(rgba(result, 2), blue);
  assert.deepEqual(rgba(pixelate(source, 3, 1, 3, 1, { palette: ["#12345600", halfRed, blue] }), 0),
    [0x12, 0x34, 0x56, 0]);
  assert.deepEqual(pixelate(image([".r."]), 3, 1, 1, 1, { palette: [red] }), image(["."]));
  assert.throws(() => pixelate(source, 4, 1, 1, 1), RangeError);
});
