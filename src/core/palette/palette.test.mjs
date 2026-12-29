import assert from "node:assert/strict";
import { test } from "node:test";
import "../drawing/testSetup.mjs";
import { pixels, project, raster, values } from "../layers/projectFixture.mjs";

const {
  createPaletteStrip, parseGpl, parseHex, parsePal, parsePaletteStrip, serializeGpl, serializeHex, serializePal,
} = await import("./formats.ts");
const {
  addPaletteColor, extractPalette, extractPaletteFromPixels, liveRecolor, removePaletteColor,
  removeUnusedColors, reorderPaletteColor, setPaletteColor, sortPalette,
} = await import("./ops.ts");
const { buildPaletteSwap, generateShaderLut, removePaletteVariant, upsertPaletteVariant } = await import("./swap.ts");
const { PALETTE_PRESETS } = await import("./presets.ts");
const { generateHueShiftedRamp } = await import("./harmony.ts");
const { pushRecentColor } = await import("./recent.ts");
const { HistoryStack } = await import("../history.ts");

test("color ramps tint shadows cool and highlights warm while preserving alpha", () => {
  const ramp = generateHueShiftedRamp("#80808080");
  const channels = ramp.map((hex) => [...Buffer.from(hex.slice(1), "hex")]);
  assert.equal(channels.length, 7);
  assert.deepEqual(channels[3], [128, 128, 128, 128]);
  assert.ok(channels.slice(0, 3).every(([r, , b, a]) => b > r && b < 128 && a === 128));
  assert.ok(channels.slice(4).every(([r, , b, a]) => r > b && b > 128 && a === 128));
  assert.deepEqual(generateHueShiftedRamp(" 123456 ", 0), ["#123456"]);
  assert.deepEqual(generateHueShiftedRamp("ffffff", 1).at(-1), "#FFFFFF");
  assert.ok(generateHueShiftedRamp("808080", 2, 0).every((hex) => /^#(..)\1\1$/.test(hex)));
});

test("recent colors deduplicate equivalent RGBA hex and retain most-recent order", () => {
  const original = ["#AA1122FF", "#123456", "123456", "#FFFFFF", "#12345680"];
  assert.deepEqual(pushRecentColor(original, " aa1122 ", 3), ["#AA1122", "#123456", "#FFFFFF"]);
  assert.deepEqual(pushRecentColor(original, "#12345680").slice(0, 3), ["#12345680", "#AA1122", "#123456"]);
  assert.deepEqual(pushRecentColor(original, "#FFFFFF", 0), []);
  assert.equal(original.length, 5);
});

test("GPL round-trip keeps color order, name and column count", () => {
  const palette = { name: "夜间", columns: 4, colors: ["#017FFF", "#0A141E", "#FFFFFF"] };
  assert.deepEqual(parseGpl(serializeGpl(palette)), palette);
  assert.deepEqual(parseGpl("\uFEFFGIMP Palette\r\n# comment\r\n10 20\t30 a label\r\n"), { colors: ["#0A141E"] });
  assert.throws(() => parseGpl("GIMP Palette\n256 10 20"), /无效/);
  assert.throws(() => serializeGpl({ colors: ["#00112280"] }), /不透明/);
});

test("Lospec HEX round-trip keeps alpha and accepts line endings and a leading hash", () => {
  const colors = ["#000000", "#ABCDEF80", "#12AB3400", "#FFFFFF"];
  assert.deepEqual(parseHex(serializeHex(colors)), colors);
  assert.deepEqual(parseHex("\uFEFF# comment\r\n#abcdef80\r\nffffffFF\r\n"), ["#ABCDEF80", "#FFFFFF"]);
  assert.throws(() => parseHex("ABCDEFGH"), /无效/);
});

test("JASC-PAL round-trip validates color count and version", () => {
  const colors = ["#010203", "#ABCDEF", "#FFFFFF", "#000000"];
  assert.deepEqual(parsePal(serializePal(colors)), colors);
  assert.throws(() => parsePal("JASC-PAL\n0100\n2\n1 2 3\n"), /数量/);
  assert.throws(() => parsePal("JASC-PAL\n0200\n2\n1 2 3\n"), /0100/);
  assert.throws(() => serializePal(["#FFEECC00"]), /不透明/);
});

test("RGBA strip round-trips both orientations and the palette library has seven presets", () => {
  const colors = ["#000001", "#12345680", "#345678", "#01234500"];
  assert.deepEqual(parsePaletteStrip(createPaletteStrip(colors, "row")), colors);
  assert.deepEqual(parsePaletteStrip(createPaletteStrip(colors, "column")), colors);
  assert.throws(() => parsePaletteStrip({ width: 2, height: 2, pixels: new Uint8ClampedArray(16) }), RangeError);
  assert.deepEqual(PALETTE_PRESETS.map(({ colors }) => new Set(colors).size), [24, 32, 16, 16, 32, 4, 64]);
});

test("swatch edit operations rebase skin slots and remove only unused art colors", () => {
  const a = project([raster("r")], [{ r: "a" }], { a: [255, 0, 0, 255] }, {
    palette: ["#0000FF", "#FF0000", "#FFFFFF"],
    paletteVariants: [{ id: "v", name: "V", colors: ["#000033", "#FF3344"] }],
  });
  const b = addPaletteColor(a, "#00ff00", 1);
  const c = reorderPaletteColor(b, 2, 0);
  assert.deepEqual(c.palette, ["#FF0000", "#0000FF", "#00FF00", "#FFFFFF"]);
  assert.deepEqual(c.paletteVariants[0].colors, ["#FF3344", "#000033", "#00FF00", "#FFFFFF"]);
  assert.deepEqual(removePaletteColor(c, 1).palette, ["#FF0000", "#00FF00", "#FFFFFF"]);
  assert.deepEqual(sortPalette(c, "hue").palette, ["#FF0000", "#00FF00", "#0000FF", "#FFFFFF"]);
  assert.deepEqual(sortPalette(c, "luminance").palette, ["#0000FF", "#FF0000", "#00FF00", "#FFFFFF"]);
  const retained = removeUnusedColors(c);
  assert.deepEqual(retained.palette, ["#FF0000"]);
  assert.deepEqual(retained.paletteVariants[0].colors, ["#FF3344"]);
  assert.equal(setPaletteColor(retained, 0, "#531255").palette[0], "#531255");
});

test("palette extraction scans frames or unique project cels and quantizes by weighted median cut", () => {
  const doc = project([raster("show"), raster("hide", { visible: false })], [
    { show: "red", hide: "blue" }, { show: "red" },
  ], { red: [255, 0, 0, 255], blue: [0, 0, 255, 255] });
  assert.deepEqual(extractPalette(doc), ["#FF0000"]);
  assert.deepEqual(extractPalette(doc, { source: "project" }), ["#FF0000", "#0000FF"]);
  assert.deepEqual(extractPalette(doc, { source: "project", maxColors: 1 }), ["#800080"]);
  assert.deepEqual(extractPaletteFromPixels([
    pixels(255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 17, 13, 10, 0),
  ], 1), ["#AA0055"]);
  const noise = new Uint8ClampedArray(65537 * 4);
  for (let i = 0; i < 65537; i++) noise.set([i & 255, (i >> 8) & 255, i >> 16, 255], i * 4);
  assert.equal(extractPaletteFromPixels([noise], 8).length, 8);
});

test("live recolor is one undo step and preserves links across frames", () => {
  const doc = project([raster("foreground"), raster("other")], [
    { foreground: "one", other: "two" }, { foreground: "one" },
  ], { one: [12, 34, 56, 255], two: [12, 34, 56, 255] }, { palette: ["#0C2238"] });
  const patch = liveRecolor(doc, 0, "#44556680", { kind: "cel", layerId: "foreground", frameIndex: 0 });
  assert.ok(patch);
  assert.equal(patch.after.celStore.size, 1);
  const { doc: edited, history } = new HistoryStack().execute(doc, patch);
  assert.deepEqual(edited.palette, ["#44556680"]);
  assert.deepEqual(values(edited.celStore.get("one")), [68, 85, 102, 128]);
  assert.equal(edited.frames[1].cels.foreground, "one");
  assert.equal(edited.celStore.get("two"), doc.celStore.get("two"));
  const undo = history.undo(edited);
  assert.deepEqual(undo.doc, doc);
  assert.deepEqual(undo.history.redo(undo.doc).doc, edited);
});

test("LUT encodes indices, coverage and alpha-changing variants with a zero-based row", () => {
  const palette = ["#FF000080", "#000000", "#FF000080"];
  const skin = { id: "ice", name: "Ice", colors: ["#01020340", "#0000FF", "#00FF00"] };
  const second = { id: "gold", name: "Gold", colors: ["#FEDCBA00"] };
  const doc = project([raster("base")], [{}], {}, { palette });
  const variants = [skin, second];
  const indexImage = { width: 3, height: 1, pixels: pixels(255, 0, 0, 128, 0, 0, 0, 255, 9, 8, 7, 0) };
  const result = generateShaderLut(indexImage, palette, variants);
  assert.deepEqual(result.rows, [null, "ice", "gold"]);
  assert.deepEqual(values(result.indexImage.pixels), [0, 0, 0, 128, 1, 0, 0, 255, 0, 0, 0, 0]);
  assert.deepEqual([result.lutImage.width, result.lutImage.height], [3, 3]);
  assert.deepEqual(values(result.lutImage.pixels.slice(12, 20)), [1, 2, 3, 64, 0, 0, 255, 255]);
  assert.deepEqual(values(result.lutImage.pixels.slice(24, 32)), [254, 220, 186, 0, 0, 0, 0, 255]);
  assert.equal(buildPaletteSwap(palette, skin).get(0xFF000080), 0x01020340);
  assert.equal(values(indexImage.pixels)[8], 9);
  assert.throws(() => generateShaderLut(indexImage, ["#000000"], []), /不在主调色板/);
  const long = Array.from({ length: 256 }, (_, i) => `#${i.toString(16).padStart(2, "0")}0000`);
  const edge = generateShaderLut({ width: 1, height: 1, pixels: pixels(255, 0, 0, 255) }, long);
  assert.deepEqual(values(edge.indexImage.pixels), [255, 0, 0, 255]);
  assert.throws(() => generateShaderLut(indexImage, [...long, "#FFFFFF"]), /256/);
  assert.ok(result.godotShader.includes("canvas_item"));
  assert.ok(result.unityShader.includes("Universal2D"));
  const edited = upsertPaletteVariant(doc, { id: "fresh", name: "New", colors: ["#010203"] });
  assert.equal(edited.paletteVariants.at(-1).colors.length, doc.palette.length);
  assert.deepEqual(removePaletteVariant(edited, "fresh").paletteVariants, doc.paletteVariants);
});
