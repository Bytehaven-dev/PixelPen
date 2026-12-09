import test from "node:test";
import assert from "node:assert/strict";
import { buildAtlasPreview } from "./atlasPreview.ts";
import { defaultLintRules, lintDocument } from "./lint.ts";
import { detectSheetGridRects, detectSmartSheetRects, sliceSheetToDocument } from "./sheetSlicer.ts";
import { createCenterGuides, snapBoxToGuides, snapValueToGuides } from "./guides.ts";
import { resolveRightClickAction } from "./settings.ts";
import { computeSplashDockTransform, computeTourPopoverPosition, ONBOARDING_STEPS } from "./onboarding.ts";
import { applyDropShadow } from "./fx/dropShadow.ts";
import { quantizeToPalette } from "./fx/quantize.ts";
import { countPaletteColorPixels, liveRecolor, recolorPixelsPreview } from "./palette/ops.ts";
import { applyCommand } from "./history.ts";
import { computeFrameDiff } from "./timeline/frameDiff.ts";
import { deleteFrames, duplicateFrames, scaleFrameDurations, tweenLayerPosition } from "./timeline/ops.ts";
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
  assert.equal(ONBOARDING_STEPS[1].selector, '[data-tour="main-menu"]');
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
});
