import { isTauri } from "@tauri-apps/api/core";
import type { FloatingEdit, PaintTarget } from "../Drawing";
import { decodeLocalImage, type ArtworkPatch } from "../Artwork";
import { compositeFrame, type StrokeComposite, type StrokeCompositor } from "../core/compositor";
import type { AnnotationMode } from "../components/MetadataOverlay";
import type { PbrLightingView, TileLightView } from "../components/TileLightPanel";
import type { TemporaryAudio } from "../components/Timeline/AudioTrack";
import type { MotionPreview } from "../components/MotionPanel";
import { needsMapViewport } from "../core/tiles/mapViewport";
import { tilePaletteForDocument, type TilemapPaletteView } from "../core/tiles/palette";
import type { InspectorChoice, InspectorPositions } from "../core/inspector";
import type { LayerSolo } from "../core/layers";
import { newRasterLayer } from "../core/layers/edit";
import type { LayerListState } from "../core/layers/layerList";
import type { LayerSelection } from "../core/layers/multi";
import { defaultGuidesState, type GuidesState } from "../core/guides";
import type { FootCheck } from "../core/motion/footContact";
import type { MotionTracking } from "../core/motion/motionPath";
import { DEFAULT_ONION_SETTINGS, type OnionSettings } from "../core/timeline/onion";
import { MAX_DEFAULT_FPS, normalizeDurationMs, type PreviewLoop } from "../core/timeline/playback";
import type { PositionPlan } from "../core/timeline/ops";
import type { IsolatedPreview } from "../core/fx/cleanup";
import type { OperationKind } from "../core/fx/rasterJob";
import type { SelectionOperation } from "../Dialogs";
import { defaultMetadata, defaultTileConfig, getMaterialMaps, materialMapsFromNormalMap, MAX_EDITABLE_MAP_SIDE, PROJECT_FORMAT, PROJECT_VERSION } from "../core/types";
import { AppError, toAppError, type Result } from "../core/errors";
import { toUserMessage } from "../core/errorMessages";
import type { LayerId, MaterialChannel, PixelDocument, Pixels, Point, Rect, SelectionMask } from "../core/types";
import { PALETTE_PRESETS } from "../core/palette/presets";
import type { RgbaImage } from "../core/palette/color";
import { materialChannelEnabled } from "../core/pbr/materialOps";
import { material3DChannels } from "../core/material3d/types";
import { canPreviewLighting } from "../core/pbr/lightingView";
import { rasterCelAccess } from "../core/selection/rasterTargets";
import { intersectRects } from "../core/drawing/geometry";
import { transformMetadata, type MetadataTransform } from "../core/metadata";
import type { SymmetryOptions } from "../core/drawing/symmetry";
import { canvasBrushes, canvasSizeError } from "../core/canvasSize";
import { tryPixelCapacity } from "../core/projectBudget";
import type { CanvasCrop } from "../core/fx/canvasOps";
import type { Settings } from "../core/settings";
import { normalizeRecentFiles, tryStartupSettings } from "../core/settings";
import type { DocTab } from "../core/workspace";
import { resolveTool } from "../shortcuts";
import { basename } from "../native";
import * as bridge from "../core/bridge";
import { label } from "../ui";

export type Answer = "save" | "keep" | "discard" | "cancel";
export type CloseRecovery = { sourcePath?: string; versions?: number };
export type Modal = { kind: "home" | "new" | "resize" | "keys" | "dither" | "ramp" | "settings" | "update" | "license" | "motion" | "batch" | "pixelate" | "pixelText" | "brushes" | "agentConnect" | "bmfont" | "stylePipeline" | "artCheck" }
  | { kind: "alignFrames"; tabId: string; selected: readonly string[]; mode?: "bottom" | "pivotCenter" }
  | { kind: "compare"; agent?: boolean }
  | { kind: "sprites"; capture: boolean; snapshot?: DocTab; frameIds: string[]; layerIds: string[]; variant: string | null }
  | { kind: "largeMap"; doc: PixelDocument; done?: () => void }
  | { kind: "saves"; focusId?: string; review: boolean }
  | { kind: "export"; slotItems?: boolean; profileId?: string; currentPng?: boolean }
  | { kind: "materialExport" }
  | { kind: "liveFx"; layerId: LayerId }
  | { kind: "flatten"; snapshot: DocTab; hiddenCount: number }
  | { kind: "deleteLayers"; snapshot: DocTab; ids: LayerId[]; count: number; hiddenCount: number }
  | { kind: "pixelTextAt"; point: Point }
  | { kind: "modifySelection"; operation: SelectionOperation }
  | { kind: "isolated"; snapshot: DocTab; preview: IsolatedPreview; scope: string }
  | { kind: "footCheck" }
  | { kind: "motionMove"; frame: number; visible: PositionPlan; all?: PositionPlan }
  | { kind: "motionPreview"; snapshot: DocTab; preview: MotionPreview }
  | { kind: "color"; target: "fg" | "bg" | number }
  | { kind: "sheet"; mode: "grid" | "smart" }
  | { kind: "pngSequence"; paths: string[] }
  | { kind: "operation"; operation: OperationKind }
  | { kind: "variant"; id?: string }
  | { kind: "confirm"; tabId: string; name: string; path: string | null; conflict?: boolean; recovery?: CloseRecovery;
      progress?: { index: number; total: number }; resolve: (answer: Answer) => void }
  | { kind: "recovery"; recoveryId?: string }
  | { kind: "restorePoints" };

export type EditTarget = Pick<DocTab, "id" | "revision" | "activeFrame" | "activeLayer" | "selection">;
export type ModalState = Modal & { owner?: { id: string; target?: EditTarget } };

export function bindModal(next: Modal, current?: DocTab): ModalState {
  if (!current) return next;
  const { id, revision, activeFrame, activeLayer, selection } = current;
  switch (next.kind) {
    // Brushes and export can apply repeatedly. Alignment follows stable frame
    // IDs, recalculates its plan and rejects missing frames in the dialog.
    case "brushes": case "export": case "materialExport": case "alignFrames":
      return { ...next, owner: { id } };
    case "color":
      if (typeof next.target !== "number") return next;
      break;
    case "operation":
      if (next.operation === "template") return next;
      break;
    case "resize": case "variant": case "liveFx": case "batch": case "modifySelection":
    case "pixelTextAt": case "motion": case "motionMove": case "bmfont": case "footCheck":
      break;
    default: return next;
  }
  return { ...next, owner: { id, target: { id, revision, activeFrame, activeLayer, selection } } };
}

export type EditorView = InspectorChoice & LayerListState & {
  materialDisplay?: import("../core/materialControls").MaterialDisplay;
  inspectPausedNormalsAt?: number;
  surfaceDisplay?: import("../core/materialControls").MaterialDisplay;
  normalBrush?: import("../core/normal/brush").NormalBrushMode;
  spriteLighting?: boolean;
  materialSession?: object;
  materialHidden?: boolean;
  materialTile?: number;
  materialCursor?: { x: number; y: number };
  materialNormal?: string;
  renamingLayer?: LayerId | null;
  locatedLayer?: { id: LayerId };
  layerSelection?: LayerSelection;
  inspectorScroll: InspectorPositions;
  tile: TileLightView; symmetry: SymmetryOptions; guides: GuidesState; grid: boolean; dark: boolean | null;
  frameDiff: boolean;
  footCheck?: FootCheck;
  temporaryAudio?: TemporaryAudio;
  pbr: PbrLightingView | null; tiles: TilemapPaletteView; motion: MotionTracking;
  variant: string | null; liveRecolor: boolean; solo: LayerSolo | null;
  annotation: AnnotationMode; annotationName: string; hold: boolean; annotationsVisible: boolean;
  previewLoop?: PreviewLoop; previewRate?: number; timelineZoom?: number;
  /** Only a newly created single-frame canvas gets the one-shot compact mode. */
  timelineMode?: "auto" | "expanded" | "collapsed";
  hidden: ReadonlySet<string>; annotationId: string | null; timelineTag: string | null; onionEnabled: boolean; onion: OnionSettings;
};
export type SyncResult = { profileId: string; profileName: string; success: boolean; elapsedMs: number; files: string[]; error: string | null; code?: string };
export type SyncState = { running: boolean; revisions: Record<string, string> };
export type CloseState = { closing: string | null; quitting: boolean; finalizing: boolean };
export type SaveAsTarget = { committedPath?: string };
export type QueuedFileJob<T = unknown> = Promise<T> & { saveAs?: SaveAsTarget };
export type ClipboardSource = { image: FloatingEdit['image']; selected: SelectionMask };
export type HubState = { root: string | null; assets: bridge.WorkspaceAsset[]; query: string;
  activity: "idle" | "scanning" | "syncing"; message?: string; error?: string };

export const runtime = isTauri();
export const blankPixels = (w: number, h: number): Pixels => new Uint8ClampedArray(w * h * 4);
export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
export const fullCanvas = (doc: PixelDocument): Rect => ({ x: 0, y: 0, w: doc.width, h: doc.height });
export const errorMessage = toUserMessage;

export function freshDocument(name: string, width: number, height: number, fps = 8): PixelDocument {
  const normalMap = { enabled: false, cels: {} };
  fps = Math.min(MAX_DEFAULT_FPS, fps);
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, name, width, height, fps, activeFrame: 0, activeLayer: 0,
    layers: [newRasterLayer("lyr_0", label("图层 1", "Layer 1"))],
    frames: [{ id: "frm_0", cels: {}, durationMs: normalizeDurationMs(1000 / fps), events: [] }],
    celStore: new Map(), tilemapStore: new Map(), tilePixelStore: new Map(),
    palette: [...PALETTE_PRESETS[0].colors], paletteVariants: [], tags: [], tilesets: [],
    metadata: defaultMetadata(), tileConfig: defaultTileConfig(), normalMap,
    materialMaps: materialMapsFromNormalMap(normalMap), exportProfiles: [] };
}

export function initialView(doc: PixelDocument): EditorView {
  const activeMap = doc.layers[doc.activeLayer];
  // Reload and history can turn a 2D tab into a material project without recreating the view.
  return { inspector: doc.material3d ? "light" : "paint", materialSession: {},
    inspectMap: activeMap?.kind === "tilemap", inspectorScroll: new Map(), tile: { sandbox: { current: null }, wrapOpacity: 0.4, showGuide: true,
    gridPlacement: { offsetX: 0, offsetY: 0, spacingX: 0, spacingY: 0 } },
    pbr: null, tiles: tilePaletteForDocument(doc), motion: { target: null, radius: 6, visible: false },
    symmetry: { mode: "none" }, guides: defaultGuidesState(), grid: false, dark: null, frameDiff: false,
    variant: null, liveRecolor: false, solo: null, annotation: "pivot", annotationName: "", hold: false, annotationsVisible: false,
    hidden: new Set(), annotationId: null, timelineTag: null, onionEnabled: false, onion: { ...DEFAULT_ONION_SETTINGS } };
}

export function currentDoc(tab: DocTab): PixelDocument {
  const { doc, activeFrame, activeLayer } = tab;
  return doc.activeFrame === activeFrame && doc.activeLayer === activeLayer ? doc : { ...doc, activeFrame, activeLayer };
}

export function matchesEditTarget(current: DocTab | undefined, before: EditTarget) {
  return current?.id === before.id && current.revision === before.revision && current.selection === before.selection
    && current.activeFrame === before.activeFrame && current.activeLayer === before.activeLayer;
}

export type FrameStroke = {
  doc: PixelDocument;
  frame: number;
  layerId: LayerId;
  variant: string | null;
  refs: ReadonlyMap<string, RgbaImage> | undefined;
  diffuse: StrokeCompositor;
  visual?: StrokeCompositor;
  patch?: ArtworkPatch;
};

export type StrokePreview = {
  cache: FrameStroke;
  target: PaintTarget;
  diffuse: StrokeComposite;
  visual?: StrokeComposite;
};

export function checkCanvasBudget(w: number, h: number, doc: PixelDocument): Result<void> {
  const issue = canvasSizeError(w, h, doc);
  return issue ? { ok: false, error: new AppError("INVALID_INPUT", issue) } : { ok: true, value: undefined };
}

/** Check a proposed edit or open before replacing any editor state. */
export function checkEditorSize(doc: PixelDocument): Result<void> {
  let error: AppError | undefined;
  const material = doc.material3d;
  if (material) {
    const ids = material3DChannels.map(channel => material.layers?.[channel]);
    if (new Set(ids).size !== ids.length || ids.some(id => !id || !doc.layers.some(layer => layer.id === id && layer.kind === "raster"))) {
      error = new AppError("INVALID_INPUT", "Material source layers are required.", { messageKey: "error.materialSource" });
    } else if (material.atlas && (!Number.isInteger(material.tileSize) || material.tileSize <= 0
      || doc.width % material.tileSize || doc.height % material.tileSize)) {
      error = new AppError("INVALID_INPUT", "Atlas dimensions must be multiples of the tile size.", { messageKey: "error.atlasSize" });
    }
  }
  if (!error && needsMapViewport(doc)) error = new AppError("LIMIT_EXCEEDED", "Map exceeds the editable dimensions.", {
    messageKey: "error.mapPreview", params: { limit: MAX_EDITABLE_MAP_SIDE },
  });
  return error ? { ok: false, error } : { ok: true, value: undefined };
}

export function pixelsForFrame(doc: PixelDocument, frameId: string, layerId: string | null, channel: MaterialChannel = "normal") {
  const frame = doc.frames.find(({ id }) => id === frameId);
  if (!frame) return {};
  const id = layerId === null ? getMaterialMaps(doc).cels[channel][frameId] : frame.cels[layerId];
  return { id, buffer: id ? doc.celStore.get(id) : undefined };
}

export function canPaintMaterial(doc: PixelDocument, channel: MaterialChannel) {
  return canPreviewLighting(doc.width, doc.height) && materialChannelEnabled(doc, channel);
}

export function paintTargetFor(doc: PixelDocument, channel: PbrLightingView["channel"], blank: Pixels): PaintTarget | null {
  const frameId = doc.frames[doc.activeFrame].id;
  const layer = doc.layers[doc.activeLayer];
  const material = channel === "diffuse" ? undefined : channel;
  // An unavailable material is read-only. Only diffuse can target the underlying layer.
  const access = material ? null : rasterCelAccess(doc, layer.id, frameId);
  if (material ? !canPaintMaterial(doc, material) : !access?.visible || access.locked) return null;
  const layerId = material ? null : layer.id;
  const { id: celId, buffer } = pixelsForFrame(doc, frameId, layerId, material);
  return { frameId, layerId, celId, pixels: buffer ?? blank, alphaLock: access?.alphaLock ?? false, channel: material };
}

export function reframePixels(pixels: Pixels, oldW: number, oldH: number, w: number, h: number, offset: Point) {
  const region = intersectRects({ x: offset.x, y: offset.y, w: oldW, h: oldH }, { x: 0, y: 0, w, h });
  const result = blankPixels(w, h);
  if (region.w <= 0) return result;
  for (let row = region.y; row < region.y + region.h; row++) {
    const start = ((row - offset.y) * oldW + region.x - offset.x) * 4;
    result.set(pixels.subarray(start, start + region.w * 4), (row * w + region.x) * 4);
  }
  return result;
}

export function canvasDocument(doc: PixelDocument, width: number, height: number, op: MetadataTransform,
  buffers: Iterable<[string, Pixels]>): Result<PixelDocument> {
  if (doc.layers.some(({ kind }) => kind === "tilemap")) {
    return { ok: false, error: new AppError("INVALID_INPUT", "Rasterize the tilemap before transforming the canvas.",
      { messageKey: "error.rasterize" }) };
  }
  const layers = doc.layers.map((layer) => {
    const ref = layer.refImage;
    if (!ref) return layer;
    if (op.kind === "crop") return { ...layer, refImage: { ...ref, x: ref.x - op.rect.x, y: ref.y - op.rect.y } };
    if (op.kind === "reframe") return { ...layer, refImage: { ...ref, x: ref.x + op.offset.x, y: ref.y + op.offset.y } };
    if (op.kind === "resize") return { ...layer, refImage: { ...ref,
      x: ref.x * (width / doc.width), y: ref.y * (height / doc.height), scale: ref.scale * Math.min(width / doc.width, height / doc.height) } };
    return layer;
  });
  const swapGrid = op.kind === "rotate" && op.degrees !== 180;
  const tileConfig = swapGrid ? { ...doc.tileConfig, gridW: doc.tileConfig.gridH, gridH: doc.tileConfig.gridW,
    wrapX: doc.tileConfig.wrapY, wrapY: doc.tileConfig.wrapX } : doc.tileConfig;
  const celStore = new Map(buffers);
  const customBrushes = canvasBrushes(doc);
  const next = { ...doc, width, height, layers, tileConfig, celStore, customBrushes };
  const capacity = tryPixelCapacity(next);
  if (!capacity.ok) return capacity;
  if (customBrushes) doc.customBrushes?.forEach((brush, index) => {
    const pixels = doc.celStore.get(brush.celId);
    if (pixels) celStore.set(customBrushes[index].celId, pixels);
  });
  return { ok: true, value: { ...next, metadata: transformMetadata(doc.metadata, op) } };
}

export function cropDocument(doc: PixelDocument, ids: string[], result: CanvasCrop): Result<PixelDocument> {
  if (result.width === doc.width && result.height === doc.height) return { ok: true, value: doc };
  return canvasDocument(doc, result.width, result.height, {
    kind: "crop", width: doc.width, height: doc.height, rect: { x: -result.dx, y: -result.dy, w: result.width, h: result.height },
  }, ids.map((id, index) => [id, result.cels[index]]));
}

export function syncDescription(results: SyncResult[]) {
  if (!results.length) return label("没有待同步的预设", "No profiles to sync");
  const errors = results.filter(({ success }) => !success);
  const total = results.reduce((elapsed, result) => elapsed + result.elapsedMs, 0);
  if (errors.length) {
    const names = errors.map(result => {
      const skippedCancellation = result.code === "CANCELLED"
        && (result.error?.includes("未执行此预设") || result.error?.includes("before this profile ran"));
      const reason = result.code === "CANCELLED"
        ? skippedCancellation ? label("已取消（未执行）", "Cancelled before running") : label("已取消", "Cancelled")
        : result.error || result.code ? errorMessage(result) : label("同步失败", "Sync failed");
      return result.profileName + " · " + reason;
    }).join(" / ");
    return (results.length - errors.length) + "/" + results.length + label(" 个预设完成 · ", " profiles synced · ") + names;
  }
  const names = results.map(({ profileName }) => profileName).join(label("、", ", "));
  const files = results.flatMap((result) => result.files).map((path) => basename(path));
  const outputs = files.length <= 3 ? files.join(" + ") : files.length + label(" 个文件", " files");
  return names + " · " + outputs + " · " + total + " ms";
}

export async function imageReference(path: string): Promise<Result<RgbaImage>> {
  const prefix = "data:image/png;base64,";
  if (typeof path !== "string" || !path.trim()) {
    return { ok: false, error: new AppError("INVALID_INPUT", "Missing reference path.", { messageKey: "error.referenceImage" }) };
  }
  if (path.startsWith(prefix)) {
    try {
      const data = Uint8Array.from(atob(path.slice(prefix.length)), byte => byte.charCodeAt(0));
      const header = new DataView(data.buffer);
      if (data.length < 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a
        || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) {
        return { ok: false, error: new AppError("INPUT_CORRUPT", "Invalid PNG reference header.", { messageKey: "error.referenceImage" }) };
      }
      const image = await decodeLocalImage(new Blob([data], { type: "image/png" }));
      return { ok: true, value: image };
    } catch (cause) {
      return { ok: false, error: toAppError(cause, "INPUT_CORRUPT") };
    }
  }
  if (!runtime || /^data:/i.test(path) || !/\.png$/i.test(path)) {
    return { ok: false, error: new AppError("UNSUPPORTED_FORMAT", "Expected a PNG reference image.", { messageKey: "error.referenceImage" }) };
  }
  try {
    const doc = await bridge.openProject(path);
    return { ok: true, value: { width: doc.width, height: doc.height, pixels: compositeFrame(doc, 0, { forExport: true }) } };
  } catch (cause) {
    return { ok: false, error: toAppError(cause, "IO") };
  }
}

function normalizePreferences(prefs: Settings): Settings {
  return { ...prefs, recentFiles: normalizeRecentFiles(prefs.recentFiles), lastTool: resolveTool(prefs.lastTool) };
}

export function tryNormalizedSettings(value: unknown): Result<Settings> {
  const prefs = tryStartupSettings(value);
  return prefs.ok ? { ok: true, value: normalizePreferences(prefs.value) } : prefs;
}
