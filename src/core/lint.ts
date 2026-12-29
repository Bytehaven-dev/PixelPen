import { maxAtlasMemory } from "./atlasMemory";
import { compositeFrame } from "./compositor";
import { isLayerEffectivelyLocked } from "./layers/tree";
import { tryParseColor, readColor } from "./palette/color";
import { projectRangeError } from "./projectErrors";
import { getTilemapContext, tileSourceIndex, unpackTileCell } from "./tiles/tilemap";
import { getMaterialMaps, MATERIAL_CHANNELS, TILE_INDEX_MASK } from "./types";
import type { LayerId, PixelDocument, Pixels, Pivot } from "./types";

export type LintRules = {
  maxCanvasSide?: number;
  maxAtlasMemoryKb?: number;
  enforcePaletteOnly: boolean;
  requiredTags: string[];
  forbidOutOfBoundsHitbox: boolean;
  requireFreshSync: boolean;
  maxUniqueColors?: number;
  maxIsolatedPixels?: number;
  pivotInBounds?: boolean;
  socketFrameBounds?: boolean;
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
  tilesetId?: string;
  tileIndex?: number;
  fixBlocked?: "tileSource" | "locked" | "missingAlpha";
  tag?: string;
  hitboxId?: string;
  name?: string;
  fromFrame?: number;
  toFrame?: number;
  limit?: number;
  actual?: number;
  width?: number;
  height?: number;
  limitKb?: number;
  actualBytes?: number;
  syncStatus?: string;
  pivot?: Pivot;
  socketId?: string;
  frameKey?: string;
  frameCount?: number;
  suggestedOp?: Record<string, unknown>;
  suggestedAction?: string;
};

export type FileLintFindings = {
  path: string;
  violations: LintViolation[];
  truncated: boolean;
  paletteScope?: "allFrameSources";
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

/** Match the native report order: frame, layer, cell, then pixels within the clipped cell. */
function checkPalette(doc: PixelDocument, violations: LintViolation[]): boolean {
  const { width, height } = doc;
  const allowed = new Set<number>();
  for (const hex of doc.palette) {
    const color = typeof hex === "string" ? tryParseColor(hex) : undefined;
    if (color !== undefined) allowed.add(color);
  }
  const alphas = new Set([...allowed].map(color => color & 255));
  // Match locked_raster_cels in lint.rs. A disabled material or saved brush
  // may still use the same pixel buffer as an editable frame.
  const locked = new Set(doc.customBrushes?.map(brush => brush.celId));
  if (doc.materialMaps || doc.normalMap) {
    const maps = getMaterialMaps(doc);
    for (const channel of MATERIAL_CHANNELS) {
      for (const id of Object.values(maps.cels[channel])) locked.add(id);
    }
  }
  doc.layers.forEach((layer, index) => {
    if (layer.kind !== "raster" || !isLayerEffectivelyLocked(doc.layers, index)) return;
    for (const frame of doc.frames) if (Object.hasOwn(frame.cels, layer.id)) locked.add(frame.cels[layer.id]);
  });
  const tileCache = new Map<string, Map<number, Pixels>>();
  const tileErrors = new Map<string, boolean>();
  const rasters = new Map<string, LintViolation[]>();
  const grids = new Map<string, Map<string, LintViolation[]>>();
  for (const [frameIndex, frame] of doc.frames.entries()) {
    for (const layer of doc.layers) {
      if (!Object.hasOwn(frame.cels, layer.id)) continue;
      const id = frame.cels[layer.id];
      // A linked grid can resolve to different artwork in two tilesets. Keep
      // these caches local to this palette and replay even hidden frame uses.
      let cache = rasters;
      if (layer.kind === "tilemap") {
        const setId = layer.tilesetId ?? "";
        cache = grids.get(setId) ?? new Map();
        grids.set(setId, cache);
      } else if (layer.kind !== "raster") continue;
      const previous = cache.get(id);
      if (previous) {
        for (const issue of previous) {
          if (violations.length >= MAX_VIOLATIONS) return false;
          violations.push({ ...issue, frame: frameIndex, frameId: frame.id, layerId: layer.id, layer: layer.name });
        }
        continue;
      }
      const findings: LintViolation[] = [];
      cache.set(id, findings);
      const check = (x: number, y: number, color: number, tileIndex?: number) => {
        if (!(color & 255) || allowed.has(color)) return true;
        if (violations.length >= MAX_VIOLATIONS) return false;
        const hex = "#" + color.toString(16).padStart(8, "0");
        const issue: LintViolation = {
          rule: "enforcePaletteOnly", message: `像素 (${x}, ${y}) 颜色 ${hex} 不在工程调色板内。`,
          frame: frameIndex, frameId: frame.id, layerId: layer.id, layer: layer.name, x, y, color: hex,
        };
        if (tileIndex !== undefined) {
          issue.tilesetId = layer.tilesetId;
          issue.tileIndex = tileIndex;
          issue.fixBlocked = "tileSource";
        } else if (locked.has(id)) issue.fixBlocked = "locked";
        else if (!alphas.has(color & 255)) issue.fixBlocked = "missingAlpha";
        findings.push(issue);
        violations.push(issue);
        return true;
      };
      if (layer.kind === "raster") {
        const pixels = doc.celStore.get(id);
        if (pixels?.length !== width * height * 4) {
          throw projectRangeError("CORRUPT_PROJECT", "图层像素数据缺失或尺寸不符。", "Missing or invalid layer pixels.");
        }
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3] && !check(i / 4 % width, Math.floor(i / 4 / width), readColor(pixels, i))) return false;
        }
      } else if (layer.kind === "tilemap") {
        const grid = getTilemapContext(doc, layer.id, frameIndex);
        if (!grid) throw projectRangeError("CORRUPT_PROJECT", "瓦片图层的瓦片库无效。", "Invalid tileset on a tilemap layer.");
        const { tileset, cells } = grid;
        const { tileW, tileH } = tileset;
        // No full-canvas allocation for large tile-only maps. Skip clean tiles on every placement.
        let tiles = tileCache.get(tileset.id);
        if (!tiles) {
          tiles = new Map();
          for (const { index, celId } of tileset.tiles) {
            const pixels = doc.tilePixelStore?.get(celId);
            if (pixels?.length !== tileW * tileH * 4) {
              throw projectRangeError("CORRUPT_PROJECT", "瓦片像素数据缺失或尺寸不符。", "Missing or invalid tile pixels.");
            }
            let invalid = tileErrors.get(celId);
            if (invalid === undefined) {
              invalid = false;
              for (let i = 0; i < pixels.length; i += 4) {
                if (pixels[i + 3] && !allowed.has(readColor(pixels, i))) { invalid = true; break; }
              }
              tileErrors.set(celId, invalid);
            }
            if (invalid) tiles.set(index, pixels);
          }
          tileCache.set(tileset.id, tiles);
        }
        if (!tiles.size) continue;
        for (const [offset, raw] of cells.entries()) {
          const tile = tiles.get(raw & TILE_INDEX_MASK);
          if (!tile) continue;
          const cell = unpackTileCell(raw);
          const left = offset % grid.width * tileW, top = Math.floor(offset / grid.width) * tileH;
          for (let y = 0; y < Math.min(tileH, height - top); y++) {
            for (let x = 0; x < Math.min(tileW, width - left); x++) {
              const source = tileSourceIndex(x, y, tileW, tileH, cell);
              if (source >= 0 && !check(left + x, top + y, readColor(tile, source * 4), cell.index)) return false;
            }
          }
        }
      }
    }
  }
  return true;
}

function pivotInRange(pivot: Pivot, width: number, height: number): boolean {
  if (pivot.normalized) return pivot.x >= 0 && pivot.x <= 1 && pivot.y >= 0 && pivot.y <= 1;
  return pivot.x >= 0 && pivot.y >= 0 && pivot.x <= width && pivot.y <= height;
}

function clampPivot(pivot: Pivot, width: number, height: number): Pivot {
  const x = Number.isFinite(pivot.x) ? pivot.x : 0;
  const y = Number.isFinite(pivot.y) ? pivot.y : 0;
  const maxX = pivot.normalized ? 1 : width;
  const maxY = pivot.normalized ? 1 : height;
  return {
    x: Math.min(maxX, Math.max(0, x)),
    y: Math.min(maxY, Math.max(0, y)),
    normalized: pivot.normalized,
  };
}

/** Count visible pixels whose eight neighbors are all transparent in a composite frame. */
function countIsolated(pixels: Pixels, width: number, height: number): number {
  let isolated = 0;
  const filled = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && pixels[(y * width + x) * 4 + 3] !== 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!filled(x, y)) continue;
      let neighbor = false;
      for (let dy = -1; dy <= 1 && !neighbor; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if ((dx !== 0 || dy !== 0) && filled(x + dx, y + dy)) { neighbor = true; break; }
        }
      }
      if (!neighbor) isolated++;
    }
  }
  return isolated;
}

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
    const maxBytes = maxAtlasMemory(doc);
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

  if (rules.pivotInBounds) {
    const reportPivot = (pivot: Pivot, frame?: number) => {
      if (pivotInRange(pivot, width, height)) return;
      const clamped = clampPivot(pivot, width, height);
      violations.push({
        rule: "pivotInBounds",
        message: `锚点 (${pivot.x}, ${pivot.y}) 超出画布范围。`,
        ...(frame !== undefined && { frame }),
        pivot,
        suggestedOp: { op: "setPivot", x: clamped.x, y: clamped.y, normalized: clamped.normalized,
          ...(frame !== undefined && { frame }) },
      });
    };
    reportPivot(doc.metadata.pivot);
    for (const [key, pivot] of Object.entries(doc.metadata.framePivots ?? {})) {
      reportPivot(pivot, Number(key));
    }
  }

  if (rules.socketFrameBounds) {
    for (const socket of doc.metadata.sockets) {
      for (const key of Object.keys(socket.keyframes)) {
        const frame = Number(key);
        const integer = Number.isSafeInteger(frame) && String(frame) === key;
        if (integer && frame >= 0 && frame < doc.frames.length) continue;
        // Preserve malformed keys instead of rounding them or assigning NaN to a location.
        const frameKey = integer && frame >= 0 ? undefined : [...key.slice(0, 512)].slice(0, 256).join("");
        const label = socket.name || socket.id;
        violations.push({
          rule: "socketFrameBounds",
          message: frameKey === undefined
            ? `挂点「${label}」的关键帧索引 ${frame} 越界，工程共 ${doc.frames.length} 帧。`
            : `挂点「${label}」的关键帧索引 ${JSON.stringify(frameKey)} 无效，工程共 ${doc.frames.length} 帧。`,
          socketId: socket.id,
          name: socket.name,
          ...(integer && { frame }),
          ...(frameKey !== undefined && { frameKey }),
          frameCount: doc.frames.length,
        });
      }
    }
  }

  if (rules.maxUniqueColors !== undefined || rules.maxIsolatedPixels !== undefined) {
    for (const [index, frame] of doc.frames.entries()) {
      const pixels = compositeFrame(doc, index);
      if (rules.maxUniqueColors !== undefined) {
        const colors = new Set<number>();
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3]) colors.add(readColor(pixels, i));
        }
        if (colors.size > rules.maxUniqueColors) {
          violations.push({
            rule: "maxUniqueColors",
            message: `合成帧可见颜色数 ${colors.size} 超过 ${rules.maxUniqueColors} 色预算。`,
            frame: index, frameId: frame.id, limit: rules.maxUniqueColors, actual: colors.size,
            suggestedAction: "reduceColors",
          });
        }
      }
      if (rules.maxIsolatedPixels !== undefined) {
        const isolated = countIsolated(pixels, width, height);
        if (isolated > rules.maxIsolatedPixels) {
          violations.push({
            rule: "maxIsolatedPixels",
            message: `合成帧八邻孤点 ${isolated} 个，超过上限 ${rules.maxIsolatedPixels}。`,
            frame: index, frameId: frame.id, limit: rules.maxIsolatedPixels, actual: isolated,
            suggestedAction: "cleanup",
          });
        }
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

  const truncated = violations.length > MAX_VIOLATIONS || (rules.enforcePaletteOnly && !checkPalette(doc, violations));
  if (truncated) violations.length = MAX_VIOLATIONS;
  return { path: displayPath, violations, truncated, ...(rules.enforcePaletteOnly && { paletteScope: "allFrameSources" as const }) };
}
