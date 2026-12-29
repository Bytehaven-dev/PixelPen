import { MAX_EDITABLE_MAP_SIDE, MAX_SIDE, PROJECT_FORMAT, PROJECT_VERSION, defaultMetadata, defaultTileConfig } from "../types";
import type { AutoTileMode, PixelDocument, Pixels, Point } from "../types";
import { asserting, invalid, valid, type ValidationResult } from "../validation";

export type AutoTileKind = Exclude<AutoTileMode, "none">;

/** Clockwise from north, shared with Tiled's Wang IDs. */
export const GODOT_PEERING_BITS = Object.freeze([
  "top_side", "top_right_corner", "right_side", "bottom_right_corner",
  "bottom_side", "bottom_left_corner", "left_side", "top_left_corner",
] as const);
export type GodotPeeringBit = typeof GODOT_PEERING_BITS[number];
export type WangId = readonly [number, number, number, number, number, number, number, number];

const neighbors = [
  { x: 0, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 0 }, { x: 1, y: 1 },
  { x: 0, y: 1 }, { x: -1, y: 1 }, { x: -1, y: 0 }, { x: -1, y: -1 },
] as const;
const cornerRequirements = [
  { bit: 2, sides: 1 | 4 }, { bit: 8, sides: 4 | 16 },
  { bit: 32, sides: 16 | 64 }, { bit: 128, sides: 64 | 1 },
] as const;

export type AutoTileSlot = Readonly<Point> & {
  /** Zero-based row-major slot. Also the local tile ID in a Tiled image tileset. */
  readonly index: number;
  /** Blob16 uses N/E/S/W = 1/2/4/8. Blob47 uses N/NE/E/SE/S/SW/W/NW = 1..128. */
  readonly mask: number;
  readonly peeringBits: readonly GodotPeeringBit[];
  readonly wangId: WangId;
};

export type AutoTileLayout = {
  readonly mode: AutoTileKind;
  readonly columns: number;
  readonly rows: number;
  /** The final physical cell of both Blob47 layouts is spare. */
  readonly slots: readonly AutoTileSlot[];
};

export function normalizeAutoTileMask(mode: AutoTileKind, mask: number): number {
  if (mode === "blob16") return mask & 15;

  let legal = mask & 255;
  for (const { bit, sides } of cornerRequirements) {
    if ((legal & sides) !== sides) legal &= ~bit;
  }
  return legal;
}

function packSides(mask: number): number {
  return (mask & 1) | ((mask & 4) >> 1) | ((mask & 16) >> 2) | ((mask & 64) >> 3);
}

function expandSides(mask: number): number {
  return (mask & 1) | ((mask & 2) << 1) | ((mask & 4) << 2) | ((mask & 8) << 3);
}

const legalMasks = {
  blob16: Array.from({ length: 16 }, (_, mask) => mask),
  blob47: Array.from({ length: 256 }, (_, mask) => mask)
    .filter((mask) => normalizeAutoTileMask("blob47", mask) === mask),
};

const maskIndices = {
  blob16: new Map(legalMasks.blob16.map((mask, index) => [mask, index])),
  blob47: new Map(legalMasks.blob47.map((mask, index) => [mask, index])),
};

function makeLayout(mode: AutoTileKind, columns: number, rows: number): AutoTileLayout {
  const slots = legalMasks[mode].map((mask, index): AutoTileSlot => {
    const expanded = mode === "blob16" ? expandSides(mask) : mask;
    const wangId: WangId = Object.freeze([
      expanded & 1, (expanded >> 1) & 1, (expanded >> 2) & 1, (expanded >> 3) & 1,
      (expanded >> 4) & 1, (expanded >> 5) & 1, (expanded >> 6) & 1, (expanded >> 7) & 1,
    ]);
    const peeringBits = Object.freeze(GODOT_PEERING_BITS.filter((_, bit) => wangId[bit] === 1));
    return Object.freeze({ index, x: index % columns, y: Math.floor(index / columns), mask, peeringBits, wangId });
  });
  return Object.freeze({ mode, columns, rows, slots: Object.freeze(slots) });
}

const layouts = { blob16: makeLayout("blob16", 4, 4), blob47: makeLayout("blob47", 8, 6) };
const wideLayout = makeLayout("blob47", 12, 4);

export function getAutoTileLayout(mode: AutoTileKind, wide = false): AutoTileLayout {
  return mode === "blob47" && wide ? wideLayout : layouts[mode];
}

/** Resolve an authored atlas using exact cell counts, without margins or spacing. */
export function resolveAutoTileLayout(
  mode: AutoTileKind,
  width: number,
  height: number,
  tileWidth: number,
  tileHeight: number,
): AutoTileLayout | undefined {
  if (!Number.isInteger(tileWidth) || tileWidth < 1 || !Number.isInteger(tileHeight) || tileHeight < 1) return;
  const layout = layouts[mode];
  if (width === tileWidth * layout.columns && height === tileHeight * layout.rows) return layout;
  if (mode === "blob47" && width === tileWidth * wideLayout.columns && height === tileHeight * wideLayout.rows) {
    return wideLayout;
  }
}

export function getAutoTileSlot(layout: AutoTileLayout, mask: number): AutoTileSlot {
  const index = maskIndices[layout.mode].get(normalizeAutoTileMask(layout.mode, mask))!;
  return layout.slots[index];
}

export function getAutoTileSlotAt(layout: AutoTileLayout, x: number, y: number): AutoTileSlot | undefined {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= layout.columns || y < 0 || y >= layout.rows) {
    return;
  }
  return layout.slots[y * layout.columns + x];
}

export function autoTileMaskFromPeeringBits(mode: AutoTileKind, bits: Iterable<GodotPeeringBit>): number {
  let expanded = 0;
  for (const bit of bits) expanded |= 1 << GODOT_PEERING_BITS.indexOf(bit);
  return mode === "blob16" ? packSides(expanded) : normalizeAutoTileMask(mode, expanded);
}

/** A null mask denotes empty ground. Mask 0 denotes an occupied tile with no neighbors. */
export function autoTileMaskAt(
  mode: AutoTileKind, terrain: readonly boolean[], width: number, height: number, x: number, y: number,
): number | null {
  if (x < 0 || x >= width || y < 0 || y >= height || !terrain[y * width + x]) return null;
  return autoTileNeighborMask(mode, (dx, dy) => {
    const nx = x + dx;
    const ny = y + dy;
    return nx >= 0 && nx < width && ny >= 0 && ny < height && terrain[ny * width + nx];
  });
}

/** Shared mask calculation for the sandbox and indexed terrain brush. */
export function autoTileNeighborMask(mode: AutoTileKind, connects: (dx: number, dy: number) => boolean): number {
  let mask = 0;
  for (let bit = 0; bit < neighbors.length; bit += mode === "blob16" ? 2 : 1) {
    if (connects(neighbors[bit].x, neighbors[bit].y)) mask |= 1 << bit;
  }
  return mode === "blob16" ? packSides(mask) : normalizeAutoTileMask(mode, mask);
}

export type AutoTileGuide = { width: number; height: number; pixels: Pixels };
export type AutoTileTemplate = { doc: PixelDocument; guide: AutoTileGuide };

const connectedGuide = [205, 239, 155, 92] as const;
const connectedGuideEdge = [205, 239, 155, 128] as const;
const cornerGuide = [255, 181, 116, 155] as const;
const cellGuideEdge = [170, 185, 194, 52] as const;

const sectors = [
  [7, 0, 1],
  [6, -1, 2],
  [5, 4, 3],
] as const;

function guideSizeIssue(layout: AutoTileLayout, w: number, h: number, limit: number) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) {
    return invalid("INVALID_INPUT", "tile.dimensions", "tileSize");
  }
  const maxW = Math.floor(limit / layout.columns), maxH = Math.floor(limit / layout.rows);
  if (w > maxW) return invalid("LIMIT_EXCEEDED", "tile.side", "tileWidth", { limit: maxW });
  if (h > maxH) return invalid("LIMIT_EXCEEDED", "tile.side", "tileHeight", { limit: maxH });
}

// The guide changes color only at a cell edge, a sector boundary or its inner corner.
function guideSpans(size: number) {
  const cap = Math.floor(size / 3);
  const edges = [...new Set([0, 1, cap - 1, cap, size - cap, size - cap + 1, size - 1, size])]
    .filter(x => x >= 0 && x <= size).sort((a, b) => a - b);
  return edges.slice(0, -1).map((x, i) => ({
    start: x, length: edges[i + 1] - x, sector: x < cap ? 0 : x >= size - cap ? 2 : 1,
    outer: x === 0 || x === size - 1, inner: x === cap - 1 || x === size - cap,
  }));
}

function visitGuide(layout: AutoTileLayout, tileWidth: number, tileHeight: number,
  paint: (x: number, y: number, w: number, h: number, color: readonly number[]) => void) {
  const xs = guideSpans(tileWidth), ys = guideSpans(tileHeight);
  for (const slot of layout.slots) {
    for (const y of ys) {
      for (const x of xs) {
        const bit = sectors[y.sector][x.sector];
        const edge = x.outer || y.outer;
        let color;
        if (bit === -1 || slot.wangId[bit] === 1) {
          color = edge ? connectedGuideEdge : connectedGuide;
        } else if (layout.mode === "blob47" && bit % 2 === 1
          && slot.wangId[bit - 1] && slot.wangId[(bit + 1) % 8]) {
          if (x.inner || y.inner) color = cornerGuide;
        } else if (edge) {
          color = cellGuideEdge;
        }
        if (color) paint(slot.x * tileWidth + x.start, slot.y * tileHeight + y.start, x.length, y.length, color);
      }
    }
  }
}

/** The editor draws at most four paths even on 4096² maps. No canvas-sized RGBA overlay. */
export function tryAutoTileGuidePaths(layout: AutoTileLayout, tileWidth: number, tileHeight: number) {
  const issue = guideSizeIssue(layout, tileWidth, tileHeight, MAX_EDITABLE_MAP_SIDE);
  if (issue) return issue;
  const paths = new Map<readonly number[], string>();
  visitGuide(layout, tileWidth, tileHeight, (x, y, w, h, color) => {
    paths.set(color, (paths.get(color) ?? "") + `M${x} ${y}h${w}v${h}h-${w}Z`);
  });
  return valid([...paths].map(([[r, g, b, a], d]) => ({ d, fill: `rgba(${r},${g},${b},${a / 255})` })));
}

/** Green areas show connections and amber marks a missing inner corner. */
export function tryCreateAutoTileGuide(layout: AutoTileLayout, tileWidth: number, tileHeight: number): ValidationResult<AutoTileGuide> {
  const issue = guideSizeIssue(layout, tileWidth, tileHeight, MAX_EDITABLE_MAP_SIDE);
  if (issue) return issue;
  return valid(renderGuide(layout, tileWidth, tileHeight));
}

function renderGuide(layout: AutoTileLayout, tileWidth: number, tileHeight: number): AutoTileGuide {
  const width = layout.columns * tileWidth;
  const height = layout.rows * tileHeight;
  const pixels = new Uint8ClampedArray(width * height * 4);
  visitGuide(layout, tileWidth, tileHeight, (x, y, w, h, color) => {
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) pixels.set(color, (row * width + col) * 4);
    }
  });
  return { width, height, pixels };
}

export function tryCreateAutoTileTemplate(mode: AutoTileKind, tileSize: number): ValidationResult<AutoTileTemplate> {
  const layout = getAutoTileLayout(mode);
  const issue = guideSizeIssue(layout, tileSize, tileSize, MAX_SIDE);
  if (issue) return issue;
  const guide = renderGuide(layout, tileSize, tileSize);
  const name = mode === "blob16" ? "16 格瓦片集" : "47 格瓦片集";
  const doc: PixelDocument = {
    format: PROJECT_FORMAT, version: PROJECT_VERSION, name,
    width: guide.width, height: guide.height, fps: 8, activeFrame: 0, activeLayer: 0,
    palette: ["#181e26", "#e8eeea", "#cdef9b"], paletteVariants: [],
    layers: [{
      id: "tiles", name: "瓦片", kind: "raster", parentId: null,
      visible: true, opacity: 100, locked: false, alphaLock: false, blendMode: "normal",
    }],
    frames: [{ id: "frame_0", durationMs: 125, cels: {}, events: [] }],
    tags: [], metadata: defaultMetadata(),
    tileConfig: { ...defaultTileConfig(), gridW: tileSize, gridH: tileSize, showGrid: true, autoTileMode: mode },
    normalMap: { enabled: false, cels: {} }, exportProfiles: [], celStore: new Map(),
  };
  return valid({ doc, guide });
}

export const autoTileGuidePaths = asserting(tryAutoTileGuidePaths);
export const createAutoTileGuide = asserting(tryCreateAutoTileGuide);
export const createAutoTileTemplate = asserting(tryCreateAutoTileTemplate);
