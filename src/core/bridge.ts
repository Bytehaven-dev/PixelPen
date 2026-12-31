import { AppError, toAppError, type Result } from "./errors";
import { recordDiagnostic } from "./diagnostics";
import type { AgentFailure, DrawingInfo, DrawingOutcome, StreamSave, StreamStep } from "./agentDrawing";
import type { AgentBrush, BrushSpec } from "./agentBrushes";
import type { brushPolicy } from "./agentBrushPolicy";
import type { AgentScopeInfo, AgentWriteMask } from "./agentWriteScope";
import { agentStreamUsesBaseRequest } from "./agentDrawing";
import { packAgentSnapshot, readAgentDelta } from "./agentDelta";
import { reuseMacroResult } from "./macroResult";
import { tryParseProjectJson } from "./projectJson";
import { clippedLayers, type ClippedLayer } from "./fileReview";
import { extractedEmissionVariant } from "./pbr/skinEmission";
import { branchCelIds, exportBranches } from "./pbr/exportBranches";
import { MAX_MANIFEST_BYTES, tryProjectBufferLayout, tryProjectWireManifest } from "./projectBudget";
import { projectError } from "./projectErrors";
import type { Size, TilemapBuffer, WireManifest } from "./projectBudget";
import { Channel, invoke } from "@tauri-apps/api/core";
import {
  materialMapsFromNormalMap, withMaterialMaps, MAX_UNIQUE_CEL_PIXELS, PROJECT_EXTENSION,
  TILE_FLIP_H, TILE_FLIP_V, TILE_INDEX_MASK, TILE_ROT_90,
} from "./types";
import type {
  CelId, DocId, ExportProfile, ExportTarget, MaterialMapsData, OutlineMode, PixelDocument,
  TilemapStore, TilePixelStore, DecodedPixelDocument,
} from "./types";
import type { Settings } from "./settings";

const PACKET_MAGIC = [0x50, 0x58, 0x50, 0x31]; // PXP1
const PACKET_PREFIX = 8;
const NATIVE_LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

type PacketHeader = { manifest: WireManifest; destination?: string; macroDef?: MacroDef; diskVersion?: string; clippedFrames?: unknown };
export const FILE_CHANGED = "PIXELPEN_FILE_CHANGED";
export const FILE_MISSING = "PIXELPEN_FILE_MISSING";
type BufferEntry = [id: CelId, size: Size];
const bufferBytes = ({ w, h }: Size) => w * h * 4;

function pixelOffset(headerLength: number): number {
  return Math.ceil((PACKET_PREFIX + headerLength) / 4) * 4;
}

function sortedBuffers(buffers: Map<CelId, Size>): BufferEntry[] {
  return [...buffers.keys()].sort().map((id) => [id, buffers.get(id)!]);
}

function packetLayout(manifest: WireManifest, maps: MaterialMapsData) {
  const measured = tryProjectBufferLayout(manifest, maps);
  if (!measured.ok) return measured;
  const { celSizes, tilemapSizes, tilePixelSizes, tilemapBuffers, pixels } = measured.value;
  if (pixels > MAX_UNIQUE_CEL_PIXELS) {
    return { ok: false as const, error: new AppError("LIMIT_EXCEEDED", "IPC 工程去重后的总像素数超出上限。") };
  }
  const cels = sortedBuffers(celSizes);
  const tilemaps = sortedBuffers(tilemapSizes);
  const tiles = sortedBuffers(tilePixelSizes);
  return { ok: true as const, value: { cels, tilemaps, tiles, byteLength: pixels * 4, tilemapBuffers } };
}

function validateTilemap(id: CelId, cells: Uint32Array, { size, tileIndices }: TilemapBuffer) {
  if (cells.length !== size.w * size.h) throw new AppError("CORRUPT_PROJECT", `IPC 瓦片地图缓冲尺寸与网格不符 · ${id}`);
  const indices = [...tileIndices];
  const reservedBits = ~(TILE_INDEX_MASK | TILE_FLIP_H | TILE_FLIP_V | TILE_ROT_90);
  for (const cell of cells) {
    const index = cell & TILE_INDEX_MASK;
    if ((cell & reservedBits) || (index !== 0 && indices.some((set) => !set.has(index)))) {
      throw new AppError("CORRUPT_PROJECT", `IPC 瓦片地图含无效的瓦片索引或标志位 · ${id}`);
    }
  }
}

/** PXP1 writes referenced RGBA Cels, LE u32 tilemaps, then tile RGBA, each in ASCII ID order. */
export function encodeProjectPacket(doc: PixelDocument, destination?: string, macroDef?: MacroDef, diskVersion?: string): ArrayBuffer {
  const result = tryEncodeProjectPacket(doc, destination, macroDef, diskVersion);
  if (!result.ok) throw result.error;
  return result.value;
}

export function tryEncodeProjectPacket(doc: PixelDocument, destination?: string, macroDef?: MacroDef, diskVersion?: string) {
  return tryEncodePacket(doc, destination, macroDef, diskVersion);
}

function tryEncodePacket(doc: PixelDocument, destination?: string, macroDef?: MacroDef, diskVersion?: string, extraIds?: string[]): Result<ArrayBuffer> {
  const { celStore, tilemapStore, tilePixelStore } = doc;
  const wire = tryProjectWireManifest(doc);
  if (!wire.ok) return wire;
  const manifest = wire.value;
  const measured = packetLayout(manifest, manifest.materialMaps);
  if (!measured.ok) return measured;
  const layout = measured.value;
  const header = encoder.encode(JSON.stringify({ manifest, destination, macroDef, diskVersion } satisfies PacketHeader));
  if (header.length > MAX_MANIFEST_BYTES) {
    const error = macroDef
      ? projectError("LIMIT_EXCEEDED", "工程描述与动作步骤合计超过 16 MiB 上限，请精简工程数据或减少动作步骤。",
        "The project metadata and action steps together exceed the 16 MiB limit. Reduce project data or use fewer steps.")
      : new AppError("LIMIT_EXCEEDED", "IPC 工程描述过大。");
    return { ok: false, error };
  }

  const start = pixelOffset(header.length);
  // Split or multi-skin temporary exports wrap PXP1 in PXM1. Append unique planes
  // in ASCII ID order, without a second copy of the project's pixel buffers.
  const prefix = extraIds ? 8 : 0;
  const planeSize = { w: doc.width, h: doc.height };
  const extraBytes = (extraIds?.length ?? 0) * bufferBytes(planeSize);
  if (layout.byteLength + extraBytes > MAX_UNIQUE_CEL_PIXELS * 4) {
    return { ok: false, error: new AppError("LIMIT_EXCEEDED", "IPC 工程去重后的总像素数超出上限。") };
  }
  const buffer = new ArrayBuffer(prefix + start + layout.byteLength + extraBytes);
  if (prefix) {
    new Uint8Array(buffer).set([0x50, 0x58, 0x4d, 0x31]);
    new DataView(buffer).setUint32(4, start + layout.byteLength, true);
  }
  const bytes = new Uint8Array(buffer, prefix);
  bytes.set(PACKET_MAGIC);
  const view = new DataView(buffer, prefix);
  view.setUint32(4, header.length, true);
  bytes.set(header, PACKET_PREFIX);
  let offset = start;
  function writePixels(entries: BufferEntry[], store?: TilePixelStore) {
    for (const [id, size] of entries) {
      const pixels = store?.get(id);
      if (!pixels || pixels.byteLength !== bufferBytes(size)) throw new AppError("CORRUPT_PROJECT", "工程像素数据缺失或尺寸不符 · " + id);
      bytes.set(pixels, offset);
      offset += pixels.byteLength;
    }
  }
  try {
    writePixels(layout.cels, celStore);
    for (const [id] of layout.tilemaps) {
      const cells = tilemapStore?.get(id);
      if (!cells) throw new AppError("CORRUPT_PROJECT", "工程缺少瓦片地图缓冲 · " + id);
      validateTilemap(id, cells, layout.tilemapBuffers.get(id)!);
      if (NATIVE_LITTLE_ENDIAN) {
        bytes.set(new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength), offset);
      } else {
        cells.forEach((cell, index) => view.setUint32(offset + index * 4, cell, true));
      }
      offset += cells.byteLength;
    }
    writePixels(layout.tiles, tilePixelStore);
    if (extraIds) writePixels(extraIds.map(id => [id, planeSize]), celStore);
  } catch (error) {
    return { ok: false, error: toAppError(error, "CORRUPT_PROJECT") };
  }
  return { ok: true, value: buffer };
}

/** Decode PXP1. RGBA and little-endian tilemap buffers are packet views. */
export function decodeProjectPacket(buffer: ArrayBuffer): { doc: DecodedPixelDocument; destination?: string; macroDef?: MacroDef; diskVersion?: string; clippedFrames?: unknown } {
  if (!(buffer instanceof ArrayBuffer)) {
    throw new AppError("INVALID_RESPONSE", "Expected a binary project packet.");
  }
  const bytes = new Uint8Array(buffer);
  if (bytes.length < PACKET_PREFIX || !PACKET_MAGIC.every((byte, index) => bytes[index] === byte)) {
    throw new AppError("CORRUPT_PROJECT", "IPC 工程数据标识无效。");
  }
  const view = new DataView(buffer);
  const headerLength = view.getUint32(4, true);
  const headerEnd = PACKET_PREFIX + headerLength;
  const start = pixelOffset(headerLength);
  if (headerLength > MAX_MANIFEST_BYTES || start > bytes.length
    || bytes.subarray(headerEnd, start).some((byte) => byte !== 0)) {
    throw new AppError("CORRUPT_PROJECT", "IPC 工程数据头无效。");
  }

  let text: string;
  try {
    text = decoder.decode(bytes.subarray(PACKET_PREFIX, headerEnd));
  } catch (cause) {
    throw new AppError("CORRUPT_PROJECT", "IPC 工程描述文件 UTF-8 无效。", { cause });
  }
  const parsed = tryParseProjectJson<PacketHeader>(text, true);
  if (!parsed.ok) throw parsed.error;
  const header = parsed.value;
  const manifest = header?.manifest;
  if (!manifest) throw new AppError("CORRUPT_PROJECT", "IPC 工程清单缺失。");
  const { destination, macroDef } = header;
  const { materialMaps, ...fields } = manifest;
  const maps = materialMapsFromNormalMap({
    enabled: materialMaps?.normalEnabled ?? false, cels: materialMaps?.cels?.normal ?? {},
  }, materialMaps);
  const measured = packetLayout(manifest, maps);
  if (!measured.ok) throw measured.error;
  const layout = measured.value;
  if (bytes.length - start !== layout.byteLength) throw new AppError("CORRUPT_PROJECT", "IPC 像素数据长度与工程不符。");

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
  return { doc, destination, macroDef, diskVersion: header.diskVersion, clippedFrames: header.clippedFrames };
}

function invokeWithSignal<T>(command: string, args?: Record<string, unknown> | ArrayBuffer, signal?: AbortSignal): Promise<T> {
  if (!signal) return invoke<T>(command, args);
  if (signal.aborted) return Promise.reject(new AppError("CANCELLED", "Operation cancelled."));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AppError("CANCELLED", "Operation cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
    invoke<T>(command, args).then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export const launchPath = (): Promise<string | null> => invoke<string | null>("launch_path");
export const takeFinderFiles = (): Promise<string[]> => invoke<string[]>("take_finder_files");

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

export type SaveTarget = { path: string; diskVersion: string };
export const inspectProjectTarget = (path: string) => invoke<SaveTarget>("inspect_project_target", { path });

export async function saveProject(path: string, doc: PixelDocument, diskVersion?: string, approveUpgrade = false): Promise<Result<string>> {
  const packet = tryEncodeProjectPacket(doc, path, undefined, diskVersion);
  if (!packet.ok) return packet;
  try {
    const version = await invoke<string>("save_project_file", packet.value,
      approveUpgrade ? { headers: { "x-pixelpen-upgrade-v1": "2" } } : undefined);
    if (typeof version !== "string" || !version.trim()) {
      return { ok: false, error: new AppError("INVALID_RESPONSE", "未收到工程写入版本，请核对磁盘文件。") };
    }
    return { ok: true, value: version };
  } catch (cause) { return { ok: false, error: toAppError(cause, "IO") }; }
}

export type WorkspaceProfile = {
  id: string; name: string; target: ExportTarget; autoSyncOnSave: boolean; fresh: boolean;
  outputDir: string; fileCount: number; firstFile: string | null; outputFiles?: string[];
  outputKeys?: { key: string; identity?: string }[];
};
export type SyncChoice = { path: string; modifiedAtMs: number; profileIds: string[]; checkOnlyIds?: string[] };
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
export type BatchSyncEntry = { path: string; status: "synced" | "skipped" | "failed"; files: string[]; error?: string; failedProfileIds?: string[] };
export type BatchSyncReport = { entries: BatchSyncEntry[] };
export type MacroStep =
  | { kind: "outline"; mode: OutlineMode; connectivity: 4 | 8; inner: boolean; thickness: 1 | 2; color: string }
  | { kind: "cleanup"; maxIslandSize: number }
  | { kind: "autoTrim"; margin: number }
  | { kind: "generateNormals"; bevel: number }
  | { kind: "syncAllProfiles" };
export type MacroDef = { name: string; steps: MacroStep[] };

export async function importAseprite(path: string, confirm: (layers: ClippedLayer[]) => Promise<boolean>): Promise<DecodedPixelDocument | undefined> {
  const { doc, clippedFrames } = decodeProjectPacket(await invoke<ArrayBuffer>("import_aseprite", { path }));
  const layers = clippedLayers(doc, clippedFrames);
  // Do not reopen a potentially different file after approval.
  if (layers.length && !await confirm(layers)) return;
  return doc;
}

export async function importGif(path: string): Promise<DecodedPixelDocument> {
  return decodeProjectPacket(await invoke<ArrayBuffer>("import_gif", { path })).doc;
}

export const scanWorkspace = (rootDir: string, signal?: AbortSignal): Promise<WorkspaceAsset[]> =>
  invokeWithSignal<WorkspaceAsset[]>("scan_workspace", { rootDir }, signal);

export type FolderSource = { path: string; diskVersion: string };
export type FolderMacroEntry = FolderSource & {
  relativePath: string;
  outputs: { profile: string; path: string; key: string; version: string | null }[];
  error?: string | null;
};
export const previewFolderMacro = (rootDir: string, definition: MacroDef, approved?: FolderSource[]) =>
  invoke<FolderMacroEntry[]>("preview_folder_macro", { rootDir, definition, approved });

export const runFolderMacroFile = (entry: FolderMacroEntry, definition: MacroDef) =>
  invoke<{ diskVersion: string; error: string | null; reports?: ProfileExportResult[] | null }>("run_folder_macro_file", { entry, definition });

export const saveMacroFile = (path: string, definition: MacroDef): Promise<void> =>
  invoke<void>("save_macro_file", { path, definition });

export type SnapOverlayRect = { x: number; y: number; width: number; height: number } | null;
export const setSnapOverlayRect = (rect: SnapOverlayRect): Promise<void> =>
  invoke<void>("set_snap_overlay_rect", { rect });

export type ProjectThumbnail = { width: number; height: number; frameCount: number; png: number[] };
export const recentProjectThumbnail = (path: string, signal?: AbortSignal) =>
  invokeWithSignal<ProjectThumbnail>("recent_project_thumbnail", { path }, signal);

export const validateWorkspace = (path: string, rules: import("./lint").LintRules, signal?: AbortSignal): Promise<import("./lint").FileLintFindings[]> =>
  invokeWithSignal<import("./lint").FileLintFindings[]>("validate_workspace", { path, rules }, signal);

export const batchSyncWorkspace = (rootDir: string, changedOnly: boolean, choices: SyncChoice[], signal?: AbortSignal): Promise<BatchSyncReport> =>
  invokeWithSignal<BatchSyncReport>("batch_sync_workspace", { rootDir, changedOnly, choices }, signal);

async function runMacroPacket(doc: PixelDocument, packet: ArrayBuffer, signal?: AbortSignal): Promise<PixelDocument> {
  const response = await invokeWithSignal<ArrayBuffer>("run_macro", packet, signal);
  return reuseMacroResult(doc, decodeProjectPacket(response).doc);
}

export async function tryRunMacro(doc: PixelDocument, macroDef: MacroDef, projectPath?: string, signal?: AbortSignal): Promise<Result<PixelDocument>> {
  const packet = tryEncodeProjectPacket(doc, projectPath, macroDef);
  if (!packet.ok) return packet;
  try {
    return { ok: true, value: await runMacroPacket(doc, packet.value, signal) };
  } catch (cause) { return { ok: false, error: toAppError(cause) }; }
}

/** Keep native publication details on rejection. The project path resolves relative sync directories. */
export async function runMacro(doc: PixelDocument, macroDef: MacroDef, projectPath?: string): Promise<PixelDocument> {
  return runMacroPacket(doc, encodeProjectPacket(doc, projectPath, macroDef));
}

export const loadSettings = (): Promise<Settings> => invoke<Settings>("load_settings");
/** Returns the current settings on conflict, or null when the write committed. */
export const saveSettings = (settings: Settings, expected: Settings): Promise<Settings | null> =>
  invoke<Settings | null>("save_settings", { settings, expected });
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

type RecoveryVersion = { version: number; modifiedAtMs: number; stamp?: string; fingerprint?: string };
export type RecoverySnapshot = {
  docId: DocId; version?: number; modifiedAtMs: number; stamp?: string; previous?: RecoveryVersion[];
  unverified?: boolean; fingerprint?: string;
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
const pendingRecoveryWrites = new Map<DocId, Promise<unknown>>();

function enqueueRecoveryWrite<T>(docId: DocId, write: () => Promise<T>, additional: DocId[] = []): Promise<T> {
  // A batch must wait behind every affected tab and block subsequent writes to all of them.
  const ids = [docId, ...additional];
  // The original caller observes rejection. Later operations still have to run.
  const previous = ids.map(id => pendingRecoveryWrites.get(id));
  const next = Promise.allSettled(previous).then(write);
  for (const id of ids) pendingRecoveryWrites.set(id, next);
  return next.finally(() => {
    for (const id of ids) if (pendingRecoveryWrites.get(id) === next) pendingRecoveryWrites.delete(id);
  });
}

export function saveRecoverySnapshot(docId: DocId, doc: PixelDocument): Promise<string> {
  return enqueueRecoveryWrite(docId, async () => {
    const packet = encodeProjectPacket(doc, docId);
    return invoke<string>("save_recovery_snapshot", docId.startsWith("agent-") ? await packAgentSnapshot(packet) : packet);
  });
}

type AcceptDraft = () => boolean | void | Promise<boolean | void>;

async function resolveAgentDraft(docId: DocId, accept: AcceptDraft): Promise<string | void> {
  let accepted: boolean;
  try {
    accepted = (await accept()) !== false;
  } catch (error) {
    // Keep the original ownership failure even if discarding the stage fails.
    await invoke<void>("resolve_agent_snapshot", { docId, accept: false })
      .catch(cleanup => recordDiagnostic("agent.discardStage", cleanup));
    throw error;
  }
  if (!accepted) {
    await invoke<void>("resolve_agent_snapshot", { docId, accept: false });
    return;
  }
  return invoke<string>("resolve_agent_snapshot", { docId, accept: true });
}

/** Validate ownership after the expensive archive write and before rotating
 * recovery versions. A discard must queue behind both phases of this step. */
export function saveAgentDraft(docId: DocId, doc: PixelDocument, accept: AcceptDraft): Promise<string | void> {
  return enqueueRecoveryWrite(docId, async () => {
    const packet = encodeProjectPacket(doc, "stage:" + docId);
    await invoke<void>("save_recovery_snapshot", await packAgentSnapshot(packet));
    return resolveAgentDraft(docId, accept);
  });
}

/** Reuse the candidate Rust computed and staged for this request instead of
 * encoding and compressing the project a second time. The ownership check runs
 * after staging and before the accepted archive rotates into place. */
export function saveAgentDraftFromRequest(requestId: string, docId: DocId, accept: AcceptDraft): Promise<string | void> {
  return enqueueRecoveryWrite(docId, async () => {
    await invoke<void>("stage_agent_draft", { requestId, docId });
    return resolveAgentDraft(docId, accept);
  });
}
export const listRecoverySnapshots = (fingerprintIds?: DocId[]): Promise<RecoverySnapshot[]> =>
  invoke<RecoverySnapshot[]>("list_recovery_snapshots", fingerprintIds ? { fingerprintIds } : undefined);

/** Include any rotation already queued for this tab before counting versions. */
export async function inspectRecoverySnapshots(ids: DocId[]) {
  await Promise.allSettled(ids.map(id => pendingRecoveryWrites.get(id)));
  return listRecoverySnapshots(ids);
}

export async function inspectRecoverySnapshot(docId: DocId) {
  return (await inspectRecoverySnapshots([docId])).find(row => row.docId === docId);
}

// Row identity changes whenever a stale review is refreshed. Remember the bytes
// shown for each slot without mutating React state or fingerprinting at startup.
const reviewedContent = new WeakMap<RecoverySnapshot, Map<number, string>>();

function rememberContent(row: RecoverySnapshot, version: number, digest: string): boolean {
  const known = reviewedContent.get(row) ?? new Map<number, string>();
  if (known.has(version) && known.get(version) !== digest) return false;
  known.set(version, digest);
  reviewedContent.set(row, known);
  return true;
}

export function rememberRecoveryVersions(row: RecoverySnapshot, current: RecoverySnapshot) {
  // Refresh checks the complete set synchronously before pinning any slot.
  // A caller bypassing that check must not replace or partially pin a review.
  if (!sameRecoveryVersions(row, current)) throw RECOVERY_CHANGED;
  for (const entry of recoverySet(current)) {
    if (entry.fingerprint) rememberContent(row, entry.version, entry.fingerprint);
  }
}

export async function loadRecoverySnapshot(docId: DocId, version = 0, source?: RecoverySnapshot): Promise<DecodedPixelDocument> {
  const result = await tryLoadRecoverySnapshot(docId, version, source);
  if (!result.ok) throw result.error;
  return result.value;
}

export async function tryLoadRecoverySnapshot(docId: DocId, version = 0, source?: RecoverySnapshot): Promise<Result<DecodedPixelDocument>> {
  const result = await tryOpenRecoverySnapshot(docId, version, false, source);
  if (!result.ok) return result;
  const { doc, fingerprint } = result.value;
  if (source && fingerprint && !rememberContent(source, version, fingerprint)) return { ok: false, error: RECOVERY_CHANGED };
  return { ok: true, value: doc };
}

export async function openRecoverySnapshot(docId: DocId, version: number, claim: boolean, source?: RecoverySnapshot) {
  const result = await tryOpenRecoverySnapshot(docId, version, claim, source);
  if (!result.ok) throw result.error;
  return result.value;
}

type OpenedRecovery = { doc: DecodedPixelDocument; ownedId?: DocId; fingerprint?: string };

export async function tryOpenRecoverySnapshot(docId: DocId, version: number, claim: boolean, source?: RecoverySnapshot): Promise<Result<OpenedRecovery>> {
  await Promise.allSettled([pendingRecoveryWrites.get(docId)]);
  const expected = source && recoverySet(source).find(entry => entry.version === version);
  const stale = { ok: false as const, error: RECOVERY_CHANGED };
  if (source && (source.docId !== docId || !expected)) return stale;
  let decoded: ReturnType<typeof decodeProjectPacket>;
  try {
    decoded = decodeProjectPacket(await invoke<ArrayBuffer>("load_recovery_snapshot",
      { docId, version, claim, expected: expected?.stamp ? expected : undefined }));
  } catch (cause) {
    const error = toAppError(cause, "IO");
    return error.code === "RECOVERY_CHANGED" ? stale : { ok: false, error };
  }
  const { doc, destination, diskVersion } = decoded;
  const fingerprint = diskVersion && /^[0-9a-f]{16}$/.test(diskVersion) ? diskVersion : undefined;
  // A parallel preview can pin the same slot while the native read is in flight.
  const pinned = source && reviewedContent.get(source)?.get(version);
  if ((expected?.fingerprint && expected.fingerprint !== fingerprint) || (pinned && pinned !== fingerprint)) return stale;
  return { ok: true, value: { doc, ownedId: claim && destination === docId ? docId : undefined, fingerprint } };
}
// Older callers use identity checks. Keep a single immutable value while
// reporting the same typed conflict as a rejection from the native loader.
export const RECOVERY_CHANGED = Object.freeze(new AppError("RECOVERY_CHANGED", "PIXELPEN_RECOVERY_CHANGED"));

function recoverySet(row: RecoverySnapshot): RecoveryVersion[] {
  const { version = 0, modifiedAtMs, stamp, fingerprint, previous = [] } = row;
  const known = reviewedContent.get(row);
  return [{ version, modifiedAtMs, stamp, fingerprint }, ...previous].map(entry =>
    known?.has(entry.version) ? { ...entry, fingerprint: known.get(entry.version) } : entry);
}

export function sameRecoveryVersions(reviewed: RecoverySnapshot, current?: RecoverySnapshot) {
  if (!current || reviewed.docId !== current.docId || reviewed.path || current.path
    || reviewed.unverified || current.unverified) return false;
  const expected = recoverySet(reviewed), actual = recoverySet(current);
  return expected.length === actual.length && expected.every((v, i) => v.version === actual[i].version
    && v.modifiedAtMs === actual[i].modifiedAtMs && v.stamp === actual[i].stamp
    && (!v.fingerprint || v.fingerprint === actual[i].fingerprint));
}

/** User-approved discards carry the entire reviewed set. Automatic cleanup
 * of a tab's own temporary backup does not depend on the recovery dialog. */
export async function clearRecoverySnapshot(docId: DocId, reviewed?: RecoverySnapshot,
  additional: { docId: DocId; reviewed?: RecoverySnapshot }[] = []): Promise<void> {
  if (!reviewed && !additional.length) {
    // Automatic cleanup of the stream's own archive has no review to compare.
    return enqueueRecoveryWrite(docId, () => invoke<void>("clear_recovery_snapshot", { docId }));
  }
  const result = await tryClearRecoverySnapshot(docId, reviewed, additional);
  if (!result.ok) throw result.error.cause === RECOVERY_CHANGED ? RECOVERY_CHANGED : result.error;
}

export function tryClearRecoverySnapshot(docId: DocId, reviewed?: RecoverySnapshot,
  additional: { docId: DocId; reviewed?: RecoverySnapshot }[] = []): Promise<Result<void>> {
  return enqueueRecoveryWrite(docId, async (): Promise<Result<void>> => {
    const rows = [{ docId, reviewed }, ...additional];
    const checked = rows.filter(row => row.reviewed);
    try {
      if (checked.length) {
        // Already inside these queues. The native transaction also verifies the
        // exact files it moved, including replacements made after this scan.
        const current = await listRecoverySnapshots(checked.map(row => row.docId));
        for (const row of checked) {
          if (row.reviewed && !sameRecoveryVersions(row.reviewed, current.find(entry => entry.docId === row.docId))) {
            // Keep ownership on this result, never on the shared legacy sentinel.
            return { ok: false, error: new AppError("RECOVERY_CHANGED", RECOVERY_CHANGED.message,
              { details: { docId: row.docId }, cause: RECOVERY_CHANGED }) };
          }
        }
      }
      const [first, ...rest] = rows.map(row => ({ docId: row.docId,
        expectedVersions: row.reviewed && recoverySet(row.reviewed) }));
      await invoke<void>("clear_recovery_snapshot", { ...first, additional: rest.length ? rest : undefined });
      return { ok: true, value: undefined };
    } catch (cause) {
      return { ok: false, error: toAppError(cause, "IO") };
    }
  }, additional.map(row => row.docId));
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
  brushPolicy?: ReturnType<typeof brushPolicy>;
  agentLocked?: boolean;
  writeScope?: AgentScopeInfo;
};

export type AgentRequest = {
  requestId: string;
  callerId?: string;
  operationId?: string;
  structural?: boolean;
  stopStream?: boolean;
  checkWrite?: boolean;
  streamId?: string | null;
  step?: StreamStep | null;
  path?: string | null;
  tabId?: string | null;
  expectedRevision?: number | null;
  durationMs?: number | null;
  expiresAtMs: number;
  readOnly: boolean;
  label?: string | null;
  compare?: boolean | null;
  open?: boolean | null;
  create?: import("./agentProjects").AgentCreate;
};

export const updateLiveSessionState = (activeTabId: string | null, agentTabId: string | null, tabs: LiveTabSummary[], readOnly: boolean, reviewMode = false): Promise<void> =>
  invoke<void>("update_live_session_state", { activeTabId, agentTabId, tabs, readOnly, reviewMode });

export const watchOpenPaths = (paths: string[]): Promise<void> =>
  invoke<void>("watch_open_paths", { paths });

export const markSelfSavedPath = (path: string): Promise<void> =>
  invoke<void>("mark_self_saved_path", { path });

export type AgentStreamBaseHeader = {
  brushPlan?: readonly BrushSpec[];
  acceptedSeq?: number;
  requestId: string; tabId: string; path: string | null; revision: number; animate: boolean; streamDelta?: boolean;
  writeScope?: AgentWriteMask;
};

/** Compact append request. Rust looks up the confirmed previous project cached
 * for (tabId, streamId) and replies with the same PXD1/PXP1 payload as before. */
export function encodeAgentStreamBaseRequest(header: AgentStreamBaseHeader, streamId: string, seq?: number | null): ArrayBuffer {
  const bytes = encoder.encode(JSON.stringify({
    format: "pixelpen-stream-base-v1",
    requestId: header.requestId,
    tabId: header.tabId,
    path: header.path,
    revision: header.revision,
    animate: header.animate,
    streamDelta: true,
    writeScope: header.writeScope,
    brushPlan: header.brushPlan,
    streamId,
    seq,
  }));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

type AgentSnapshot = { id: string; path: string | null; revision: number; acceptedSeq?: number };
type AgentCandidate = { candidate: PixelDocument; strokes?: string } | null;

/** Original Promise contract. The editor consumes the typed result below. */
export async function completeAgentOpRequest(request: AgentRequest, doc: PixelDocument, snapshot: AgentSnapshot,
  animate: boolean, writeScope?: AgentWriteMask) {
  const result = await tryCompleteAgentOpRequest(request, doc, snapshot, animate, writeScope);
  if (!result.ok) throw result.error;
  return result.value;
}

export async function tryCompleteAgentOpRequest(request: AgentRequest, doc: PixelDocument, snapshot: AgentSnapshot,
  animate: boolean, writeScope?: AgentWriteMask, check?: () => AgentFailure | undefined,
  brushPlan?: readonly BrushSpec[]): Promise<Result<AgentCandidate>> {
  const { id: tabId, path, revision } = snapshot;
  const header = { requestId: request.requestId, tabId, path, revision, animate, streamDelta: !!request.step, writeScope, brushPlan, acceptedSeq: snapshot.acceptedSeq };
  async function send(packet: ArrayBuffer): Promise<Result<ArrayBuffer>> {
    const blocked = check?.();
    if (blocked) return blocked;
    try {
      const value = await invoke<ArrayBuffer>("complete_agent_op_request", packet);
      return value instanceof ArrayBuffer ? { ok: true, value }
        : { ok: false, error: new AppError("INVALID_RESPONSE", "Expected a binary Agent response.") };
    } catch (cause) {
      return { ok: false, error: toAppError(cause) };
    }
  }
  let response = agentStreamUsesBaseRequest(request)
    ? await send(encodeAgentStreamBaseRequest(header, request.streamId!, request.step?.seq)) : undefined;
  // Only a compact cache miss leaves the pending action unconsumed. Recheck
  // ownership before encoding and again after asynchronous compression.
  if (!response || (!response.ok && response.error.code === "STREAM_CACHE_MISS")) {
    const blocked = check?.();
    if (blocked) return blocked;
    const packet = tryEncodeProjectPacket(doc, JSON.stringify(header));
    if (!packet.ok) return packet;
    response = await send(request.step ? await packAgentSnapshot(packet.value) : packet.value);
  }
  if (!response.ok) return response;
  if (request.readOnly || !response.value.byteLength) return { ok: true, value: null };
  const fullResponse = (packet: ArrayBuffer) => {
    const { doc: candidate, destination: strokes } = decodeProjectPacket(packet);
    return { candidate: request.step ? reuseMacroResult(doc, candidate) : candidate, strokes };
  };
  if (request.step) {
    try {
      return { ok: true, value: readAgentDelta(doc, response.value) ?? fullResponse(response.value) };
    } catch (cause) {
      // Even the packet magic may be damaged. Fetch the pending result once,
      // without sending either a new operation or the old snapshot.
      recordDiagnostic("agent.delta.retry", cause, tabId);
      const retry = encoder.encode("PXC1" + JSON.stringify({ requestId: request.requestId, tabId, revision }));
      response = await send(retry.buffer);
      if (!response.ok) return response;
    }
  }
  try {
    return { ok: true, value: fullResponse(response.value) };
  } catch (cause) {
    return { ok: false, error: toAppError(cause, "INVALID_RESPONSE") };
  }
}

/** Live comparison sends the current document plus an optional baseline in one
 * IPC body: [u32 LE current length][current PXP1][baseline PXP1?]. */
export async function completeAgentCompareRequest(
  request: AgentRequest, doc: PixelDocument, baseline: PixelDocument | null,
  snapshot: { id: string; path: string | null; revision: number; acceptedSeq?: number },
) {
  const { id: tabId, path, revision } = snapshot;
  const header = JSON.stringify({ requestId: request.requestId, tabId, path, revision, animate: false, acceptedSeq: snapshot.acceptedSeq } satisfies AgentStreamBaseHeader);
  const current = encodeProjectPacket(doc, header);
  const base = baseline ? encodeProjectPacket(baseline) : null;
  const combined = new ArrayBuffer(4 + current.byteLength + (base?.byteLength ?? 0));
  new DataView(combined).setUint32(0, current.byteLength, true);
  const bytes = new Uint8Array(combined);
  bytes.set(new Uint8Array(current), 4);
  if (base) bytes.set(new Uint8Array(base), 4 + current.byteLength);
  await invoke<void>("complete_agent_compare_request", await packAgentSnapshot(combined));
}

/** Resolve a request whose reply the editor computes itself (live_open). */
/** Check a pending approval, or claim the write once at the last asynchronous boundary. */
export const checkAgentWrite = (requestId: string, commit: boolean): Promise<void> =>
  invoke<void>("check_agent_write", { requestId, commit });

export const confirmAgentRequest = (requestId: string, reply: Record<string, unknown>): Promise<void> =>
  invoke<void>("confirm_agent_stream", { requestId, reply: { ...reply, ok: true } });

export const confirmAgentOpRequest = (requestId: string, revision: number, playback: DrawingOutcome | "instant"): Promise<void> =>
  invoke<void>("confirm_agent_op_request", { requestId, revision, playback });

export const confirmAgentStream = (requestId: string, reply: {
  brushes?: readonly (AgentBrush & { applied?: boolean })[];
  action: StreamStep["action"]; streamId: string; tabId: string; nextSeq: number | null; opCount: number;
  previousRevision: number; revision: number; changed: boolean; autosave: StreamSave;
}): Promise<{ clippedWrites?: number } | void> => invoke("confirm_agent_stream", { requestId, reply: { ...reply, ok: true } });

export const rejectAgentOpRequest = (requestId: string, error: string, info?: {
  code?: string; retryable?: boolean; details?: unknown;
}): Promise<void> => invoke<void>("reject_agent_op_request", { requestId, error, ...info });
export type McpStatusCheck = { atMs: number; mcpVersion: string | null };
export type AgentConnectInfo = {
  executablePath: string;
  liveBridgeActive: boolean;
  liveBridgePort: number | null;
  discoveryState?: "current" | "inactive" | "otherWindow" | "unavailable";
  lastStatusCheck?: McpStatusCheck | null;
  sessionFilePath: string;
  version: string;
  platform: string;
  skillMarkdown: string;
};

export type AgentAuditEntry = {
  atMs: number;
  tabId: string | null;
  label: string | null;
  source: "stream" | "apply" | "open" | "create" | "compare";
  opCount: number;
  result: "ok" | "error";
  revision: number | null;
  errorCode: string | null;
};

export const agentAuditLog = (): Promise<AgentAuditEntry[]> => invoke<AgentAuditEntry[]>("agent_audit_log");

export const agentDrawingDemo = (tabId: string, label: string): Promise<void> =>
  invoke<void>("agent_drawing_demo", { tabId, label });

export const agentConnectInfo = (): Promise<AgentConnectInfo> =>
  invoke<AgentConnectInfo>("agent_connect_info");

export type McpClient = "codex" | "antigravity" | "dshDesktop" | "dshWeb";
export type McpClientInfo = {
  client: McpClient;
  installed: boolean;
  hasConfig: boolean;
  configPath: string;
  previousCommand: string | null;
  entry: "missing" | "ready" | "outdated" | "disabled" | "conflict" | "invalid" | "unsupported" | "inaccessible";
  revision: string;
  canConfigure: boolean;
  canUndo: boolean;
  lastSeen?: McpStatusCheck | null;
  staleProcessCount?: number;
  receipt: { outcome: "verified" | "unknownClient" | "differentClient" | "differentVersion"; atMs: number } | null;
};

export const discoverMcpClients = () => invoke<McpClientInfo[]>("discover_mcp_clients");
export const changeMcpClient = ({ client, revision }: McpClientInfo, action: "configure" | "undo") =>
  invoke<McpClientInfo[]>("change_mcp_client", { client, revision, action });
export const beginMcpCheck = ({ client, revision }: McpClientInfo) =>
  invoke<string>("begin_mcp_check", { client, revision });

export const exportSkillFile = (path: string, lang: "zh" | "en"): Promise<string> =>
  invoke<string>("export_skill_file", { path, lang });

export const exportSkillArchive = (path: string, lang: "zh" | "en"): Promise<void> =>
  invoke<void>("export_skill_archive", { path, lang });

export type OneOffExport = {
  paletteMode?: "diffuse" | "variants" | "lut";
  variantId?: string;
  asepriteFormat?: "hash" | "array";
  frame?: number;
  tagId?: string;
};

export type PlannedOutput = {
  path: string;
  key?: string;
  identity?: string;
  size: [number, number] | null;
  firstFrame: number;
  lastFrame: number;
  version: string | null;
  conflict: "duplicate" | "notFile" | "symlink" | "readOnly" | null;
};

type ProfileExportResult = {
  code?: string; profileId: string; profileName: string; success: boolean; elapsedMs: number; files: string[]; error: string | null;
};

function exportPacket(doc: PixelDocument, path: string | null, profile: ExportProfile, options: OneOffExport,
  approved?: PlannedOutput[], sync?: true) {
  const emissionVariant = extractedEmissionVariant(doc, options.variantId);
  const materialBranches = exportBranches.get(doc);
  const destination = JSON.stringify({ path, options: { ...options, emissionVariant, materialBranches }, approved, sync });
  return tryEncodePacket({ ...doc, exportProfiles: [profile] }, destination, undefined, undefined,
    materialBranches && branchCelIds(materialBranches));
}

// A locally rejected packet must never reach a native writer. Use the same
// blocked-plan and failed-publication paths as the native output review.
type BlockedSync = { error: string; reserved: Pick<PlannedOutput, "path" | "key" | "identity">[] };
async function previewPacket(packet: Result<ArrayBuffer>): Promise<PlannedOutput[] | BlockedSync> {
  if (!packet.ok) return { error: packet.error.message, reserved: [] };
  return invoke<PlannedOutput[] | BlockedSync>("preview_export_profile", packet.value);
}

async function publishPacket(packet: Result<ArrayBuffer>, profile: ExportProfile): Promise<ProfileExportResult> {
  if (!packet.ok) return {
    profileId: profile.id, profileName: profile.name, success: false, elapsedMs: 0, files: [],
    error: packet.error.message, code: packet.error.code,
  };
  return invoke<ProfileExportResult>("publish_export_profile", packet.value);
}

export function previewExportProfile(doc: PixelDocument, path: string | null, profile: ExportProfile, options: OneOffExport) {
  return previewPacket(exportPacket(doc, path, profile, options));
}

export function publishExportProfile(doc: PixelDocument, path: string | null, profile: ExportProfile, options: OneOffExport, approved: PlannedOutput[]) {
  return publishPacket(exportPacket(doc, path, profile, options, approved), profile);
}

// Only the export dialog authorizes overwriting foreign engine assets. A save
// batch or a retry pins versions but never grants this permission.
export function previewSyncProfile(doc: PixelDocument, path: string | null, profile: ExportProfile) {
  return previewPacket(exportPacket(doc, path, profile, {}, undefined, true));
}

export function publishSyncProfile(doc: PixelDocument, path: string | null, profile: ExportProfile, outputs: PlannedOutput[]) {
  return publishPacket(exportPacket(doc, path, profile, {}, outputs, true), profile);
}

export async function syncAllProfiles(doc: PixelDocument, path?: string, headers?: Record<string, string>): Promise<Result<ProfileExportResult[]>> {
  const packet = tryEncodeProjectPacket(doc, path);
  if (!packet.ok) return packet;
  return { ok: true, value: await invoke<ProfileExportResult[]>("sync_all_profiles", packet.value, headers ? { headers } : undefined) };
}

export const previewBmfontOutput = (outputDir: string, fontName: string) =>
  invoke<PlannedOutput[]>("preview_bmfont_output", { outputDir, fontName });

export type BmfontExportPayload = {
  approved: PlannedOutput[];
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
  retry: AssetOutput[];
};

export type AssetOutput = { input: string; inputKey: string; inputVersion: string; directoryKey: string; outputPxp: string; outputPng: string | null };
export type StylePipelineProgress = { completed: number; total: number; file: string | null };

export const previewStylePipeline = (options: StylePipelineOptions): Promise<AssetOutput[]> =>
  invoke<AssetOutput[]>("preview_style_pipeline", { options });

export async function runStylePipeline(options: StylePipelineOptions, approved?: AssetOutput[],
  retry?: AssetOutput[], progress?: (value: StylePipelineProgress) => void): Promise<StylePipelineReport> {
  const onProgress = new Channel<StylePipelineProgress>(progress);
  try {
    return await invoke<StylePipelineReport>("run_style_pipeline", { options, approved, retry, onProgress });
  } finally {
    // A queued progress event from this invocation must not reach a later batch.
    onProgress.onmessage = () => {};
  }
}
