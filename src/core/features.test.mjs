import test from "node:test";
import assert from "node:assert/strict";
import { buildAtlasPreview } from "./atlasPreview.ts";
import { defaultLintRules, lintDocument } from "./lint.ts";
import { detectSheetGridRects, detectSmartSheetRects, sliceSheetToDocument } from "./sheetSlicer.ts";
import { createCenterGuides, snapBoxToGuides, snapValueToGuides } from "./guides.ts";
import { resolveRightClickAction } from "./settings.ts";
import { computeSplashDockTransform, computeSpotlightRect, computeTourPopoverPosition, ONBOARDING_STEPS } from "./onboarding.ts";
import { applyDropShadow } from "./fx/dropShadow.ts";
import { quantizeToPalette } from "./fx/quantize.ts";
import { countPaletteColorPixels, liveRecolor, recolorPixelsPreview } from "./palette/ops.ts";
import { applyCommand } from "./history.ts";
import { computeFrameDiff } from "./timeline/frameDiff.ts";
import { deleteFrames, duplicateFrames, reverseFrameSelection, scaleFrameDurations, tweenLayerPosition, alignFramesToGround } from "./timeline/ops.ts";
import { isContiguousFrames, selectFrameIndices, sortedSelectedFrames } from "./timeline/selection.ts";
import { generateHueShiftRamp } from "./palette/hueShift.ts";
import { shearPixels } from "./selection/shear.ts";
import { rasterizeIsoCube, snapIsoOrAxisEndpoint } from "./drawing/isoGrid.ts";
import { buildBmfontAtlas, renderBmfontSample } from "./bmfont.ts";
import { defaultMetadata, defaultTileConfig, materialMapsFromNormalMap, PROJECT_FORMAT, PROJECT_VERSION } from "./types.ts";

function makeDoc(width = 8, height = 8, frameColors = [[255, 0, 0, 255]]) {
  const normalMap = { enabled: false, cels: {} };
  const celStore = new Map();
  const frames = frameColors.map((rgba, idx) => {
    const celId = `cel_${idx}`;
    const buf = new Uint8ClampedArray(width * height * 4);
    if (rgba) {
      // Paint a 2x2 square at (2, 2)
      for (let y = 2; y < 4; y++) {
        for (let x = 2; x < 4; x++) {
          const o = (y * width + x) * 4;
          buf[o] = rgba[0];
          buf[o + 1] = rgba[1];
          buf[o + 2] = rgba[2];
          buf[o + 3] = rgba[3];
        }
      }
      celStore.set(celId, buf);
    }
    return {
      id: `frm_${idx}`,
      durationMs: 100,
      cels: rgba ? { lyr_0: celId } : {},
      events: [],
    };
  });
  return {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    name: "TestSprite",
    width,
    height,
    fps: 10,
    activeFrame: 0,
    activeLayer: 0,
    layers: [{
      id: "lyr_0",
      name: "Layer 1",
      kind: "raster",
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: "normal",
      alphaLock: false,
      clippingMask: false,
      parentId: null,
      collapsed: false,
    }],
    frames,
    celStore,
    tilemapStore: new Map(),
    tilePixelStore: new Map(),
    palette: ["#FF0000", "#00FF00", "#0000FF", "#FFFFFF", "#000000"],
    paletteVariants: [],
    tags: [],
    tilesets: [],
    metadata: defaultMetadata(),
    tileConfig: defaultTileConfig(),
    normalMap,
    materialMaps: materialMapsFromNormalMap(normalMap),
    exportProfiles: [],
  };
}

test("buildAtlasPreview handles trim, deduplication, POT/square, and layout modes", () => {
  const doc = makeDoc(8, 8, [
    [255, 0, 0, 255],
    [255, 0, 0, 255], // exact duplicate of frame 0
    [0, 255, 0, 255],
  ]);

  const packed = buildAtlasPreview(doc, {
    layout: "packed",
    trim: true,
    padding: 1,
    extrude: 0,
    dedup: true,
    pot: true,
    square: false,
    layerSplit: "merged",
    scale: 1,
  });
  assert.equal(packed.totalFrames, 3);
  assert.equal(packed.uniqueSlots, 2);
  assert.equal(packed.deduplicatedCount, 1);
  assert.equal(packed.width & (packed.width - 1), 0); // power of two
  assert.equal(packed.height & (packed.height - 1), 0);
  assert.equal(packed.vramBytes, packed.width * packed.height * 4);
  assert.ok(packed.occupancyPct > 0 && packed.occupancyPct <= 100);

  const stripH = buildAtlasPreview(doc, {
    layout: "stripH",
    trim: false,
    padding: 0,
    extrude: 0,
    dedup: false,
    pot: false,
    square: false,
    layerSplit: "merged",
    scale: 2,
  });
  assert.equal(stripH.width, 8 * 2 * 3);
  assert.equal(stripH.height, 8 * 2);
  assert.equal(stripH.uniqueSlots, 3);
});

test("lintDocument flags canvas side, required tags, palette purity, OOB hitboxes, and sync freshness", () => {
  const doc = makeDoc(16, 16, [[123, 45, 67, 255]]); // off-palette color
  doc.metadata = {
    ...doc.metadata,
    boxes: [{
      id: "box_1",
      name: "hit",
      kind: "hitbox",
      rect: { x: 14, y: 0, w: 6, h: 4 }, // exceeds x=16
      fromFrame: 0,
      toFrame: 0,
      color: "#ff0000",
    }],
  };
  const rules = {
    ...defaultLintRules(),
    maxCanvasSide: 8,
    requiredTags: ["idle"],
    enforcePaletteOnly: true,
    forbidOutOfBoundsHitbox: true,
    requireFreshSync: true,
  };
  const findings = lintDocument(doc, rules, "hero.pxp", false);
  const codes = new Set(findings.violations.map((v) => v.rule));
  assert.ok(codes.has("maxCanvasSide"));
  assert.ok(codes.has("requiredTags"));
  assert.ok(codes.has("enforcePaletteOnly"));
  assert.ok(codes.has("forbidOutOfBoundsHitbox"));
  assert.ok(codes.has("requireFreshSync"));
});

test("lintDocument enforces visible color budget, isolated pixels, pivot and socket frame bounds", () => {
  const doc = makeDoc(4, 4, [[255, 0, 0, 255]]);
  const pixels = doc.celStore.get("cel_0");
  pixels.set([0, 255, 0, 255], 0); // (0,0) isolated green
  pixels.set([0, 0, 255, 255], 3 * 4 * 4); // (0,3) isolated blue
  doc.metadata = {
    ...doc.metadata,
    pivot: { x: 9, y: -1, normalized: false },
    framePivots: { 0: { x: 1.5, y: 0.5, normalized: true } },
    sockets: [{ id: "hand", name: "Hand", keyframes: { 0: { x: 1, y: 1, angle: 0 }, 4: { x: 1, y: 1, angle: 0 } } }],
  };
  const rules = {
    ...defaultLintRules(), maxUniqueColors: 2, maxIsolatedPixels: 1,
    pivotInBounds: true, socketFrameBounds: true,
  };
  const violations = lintDocument(doc, rules, "hero.pxp").violations;
  const byRule = (rule) => violations.filter((v) => v.rule === rule);
  assert.equal(byRule("maxUniqueColors").length, 1);
  assert.equal(byRule("maxUniqueColors")[0].actual, 3);
  assert.equal(byRule("maxIsolatedPixels").length, 1);
  assert.equal(byRule("maxIsolatedPixels")[0].actual, 2);
  const pivots = byRule("pivotInBounds");
  assert.equal(pivots.length, 2);
  assert.deepEqual(pivots[0].suggestedOp, { op: "setPivot", x: 4, y: 0, normalized: false });
  assert.deepEqual(pivots[1].suggestedOp, { op: "setPivot", x: 1, y: 0.5, normalized: true, frame: 0 });
  const sockets = byRule("socketFrameBounds");
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].socketId, "hand");
  assert.equal(sockets[0].frame, 4);
});

test("sheetSlicer detects grid cells, smart islands, and creates multi-frame documents", () => {
  // 16x8 sheet with two 8x8 sprites (each with a 2x2 block inside)
  const w = 16, h = 8;
  const pixels = new Uint8ClampedArray(w * h * 4);
  const put = (x, y, r, g, b) => {
    const o = (y * w + x) * 4;
    pixels[o] = r; pixels[o + 1] = g; pixels[o + 2] = b; pixels[o + 3] = 255;
  };
  put(1, 1, 255, 0, 0); put(2, 1, 255, 0, 0); put(1, 2, 255, 0, 0); put(2, 2, 255, 0, 0);
  put(10, 3, 0, 255, 0); put(11, 3, 0, 255, 0);

  const gridRects = detectSheetGridRects(pixels, w, h, {
    cellW: 8, cellH: 8, offsetX: 0, offsetY: 0, spacingX: 0, spacingY: 0, skipEmpty: true,
  });
  assert.equal(gridRects.length, 2);

  const smartRects = detectSmartSheetRects(pixels, w, h);
  assert.equal(smartRects.length, 2);
  assert.equal(smartRects[0].x, 1);
  assert.equal(smartRects[0].w, 2);
  assert.equal(smartRects[1].x, 10);
  assert.equal(smartRects[1].w, 2);

  const slicedDoc = sliceSheetToDocument("HeroSheet", pixels, w, h, gridRects, 12);
  assert.equal(slicedDoc.width, 8);
  assert.equal(slicedDoc.height, 8);
  assert.equal(slicedDoc.frames.length, 2);
  assert.equal(slicedDoc.fps, 12);
});

test("ruler guides snap values, box edges, and create center crosshairs", () => {
  const guides = createCenterGuides(32, 24);
  assert.equal(guides.length, 2);
  assert.equal(guides[0].axis, "x");
  assert.equal(guides[0].pos, 16);
  assert.equal(guides[1].axis, "y");
  assert.equal(guides[1].pos, 12);

  assert.equal(snapValueToGuides(15, guides, "x", 1), 16);
  assert.equal(snapValueToGuides(13, guides, "x", 1), 13);
  // Box [11..15] has trailing edge at 15 -> snaps trailing edge to 16 => pos = 12
  assert.equal(snapBoxToGuides(11, 4, guides, "x", 1), 12);
});

test("resolveRightClickAction normalizes valid values and falls back to bg", () => {
  assert.equal(resolveRightClickAction("eraser"), "eraser");
  assert.equal(resolveRightClickAction("picker"), "picker");
  assert.equal(resolveRightClickAction("bg"), "bg");
  assert.equal(resolveRightClickAction("unknown"), "bg");
  assert.equal(resolveRightClickAction(undefined), "bg");
});

test("applyDropShadow places crisp shadow behind opaque pixels without overwriting foreground", () => {
  const w = 6, h = 6;
  const src = new Uint8ClampedArray(w * h * 4);
  const put = (x, y) => {
    const o = (y * w + x) * 4;
    src[o] = 255; src[o + 1] = 255; src[o + 2] = 255; src[o + 3] = 255;
  };
  put(2, 2);
  const res = applyDropShadow(src, w, h, {
    offsetX: 1,
    offsetY: 1,
    color: [20, 16, 32, 255],
    opacity: 50,
  });
  // Source pixel untouched
  const srcIdx = (2 * w + 2) * 4;
  assert.equal(res.pixels[srcIdx], 255);
  assert.equal(res.pixels[srcIdx + 3], 255);
  // Shadow pixel at (3, 3) created with ~50% alpha
  const shIdx = (3 * w + 3) * 4;
  assert.equal(res.pixels[shIdx], 20);
  assert.equal(res.pixels[shIdx + 1], 16);
  assert.equal(res.pixels[shIdx + 2], 32);
  assert.ok(res.pixels[shIdx + 3] >= 127 && res.pixels[shIdx + 3] <= 128);
  assert.deepEqual(res.dirty, { x: 3, y: 3, w: 1, h: 1 });
});

test("quantizeToPalette maps pixels cleanly across none, bayer2, bayer4, and floydSteinberg", () => {
  const w = 4, h = 4;
  const src = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    src[i * 4] = 128;
    src[i * 4 + 1] = 128;
    src[i * 4 + 2] = 128;
    src[i * 4 + 3] = i === 0 ? 0 : 255;
  }
  const palette = [[0, 0, 0, 255], [255, 255, 255, 255]];
  for (const mode of ["none", "bayer2", "bayer4", "floydSteinberg"]) {
    const res = quantizeToPalette(src, w, h, palette, mode, 64);
    assert.equal(res.pixels[3], 0); // transparent stays transparent
    for (let i = 1; i < w * h; i++) {
      const r = res.pixels[i * 4];
      assert.ok(r === 0 || r === 255, `mode ${mode} emitted non-palette value ${r}`);
    }
  }
});

test("palette live recolor counts pixels and supports project vs single-frame scope", () => {
  const doc = makeDoc(8, 8, [
    [255, 0, 0, 255], // 4 red pixels on frame 0
    [255, 0, 0, 255], // 4 red pixels on frame 1
  ]);
  assert.equal(countPaletteColorPixels(doc, 0, { kind: "project" }), 8);
  assert.equal(countPaletteColorPixels(doc, 0, { kind: "frame", frameIndex: 0 }), 4);

  const cmd = liveRecolor(doc, 0, "#00FF00", { kind: "frame", frameIndex: 0 });
  assert.ok(cmd);
  const next = applyCommand(doc, cmd, "after");
  assert.equal(next.palette[0], "#00FF00");
  // Frame 0 changed to green; frame 1 stayed red
  const f0 = next.celStore.get(next.frames[0].cels.lyr_0);
  const f1 = next.celStore.get(next.frames[1].cels.lyr_0);
  assert.equal(f0[(2 * 8 + 2) * 4 + 1], 255);
  assert.equal(f1[(2 * 8 + 2) * 4], 255);

  const preview = recolorPixelsPreview(f1, "#FF0000", "#0000FF");
  assert.equal(preview[(2 * 8 + 2) * 4 + 2], 255);
  assert.equal(f1[(2 * 8 + 2) * 4], 255); // original untouched
});

test("computeFrameDiff distinguishes added, removed, and unchanged pixels", () => {
  const w = 4, h = 4;
  const prev = new Uint8ClampedArray(w * h * 4);
  const curr = new Uint8ClampedArray(w * h * 4);
  // Pixel (0,0): unchanged opaque
  prev.set([10, 20, 30, 255], 0);
  curr.set([10, 20, 30, 255], 0);
  // Pixel (1,0): removed
  prev.set([255, 0, 0, 255], 4);
  // Pixel (2,0): added
  curr.set([0, 255, 0, 255], 8);

  const diff = computeFrameDiff(curr, prev, w, h);
  assert.equal(diff.changedCount, 2);
  assert.equal(diff.overlay[0], 10); // dimmed unchanged
  assert.equal(diff.overlay[4], 244); // coral removed
  assert.equal(diff.overlay[8], 56); // cyan added
});

test("timeline batch ops scale durations, duplicate/delete frames, and tween integer positions", () => {
  const doc = makeDoc(16, 16, [
    [255, 0, 0, 255],
    null,
    null,
    null,
    null,
  ]);

  const faster = scaleFrameDurations(doc, [0, 1, 2], 0.5);
  assert.equal(faster.frames[0].durationMs, 50);
  assert.equal(faster.frames[2].durationMs, 50);
  assert.equal(faster.frames[3].durationMs, 100);

  const duped = duplicateFrames(doc, [0, 1]);
  assert.equal(duped.frames.length, 7);

  const deleted = deleteFrames(duped, [2, 3, 4]);
  assert.equal(deleted.frames.length, 4);
  // Cannot delete all frames
  assert.equal(deleteFrames(deleted, [0, 1, 2, 3]), deleted);

  const tweened = tweenLayerPosition(doc, "lyr_0", 0, 4, 8, 4, "linear");
  // Frame 2 (u = 0.5) should shift by (+4, +2), so pixel (2,2) moves to (6,4)
  const mid = tweened.celStore.get(tweened.frames[2].cels.lyr_0);
  assert.ok(mid);
  assert.equal(mid[(4 * 16 + 6) * 4], 255);
  assert.equal(mid[(2 * 16 + 2) * 4 + 3], 0);
  // Frame 4 (u = 1.0) shifts by (+8, +4) -> (10, 6)
  const end = tweened.celStore.get(tweened.frames[4].cels.lyr_0);
  assert.ok(end);
  assert.equal(end[(6 * 16 + 10) * 4], 255);
});

test("onboarding tour steps and popover positioning clamp cleanly inside viewport", () => {
  assert.ok(ONBOARDING_STEPS.length >= 9);
  assert.equal(ONBOARDING_STEPS[0].selector, null);
  assert.equal(ONBOARDING_STEPS[1].id, "main-menu");
  assert.equal(ONBOARDING_STEPS[1].selector, '[data-tour="command-search"]');
  for (const step of ONBOARDING_STEPS) {
    assert.ok(step.titleZh && step.titleEn && step.tips.length > 0);
    for (const tip of step.tips) {
      assert.ok(tip.zh && tip.en);
      if (tip.keyZh || tip.keyEn) assert.ok(tip.keyZh && tip.keyEn);
    }
  }

  // Centered hero card
  const center = computeTourPopoverPosition(null, 400, 260, 1280, 800, "center");
  assert.equal(center.actualPlacement, "center");
  assert.equal(center.left, 440);
  assert.equal(center.top, 270);

  // Target near right edge prefers right, flips cleanly to left
  const flipped = computeTourPopoverPosition(
    { x: 1180, y: 120, width: 90, height: 400 },
    380,
    260,
    1280,
    800,
    "right",
  );
  assert.equal(flipped.actualPlacement, "left");
  assert.ok(flipped.left >= 14 && flipped.left + 380 <= 1280 - 14);
  assert.ok(flipped.top >= 14 && flipped.top + 260 <= 800 - 14);

  const dock = computeSplashDockTransform(1280, 800, { x: 17, y: 12, width: 16, height: 16 }, 72);
  assert.equal(dock.dx, 25 - 640);
  assert.equal(dock.dy, 20 - 400);
  assert.ok(Math.abs(dock.scale - 16 / 72) < 0.001);

  // Titlebar icon (28x28 at y=6..34 inside 40px titlebar) stays centered with symmetrical 4px padding
  const iconSpot = computeSpotlightRect({ left: 1000, top: 6, width: 28, height: 28 }, 1280, 800, 4);
  assert.deepEqual(iconSpot, { x: 996, y: 2, width: 36, height: 36 });

  // Export pill (70x27 at y=6.5..33.5 inside 40px titlebar) stays centered (y=2..38, center=20)
  const pillSpot = computeSpotlightRect({ left: 1120, top: 6.5, width: 70, height: 27 }, 1280, 800, 4);
  assert.deepEqual(pillSpot, { x: 1116, y: 2, width: 78, height: 36 });

  // Full-edge docked left rail (left=0, top=40, bottom=776) with pad=0 stays strictly inside panel without bleeding into titlebar/statusbar
  const railSpot = computeSpotlightRect({ left: 0, top: 40, width: 76, height: 736 }, 1280, 800, 0);
  assert.deepEqual(railSpot, { x: 2, y: 40, width: 74, height: 736 });
});

test("generateHueShiftRamp creates ordered dark-to-light ramps preserving base color at center", () => {
  const ramp = generateHueShiftRamp("#38B764", {
    steps: 5,
    shadowShiftDeg: 32,
    highlightShiftDeg: 26,
    contrast: 0.34,
    saturationBoost: 0.14,
    autoWarmCool: true,
  });
  assert.equal(ramp.length, 5);
  assert.equal(ramp[2], "#38B764");
  const lum = (hex) => {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  assert.ok(lum(ramp[0]) < lum(ramp[1]) && lum(ramp[1]) < lum(ramp[2]));
  assert.ok(lum(ramp[2]) < lum(ramp[3]) && lum(ramp[3]) < lum(ramp[4]));
});

test("shearPixels shifts top rows while keeping bottom anchor planted with crisp integer alpha", () => {
  const w = 16, h = 16;
  const src = new Uint8ClampedArray(w * h * 4);
  // Draw a 2px wide vertical column from y=4..11 at x=6..7
  for (let y = 4; y <= 11; y++) {
    for (let x = 6; x <= 7; x++) {
      src.set([255, 100, 40, 255], (y * w + x) * 4);
    }
  }
  const res = shearPixels(src, w, h, { skewX: 4, skewY: 0, anchor: "bottom" });
  assert.ok(res.changedPixels > 0);
  // Bottom row y=11 remains planted at x=6..7
  assert.equal(res.pixels[(11 * w + 6) * 4 + 3], 255);
  // Top row y=4 leans right by +4 -> x=10..11
  assert.equal(res.pixels[(4 * w + 10) * 4 + 3], 255);
  assert.equal(res.pixels[(4 * w + 6) * 4 + 3], 0);
});

test("snapIsoOrAxisEndpoint and rasterizeIsoCube produce crisp 2:1 isometric geometry", () => {
  assert.deepEqual(snapIsoOrAxisEndpoint({ x: 10, y: 10 }, { x: 10, y: 24 }), { x: 10, y: 24 });
  assert.deepEqual(snapIsoOrAxisEndpoint({ x: 10, y: 10 }, { x: 20, y: 15 }), { x: 20, y: 15 });
  const cube = rasterizeIsoCube(32, 32, 16, 8, {
    top: [160, 220, 120, 255],
    left: [90, 150, 90, 255],
    right: [50, 100, 70, 255],
    outline: [20, 20, 30, 255],
  });
  const opaque = cube.filter((_, idx) => idx % 4 === 3 && cube[idx] === 255).length;
  assert.ok(opaque > 80);
  const flat = rasterizeIsoCube(32, 32, 16, 0, {
    top: [160, 220, 120, 255],
    left: [90, 150, 90, 255],
    right: [50, 100, 70, 255],
    outline: null,
  });
  const flatOpaque = flat.filter((_, idx) => idx % 4 === 3 && flat[idx] === 255).length;
  assert.ok(flatOpaque > 30 && flatOpaque < opaque);
});

test("alignFramesToGround aligns staggered frames to a unified integer bottom baseline", () => {
  const doc = makeDoc(16, 16, [null, null]);
  // Frame 0: pixel at y=6; Frame 1: pixel at y=11
  const f0 = new Uint8ClampedArray(16 * 16 * 4);
  f0.set([255, 0, 0, 255], (6 * 16 + 4) * 4);
  const f1 = new Uint8ClampedArray(16 * 16 * 4);
  f1.set([0, 255, 0, 255], (11 * 16 + 4) * 4);
  doc.celStore.set("cel_0", f0);
  doc.celStore.set("cel_1", f1);
  doc.frames[0].cels.lyr_0 = "cel_0";
  doc.frames[1].cels.lyr_0 = "cel_1";

  const aligned = alignFramesToGround(doc, [0, 1], "bottom");
  const out0 = aligned.celStore.get(aligned.frames[0].cels.lyr_0);
  const out1 = aligned.celStore.get(aligned.frames[1].cels.lyr_0);
  assert.equal(out0[(11 * 16 + 4) * 4], 255);
  assert.equal(out0[(6 * 16 + 4) * 4 + 3], 0);
  assert.equal(out1[(11 * 16 + 4) * 4 + 1], 255);
});

test("buildBmfontAtlas and renderBmfontSample serialize valid AngelCode .fnt and render glyphs", () => {
  const doc = makeDoc(8, 8, [
    [255, 255, 255, 255],
    [255, 200, 80, 255],
  ]);
  const built = buildBmfontAtlas(doc, {
    fontName: "DmgFont",
    charset: "01",
    autoAdvance: true,
    letterSpacing: 1,
    spaceAdvance: 4,
    padding: 1,
    pngFileName: "DmgFont.png",
  });
  assert.equal(built.glyphs.length, 2);
  assert.equal(built.glyphs[0].codePoint, 48);
  assert.equal(built.glyphs[0].width, 2);
  assert.equal(built.glyphs[0].xadvance, 3);
  assert.ok(built.fntText.includes('info face="DmgFont"'));
  assert.ok(built.fntText.includes('page id=0 file="DmgFont.png"'));
  assert.ok(built.fntText.includes("char id=48 "));
  const sample = renderBmfontSample(built, "010");
  assert.equal(sample.width, 9);
  assert.equal(sample.height, 8);
  assert.ok(sample.pixels.some((v, idx) => idx % 4 === 3 && v === 255));
});

test("selectFrameIndices keeps activeFrame anchored during Shift and Ctrl multi-selection", () => {
  // 1. Shift+Click from activeFrame (3) to 0 selects [0, 1, 2, 3] while STAYING on activeFrame (3)!
  let st = selectFrameIndices({ activeFrame: 3, anchor: 0, selected: new Set() }, 0, 8, { shift: true });
  assert.deepEqual(sortedSelectedFrames(st.selected, st.activeFrame, 8), [0, 1, 2, 3]);
  assert.equal(st.anchor, 3);
  assert.equal(st.activeFrame, 3);
  assert.equal(isContiguousFrames([0, 1, 2, 3]), true);

  // 2. Subsequent Shift+Click pivots around anchor (3) -> [3, 4, 5], STILL staying on activeFrame (3)!
  st = selectFrameIndices(st, 5, 8, { shift: true });
  assert.deepEqual(sortedSelectedFrames(st.selected, st.activeFrame, 8), [3, 4, 5]);
  assert.equal(st.anchor, 3);
  assert.equal(st.activeFrame, 3);

  // 3. Plain click resets selection and moves activeFrame & anchor to 2.
  st = selectFrameIndices(st, 2, 8, {});
  assert.equal(st.selected.size, 0);
  assert.equal(st.activeFrame, 2);
  assert.equal(st.anchor, 2);

  // 4. Ctrl+Click from activeFrame (2) onto frame 4 selects non-contiguous [2, 4] while STAYING on activeFrame (2)!
  st = selectFrameIndices(st, 4, 8, { toggle: true });
  assert.deepEqual(sortedSelectedFrames(st.selected, st.activeFrame, 8), [2, 4]);
  assert.equal(st.activeFrame, 2);
  assert.equal(st.anchor, 4);
  assert.equal(isContiguousFrames([2, 4]), false);

  // 5. Ctrl+Click adds frame 6 -> [2, 4, 6], STILL on activeFrame (2); Ctrl+Shift+Click 5 adds range -> [2, 4, 5, 6], STILL on 2.
  st = selectFrameIndices(st, 6, 8, { toggle: true });
  assert.deepEqual(sortedSelectedFrames(st.selected, st.activeFrame, 8), [2, 4, 6]);
  assert.equal(st.activeFrame, 2);
  st = selectFrameIndices(st, 5, 8, { toggle: true, shift: true });
  assert.deepEqual(sortedSelectedFrames(st.selected, st.activeFrame, 8), [2, 4, 5, 6]);
  assert.equal(st.activeFrame, 2);

  // 6. Ctrl+Click on currently active frame (2) explicitly deselects it and focuses nearest remaining selected frame (4).
  st = selectFrameIndices(st, 2, 8, { toggle: true });
  assert.deepEqual(sortedSelectedFrames(st.selected, st.activeFrame, 8), [4, 5, 6]);
  assert.equal(st.activeFrame, 4);

  // 7. Removing down to 1 frame normalizes back to single-frame mode.
  st = selectFrameIndices(st, 5, 8, { toggle: true });
  st = selectFrameIndices(st, 6, 8, { toggle: true });
  assert.equal(st.selected.size, 0);
  assert.equal(st.activeFrame, 4);
});

test("reverseFrameSelection reverses only selected non-contiguous frames in place", () => {
  const doc = makeDoc(8, 8, [
    [10, 0, 0, 255],
    [20, 0, 0, 255],
    [30, 0, 0, 255],
    [40, 0, 0, 255],
    [50, 0, 0, 255],
  ]);
  const reversed = reverseFrameSelection(doc, [0, 2, 4]);
  const reds = reversed.frames.map((f) => reversed.celStore.get(f.cels.lyr_0)[(2 * 8 + 2) * 4]);
  assert.deepEqual(reds, [50, 20, 30, 40, 10]);
});
