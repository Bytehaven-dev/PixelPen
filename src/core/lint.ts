import { buildAtlasPreview } from "./atlasPreview";
import { parseColor } from "./palette/color";
import type { LayerId, PixelDocument } from "./types";

export type LintRules = {
  maxCanvasSide?: number;
  maxAtlasMemoryKb?: number;
  enforcePaletteOnly: boolean;
  requiredTags: string[];
  forbidOutOfBoundsHitbox: boolean;
  requireFreshSync: boolean;
};

export type LintViolation = {
  rule: string;
  message: string;
  frame?: number;
  frameId?: string;
  layerId?: LayerId;
  layer?: string;
  x?: number;
  y?: number;
  color?: string;
  tag?: string;
  hitboxId?: string;
  name?: string;
  fromFrame?: number;
  toFrame?: number;
  limit?: number;
  width?: number;
  height?: number;
  limitKb?: number;
  actualBytes?: number;
  syncStatus?: string;
};

export type FileLintFindings = {
  path: string;
  violations: LintViolation[];
  truncated: boolean;
};

export function defaultLintRules(): LintRules {
  return {
    maxCanvasSide: 256,
    maxAtlasMemoryKb: 512,
    enforcePaletteOnly: false,
    requiredTags: [],
    forbidOutOfBoundsHitbox: true,
    requireFreshSync: false,
  };
}

const MAX_VIOLATIONS = 256;

/**
 * Pure TypeScript document linter mirroring `src-tauri/src/lint.rs` so users can
 * inspect active unsaved documents or run checks in both desktop and web modes.
 */
export function lintDocument(
  doc: PixelDocument,
  rules: LintRules,
  displayPath: string,
  synced = false,
): FileLintFindings {
  const violations: LintViolation[] = [];
  const { width, height } = doc;

  if (rules.maxCanvasSide && Math.max(width, height) > rules.maxCanvasSide) {
    violations.push({
      rule: "maxCanvasSide",
      message: `画布尺寸 ${width}×${height} 超出上限 ${rules.maxCanvasSide}px。`,
      limit: rules.maxCanvasSide,
      width,
      height,
    });
  }

  if (rules.maxAtlasMemoryKb) {
    const profiles = doc.exportProfiles.length
      ? doc.exportProfiles.map((p) => p.packingOptions)
      : [{ layout: "packed" as const, padding: 1, extrude: 0, trim: true, dedup: true, pot: false, square: false, scale: 1, layerSplit: "merged" as const }];
    let maxBytes = 0;
    for (const opts of profiles) {
      const preview = buildAtlasPreview(doc, opts);
      if (preview.vramBytes > maxBytes) maxBytes = preview.vramBytes;
    }
    if (maxBytes > rules.maxAtlasMemoryKb * 1024) {
      violations.push({
        rule: "maxAtlasMemoryKb",
        message: `预计图集显存 ${(maxBytes / 1024).toFixed(1)} KB 超出预算 ${rules.maxAtlasMemoryKb} KB。`,
        limitKb: rules.maxAtlasMemoryKb,
        actualBytes: maxBytes,
      });
    }
  }

  const tagSet = new Set(doc.tags.map((t) => t.name));
  for (const required of rules.requiredTags) {
    const clean = required.trim();
    if (clean && !tagSet.has(clean)) {
      violations.push({
        rule: "requiredTags",
        message: `缺少必需动画标签「${clean}」。`,
        tag: clean,
      });
    }
  }

  if (rules.forbidOutOfBoundsHitbox) {
    for (const box of doc.metadata.boxes) {
      if (box.kind !== "hitbox" && box.kind !== "hurtbox") continue;
      const r = box.rect;
      if (r.x < 0 || r.y < 0 || r.w <= 0 || r.h <= 0 || r.x + r.w > width || r.y + r.h > height) {
        violations.push({
          rule: "forbidOutOfBoundsHitbox",
          message: `判定框「${box.name || box.kind}」超出画布范围。`,
          hitboxId: box.id,
          name: box.name,
          fromFrame: box.fromFrame,
          toFrame: box.toFrame,
          frame: box.fromFrame,
        });
      }
    }
  }

  if (rules.requireFreshSync && !synced) {
    violations.push({
      rule: "requireFreshSync",
      message: "工程输出尚未同步或已过期。",
      syncStatus: doc.exportProfiles.length ? "stale" : "unconfigured",
    });
  }

  let truncated = false;
  if (rules.enforcePaletteOnly) {
    const allowed = new Set<number>();
    for (const hex of doc.palette) {
      try { allowed.add(parseColor(hex)); } catch { /* ignore */ }
    }
    outer: for (let frameIndex = 0; frameIndex < doc.frames.length; frameIndex++) {
      const frame = doc.frames[frameIndex];
      for (const layer of doc.layers) {
        if (layer.kind !== "raster") continue;
        const celId = frame.cels[layer.id];
        const pixels = celId ? doc.celStore.get(celId) : undefined;
        if (!pixels) continue;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            const a = pixels[o + 3];
            if (a === 0) continue;
            const packed = ((pixels[o] << 24) | (pixels[o + 1] << 16) | (pixels[o + 2] << 8) | a) >>> 0;
            if (!allowed.has(packed)) {
              if (violations.length >= MAX_VIOLATIONS) {
                truncated = true;
                break outer;
              }
              const hex = "#" + [pixels[o], pixels[o + 1], pixels[o + 2], a].map((n) => n.toString(16).padStart(2, "0")).join("");
              violations.push({
                rule: "enforcePaletteOnly",
                message: `像素 (${x}, ${y}) 颜色 ${hex} 不在工程调色板内。`,
                frame: frameIndex,
                frameId: frame.id,
                layerId: layer.id,
                layer: layer.name,
                x,
                y,
                color: hex,
              });
            }
          }
        }
      }
    }
  }

  return { path: displayPath, violations, truncated };
}
