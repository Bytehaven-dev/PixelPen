import type { DrawingInfo, DrawingOutcome, StreamSave, StreamStep } from "./agentDrawing";
import { invoke } from "@tauri-apps/api/core";
import {
  getMaterialMaps, materialMapsFromNormalMap, withMaterialMaps, MATERIAL_CHANNELS, MAX_CUSTOM_BRUSHES,
  MAX_FRAMES, MAX_LAYERS, MAX_SIDE, MAX_TILEMAP_SIDE, MAX_UNIQUE_CEL_PIXELS,
  PROJECT_EXTENSION, PROJECT_FORMAT, PROJECT_VERSION,
  TILE_FLIP_H, TILE_FLIP_V, TILE_INDEX_MASK, TILE_ROT_90,
} from "./types";
import type {
  CelId, DocId, ExportTarget, LayerId, MaterialMapsData, OutlineMode, PixelDocument, ProjectManifest,
  TilemapStore, TilePixelStore, DecodedPixelDocument,
} from "./types";
import type { Settings } from "./settings";

const PACKET_MAGIC = [0x50, 0x58, 0x50, 0x31]; // PXP1
const PACKET_PREFIX = 8;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const NATIVE_LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

type WireManifest = Omit<ProjectManifest, "normalMap">;
type PacketHeader = { manifest: WireManifest; destination?: string; macroDef?: MacroDef; diskVersion?: string };
export const FILE_CHANGED = "PIXELPEN_FILE_CHANGED";
export const FILE_MISSING = "PIXELPEN_FILE_MISSING";
type Size = { w: number; h: number };
type TilemapBuffer = { size: Size; tileIndices: Set<Set<number>> };
type BufferEntry = [id: CelId, size: Size];
const bufferBytes = ({ w, h }: Size) => w * h * 4;
const validSide = (size: number) => Number.isInteger(size) && size >= 1 && size <= MAX_SIDE;

function pixelOffset(headerLength: number): number {
  return Math.ceil((PACKET_PREFIX + headerLength) / 4) * 4;
}

function addBuffer(buffers: Map<CelId, Size>, id: CelId, size: Size) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("IPC 工程的 Cel ID 无效。");
  const previous = buffers.get(id);
  if (previous && (previous.w !== size.w || previous.h !== size.h)) throw new Error("IPC 共享 Cel 的尺寸不一致。");
  buffers.set(id, size);
}

function sortedBuffers(buffers: Map<CelId, Size>): BufferEntry[] {
  return [...buffers.keys()].sort().map((id) => [id, buffers.get(id)!]);
}

function packetLayout(manifest: WireManifest, maps: MaterialMapsData) {
  const { width, height, layers, frames } = manifest;
  if (manifest.format !== PROJECT_FORMAT || manifest.version !== PROJECT_VERSION
    || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1
    || !Array.isArray(layers) || layers.length < 1 || layers.length > MAX_LAYERS
    || !Array.isArray(frames) || frames.length < 1 || frames.length > MAX_FRAMES) {
    throw new Error("IPC 工程版本或尺寸无效。");
  }
  const materialRefs = MATERIAL_CHANNELS.flatMap((channel) => Object.entries(maps.cels[channel]));
  const tileLayers = new Set(layers.filter((layer) => layer.kind === "tilemap").map((layer) => layer.id));
  const rasterLayers = new Set(layers.filter((layer) => layer.kind === "raster").map((layer) => layer.id));
  const needsCanvasRgba = !tileLayers.size || rasterLayers.size || materialRefs.length
    || maps.normalEnabled || maps.emissionEnabled || maps.specularEnabled;
  if (needsCanvasRgba && (!validSide(width) || !validSide(height))) throw new Error("画布宽高须在 1 到 1024 像素之间。");

  const celSizes = new Map<CelId, Size>();
  const tilemapSizes = new Map<CelId, Size>();
  const tilePixelSizes = new Map<CelId, Size>();
  const tilemapBuffers = new Map<CelId, TilemapBuffer>();
  const tilesets = new Map<string, { size: Size; indices: Set<number> }>();
  for (const { id, tileW, tileH, tiles } of manifest.tilesets ?? []) {
    if (!id || tilesets.has(id) || !validSide(tileW) || !validSide(tileH)) throw new Error("IPC 瓦片集 ID 或瓦片尺寸无效。");
    const size = { w: tileW, h: tileH };
    const indices = new Set<number>();
    for (const tile of tiles) {
      if (!Number.isInteger(tile.index) || tile.index < 1 || tile.index > 65535 || indices.has(tile.index)) {
        throw new Error("IPC 瓦片索引无效。");
      }
      indices.add(tile.index);
      addBuffer(tilePixelSizes, tile.celId, size);
    }
    tilesets.set(id, { size, indices });
  }

  const tileGrids = new Map<LayerId, { size: Size; indices: Set<number> }>();
  for (const layer of layers) {
    if (layer.kind !== "tilemap") continue;
    const tileset = layer.tilesetId === undefined ? undefined : tilesets.get(layer.tilesetId);
    if (!tileset) throw new Error("IPC 瓦片地图图层必须关联现有瓦片集。");
    const size = { w: Math.ceil(width / tileset.size.w), h: Math.ceil(height / tileset.size.h) };
    if (size.w > MAX_TILEMAP_SIDE || size.h > MAX_TILEMAP_SIDE) throw new Error("瓦片地图网格宽高最多为 256 格。");
    tileGrids.set(layer.id, { size, indices: tileset.indices });
  }

  const canvas = { w: width, h: height };
  for (const frame of frames) {
    if (frame.marker !== undefined && (typeof frame.marker !== "string" || frame.marker.length > 160)) {
      throw new Error("帧标记备注最多为 160 个字符。");
    }
    for (const [layer, id] of Object.entries(frame.cels)) {
      const grid = tileGrids.get(layer);
      if (grid) {
        addBuffer(tilemapSizes, id, grid.size);
        let buffer = tilemapBuffers.get(id);
        if (!buffer) {
          buffer = { size: grid.size, tileIndices: new Set() };
          tilemapBuffers.set(id, buffer);
        }
        buffer.tileIndices.add(grid.indices);
      } else if (rasterLayers.has(layer)) {
        addBuffer(celSizes, id, canvas);
      } else {
        throw new Error("IPC Cel 必须关联现有的光栅图层或瓦片地图图层。");
      }
    }
  }
  const frameIds = new Set(frames.map((frame) => frame.id));
  for (const [frameId, id] of materialRefs) {
    if (!frameIds.has(frameId)) throw new Error("IPC 材质 Cel 关联了不存在的帧。");
    addBuffer(celSizes, id, canvas);
  }
  const brushes = manifest.customBrushes ?? [];
  if (brushes.length > MAX_CUSTOM_BRUSHES) throw new Error("工程最多包含 16 个自定义笔刷。");
  for (const { w, h, celId } of brushes) {
    if (!validSide(w) || !validSide(h)) throw new Error("IPC 自定义笔刷尺寸无效。");
    addBuffer(celSizes, celId, { w, h });
  }

  const cels = sortedBuffers(celSizes);
  const tilemaps = sortedBuffers(tilemapSizes);
  const tiles = sortedBuffers(tilePixelSizes);
  const byteLength = [cels, tilemaps, tiles].reduce((total, entries) =>
    entries.reduce((sum, [, size]) => sum + bufferBytes(size), total), 0);
  if (byteLength > MAX_UNIQUE_CEL_PIXELS * 4) throw new Error("IPC 工程去重后的总像素数超出上限。");
  return { cels, tilemaps, tiles, byteLength, tilemapBuffers };
}

function validateTilemap(id: CelId, cells: Uint32Array, { size, tileIndices }: TilemapBuffer) {
  if (cells.length !== size.w * size.h) throw new Error(`IPC 瓦片地图缓冲尺寸与网格不符 · ${id}`);
  const indices = [...tileIndices];
  const reservedBits = ~(TILE_INDEX_MASK | TILE_FLIP_H | TILE_FLIP_V | TILE_ROT_90);
  for (const cell of cells) {
    const index = cell & TILE_INDEX_MASK;
    if ((cell & reservedBits) || (index !== 0 && indices.some((set) => !set.has(index)))) {
      throw new Error(`IPC 瓦片地图含无效的瓦片索引或标志位 · ${id}`);
    }
  }
}

/** PXP1 writes referenced RGBA Cels, LE u32 tilemaps, then tile RGBA, each in ASCII ID order. */
export function encodeProjectPacket(doc: PixelDocument, destination?: string, macroDef?: MacroDef, diskVersion?: string): ArrayBuffer {
  const { celStore, tilemapStore, tilePixelStore, normalMap: _normalView, ...fields } = doc;
  const materialMaps = getMaterialMaps(doc);
  const manifest = { ...fields, materialMaps };
  const layout = packetLayout(manifest, materialMaps);
  const header = encoder.encode(JSON.stringify({ manifest, destination, macroDef, diskVersion } satisfies PacketHeader));
  if (header.length > MAX_MANIFEST_BYTES) throw new Error("IPC 工程描述过大。");

  const start = pixelOffset(header.length);
  const buffer = new ArrayBuffer(start + layout.byteLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(PACKET_MAGIC);
  const view = new DataView(buffer);
  view.setUint32(4, header.length, true);
  bytes.set(header, PACKET_PREFIX);
  let offset = start;
  function writePixels(entries: BufferEntry[], store?: TilePixelStore) {
    for (const [id, size] of entries) {
      const pixels = store?.get(id);
      if (!pixels || pixels.byteLength !== bufferBytes(size)) throw new Error("工程像素数据缺失或尺寸不符 · " + id);
      bytes.set(pixels, offset);
      offset += pixels.byteLength;
    }
  }
  writePixels(layout.cels, celStore);
  for (const [id] of layout.tilemaps) {
    const cells = tilemapStore?.get(id);
    if (!cells) throw new Error("工程缺少瓦片地图缓冲 · " + id);
    validateTilemap(id, cells, layout.tilemapBuffers.get(id)!);
    if (NATIVE_LITTLE_ENDIAN) {
      bytes.set(new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength), offset);
    } else {
      cells.forEach((cell, index) => view.setUint32(offset + index * 4, cell, true));
    }
    offset += cells.byteLength;
  }
  writePixels(layout.tiles, tilePixelStore);
  return buffer;
}

/** Decode PXP1. RGBA and little-endian tilemap buffers are packet views. */
export function decodeProjectPacket(buffer: ArrayBuffer): { doc: DecodedPixelDocument; destination?: string; macroDef?: MacroDef; diskVersion?: string } {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < PACKET_PREFIX || !PACKET_MAGIC.every((byte, index) => bytes[index] === byte)) {
    throw new Error("IPC 工程数据标识无效。");
  }
  const view = new DataView(buffer);
  const headerLength = view.getUint32(4, true);
  const headerEnd = PACKET_PREFIX + headerLength;
  const start = pixelOffset(headerLength);
  if (headerLength > MAX_MANIFEST_BYTES || start > bytes.length
    || bytes.subarray(headerEnd, start).some((byte) => byte !== 0)) {
    throw new Error("IPC 工程数据头无效。");
  }

  let header: PacketHeader;
  try {
    header = JSON.parse(decoder.decode(bytes.subarray(PACKET_PREFIX, headerEnd))) as PacketHeader;
  } catch (cause) {
    throw new Error("IPC 工程描述文件 JSON 无效。", { cause });
  }
  const manifest = header?.manifest;
  if (!manifest) throw new Error("IPC 工程清单缺失。");
  const { destination, macroDef } = header;
  const { materialMaps, ...fields } = manifest;
  const maps = materialMapsFromNormalMap({
    enabled: materialMaps?.normalEnabled ?? false, cels: materialMaps?.cels?.normal ?? {},
  }, materialMaps);
  const layout = packetLayout(manifest, maps);
  if (bytes.length - start !== layout.byteLength) throw new Error("IPC 像素数据长度与工程不符。");

  let offset = start;
  function readPixels(entries: BufferEntry[]): TilePixelStore {
    const store: TilePixelStore = new Map();
    for (const [id, size] of entries) {
      const length = bufferBytes(size);
      store.set(id, new Uint8ClampedArray(buffer, offset, length));
      offset += length;
    }
    return store;
  }
  const celStore = readPixels(layout.cels);
  const tilemapStore: TilemapStore = new Map();
  for (const [id, size] of layout.tilemaps) {
    const length = size.w * size.h;
    const cells = NATIVE_LITTLE_ENDIAN
      ? new Uint32Array(buffer, offset, length)
      : Uint32Array.from({ length }, (_, index) => view.getUint32(offset + index * 4, true));
    validateTilemap(id, cells, layout.tilemapBuffers.get(id)!);
    tilemapStore.set(id, cells);
    offset += cells.byteLength;
  }
  const tilePixelStore = readPixels(layout.tiles);
  const doc = withMaterialMaps({ ...fields, celStore, tilemapStore, tilePixelStore }, maps);
  return { doc, destination, macroDef, diskVersion: header.diskVersion };
}

export const launchPath = (): Promise<string | null> => invoke<string | null>("launch_path");

export type SampleKind = "fox" | "potion" | "harbor";

export async function exampleProject(sample: SampleKind = "fox"): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("example_project", { sample })).doc;
}

export async function openProjectFile(path: string) {
  return decodeProjectPacket(await invoke<ArrayBuffer>("open_project_file", { path }));
}

export async function openProject(path: string): Promise<DecodedPixelDocument> {
  return (await openProjectFile(path)).doc;
}

export function saveProject(path: string, doc: PixelDocument, diskVersion?: string): Promise<string> {
  return invoke<string>("save_project_file", encodeProjectPacket(doc, path, undefined, diskVersion));
}

export async function importSpriteSheet(path: string, cellW: number, cellH: number): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("import_sprite_sheet", { path, cellW, cellH })).doc;
}

export type SmartSheetOptions = { mode: "grid"; cellW: number; cellH: number } | { mode: "autoDetect" };
export type WorkspaceProfile = {
  id: string; name: string; target: ExportTarget; autoSyncOnSave: boolean; fresh: boolean;
  outputDir: string; fileCount: number; firstFile: string | null;
};
export type SyncChoice = { path: string; modifiedAtMs: number; profileIds: string[] };
export type WorkspaceAsset = {
  profiles?: WorkspaceProfile[];
  path: string;
  relativePath: string;
  name: string;
  kind: typeof PROJECT_EXTENSION | "aseprite" | "png";
  modifiedAtMs: number;
  syncStatus: "synced" | "stale" | "unconfigured";
  width?: number;
  height?: number;
  frameCount?: number;
  tagCount?: number;
  thumbnailPng?: number[];
  error?: string;
};
export type BatchSyncEntry = { path: string; status: "synced" | "skipped" | "failed"; files: string[]; error?: string };
export type BatchSyncReport = { entries: BatchSyncEntry[] };
export type MacroStep =
  | { kind: "outline"; mode: OutlineMode; connectivity: 4 | 8; inner: boolean; thickness: 1 | 2; color: string }
  | { kind: "cleanup"; maxIslandSize: number }
  | { kind: "autoTrim"; margin: number }
  | { kind: "generateNormals"; bevel: number }
  | { kind: "syncAllProfiles" };
export type MacroDef = { name: string; steps: MacroStep[] };

export async function importAseprite(path: string): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("import_aseprite", { path })).doc;
}

export async function importGif(path: string): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("import_gif", { path })).doc;
}

export async function importSmartSheet(path: string, options: SmartSheetOptions): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("import_smart_sheet", { path, options })).doc;
}

export const scanWorkspace = (rootDir: string): Promise<WorkspaceAsset[]> =>
  invoke<WorkspaceAsset[]>("scan_workspace", { rootDir });

export type ProjectThumbnail = { width: number; height: number; frameCount: number; png: number[] };
export const recentProjectThumbnail = (path: string) =>
  invoke<ProjectThumbnail>("recent_project_thumbnail", { path });

export const validateWorkspace = (path: string, rules: import("./lint").LintRules): Promise<import("./lint").FileLintFindings[]> =>
  invoke<import("./lint").FileLintFindings[]>("validate_workspace", { path, rules });

export const batchSyncWorkspace = (rootDir: string, changedOnly: boolean, choices: SyncChoice[]): Promise<BatchSyncReport> =>
  invoke<BatchSyncReport>("batch_sync_workspace", { rootDir, changedOnly, choices });

/** A source project path can resolve relative export directories for sync steps. */
export async function runMacro(doc: PixelDocument, macroDef: MacroDef, projectPath?: string): Promise<DecodedPixelDocument> {
  const response = await invoke<ArrayBuffer>("run_macro", encodeProjectPacket(doc, projectPath, macroDef));
  return decodeProjectPacket(response).doc;
}

export const loadSettings = (): Promise<Settings> => invoke<Settings>("load_settings");
export const saveSettings = (settings: Settings): Promise<void> => invoke<void>("save_settings", { settings });
export const revealProjectFile = (path: string): Promise<void> => invoke<void>("reveal_project_file", { path });
export const readBinaryFile = (path: string): Promise<ArrayBuffer> => invoke<ArrayBuffer>("read_binary_file", { path });

export type InstallKind = "nsis" | "appBundle" | "portable" | "dev";
export type InstallInfo = {
  currentVersion: string;
  installKind: InstallKind;
  canSelfUpdate: boolean;
  releasesUrl: string;
};

export const updateInstallInfo = (): Promise<InstallInfo> => invoke<InstallInfo>("update_install_info");
export const openReleasesPage = (url?: string): Promise<void> => invoke<void>("open_releases_page", { url });

export type RecoverySnapshot = {
  docId: DocId; version?: number; modifiedAtMs: number; previous?: { version: number; modifiedAtMs: number }[];
  name?: string; path?: string; sourcePath?: string;
};

export type RestorePoint = {
  id: string; label: string; projectName: string; sourcePath: string | null; tabId: DocId;
  createdAtMs: number; bytes: number;
};

export const createRestorePoint = (doc: PixelDocument, label: string, tabId: DocId, sourcePath: string | null) =>
  invoke<RestorePoint>("create_restore_point", encodeProjectPacket(doc, JSON.stringify({ label, tabId, sourcePath })));

export const listRestorePoints = () => invoke<RestorePoint[]>("list_restore_points");
export const renameRestorePoint = (id: string, label: string) => invoke<void>("rename_restore_point", { id, label });
export const deleteRestorePoint = (id: string) => invoke<void>("delete_restore_point", { id });

export async function loadRestorePoint(id: string): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("load_restore_point", { id })).doc;
}

const pendingRecoveryWrites = new Map<DocId, Promise<void>>();

function enqueueRecoveryWrite(docId: DocId, write: () => Promise<void>): Promise<void> {
  const previous = pendingRecoveryWrites.get(docId);
  const next = (previous ? previous.catch(() => {}) : Promise.resolve()).then(write);
  pendingRecoveryWrites.set(docId, next);
  return next.finally(() => {
    if (pendingRecoveryWrites.get(docId) === next) pendingRecoveryWrites.delete(docId);
  });
}

export function saveRecoverySnapshot(docId: DocId, doc: PixelDocument): Promise<void> {
  return enqueueRecoveryWrite(docId, () => invoke<void>("save_recovery_snapshot", encodeProjectPacket(doc, docId)));
}

export const listRecoverySnapshots = (): Promise<RecoverySnapshot[]> =>
  invoke<RecoverySnapshot[]>("list_recovery_snapshots");

export async function loadRecoverySnapshot(docId: DocId, version = 0): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("load_recovery_snapshot", { docId, version })).doc;
}

export function clearRecoverySnapshot(docId: DocId): Promise<void> {
  return enqueueRecoveryWrite(docId, () => invoke<void>("clear_recovery_snapshot", { docId }));
}

export type LiveTabSummary = {
  id: string;
  name: string;
  tabTitle: string;
  path: string | null;
  width: number;
  height: number;
  frameCount: number;
  layerCount: number;
  activeFrame: number;
  activeLayer: number;
  dirty: boolean;
  revision: number;
  activeLayerId: string;
  drawing?: DrawingInfo;
};

export type AgentRequest = {
  requestId: string;
  streamId?: string | null;
  step?: StreamStep | null;
  path?: string | null;
  tabId?: string | null;
  expectedRevision?: number | null;
  durationMs?: number | null;
  expiresAtMs: number;
  readOnly: boolean;
  label?: string | null;
};

export const updateLiveSessionState = (activeTabId: string | null, agentTabId: string | null, tabs: LiveTabSummary[], readOnly: boolean): Promise<void> =>
  invoke<void>("update_live_session_state", { activeTabId, agentTabId, tabs, readOnly });

export const watchOpenPaths = (paths: string[]): Promise<void> =>
  invoke<void>("watch_open_paths", { paths });

export const markSelfSavedPath = (path: string): Promise<void> =>
  invoke<void>("mark_self_saved_path", { path });

export async function completeAgentOpRequest(
  request: AgentRequest, doc: PixelDocument, snapshot: { id: string; path: string | null; revision: number }, animate: boolean,
) {
  const { id: tabId, path, revision } = snapshot;
  const header = JSON.stringify({ requestId: request.requestId, tabId, path, revision, animate });
  const response = await invoke<ArrayBuffer>("complete_agent_op_request", encodeProjectPacket(doc, header));
  if (request.readOnly || !response.byteLength) return null;
  const { doc: candidate, destination: strokes } = decodeProjectPacket(response);
  return { candidate, strokes };
}

export const confirmAgentOpRequest = (requestId: string, revision: number, playback: DrawingOutcome | "instant"): Promise<void> =>
  invoke<void>("confirm_agent_op_request", { requestId, revision, playback });

export const confirmAgentStream = (requestId: string, reply: {
  action: StreamStep["action"]; streamId: string; tabId: string; nextSeq: number | null; opCount: number;
  previousRevision: number; revision: number; changed: boolean; autosave: StreamSave;
}): Promise<void> => invoke<void>("confirm_agent_stream", { requestId, reply: { ...reply, ok: true } });

export const rejectAgentOpRequest = (requestId: string, error: string): Promise<void> =>
  invoke<void>("reject_agent_op_request", { requestId, error });

export type AgentConnectInfo = {
  executablePath: string;
  liveBridgeActive: boolean;
  liveBridgePort: number | null;
  sessionFilePath: string;
  version: string;
  platform: string;
  skillMarkdown: string;
};

export const agentDrawingDemo = (tabId: string, label: string): Promise<void> =>
  invoke<void>("agent_drawing_demo", { tabId, label });

export const agentConnectInfo = (): Promise<AgentConnectInfo> =>
  invoke<AgentConnectInfo>("agent_connect_info");

export const exportSkillFile = (path: string): Promise<string> =>
  invoke<string>("export_skill_file", { path });

export const exportSkillArchive = (path: string): Promise<void> =>
  invoke<void>("export_skill_archive", { path });

export type BmfontExportPayload = {
  outputDir: string;
  options: {
    fontName: string;
    charset: string;
    autoAdvance: boolean;
    letterSpacing: number;
    spaceAdvance: number;
    padding: number;
  };
};

export type BmfontExportResult = {
  fntPath: string;
  pngPath: string;
  glyphCount: number;
  atlasWidth: number;
  atlasHeight: number;
};

export function exportBmfontPacket(doc: PixelDocument, payload: BmfontExportPayload): Promise<BmfontExportResult> {
  return invoke<BmfontExportResult>("export_bmfont_packet", encodeProjectPacket(doc, JSON.stringify(payload)));
}

export type StylePipelineOptions = {
  inputPath: string;
  outputDir: string;
  targetSide?: number | null;
  smartSlice?: boolean;
  palette?: string[];
  paletteFrom?: string | null;
  snapAlpha?: boolean;
  cleanupMaxIsland?: number;
  outlineColor?: string | null;
  outlineMode?: OutlineMode;
  autoTrimMargin?: number | null;
  exportPng?: boolean;
};

export type StylePipelineEntry = {
  input: string;
  outputPxp: string | null;
  outputPng: string | null;
  width: number;
  height: number;
  frameCount: number;
  success: boolean;
  error: string | null;
};

export type StylePipelineReport = {
  processed: number;
  succeeded: number;
  failed: number;
  paletteSize: number;
  entries: StylePipelineEntry[];
};

export const runStylePipeline = (options: StylePipelineOptions): Promise<StylePipelineReport> =>
  invoke<StylePipelineReport>("run_style_pipeline", { options });
