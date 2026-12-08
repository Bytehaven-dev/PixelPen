import { MAX_SIDE, PROJECT_FORMAT, PROJECT_VERSION, defaultMetadata, defaultTileConfig } from "../types";
import type { AutoTileMode, PixelDocument, Pixels, Point } from "../types";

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

function validTileSize(size: number, extent: number): boolean {
  return Number.isInteger(size) && size >= 1 && size <= Math.floor(MAX_SIDE / extent);
}

/** Editor overlay. Green areas show connections and amber marks a missing inner corner. */
export function createAutoTileGuide(layout: AutoTileLayout, tileWidth: number, tileHeight: number): AutoTileGuide {
  if (!validTileSize(tileWidth, layout.columns) || !validTileSize(tileHeight, layout.rows)) {
    throw new RangeError("Auto-Tile cell sizes must fit the project canvas limits.");
  }
  const width = layout.columns * tileWidth;
  const height = layout.rows * tileHeight;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const capX = Math.floor(tileWidth / 3);
  const capY = Math.floor(tileHeight / 3);

  for (const slot of layout.slots) {
    for (let y = 0; y < tileHeight; y++) {
      const sy = y < capY ? 0 : y >= tileHeight - capY ? 2 : 1;
      for (let x = 0; x < tileWidth; x++) {
        const sx = x < capX ? 0 : x >= tileWidth - capX ? 2 : 1;
        const bit = sectors[sy][sx];
        const edge = x === 0 || y === 0 || x === tileWidth - 1 || y === tileHeight - 1;
        const offset = ((slot.y * tileHeight + y) * width + slot.x * tileWidth + x) * 4;
        if (bit === -1 || slot.wangId[bit] === 1) {
          pixels.set(edge ? connectedGuideEdge : connectedGuide, offset);
        } else if (layout.mode === "blob47" && bit % 2 === 1
          && slot.wangId[bit - 1] && slot.wangId[(bit + 1) % 8]) {
          const fromInnerX = sx === 0 ? capX - 1 - x : x - (tileWidth - capX);
          const fromInnerY = sy === 0 ? capY - 1 - y : y - (tileHeight - capY);
          if (fromInnerX === 0 || fromInnerY === 0) pixels.set(cornerGuide, offset);
        } else if (edge) {
          pixels.set(cellGuideEdge, offset);
        }
      }
    }
  }
  return { width, height, pixels };
}

export function createAutoTileTemplate(mode: AutoTileKind, tileSize: number): AutoTileTemplate {
  const guide = createAutoTileGuide(getAutoTileLayout(mode), tileSize, tileSize);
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
  return { doc, guide };
}
