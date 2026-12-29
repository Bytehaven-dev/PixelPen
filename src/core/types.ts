export const MAX_SIDE = 1024;
export const MAX_EDITABLE_MAP_SIDE = 4096;
export const MAX_TILEMAP_SIDE = 256;
export const MAX_LAYERS = 64;
export const MAX_FRAMES = 512;
export const MAX_UNIQUE_CEL_PIXELS = 64 * 1024 * 1024;
export const MAX_CUSTOM_BRUSHES = 16;
export const TILE_INDEX_MASK = 0x00ff_ffff;
export const TILE_FLIP_H = 0x2000_0000;
export const TILE_FLIP_V = 0x4000_0000;
export const TILE_ROT_90 = 0x8000_0000;

export type DocId = string;
export type LayerId = string;
export type FrameId = string;
export type CelId = string;
export type Pixels = Uint8ClampedArray<ArrayBuffer>;
export type CelStore = Map<CelId, Pixels>;
export type TilemapStore = Map<CelId, Uint32Array<ArrayBuffer>>;
export type TilePixelStore = Map<CelId, Pixels>;
export type Color = readonly [number, number, number, number];
export type Point = { x: number; y: number };
export type Rect = Point & { w: number; h: number };

/** One mask byte per pixel, row-major within bounds. Zero is unselected. */
export type SelectionMask = { bounds: Rect; mask: Uint8Array } | null;

export type BlendMode =
  | "normal" | "multiply" | "screen" | "overlay" | "add" | "darken" | "lighten" | "softLight"
  | "colorDodge" | "colorBurn" | "color" | "luminosity";
export type LayerKind = "raster" | "group" | "reference" | "tilemap";
export type GroupMode = "normal" | "slot";
export type AttachmentZOrder = "front" | "back";
/** Sparse exact overrides keyed by zero-based host frame. No hold between frames. */
export type FrameOrder = Record<number, AttachmentZOrder>;
export type OutlineMode = "solid" | "selOut";
type LiveFxBase = { id: string; enabled: boolean; color: string };
export type LiveLayerFx = LiveFxBase & (
  | { kind: "outline"; mode: OutlineMode; connectivity: 4 | 8; inner: boolean; thickness: 1 | 2 }
  | { kind: "dropShadow"; offsetX: number; offsetY: number; opacity: number }
  | { kind: "colorOverlay"; opacity: number }
);
export type ReferenceImage = Point & { path: string; scale: number; opacity: number };
export type Layer = {
  id: LayerId;
  name: string;
  kind: LayerKind;
  parentId: LayerId | null;
  visible: boolean;
  /** Integer percent from 0 to 100. */
  opacity: number;
  locked: boolean;
  alphaLock: boolean;
  blendMode: BlendMode;
  collapsed?: boolean;
  refImage?: ReferenceImage;
  clippingMask?: boolean;
  groupMode?: GroupMode;
  /** Top-level equipment slots only. Unkeyed frames retain the normal layer stack. */
  frameOrder?: FrameOrder;
  tilesetId?: string;
  /** Integer height adjustment from -16 to 16. */
  heightBias?: number;
  liveFx?: LiveLayerFx[];
};

export type FrameEvent = { name: string; payload?: string };
export type Frame = {
  id: FrameId;
  /** Integer milliseconds from 10 to 10000. */
  durationMs: number;
  /** An absent key is an empty cell. Layer kind selects the buffer store. */
  cels: Record<LayerId, CelId>;
  events: FrameEvent[];
  /** Optional editor bookmark. An empty string means a flag without a note. */
  marker?: string;
};
export type AnimationDirection = "forward" | "reverse" | "pingpong";
export type AnimationTag = {
  id: string;
  name: string;
  from: number;
  to: number;
  direction: AnimationDirection;
  loop: boolean;
  color: string;
};
export type PaletteVariant = { id: string; name: string; colors: string[] };

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type Pivot = Point & { normalized: boolean };
export type Slice9 = { l: number; r: number; t: number; b: number };
export type BoxKind = "hitbox" | "hurtbox" | "collider" | "trigger";
export type MetadataBox = {
  id: string;
  kind: BoxKind;
  name: string;
  fromFrame: number;
  toFrame: number;
  rect: Rect;
  props: Record<string, JsonValue>;
};
export type SocketKeyframe = Point & { angle: number };
export type Socket = { id: string; name: string; keyframes: Record<number, SocketKeyframe> };
export type SocketAttachment = {
  socketId: string;
  sourcePath: string;
  /** Fixed zero-based source frame. Omit to play the source animation in a loop. */
  frame?: number;
  /** Omit to inherit the source Pivot, expressed in source pixels. */
  anchorX?: number;
  anchorY?: number;
  offsetX: number;
  offsetY: number;
  angleOffset: number;
  zOrder: AttachmentZOrder;
  /** Host animation frames, independent of the preview attachment's playback. */
  frameOrder?: FrameOrder;
  visible: boolean;
};
export type GameMetadata = {
  pivot: Pivot;
  slice9: Slice9 | null;
  boxes: MetadataBox[];
  sockets: Socket[];
  framePivots?: Record<number, Pivot>;
  socketAttachments?: SocketAttachment[];
  animationPlays?: number;
  tagPlays?: Record<string, number>;
};

export type AutoTileMode = "none" | "blob16" | "blob47";
export type GridKind = "orthogonal" | "isometric";
export type TileConfig = {
  gridW: number;
  gridH: number;
  showGrid: boolean;
  wrapX: boolean;
  wrapY: boolean;
  autoTileMode: AutoTileMode;
  gridKind?: GridKind;
};
export type TileCollision = "none" | "full" | "slopeL" | "slopeR" | "customRect";
export type TileEntry = {
  /** 1–65535. Zero is reserved for an empty map cell. */
  index: number;
  celId: CelId;
  collision: TileCollision;
  collisionRect?: Rect;
  terrainMask?: number;
  props: Record<string, JsonValue>;
};
export type Tileset = { id: string; name: string; tileW: number; tileH: number; autoTileMode: AutoTileMode; tiles: TileEntry[] };
export type OutfitPreset = {
  id: string;
  name: string;
  activeItems: Record<LayerId, LayerId | null>;
  variantId: string | null;
};
export type BrushTintMode = "original" | "fgTint";
export type CustomBrush = {
  id: string;
  name: string;
  w: number;
  h: number;
  celId: CelId;
  tintMode: BrushTintMode;
  spacing: number;
};
export type NormalMapData = { enabled: boolean; cels: Record<FrameId, CelId> };
export const MATERIAL_CHANNELS = ["normal", "emission", "specular"] as const;
export type MaterialChannel = typeof MATERIAL_CHANNELS[number];
export type MaterialMapsData = {
  normalEnabled: boolean;
  /** Source encoding for every 2D normal cel. Absent means +Y (green up). */
  normalInvertY?: boolean;
  emissionEnabled: boolean;
  specularEnabled: boolean;
  cels: Record<MaterialChannel, Record<FrameId, CelId>>;
};
export type AudioTrackRef = { path: string; offsetMs: number; volume: number; muted: boolean };

export type ExportTarget =
  | "godot-spriteframes" | "godot-tileset" | "unity-2d" | "unreal-paper2d"
  | "aseprite-json" | "tiled-tsx" | "png-sheet" | "png-sequence" | "gif"
  | "tiled-tmx" | "godot-tilemap" | "ldtk-json" | "apng" | "webp";
export type PackingLayout = "grid" | "stripH" | "stripV" | "packed";
export type LayerSplit = "merged" | "byTopLevelLayer" | "byTag" | "bySlotItem";
export type PackingOptions = {
  layout: PackingLayout;
  pot: boolean;
  square?: boolean;
  columns?: number;
  trim: boolean;
  padding: number;
  extrude: number;
  dedup: boolean;
  layerSplit: LayerSplit;
  scale: number;
};
export type EngineOptions = {
  ppu?: number; resPrefix?: string; allowMapApproximation?: boolean;
  omitMapEffects?: boolean; allowSingleCycle?: boolean;
  godotCanvasSpecular?: boolean; unityUrpLit?: boolean;
};
export type ExportProfile = {
  id: string;
  name: string;
  target: ExportTarget;
  outputDir: string;
  baseName: string;
  packingOptions: PackingOptions;
  engineOptions: EngineOptions;
  autoSyncOnSave: boolean;
};

export const PROJECT_FORMAT = "pixel-pen";
export const PROJECT_VERSION = 1;
export const PROJECT_EXTENSION = "pxp";

/** Manifest used by the editor and the .pxp archive. */
export type ProjectManifest = {
  format: typeof PROJECT_FORMAT;
  version: typeof PROJECT_VERSION;
  name: string;
  width: number;
  height: number;
  fps: number;
  activeFrame: number;
  activeLayer: number;
  palette: string[];
  paletteVariants: PaletteVariant[];
  layers: Layer[];
  frames: Frame[];
  tags: AnimationTag[];
  metadata: GameMetadata;
  tileConfig: TileConfig;
  /** Normal channel view for the editor. Archives serialize materialMaps. */
  normalMap: NormalMapData;
  exportProfiles: ExportProfile[];
  tilesets?: Tileset[];
  outfitPresets?: OutfitPreset[];
  customBrushes?: CustomBrush[];
  materialMaps?: MaterialMapsData;
  material3d?: import("./material3d/types").Material3DSettings;
  audioTrack?: AudioTrackRef;
};

/** Raster and material pixels are canvas-sized, brushes and tiles have their own dimensions. */
export type PixelDocument = ProjectManifest & {
  celStore: CelStore;
  tilemapStore?: TilemapStore;
  tilePixelStore?: TilePixelStore;
};

export type DecodedPixelDocument = PixelDocument & {
  materialMaps: MaterialMapsData;
  tilemapStore: TilemapStore;
  tilePixelStore: TilePixelStore;
};

export function materialMapsFromNormalMap(normalMap: NormalMapData, current?: MaterialMapsData): MaterialMapsData {
  return {
    normalEnabled: normalMap.enabled,
    ...(current?.normalInvertY === true && { normalInvertY: true }),
    emissionEnabled: current?.emissionEnabled ?? false,
    specularEnabled: current?.specularEnabled ?? false,
    cels: { normal: normalMap.cels, emission: current?.cels?.emission ?? {}, specular: current?.cels?.specular ?? {} },
  };
}

export function normalMapFromMaterialMaps(maps: MaterialMapsData): NormalMapData {
  return { enabled: maps.normalEnabled, cels: maps.cels.normal };
}

// Track the projection so edits through normalMap reach the saved material maps.
const normalMapProjections = new WeakMap<MaterialMapsData, NormalMapData>();

export function getMaterialMaps({ normalMap, materialMaps }: Pick<ProjectManifest, "normalMap" | "materialMaps">): MaterialMapsData {
  if (!materialMaps) return materialMapsFromNormalMap(normalMap);
  const previous = normalMapProjections.get(materialMaps);
  return previous && (previous !== normalMap || normalMap.enabled !== materialMaps.normalEnabled
    || normalMap.cels !== materialMaps.cels.normal)
    ? materialMapsFromNormalMap(normalMap, materialMaps)
    : materialMaps;
}

/** Publish an immutable edit with the normal channel view kept in sync. */
export function withMaterialMaps<T extends object>(doc: T, maps: MaterialMapsData): Omit<T, "normalMap" | "materialMaps"> & {
  normalMap: NormalMapData; materialMaps: MaterialMapsData;
} {
  const materialMaps = { ...maps };
  const normalMap = normalMapFromMaterialMaps(materialMaps);
  normalMapProjections.set(materialMaps, normalMap);
  return { ...doc, normalMap, materialMaps };
}

export const defaultMetadata = (): GameMetadata => ({
  pivot: { x: 0.5, y: 1, normalized: true },
  slice9: null,
  boxes: [],
  sockets: [],
});

export const defaultTileConfig = (): TileConfig => ({
  gridW: 16, gridH: 16, showGrid: false, wrapX: false, wrapY: false, autoTileMode: "none",
});

/** Canvas-sized RGBA IDs, in the same ASCII order as Rust. Brush and tile buffers are separate. */
export function referencedCelIds(manifest: ProjectManifest): CelId[] {
  const maps = getMaterialMaps(manifest);
  const ids = new Set(MATERIAL_CHANNELS.flatMap((channel) => Object.values(maps.cels[channel])));
  const raster = new Set(manifest.layers.filter((layer) => layer.kind === "raster").map((layer) => layer.id));
  for (const frame of manifest.frames) {
    for (const [layer, id] of Object.entries(frame.cels)) {
      if (raster.has(layer)) ids.add(id);
    }
  }
  return [...ids].sort();
}
